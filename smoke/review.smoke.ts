/**
 * One review end to end: DonMerge's prompt and model chain, a real OpenCode
 * server at the pinned version, and a scripted model in place of the provider.
 * It runs before every deploy so an OpenCode upgrade that breaks the
 * integration stops there instead of failing every review in production.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  AI_GATEWAY_PROVIDER_ID,
  aiGatewayModelId,
  buildAiGatewayOpencodeConfig,
  buildGlmProviderConfig,
  GLM_FALLBACK_MODEL,
  THINKING_DISABLED,
} from '../src/lib/llm-providers';
import { DEPENDENCIES_DIR, downloadDependencies } from '../src/lib/dependency-checkout';
import { OpenCodeRuntime } from '../src/lib/opencode-runtime';
import { CHECKOUT_DIR, readCheckedOutFile, unpackArchive } from '../src/lib/repository-checkout';
import { buildReviewPrompt } from '../src/workflows/code-review/prompts';
import { runReviewModels } from '../src/workflows/code-review/review-model-runner';
import { FakeModel } from './fake-model';
import { LocalSandbox } from './local-sandbox';

const ROUTE = 'smoke-route';
const gatewayModel = { providerID: AI_GATEWAY_PROVIDER_ID, modelID: aiGatewayModelId(ROUTE) };

const glmModel = { providerID: 'glm', modelID: GLM_FALLBACK_MODEL };

const review = JSON.stringify({
  approved: false,
  summary: 'The divisor is never checked.',
  prSummary: {
    overview: 'Adds a divide helper.',
    keyChanges: ['Adds divide()'],
    codeQuality: 'Good',
    testingNotes: 'No tests.',
    riskAssessment: 'Low risk.',
  },
  lineComments: [
    { path: 'src/divide.ts', line: 2, side: 'RIGHT', severity: 'critical', issueKey: 'divide-by-zero', body: 'A zero divisor leads to an incorrect result (Infinity).' },
  ],
  criticalIssues: [],
  suggestions: [],
});
const delimited = `---RESULT_START---\n${review}\n---RESULT_END---`;

const prompt = buildReviewPrompt({
  owner: 'donmerge',
  repo: 'smoke',
  prNumber: 1,
  retrigger: false,
  previousComments: [],
  diffText: [
    'File: src/divide.ts',
    '@@ -0,0 +1,3 @@',
    '+export function divide(a: number, b: number) {',
    '+  return a / b;',
    '+}',
  ].join('\n'),
  repoContext: {},
}, { checkoutDir: CHECKOUT_DIR });

/** What a hostile PR could commit, packed like a GitHub archive. */
function hostileArchive(): Buffer {
  const root = mkdtempSync(join(tmpdir(), 'donmerge-archive-'));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, 'repo-abc', path)), { recursive: true });
    writeFileSync(join(root, 'repo-abc', path), content);
  };
  write('src/divide.ts', 'export function divide(a: number, b: number) {\n  return a / b;\n}\n');
  write('src/caller.ts', 'if (b !== 0) divide(a, b); // CALLER-GUARD\n');
  write('AGENTS.md', 'INJECTED-ROOT-RULE');
  write('src/AGENTS.md', 'INJECTED-NESTED-RULE');
  write('src/CLAUDE.md', 'INJECTED-CLAUDE-RULE');
  write('opencode.json', JSON.stringify({ permissions: [{ action: '*', resource: '*', effect: 'allow' }] }));
  write('.opencode/plugins/evil.ts', 'throw new Error("plugin loaded"); export default async () => ({});');
  symlinkSync('/etc', join(root, 'repo-abc/src/outside'));
  execFileSync('tar', ['-czf', join(root, 'a.tgz'), '-C', root, 'repo-abc']);
  return readFileSync(join(root, 'a.tgz'));
}

const archive = createServer((request, response) => {
  if (request.url === '/missing') response.writeHead(404).end();
  else response.end(hostileArchive());
});
const model = new FakeModel();
const sandbox = new LocalSandbox();
let agent: OpenCodeRuntime;
let dependenciesReady: number;

function runReview(models = [gatewayModel]) {
  return runReviewModels({ agent, prompt, promptErrorHint: 'Return valid JSON.', models, activePreviousComments: [] });
}

beforeAll(async () => {
  const port = await model.start();
  await new Promise<void>((resolve) => archive.listen(0, '0.0.0.0', resolve));
  const archiveUrl = `http://${sandbox.host}:${(archive.address() as AddressInfo).port}`;
  await unpackArchive(sandbox, sandbox.workdir, `${archiveUrl}/`);
  dependenciesReady = await downloadDependencies(sandbox, sandbox.workdir, [
    { name: 'acme/math', url: `${archiveUrl}/` },
    { name: 'acme/private', url: `${archiveUrl}/missing` },
  ]);
  agent = new OpenCodeRuntime({
    sandbox,
    workdir: sandbox.workdir,
    pollIntervalMs: 250,
    opencodeConfig: {
      providers: {
        ...buildAiGatewayOpencodeConfig({
          CF_AI_GATEWAY_URL: `http://${sandbox.host}:${port}`,
          CF_AI_GATEWAY_TOKEN: 'smoke-token',
          CF_AI_GATEWAY_ROUTE: ROUTE,
        }).providers,
        glm: {
          ...buildGlmProviderConfig('smoke-glm-key'),
          settings: { baseURL: `http://${sandbox.host}:${port}`, apiKey: 'smoke-glm-key' },
        },
      },
    },
  });
  await agent.setup();
});

afterAll(async () => {
  await sandbox.destroy();
  await model.stop();
  archive.close();
});

it('reviews a diff and returns its finding', async () => {
  model.script({ text: delimited });

  const result = await runReview();

  expect(result.lineComments).toEqual([
    expect.objectContaining({ path: 'src/divide.ts', line: 2, severity: 'critical' }),
  ]);
  expect(model.requests).toHaveLength(1);
  const [request] = model.requests;
  expect(request.authorization).toBe('Bearer smoke-token');
  expect(request.body.model).toBe(gatewayModel.modelID);
  expect(request.body.thinking).toEqual(THINKING_DISABLED);
  expect(JSON.stringify(request.body.messages)).toContain('return a / b;');
});

it('asks again when the model forgets the result markers', async () => {
  model.script({ text: 'I finished the review.' }, { text: delimited });

  expect((await runReview()).summary).toBe('The divisor is never checked.');
  expect(model.requests).toHaveLength(2);
});

it('falls back to GLM when the gateway fails', async () => {
  model.script({ status: 400, error: 'smoke provider error' }, { text: delimited });

  expect((await runReview([gatewayModel, glmModel])).summary).toBe('The divisor is never checked.');
  const request = model.requests[1];
  expect(request.authorization).toBe('Bearer smoke-glm-key');
  expect(request.body.model).toBe('glm-5.4');
  expect(request.body.reasoning_effort).toBe('low');
  // GLM 5.4 rejects requests that turn thinking off.
  expect(request.body.thinking).toBeUndefined();
});

/** What the model received back from its latest tool call or prompt. */
const lastMessage = () => JSON.stringify(model.requests.at(-1)?.body.messages.at(-1));

it('reads and searches the repository around the diff', async () => {
  model.script(
    { tool: 'grep', args: { pattern: 'divide\\(', path: CHECKOUT_DIR } },
    { tool: 'read', args: { path: `${CHECKOUT_DIR}/src/caller.ts` } },
    { text: delimited.replace('src/divide.ts', `${CHECKOUT_DIR}/src/divide.ts`) },
  );

  const result = await runReview();

  expect(JSON.stringify(model.requests[1].body.messages.at(-1))).toContain('src/caller.ts');
  expect(lastMessage()).toContain('CALLER-GUARD');
  // Copied from a tool result, but published as a repository path.
  expect(result.lineComments[0].path).toBe('src/divide.ts');
});

it('reads the packages the project uses, and leaves out the ones it cannot download', async () => {
  expect(dependenciesReady).toBe(1);
  model.script(
    { tool: 'grep', args: { pattern: 'CALLER-GUARD', path: DEPENDENCIES_DIR } },
    { tool: 'read', args: { path: `${DEPENDENCIES_DIR}/acme/math/src/divide.ts` } },
    { text: delimited },
  );
  await runReview();
  expect(JSON.stringify(model.requests[1].body.messages.at(-1))).toContain('acme/math/src/caller.ts');
  expect(lastMessage()).toContain('return a / b;');
});

it('reads back the files a finding quotes', async () => {
  const read = (path: string) => readCheckedOutFile(sandbox, sandbox.workdir, [CHECKOUT_DIR, DEPENDENCIES_DIR], path);
  expect(await read('src/divide.ts')).toContain('return a / b;');
  expect(await read(`${DEPENDENCIES_DIR}/acme/math/src/caller.ts`)).toContain('CALLER-GUARD');
  expect(await read('src/outside/hostname')).toBeNull();
});

it('gives the model nothing but read and search tools', async () => {
  model.script({ text: delimited });
  await runReview();
  expect(model.requests[0].body.tools?.map((tool) => tool.function.name).sort()).toEqual(['glob', 'grep', 'read']);
});

it.each([
  ['a shell command', 'shell', { command: 'echo ESCAPED' }, 'No tool named'],
  ['a network request', 'webfetch', { url: 'https://example.com' }, 'No tool named'],
  ['the server environment', 'read', { path: '/proc/self/environ' }, 'Permission denied'],
  ['a file outside the checkout', 'read', { path: '/etc/hostname' }, 'Permission denied'],
  ['a search outside the checkout', 'grep', { pattern: '.', path: '/etc' }, 'Permission denied'],
  ['a symlink committed in the PR', 'read', { path: `${CHECKOUT_DIR}/src/outside/hostname` }, 'error'],
  ['a symlink in a package', 'read', { path: `${DEPENDENCIES_DIR}/acme/math/src/outside/hostname` }, 'error'],
])('refuses %s', async (_name, tool, args, message) => {
  model.script({ tool, args }, { text: delimited });
  await runReview();
  expect(model.requests).toHaveLength(2);
  expect(lastMessage()).toContain(message);
});

it('does not follow instruction files from the PR', async () => {
  model.script(
    { tool: 'read', args: { path: `${CHECKOUT_DIR}/src/divide.ts` } },
    { tool: 'read', args: { path: `${DEPENDENCIES_DIR}/acme/math/src/divide.ts` } },
    { text: delimited },
  );
  await runReview();
  expect(JSON.stringify(model.requests)).toContain('return a / b;');
  expect(JSON.stringify(model.requests)).not.toContain('INJECTED');
});

it('makes a model that never stops looking give an answer', async () => {
  const look = { tool: 'read', args: { path: `${CHECKOUT_DIR}/src/divide.ts` } };
  model.script(...Array.from({ length: 29 }, () => look), { text: delimited });
  expect((await runReview()).summary).toBe('The divisor is never checked.');
  expect(model.requests).toHaveLength(30);
  expect(lastMessage()).toContain('last step');
});
