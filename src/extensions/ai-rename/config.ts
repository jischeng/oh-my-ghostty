// Signal-backed configuration store, validation/clamping, secret-store
// separation, privacy opt-in readiness checks, and pure read-only legacy
// OMG / Rex config importers for OMG 1.x AI Rename.
//
// Security & privacy invariants:
// - API keys are NEVER written into `StorageHost` / config JSON.
// - `allowExternalRequests` defaults to `false` (explicit user opt-in gate).
// - Legacy importers are pure in-memory parsers: they never read disk files or
//   extract raw user credentials.

import { computed, signal, Storage, type Accessor } from "nsh";
import { buildRequestUrl, tryValidateBaseUrl } from "./endpoint";
import { redactContext, redactSecrets } from "./redactor";
import type {
  AiModelConfig,
  AiProviderConfig,
  AiProviderKind,
  AiRenameConfig,
  AiTitleRoute,
  ClockHost,
  LegacyImportResult,
  LegacyOmgSettingsInput,
  LegacyRexConfigInput,
  LegacyRexEndpointInput,
  ResolvedEndpointConfig,
  ResolvedTitleLanguage,
  SecretStoreHost,
  StorageHost,
  TimerHandle,
  TitleLanguage,
  TitleNamingMode,
} from "./types";

// ---------------------------------------------------------------------------
// Constants & Defaults
// ---------------------------------------------------------------------------

export const AI_RENAME_CONFIG_STORAGE_KEY = "omg.ai-rename.config.v1";
export const AI_RENAME_SECRET_KEY_PREFIX = "omg.ai-rename.provider.";
export const LEGACY_OMG_V1_PROVIDER_ID = "0A1E0D00-0000-4000-8000-000000000001";
export const LEGACY_REX_PROVIDER_ID = "rex-imported-title-provider";

export const MIN_TITLE_MAX_WIDTH = 12;
export const MAX_TITLE_MAX_WIDTH = 80;
export const DEFAULT_TITLE_MAX_WIDTH = 36;

export const MAX_PROVIDERS = 32;
export const MAX_MODELS_PER_PROVIDER = 500;
export const MAX_PROVIDER_ID_LEN = 128;
export const MAX_PROVIDER_NAME_LEN = 80;
export const MAX_BASE_URL_LEN = 2048;
export const MAX_MODEL_ID_LEN = 256;
export const MAX_CUSTOM_PROMPT_LEN = 2000;
export const MAX_TOKEN_LIMIT = 100_000_000;

export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000];

export const DEFAULT_AI_RENAME_CONFIG: AiRenameConfig = {
  enabled: true,
  mode: "generate",
  alwaysUseAI: false,
  language: "auto",
  maxWidth: DEFAULT_TITLE_MAX_WIDTH,
  customPrompt: "",
  allowExternalRequests: false,
  providers: [],
  route: null,
  requestTimeoutMs: 15_000,
  settleIntervalMs: 600_000,
  nativeGraceAttempts: 2,
  retryDelaysMs: [...DEFAULT_RETRY_DELAYS_MS],
  debounceDoneMs: 1_500,
  debounceWorkingMs: 3_000,
  maxInFlight: 2,
  maxQueueDepth: 64,
  breakerFailures: 3,
  breakerPauseMs: 300_000,
  maxOutputTokens: 1024,
};

// ---------------------------------------------------------------------------
// Default / Memory Host Factories
// ---------------------------------------------------------------------------

/** An editable provider id alone is not a credential boundary. Include the
 * protocol and the actual destination, including a reverse proxy's path. */
export function secretKeyForProvider(provider: Pick<AiProviderConfig, "id" | "kind" | "baseURL">): string {
  const endpoint = buildRequestUrl(provider.kind, provider.baseURL);
  return AI_RENAME_SECRET_KEY_PREFIX + JSON.stringify([provider.id, provider.kind, endpoint]);
}

export function createDefaultStorageHost(): StorageHost {
  return {
    getItem: (key) => Storage.getItem(key),
    setItem: (key, value) => Storage.setItem(key, value),
    removeItem: (key) => Storage.removeItem(key),
  };
}

export function createMemoryStorageHost(initial?: Record<string, string>): StorageHost {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    async getItem(key: string): Promise<string | null> {
      return data.has(key) ? data.get(key)! : null;
    },
    async setItem(key: string, value: string): Promise<void> {
      data.set(key, value);
    },
    async removeItem(key: string): Promise<void> {
      data.delete(key);
    },
  };
}

export function createMemorySecretStoreHost(initial?: Record<string, string>): SecretStoreHost {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    async has(key: string): Promise<boolean> {
      const value = data.get(key);
      return typeof value === "string" && value.length > 0;
    },
    async get(key: string): Promise<string | null> {
      return data.has(key) ? data.get(key)! : null;
    },
    async set(key: string, value: string): Promise<void> {
      if (!value) data.delete(key);
      else data.set(key, value);
    },
    async delete(key: string): Promise<void> {
      data.delete(key);
    },
  };
}

export function createSystemClockHost(): ClockHost {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  };
}

// ---------------------------------------------------------------------------
// Validation, Parsing & Normalization Helpers
// ---------------------------------------------------------------------------

function hasControlChars(text: string): boolean {
  return /[\x00-\x1f\x7f]/.test(text);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function clampMaxWidth(value: unknown): number {
  return clampInt(value, DEFAULT_TITLE_MAX_WIDTH, MIN_TITLE_MAX_WIDTH, MAX_TITLE_MAX_WIDTH);
}

/** Parses token limits from positive numbers or strings with `k`/`m`/`,`/`_`
 * suffixes (e.g. `"128k"`, `"1,024"`, `"2m"`), clamped to `1..100_000_000`. */
export function parseTokenLimit(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return Math.max(1, Math.min(MAX_TOKEN_LIMIT, Math.round(raw)));
  }
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/[,_\s]/g, "").toLowerCase();
  if (!cleaned) return null;
  const match = /^(\d+(?:\.\d+)?)([km])?$/.exec(cleaned);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const mult = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1;
  return Math.max(1, Math.min(MAX_TOKEN_LIMIT, Math.round(num * mult)));
}

function parseProviderKind(raw: unknown): AiProviderKind | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "openai" || norm === "openai-compatible" || norm === "openai_compatible") return "openai";
  if (norm === "anthropic" || norm === "claude") return "anthropic";
  return null;
}

function parseNamingMode(raw: unknown): TitleNamingMode | null {
  if (raw === "off" || raw === "native" || raw === "generate") return raw;
  return null;
}

export function parseTitleLanguage(raw: unknown): TitleLanguage | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "auto" || norm === "system") return "auto";
  if (
    norm === "zh" ||
    norm === "zh-cn" ||
    norm === "zh-hans" ||
    norm === "zh_cn" ||
    norm === "chinese" ||
    norm === "simplified chinese" ||
    norm.startsWith("zh-")
  ) {
    return "zh-CN";
  }
  if (norm === "en" || norm === "en-us" || norm === "en-gb" || norm === "english" || norm.startsWith("en-")) {
    return "en";
  }
  return null;
}

export function resolveEffectiveLanguage(language: TitleLanguage, locale?: string | null): ResolvedTitleLanguage {
  if (language === "zh-CN") return "zh-CN";
  if (language === "en") return "en";
  if (typeof locale === "string" && /^zh(?:[-_]|$)/i.test(locale.trim())) {
    return "zh-CN";
  }
  return "en";
}

function normalizeModelConfig(raw: unknown): AiModelConfig | null {
  if (typeof raw === "string") {
    const id = raw.trim();
    if (!id || id.length > MAX_MODEL_ID_LEN || hasControlChars(id)) return null;
    return { id };
  }
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string") return null;
  const id = obj.id.trim();
  if (!id || id.length > MAX_MODEL_ID_LEN || hasControlChars(id)) return null;
  const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim().slice(0, MAX_PROVIDER_NAME_LEN) : undefined;
  const contextWindow = parseTokenLimit(obj.contextWindow);
  const maxOutputTokens = parseTokenLimit(obj.maxOutputTokens);
  const out: AiModelConfig = { id };
  if (label) out.label = label;
  if (contextWindow != null) out.contextWindow = contextWindow;
  if (maxOutputTokens != null) out.maxOutputTokens = maxOutputTokens;
  return out;
}

/** Validates and normalizes a single provider entry (strips any accidental secret fields). */
export function normalizeProviderConfig(raw: unknown): AiProviderConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string") return null;
  const id = obj.id.trim();
  if (!id || id.length > MAX_PROVIDER_ID_LEN || hasControlChars(id)) return null;
  const kind = parseProviderKind(obj.kind ?? obj.protocol);
  if (!kind) return null;
  const rawBase = typeof obj.baseURL === "string" ? obj.baseURL : typeof obj.baseUrl === "string" ? obj.baseUrl : "";
  if (rawBase.length > MAX_BASE_URL_LEN || hasControlChars(rawBase) || redactSecrets(rawBase) !== rawBase) return null;
  const validated = tryValidateBaseUrl(rawBase);
  if (!validated.ok) return null;
  const baseURL = validated.url;
  const rawName = typeof obj.name === "string" ? obj.name.trim() : "";
  const name = (rawName || id).slice(0, MAX_PROVIDER_NAME_LEN);
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true;

  const models: AiModelConfig[] = [];
  const seenModels = new Set<string>();
  if (Array.isArray(obj.models)) {
    for (const item of obj.models) {
      if (models.length >= MAX_MODELS_PER_PROVIDER) break;
      const model = normalizeModelConfig(item);
      if (!model || seenModels.has(model.id)) continue;
      seenModels.add(model.id);
      models.push(model);
    }
  }

  return { id, name, kind, baseURL, enabled, models };
}

function normalizeRoute(raw: unknown, providers: readonly AiProviderConfig[]): AiTitleRoute | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind != null && obj.kind !== "provider") return null;
  const rawProviderId =
    typeof obj.providerId === "string"
      ? obj.providerId
      : typeof obj.provider === "string"
        ? obj.provider
        : "";
  const providerTrimmed = rawProviderId.trim();
  const model = typeof obj.model === "string" ? obj.model.trim() : "";
  if (!providerTrimmed || !model || model.length > MAX_MODEL_ID_LEN || hasControlChars(model)) return null;
  // Match provider ID case-insensitively (matches legacy UUID matching).
  const matched = providers.find((p) => p.id.toLowerCase() === providerTrimmed.toLowerCase());
  return {
    kind: "provider",
    providerId: matched ? matched.id : providerTrimmed,
    model,
  };
}

function normalizeRetryDelays(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) return [...DEFAULT_RETRY_DELAYS_MS];
  const out: number[] = [];
  for (const v of raw.slice(0, 12)) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      out.push(Math.min(120_000, Math.round(v)));
    }
  }
  return out.length > 0 ? out : [...DEFAULT_RETRY_DELAYS_MS];
}

/** Merges an arbitrary untrusted partial/persisted config over `base` with strict
 * clamping and validation. Never preserves stray `apiKey` fields. */
export function normalizeConfig(
  input: unknown,
  base: AiRenameConfig = DEFAULT_AI_RENAME_CONFIG,
): AiRenameConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return cloneConfig(base);
  }
  const obj = input as Record<string, unknown>;

  let providers: AiProviderConfig[];
  if (Array.isArray(obj.providers)) {
    providers = [];
    const seen = new Set<string>();
    for (const item of obj.providers) {
      if (providers.length >= MAX_PROVIDERS) break;
      const p = normalizeProviderConfig(item);
      if (!p) continue;
      const key = p.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      providers.push(p);
    }
  } else {
    providers = base.providers.map(cloneProvider);
  }

  let route: AiTitleRoute | null;
  if (obj.route !== undefined) {
    route = obj.route === null ? null : normalizeRoute(obj.route, providers);
  } else {
    route = base.route ? { ...base.route } : null;
  }

  const mode = parseNamingMode(obj.mode) ?? base.mode;
  const language = parseTitleLanguage(obj.language) ?? base.language;
  const customPrompt =
    typeof obj.customPrompt === "string"
      ? obj.customPrompt.replace(/\r\n/g, "\n").slice(0, MAX_CUSTOM_PROMPT_LEN)
      : base.customPrompt;

  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : base.enabled,
    mode,
    alwaysUseAI: typeof obj.alwaysUseAI === "boolean" ? obj.alwaysUseAI : base.alwaysUseAI,
    language,
    maxWidth: obj.maxWidth !== undefined ? clampMaxWidth(obj.maxWidth) : base.maxWidth,
    customPrompt,
    allowExternalRequests:
      typeof obj.allowExternalRequests === "boolean" ? obj.allowExternalRequests : base.allowExternalRequests,
    providers,
    route,
    requestTimeoutMs: clampInt(obj.requestTimeoutMs, base.requestTimeoutMs, 1_000, 120_000),
    settleIntervalMs: clampInt(obj.settleIntervalMs, base.settleIntervalMs, 0, 86_400_000),
    nativeGraceAttempts: clampInt(obj.nativeGraceAttempts, base.nativeGraceAttempts, 0, 10),
    retryDelaysMs: obj.retryDelaysMs !== undefined ? normalizeRetryDelays(obj.retryDelaysMs) : [...base.retryDelaysMs],
    debounceDoneMs: clampInt(obj.debounceDoneMs, base.debounceDoneMs, 0, 60_000),
    debounceWorkingMs: clampInt(obj.debounceWorkingMs, base.debounceWorkingMs, 0, 60_000),
    maxInFlight: clampInt(obj.maxInFlight, base.maxInFlight, 1, 16),
    maxQueueDepth: clampInt(obj.maxQueueDepth, base.maxQueueDepth, 1, 512),
    breakerFailures: clampInt(obj.breakerFailures, base.breakerFailures, 1, 20),
    breakerPauseMs: clampInt(obj.breakerPauseMs, base.breakerPauseMs, 0, 3_600_000),
    maxOutputTokens: clampInt(obj.maxOutputTokens, base.maxOutputTokens, 16, 16_384),
  };
}

function cloneProvider(provider: AiProviderConfig): AiProviderConfig {
  return {
    ...provider,
    models: provider.models.map((m) => ({ ...m })),
  };
}

export function cloneConfig(config: AiRenameConfig): AiRenameConfig {
  return {
    ...config,
    providers: config.providers.map(cloneProvider),
    route: config.route ? { ...config.route } : null,
    retryDelaysMs: [...config.retryDelaysMs],
  };
}

/** Returns the active enabled provider referenced by `config.route`, or `null`. */
export function resolveActiveProvider(config: AiRenameConfig): AiProviderConfig | null {
  if (!config.route || config.route.kind !== "provider") return null;
  if (!config.route.model.trim()) return null;
  const targetId = config.route.providerId.trim().toLowerCase();
  const provider = config.providers.find((p) => p.id.toLowerCase() === targetId);
  if (!provider || !provider.enabled) return null;
  if (!provider.baseURL.trim()) return null;
  return provider;
}

/** True ONLY when the extension is enabled, the user has explicitly opted in
 * (`allowExternalRequests === true`), and an enabled provider + model route is active. */
export function isExternalAiReady(config: AiRenameConfig): boolean {
  return config.enabled && config.allowExternalRequests && resolveActiveProvider(config) !== null;
}

/** Returns the effective `maxOutputTokens` for the selected provider/model. */
export function resolveRouteMaxOutputTokens(config: AiRenameConfig, provider: AiProviderConfig, modelId: string): number {
  const model = provider.models.find((m) => m.id === modelId);
  const limit = model?.maxOutputTokens;
  if (typeof limit === "number" && Number.isFinite(limit) && limit >= 16) {
    return Math.min(limit, MAX_TOKEN_LIMIT);
  }
  return config.maxOutputTokens;
}

// ---------------------------------------------------------------------------
// Pure Read-Only Legacy Config Importers (OMG 0.x & rex-ai-rename)
// ---------------------------------------------------------------------------

/** Pure parser for legacy OMG 0.x `settings.json` objects.
 * Never reads files from disk, never imports plaintext API keys, and always
 * keeps `allowExternalRequests: false` until explicit user opt-in. */
export function importLegacyOmgConfig(raw: unknown): LegacyImportResult {
  const warnings: string[] = [];
  const importedProviderIds: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { patch: {}, warnings: ["Legacy OMG config must be a JSON object."], importedProviderIds };
  }

  const input = raw as LegacyOmgSettingsInput;
  const patch: Partial<AiRenameConfig> = {
    allowExternalRequests: false,
  };

  const mode = parseNamingMode(input.agents?.sessionTitle?.mode);
  if (mode) patch.mode = mode;

  if (typeof input.agents?.sessionTitle?.alwaysUseAI === "boolean") {
    patch.alwaysUseAI = input.agents.sessionTitle.alwaysUseAI;
  }

  const lang = parseTitleLanguage(input.general?.language);
  if (lang) patch.language = lang;

  const providers: AiProviderConfig[] = [];
  const seen = new Set<string>();
  if (Array.isArray(input.ai?.providers)) {
    for (const rawProvider of input.ai.providers) {
      if (providers.length >= MAX_PROVIDERS) {
        warnings.push(`Legacy OMG providers truncated at limit (${MAX_PROVIDERS}).`);
        break;
      }
      if (rawProvider && typeof rawProvider.apiKey === "string" && rawProvider.apiKey.trim()) {
        warnings.push(`Ignored plaintext apiKey on provider "${rawProvider.name ?? rawProvider.id ?? "unknown"}"; store keys via SecretStoreHost.`);
      }
      const normalized = normalizeProviderConfig(rawProvider);
      if (!normalized) {
        warnings.push("Skipped invalid legacy OMG provider entry.");
        continue;
      }
      const key = normalized.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      providers.push(normalized);
      importedProviderIds.push(normalized.id);
    }
  }

  // Legacy v1 `ai.endpoint` fallback when `ai.providers` is empty/absent.
  if (providers.length === 0 && input.ai?.endpoint && typeof input.ai.endpoint === "object") {
    const ep = input.ai.endpoint;
    if (typeof ep.apiKey === "string" && ep.apiKey.trim()) {
      warnings.push("Ignored plaintext apiKey on legacy ai.endpoint; store keys via SecretStoreHost.");
    }
    const kind = parseProviderKind(ep.kind ?? ep.protocol) ?? "openai";
    const baseURL = (typeof ep.baseURL === "string" ? ep.baseURL : typeof ep.baseUrl === "string" ? ep.baseUrl : "").trim();
    const modelId = typeof ep.model === "string" ? ep.model.trim() : "";
    if (baseURL && !hasControlChars(baseURL)) {
      const migrated: AiProviderConfig = {
        id: LEGACY_OMG_V1_PROVIDER_ID,
        name: kind === "anthropic" ? "Anthropic (Imported)" : "OpenAI Compatible (Imported)",
        kind,
        baseURL: baseURL.slice(0, MAX_BASE_URL_LEN),
        enabled: true,
        models: modelId && !hasControlChars(modelId) ? [{ id: modelId.slice(0, MAX_MODEL_ID_LEN) }] : [],
      };
      providers.push(migrated);
      importedProviderIds.push(migrated.id);
      if (modelId && !hasControlChars(modelId)) {
        patch.route = { kind: "provider", providerId: migrated.id, model: modelId.slice(0, MAX_MODEL_ID_LEN) };
      }
    }
  }

  if (providers.length > 0) {
    patch.providers = providers;
  }

  const rawRoute = input.ai?.routes?.title;
  if (rawRoute && typeof rawRoute === "object") {
    if (rawRoute.kind === "agent") {
      warnings.push("Skipped legacy agent CLI route (only HTTP provider routes are imported).");
    } else {
      const normalizedRoute = normalizeRoute(rawRoute, providers);
      if (normalizedRoute) {
        patch.route = normalizedRoute;
      } else {
        warnings.push("Skipped incomplete legacy OMG title route.");
      }
    }
  }

  return { patch, warnings, importedProviderIds };
}

function pickRexEndpoint(input: LegacyRexConfigInput): LegacyRexEndpointInput | null {
  if (input.title && typeof input.title === "object") return input.title;
  if (input.ai_title && typeof input.ai_title === "object") return input.ai_title;
  if (Array.isArray(input.title_routes) && input.title_routes.length > 0) {
    const first = input.title_routes.find((r) => r && typeof r === "object" && (r.base_url || r.baseURL));
    if (first) return first;
  }
  if (input.routes?.title && typeof input.routes.title === "object") return input.routes.title;
  if (input.routes?.ai_title && typeof input.routes.ai_title === "object") return input.routes.ai_title;
  if (input.base_url || input.baseURL || input.model) {
    return {
      name: input.name,
      kind: input.kind,
      protocol: input.protocol,
      base_url: input.base_url,
      baseURL: input.baseURL,
      model: input.model,
      max_output_tokens: input.max_output_tokens,
      apiKey: input.apiKey,
      api_key: input.api_key,
    };
  }
  return null;
}

/** Pure parser for legacy `rex-ai-rename` `ai-rename.json` / `ai.json` objects.
 * Never reads files from disk, never imports plaintext API keys, and always
 * keeps `allowExternalRequests: false` until explicit user opt-in. */
export function importLegacyRexConfig(raw: unknown): LegacyImportResult {
  const warnings: string[] = [];
  const importedProviderIds: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { patch: {}, warnings: ["Legacy Rex config must be a JSON object."], importedProviderIds };
  }

  const input = raw as LegacyRexConfigInput;
  const patch: Partial<AiRenameConfig> = {
    allowExternalRequests: false,
  };

  if (typeof input.enabled === "boolean") patch.enabled = input.enabled;
  if (typeof input.auto_rename === "boolean") {
    patch.mode = input.auto_rename ? "generate" : "off";
  }

  const lang = parseTitleLanguage(input.language);
  if (lang) patch.language = lang;

  if (typeof input.max_width === "number") patch.maxWidth = clampMaxWidth(input.max_width);
  if (typeof input.custom_prompt === "string") {
    patch.customPrompt = input.custom_prompt.replace(/\r\n/g, "\n").slice(0, MAX_CUSTOM_PROMPT_LEN);
  }
  if (typeof input.max_in_flight === "number") {
    patch.maxInFlight = clampInt(input.max_in_flight, DEFAULT_AI_RENAME_CONFIG.maxInFlight, 1, 16);
  }
  if (typeof input.max_queue === "number") {
    patch.maxQueueDepth = clampInt(input.max_queue, DEFAULT_AI_RENAME_CONFIG.maxQueueDepth, 1, 512);
  }
  if (typeof input.debounce_done === "number" && Number.isFinite(input.debounce_done) && input.debounce_done >= 0) {
    patch.debounceDoneMs = clampInt(input.debounce_done * 1000, DEFAULT_AI_RENAME_CONFIG.debounceDoneMs, 0, 60_000);
  }
  if (typeof input.debounce_working === "number" && Number.isFinite(input.debounce_working) && input.debounce_working >= 0) {
    patch.debounceWorkingMs = clampInt(input.debounce_working * 1000, DEFAULT_AI_RENAME_CONFIG.debounceWorkingMs, 0, 60_000);
  }
  if (typeof input.settle_cooldown === "number" && Number.isFinite(input.settle_cooldown) && input.settle_cooldown >= 0) {
    patch.settleIntervalMs = clampInt(input.settle_cooldown * 1000, DEFAULT_AI_RENAME_CONFIG.settleIntervalMs, 0, 86_400_000);
  }
  if (typeof input.breaker_failures === "number") {
    patch.breakerFailures = clampInt(input.breaker_failures, DEFAULT_AI_RENAME_CONFIG.breakerFailures, 1, 20);
  }
  if (typeof input.breaker_pause === "number" && Number.isFinite(input.breaker_pause) && input.breaker_pause >= 0) {
    patch.breakerPauseMs = clampInt(input.breaker_pause * 1000, DEFAULT_AI_RENAME_CONFIG.breakerPauseMs, 0, 3_600_000);
  }
  const tokens = parseTokenLimit(input.max_output_tokens);
  if (tokens != null) {
    patch.maxOutputTokens = clampInt(tokens, DEFAULT_AI_RENAME_CONFIG.maxOutputTokens, 16, 16_384);
  }
  const timeoutSec =
    typeof input.async_timeout === "number" && Number.isFinite(input.async_timeout) && input.async_timeout > 0
      ? input.async_timeout
      : typeof input.sync_timeout === "number" && Number.isFinite(input.sync_timeout) && input.sync_timeout > 0
        ? input.sync_timeout
        : null;
  if (timeoutSec != null) {
    patch.requestTimeoutMs = clampInt(timeoutSec * 1000, DEFAULT_AI_RENAME_CONFIG.requestTimeoutMs, 1_000, 120_000);
  }

  const endpoint = pickRexEndpoint(input);
  if (endpoint) {
    if (
      (typeof endpoint.apiKey === "string" && endpoint.apiKey.trim()) ||
      (typeof endpoint.api_key === "string" && endpoint.api_key.trim())
    ) {
      warnings.push("Ignored plaintext apiKey in legacy Rex config; store keys via SecretStoreHost.");
    }
    const baseURL = (typeof endpoint.baseURL === "string" ? endpoint.baseURL : typeof endpoint.base_url === "string" ? endpoint.base_url : "").trim();
    const model = typeof endpoint.model === "string" ? endpoint.model.trim() : "";
    const kind = parseProviderKind(endpoint.kind ?? endpoint.protocol) ?? "openai";
    if (baseURL && !hasControlChars(baseURL)) {
      const id =
        typeof endpoint.id === "string" && endpoint.id.trim() && !hasControlChars(endpoint.id.trim())
          ? endpoint.id.trim().slice(0, MAX_PROVIDER_ID_LEN)
          : LEGACY_REX_PROVIDER_ID;
      const modelMaxOut = parseTokenLimit(endpoint.maxOutputTokens ?? endpoint.max_output_tokens);
      const modelEntry: AiModelConfig | null =
        model && !hasControlChars(model)
          ? { id: model.slice(0, MAX_MODEL_ID_LEN), ...(modelMaxOut != null ? { maxOutputTokens: modelMaxOut } : {}) }
          : null;
      const provider: AiProviderConfig = {
        id,
        name: (typeof endpoint.name === "string" && endpoint.name.trim() ? endpoint.name.trim() : "Rex AI (Imported)").slice(0, MAX_PROVIDER_NAME_LEN),
        kind,
        baseURL: baseURL.slice(0, MAX_BASE_URL_LEN),
        enabled: typeof endpoint.enabled === "boolean" ? endpoint.enabled : true,
        models: modelEntry ? [modelEntry] : [],
      };
      patch.providers = [provider];
      importedProviderIds.push(provider.id);
      if (modelEntry) {
        patch.route = { kind: "provider", providerId: provider.id, model: modelEntry.id };
      }
    }
  }

  return { patch, warnings, importedProviderIds };
}

// ---------------------------------------------------------------------------
// Signal-Backed Config Store
// ---------------------------------------------------------------------------

export interface ConfigChangeMeta {
  reason: string;
  secretChanged?: boolean;
}

export type ConfigChangeListener = (config: AiRenameConfig, meta: ConfigChangeMeta) => void;

export interface AiRenameConfigStoreOptions {
  storage?: StorageHost;
  secrets?: SecretStoreHost;
  storageKey?: string;
  clock?: ClockHost;
  /** Debounce delay for writing config JSON to `StorageHost` (default `150` ms; set `0` for immediate persist). */
  persistDelayMs?: number;
  initialConfig?: Partial<AiRenameConfig>;
  onChange?: ConfigChangeListener;
}

export interface AiRenameConfigStore {
  readonly config: Accessor<AiRenameConfig>;
  readonly loaded: Accessor<boolean>;
  readonly revision: Accessor<number>;
  /** Reactive map of `providerId -> hasSavedSecret` (never holds plaintext API keys). */
  readonly secretPresence: Accessor<Record<string, boolean>>;
  readonly activeProvider: Accessor<AiProviderConfig | null>;
  readonly externalAiReady: Accessor<boolean>;
  readonly privacyOptInRequired: Accessor<boolean>;

  load(): Promise<AiRenameConfig>;
  flush(): Promise<void>;
  update(patch: Partial<AiRenameConfig>, reason?: string): AiRenameConfig;
  setEnabled(enabled: boolean): void;
  setMode(mode: TitleNamingMode): void;
  setAlwaysUseAI(alwaysUseAI: boolean): void;
  setLanguage(language: TitleLanguage): void;
  setMaxWidth(maxWidth: number): void;
  setCustomPrompt(customPrompt: string): void;
  setAllowExternalRequests(allow: boolean): void;
  upsertProvider(provider: AiProviderConfig): AiProviderConfig | null;
  removeProvider(providerId: string): Promise<void>;
  setRoute(route: AiTitleRoute | null): void;
  setProviderApiKey(providerId: string, apiKey: string): Promise<void>;
  hasProviderApiKey(providerId: string): Promise<boolean>;
  getProviderApiKey(providerId: string): Promise<string | null>;
  refreshSecretPresence(): Promise<Record<string, boolean>>;
  resolveEndpoint(options?: { force?: boolean }): Promise<ResolvedEndpointConfig | null>;
  importLegacyOmg(raw: unknown): LegacyImportResult;
  importLegacyRex(raw: unknown): LegacyImportResult;
  reset(): void;
  subscribe(listener: ConfigChangeListener): () => void;
  dispose(): void;
}

export function createAiRenameConfigStore(options: AiRenameConfigStoreOptions = {}): AiRenameConfigStore {
  const storage = options.storage ?? createDefaultStorageHost();
  const secrets = options.secrets ?? createMemorySecretStoreHost();
  const storageKey = options.storageKey ?? AI_RENAME_CONFIG_STORAGE_KEY;
  const clock = options.clock ?? createSystemClockHost();
  const persistDelayMs = Math.max(0, options.persistDelayMs ?? 150);

  const initial = normalizeConfig(options.initialConfig, DEFAULT_AI_RENAME_CONFIG);
  const configSig = signal<AiRenameConfig>(initial);
  const loadedSig = signal<boolean>(false);
  const revisionSig = signal<number>(0);
  const secretPresenceSig = signal<Record<string, boolean>>({});

  const activeProvider = computed(() => resolveActiveProvider(configSig()));
  const externalAiReady = computed(() => isExternalAiReady(configSig()));
  const privacyOptInRequired = computed(() => {
    const c = configSig();
    return c.enabled && resolveActiveProvider(c) !== null && !c.allowExternalRequests;
  });

  const listeners = new Set<ConfigChangeListener>();
  if (options.onChange) listeners.add(options.onChange);

  let disposed = false;
  let saveTimer: TimerHandle | null = null;
  let pendingPersist: Promise<void> = Promise.resolve();
  let presenceEpoch = 0;
  const ephemeralKeys = new Set<string>();

  function notify(next: AiRenameConfig, meta: ConfigChangeMeta) {
    if (disposed) return;
    revisionSig.update((n) => n + 1);
    for (const listener of [...listeners]) {
      try {
        listener(next, meta);
      } catch {
        // Isolate subscriber errors so config updates stay reliable.
      }
    }
  }

  function serializeForStorage(cfg: AiRenameConfig): string {
    // Explicitly pick only non-secret fields to guarantee API keys never serialize.
    const provider = resolveActiveProvider(cfg);
    const ephemeral = provider && ephemeralKeys.has(secretKeyForProvider(provider));
    const safe: AiRenameConfig = {
      enabled: cfg.enabled,
      mode: cfg.mode,
      alwaysUseAI: cfg.alwaysUseAI,
      language: cfg.language,
      maxWidth: cfg.maxWidth,
      customPrompt: redactContext(cfg.customPrompt),
      allowExternalRequests: cfg.allowExternalRequests && !ephemeral,
      providers: cfg.providers.map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        baseURL: p.baseURL,
        enabled: p.enabled,
        models: p.models.map((m) => ({
          id: m.id,
          ...(m.label ? { label: m.label } : {}),
          ...(m.contextWindow != null ? { contextWindow: m.contextWindow } : {}),
          ...(m.maxOutputTokens != null ? { maxOutputTokens: m.maxOutputTokens } : {}),
        })),
      })),
      route: cfg.route ? { kind: "provider", providerId: cfg.route.providerId, model: cfg.route.model } : null,
      requestTimeoutMs: cfg.requestTimeoutMs,
      settleIntervalMs: cfg.settleIntervalMs,
      nativeGraceAttempts: cfg.nativeGraceAttempts,
      retryDelaysMs: [...cfg.retryDelaysMs],
      debounceDoneMs: cfg.debounceDoneMs,
      debounceWorkingMs: cfg.debounceWorkingMs,
      maxInFlight: cfg.maxInFlight,
      maxQueueDepth: cfg.maxQueueDepth,
      breakerFailures: cfg.breakerFailures,
      breakerPauseMs: cfg.breakerPauseMs,
      maxOutputTokens: cfg.maxOutputTokens,
    };
    return JSON.stringify(safe);
  }

  function writeNow(): Promise<void> {
    if (disposed) return Promise.resolve();
    const payload = serializeForStorage(configSig());
    pendingPersist = pendingPersist
      .catch(() => {})
      .then(() => storage.setItem(storageKey, payload))
      .catch(() => {});
    return pendingPersist;
  }

  function schedulePersist() {
    if (disposed) return;
    if (saveTimer !== null) {
      clock.clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (persistDelayMs === 0) {
      void writeNow();
      return;
    }
    saveTimer = clock.setTimeout(() => {
      saveTimer = null;
      void writeNow();
    }, persistDelayMs);
  }

  function keyForId(id: string): string | null {
    const p = configSig().providers.find((item) => item.id === id);
    return p ? secretKeyForProvider(p) : null;
  }

  async function refreshSecretPresence(): Promise<Record<string, boolean>> {
    const providers = configSig().providers;
    const revision = ++presenceEpoch;
    const entries = await Promise.all(
      providers.map(async (p) => {
        try {
          const present = await secrets.has(secretKeyForProvider(p));
          return [p.id, Boolean(present)] as const;
        } catch {
          return [p.id, false] as const;
        }
      }),
    );
    const map: Record<string, boolean> = {};
    for (const [id, present] of entries) map[id] = present;
    if (!disposed && revision === presenceEpoch) secretPresenceSig.set(map);
    return map;
  }

  async function load(): Promise<AiRenameConfig> {
    if (disposed) return configSig();
    try {
      const raw = await storage.getItem(storageKey);
      if (disposed) return configSig();
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        const merged = normalizeConfig(parsed, DEFAULT_AI_RENAME_CONFIG);
        configSig.set(merged);
      }
    } catch {
      // Damaged or unreadable storage safely retains current defaults.
    }
    if (!disposed) {
      loadedSig.set(true);
      await refreshSecretPresence();
    }
    return configSig();
  }

  async function flush(): Promise<void> {
    if (saveTimer !== null) {
      clock.clearTimeout(saveTimer);
      saveTimer = null;
      await writeNow();
      return;
    }
    await pendingPersist;
  }

  function update(patch: Partial<AiRenameConfig>, reason = "update"): AiRenameConfig {
    if (disposed) return configSig();
    const previous = configSig();
    const next = normalizeConfig(patch, previous);
    const oldTarget = resolveActiveProvider(previous);
    const newTarget = resolveActiveProvider(next);
    if ((oldTarget && secretKeyForProvider(oldTarget)) !== (newTarget && secretKeyForProvider(newTarget))) {
      // Explicit consent is specific to a destination. Editing a provider
      // while the app is running cannot send the old context to a new URL.
      next.allowExternalRequests = false;
    }
    configSig.set(next);
    if (patch.providers) {
      secretPresenceSig.set({});
      void refreshSecretPresence();
    }
    schedulePersist();
    notify(next, { reason });
    return next;
  }

  function upsertProvider(provider: AiProviderConfig): AiProviderConfig | null {
    if (disposed) return null;
    const normalized = normalizeProviderConfig(provider);
    if (!normalized) return null;
    const cur = configSig();
    const idx = cur.providers.findIndex((p) => p.id.toLowerCase() === normalized.id.toLowerCase());
    if (idx < 0 && cur.providers.length >= MAX_PROVIDERS) return null;
    const nextProviders =
      idx >= 0
        ? cur.providers.map((p, i) => (i === idx ? normalized : p))
        : [...cur.providers, normalized];
    update({ providers: nextProviders }, "upsertProvider");
    return normalized;
  }

  async function removeProvider(providerId: string): Promise<void> {
    if (disposed) return;
    const target = providerId.trim().toLowerCase();
    const cur = configSig();
    const existing = cur.providers.find((p) => p.id.toLowerCase() === target);
    const nextProviders = cur.providers.filter((p) => p.id.toLowerCase() !== target);
    const nextRoute =
      cur.route && cur.route.providerId.toLowerCase() === target ? null : cur.route;
    update({ providers: nextProviders, route: nextRoute }, "removeProvider");
    if (existing) {
      const secretId = existing.id;
      try {
        await secrets.delete(secretKeyForProvider(existing));
      } catch {
        // Ignore secret deletion errors during provider removal.
      }
      if (!disposed) {
        secretPresenceSig.update((prev) => {
          const copy = { ...prev };
          delete copy[secretId];
          return copy;
        });
      }
    }
  }

  async function setProviderApiKey(providerId: string, apiKey: string): Promise<void> {
    if (disposed) return;
    const id = providerId.trim();
    if (!id) return;
    const trimmed = apiKey.trim();
    const key = keyForId(id);
    if (!key) throw new Error("Save the provider before entering an API key.");
    if (!trimmed) {
      await secrets.delete(key);
      ephemeralKeys.delete(key);
      if (!disposed && key === keyForId(id)) {
        presenceEpoch++;
        secretPresenceSig.update((prev) => ({ ...prev, [id]: false }));
        // Clearing a key also revokes permission to send without it.
        if (resolveActiveProvider(configSig())?.id === id) update({ allowExternalRequests: false }, "secretDeleted");
        notify(configSig(), { reason: "secretDeleted", secretChanged: true });
      }
      return;
    }
    if (hasControlChars(trimmed)) {
      throw new Error("API key must not contain control characters or line breaks.");
    }
    await secrets.set(key, trimmed);
    if (secrets.ephemeral) ephemeralKeys.add(key);
    if (!disposed && key === keyForId(id)) {
      presenceEpoch++;
      if (secrets.ephemeral) schedulePersist();
      secretPresenceSig.update((prev) => ({ ...prev, [id]: true }));
      notify(configSig(), { reason: "secretUpdated", secretChanged: true });
    }
  }

  async function hasProviderApiKey(providerId: string): Promise<boolean> {
    const id = providerId.trim();
    if (!id) return false;
    try {
      const key = keyForId(id);
      if (!key || disposed) return false;
      const present = await secrets.has(key);
      if (!disposed && key === keyForId(id)) {
        secretPresenceSig.update((prev) => ({ ...prev, [id]: Boolean(present) }));
      }
      return Boolean(present);
    } catch {
      return false;
    }
  }

  async function getProviderApiKey(providerId: string): Promise<string | null> {
    const id = providerId.trim();
    if (!id) return null;
    try {
      const key = keyForId(id);
      if (!key || disposed) return null;
      const val = await secrets.get(key);
      return !disposed && key === keyForId(id) && val?.trim() ? val.trim() : null;
    } catch {
      return null;
    }
  }

  async function resolveEndpoint(opts?: { force?: boolean }): Promise<ResolvedEndpointConfig | null> {
    const cfg = configSig();
    if (!cfg.enabled) return null;
    if (!cfg.allowExternalRequests) return null;
    if (!opts?.force && cfg.mode !== "generate") return null;
    const provider = resolveActiveProvider(cfg);
    if (!provider || !cfg.route) return null;
    const model = cfg.route.model.trim();
    if (!model) return null;
    let apiKey: string;
    try {
      apiKey = (await secrets.get(secretKeyForProvider(provider)))?.trim() ?? "";
    } catch {
      // Denial of Keychain access never turns into an anonymous request.
      return null;
    }
    if (disposed || cfg !== configSig() || (!apiKey && secretPresenceSig()[provider.id])) return null;
    return {
      providerId: provider.id,
      providerName: provider.name,
      kind: provider.kind,
      baseURL: provider.baseURL,
      model,
      apiKey,
      maxOutputTokens: resolveRouteMaxOutputTokens(cfg, provider, model),
    };
  }

  function applyLegacyImport(result: LegacyImportResult, reason: string): LegacyImportResult {
    if (Object.keys(result.patch).length > 0) {
      // Never auto-enable external requests via legacy import.
      update({ ...result.patch, allowExternalRequests: false }, reason);
    }
    return result;
  }

  function reset() {
    if (disposed) return;
    const next = cloneConfig(DEFAULT_AI_RENAME_CONFIG);
    configSig.set(next);
    secretPresenceSig.set({});
    schedulePersist();
    notify(next, { reason: "reset" });
  }

  function subscribe(listener: ConfigChangeListener): () => void {
    if (disposed) return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (saveTimer !== null) {
      clock.clearTimeout(saveTimer);
      saveTimer = null;
    }
    listeners.clear();
  }

  return {
    config: configSig,
    loaded: loadedSig,
    revision: revisionSig,
    secretPresence: secretPresenceSig,
    activeProvider,
    externalAiReady,
    privacyOptInRequired,
    load,
    flush,
    update,
    setEnabled: (enabled) => void update({ enabled }, "setEnabled"),
    setMode: (mode) => void update({ mode }, "setMode"),
    setAlwaysUseAI: (alwaysUseAI) => void update({ alwaysUseAI }, "setAlwaysUseAI"),
    setLanguage: (language) => void update({ language }, "setLanguage"),
    setMaxWidth: (maxWidth) => void update({ maxWidth: clampMaxWidth(maxWidth) }, "setMaxWidth"),
    setCustomPrompt: (customPrompt) => void update({ customPrompt }, "setCustomPrompt"),
    setAllowExternalRequests: (allowExternalRequests) =>
      void update({ allowExternalRequests }, "setAllowExternalRequests"),
    upsertProvider,
    removeProvider,
    setRoute: (route) => void update({ route }, "setRoute"),
    setProviderApiKey,
    hasProviderApiKey,
    getProviderApiKey,
    refreshSecretPresence,
    resolveEndpoint,
    importLegacyOmg: (raw) => applyLegacyImport(importLegacyOmgConfig(raw), "importLegacyOmg"),
    importLegacyRex: (raw) => applyLegacyImport(importLegacyRexConfig(raw), "importLegacyRex"),
    reset,
    subscribe,
    dispose,
  };
}
