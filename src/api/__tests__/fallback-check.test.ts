import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import { readFallbackCheck, runFallbackCheckIfDue, type FallbackCheckEnv } from '../fallback-check';
import { RateLimiter } from '../rate-limit';

const HOUR = 60 * 60_000;
const NOW = Date.parse('2026-12-22T12:00:00Z');

let env: FallbackCheckEnv;

/** The real Durable Object over an in-memory storage. */
beforeEach(() => {
  const stored = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => stored.get(key),
    put: async (key: string, value: unknown) => void stored.set(key, value),
  };
  const store = new RateLimiter({ storage } as unknown as DurableObjectState, {});
  env = {
    GLM_API_KEY: 'secret-glm-key',
    CF_VERSION_METADATA: { id: 'v1' },
    RateLimiter: { idFromName: (name: string) => name, get: () => store } as unknown as DurableObjectNamespace,
  };
});

afterEach(() => vi.unstubAllGlobals());

function stubProvider(body: unknown, status = 200) {
  const provider = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', provider);
  return provider;
}

const answer = { choices: [{}] };

describe('GLM fallback check', () => {
  it('sends what the review fallback sends and stores the result', async () => {
    const provider = stubProvider(answer);
    expect(await readFallbackCheck(env)).toBeNull();

    await runFallbackCheckIfDue(env, NOW);

    expect(await readFallbackCheck(env)).toEqual({
      ok: true, model: 'glm-5.4', providerStatus: 200, checkedAt: '2026-12-22T12:00:00.000Z', version: 'v1',
    });
    const [url, init] = provider.mock.calls[0];
    expect(url).toBe('https://open.bigmodel.cn/api/coding/paas/v4/chat/completions');
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'glm-5.4', reasoning_effort: 'low' });
  });

  it('checks a good fallback daily and every new version', async () => {
    const provider = stubProvider(answer);
    await runFallbackCheckIfDue(env, NOW);
    await runFallbackCheckIfDue(env, NOW + 23 * HOUR);
    expect(provider).toHaveBeenCalledTimes(1);
    await runFallbackCheckIfDue(env, NOW + 24 * HOUR);
    expect(provider).toHaveBeenCalledTimes(2);
    await runFallbackCheckIfDue({ ...env, CF_VERSION_METADATA: { id: 'v2' } }, NOW + 24 * HOUR);
    expect(provider).toHaveBeenCalledTimes(3);
  });

  it('retries a failure hourly and stores its code, never its message or the key', async () => {
    const provider = stubProvider({ error: { code: '1113', message: 'secret-glm-key' } }, 429);
    await runFallbackCheckIfDue(env, NOW);

    const last = await readFallbackCheck(env);
    expect(last).toMatchObject({ ok: false, error: 'rejected', providerStatus: 429, providerCode: '1113' });
    expect(JSON.stringify(last)).not.toContain('secret-glm-key');

    await runFallbackCheckIfDue(env, NOW + HOUR / 2);
    expect(provider).toHaveBeenCalledTimes(1);
    await runFallbackCheckIfDue(env, NOW + HOUR);
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it('reports an empty answer, a network failure and a missing key', async () => {
    stubProvider({});
    await runFallbackCheckIfDue(env, NOW);
    expect(await readFallbackCheck(env)).toMatchObject({ ok: false, error: 'rejected' });

    vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
    await runFallbackCheckIfDue(env, NOW + HOUR);
    expect(await readFallbackCheck(env)).toMatchObject({ ok: false, error: 'unreachable' });

    await runFallbackCheckIfDue({ ...env, GLM_API_KEY: ' ' }, NOW + 2 * HOUR);
    expect(await readFallbackCheck(env)).toMatchObject({ ok: false, error: 'missing_key' });
  });
});
