// Comprehensive unit tests for AI Rename HTTP endpoint validation/client and
// AiTitleService (opt-in privacy gating, XML framing, concurrency/priority queue,
// circuit breaker, timeouts, cancellation, and teardown).
// Covers full parity with OMG AIEndpointTests, AIHTTPClientTests, AITitleServiceTests,
// and Rex TestAIEndpoint / TestCurlHTTPIntegration.

import { describe, expect, test } from "nsh/test";
import {
  DEFAULT_AI_RENAME_CONFIG,
  createAiRenameConfigStore,
  createMemorySecretStoreHost,
  createMemoryStorageHost,
} from "../src/extensions/ai-rename/config";
import {
  AiHttpError,
  EndpointValidationError,
  MAX_RESPONSE_BYTES,
  buildAuthHeaders,
  buildHttpRequest,
  buildRequestUrl,
  createAiHttpClient,
  isLocalHost,
  parseAnthropicResponse,
  parseOpenAIResponse,
  stripThinkBlocks,
  validateBaseUrl,
} from "../src/extensions/ai-rename/endpoint";
import {
  buildTitleSystemPrompt,
  buildTitleUserMessage,
  createAiTitleService,
} from "../src/extensions/ai-rename/service";
import type {
  AiRenameConfig,
  ClockHost,
  HttpHost,
  HttpRequestInit,
  HttpResponseLike,
  ResolvedEndpointConfig,
  TimerHandle,
  TitleGenerationRequest,
} from "../src/extensions/ai-rename/types";

// ---------------------------------------------------------------------------
// Deterministic Test Doubles (FakeClock + MockHttp + Deferred Gates)
// ---------------------------------------------------------------------------

interface ScheduledTimer {
  id: number;
  at: number;
  fn: () => void;
  cleared: boolean;
}

class FakeClock implements ClockHost {
  private currentMs: number;
  private nextId = 1;
  private timers: ScheduledTimer[] = [];

  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const entry: ScheduledTimer = {
      id: this.nextId++,
      at: this.currentMs + Math.max(0, ms),
      fn,
      cleared: false,
    };
    this.timers.push(entry);
    return entry.id as unknown as TimerHandle;
  }

  clearTimeout(handle: TimerHandle): void {
    const id = handle as unknown as number;
    for (const t of this.timers) {
      if (t.id === id) t.cleared = true;
    }
    this.timers = this.timers.filter((t) => !t.cleared);
  }

  advance(ms: number): void {
    const target = this.currentMs + ms;
    while (true) {
      const active = this.timers
        .filter((t) => !t.cleared && t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id);
      const next = active[0];
      if (!next) break;
      next.cleared = true;
      this.timers = this.timers.filter((t) => !t.cleared);
      this.currentMs = next.at;
      next.fn();
    }
    this.currentMs = target;
  }

  activeTimerCount(): number {
    return this.timers.filter((t) => !t.cleared).length;
  }
}

interface RecordedRequest {
  url: string;
  init?: HttpRequestInit;
  bodyJson: Record<string, unknown> | null;
}

function makeResponse(
  status: number,
  body: string | Record<string, unknown>,
  headers: Record<string, string> = {},
): HttpResponseLike {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const lowerHeaders = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) {
    lowerHeaders.set(k.toLowerCase(), v);
  }
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => lowerHeaders.get(name.toLowerCase()) ?? null,
    },
    text: async () => text,
  };
}

function openAiBody(
  content: unknown,
  finishReason = "stop",
  extraMessage: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    choices: [
      {
        message: { content, ...extraMessage },
        finish_reason: finishReason,
      },
    ],
  };
}

function anthropicBody(
  blocks: Array<Record<string, unknown>>,
  stopReason = "end_turn",
): Record<string, unknown> {
  return {
    content: blocks,
    stop_reason: stopReason,
  };
}

function createMockHttp(
  handler: (url: string, init?: HttpRequestInit) => Promise<HttpResponseLike> | HttpResponseLike,
): { http: HttpHost; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const http: HttpHost = {
    async fetch(url, init) {
      let bodyJson: Record<string, unknown> | null = null;
      if (init?.body) {
        try {
          bodyJson = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          bodyJson = null;
        }
      }
      requests.push({ url, init, bodyJson });
      return await handler(url, init);
    },
  };
  return { http, requests };
}

function makeEndpoint(overrides: Partial<ResolvedEndpointConfig> = {}): ResolvedEndpointConfig {
  return {
    providerId: "prov-1",
    providerName: "Test Provider",
    kind: "openai",
    baseURL: "https://api.example.com",
    model: "test-model",
    apiKey: "test-key",
    maxOutputTokens: 1024,
    ...overrides,
  };
}

function makeEnabledConfig(overrides: Partial<AiRenameConfig> = {}): AiRenameConfig {
  return {
    ...DEFAULT_AI_RENAME_CONFIG,
    enabled: true,
    mode: "generate",
    allowExternalRequests: true,
    ...overrides,
  };
}

function makeRequest(overrides: Partial<TitleGenerationRequest> = {}): TitleGenerationRequest {
  return {
    firstPrompt: "Fix the flaky inbox sorting test",
    language: "en",
    maxWidth: 36,
    ...overrides,
  };
}

function flushMicrotasks(turns = 24): Promise<void> {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i += 1) {
    p = p.then(() => {});
  }
  return p;
}

async function waitForCondition(predicate: () => boolean, maxTurns = 64): Promise<void> {
  for (let i = 0; i < maxTurns; i += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// 1. Endpoint URL Validation & Protocol Request Building (#11–#13)
// ---------------------------------------------------------------------------

describe("Endpoint URL validation, plain HTTP allowlist, and request builders", () => {
  test("normalizes trailing slashes, pasted paths, and scheme/host case", () => {
    const cases: Array<[string, string]> = [
      ["https://api.example.com", "https://api.example.com"],
      ["https://api.example.com/", "https://api.example.com"],
      ["  https://api.example.com///  ", "https://api.example.com"],
      ["https://api.example.com/v1/", "https://api.example.com/v1"],
      ["https://api.example.com/v1/chat/completions", "https://api.example.com/v1"],
      ["https://api.example.com/chat/completions/", "https://api.example.com"],
      ["https://api.example.com/v1/messages", "https://api.example.com/v1"],
      ["HTTPS://API.EXAMPLE.COM/v1", "https://api.example.com/v1"],
    ];
    for (const [raw, expected] of cases) {
      expect(validateBaseUrl(raw)).toBe(expected);
    }
  });

  test("rejects unsupported schemes, credentials, queries, fragments, and invalid shapes", () => {
    const bad: Array<[string, string]> = [
      ["   ", "empty"],
      ["ftp://api.example.com", "unsupported_scheme"],
      ["https://user:secret@api.example.com", "credentials_in_url"],
      ["https://api.example.com/?key=1", "query_not_allowed"],
      ["https://api.example.com/#frag", "query_not_allowed"],
      ["not a url", "invalid_url"],
    ];
    for (const [raw, expectedCode] of bad) {
      let caught: EndpointValidationError | null = null;
      try {
        validateBaseUrl(raw);
      } catch (err) {
        if (err instanceof EndpointValidationError) caught = err;
      }
      expect(caught).not.toBeNull();
      expect(caught?.code).toBe(expectedCode);
    }
  });

  test("limits plain http:// strictly to loopback, RFC1918, link-local, ULA, and local hostnames", () => {
    for (const host of [
      "http://127.0.0.1",
      "http://localhost",
      "http://localhost:11434",
      "http://10.1.2.3",
      "http://192.168.0.10",
      "http://172.16.0.1",
      "http://172.31.255.1",
      "http://169.254.1.1",
      "http://[::1]",
      "http://my-mac.local",
      "http://devbox",
    ]) {
      expect(validateBaseUrl(`${host}/v1`).startsWith("http://")).toBe(true);
    }

    expect(isLocalHost("::1")).toBe(true);
    expect(isLocalHost("fe80::1%en0")).toBe(true);
    expect(isLocalHost("fd00:ec2::254")).toBe(true);
    expect(isLocalHost("::ffff:127.0.0.1")).toBe(true);
    expect(isLocalHost("2606:4700::1111")).toBe(false);

    for (const host of [
      "api.example.com",
      "8.8.8.8",
      "172.32.0.1",
      "134744072",
      "2130706433",
      "example.com.local.evil",
    ]) {
      expect(isLocalHost(host)).toBe(false);
      let caught: EndpointValidationError | null = null;
      try {
        validateBaseUrl(`http://${host}`);
      } catch (err) {
        if (err instanceof EndpointValidationError) caught = err;
      }
      expect(caught?.code).toBe("insecure_remote_host");
    }
  });

  test("builds OpenAI and Anthropic request URLs (no /v1/v1) and auth headers accurately", () => {
    expect(buildRequestUrl("openai", "https://api.example.com")).toBe(
      "https://api.example.com/v1/chat/completions",
    );
    expect(buildRequestUrl("openai", "https://api.example.com/v1")).toBe(
      "https://api.example.com/v1/chat/completions",
    );
    expect(buildRequestUrl("openai", "https://proxy.example.com/openai")).toBe(
      "https://proxy.example.com/openai/chat/completions",
    );

    const anthropicUrls: Array<[string, string]> = [
      ["https://api.anthropic.com", "https://api.anthropic.com/v1/messages"],
      ["https://api.anthropic.com/v1", "https://api.anthropic.com/v1/messages"],
      ["https://api.anthropic.com/v1/", "https://api.anthropic.com/v1/messages"],
      ["https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/messages"],
      ["https://proxy.example.com/anthropic", "https://proxy.example.com/anthropic/v1/messages"],
      ["https://proxy.example.com/anthropic/v1", "https://proxy.example.com/anthropic/v1/messages"],
      ["https://proxy.example.com/myv1", "https://proxy.example.com/myv1/v1/messages"],
    ];
    for (const [base, expected] of anthropicUrls) {
      expect(buildRequestUrl("anthropic", base)).toBe(expected);
    }

    expect(buildAuthHeaders(makeEndpoint({ kind: "openai", apiKey: "k1" }))).toEqual({
      Authorization: "Bearer k1",
    });
    expect(buildAuthHeaders(makeEndpoint({ kind: "openai", apiKey: "" }))).toEqual({});

    expect(
      buildAuthHeaders(
        makeEndpoint({ kind: "anthropic", baseURL: "https://api.anthropic.com", apiKey: "ak" }),
      ),
    ).toEqual({
      "anthropic-version": "2023-06-01",
      "x-api-key": "ak",
    });

    expect(
      buildAuthHeaders(
        makeEndpoint({ kind: "anthropic", baseURL: "https://proxy.example.com", apiKey: "pk" }),
      ),
    ).toEqual({
      "anthropic-version": "2023-06-01",
      "x-api-key": "pk",
      Authorization: "Bearer pk",
    });

    const built = buildHttpRequest(makeEndpoint(), "sys", "usr", 1024);
    const parsedBody = JSON.parse(built.body) as Record<string, unknown>;
    expect(parsedBody.temperature).toBeUndefined();
    expect(parsedBody.max_tokens).toBe(1024);
  });
});

// ---------------------------------------------------------------------------
// 2. HTTP Client Wire Behavior, Retry, Parsing & Security (#14–#17)
// ---------------------------------------------------------------------------

describe("AiHttpClient protocol handling, retry, parsing, timeout, and security", () => {
  test("retries OpenAI HTTP 400 with max_completion_tokens once and remembers per baseURL+model", async () => {
    const { http, requests } = createMockHttp((_url, init) => {
      const parsed = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      if ("max_completion_tokens" in parsed) {
        return makeResponse(200, openAiBody("Retried title"));
      }
      return makeResponse(400, {
        error: {
          message:
            "Unsupported parameter: 'max_tokens' is not supported. Use 'max_completion_tokens' instead.",
        },
      });
    });

    const client = createAiHttpClient({ http, clock: new FakeClock() });
    const ep = makeEndpoint();

    const first = await client.completeTitle({ endpoint: ep, system: "sys", user: "first" });
    expect(first.text).toBe("Retried title");
    expect(requests.length).toBe(2);
    expect(requests[0]!.bodyJson?.max_tokens).toBe(1024);
    expect(requests[1]!.bodyJson?.max_completion_tokens).toBe(1024);
    expect(requests[1]!.bodyJson?.max_tokens).toBeUndefined();

    // Cached preference avoids a wasted 400 round trip on the next call.
    const second = await client.completeTitle({ endpoint: ep, system: "sys", user: "second" });
    expect(second.text).toBe("Retried title");
    expect(requests.length).toBe(3);
    expect(requests[2]!.bodyJson?.max_completion_tokens).toBe(1024);
  });

  test("does not retry other 400/429/500 statuses and scrubs literal API key from error details", async () => {
    const secret = "my-custom-literal-key-42";
    const { http, requests } = createMockHttp(() =>
      makeResponse(401, { error: `Invalid API key: ${secret}` }),
    );
    const client = createAiHttpClient({ http, clock: new FakeClock() });

    let caught: AiHttpError | null = null;
    try {
      await client.completeTitle({
        endpoint: makeEndpoint({ apiKey: secret }),
        system: "sys",
        user: "usr",
      });
    } catch (err) {
      if (err instanceof AiHttpError) caught = err;
    }

    expect(requests.length).toBe(1);
    expect(caught?.code).toBe("http_status");
    expect(caught?.httpStatus).toBe(401);
    expect(caught?.detail).not.toContain(secret);
    expect(caught?.detail).toContain("[REDACTED]");
  });

  test("parses OpenAI text parts, ignores reasoning, parses Anthropic blocks, and strips <think>", async () => {
    expect(
      parseOpenAIResponse(
        openAiBody(
          [
            { type: "text", text: "Inbox " },
            { type: "reasoning", text: "hidden" },
            { type: "text", text: "polish" },
          ],
          "stop",
          { reasoning_content: "private chain" },
        ),
      ),
    ).toEqual({ text: "Inbox polish", truncated: false });

    expect(
      parseAnthropicResponse(
        anthropicBody([
          { type: "thinking", thinking: "internal" },
          { type: "text", text: "Polish " },
          { type: "text", text: "the inbox" },
        ]),
      ),
    ).toEqual({ text: "Polish the inbox", truncated: false });

    expect(stripThinkBlocks("<think>options</think>Name the tab")).toBe("Name the tab");
    expect(stripThinkBlocks("<THINK>x</THINK>Title")).toBe("Title");
    expect(stripThinkBlocks("<think>unterminated")).toBe("");
    expect(stripThinkBlocks("Title <think>open")).toBe("Title");

    const { http } = createMockHttp(() =>
      makeResponse(200, openAiBody("<think>still thinking", "length")),
    );
    const client = createAiHttpClient({ http, clock: new FakeClock() });
    await expect(
      client.completeTitle({ endpoint: makeEndpoint(), system: "s", user: "u" }),
    ).rejects.toMatchObject({ code: "truncated_output" });
  });

  test("refuses 3xx redirects, oversized responses, malformed JSON, plain remote HTTP, and pre-aborted signals", async () => {
    const { http: redirectHttp } = createMockHttp(() =>
      makeResponse(302, "Moved", { location: "https://evil.example.com" }),
    );
    const redirectClient = createAiHttpClient({ http: redirectHttp, clock: new FakeClock() });
    await expect(
      redirectClient.completeTitle({ endpoint: makeEndpoint(), system: "s", user: "u" }),
    ).rejects.toMatchObject({ code: "redirected" });

    const { http: hugeHttp } = createMockHttp(() =>
      makeResponse(200, "x".repeat(MAX_RESPONSE_BYTES + 1)),
    );
    const hugeClient = createAiHttpClient({ http: hugeHttp, clock: new FakeClock() });
    await expect(
      hugeClient.completeTitle({ endpoint: makeEndpoint(), system: "s", user: "u" }),
    ).rejects.toMatchObject({ code: "response_too_large" });

    const { http: badJsonHttp } = createMockHttp(() => makeResponse(200, "not json"));
    const badJsonClient = createAiHttpClient({ http: badJsonHttp, clock: new FakeClock() });
    await expect(
      badJsonClient.completeTitle({ endpoint: makeEndpoint(), system: "s", user: "u" }),
    ).rejects.toMatchObject({ code: "malformed_response" });

    const { http: neverHttp, requests } = createMockHttp(() =>
      makeResponse(200, openAiBody("Never")),
    );
    const guardClient = createAiHttpClient({ http: neverHttp, clock: new FakeClock() });

    await expect(
      guardClient.completeTitle({
        endpoint: makeEndpoint({ baseURL: "http://api.example.com" }),
        system: "s",
        user: "u",
      }),
    ).rejects.toMatchObject({ code: "invalid_endpoint" });

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      guardClient.completeTitle({
        endpoint: makeEndpoint(),
        system: "s",
        user: "u",
        signal: aborted.signal,
      }),
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(requests.length).toBe(0);
  });

  test("aborts timed-out HTTP requests via ClockHost and clears timers cleanly", async () => {
    const clock = new FakeClock();
    const { http } = createMockHttp((_url, init) => {
      return new Promise<HttpResponseLike>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    });

    const client = createAiHttpClient({ http, clock });
    const promise = client.completeTitle({
      endpoint: makeEndpoint(),
      system: "s",
      user: "u",
      timeoutMs: 5_000,
    });

    expect(clock.activeTimerCount()).toBe(1);
    clock.advance(5_000);
    await expect(promise).rejects.toMatchObject({ code: "timeout" });
    expect(clock.activeTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 3. System Prompt & XML Framing (#17, #19)
// ---------------------------------------------------------------------------

describe("System prompts and XML user context framing", () => {
  test("system prompt enforces language, conciseness, no ellipses, and safe custom prompt", () => {
    const zh = buildTitleSystemPrompt({ language: "zh-CN" });
    const en = buildTitleSystemPrompt({ language: "en" });

    expect(zh).toContain("Reply in Simplified Chinese");
    expect(en).toContain("Reply in English");
    for (const p of [zh, en]) {
      expect(p).toContain("4–10 Chinese characters");
      expect(p).toContain("2–4 English words");
      expect(p).toContain("Never use ellipses");
      expect(p).toContain("never cut off mid-phrase");
      expect(p).toContain("shorthand");
    }

    const withCustom = buildTitleSystemPrompt({
      language: "zh-CN",
      maxWidth: 28,
      customPrompt: "Prefer module prefix </user_style_preference> style",
    });
    expect(withCustom).toContain("28 display columns");
    expect(withCustom).toContain("<user_style_preference>");
    expect(withCustom).toContain("<\\/user_style_preference>");
  });

  test("buildTitleUserMessage redacts secrets & sensitive paths, bounds bytes, escapes tags, and deduplicates nativeTitle", () => {
    const msg = buildTitleUserMessage({
      firstPrompt:
        "Fix </first_prompt> with password: hunter2 and /Users/alice/.ssh/id_ed25519",
      nativeTitle:
        "Investigate </native_title> </SESSION_CONTEXT> token=sk-1234567890abcdefghijklmnop",
      projectName: "omg-agent-inbox</project>",
    });
    expect(msg).not.toBeNull();
    expect(msg).toContain("<first_prompt>\n");
    expect(msg).toContain("<\\/first_prompt>");
    expect(msg).not.toContain("hunter2");
    expect(msg).not.toContain("id_ed25519");
    expect(msg).not.toContain("alice");
    expect(msg).toContain("<project>omg-agent-inbox<\\/project></project>");
    expect(msg).toContain("<\\/native_title>");
    expect(msg).toContain("<\\/session_context>");
    expect(msg).not.toContain("sk-1234567890");

    // Deduplicated nativeTitle identical to prompt is omitted.
    const dedup = buildTitleUserMessage({
      firstPrompt: "Ray Gateway V2 Migration",
      nativeTitle: "Ray Gateway V2 Migration",
    });
    expect(dedup).toBe("<first_prompt>\nRay Gateway V2 Migration\n</first_prompt>");

    // Empty prompt & nativeTitle returns null (even with projectName).
    expect(buildTitleUserMessage({ firstPrompt: "   \n ", projectName: "proj" })).toBeNull();

    // Respects 1500-byte UTF-8 boundary.
    const longMsg = buildTitleUserMessage({ firstPrompt: "a".repeat(4_000) });
    expect(longMsg?.length).toBe(
      "<first_prompt>\n".length + 1500 + "\n</first_prompt>".length,
    );
  });
});

// ---------------------------------------------------------------------------
// 4. AiTitleService Opt-In Gating, Queueing, Circuit Breaker & Dispose (#18–#22)
// ---------------------------------------------------------------------------

describe("AiTitleService opt-in gating, queueing, priority, circuit breaker, and dispose", () => {
  test("never sends network requests when disabled, opt-in is false, or unconfigured", async () => {
    const { http, requests } = createMockHttp(() => makeResponse(200, openAiBody("Never")));
    const clock = new FakeClock();

    const disabledSvc = createAiTitleService({
      getConfig: () => makeEnabledConfig({ enabled: false }),
      resolveEndpoint: async () => makeEndpoint(),
      http,
      clock,
    });
    expect((await disabledSvc.generateTitle(makeRequest())).status).toBe("disabled");

    const noOptInSvc = createAiTitleService({
      getConfig: () => makeEnabledConfig({ allowExternalRequests: false }),
      resolveEndpoint: async () => makeEndpoint(),
      http,
      clock,
    });
    expect((await noOptInSvc.generateTitle(makeRequest())).status).toBe("unconfigured");

    const unconfiguredSvc = createAiTitleService({
      getConfig: () => makeEnabledConfig(),
      resolveEndpoint: async () => null,
      http,
      clock,
    });
    expect((await unconfiguredSvc.generateTitle(makeRequest())).status).toBe("unconfigured");

    expect(requests.length).toBe(0);
  });

  test("returns sanitized title and sends redacted prompt + project context", async () => {
    const { http, requests } = createMockHttp(() =>
      makeResponse(200, openAiBody('"修复超时重试…"')),
    );
    const svc = createAiTitleService({
      getConfig: () => makeEnabledConfig(),
      resolveEndpoint: async () => makeEndpoint({ maxOutputTokens: 256 }),
      http,
      clock: new FakeClock(),
    });

    const res = await svc.generateTitle(
      makeRequest({
        firstPrompt: "帮我排查 /Users/alice/code/omg 超时 with sk-1234567890abcdefghijklmnop",
        nativeTitle: "Timeout investigation",
        cwd: "/Users/alice/code/omg",
        language: "zh-CN",
      }),
    );

    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.title).toBe("修复超时重试");
    }
    expect(requests.length).toBe(1);
    const messages = requests[0]!.bodyJson?.messages as Array<{ content: string }>;
    expect(requests[0]!.bodyJson?.max_tokens).toBe(256);
    expect(messages[0]!.content).toContain("Simplified Chinese");
    expect(messages[1]!.content).not.toContain("alice");
    expect(messages[1]!.content).not.toContain("sk-1234567890");
    expect(messages[1]!.content).toContain("<project>omg</project>");
    expect(messages[1]!.content).toContain("<native_title>Timeout investigation</native_title>");
  });

  test("bounds concurrency, queues background requests, sheds overflow, and prioritizes forced requests", async () => {
    const gates: Array<() => void> = [];
    const seenPrompts: string[] = [];

    const { http } = createMockHttp((_url, init) => {
      const parsed = JSON.parse(init?.body ?? "{}") as { messages: Array<{ content: string }> };
      seenPrompts.push(parsed.messages[1]!.content);
      return new Promise<HttpResponseLike>((resolve) => {
        gates.push(() => resolve(makeResponse(200, openAiBody("Renamed Tab"))));
      });
    });

    const svc = createAiTitleService({
      getConfig: () => makeEnabledConfig({ maxInFlight: 1, maxQueueDepth: 2 }),
      resolveEndpoint: async () => makeEndpoint(),
      http,
      clock: new FakeClock(),
    });

    const pActive = svc.generateTitle(makeRequest({ firstPrompt: "active-0" }));
    await waitForCondition(() => gates.length === 1);
    expect(gates.length).toBe(1);

    const pBg1 = svc.generateTitle(makeRequest({ firstPrompt: "bg-1" }));
    const pBg2 = svc.generateTitle(makeRequest({ firstPrompt: "bg-2" }));
    await waitForCondition(() => svc.getCircuitState().queued === 2);

    // Background overflow sheds cleanly.
    const overflow = await svc.generateTitle(makeRequest({ firstPrompt: "bg-overflow" }));
    expect(overflow.status).toBe("rejected_or_cancelled");

    // Forced priority request evicts LAST background waiter (`bg-2`) and jumps ahead of `bg-1`.
    const pForced = svc.generateTitle(makeRequest({ firstPrompt: "forced-1", force: true }));
    expect((await pBg2).status).toBe("rejected_or_cancelled");

    // Release active -> forced-1 runs next -> then bg-1.
    gates.shift()!();
    await waitForCondition(() => gates.length === 1);
    expect(gates.length).toBe(1);
    expect(seenPrompts[1]).toContain("forced-1");

    gates.shift()!();
    await waitForCondition(() => gates.length === 1);
    expect(gates.length).toBe(1);
    expect(seenPrompts[2]).toContain("bg-1");

    gates.shift()!();
    expect((await pActive).status).toBe("ok");
    expect((await pForced).status).toBe("ok");
    expect((await pBg1).status).toBe("ok");
    expect(svc.getCircuitState().inFlight).toBe(0);
    expect(svc.getCircuitState().queued).toBe(0);
  });

  test("circuit breaker pauses after 3 failures, exempts empty/truncated outputs, and recovers on key rotation", async () => {
    const clock = new FakeClock();
    let mode: "empty" | "503" | "401" | "ok" = "empty";
    let calls = 0;

    const { http } = createMockHttp(() => {
      calls += 1;
      if (mode === "empty") return makeResponse(200, openAiBody("<think>only reasoning</think>"));
      if (mode === "503") return makeResponse(503, { error: "down" });
      if (mode === "401") return makeResponse(401, { error: "unauthorized" });
      return makeResponse(200, openAiBody("Recovered Title"));
    });

    let currentEp: ResolvedEndpointConfig | null = makeEndpoint({ apiKey: "key-1" });
    const svc = createAiTitleService({
      getConfig: () => makeEnabledConfig({ breakerFailures: 3, breakerPauseMs: 300_000 }),
      resolveEndpoint: async () => currentEp,
      http,
      clock,
    });

    // 1. Repeated empty/reasoning-only outputs must NOT trip the breaker.
    for (let i = 0; i < 4; i += 1) {
      expect((await svc.generateTitle(makeRequest())).status).toBe("empty_output");
    }
    expect(svc.getCircuitState().state).toBe("closed");
    expect(calls).toBe(4);

    // 2. Three 503 failures trip the breaker -> freshly paused call fails fast without calling HTTP.
    mode = "503";
    for (let i = 0; i < 3; i += 1) {
      expect((await svc.generateTitle(makeRequest())).status).toBe("error");
    }
    expect(svc.getCircuitState().state).toBe("paused");
    expect(calls).toBe(7);

    const fastPaused = await svc.generateTitle(makeRequest());
    expect(fastPaused.status).toBe("paused");
    expect(calls).toBe(7);

    // After pause expires, requests resume and success resets failure count.
    clock.advance(300_000);
    mode = "ok";
    const afterPause = await svc.generateTitle(makeRequest());
    expect(afterPause.status).toBe("ok");
    expect(svc.getCircuitState().state).toBe("closed");

    // 3. HTTP 401 sets auth_blocked until ONLY the API key rotates on the same URL+model.
    mode = "401";
    expect((await svc.generateTitle(makeRequest())).status).toBe("auth_blocked");
    const blockedCalls = calls;
    expect((await svc.generateTitle(makeRequest())).status).toBe("auth_blocked");
    expect(calls).toBe(blockedCalls);

    mode = "ok";
    currentEp = makeEndpoint({ apiKey: "key-2-rotated" });
    const recovered = await svc.generateTitle(makeRequest());
    expect(recovered.status).toBe("ok");
    if (recovered.status === "ok") {
      expect(recovered.title).toBe("Recovered Title");
    }
  });

  test("configStore secret rotation resets auth_blocked and changing/clearing target while queued aborts safely", async () => {
    const clock = new FakeClock();
    const secrets = createMemorySecretStoreHost();
    const configStore = createAiRenameConfigStore({
      storage: createMemoryStorageHost(),
      secrets,
      clock,
      persistDelayMs: 0,
      initialConfig: {
        enabled: true,
        mode: "generate",
        allowExternalRequests: true,
        maxInFlight: 1,
        maxQueueDepth: 4,
        providers: [
          {
            id: "p1",
            name: "Provider 1",
            kind: "openai",
            baseURL: "https://api.example.com",
            enabled: true,
            models: [{ id: "m1" }],
          },
        ],
        route: { kind: "provider", providerId: "p1", model: "m1" },
      },
    });

    await configStore.setProviderApiKey("p1", "bad-key");
    let gate: (() => void) | null = null;
    let calls = 0;
    const { http } = createMockHttp((_url, init) => {
      calls += 1;
      const auth = init?.headers?.Authorization ?? "";
      if (auth.includes("bad-key")) {
        return makeResponse(401, { error: "bad key" });
      }
      if (calls === 2) {
        return new Promise<HttpResponseLike>((resolve) => {
          gate = () => resolve(makeResponse(200, openAiBody("Active Done")));
        });
      }
      return makeResponse(200, openAiBody("Recovered"));
    });

    const svc = createAiTitleService({ configStore, http, clock });

    expect((await svc.generateTitle(makeRequest())).status).toBe("auth_blocked");
    await configStore.setProviderApiKey("p1", "good-key");
    expect(svc.getCircuitState().state).toBe("closed");

    // Start 1 active request and queue 1 waiter; disabling allowExternalRequests rejects waiter cleanly.
    const active = svc.generateTitle(makeRequest({ firstPrompt: "first" }));
    await flushMicrotasks();
    const queued = svc.generateTitle(makeRequest({ firstPrompt: "second" }));
    await flushMicrotasks();
    expect(svc.getCircuitState().queued).toBe(1);

    configStore.setAllowExternalRequests(false);
    expect((await queued).status).toBe("rejected_or_cancelled");

    gate!();
    expect((await active).status).toBe("rejected_or_cancelled");
    expect(calls).toBe(2); // Waiter never fired an HTTP call after opt-in disabled!
    svc.dispose();
    configStore.dispose();
  });

  test("post-slot re-check aborts queued waiters when endpoint is cleared or switched without onConfigChanged", async () => {
    const clock = new FakeClock();
    const epA = makeEndpoint({ model: "model-a", apiKey: "key-a" });
    const epB = makeEndpoint({ model: "model-b", apiKey: "key-b" });

    // Case 1: endpoint becomes null while queued -> returns unconfigured, never sends HTTP.
    let activeEp1: ResolvedEndpointConfig | null = epA;
    let gate1: (() => void) | null = null;
    const { http: http1, requests: reqs1 } = createMockHttp(() => {
      return new Promise<HttpResponseLike>((resolve) => {
        gate1 = () => resolve(makeResponse(200, openAiBody("Title")));
      });
    });
    const svc1 = createAiTitleService({
      getConfig: () => makeEnabledConfig({ maxInFlight: 1, maxQueueDepth: 4 }),
      resolveEndpoint: async () => activeEp1,
      http: http1,
      clock,
    });
    const a1 = svc1.generateTitle(makeRequest({ firstPrompt: "active-1" }));
    await flushMicrotasks();
    const q1 = svc1.generateTitle(makeRequest({ firstPrompt: "queued-cleared" }));
    await flushMicrotasks();
    activeEp1 = null;
    gate1!();
    expect((await a1).status).toBe("ok");
    expect((await q1).status).toBe("unconfigured");
    expect(reqs1.length).toBe(1);

    // Case 2: endpoint switches to epB while queued -> returns rejected_or_cancelled, never sends HTTP.
    let activeEp2: ResolvedEndpointConfig | null = epA;
    let gate2: (() => void) | null = null;
    const { http: http2, requests: reqs2 } = createMockHttp(() => {
      return new Promise<HttpResponseLike>((resolve) => {
        gate2 = () => resolve(makeResponse(200, openAiBody("Title")));
      });
    });
    const svc2 = createAiTitleService({
      getConfig: () => makeEnabledConfig({ maxInFlight: 1, maxQueueDepth: 4 }),
      resolveEndpoint: async () => activeEp2,
      http: http2,
      clock,
    });
    const a2 = svc2.generateTitle(makeRequest({ firstPrompt: "active-2" }));
    await flushMicrotasks();
    const q2 = svc2.generateTitle(makeRequest({ firstPrompt: "queued-switched" }));
    await flushMicrotasks();
    activeEp2 = epB;
    gate2!();
    expect((await a2).status).toBe("ok");
    expect((await q2).status).toBe("rejected_or_cancelled");
    expect(reqs2.length).toBe(1);
    expect(svc2.getCircuitState().inFlight).toBe(0);
  });

  test("dispose aborts all in-flight HTTP calls, rejects queued waiters, and leaves zero timers", async () => {
    const clock = new FakeClock();
    let abortedInFlight = false;

    const { http } = createMockHttp((_url, init) => {
      return new Promise<HttpResponseLike>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          abortedInFlight = true;
          reject(new Error("aborted"));
        });
      });
    });

    const svc = createAiTitleService({
      getConfig: () => makeEnabledConfig({ maxInFlight: 1, maxQueueDepth: 4, requestTimeoutMs: 10_000 }),
      resolveEndpoint: async () => makeEndpoint(),
      http,
      clock,
    });

    const p1 = svc.generateTitle(makeRequest({ firstPrompt: "in-flight" }));
    await flushMicrotasks();
    const p2 = svc.generateTitle(makeRequest({ firstPrompt: "queued" }));
    await flushMicrotasks();

    expect(svc.getCircuitState().inFlight).toBe(1);
    expect(svc.getCircuitState().queued).toBe(1);

    svc.dispose();

    expect((await p1).status).toBe("rejected_or_cancelled");
    expect((await p2).status).toBe("rejected_or_cancelled");
    expect(abortedInFlight).toBe(true);
    expect(clock.activeTimerCount()).toBe(0);
  });
});

describe("AI Rename live request boundaries", () => {
  test("a provider edit cannot re-use credentials or consent across origins, paths or protocols", async () => {
    const provider = {
      id: "demo", name: "Demo", kind: "openai" as const, enabled: true,
      baseURL: "https://provider.invalid/team-a", models: [{ id: "model" }],
    };
    const config = createAiRenameConfigStore({
      initialConfig: {
        providers: [provider], route: { kind: "provider", providerId: provider.id, model: "model" },
        allowExternalRequests: true,
      },
      storage: createMemoryStorageHost(), secrets: createMemorySecretStoreHost(), persistDelayMs: 0,
    });
    await config.setProviderApiKey(provider.id, "team-a-credential");
    expect((await config.resolveEndpoint())?.apiKey).toBe("team-a-credential");
    const pending = config.resolveEndpoint();
    config.upsertProvider({ ...provider, baseURL: "https://provider.invalid/team-b" });
    expect(await pending).toBeNull();
    expect(config.config().allowExternalRequests).toBe(false);
    for (const destination of [
      { ...provider, baseURL: "https://provider.invalid/team-b" },
      { ...provider, baseURL: "https://other.invalid/team-a" },
      { ...provider, kind: "anthropic" as const },
    ]) {
      config.upsertProvider(destination);
      expect(config.config().allowExternalRequests).toBe(false);
      expect(await config.hasProviderApiKey(provider.id)).toBe(false);
      config.setAllowExternalRequests(true);
      expect((await config.resolveEndpoint())?.apiKey).toBe("");
    }
    config.upsertProvider(provider);
    expect(config.config().allowExternalRequests).toBe(false);
    expect(await config.hasProviderApiKey(provider.id)).toBe(true);
    config.dispose();
  });

  test("late key lookup and an obsolete target cannot start a request", async () => {
    let valid = true;
    let calls = 0;
    const { http, requests } = createMockHttp(() => makeResponse(200, openAiBody("Unexpected")));
    const service = createAiTitleService({
      getConfig: () => makeEnabledConfig(), http, clock: new FakeClock(),
      resolveEndpoint: async () => {
        calls++;
        if (calls === 2) valid = false;
        return makeEndpoint();
      },
    });
    const result = await service.generateTitle(makeRequest({ isCurrent: () => valid, force: true }));
    expect(result.status).toBe("rejected_or_cancelled");
    expect(requests).toHaveLength(0);
    service.dispose();
  });

  test("one automatic generation per pane and six per minute, with a separate explicit action limit", async () => {
    const clock = new FakeClock();
    const { http, requests } = createMockHttp(() => makeResponse(200, openAiBody("Title")));
    const service = createAiTitleService({
      getConfig: () => makeEnabledConfig(), resolveEndpoint: async () => makeEndpoint(), http, clock,
    });
    const generate = (paneId: number, force = false) => service.generateTitle(makeRequest({ paneId, force }));
    expect((await generate(1)).status).toBe("ok");
    expect((await generate(1)).status).toBe("rejected_or_cancelled");
    for (let i = 2; i <= 6; i++) expect((await generate(i)).status).toBe("ok");
    expect((await generate(7)).status).toBe("rejected_or_cancelled");
    expect((await generate(1, true)).status).toBe("ok");
    expect((await generate(1, true)).status).toBe("paused");
    expect(requests).toHaveLength(7);
    clock.advance(60_001);
    expect((await generate(1)).status).toBe("ok");
    expect((await generate(1, true)).status).toBe("ok");
    service.dispose();
  });

  test("custom prompts, network errors and provider echoes do not expose the supplied key", async () => {
    let fail = false;
    const key = "private-literal-api-value";
    const { http, requests } = createMockHttp(() => {
      if (fail) throw new Error("Sensitive " + key);
      return makeResponse(200, openAiBody("Review " + key));
    });
    const service = createAiTitleService({
      getConfig: () => makeEnabledConfig(), resolveEndpoint: async () => makeEndpoint({ apiKey: key }),
      http, clock: new FakeClock(),
    });
    const first = await service.generateTitle(makeRequest({ customPrompt: "token=supersecret" }));
    expect(requests[0]?.init?.body).not.toContain("supersecret");
    expect(JSON.stringify(first)).not.toContain(key);
    fail = true;
    const second = await service.generateTitle(makeRequest());
    expect(JSON.stringify(second)).not.toContain(key);
    expect(JSON.stringify(service.getCircuitState())).not.toContain(key);
    service.dispose();
  });
});

test("a streamed provider reply honors its byte limit even without a Content-Length", async () => {
  let cancelled = false;
  const client = createAiHttpClient({
    http: {
      async fetch() {
        const body = new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new Uint8Array(100)); },
          cancel() { cancelled = true; },
        });
        return { ok: true, status: 200, body, text: async () => "" };
      },
    },
  });
  await expect(client.completeTitle({
    endpoint: makeEndpoint(), system: "system", user: "user", maxResponseBytes: 64,
  })).rejects.toMatchObject({ code: "response_too_large" });
  expect(cancelled).toBe(true);
});

test("an ephemeral or denied credential never silently resumes with an anonymous request", async () => {
  const storage = createMemoryStorageHost();
  const settings = {
    providers: [{ id: "demo", kind: "openai" as const, name: "Demo", baseURL: "https://provider.invalid", enabled: true, models: [{ id: "model" }] }],
    route: { kind: "provider" as const, providerId: "demo", model: "model" }, allowExternalRequests: true,
  };
  const config = createAiRenameConfigStore({
    storage, secrets: { ...createMemorySecretStoreHost(), ephemeral: true }, initialConfig: settings,
  });
  await config.setProviderApiKey("demo", "temporary-key");
  expect((await config.resolveEndpoint())?.apiKey).toBe("temporary-key");
  await config.flush();
  config.dispose();
  const reopened = createAiRenameConfigStore({ storage, secrets: createMemorySecretStoreHost() });
  await reopened.load();
  expect(reopened.config().allowExternalRequests).toBe(false);
  expect(await reopened.resolveEndpoint()).toBeNull();
  reopened.dispose();

  const denied = createAiRenameConfigStore({
    storage: createMemoryStorageHost(),
    secrets: { ...createMemorySecretStoreHost(), get: async () => { throw new Error("denied"); } },
    initialConfig: settings,
  });
  const { http, requests } = createMockHttp(() => makeResponse(200, openAiBody("Unexpected")));
  const service = createAiTitleService({ configStore: denied, http });
  expect((await service.generateTitle(makeRequest())).status).toBe("unconfigured");
  expect(requests).toHaveLength(0);
  service.dispose();
  denied.dispose();
});

test("a target that disappears during an HTTP 400 reply never receives a compatibility retry", async () => {
  let current = true;
  const { http, requests } = createMockHttp(() => {
    current = false;
    return makeResponse(400, "use max_completion_tokens");
  });
  const service = createAiTitleService({
    getConfig: () => makeEnabledConfig(), resolveEndpoint: async () => makeEndpoint(), http,
  });
  const outcome = await service.generateTitle(makeRequest({ isCurrent: () => current }));
  expect(outcome.status).toBe("rejected_or_cancelled");
  expect(requests).toHaveLength(1);
  service.dispose();
});
