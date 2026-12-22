/**
 * Runs an OpenCode 2 server inside a Sandbox container and prompts it.
 *
 * Replaces `FlueRuntime` (@flue/cloudflare 0.0.3), which speaks the OpenCode 1
 * server API that OpenCode 2 removed. The prompt/result contract is unchanged:
 * the model answers between ---RESULT_START--- / ---RESULT_END--- markers, and a
 * missing block throws an error carrying `rawOutput` so callers can recover it.
 *
 * The installed OpenCode version is pinned in the Dockerfile. `setup()` refuses
 * any other major version, so an accidental upgrade fails with a clear message.
 */
import type { ModelConfig } from './llm-providers';

export const OPENCODE_PORT = 48765;
export const OPENCODE_MAJOR_VERSION = 2;

const STARTUP_TIMEOUT_MS = 180_000;
const STARTING_RETRY_MS = 250;
const DEFAULT_POLL_INTERVAL_MS = 10_000;
/** Safety net only: callers bound every prompt with their own, shorter timeout. */
const MAX_PROMPT_MS = 60 * 60_000;
const MESSAGE_PAGE_SIZE = 200;
/** Model turns per prompt. On the last one OpenCode withholds the tools, so the model has to answer. */
const MAX_AGENT_STEPS = 30;

/**
 * The agent reads code written by whoever opened the PR, and its process holds
 * the model keys. It can look at files under its working directory and nothing
 * else: no shell, network, edits or paths outside it.
 */
const READ_ONLY_PERMISSIONS = [
  { action: '*', resource: '*', effect: 'deny' },
  ...['read', 'grep', 'glob'].map((action) => ({ action, resource: '*', effect: 'allow' })),
];

const HEADLESS_PREAMBLE =
  'You are running in headless mode with no human operator. Work autonomously — never ask questions, never wait for user input, never use the question tool. Make your best judgment and proceed independently.';

const RESULT_FORMAT = [
  '---RESULT_START---',
  '<your result>',
  '---RESULT_END---',
].join('\n');

interface OpenCodeProcess {
  waitForPort(
    port: number,
    options: { mode: 'http'; path: string; status: { min: number; max: number }; timeout: number },
  ): Promise<void>;
  getLogs(): Promise<{ stdout: string; stderr: string }>;
}

/** The part of a Cloudflare Sandbox this runtime needs. */
export interface OpenCodeSandbox {
  startProcess(command: string, options?: { env?: Record<string, string> }): Promise<OpenCodeProcess>;
  containerFetch(request: Request, port: number): Promise<Response>;
}

export interface OpenCodeRuntimeOptions {
  sandbox: OpenCodeSandbox;
  workdir: string;
  opencodeConfig: Record<string, unknown>;
  /** Extra variables for the server process, e.g. keys of providers OpenCode knows by itself. */
  env?: Record<string, string>;
  pollIntervalMs?: number;
}

interface SessionError {
  type: string;
  message: string;
  status?: number;
}

type SessionMessage =
  | { type: 'assistant'; content: Array<{ type: string; text?: string }> }
  | { type: 'idle'; outcome: 'succeeded' | 'failed' | 'interrupted'; error?: SessionError };

interface MessagePage {
  data: SessionMessage[];
  cursor: { next?: string };
}

/** The agent finished without a delimited result; `rawOutput` holds what it said. */
export class ResultMissingError extends Error {
  constructor(public readonly rawOutput: string) {
    super('No ---RESULT_START--- / ---RESULT_END--- block found in the assistant response.');
    this.name = 'SkillOutputError';
  }
}

export function extractLastResultBlock(text: string): string | null {
  const blocks = [...text.matchAll(/---RESULT_START---\s*\n([\s\S]*?)---RESULT_END---/g)];
  return blocks.at(-1)?.[1].trim() ?? null;
}

export class OpenCodeRuntime {
  private readonly password = crypto.randomUUID();
  private readonly pollIntervalMs: number;

  /** Same shape callers used on FlueRuntime. */
  readonly client = {
    prompt: (text: string, options: { model: ModelConfig }): Promise<string> => this.prompt(text, options.model),
  };

  constructor(private readonly options: OpenCodeRuntimeOptions) {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  /** Start the server and check that it is the OpenCode version this code speaks to. */
  async setup(): Promise<void> {
    const { sandbox, workdir, opencodeConfig, env } = this.options;
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    const process = await sandbox.startProcess(
      `cd ${workdir} && opencode serve --port ${OPENCODE_PORT} --hostname 0.0.0.0`,
      {
        env: {
          ...env,
          OPENCODE_PASSWORD: this.password,
          OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          OPENCODE_CONFIG_PROJECT_DISABLE: '1',
          OPENCODE_DISABLE_CLAUDE_CODE: '1',
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            ...opencodeConfig,
            // The image pins the version; the server must not replace itself.
            update: 'disable',
            permissions: READ_ONLY_PERMISSIONS,
            agents: { build: { steps: MAX_AGENT_STEPS } },
          }),
        },
      },
    );

    try {
      // Unauthenticated probe: 401 already proves the server is up.
      await process.waitForPort(OPENCODE_PORT, {
        mode: 'http',
        path: '/api/info',
        status: { min: 200, max: 499 },
        timeout: STARTUP_TIMEOUT_MS,
      });
    } catch (error) {
      const logs = await process.getLogs().catch(() => ({ stdout: '', stderr: '' }));
      throw new Error(`OpenCode server failed to start. Stderr: ${logs.stderr.slice(-2000) || '(empty)'}`, {
        cause: error,
      });
    }

    // The port opens, and answers 401, before the server can serve requests:
    // until then it answers authenticated requests with 503.
    let response = await this.request('GET', '/api/info');
    while (response.status === 503) {
      if (Date.now() > deadline) throw new Error('OpenCode server failed to start: still answering HTTP 503');
      await new Promise((resolve) => setTimeout(resolve, STARTING_RETRY_MS));
      response = await this.request('GET', '/api/info');
    }
    const version = response.ok
      ? ((await response.json().catch(() => null)) as { version?: string } | null)?.version
      : undefined;
    if (!version?.startsWith(`${OPENCODE_MAJOR_VERSION}.`)) {
      throw new Error(
        `Incompatible OpenCode server: expected version ${OPENCODE_MAJOR_VERSION}.x, ` +
          `got ${version ?? `HTTP ${response.status} from /api/info`}`,
      );
    }
    console.log('[opencode] server ready', { version });
  }

  private async prompt(text: string, model: ModelConfig): Promise<string> {
    const created = await this.request('POST', '/api/session', {
      title: 'DonMerge',
      model: { providerID: model.providerID, id: model.modelID },
      location: { directory: this.options.workdir },
    });
    if (!created.ok) {
      throw new Error(`Failed to create OpenCode session: ${await describeFailure(created)}`);
    }
    const sessionID = ((await created.json()) as { data: { id: string } }).data.id;

    try {
      const output = await this.runTurn(sessionID, 1, [
        HEADLESS_PREAMBLE,
        '',
        text,
        'When complete, you MUST output your result (a string) between these exact delimiters:',
        RESULT_FORMAT,
      ].join('\n'));
      const result = extractLastResultBlock(output);
      if (result !== null) return result;

      console.log('[opencode] no result block, asking for it again');
      const retried = await this.runTurn(sessionID, 2, [
        'Your task is complete. Now respond with ONLY your final result.',
        'No explanation, no preamble — just the result between these exact delimiters:',
        RESULT_FORMAT,
      ].join('\n'));
      const retriedResult = extractLastResultBlock(retried);
      if (retriedResult === null) throw new ResultMissingError(retried);
      return retriedResult;
    } finally {
      await this.request('DELETE', `/api/session/${sessionID}`).catch(() => undefined);
    }
  }

  /** Send one message, wait for the agent to stop, return everything it has said so far. */
  private async runTurn(sessionID: string, turn: number, text: string): Promise<string> {
    const sent = await this.request('POST', `/api/session/${sessionID}/prompt`, { text });
    if (!sent.ok) throw new Error(`OpenCode rejected the prompt: ${await describeFailure(sent)}`);

    // OpenCode records one `idle` message each time the agent stops.
    const startedAt = Date.now();
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
      const idle = (await this.listMessages(sessionID, 'idle'))[turn - 1];
      if (idle?.type === 'idle') {
        if (idle.outcome !== 'succeeded') {
          const { type, message, status } = idle.error ?? { type: 'unknown', message: 'no details' };
          throw new Error(`OpenCode session ${idle.outcome}: ${message} (${type}${status ? `, HTTP ${status}` : ''})`);
        }
        break;
      }
      if (Date.now() - startedAt > MAX_PROMPT_MS) throw new Error('OpenCode session never finished');
    }

    const messages = await this.listMessages(sessionID, 'assistant');
    return messages
      .flatMap((message) => (message.type === 'assistant' ? message.content : []))
      .filter((part) => part.type === 'text')
      .map((part) => part.text ?? '')
      .join('\n');
  }

  private async listMessages(sessionID: string, type: SessionMessage['type']): Promise<SessionMessage[]> {
    const messages: SessionMessage[] = [];
    let cursor: string | undefined;
    do {
      // `order` applies to the first page only; the cursor carries it afterwards.
      const query = new URLSearchParams({
        type,
        limit: String(MESSAGE_PAGE_SIZE),
        ...(cursor ? { cursor } : { order: 'asc' }),
      });
      const response = await this.request('GET', `/api/session/${sessionID}/message?${query}`);
      if (!response.ok) throw new Error(`Failed to read OpenCode messages: ${await describeFailure(response)}`);
      const page = (await response.json()) as MessagePage;
      messages.push(...page.data);
      cursor = page.data.length === MESSAGE_PAGE_SIZE ? page.cursor.next : undefined;
    } while (cursor);
    return messages;
  }

  private request(method: string, path: string, body?: unknown): Promise<Response> {
    return this.options.sandbox.containerFetch(
      new Request(`http://localhost:${OPENCODE_PORT}${path}`, {
        method,
        headers: {
          Authorization: `Basic ${btoa(`opencode:${this.password}`)}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      OPENCODE_PORT,
    );
  }
}

async function describeFailure(response: Response): Promise<string> {
  const body = await response.text().catch(() => '');
  return `HTTP ${response.status} ${body.slice(0, 500)}`.trim();
}
