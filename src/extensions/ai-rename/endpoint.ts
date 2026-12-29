// Endpoint URL validation, OpenAI/Anthropic request building, response parsing,
// `<think>` block stripping, and non-streaming HTTP client for OMG 1.x AI Rename.
// Pure TypeScript faithful to OMG's AIEndpoint.swift + AIHTTPClient.swift and
// Rex's ai_title.py proxy/security fixes.

import { redactContext, utf8ByteLength } from "./redactor";
import type {
  AiProviderKind,
  ClockHost,
  HttpHost,
  ResolvedEndpointConfig,
  TimerHandle,
} from "./types";

export const MAX_RESPONSE_BYTES = 256 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 1024;
export const ANTHROPIC_API_VERSION = "2023-06-01";

export type EndpointValidationErrorCode =
  | "empty"
  | "invalid_url"
  | "unsupported_scheme"
  | "credentials_in_url"
  | "query_not_allowed"
  | "insecure_remote_host"
  | "unsupported_protocol";

export class EndpointValidationError extends Error {
  readonly code: EndpointValidationErrorCode;

  constructor(code: EndpointValidationErrorCode, message: string) {
    super(message);
    this.name = "EndpointValidationError";
    this.code = code;
  }
}

export type AiHttpErrorCode =
  | "invalid_endpoint"
  | "redirected"
  | "http_status"
  | "response_too_large"
  | "malformed_response"
  | "truncated_output"
  | "empty_output"
  | "timeout"
  | "cancelled"
  | "network";

export interface AiHttpErrorOptions {
  readonly httpStatus?: number;
  readonly detail?: string;
  readonly validationCode?: EndpointValidationErrorCode;
}

export class AiHttpError extends Error {
  readonly code: AiHttpErrorCode;
  readonly httpStatus?: number;
  readonly detail?: string;
  readonly validationCode?: EndpointValidationErrorCode;

  constructor(code: AiHttpErrorCode, message: string, options?: AiHttpErrorOptions) {
    super(message);
    this.name = "AiHttpError";
    this.code = code;
    this.httpStatus = options?.httpStatus;
    this.detail = options?.detail;
    this.validationCode = options?.validationCode;
  }
}

export type OutputLimitField = "max_tokens" | "max_completion_tokens";

export interface BuiltHttpRequest {
  readonly url: string;
  readonly method: "POST";
  readonly headers: Record<string, string>;
  readonly body: string;
}

export interface ParsedModelResponse {
  readonly text: string;
  readonly truncated: boolean;
}

export interface CompleteTitleParams {
  readonly endpoint: ResolvedEndpointConfig;
  readonly system: string;
  readonly user: string;
  readonly maxOutputTokens?: number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly isCurrent?: () => boolean;
  readonly signal?: AbortSignal;
}

export interface CompleteTitleResult {
  readonly text: string;
  readonly rawText: string;
  readonly truncated: boolean;
  readonly httpStatus: number;
}

export interface AiHttpClientOptions {
  readonly http?: HttpHost;
  readonly clock?: ClockHost;
}

export interface AiHttpClient {
  completeTitle(params: CompleteTitleParams): Promise<CompleteTitleResult>;
  clearRetryCache(): void;
}

// ---------------------------------------------------------------------------
// Local Host Allowlist (Plain HTTP Guard)
// ---------------------------------------------------------------------------

function parseStrictIPv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    out.push(num);
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!];
}

function isLocalIPv4Octets(octets: readonly [number, number, number, number]): boolean {
  const [b0, b1] = octets;
  if (b0 === 127 || b0 === 10) return true;
  if (b0 === 192 && b1 === 168) return true;
  if (b0 === 169 && b1 === 254) return true;
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true;
  return false;
}

function parseIPv6Bytes(raw: string): Uint8Array | null {
  if (!raw.includes(":")) return null;
  const halves = raw.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string, allowIPv4Tail: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (allowIPv4Tail && i === tokens.length - 1 && tok.includes(".")) {
        const v4 = parseStrictIPv4(tok);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  let groups: number[];
  if (halves.length === 1) {
    const parsed = parseSide(halves[0]!, true);
    if (!parsed || parsed.length !== 8) return null;
    groups = parsed;
  } else {
    const left = parseSide(halves[0]!, false);
    const right = parseSide(halves[1]!, true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (groups[i]! >> 8) & 0xff;
    bytes[i * 2 + 1] = groups[i]! & 0xff;
  }
  return bytes;
}

/**
 * True iff `host` is a loopback, RFC1918 private, link-local, ULA, `.localhost`,
 * `.local`, or single-label local hostname eligible for plain `http://`.
 */
export function isLocalHost(host: string): boolean {
  let name = host.trim().toLowerCase();
  if (name.startsWith("[") && name.endsWith("]")) {
    name = name.slice(1, -1);
  }
  const zoneIdx = name.indexOf("%");
  if (zoneIdx !== -1) {
    name = name.slice(0, zoneIdx);
  }
  name = name.replace(/\.+$/, "");
  if (!name) return false;

  const v4 = parseStrictIPv4(name);
  if (v4) return isLocalIPv4Octets(v4);

  if (name.includes(":")) {
    const v6 = parseIPv6Bytes(name);
    if (!v6) return false;
    // IPv4-mapped IPv6 (::ffff:a.b.c.d)
    let isV4Mapped = true;
    for (let i = 0; i < 10; i += 1) {
      if (v6[i] !== 0) {
        isV4Mapped = false;
        break;
      }
    }
    if (isV4Mapped && v6[10] === 0xff && v6[11] === 0xff) {
      return isLocalIPv4Octets([v6[12]!, v6[13]!, v6[14]!, v6[15]!]);
    }
    // Loopback ::1
    let isLoopback = v6[15] === 1;
    for (let i = 0; i < 15 && isLoopback; i += 1) {
      if (v6[i] !== 0) isLoopback = false;
    }
    if (isLoopback) return true;
    // ULA fc00::/7 or link-local fe80::/10
    return (v6[0]! & 0xfe) === 0xfc || (v6[0]! === 0xfe && (v6[1]! & 0xc0) === 0x80);
  }

  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local")) {
    return true;
  }

  // Single-label local hostname; reject numeric packed IPv4 labels like "134744072".
  return !name.includes(".") && /^[a-z]/.test(name);
}

// ---------------------------------------------------------------------------
// Base URL Validation & Normalization
// ---------------------------------------------------------------------------

function extractRawAuthority(trimmedUrl: string): string {
  const afterScheme = trimmedUrl.slice(trimmedUrl.indexOf("://") + 3);
  const slashIdx = afterScheme.indexOf("/");
  return slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme;
}

function extractRawHostnameFromAuthority(authority: string): string {
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    return close >= 0 ? authority.slice(0, close + 1) : authority;
  }
  const colon = authority.lastIndexOf(":");
  return colon >= 0 ? authority.slice(0, colon) : authority;
}

/**
 * Validates and normalizes an AI endpoint base URL:
 * - trims, rejects whitespace, non-http(s), credentials (`@`), `?query`, `#fragment`
 * - restricts plain `http://` to local/private hosts (`isLocalHost`)
 * - lowercases scheme & host, strips trailing slashes and pasted `/chat/completions` or `/messages`
 */
export function validateBaseUrl(raw: string): string {
  if (typeof raw !== "string") {
    throw new EndpointValidationError("invalid_url", "The AI endpoint URL is not valid.");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new EndpointValidationError("empty", "Enter an AI endpoint URL.");
  }
  if (/\s/.test(trimmed)) {
    throw new EndpointValidationError("invalid_url", "The AI endpoint URL is not valid.");
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new EndpointValidationError("query_not_allowed", "Query strings and fragments are not allowed.");
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (!schemeMatch) {
    throw new EndpointValidationError("invalid_url", "The AI endpoint URL is not valid.");
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    throw new EndpointValidationError("unsupported_scheme", "Only http and https URLs are supported.");
  }

  const rawAuthority = extractRawAuthority(trimmed);
  if (!rawAuthority) {
    throw new EndpointValidationError("invalid_url", "The AI endpoint URL is not valid.");
  }
  if (rawAuthority.includes("@")) {
    throw new EndpointValidationError("credentials_in_url", "Credentials in the endpoint URL are not allowed.");
  }

  const rawHost = extractRawHostnameFromAuthority(rawAuthority).toLowerCase();
  // Reject packed numeric IPv4 labels (e.g. http://134744072 or http://2130706433) before WHATWG URL expands them.
  if (scheme === "http" && /^\d+$/.test(rawHost)) {
    throw new EndpointValidationError(
      "insecure_remote_host",
      "Plain HTTP is only allowed for loopback, private, or local hosts.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new EndpointValidationError("invalid_url", "The AI endpoint URL is not valid.");
  }

  if (parsed.username || parsed.password) {
    throw new EndpointValidationError("credentials_in_url", "Credentials in the endpoint URL are not allowed.");
  }
  if (parsed.search || parsed.hash) {
    throw new EndpointValidationError("query_not_allowed", "Query strings and fragments are not allowed.");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    throw new EndpointValidationError("invalid_url", "The AI endpoint URL is not valid.");
  }
  if (scheme === "http" && !isLocalHost(hostname)) {
    throw new EndpointValidationError(
      "insecure_remote_host",
      "Plain HTTP is only allowed for loopback, private, or local hosts.",
    );
  }

  let path = parsed.pathname || "";
  while (path.endsWith("/")) path = path.slice(0, -1);
  let stripped = true;
  while (stripped) {
    stripped = false;
    const lowerPath = path.toLowerCase();
    for (const suffix of ["/chat/completions", "/messages"]) {
      if (lowerPath.endsWith(suffix)) {
        path = path.slice(0, path.length - suffix.length);
        while (path.endsWith("/")) path = path.slice(0, -1);
        stripped = true;
      }
    }
  }

  const formattedHost =
    hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  const netloc = parsed.port ? `${formattedHost}:${parsed.port}` : formattedHost;
  return `${scheme}://${netloc}${path}`;
}

export function tryValidateBaseUrl(
  raw: string,
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly code: EndpointValidationErrorCode; readonly message: string } {
  try {
    return { ok: true, url: validateBaseUrl(raw) };
  } catch (err) {
    if (err instanceof EndpointValidationError) {
      return { ok: false, code: err.code, message: err.message };
    }
    return { ok: false, code: "invalid_url", message: "The AI endpoint URL is not valid." };
  }
}

// ---------------------------------------------------------------------------
// Request URL, Auth Headers & Body Builders
// ---------------------------------------------------------------------------

/**
 * Builds the concrete completion endpoint URL for OpenAI-compatible or Anthropic protocols.
 * - OpenAI: empty path -> `/v1/chat/completions`, else `<path>/chat/completions`.
 * - Anthropic: `<path>/messages` if path already ends with `/v1` (case-insensitive),
 *   else `<path>/v1/messages` (preventing `/v1/v1` duplication on proxies).
 */
export function buildRequestUrl(kind: AiProviderKind, baseURL: string): string {
  const normalized = validateBaseUrl(baseURL);
  const parsed = new URL(normalized);
  let path = parsed.pathname.replace(/\/+$/, "");

  if (kind === "openai") {
    if (!path) path = "/v1";
    return `${parsed.origin}${path}/chat/completions`;
  }
  if (kind === "anthropic") {
    if (!path.toLowerCase().endsWith("/v1")) {
      path = `${path}/v1`;
    }
    return `${parsed.origin}${path}/messages`;
  }
  throw new EndpointValidationError("unsupported_protocol", `Unsupported AI protocol: ${String(kind)}`);
}

/**
 * Builds protocol authentication headers (omitting empty keys; sending both
 * `x-api-key` and `Authorization: Bearer` for non-official Anthropic proxies).
 */
export function buildAuthHeaders(
  endpoint: Pick<ResolvedEndpointConfig, "kind" | "baseURL" | "apiKey">,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const apiKey = endpoint.apiKey.trim();

  if (endpoint.kind === "openai") {
    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }
    return headers;
  }

  headers["anthropic-version"] = ANTHROPIC_API_VERSION;
  if (apiKey) {
    headers["x-api-key"] = apiKey;
    let host = "";
    try {
      host = new URL(validateBaseUrl(endpoint.baseURL)).hostname.toLowerCase();
    } catch {
      host = "";
    }
    if (host !== "api.anthropic.com") {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }
  }
  return headers;
}

/**
 * Serializes the chat completion request payload.
 * Intentionally omits `temperature` for compatibility with reasoning models.
 */
export function buildRequestBody(
  kind: AiProviderKind,
  model: string,
  system: string,
  user: string,
  maxOutputTokens: number = DEFAULT_MAX_OUTPUT_TOKENS,
  outputLimitField: OutputLimitField = "max_tokens",
): string {
  const limit = Math.max(1, Math.round(maxOutputTokens));
  if (kind === "openai") {
    return JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      [outputLimitField]: limit,
    });
  }
  return JSON.stringify({
    model,
    system,
    messages: [{ role: "user", content: user }],
    max_tokens: limit,
  });
}

export function buildHttpRequest(
  endpoint: Pick<ResolvedEndpointConfig, "kind" | "baseURL" | "model" | "apiKey">,
  system: string,
  user: string,
  maxOutputTokens: number = DEFAULT_MAX_OUTPUT_TOKENS,
  outputLimitField: OutputLimitField = "max_tokens",
): BuiltHttpRequest {
  const url = buildRequestUrl(endpoint.kind, endpoint.baseURL);
  const auth = buildAuthHeaders(endpoint);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    ...auth,
  };
  const body = buildRequestBody(
    endpoint.kind,
    endpoint.model,
    system,
    user,
    maxOutputTokens,
    outputLimitField,
  );
  return { url, method: "POST", headers, body };
}

// ---------------------------------------------------------------------------
// Response Parsing, Think-Block Stripping & Error Scrubbing
// ---------------------------------------------------------------------------

/**
 * Drops closed `<think>...</think>` blocks case-insensitively.
 * An unterminated `<think` block hides the remainder of the output.
 */
export function stripThinkBlocks(text: string): string {
  if (!text) return "";
  let result = "";
  let remainder = text;
  let lower = remainder.toLowerCase();

  while (remainder.length > 0) {
    const openIdx = lower.indexOf("<think");
    if (openIdx === -1) {
      result += remainder;
      break;
    }
    result += remainder.slice(0, openIdx);
    const closeIdx = lower.indexOf("</think>", openIdx);
    if (closeIdx === -1) {
      break;
    }
    const after = closeIdx + "</think>".length;
    remainder = remainder.slice(after);
    lower = lower.slice(after);
  }

  return result.trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses an OpenAI-compatible chat completion JSON object.
 * Supports string `content` or `{ type: "text", text }` part arrays while ignoring
 * `reasoning` parts and `reasoning_content`.
 */
export function parseOpenAIResponse(payload: unknown): ParsedModelResponse {
  if (!isPlainObject(payload)) {
    throw new AiHttpError("malformed_response", "The AI endpoint response could not be read.");
  }
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0 || !isPlainObject(choices[0])) {
    throw new AiHttpError("malformed_response", "The AI endpoint response shape was unexpected.");
  }
  const choice = choices[0];
  const message = isPlainObject(choice.message) ? choice.message : null;
  const rawContent = message ? message.content : null;

  let text = "";
  if (typeof rawContent === "string") {
    text = rawContent;
  } else if (Array.isArray(rawContent)) {
    const parts: string[] = [];
    for (const part of rawContent) {
      if (isPlainObject(part) && part.type === "text" && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
    text = parts.join("");
  }

  return {
    text,
    truncated: choice.finish_reason === "length",
  };
}

/**
 * Parses an Anthropic Messages API JSON object, joining `type === "text"` blocks
 * and ignoring `thinking` blocks.
 */
export function parseAnthropicResponse(payload: unknown): ParsedModelResponse {
  if (!isPlainObject(payload) || !Array.isArray(payload.content)) {
    throw new AiHttpError("malformed_response", "The AI endpoint response shape was unexpected.");
  }
  const parts: string[] = [];
  for (const block of payload.content) {
    if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return {
    text: parts.join(""),
    truncated: payload.stop_reason === "max_tokens",
  };
}

/**
 * Produces a single-line, <= 300-char redacted error excerpt hiding any literal API key.
 */
export function formatErrorDetail(rawBody: string, apiKey?: string | null): string | undefined {
  if (!rawBody) return undefined;
  // Redact before truncating, including keys that cross a slice boundary.
  const clean = redactContext(rawBody, apiKey).replace(/\s+/g, " ").trim();
  return clean.slice(0, 300) || undefined;
}

// ---------------------------------------------------------------------------
// Non-Streaming HTTP Client
// ---------------------------------------------------------------------------

function createFallbackHttpHost(): HttpHost {
  return {
    fetch: (url, init) => fetch(url, init),
  };
}

function createFallbackClockHost(): ClockHost {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  };
}

export function createAiHttpClient(options: AiHttpClientOptions = {}): AiHttpClient {
  const http = options.http ?? createFallbackHttpHost();
  const clock = options.clock ?? createFallbackClockHost();
  const completionTokensModels = new Set<string>();

  function retryCacheKey(normalizedBaseUrl: string, model: string): string {
    return `${normalizedBaseUrl}|${model}`;
  }

  async function sendOnce(
    request: BuiltHttpRequest,
    timeoutMs: number,
    maxResponseBytes: number,
    externalSignal?: AbortSignal,
  ): Promise<{ status: number; bodyText: string }> {
    if (externalSignal?.aborted) {
      throw new AiHttpError("cancelled", "Request was cancelled.");
    }

    const controller = new AbortController();
    let timedOut = false;
    let timer: TimerHandle | null = null;

    const onExternalAbort = () => {
      controller.abort();
    };
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    if (timeoutMs > 0) {
      timer = clock.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }

    try {
      const response = await http.fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: controller.signal,
        redirect: "manual",
      });

      if (externalSignal?.aborted) {
        throw new AiHttpError("cancelled", "Request was cancelled.");
      }
      if (timedOut) {
        throw new AiHttpError("timeout", "The AI endpoint request timed out.");
      }

      if (response.status >= 300 && response.status < 400) {
        controller.abort();
        throw new AiHttpError(
          "redirected",
          "The AI endpoint answered with a redirect, which is refused.",
          { httpStatus: response.status },
        );
      }

      const contentLengthHeader = response.headers?.get("content-length");
      if (contentLengthHeader) {
        const declaredBytes = Number(contentLengthHeader);
        if (Number.isFinite(declaredBytes) && declaredBytes > maxResponseBytes) {
          controller.abort();
          throw new AiHttpError(
            "response_too_large",
            "The AI endpoint response was too large.",
            { httpStatus: response.status },
          );
        }
      }

      let bodyText: string;
      if (response.body) {
        // No Content-Length (including chunked responses) must not mean
        // buffering an entire untrusted response before enforcing the cap.
        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let size = 0;
        bodyText = "";
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maxResponseBytes) {
              void reader.cancel().catch(() => {});
              controller.abort();
              throw new AiHttpError("response_too_large", "The AI endpoint response was too large.", {
                httpStatus: response.status,
              });
            }
            bodyText += decoder.decode(value, { stream: true });
          }
          bodyText += decoder.decode();
        } finally {
          reader.releaseLock();
        }
      } else if (typeof response.arrayBuffer === "function") {
        const buf = await response.arrayBuffer();
        if (buf.byteLength > maxResponseBytes) {
          throw new AiHttpError(
            "response_too_large",
            "The AI endpoint response was too large.",
            { httpStatus: response.status },
          );
        }
        bodyText = new TextDecoder("utf-8").decode(buf);
      } else {
        bodyText = await response.text();
        if (utf8ByteLength(bodyText) > maxResponseBytes) {
          throw new AiHttpError(
            "response_too_large",
            "The AI endpoint response was too large.",
            { httpStatus: response.status },
          );
        }
      }

      if (externalSignal?.aborted) {
        throw new AiHttpError("cancelled", "Request was cancelled.");
      }
      if (timedOut) {
        throw new AiHttpError("timeout", "The AI endpoint request timed out.");
      }

      return { status: response.status, bodyText };
    } catch (err) {
      if (err instanceof AiHttpError) throw err;
      if (externalSignal?.aborted) {
        throw new AiHttpError("cancelled", "Request was cancelled.");
      }
      if (timedOut) {
        throw new AiHttpError("timeout", "The AI endpoint request timed out.");
      }
      throw new AiHttpError("network", "Could not reach the AI endpoint.");
    } finally {
      if (timer !== null) {
        clock.clearTimeout(timer);
      }
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  function parseCompletion(
    bodyText: string,
    kind: AiProviderKind,
    httpStatus: number,
  ): CompleteTitleResult {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(bodyText);
    } catch {
      throw new AiHttpError(
        "malformed_response",
        "The AI endpoint response could not be read.",
        { httpStatus },
      );
    }
    if (!isPlainObject(parsedJson)) {
      throw new AiHttpError(
        "malformed_response",
        "The AI endpoint response could not be read.",
        { httpStatus },
      );
    }

    const parsed =
      kind === "openai"
        ? parseOpenAIResponse(parsedJson)
        : parseAnthropicResponse(parsedJson);

    const stripped = stripThinkBlocks(parsed.text);
    if (!stripped) {
      if (parsed.truncated) {
        throw new AiHttpError(
          "truncated_output",
          "The AI endpoint used its whole output limit before finishing its answer.",
          { httpStatus },
        );
      }
      throw new AiHttpError(
        "empty_output",
        "The AI endpoint returned an empty answer.",
        { httpStatus },
      );
    }

    return {
      text: stripped,
      rawText: parsed.text,
      truncated: parsed.truncated,
      httpStatus,
    };
  }

  async function completeTitle(params: CompleteTitleParams): Promise<CompleteTitleResult> {
    const { endpoint, system, user, signal } = params;
    if (signal?.aborted) {
      throw new AiHttpError("cancelled", "Request was cancelled.");
    }

    let normalizedBaseUrl: string;
    try {
      normalizedBaseUrl = validateBaseUrl(endpoint.baseURL);
    } catch (err) {
      if (err instanceof EndpointValidationError) {
        throw new AiHttpError("invalid_endpoint", err.message, { validationCode: err.code });
      }
      throw new AiHttpError("invalid_endpoint", "The AI endpoint URL is not valid.");
    }

    const maxOutputTokens =
      params.maxOutputTokens ?? endpoint.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    const timeoutMs = params.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const maxResponseBytes = params.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    const cacheKey = retryCacheKey(normalizedBaseUrl, endpoint.model);

    let field: OutputLimitField =
      endpoint.kind === "openai" && completionTokensModels.has(cacheKey)
        ? "max_completion_tokens"
        : "max_tokens";

    const firstReq = buildHttpRequest(
      { ...endpoint, baseURL: normalizedBaseUrl },
      system,
      user,
      maxOutputTokens,
      field,
    );
    const firstResp = await sendOnce(firstReq, timeoutMs, maxResponseBytes, signal);

    if (firstResp.status < 200 || firstResp.status >= 300) {
      // Newer OpenAI models reject `max_tokens` with HTTP 400 mentioning `max_completion_tokens`.
      // Retry once and cache the model preference.
      if (
        endpoint.kind === "openai" &&
        firstResp.status === 400 &&
        field === "max_tokens" &&
        firstResp.bodyText.includes("max_completion_tokens")
      ) {
        if (params.isCurrent?.() === false) throw new AiHttpError("cancelled", "Request was cancelled.");
        completionTokensModels.add(cacheKey);
        field = "max_completion_tokens";
        const retryReq = buildHttpRequest(
          { ...endpoint, baseURL: normalizedBaseUrl },
          system,
          user,
          maxOutputTokens,
          field,
        );
        const retryResp = await sendOnce(retryReq, timeoutMs, maxResponseBytes, signal);
        if (retryResp.status < 200 || retryResp.status >= 300) {
          const detail = formatErrorDetail(retryResp.bodyText, endpoint.apiKey);
          throw new AiHttpError(
            "http_status",
            detail
              ? `The AI endpoint returned HTTP ${retryResp.status}: ${detail}`
              : `The AI endpoint returned HTTP ${retryResp.status}.`,
            { httpStatus: retryResp.status, detail },
          );
        }
        return parseCompletion(retryResp.bodyText, endpoint.kind, retryResp.status);
      }

      const detail = formatErrorDetail(firstResp.bodyText, endpoint.apiKey);
      throw new AiHttpError(
        "http_status",
        detail
          ? `The AI endpoint returned HTTP ${firstResp.status}: ${detail}`
          : `The AI endpoint returned HTTP ${firstResp.status}.`,
        { httpStatus: firstResp.status, detail },
      );
    }

    return parseCompletion(firstResp.bodyText, endpoint.kind, firstResp.status);
  }

  return {
    completeTitle,
    clearRetryCache: () => completionTokensModels.clear(),
  };
}
