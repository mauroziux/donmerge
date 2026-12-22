/**
 * One review end to end: DonMerge's prompt and model chain, a real OpenCode
 * server at the pinned version, and a scripted model in place of the provider.
 * It runs before every deploy so an OpenCode upgrade that breaks the
 * integration stops there instead of failing every review in production.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  AI_GATEWAY_PROVIDER_ID,
  aiGatewayModelId,
  buildAiGatewayOpencodeConfig,
  buildGlmProviderConfig,
  GLM_FALLBACK_MODEL,
  THINKING_DISABLED,
} from '../src/lib/llm-providers';
import { OpenCodeRuntime } from '../src/lib/opencode-runtime';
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
});

const model = new FakeModel();
const sandbox = new LocalSandbox();
let agent: OpenCodeRuntime;

function runReview(models = [gatewayModel]) {
  return runReviewModels({ agent, prompt, promptErrorHint: 'Return valid JSON.', models, activePreviousComments: [] });
}

beforeAll(async () => {
  const port = await model.start();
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
