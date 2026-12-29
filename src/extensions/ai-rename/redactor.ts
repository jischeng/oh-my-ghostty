// Secret, sensitive path, and prompt seed redaction/cleaning helpers for AI Rename.
// Pure, zero-dependency TypeScript matching OMG's 14-rule AISecretRedactor plus
// sensitive filesystem path scrubbing, injected-wrapper stripping, XML tag escaping,
// and UTF-8 character-boundary truncation.

export const REDACTED_PLACEHOLDER = "[REDACTED]";

export const DEFAULT_XML_CLOSING_TAGS: readonly string[] = [
  "</first_prompt>",
  "</native_title>",
  "</project>",
  "</session_context>",
];

interface RedactionRule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

// Exact 14-rule OMG AISecretRedactor (order matters; idempotent).
const SECRET_REDACTION_RULES: readonly RedactionRule[] = [
  // 1. PEM private key blocks, including trailing END line when present (or truncated tail).
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*)/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // 2. URL userinfo such as https://user:token@host/
  {
    pattern: /\b([a-z][a-z0-9+.-]*):\/\/[^/\s@]+@/g,
    replacement: `$1://${REDACTED_PLACEHOLDER}@`,
  },
  // 3. Bearer tokens
  {
    pattern: /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: `Bearer ${REDACTED_PLACEHOLDER}`,
  },
  // 4. JWT tokens
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // 5. Anthropic API keys
  {
    pattern: /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // 6. OpenAI / generic sk- keys
  {
    pattern: /\bsk-[A-Za-z0-9_-]{16,}/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // 7. Slack tokens
  {
    pattern: /\bxox[abprs]-[A-Za-z0-9-]{8,}/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // 8. GitHub fine-grained PATs
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // 9. GitHub classic tokens
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // 10. GitLab PATs
  {
    pattern: /\bglpat-[A-Za-z0-9_-]{16,}/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // 11. AWS access key IDs
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // 12. Google API keys
  {
    pattern: /\bAIza[0-9A-Za-z_-]{30,}/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // 13. npm tokens
  {
    pattern: /\bnpm_[A-Za-z0-9]{30,}/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // 14. Generic key/value pairs (api_key, token, password, secret, etc.)
  {
    pattern:
      /\b(api[_-]?key|access[_-]?key|secret[_-]?key|key|token|password|passwd|secret)(\s*[:=]\s*)(["']?)(?![\s"']*(?:\[REDACTED\]|<\/))[^\s"']{4,}\3/gi,
    replacement: `$1$2$3${REDACTED_PLACEHOLDER}$3`,
  },
];

export const SECRET_REDACTION_RULE_COUNT = SECRET_REDACTION_RULES.length;

/**
 * Removes credential-shaped values before prompts or error excerpts leave the process.
 * When `hiding` is provided, literal occurrences of that secret are replaced first.
 */
export function redactSecrets(text: string, hiding?: string | null): string {
  if (!text) return "";
  let result = text;
  if (hiding && hiding.length > 0) {
    result = result.split(hiding).join(REDACTED_PLACEHOLDER);
  }
  for (const rule of SECRET_REDACTION_RULES) {
    result = result.replace(rule.pattern, rule.replacement);
  }
  return result;
}

// Sensitive path rules:
// 1. System credential files (/etc/shadow, /etc/passwd, /etc/master.passwd, /etc/sudoers*, /etc/ssh/ssh_host_*).
const SYSTEM_SECRET_PATH_RE =
  /(^|[\s"'`(=:,;[\]{}@])\/(?:private\/)?etc\/(?:shadow|passwd|master\.passwd|sudoers(?:\.d\/[^\s"'`<>|;,)\]}]*[^\s"'`<>|;,)\]}.])?|ssh\/ssh_host_[^\s"'`<>|;,)\]}]*[^\s"'`<>|;,)\]}.])(?=$|[\s"'`<>|;,)\]}?!]|\.(?:$|[\s"'`<>|;,)\]}?!]))/gi;

// 2. Sensitive Unix/tilde/relative dotfiles & credential dirs (.ssh, .aws, .gnupg, .kube, .env*, .netrc, .git-credentials, .npmrc, .pypirc, .docker/config.json).
const UNIX_SENSITIVE_PATH_RE =
  /(^|[\s"'`(=:,;[\]{}@])(?:(?:~\/|\/(?:[^\s"'`<>|;,)\]}/]+\/)*|\.{1,2}\/)(?:(?:\.ssh|\.aws|\.gnupg|\.kube)(?:\/[^\s"'`<>|;,)\]}]*[^\s"'`<>|;,)\]}.])?|\.netrc|\.git-credentials|\.npmrc|\.pypirc|\.docker\/config\.json|\.env(?:\.[A-Za-z0-9_-]+)*)|(?:\.ssh|\.aws|\.gnupg|\.kube)(?:\/[^\s"'`<>|;,)\]}]*[^\s"'`<>|;,)\]}.])|\.env(?:\.[A-Za-z0-9_-]+)*)(?=$|[\s"'`<>|;,)\]}?!]|\.(?:$|[\s"'`<>|;,)\]}?!]))/gi;

// 3. Sensitive Windows paths (C:\Users\<name>\.ssh\..., .aws, .gnupg, .kube, .env*, .docker\config.json, .netrc, .git-credentials, .npmrc, .pypirc).
const WINDOWS_SENSITIVE_PATH_RE =
  /(^|[\s"'`(=:,;[\]{}@])(?:[A-Za-z]:\\(?:[^\s"'`<>|;,)\]}\\]+\\)*|\\)(?:(?:\.ssh|\.aws|\.gnupg|\.kube)(?:\\[^\s"'`<>|;,)\]}]*[^\s"'`<>|;,)\]}.])?|\.netrc|\.git-credentials|\.npmrc|\.pypirc|\.docker\\config\.json|\.env(?:\.[A-Za-z0-9_-]+)*)(?=$|[\s"'`<>|;,)\]}?!]|\.(?:$|[\s"'`<>|;,)\]}?!]))/gi;

// 4. Non-secret user home directory prefixes containing usernames:
//    /Users/<name>/... -> ~/..., /home/<name>/... -> ~/..., C:\Users\<name>\... -> ~\...
const UNIX_USER_HOME_RE =
  /(^|[\s"'`(=:,;[\]{}@])\/(?:Users|home)\/[^\s"'`<>|;,)\]}/]+(\/(?=[^\s"'`<>|;,)\]}])|(?=$|[\s"'`<>|;,)\]}?!]|\.(?:$|[\s"'`<>|;,)\]}?!])))/g;

const WINDOWS_USER_HOME_RE =
  /(^|[\s"'`(=:,;[\]{}@])[A-Za-z]:\\Users\\[^\s"'`<>|;,)\]}\\]+(\\(?=[^\s"'`<>|;,)\]}])|(?=$|[\s"'`<>|;,)\]}?!]|\.(?:$|[\s"'`<>|;,)\]}?!])))/gi;

/**
 * Redacts sensitive filesystem paths (SSH keys, cloud credentials, GPG, kubeconfig,
 * .env files, /etc/passwd, /etc/shadow) to `[REDACTED]` and strips OS usernames from
 * home directory prefixes (`/Users/<name>/...`, `/home/<name>/...`, `C:\Users\<name>\...`)
 * while preserving safe relative code paths and repository names.
 */
export function redactSensitivePaths(text: string): string {
  if (!text) return "";
  let result = text;
  result = result.replace(SYSTEM_SECRET_PATH_RE, `$1${REDACTED_PLACEHOLDER}`);
  result = result.replace(UNIX_SENSITIVE_PATH_RE, `$1${REDACTED_PLACEHOLDER}`);
  result = result.replace(WINDOWS_SENSITIVE_PATH_RE, `$1${REDACTED_PLACEHOLDER}`);
  result = result.replace(UNIX_USER_HOME_RE, "$1~$2");
  result = result.replace(WINDOWS_USER_HOME_RE, "$1~$2");
  return result;
}

/**
 * Redacts both secret values and sensitive filesystem paths from outbound context.
 */
export function redactContext(text: string, hiding?: string | null): string {
  if (!text) return "";
  return redactSensitivePaths(redactSecrets(text, hiding));
}

/**
 * Redacts secrets and sensitive paths from candidate title text.
 */
export function redactForTitle(text: string, hiding?: string | null): string {
  return redactContext(text, hiding);
}

const EXCLUDED_PROJECT_DIRS = new Set([
  "",
  "/",
  "~",
  "/tmp",
  "/private/tmp",
  "/var/tmp",
  "/root",
]);

const SENSITIVE_BASENAMES = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
]);

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Extracts a safe repository/workspace folder basename from a working directory or
 * `file://` URL. Strips full paths and usernames and rejects bare root/home/tmp dirs.
 */
export function extractProjectName(
  cwd: string | null | undefined,
  homeDir?: string | null,
): string | null {
  if (!cwd) return null;
  let trimmed = cwd.trim();
  if (!trimmed) return null;

  if (/^file:\/\//i.test(trimmed)) {
    const match = /^file:\/\/[^/]*(\/.*)$/i.exec(trimmed);
    if (!match || !match[1]) return null;
    trimmed = safeDecodeUriComponent(match[1]);
  }

  let normalized = trimmed.replace(/\\/g, "/");
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, "");
  }
  if (!normalized || EXCLUDED_PROJECT_DIRS.has(normalized)) return null;

  if (homeDir) {
    let normHome = homeDir.trim().replace(/\\/g, "/");
    if (normHome.length > 1) normHome = normHome.replace(/\/+$/, "");
    if (normHome && normalized === normHome) return null;
  }

  // Reject bare OS home roots (/Users/<user>, /home/<user>, C:/Users/<user>) and bare drive roots (C:)
  if (
    /^\/(?:Users|home)\/[^/]+$/i.test(normalized) ||
    /^[A-Za-z]:\/Users\/[^/]+$/i.test(normalized) ||
    /^[A-Za-z]:\/?$/.test(normalized)
  ) {
    return null;
  }

  const slashIdx = normalized.lastIndexOf("/");
  const base = (slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized).trim();
  if (!base || base === "." || base === ".." || base === "/" || base === "~") return null;
  if (SENSITIVE_BASENAMES.has(base.toLowerCase())) return null;
  if (redactContext(normalized).includes(REDACTED_PLACEHOLDER)) return null;
  if (/[\x00-\x1f\x7f<>@]|[\w-]{36,}/.test(base)) return null;
  return base;
}

// Machine-injected XML wrapper names that coding agents prepend to user messages.
const INJECTED_WRAPPER_NAMES = new Set([
  "local-command-caveat",
  "command-name",
  "command-message",
  "command-args",
  "local-command-stdout",
  "system-reminder",
  "external_codex_apps_open_page",
  "recommended_plugins",
  "environment_context",
  "instructions",
  "pasted_content",
  "skills_instructions",
  "model_switch",
  "codex_apps_client_time_context",
  "task-notification",
  "turn_aborted",
  "codex_internal_context",
  "user_instructions",
  "subagent_notification",
  "user_shell_command",
  "skill",
  "terminal_viewport",
  "system_message",
]);

const INJECTED_WRAPPER_PREFIXES: readonly string[] = [
  "external_codex_apps_selected_page_part",
];

const INTERRUPTION_MARKERS = new Set([
  "[Request interrupted by user]",
  "[Request interrupted by user for tool use]",
]);

const ORPHAN_QUOTES = new Set(['"', "'", "\u201C", "\u201D", "\u2018", "\u2019", "`"]);

function isInjectedWrapperName(name: string): boolean {
  const lower = name.toLowerCase();
  if (INJECTED_WRAPPER_NAMES.has(lower)) return true;
  return INJECTED_WRAPPER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function findClosingTagEnd(text: string, tagName: string, searchFrom: number): { start: number; end: number } | null {
  const lower = text.toLowerCase();
  const needle = `</${tagName.toLowerCase()}`;
  let pos = searchFrom;
  while (pos < text.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) return null;
    const afterName = idx + needle.length;
    if (afterName < text.length) {
      const nextCh = text[afterName]!;
      if (nextCh !== ">" && nextCh !== "/" && !/\s/.test(nextCh)) {
        pos = afterName;
        continue;
      }
    }
    const gt = text.indexOf(">", afterName);
    if (gt === -1) return null;
    return { start: idx, end: gt + 1 };
  }
  return null;
}

function collapseSkillInvocation(text: string): string {
  if (!text.startsWith("<skill ")) return text;
  const openEnd = text.indexOf(">");
  if (openEnd === -1) return text;
  const closeMatch = findClosingTagEnd(text, "skill", openEnd + 1);
  if (!closeMatch) return text;
  const opening = text.slice(0, openEnd);
  const nameMatch = /name="([^"]+)"/.exec(opening);
  if (!nameMatch || !nameMatch[1]) return text;
  const command = `/skill:${nameMatch[1]}`;
  const rest = text.slice(closeMatch.end).trim();
  return rest ? `${command}\n${rest}` : command;
}

function stripLeadingInjectedWrappers(text: string): string {
  let current = text;
  while (current.startsWith("<")) {
    const openEnd = current.indexOf(">");
    if (openEnd === -1) break;
    const header = current.slice(1, openEnd);
    const nameMatch = /^([^\s/>]+)/.exec(header);
    if (!nameMatch || !nameMatch[1]) break;
    const tagName = nameMatch[1];
    if (!isInjectedWrapperName(tagName)) break;
    if (tagName.toLowerCase() === "pasted_content") break;
    const closing = findClosingTagEnd(current, tagName, openEnd + 1);
    const nextStart = closing ? closing.end : openEnd + 1;
    current = current.slice(nextStart).trim();
  }
  return current;
}

function orphanQuoteStart(text: string, index: number): number {
  let cursor = index;
  while (cursor > 0) {
    const prev = cursor - 1;
    const ch = text[prev]!;
    if (/\s/.test(ch)) {
      cursor = prev;
      continue;
    }
    if (ORPHAN_QUOTES.has(ch)) return prev;
    break;
  }
  return index;
}

function orphanQuoteEnd(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length) {
    const ch = text[cursor]!;
    if (/\s/.test(ch)) {
      cursor += 1;
      continue;
    }
    if (ORPHAN_QUOTES.has(ch)) return cursor + 1;
    break;
  }
  return index;
}

function removeUserPasteWrappers(text: string, keepBody: boolean): string {
  if (!text.toLowerCase().includes("<pasted_content")) return text.trim();
  let output = "";
  let cursor = 0;
  let search = 0;
  const lower = text.toLowerCase();
  const needle = "<pasted_content";
  while (search < text.length) {
    const openIdx = lower.indexOf(needle, search);
    if (openIdx === -1) break;
    const afterName = openIdx + needle.length;
    const openEnd = text.indexOf(">", afterName);
    if (openEnd === -1) break;
    const sep = text[afterName];
    if (sep !== ">" && sep !== "/" && !/\s/.test(sep ?? "")) {
      search = afterName;
      continue;
    }
    const closing = findClosingTagEnd(text, "pasted_content", openEnd + 1);
    if (!closing) {
      search = openEnd + 1;
      continue;
    }
    let start = openIdx;
    let end = closing.end;
    if (!keepBody) {
      start = orphanQuoteStart(text, start);
      end = orphanQuoteEnd(text, end);
    }
    output += text.slice(cursor, start);
    if (keepBody) {
      output += text.slice(openEnd + 1, closing.start);
    } else if (
      output.endsWith(" ") &&
      end < text.length &&
      text[end] === " "
    ) {
      end += 1;
    }
    cursor = end;
    search = closing.end;
  }
  output += text.slice(cursor);
  return output.trim();
}

function isMeaninglessPasteOrSystemLine(trimmed: string): boolean {
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("# agents.md instructions") || lower.startsWith("agents.md instructions")) {
    return true;
  }
  if (/^@\/(?:Users|home)\/.+\.(?:md|txt)$/i.test(trimmed)) {
    return true;
  }
  if (
    trimmed.startsWith("<cwd>") ||
    trimmed.startsWith("<shell>") ||
    trimmed.startsWith("<current_date>") ||
    trimmed.startsWith("<timezone>") ||
    trimmed.startsWith("<filesystem>") ||
    trimmed.startsWith("</filesystem>") ||
    trimmed.startsWith("<permission_profile") ||
    trimmed.startsWith("</environment_context>") ||
    trimmed.startsWith("<image") ||
    trimmed.startsWith("</image>")
  ) {
    return true;
  }
  if (trimmed.startsWith("[Image: source: ") && trimmed.endsWith("]")) {
    return true;
  }
  return false;
}

function cleanUserProse(raw: string): string {
  let text = raw;
  for (const tag of ["recommended_plugins", "environment_context", "instructions"]) {
    const blockRe = new RegExp(`(^|\\n)[ \\t]*<${tag}>[\\s\\S]*?<\\/${tag}>`, "gi");
    text = text.replace(blockRe, "$1");
  }

  const lines = text.split("\n");
  const filtered: string[] = [];
  let inInstructions = false;
  let inFiles = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const lower = trimmed.toLowerCase();
    if (lower.startsWith("<instructions>")) {
      inInstructions = true;
      continue;
    }
    if (inInstructions) {
      if (lower.startsWith("</instructions>")) inInstructions = false;
      continue;
    }
    if (
      trimmed.startsWith("# Files mentioned by the user") ||
      trimmed.startsWith("Files mentioned by the user")
    ) {
      inFiles = true;
      continue;
    }
    if (inFiles) {
      if (trimmed.startsWith("## ")) continue;
      if (trimmed.length > 0) inFiles = false;
    }
    if (isMeaninglessPasteOrSystemLine(trimmed)) continue;
    filtered.push(line);
  }
  return filtered.join("\n").trim();
}

export interface CleanPromptSeedOptions {
  readonly keepUserPastes?: boolean;
}

/**
 * Strips machine-injected agent XML wrappers, interruption markers, skill bodies,
 * and pasted attachment boilerplate from a raw user prompt seed.
 */
export function cleanPromptSeedText(raw: string, options?: CleanPromptSeedOptions): string {
  if (!raw) return "";
  let text = raw.replace(/\r\n?/g, "\n").trim();
  if (!text || INTERRUPTION_MARKERS.has(text)) return "";

  text = collapseSkillInvocation(text);
  text = stripLeadingInjectedWrappers(text);
  text = removeUserPasteWrappers(text, options?.keepUserPastes === true);

  const output: string[] = [];
  let prose: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (fenceChar !== null) {
      output.push(line);
      let run = 0;
      while (run < trimmed.length && trimmed[run] === fenceChar) run += 1;
      if (run >= fenceLen && trimmed.slice(run).trim() === "") {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const first = trimmed[0];
    if (first === "`" || first === "~") {
      let run = 0;
      while (run < trimmed.length && trimmed[run] === first) run += 1;
      if (run >= 3) {
        if (prose.length > 0) {
          const cleaned = cleanUserProse(prose.join("\n"));
          if (cleaned) output.push(cleaned);
          prose = [];
        }
        output.push(line);
        fenceChar = first;
        fenceLen = run;
        continue;
      }
    }
    prose.push(line);
  }

  if (prose.length > 0) {
    const cleaned = cleanUserProse(prose.join("\n"));
    if (cleaned) output.push(cleaned);
  }

  return output.join("\n").trim();
}

/**
 * Case-insensitively escapes closing XML framing tags (e.g. `</first_prompt>` -> `<\/first_prompt>`)
 * so untrusted prompt or title text cannot break out of structured LLM framing.
 */
export function escapeXmlClosingTags(
  text: string,
  tags: readonly string[] = DEFAULT_XML_CLOSING_TAGS,
): string {
  if (!text) return "";
  let result = text;
  for (const tag of tags) {
    if (!tag.startsWith("</")) continue;
    const escaped = `<\\/${tag.slice(2)}`;
    const regex = new RegExp(tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    result = result.replace(regex, () => escaped);
  }
  return result;
}

/**
 * Computes the UTF-8 encoded byte length of a string without allocating buffers.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 0x7f) bytes += 1;
    else if (cp <= 0x7ff) bytes += 2;
    else if (cp <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/**
 * Trims and truncates `text` to at most `maxBytes` UTF-8 bytes on a Unicode
 * code-point boundary (never splitting multi-byte CJK chars or UTF-16 surrogate pairs).
 */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (!text || maxBytes <= 0) return "";
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (utf8ByteLength(trimmed) <= maxBytes) return trimmed;

  let kept = "";
  let used = 0;
  for (const ch of trimmed) {
    const cp = ch.codePointAt(0)!;
    const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (used + size > maxBytes) break;
    kept += ch;
    used += size;
  }
  return kept;
}
