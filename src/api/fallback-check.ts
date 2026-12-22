/**
 * Does the direct GLM fallback answer with the real key?
 *
 * Nothing else exercises that fallback until the AI Gateway is down. The Worker's
 * cron makes one minimal call per deployed version and per day and stores the
 * outcome. GET /health/fallback only reads it, and a scheduled GitHub workflow
 * reads that route, so a broken fallback shows up as a failed run.
 *
 * The route is public, so only the HTTP status and the provider's numeric error
 * code are stored, never the provider's message.
 */
import { GLM_BASE_URL, GLM_FALLBACK_BODY, GLM_FALLBACK_MODEL } from '../lib/llm-providers';

const PROBE_TIMEOUT_MS = 30_000;
const RECHECK_OK_MS = 24 * 60 * 60_000;
const RECHECK_FAILED_MS = 60 * 60_000;
const STORE_NAME = 'fallback-check';

export interface FallbackCheckEnv {
  GLM_API_KEY?: string;
  /** Its storage also holds the last result, which avoids a manual D1 migration. */
  RateLimiter: DurableObjectNamespace;
  CF_VERSION_METADATA?: { id: string };
}

export interface FallbackCheckResult {
  ok: boolean;
  model: string;
  /** HTTP status from the provider; absent when no response arrived. */
  providerStatus?: number;
  providerCode?: string;
  error?: 'missing_key' | 'rejected' | 'unreachable';
}

export interface StoredFallbackCheck extends FallbackCheckResult {
  checkedAt: string;
  version?: string;
}

async function callStore(env: FallbackCheckEnv, message: object): Promise<StoredFallbackCheck | null> {
  const stub = env.RateLimiter.get(env.RateLimiter.idFromName(STORE_NAME));
  const response = await stub.fetch(
    new Request('https://internal', { method: 'POST', body: JSON.stringify(message) })
  );
  if (!response.ok) throw new Error(`Fallback check store returned HTTP ${response.status}`);
  return ((await response.json()) as { value: StoredFallbackCheck | null }).value;
}

/** Last stored outcome. Never calls the provider. */
export function readFallbackCheck(env: FallbackCheckEnv): Promise<StoredFallbackCheck | null> {
  return callStore(env, { action: 'read-status' });
}

/** Cron entry point: check the fallback if the stored outcome is out of date. */
export async function runFallbackCheckIfDue(env: FallbackCheckEnv, now = Date.now()): Promise<void> {
  const version = env.CF_VERSION_METADATA?.id;
  const last = await readFallbackCheck(env);
  if (last && last.version === version) {
    const age = now - Date.parse(last.checkedAt);
    if (age < (last.ok ? RECHECK_OK_MS : RECHECK_FAILED_MS)) return;
  }
  const value = { ...(await probeGlm(env.GLM_API_KEY)), checkedAt: new Date(now).toISOString(), version };
  await callStore(env, { action: 'write-status', value });
  console.log('[fallback-check]', value);
}

async function probeGlm(key?: string): Promise<FallbackCheckResult> {
  const model = GLM_FALLBACK_MODEL;
  const apiKey = key?.trim();
  if (!apiKey) return { ok: false, model, error: 'missing_key' };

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
      return { ok: true, model, providerStatus: response.status };
    }
    const code = String(payload?.error?.code ?? '');
    return {
      ok: false,
      model,
      error: 'rejected',
      providerStatus: response.status,
      ...(/^\d{1,6}$/.test(code) ? { providerCode: code } : {}),
    };
  } catch {
    return { ok: false, model, error: 'unreachable' };
  }
}
