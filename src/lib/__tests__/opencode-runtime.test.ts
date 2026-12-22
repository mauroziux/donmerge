import { describe, expect, it } from 'vitest';
import { extractRawFlueResponse } from '../../workflows/code-review/utils';
import { OpenCodeRuntime, type OpenCodeSandbox } from '../opencode-runtime';

const model = { providerID: 'aigateway', modelID: 'dynamic/route' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const result = (text: string) => `---RESULT_START---\n${text}\n---RESULT_END---`;

interface Turn {
  text?: string;
  error?: { type: string; message: string; status?: number };
}

/** Sandbox whose OpenCode server answers each prompt with the next turn. */
function fakeSandbox(turns: Turn[], ...info: Response[]) {
  const calls: Array<{ route: string; body: any; authorization: string | null }> = [];
  const started: Array<{ command: string; env: Record<string, string> }> = [];
  let taken = 0;
  const sandbox: OpenCodeSandbox = {
    async startProcess(command, options) {
      started.push({ command, env: options?.env ?? {} });
      return { waitForPort: async () => {}, getLogs: async () => ({ stdout: '', stderr: '' }) };
    },
    async containerFetch(request) {
      const url = new URL(request.url);
      const route = `${(request as unknown as { method: string }).method} ${url.pathname}`;
      const text = await request.text();
      calls.push({ route, body: text ? JSON.parse(text) : undefined, authorization: request.headers.get('authorization') });
      if (route === 'GET /api/info') return info.shift() ?? json({ version: '2.6.6' });
      if (route === 'POST /api/session') return json({ data: { id: 'ses_1' } });
      if (route === 'POST /api/session/ses_1/prompt') {
        taken += 1;
        return json({ data: {} });
      }
      if (route === 'DELETE /api/session/ses_1') return new Response(null, { status: 204 });
      const done = turns.slice(0, taken);
      return json({
        cursor: {},
        data: url.searchParams.get('type') === 'idle'
          ? done.map(({ error }) => ({ type: 'idle', outcome: error ? 'failed' : 'succeeded', error }))
          : done.map(({ text: answer }) => ({
              type: 'assistant',
              content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: answer }],
            })),
      });
    },
  };
  const runtime = new OpenCodeRuntime({
    sandbox,
    workdir: '/home/user',
    opencodeConfig: { providers: { aigateway: {} } },
    pollIntervalMs: 0,
  });
  return { runtime, calls, started };
}

describe('OpenCodeRuntime.setup', () => {
  it('starts a password-protected server that cannot update itself', async () => {
    const { runtime, calls, started } = fakeSandbox([]);
    await runtime.setup();

    const { command, env } = started[0];
    expect(command).toBe('cd /home/user && opencode serve --port 48765 --hostname 0.0.0.0');
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT)).toMatchObject({ providers: { aigateway: {} }, update: 'disable' });
    // Last match wins: everything denied, then only reading and searching allowed.
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).permissions).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'read', resource: '*', effect: 'allow' },
      { action: 'grep', resource: '*', effect: 'allow' },
      { action: 'glob', resource: '*', effect: 'allow' },
    ]);
    expect(calls[0].authorization).toBe(`Basic ${btoa(`opencode:${env.OPENCODE_PASSWORD}`)}`);
  });

  it('waits while the server answers 503 because it is still starting', async () => {
    const starting = () => json({ code: 'service_starting' }, 503);
    const { runtime, calls } = fakeSandbox([], starting(), starting());
    await runtime.setup();
    expect(calls.map((call) => call.route)).toEqual(Array(3).fill('GET /api/info'));
  });

  it.each([
    ['another major version', () => json({ version: '3.0.0' }), 'got 3.0.0'],
    ['OpenCode 1, which has no /api/info', () => new Response('<html>', { status: 200 }), 'got HTTP 200'],
  ])('rejects %s', async (_name, info, message) => {
    await expect(fakeSandbox([], info()).runtime.setup()).rejects.toThrow(message);
  });
});

describe('OpenCodeRuntime prompt', () => {
  it('returns the delimited result and deletes the session', async () => {
    const { runtime, calls } = fakeSandbox([{ text: `Done.\n${result('{"ok":true}')}` }]);

    expect(await runtime.client.prompt('Review this', { model })).toBe('{"ok":true}');
    expect(calls.find((call) => call.route === 'POST /api/session')?.body).toMatchObject({
      model: { providerID: 'aigateway', id: 'dynamic/route' },
      location: { directory: '/home/user' },
    });
    expect(calls.at(-1)?.route).toBe('DELETE /api/session/ses_1');
  });

  it('asks once more when the result block is missing', async () => {
    const { runtime } = fakeSandbox([{ text: 'Done.' }, { text: result('late') }]);
    expect(await runtime.client.prompt('Review this', { model })).toBe('late');
  });

  it('exposes the raw answer when the block never arrives', async () => {
    const { runtime } = fakeSandbox([{ text: '{"a":1}' }, { text: '{"b":2}' }]);
    const error = await runtime.client.prompt('Review this', { model }).catch((e: unknown) => e);
    expect(extractRawFlueResponse(error)).toBe('{"a":1}\n{"b":2}');
  });

  it('fails right away with the provider error and still deletes the session', async () => {
    const { runtime, calls } = fakeSandbox([{ error: { type: 'provider.auth', message: 'bad key', status: 401 } }]);
    await expect(runtime.client.prompt('Review this', { model })).rejects.toThrow(
      'OpenCode session failed: bad key (provider.auth, HTTP 401)',
    );
    expect(calls.at(-1)?.route).toBe('DELETE /api/session/ses_1');
  });
});
