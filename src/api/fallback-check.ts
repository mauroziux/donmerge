/**
 * GET /health/fallback — does the direct GLM fallback answer with the real key?
 *
 * Nothing else exercises that fallback until the AI Gateway is down. A scheduled
 * GitHub workflow calls this route, so a broken fallback shows up as a failed run.
 *
 * The route is public, so it returns only the HTTP status and the provider's
 * numeric error code, and a shared rate limit caps how often it can be used.
 */
import { GLM_BASE_URL, GLM_FALLBACK_BODY, GLM_FALLBACK_MODEL } from '../lib/llm-providers';

const PROBE_TIMEOUT_MS = 30_000;
const RATE_LIMIT_KEY = 'fallback-check';

export interface FallbackCheckEnv {
  GLM_API_KEY?: string;
  RateLimiter: DurableObjectNamespace;
}

export interface FallbackCheckResult {
  ok: boolean;
  model: string;
  /** HTTP status from the provider; absent when no response arrived. */
  providerStatus?: number;
  providerCode?: string;
  error?: 'rate_limited' | 'missing_key' | 'rejected' | 'unreachable';
}

export async function checkGlmFallback(
  env: FallbackCheckEnv
): Promise<{ status: 200 | 429 | 503; body: FallbackCheckResult }> {
  const model = GLM_FALLBACK_MODEL;
  const apiKey = env.GLM_API_KEY?.trim();
  if (!apiKey) return { status: 503, body: { ok: false, model, error: 'missing_key' } };

  const limiter = env.RateLimiter.get(env.RateLimiter.idFromName(RATE_LIMIT_KEY));
  const limit = await limiter.fetch(
    new Request('https://internal', {
      method: 'POST',
      body: JSON.stringify({ action: 'check', keyHash: RATE_LIMIT_KEY, keyType: 'test' }),
    })
  );
  if (!((await limit.json()) as { allowed: boolean }).allowed) {
    return { status: 429, body: { ok: false, model, error: 'rate_limited' } };
  }

  try {
    const response = await fetch(`${GLM_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        max_tokens: 16,
        ...GLM_FALLBACK_BODY,
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const payload = (await response.json().catch(() => null)) as {
      choices?: unknown[];
      error?: { code?: unknown };
    } | null;
    if (response.ok && payload?.choices?.length) {
      return { status: 200, body: { ok: true, model, providerStatus: response.status } };
    }
    const code = String(payload?.error?.code ?? '');
    return {
      status: 503,
      body: {
        ok: false,
        model,
        error: 'rejected',
        providerStatus: response.status,
        ...(/^\d{1,6}$/.test(code) ? { providerCode: code } : {}),
      },
    };
  } catch {
    return { status: 503, body: { ok: false, model, error: 'unreachable' } };
  }
}
