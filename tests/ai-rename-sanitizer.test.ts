// Comprehensive unit tests for AI Rename redactor and title sanitizer.
// Covers full parity with OMG AITitleSanitizerTests, AISecretRedactorTests,
// AgentConversationTitleStore displayTitle rules, and Rex context/sanitizer tests.

import { describe, expect, test } from "nsh/test";
import {
  REDACTED_PLACEHOLDER,
  SECRET_REDACTION_RULE_COUNT,
  cleanPromptSeedText,
  escapeXmlClosingTags,
  extractProjectName,
  redactContext,
  redactForTitle,
  redactSecrets,
  redactSensitivePaths,
  truncateUtf8Bytes,
  utf8ByteLength,
} from "../src/extensions/ai-rename/redactor";
import {
  DEFAULT_TITLE_MAX_WIDTH,
  NATIVE_TITLE_MAX_WIDTH,
  cleanTerminalTail,
  containsCJK,
  displayWidth,
  extractLocalFallbackTitle,
  graphemeDisplayWidth,
  isGenericShell,
  isGenericTerminalTitle,
  isMeaningfulTerminalSignal,
  normalizeDisplayTitle,
  sanitizeTitle,
  segmentGraphemes,
  segmentGraphemesFallback,
  stripAgentDecoratedTerminalTitle,
  stripAnsiAndEscapes,
  stripFencedCodeBlocks,
  trimTrailingEllipsis,
  truncateDisplayColumns,
} from "../src/extensions/ai-rename/sanitizer";

describe("AISecretRedactor (14 OMG rules + sensitive paths)", () => {
  test("compiles all 14 secret redaction rules", () => {
    expect(SECRET_REDACTION_RULE_COUNT).toBe(14);
  });

  test("redacts well-known API keys and tokens", () => {
    const prompt = [
      "export OPENAI_API_KEY=sk-proj-AbCdEfGhIjKlMnOpQrStUvWx",
      "key sk-ant-api03-AbCdEfGhIjKlMnOpQrSt",
      "slack xoxb-123456789012-AbCdEfGhIjKl",
      "github ghp_0123456789abcdefghijABCDEF",
      "pat github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
      "gitlab glpat-AbCdEfGhIjKlMnOpQrSt",
      "aws AKIAIOSFODNN7EXAMPLE",
      "google AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe",
      "npm npm_0123456789abcdefghijABCDEFGHIJ",
    ].join("\n");

    const redacted = redactSecrets(prompt);
    for (const secret of [
      "sk-proj-",
      "sk-ant-",
      "xoxb-",
      "ghp_",
      "github_pat_",
      "glpat-",
      "AKIAIOSFODNN7EXAMPLE",
      "AIza",
      "npm_",
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain(REDACTED_PLACEHOLDER);
  });

  test("redacts JWTs, Bearer tokens, and URL userinfo while preserving plain URLs", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const prompt = [
      "Authorization: Bearer abcdefgh12345678",
      `token ${jwt}`,
      "clone https://x-access-token:ghp_abcdefghijklmnopqrstuvwxyz@github.com/acme/repo",
      "plain https://github.com/acme/repo",
    ].join("\n");

    const redacted = redactSecrets(prompt);
    expect(redacted).not.toContain("abcdefgh12345678");
    expect(redacted).toContain("Bearer [REDACTED]");
    expect(redacted).not.toContain(jwt);
    expect(redacted).not.toContain("x-access-token");
    expect(redacted).toContain("https://[REDACTED]@github.com/acme/repo");
    expect(redacted).toContain("plain https://github.com/acme/repo");
  });

  test("redacts generic key/value credential pairs", () => {
    const prompt = [
      "password: hunter2",
      'api_key = "abc123xyz"',
      "SECRET='shh-very-secret'",
      "access-key=myvalue123",
      "secret_key: topsecret99",
      "passwd=letmein123",
      "key=abcdefgh",
    ].join("\n");

    const redacted = redactSecrets(prompt);
    for (const leak of [
      "hunter2",
      "abc123xyz",
      "shh-very-secret",
      "myvalue123",
      "topsecret99",
      "letmein123",
      "abcdefgh",
    ]) {
      expect(redacted).not.toContain(leak);
    }
    expect(redacted).toContain("password: [REDACTED]");
    expect(redacted).toContain('api_key = "[REDACTED]"');
    expect(redacted).toContain("SECRET='[REDACTED]'");
  });

  test("redacts closed and truncated PEM private key blocks", () => {
    const closedPem = [
      "before",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA1234",
      "-----END RSA PRIVATE KEY-----",
      "after",
    ].join("\n");
    const redClosed = redactSecrets(closedPem);
    expect(redClosed).not.toContain("MIIEowIBAAKCAQEA1234");
    expect(redClosed).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(redClosed).toContain("before");
    expect(redClosed).toContain("after");

    const truncatedPem = "hdr\n-----BEGIN EC PRIVATE KEY-----\nTRUNCATEDSECRETBODY";
    const redOpen = redactSecrets(truncatedPem);
    expect(redOpen).not.toContain("TRUNCATEDSECRETBODY");
    expect(redOpen).toContain("hdr");
  });

  test("leaves ordinary text alone, hides literal secrets, and is idempotent", () => {
    const ordinary = "Fix the inbox sorting test in TabInboxModel and add a regression test.";
    expect(redactSecrets(ordinary)).toBe(ordinary);
    expect(redactSecrets("https://github.com/acme/repo")).toBe("https://github.com/acme/repo");

    const key = "plain-looking-custom-key";
    const body = `{"error":"Incorrect API key provided: ${key}. Find yours in dashboard."}`;
    const shown = redactSecrets(body, key);
    expect(shown).not.toContain(key);
    expect(shown).toContain("[REDACTED]");
    expect(shown).toContain("Incorrect API key provided");
    expect(redactSecrets(body, null)).toBe(redactSecrets(body));
    expect(redactSecrets(body, "")).toBe(redactSecrets(body));

    const mixed = "password: hunter2 and sk-abcdefghijklmnopqrstuvwx";
    const once = redactSecrets(mixed);
    expect(redactSecrets(once)).toBe(once);
  });

  test("redacts sensitive filesystem paths and usernames while keeping safe code paths", () => {
    const cases: Array<[string, string[], string[]]> = [
      ["check ~/.ssh/id_ed25519 key", ["id_ed25519", ".ssh"], ["[REDACTED]"]],
      ["open /Users/alice/.ssh/config", ["alice", ".ssh/config"], ["[REDACTED]"]],
      ["read /home/bob/.aws/credentials", ["bob", ".aws/credentials"], ["[REDACTED]"]],
      ["gpg --homedir /Users/alice/.gnupg/private", ["alice", ".gnupg"], ["[REDACTED]"]],
      ["KUBECONFIG=~/.kube/prod.yaml", [".kube", "prod.yaml"], ["KUBECONFIG=[REDACTED]"]],
      ["load /Users/alice/app/.env.production", ["alice", ".env.production"], ["[REDACTED]"]],
      ["check .env and ./.env.local", [".env"], ["[REDACTED]"]],
      ["inspect /etc/shadow and /etc/passwd.", ["/etc/shadow", "/etc/passwd"], ["[REDACTED]"]],
      ["copy C:\\Users\\alice\\.ssh\\id_rsa", ["alice", "id_rsa", ".ssh"], ["[REDACTED]"]],
      [
        "edit /Users/alice/code/oh-my-ghostty/src/workspace/titles.ts",
        ["alice"],
        ["~/code/oh-my-ghostty/src/workspace/titles.ts"],
      ],
      [
        "inspect /home/bob/work/api-gateway/README.md",
        ["bob"],
        ["~/work/api-gateway/README.md"],
      ],
      [
        "open C:\\Users\\alice\\projects\\nex\\src\\app.ts",
        ["alice"],
        ["~\\projects\\nex\\src\\app.ts"],
      ],
    ];

    for (const [input, forbidden, required] of cases) {
      const result = redactSensitivePaths(input);
      for (const bad of forbidden) {
        expect(result).not.toContain(bad);
      }
      for (const good of required) {
        expect(result).toContain(good);
      }
      // Idempotency
      expect(redactSensitivePaths(result)).toBe(result);
    }

    // Safe relative paths, URLs, and normal words remain intact.
    expect(redactSensitivePaths("Fix src/workspace/titles.ts and environment.ts")).toBe(
      "Fix src/workspace/titles.ts and environment.ts",
    );
    expect(redactContext("See https://github.com/acme/repo and src/extensions/ai-rename/redactor.ts")).toBe(
      "See https://github.com/acme/repo and src/extensions/ai-rename/redactor.ts",
    );
  });

  test("extractProjectName strips usernames and ignores bare root/home/tmp/sensitive dirs", () => {
    expect(extractProjectName("/Users/alice/code/oh-my-ghostty")).toBe("oh-my-ghostty");
    expect(extractProjectName("file://mac.local/Users/alice/code/my%20repo")).toBe("my repo");
    expect(extractProjectName("/home/bob/work/api-gateway/")).toBe("api-gateway");
    expect(extractProjectName("C:\\Users\\alice\\projects\\nex")).toBe("nex");
    expect(extractProjectName("")).toBeNull();
    expect(extractProjectName("/")).toBeNull();
    expect(extractProjectName("~")).toBeNull();
    expect(extractProjectName("/Users/alice")).toBeNull();
    expect(extractProjectName("/home/bob")).toBeNull();
    expect(extractProjectName("/tmp")).toBeNull();
    expect(extractProjectName("/private/tmp")).toBeNull();
    expect(extractProjectName("/root")).toBeNull();
    expect(extractProjectName("/custom/home", "/custom/home")).toBeNull();
    expect(extractProjectName("/Users/alice/.ssh")).toBeNull();
    expect(extractProjectName("/Users/alice/.ssh/confidential")).toBeNull();
    expect(extractProjectName("/home/bob/.env.production")).toBeNull();
    expect(extractProjectName("/home/bob/token=secrettoken")).toBeNull();
  });

  test("cleanPromptSeedText strips injected XML wrappers, skill bodies, and attachments", () => {
    const wrapped = [
      '<terminal_viewport cols="120">layout budget</terminal_viewport>',
      "<system-reminder>internal note</system-reminder>",
      "/boost 检查 OKX 模拟盘实单闭环",
    ].join("\n");
    expect(cleanPromptSeedText(wrapped)).toBe("/boost 检查 OKX 模拟盘实单闭环");

    expect(cleanPromptSeedText("[Request interrupted by user]")).toBe("");
    expect(cleanPromptSeedText("[Request interrupted by user for tool use]")).toBe("");

    expect(
      cleanPromptSeedText('<skill name="omg-debug">long skill body</skill>\nInspect hover latency'),
    ).toBe("/skill:omg-debug\nInspect hover latency");

    expect(
      cleanPromptSeedText('Check "<pasted_content>huge paste</pasted_content>" timeout bug'),
    ).toBe("Check timeout bug");

    expect(
      cleanPromptSeedText(
        "@/Users/alice/notes.md\n[Image: source: /tmp/a.png]\n<cwd>/repo</cwd>\nFix SSH reconnect",
      ),
    ).toBe("Fix SSH reconnect");
  });

  test("escapeXmlClosingTags and truncateUtf8Bytes handle edge cases safely", () => {
    const escaped = escapeXmlClosingTags(
      "Fix </FIRST_PROMPT> and </native_title> </project> </SESSION_CONTEXT>",
    );
    expect(escaped).toBe(
      "Fix <\\/first_prompt> and <\\/native_title> <\\/project> <\\/session_context>",
    );
    expect(escaped).not.toContain("</first_prompt>");

    const cjk = "会".repeat(10); // 30 UTF-8 bytes
    expect(truncateUtf8Bytes(cjk, 7)).toBe("会会");
    expect(utf8ByteLength(truncateUtf8Bytes(cjk, 7))).toBe(6);
    expect(truncateUtf8Bytes("  short  ", 100)).toBe("short");
    expect(truncateUtf8Bytes("🚀🔥✨", 5)).toBe("🚀"); // 4-byte emoji never split
    expect(truncateUtf8Bytes("abc", 0)).toBe("");
  });
});

describe("AITitleSanitizer (OMG parity + escapes, code fences, graphemes)", () => {
  test("keeps plain titles as-is", () => {
    expect(sanitizeTitle("Fix the flaky inbox test")).toBe("Fix the flaky inbox test");
    expect(sanitizeTitle("Node.js build")).toBe("Node.js build");
  });

  test("takes first non-empty surviving line", () => {
    expect(sanitizeTitle("   \n\nInbox polish\nSecond line")).toBe("Inbox polish");
    expect(sanitizeTitle("\n\t\r\n")).toBeNull();
    expect(sanitizeTitle("")).toBeNull();
  });

  test("strips title prefixes case-insensitively", () => {
    expect(sanitizeTitle("Title: Plan the release")).toBe("Plan the release");
    expect(sanitizeTitle("title:  Plan the release")).toBe("Plan the release");
    expect(sanitizeTitle("标题：发布计划")).toBe("发布计划");
    expect(sanitizeTitle("标题: 发布计划")).toBe("发布计划");
    expect(sanitizeTitle("会话标题：网络排查")).toBe("网络排查");
    expect(sanitizeTitle("**Title:** Release plan")).toBe("Release plan");
  });

  test("strips quotes, backticks, markdown links, headings, and lists while preserving inner *", () => {
    expect(sanitizeTitle('"Release plan"')).toBe("Release plan");
    expect(sanitizeTitle("`Release plan`")).toBe("Release plan");
    expect(sanitizeTitle("“发布计划”")).toBe("发布计划");
    expect(sanitizeTitle("「发布计划」")).toBe("发布计划");
    expect(sanitizeTitle("**Release plan**")).toBe("Release plan");
    expect(sanitizeTitle("*Release plan*")).toBe("Release plan");
    expect(sanitizeTitle("## Release plan")).toBe("Release plan");
    expect(sanitizeTitle("- Release plan")).toBe("Release plan");
    expect(sanitizeTitle("• Release plan")).toBe("Release plan");
    expect(sanitizeTitle("3 * 4 * 5")).toBe("3 * 4 * 5");
    expect(sanitizeTitle("[Release plan](https://example.com/x)")).toBe("Release plan");
  });

  test("removes control/BiDi/ANSI escapes and abnormal literal escape artifacts", () => {
    expect(sanitizeTitle("Release\u0000\u0007 plan")).toBe("Release plan");
    expect(sanitizeTitle("Release \u200B\u200B plan")).toBe("Release plan");
    expect(sanitizeTitle("Release\t\tplan")).toBe("Release plan");
    expect(sanitizeTitle("Release\u202E plan")).toBe("Release plan");
    expect(sanitizeTitle("\x1b[32mFix login\x1b[0m")).toBe("Fix login");
    expect(sanitizeTitle("\x1b]0;Window Title\x07SSH tunnel fix")).toBe("SSH tunnel fix");
    expect(sanitizeTitle("\\x1b[31mError handling\\u001b[0m")).toBe("Error handling");
    expect(sanitizeTitle("^[[36mGit inspector^[[0m")).toBe("Git inspector");
    expect(sanitizeTitle('\\"Quoted escaped title\\"')).toBe("Quoted escaped title");
    expect(sanitizeTitle("\\nFix reconnect\\n")).toBe("Fix reconnect");
    expect(stripAnsiAndEscapes("\x1b[1;34mhi\x1b[0m\x1b")).toBe("hi");
  });

  test("strips fenced code blocks before picking the first surviving line", () => {
    const withLeadingFence = [
      "```ts",
      "const secret = 123;",
      "console.log(secret);",
      "```",
      "Fix TypeScript parser crash",
    ].join("\n");
    expect(sanitizeTitle(withLeadingFence)).toBe("Fix TypeScript parser crash");

    const tildeFence = "~~~bash\nrm -rf /tmp/x\n~~~\nCleanup script";
    expect(sanitizeTitle(tildeFence)).toBe("Cleanup script");

    const codeOnly = "```json\n{\"a\": 1}\n```";
    expect(sanitizeTitle(codeOnly)).toBeNull();
    expect(stripFencedCodeBlocks("a\n```js\ncode()\n```\nb")).toBe("a\nb");
  });

  test("trims trailing punctuation and ellipses while keeping question marks and internal dots", () => {
    expect(sanitizeTitle("Release plan.")).toBe("Release plan");
    expect(sanitizeTitle("Release plan！")).toBe("Release plan");
    expect(sanitizeTitle('"Release plan."')).toBe("Release plan");
    expect(sanitizeTitle("Release plan?")).toBe("Release plan?");
    expect(sanitizeTitle("Release plan…")).toBe("Release plan");
    expect(sanitizeTitle("Release plan...")).toBe("Release plan");
    expect(sanitizeTitle("重命名为...")).toBe("重命名为");
    expect(sanitizeTitle("“重命名为……”")).toBe("重命名为");
    expect(sanitizeTitle('"Title"…')).toBe("Title");
    expect(sanitizeTitle("Release plan:")).toBe("Release plan");
    expect(sanitizeTitle("Fix Node.js")).toBe("Fix Node.js");
    expect(sanitizeTitle("...")).toBeNull();
    expect(sanitizeTitle("…\nReal title…")).toBe("Real title");
    expect(trimTrailingEllipsis("重命名为…")).toBe("重命名为");
    expect(trimTrailingEllipsis("重命名为...")).toBe("重命名为");
  });

  test("caps at 36 display columns cleanly without ellipses and backs up mid-word", () => {
    expect(DEFAULT_TITLE_MAX_WIDTH).toBe(36);
    expect(NATIVE_TITLE_MAX_WIDTH).toBe(120);

    const sixteenCJK = "修复收件箱标签页自动重命名省略号";
    expect(sanitizeTitle(sixteenCJK)).toBe(sixteenCJK);
    expect(sanitizeTitle("会".repeat(18))).toBe("会".repeat(18));

    const cappedAscii = sanitizeTitle("a".repeat(60));
    expect(cappedAscii).toBe("a".repeat(36));
    expect(displayWidth(cappedAscii ?? "")).toBe(36);
    expect(cappedAscii).not.toContain("…");

    const sentence = "Fix the flaky login test across CI runners and retry";
    const wordBounded = sanitizeTitle(sentence);
    expect(wordBounded).toBe("Fix the flaky login test across CI");
    expect(displayWidth(wordBounded ?? "")).toBeLessThanOrEqual(36);

    const cappedCJK = sanitizeTitle("会".repeat(30));
    expect(cappedCJK).toBe("会".repeat(18));

    expect(sanitizeTitle("修复 API 请求在弱网环境下的超时重试与幂等性校验问题")).toBe(
      "修复 API 请求在弱网环境下的超时重试",
    );
    expect(sanitizeTitle("修复 API 请求在弱网环境下超时重试与PostgreSQL连接池")).toBe(
      "修复 API 请求在弱网环境下超时重试与",
    );
    expect(normalizeDisplayTitle("修复 API 请求在弱网环境下超时重试与PostgreSQL连接池", 36)).toBe(
      "修复 API 请求在弱网环境下超时重试与",
    );
    expect(sanitizeTitle("重构客户端 NativeTabSidebarController")).toBe("重构客户端");

    expect(sanitizeTitle("会", { maxWidth: 1 })).toBeNull();
    expect(sanitizeTitle("abc", { maxWidth: 0 })).toBeNull();
    expect(sanitizeTitle("abcdef", { maxWidth: 4 })).toBe("abcd");
  });

  test("measures halfwidth, CJK, combining accents, and multi-codepoint ZWJ/flag emojis", () => {
    expect(displayWidth("abc")).toBe(3);
    expect(displayWidth("会")).toBe(2);
    expect(displayWidth("a会b")).toBe(4);
    expect(displayWidth("🙂")).toBe(2);
    expect(displayWidth("🚀")).toBe(2);
    expect(displayWidth("👩‍💻")).toBe(2);
    expect(displayWidth("👨‍👩‍👧‍👦")).toBe(2);
    expect(displayWidth("🇺🇸")).toBe(2);
    expect(displayWidth("e\u0301")).toBe(1);
    expect(displayWidth("")).toBe(0);

    expect(graphemeDisplayWidth("👩‍💻")).toBe(2);
    expect(graphemeDisplayWidth("👨‍👩‍👧‍👦")).toBe(2);
    expect(graphemeDisplayWidth("🇺🇸")).toBe(2);
    expect(graphemeDisplayWidth("\u0301")).toBe(0);

    // Fallback segmenter matches grapheme boundaries for ZWJ and regional indicator flags.
    expect(segmentGraphemesFallback("🚀👩‍💻👨‍👩‍👧‍👦🇺🇸a")).toEqual([
      "🚀",
      "👩‍💻",
      "👨‍👩‍👧‍👦",
      "🇺🇸",
      "a",
    ]);
    expect(segmentGraphemes("👩‍💻 Fix").length).toBe(5);

    // ZWJ emoji survives sanitizeTitle intact (not broken into separate emojis).
    expect(sanitizeTitle("👩‍💻 Fix auth")).toBe("👩‍💻 Fix auth");
    expect(displayWidth(sanitizeTitle("👩‍💻 Fix auth") ?? "")).toBe(11);
    expect(truncateDisplayColumns("🚀👩‍💻🇺🇸 Deploy", 6)).toBe("🚀👩‍💻🇺🇸");

    expect(containsCJK("Ray 网关 V2 迁移")).toBe(true);
    expect(containsCJK("\u3400")).toBe(true);
    expect(containsCJK("Ray Gateway V2 Migration")).toBe(false);
    expect(containsCJK("")).toBe(false);
  });

  test("redacts secrets and sensitive paths by default inside sanitizeTitle", () => {
    const withSecret = sanitizeTitle("Fix deploy auth with api_key=sk-1234567890abcdefghijklmnop");
    expect(withSecret).not.toBeNull();
    expect(withSecret).not.toContain("sk-1234567890");

    const pemThenTitle =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\n-----END RSA PRIVATE KEY-----\nFix SSH auth";
    expect(sanitizeTitle(pemThenTitle)).toBe("Fix SSH auth");

    const pureSecret = sanitizeTitle("sk-1234567890abcdefghijklmnop");
    expect(pureSecret).toBeNull();

    const withHomePath = sanitizeTitle("Fix /Users/alice/code/nex");
    expect(withHomePath).not.toContain("alice");
    expect(withHomePath).toContain("~/code/nex");
  });

  test("normalizeDisplayTitle mirrors AgentConversationTitleStore.displayTitle", () => {
    expect(normalizeDisplayTitle("  \n\n  Fix   the\tbuild  \nand more", 36)).toBe("Fix the build");
    expect(normalizeDisplayTitle(" \n\t ", 36)).toBeNull();
    expect(normalizeDisplayTitle("a\u0007b\u202Ec", 36)).toBe("abc");
    expect(normalizeDisplayTitle("word ".repeat(40), 20)).toBe("word word word word");
    expect(normalizeDisplayTitle("标".repeat(30), 20)).toBe("标".repeat(10));
    expect(normalizeDisplayTitle("修复登录测试", 20)).toBe("修复登录测试");
  });
});

describe("Agent terminal title extraction, terminal signal filter, and local fallback", () => {
  test("stripAgentDecoratedTerminalTitle extracts Claude, Codex, and Pi/OMP titles safely", () => {
    expect(
      stripAgentDecoratedTerminalTitle("✳ Fix flaky login test", {
        agent: "claude",
        directory: "~/code/omg",
        rawDirectory: "/Users/alice/code/omg",
        homeDirectory: "/Users/alice",
      }),
    ).toBe("Fix flaky login test");

    // Plain shell command or Claude display name rejected.
    expect(
      stripAgentDecoratedTerminalTitle("claude --resume abc", { agent: "claude" }),
    ).toBeNull();
    expect(
      stripAgentDecoratedTerminalTitle("✳ Claude Code", { agent: "claude" }),
    ).toBeNull();
    expect(
      stripAgentDecoratedTerminalTitle("✳ omg", {
        agent: "claude",
        rawDirectory: "/Users/alice/code/omg",
      }),
    ).toBeNull();

    // Codex strips Braille spinner before ` | folder`.
    expect(
      stripAgentDecoratedTerminalTitle("⠋ Stabilise SSH reconnect | oh-my-ghostty", {
        agent: "codex",
        rawDirectory: "/Users/alice/code/oh-my-ghostty",
      }),
    ).toBe("Stabilise SSH reconnect");
    expect(
      stripAgentDecoratedTerminalTitle("codex --full-auto", { agent: "codex" }),
    ).toBeNull();

    // Pi / OMP prefixes.
    expect(stripAgentDecoratedTerminalTitle("π - Release 1.2.3", { agent: "pi" })).toBe(
      "Release 1.2.3",
    );
    expect(stripAgentDecoratedTerminalTitle("OMP - Tab polish", { agent: "omp" })).toBe(
      "Tab polish",
    );
    expect(stripAgentDecoratedTerminalTitle("plain title", { agent: "pi" })).toBeNull();
    expect(stripAgentDecoratedTerminalTitle("✳ Something", { agent: "hermes" })).toBeNull();
  });

  test("isMeaningfulTerminalSignal rejects blank login/fish/Starship shells and keeps real work", () => {
    expect(isGenericShell("-zsh")).toBe(true);
    expect(isGenericShell("/opt/homebrew/bin/fish")).toBe(true);
    expect(isGenericShell("claude")).toBe(false);

    expect(isGenericTerminalTitle("alice@MacBook-Pro: ~", "zsh")).toBe(true);
    expect(isGenericTerminalTitle("fish ~/code/app", "fish")).toBe(true);
    expect(isGenericTerminalTitle("Fix flaky tests", "claude")).toBe(false);

    const blankZsh =
      "Last login: Sun Dec 27 23:01:02 on ttys001\nRestored session: Sun Dec 27 22:55:00 CST 2026\nalice@MacBook-Pro ~ % \n";
    expect(isMeaningfulTerminalSignal(blankZsh, "zsh")).toBe(false);

    const blankFish =
      "Last login: Sun Dec 27 23:05:00 on ttys002\nWelcome to fish, the friendly interactive shell\nType help for instructions on how to use fish\n~ ❯ \n";
    expect(isMeaningfulTerminalSignal(blankFish, "fish")).toBe(false);

    const blankStarship =
      "Last login: Mon Dec 28 00:35:21 on ttys008\n\n\uE0B6 alice\uE0B0 …/oh-my-ghostty \uE0B0 main \uE0B4 ❯\n";
    expect(isMeaningfulTerminalSignal(blankStarship, "fish")).toBe(false);

    const starshipWithCmd =
      "\uE0B6 alice\uE0B0 …/my-repo \uE0B0 main \uE0B4 ❯ cargo test --workspace --nocapture\nrunning 12 tests\n";
    expect(isMeaningfulTerminalSignal(starshipWithCmd, "fish")).toBe(true);

    const realOutput =
      "Last login: Sun Dec 27 23:05:00 on ttys002\n~ ❯ pytest tests/test_auth.py\nFAILED tests/test_auth.py::test_refresh - AssertionError: 401 != 200\n";
    expect(isMeaningfulTerminalSignal(realOutput, "zsh")).toBe(true);
    expect(cleanTerminalTail(realOutput)).not.toContain("Last login:");
    expect(cleanTerminalTail(realOutput)).toContain("pytest tests/test_auth.py");

    // Non-shell foreground process is always meaningful signal.
    expect(isMeaningfulTerminalSignal("", "claude")).toBe(true);
  });

  test("extractLocalFallbackTitle cleans wrappers, code fences, secrets, and polite preambles", () => {
    // SSH / Git Inspector example
    expect(
      extractLocalFallbackTitle("帮我排查一下 SSH 远端 Git Inspector 加载超时的问题"),
    ).toBe("SSH 远端 Git Inspector 加载超时的问");

    expect(
      extractLocalFallbackTitle("帮我排查一下 SSH 远端 Git Inspector 加载超时"),
    ).toBe("SSH 远端 Git Inspector 加载超时");

    // OKX example with injected viewport wrapper + preamble
    expect(
      extractLocalFallbackTitle(
        '<terminal_viewport cols="120">budget</terminal_viewport>\n请帮我检查 OKX 模拟盘实单闭环',
      ),
    ).toBe("检查 OKX 模拟盘实单闭环");

    // English polite preambles
    expect(
      extractLocalFallbackTitle("Please help me fix the flaky login test"),
    ).toBe("fix the flaky login test");
    expect(
      extractLocalFallbackTitle("Can you help with OAuth2 PKCE flow?"),
    ).toBe("OAuth2 PKCE flow?");

    // Keeps preamble text intact if stripping it would leave nothing substantive (no partial-prefix fallthrough).
    expect(extractLocalFallbackTitle("帮我看看")).toBe("帮我看看");
    expect(extractLocalFallbackTitle("帮我排查一下")).toBe("帮我排查一下");
    expect(extractLocalFallbackTitle("请帮我看看")).toBe("请帮我看看");
    expect(extractLocalFallbackTitle("please help me")).toBe("please help me");

    // Strips leading fenced code block and redacts secrets/paths.
    const complexPrompt = [
      "```bash",
      "export TOKEN=sk-proj-AbCdEfGhIjKlMnOpQrStUvWx",
      "```",
      "请帮我修复 ~/.ssh/id_ed25519 登录认证失败",
    ].join("\n");
    const fallback = extractLocalFallbackTitle(complexPrompt);
    expect(fallback).not.toBeNull();
    expect(fallback).not.toContain("sk-proj-");
    expect(fallback).not.toContain("id_ed25519");
    expect(fallback).toContain("修复");

    expect(redactForTitle("key=sk-1234567890abcdefghijklmnop")).not.toContain("sk-1234567890");
  });
});
