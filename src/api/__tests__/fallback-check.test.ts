import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkGlmFallback, type FallbackCheckEnv } from '../fallback-check';

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), init);
}

function makeEnv(allowed = true, key: string | undefined = 'secret-glm-key'): FallbackCheckEnv {
  return {
    GLM_API_KEY: key,
    RateLimiter: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => jsonResponse({ allowed }) }),
    } as unknown as DurableObjectNamespace,
  };
}

function stubProvider(response: () => Promise<Response>) {
  const fetchMock = vi.fn((_url: string, _init: RequestInit) => response());
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe('checkGlmFallback', () => {
  it('sends what the review fallback sends and reports success', async () => {
    const provider = stubProvider(async () => jsonResponse({ choices: [{}] }));

    expect(await checkGlmFallback(makeEnv())).toEqual({
      status: 200,
      body: { ok: true, model: 'glm-5.4', providerStatus: 200 },
    });
    const [url, init] = provider.mock.calls[0];
    expect(url).toBe('https://open.bigmodel.cn/api/coding/paas/v4/chat/completions');
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'glm-5.4', reasoning_effort: 'low' });
  });

  it('reports the provider code but never its message or the key', async () => {
    stubProvider(async () =>
      jsonResponse({ error: { code: '1113', message: 'account of secret-glm-key' } }, { status: 429 }));

    const result = await checkGlmFallback(makeEnv());

    expect(result).toEqual({
      status: 503,
      body: { ok: false, model: 'glm-5.4', error: 'rejected', providerStatus: 429, providerCode: '1113' },
    });
  });

  it('fails when a 200 response carries no answer', async () => {
    stubProvider(async () => jsonResponse({}));
    expect((await checkGlmFallback(makeEnv())).body).toMatchObject({ ok: false, error: 'rejected' });
  });

  it('reports a timeout or network failure without its details', async () => {
    stubProvider(async () => { throw new Error('secret-glm-key'); });
    expect(await checkGlmFallback(makeEnv())).toEqual({
      status: 503,
      body: { ok: false, model: 'glm-5.4', error: 'unreachable' },
    });
  });

  it('does not call the provider when rate limited or without a key', async () => {
    const provider = stubProvider(async () => jsonResponse({ choices: [{}] }));

    expect((await checkGlmFallback(makeEnv(false))).status).toBe(429);
    expect((await checkGlmFallback(makeEnv(true, ' '))).body.error).toBe('missing_key');
    expect(provider).not.toHaveBeenCalled();
  });
});
