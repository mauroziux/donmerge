/**
 * LLM provider configuration shared across DonMerge workflows.
 *
 * Primary model: CF AI Gateway dynamic route (Workers AI chain, DeepSeek first).
 * Fallback:      OpenAI gpt-4o.
 *
 * Kimi Code is fully OpenAI-compatible (same /chat/completions request/response
 * shape), so it is wired through two surfaces:
 *
 *   - OpenCode sandbox (code review + triage prompt): registered as a
 *     custom "kimi" provider via `opencodeConfig` with a custom `baseURL`.
 *   - Direct fetch (triage auto-fix agent): `callOpenAI()` with a configurable
 *     `baseURL` and provider-specific API key.
 *
 * The provider routing is driven by the `CODEX_MODEL` env var
 * ("provider/model", e.g. "kimi/k3") parsed by `parseModelConfig()`.
 */

/** Kimi Code (managed coding service) base URL. OpenAI-compatible. */
export const KIMI_BASE_URL = 'https://api.kimi.com/coding/v1';

/** Zhipu GLM Coding Plan base URL. OpenAI-compatible. */
export const GLM_BASE_URL = 'https://open.bigmodel.cn/api/coding/paas/v4';

/** OpenAI public API base URL. */
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';

// ── Cloudflare AI Gateway (infra-layer fallback) ────────────────────────────
//
// When CF_AI_GATEWAY_URL + CF_AI_GATEWAY_TOKEN + CF_AI_GATEWAY_ROUTE are set,
// ALL LLM traffic routes through a single AI Gateway route. The gateway's
// routing config owns the fallback chain (e.g. DeepSeek -> GLM -> Llama) and
// retries/caching, so DonMerge registers ONE provider and skips its app-layer
// fallback. This collapses KIMI/GLM/OPENAI keys into one CF token.

/** OpenCode 2 package for hosts that serve the OpenAI chat completions API. */
export const OPENAI_COMPATIBLE_PACKAGE = 'aisdk:@ai-sdk/openai-compatible';

/** Provider ID used when the AI Gateway is enabled. */
export const AI_GATEWAY_PROVIDER_ID = 'aigateway';

export interface AiGatewayEnv {
  CF_AI_GATEWAY_URL?: string;
  CF_AI_GATEWAY_TOKEN?: string;
  /** Route NAME (not ID), e.g. "donmerge-text-fallback". Used in the `dynamic/{name}` model field. */
  CF_AI_GATEWAY_ROUTE?: string;
}

/** True iff the AI Gateway env vars are configured (gateway mode active). */
export function aiGatewayEnabled(env: AiGatewayEnv): boolean {
  return Boolean(
    env.CF_AI_GATEWAY_URL && env.CF_AI_GATEWAY_TOKEN && env.CF_AI_GATEWAY_ROUTE
  );
}

/**
 * OpenAI-compatible base URL for the gateway. OpenAI-compatible clients append
 * `/chat/completions` to this, hitting the CF AI Gateway Dynamic Routing
 * compat endpoint: {gatewayUrl}/compat/chat/completions.
 */
export function aiGatewayCompatUrl(gatewayUrl: string): string {
  return `${gatewayUrl.replace(/\/$/, '')}/compat`;
}

/**
 * The model string a client must send to select a gateway route. CF AI Gateway
 * Dynamic Routing expects `model: "dynamic/{routeName}"`.
 */
export function aiGatewayModelId(routeName: string): string {
  return `dynamic/${routeName}`;
}

/**
 * Thinking/reasoning switch sent on every gateway request. DeepSeek's native
 * API (deepseek-flash) enables reasoning BY DEFAULT — reasoning tokens are
 * billed as output (the most expensive tier) and, with tight `max_tokens`,
 * reasoning alone can consume the budget and leave `content` empty. Reviews
 * are structured-JSON tasks: reasoning adds cost and latency with no quality
 * gain, so it is explicitly disabled. The GLM 5.2 hop in the gateway route takes
 * the same object, but GLM 5.4 rejects it: thinking cannot be turned off there.
 */
export const THINKING_DISABLED = { type: 'disabled' } as const;

/**
 * True when the base URL points at the CF AI Gateway compat endpoint (whose
 * provider chain understands the `thinking` switch), as opposed to a direct
 * provider API (OpenAI rejects unknown body fields).
 */
export function isGatewayCompatUrl(baseURL: string): boolean {
  return baseURL.includes('gateway.ai.cloudflare.com');
}

/**
 * Build an OpenCode provider entry that routes through a CF AI Gateway route.
 * The CF token is sent as the standard `Authorization: Bearer` API key (the
 * gateway accepts it on the compat endpoint). The gateway applies its routing
 * config (fallback chain, retries, caching) based on the `dynamic/{route}` model.
 */
export function buildAiGatewayProviderConfig(
  token: string,
  compatUrl: string,
  routeName: string
): Record<string, unknown> {
  const modelId = aiGatewayModelId(routeName);
  return {
    package: OPENAI_COMPATIBLE_PACKAGE,
    name: 'CF AI Gateway',
    settings: {
      baseURL: compatUrl,
      apiKey: token,
    },
    models: {
      [modelId]: {
        name: `DonMerge gateway route: ${routeName}`,
        // `body` fields are sent verbatim in the chat completions request.
        body: {
          thinking: THINKING_DISABLED,
        },
      },
    },
  };
}

/**
 * Build the opencodeConfig for gateway mode: a single `aigateway` provider.
 * Replaces the per-provider kimi/glm config when the gateway is enabled.
 */
export function buildAiGatewayOpencodeConfig(env: AiGatewayEnv): {
  providers: Record<string, unknown>;
} {
  const compatUrl = aiGatewayCompatUrl(env.CF_AI_GATEWAY_URL!);
  return {
    providers: {
      [AI_GATEWAY_PROVIDER_ID]: buildAiGatewayProviderConfig(
        env.CF_AI_GATEWAY_TOKEN!,
        compatUrl,
        env.CF_AI_GATEWAY_ROUTE!
      ),
    },
  };
}

/**
 * Resolve the base URL for the direct-fetch LLM client (triage auto-fix).
 * Returns the gateway compat URL when gateway mode is on, else the provider URL.
 * callOpenAI appends `/chat/completions` to this.
 */
export function resolveDirectFetchBaseURL(
  providerID: string,
  env: AiGatewayEnv
): string {
  if (aiGatewayEnabled(env)) {
    return aiGatewayCompatUrl(env.CF_AI_GATEWAY_URL!);
  }
  return resolveOpenAIBaseURL(providerID);
}

/** Default primary model (provider/model format consumed by parseModelConfig).
 * Routes through the CF AI Gateway dynamic route, whose config owns the
 * Workers AI fallback chain (DeepSeek first). Kimi removed: weekly quota
 * exhausted 2026-09-24; OpenAI fallback has no credits. */
export const DEFAULT_PRIMARY_MODEL = 'aigateway/dynamic/donmerge-text-fallback';

/** Default fallback model, used when the primary provider fails. */
export const DEFAULT_FALLBACK_MODEL = 'openai/gpt-4o';

export interface ModelConfig {
  providerID: string;
  modelID: string;
}

/** GLM coding-plan model used when the gateway fails. This is the exact ID the
 * API expects, prefix included ('5.2' returned 400 "model does not exist"), and
 * the ID buildGlmProviderConfig registers in OpenCode. */
export const GLM_FALLBACK_MODEL = 'glm-5.4';

/** Extra request fields for the GLM fallback. GLM 5.4 always reasons and defaults
 * to `max` effort, which risks the per-prompt review timeout. */
export const GLM_FALLBACK_BODY = { reasoning_effort: 'low' } as const;

/**
 * Build the review model order. Primary (proven direct provider) goes first —
 * the gateway hangs for minutes when its route is unhealthy, and a gateway-first
 * chain burns the per-model timeout on every review before reaching working
 * providers (observed tableoltd/rms#4002, 2026-09-14).
 */
export function resolveReviewModels(options: {
  primaryModel: ModelConfig;
  gatewayModel?: ModelConfig;
  glmApiKey?: string;
  fallbackModel: ModelConfig;
}): ModelConfig[] {
  const models = [options.primaryModel];

  if (options.gatewayModel && !models.some(
    (m) => m.providerID === options.gatewayModel!.providerID && m.modelID === options.gatewayModel!.modelID
  )) {
    models.push(options.gatewayModel);
  }

  if (options.glmApiKey?.trim() && !models.some((m) => m.providerID === 'glm')) {
    models.push({ providerID: 'glm', modelID: GLM_FALLBACK_MODEL });
  }

  if (!models.some(
    (m) => m.providerID === options.fallbackModel.providerID && m.modelID === options.fallbackModel.modelID
  )) {
    models.push(options.fallbackModel);
  }

  return models;
}

/** Provider identifiers with special handling. */
export type KnownProvider = 'kimi' | 'moonshot' | 'glm' | 'zhipu' | 'openai' | 'anthropic';

/**
 * Returns true when a provider speaks the OpenAI Chat Completions protocol
 * (same /chat/completions request/response shape). Kimi and OpenAI do;
 * Anthropic does not (handled by a dedicated code path).
 */
export function isOpenAICompatibleProvider(providerID: string): boolean {
  const id = providerID.toLowerCase();
  return id === 'openai' || id === 'kimi' || id === 'moonshot' || id === 'glm' || id === 'zhipu';
}

/**
 * Resolve the OpenAI-compatible baseURL for a provider.
 * Used by the direct-fetch LLM client (triage auto-fix).
 */
export function resolveOpenAIBaseURL(providerID: string): string {
  const id = providerID.toLowerCase();
  if (id === 'kimi' || id === 'moonshot') {
    return KIMI_BASE_URL;
  }
  if (id === 'glm' || id === 'zhipu') {
    return GLM_BASE_URL;
  }
  // 'openai' and any unknown OpenAI-compatible provider (proxies, gateways)
  return OPENAI_BASE_URL;
}

/**
 * Build a single OpenCode provider config entry for Kimi K3.
 *
 * Kimi Code is OpenAI-compatible, so we register it under the
 * OpenAI-compatible package with a custom `baseURL`. OpenCode routes
 * model IDs like "kimi/k3" to this provider by matching the provider key
 * ("kimi") to the configured provider.
 */
export function buildKimiProviderConfig(apiKey: string): Record<string, unknown> {
  return {
    package: OPENAI_COMPATIBLE_PACKAGE,
    name: 'Kimi K3',
    settings: {
      baseURL: KIMI_BASE_URL,
      apiKey,
    },
    models: {
      k3: {
        name: 'Kimi K3',
      },
    },
  };
}

/**
 * Build a single OpenCode provider config entry for GLM 5.4.
 */
export function buildGlmProviderConfig(apiKey: string): Record<string, unknown> {
  return {
    package: OPENAI_COMPATIBLE_PACKAGE,
    name: 'GLM 5.4',
    settings: {
      baseURL: GLM_BASE_URL,
      apiKey,
    },
    models: {
      [GLM_FALLBACK_MODEL]: {
        name: 'GLM 5.4',
        body: GLM_FALLBACK_BODY,
      },
    },
  };
}

/**
 * Build a full `opencodeConfig` object for the OpenCode sandbox, registering the
 * Kimi and GLM providers so OpenCode can route model IDs like "kimi/k3" or "glm/glm-5.4".
 */
export function buildOpencodeConfig(
  kimiApiKey?: string,
  glmApiKey?: string
): { providers: Record<string, unknown> } {
  const providers: Record<string, unknown> = {};
  if (kimiApiKey && kimiApiKey.trim()) {
    providers.kimi = buildKimiProviderConfig(kimiApiKey);
  }
  if (glmApiKey && glmApiKey.trim()) {
    providers.glm = buildGlmProviderConfig(glmApiKey);
  }
  return { providers };
}

/**
 * Resolve the fallback model config from env, defaulting to OpenAI gpt-4o.
 */
export function resolveFallbackModel(envFallback?: string): ModelConfig {
  const raw = (envFallback ?? DEFAULT_FALLBACK_MODEL).trim();
  if (!raw.includes('/')) {
    return { providerID: 'openai', modelID: raw };
  }
  const [providerID, ...rest] = raw.split('/');
  const modelID = rest.join('/').trim();
  if (!providerID.trim() || !modelID) {
    return { providerID: 'openai', modelID: 'gpt-4o' };
  }
  return { providerID: providerID.trim(), modelID };
}

/**
 * Select the API key for a provider from the available env-provided keys.
 * Used by the direct-fetch LLM client.
 */
export function selectApiKey(
  providerID: string,
  keys: { openai?: string; kimi?: string; glm?: string; anthropic?: string }
): string | undefined {
  const id = providerID.toLowerCase();
  if (id === 'kimi' || id === 'moonshot') {
    return keys.kimi ?? keys.openai;
  }
  if (id === 'glm' || id === 'zhipu') {
    return keys.glm ?? keys.openai;
  }
  if (id === 'anthropic') {
    return keys.anthropic ?? keys.openai;
  }
  // 'openai' and unknown OpenAI-compatible providers use the OpenAI key
  return keys.openai;
}
