// Title sanitization, Unicode grapheme display width, agent terminal title extraction,
// terminal noise rejection, and local fallback title extraction for AI Rename.
// Pure TypeScript faithful to OMG's AITitleSanitizer + AgentConversationTitleStore +
// TerminalTabPresentationResolver + Rex context noise filters.

import { cleanPromptSeedText, redactForTitle, utf8ByteLength } from "./redactor";

export const DEFAULT_TITLE_MAX_WIDTH = 36;
export const NATIVE_TITLE_MAX_WIDTH = 120;
export const MIN_TITLE_MAX_WIDTH = 12;
export const MAX_TITLE_MAX_WIDTH = 80;

export interface SanitizeTitleOptions {
  readonly maxWidth?: number;
  readonly redact?: boolean;
}

export interface AgentTerminalTitleContext {
  readonly agent: string;
  readonly agentDisplayName?: string;
  readonly directory?: string | null;
  readonly rawDirectory?: string | null;
  readonly homeDirectory?: string | null;
}

const TITLE_PREFIXES: readonly string[] = [
  "title:",
  "标题：",
  "标题:",
  "会话标题：",
  "会话标题:",
];

const LEADING_MARKERS: readonly string[] = ["#", "-", "*", "•"];

const QUOTE_PAIRS: readonly (readonly [string, string])[] = [
  ['"', '"'],
  ["'", "'"],
  ["\u201C", "\u201D"], // “ ”
  ["\u2018", "\u2019"], // ‘ ’
  ["\u300C", "\u300D"], // 「 」
  ["`", "`"],
];

const TRAILING_PUNCTUATION = new Set([
  ".",
  "。",
  "…",
  "⋯",
  "!",
  "！",
  ",",
  "，",
  ";",
  "；",
  ":",
  "：",
  "、",
]);

const LEADING_PUNCTUATION = new Set([
  ",",
  "，",
  ";",
  "；",
  ".",
  "…",
  "⋯",
]);

const ELLIPSIS_CHARS = new Set(["…", "⋯", "."]);

const STATUS_GLYPHS = new Set(Array.from("✳✻✶✢✽·•*●○◐◓◑◒"));

const PI_OMP_PREFIXES: readonly string[] = [
  "π - ",
  "Pi - ",
  "pi - ",
  "OMP - ",
  "omp - ",
];

const GENERIC_SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "tcsh",
  "csh",
  "nu",
  "elvish",
  "pwsh",
  "powershell",
  "cmd",
  "login",
]);

// ---------------------------------------------------------------------------
// Unicode Grapheme Segmentation & Display Width
// ---------------------------------------------------------------------------

interface GraphemeSegmenterLike {
  segment(input: string): Iterable<{ readonly segment: string }>;
}

let cachedSegmenter: GraphemeSegmenterLike | null | undefined;

function getIntlSegmenter(): GraphemeSegmenterLike | null {
  if (cachedSegmenter !== undefined) return cachedSegmenter;
  try {
    if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
      cachedSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
      return cachedSegmenter;
    }
  } catch {
    // Fall through to pure-JS fallback segmenter.
  }
  cachedSegmenter = null;
  return null;
}

function isRegionalIndicator(cp: number): boolean {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

function isEmojiModifier(cp: number): boolean {
  return cp >= 0x1f3fb && cp <= 0x1f3ff;
}

function isVariationSelector(cp: number): boolean {
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
}

function isCombiningExtend(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x20e3 ||
    isVariationSelector(cp) ||
    isEmojiModifier(cp) ||
    (cp >= 0xe0020 && cp <= 0xe007f)
  );
}

/**
 * Fallback grapheme segmentation handling surrogate pairs, regional indicator
 * flags (`🇺🇸`), ZWJ emoji sequences (`👩‍💻`, `👨‍👩‍👧‍👦`), skin tone modifiers,
 * variation selectors, and combining marks.
 */
export function segmentGraphemesFallback(text: string): string[] {
  const cps = Array.from(text);
  const clusters: string[] = [];
  let i = 0;

  while (i < cps.length) {
    let cluster = cps[i]!;
    const firstCp = cluster.codePointAt(0)!;
    i += 1;

    // Pair two regional indicator symbols into a single flag grapheme.
    if (isRegionalIndicator(firstCp) && i < cps.length) {
      const nextCp = cps[i]!.codePointAt(0)!;
      if (isRegionalIndicator(nextCp)) {
        cluster += cps[i]!;
        i += 1;
      }
    }

    // Consume trailing combining marks, variation selectors, skin tones, and ZWJ chains.
    while (i < cps.length) {
      const nextCh = cps[i]!;
      const nextCp = nextCh.codePointAt(0)!;
      if (isCombiningExtend(nextCp)) {
        cluster += nextCh;
        i += 1;
      } else if (nextCp === 0x200d && i + 1 < cps.length) {
        cluster += nextCh + cps[i + 1]!;
        i += 2;
      } else {
        break;
      }
    }

    clusters.push(cluster);
  }

  return clusters;
}

/**
 * Splits `text` into user-perceived Unicode grapheme clusters using `Intl.Segmenter`
 * when available and a full ZWJ/flag/combining-mark fallback otherwise.
 */
export function segmentGraphemes(text: string): string[] {
  if (!text) return [];
  const segmenter = getIntlSegmenter();
  if (segmenter) {
    const out: string[] = [];
    for (const seg of segmenter.segment(text)) {
      out.push(seg.segment);
    }
    return out;
  }
  return segmentGraphemesFallback(text);
}

function isZeroWidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0xfeff
  );
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) || // Regional indicator flags (🇺🇸)
    (cp >= 0x1f300 && cp <= 0x1f64f) || // Misc Symbols & Pictographs, Emoticons (🙂)
    (cp >= 0x1f680 && cp <= 0x1f6ff) || // Transport & Map Symbols (🚀)
    (cp >= 0x1f900 && cp <= 0x1f9ff) || // Supplemental Symbols & Pictographs
    (cp >= 0x1fa70 && cp <= 0x1faff) || // Symbols & Pictographs Extended-A
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function isEmojiLikeCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1f1e6 && cp <= 0x1faff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    cp === 0x200d ||
    cp === 0xfe0f ||
    cp === 0x20e3
  );
}

/**
 * Display width of a single Unicode grapheme cluster:
 * 0 for zero-width/combining-only clusters, 2 for East Asian wide / CJK / emoji
 * (including multi-codepoint ZWJ & flag emojis), and 1 for ASCII / halfwidth.
 */
export function graphemeDisplayWidth(grapheme: string): number {
  if (!grapheme) return 0;
  let allZeroWidth = true;
  let hasWide = false;
  let hasEmojiPresentation = false;

  for (const ch of grapheme) {
    const cp = ch.codePointAt(0)!;
    if (!isZeroWidthCodePoint(cp)) {
      allZeroWidth = false;
    }
    if (isWideCodePoint(cp)) {
      hasWide = true;
    }
    if (cp === 0xfe0f || cp === 0x200d || cp === 0x20e3) {
      hasEmojiPresentation = true;
    }
  }

  if (allZeroWidth) return 0;
  return hasWide || hasEmojiPresentation ? 2 : 1;
}

/**
 * Total terminal/tab display column width of `text`.
 */
export function displayWidth(text: string): number {
  if (!text) return 0;
  let total = 0;
  for (const grapheme of segmentGraphemes(text)) {
    total += graphemeDisplayWidth(grapheme);
  }
  return total;
}

/**
 * Whether `text` contains any CJK Unified Ideograph character.
 */
export function containsCJK(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x20000 && cp <= 0x2a6df)
    ) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Escape, Code Fence, Control, Markdown & Punctuation Stripping
// ---------------------------------------------------------------------------

/**
 * Strips ANSI CSI/OSC/DCS escape sequences, stray ESC characters, and literal
 * escaped ANSI artifacts (`\x1b[...]`, `\u001b[...]`, `^[[...`).
 */
export function stripAnsiAndEscapes(text: string): string {
  if (!text) return "";
  let out = text;
  // Real ANSI CSI sequences (\x1b[...finalByte)
  out = out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  // Real ANSI OSC sequences (\x1b]...BEL or ST)
  out = out.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  // Real ANSI DCS/SOS/PM/APC sequences
  out = out.replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)/g, "");
  // 2-byte ESC sequences and any remaining lone ESC
  out = out.replace(/\x1b[@-Z\\-_]/g, "");
  out = out.replace(/\x1b/g, "");
  // Literal escaped ANSI artifacts (\x1b[31m, \u001b[0m, \033[32m, ^[[31m)
  out = out.replace(/\\(?:u001[bB]|x1[bB]|033)\[[0-9;?]*[A-Za-z]/g, "");
  out = out.replace(/\^\[\[[0-9;?]*[A-Za-z]/g, "");
  return out;
}

/**
 * Removes fenced markdown code blocks (` ```lang ... ``` ` and ` ~~~ ... ~~~ `),
 * including unclosed trailing fences and single-line ` ```...``` ` blocks.
 */
export function stripFencedCodeBlocks(text: string): string {
  if (!text) return "";
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const kept: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (fenceChar !== null) {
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
        const rest = trimmed.slice(run);
        // Single-line closed triple-backtick/tilde fence: drop the whole line.
        const closingFence = first.repeat(run);
        if (rest.length >= run && rest.endsWith(closingFence)) {
          continue;
        }
        fenceChar = first;
        fenceLen = run;
        continue;
      }
    }

    kept.push(line);
  }

  return kept.join("\n");
}

function isUnicodeSpaceSeparator(cp: number): boolean {
  return (
    cp === 0x0020 ||
    cp === 0x00a0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 || // Line Separator (Zl)
    cp === 0x2029 || // Paragraph Separator (Zp)
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000
  );
}

function isControlWhitespace(cp: number): boolean {
  return (cp >= 0x09 && cp <= 0x0d) || cp === 0x85;
}

function isControlChar(cp: number): boolean {
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f);
}

function isStripFormatChar(cp: number): boolean {
  return (
    cp === 0x00ad ||
    (cp >= 0x0600 && cp <= 0x0605) ||
    cp === 0x061c ||
    cp === 0x06dd ||
    cp === 0x070f ||
    cp === 0x0890 ||
    cp === 0x0891 ||
    cp === 0x08e2 ||
    cp === 0x180e ||
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0xfeff ||
    cp === 0xe0001 ||
    (cp >= 0xe0020 && cp <= 0xe007f)
  );
}

function stripBoundaryLiteralEscapes(line: string): string {
  let out = line.trim();
  // Strip abnormal literal \n / \r / \t artifacts at line edges without touching lowercase Windows paths like \new.
  out = out.replace(/^(?:\\[rnt](?=$|[^a-z]))+/g, "");
  out = out.replace(/(?:\\[rnt])+$/g, "");
  out = out.trim();
  // Unwrap double-escaped JSON quotes like \"Fix login\" at boundaries.
  if (out.length >= 4 && out.startsWith('\\"') && out.endsWith('\\"')) {
    out = out.slice(2, -2);
  }
  return out.trim();
}

function cleanControlAndWhitespace(line: string): string {
  const cps = Array.from(stripBoundaryLiteralEscapes(line));
  let out = "";

  for (let i = 0; i < cps.length; i += 1) {
    const ch = cps[i]!;
    const cp = ch.codePointAt(0)!;
    if (isControlWhitespace(cp) || isUnicodeSpaceSeparator(cp)) {
      out += " ";
    } else if (isControlChar(cp) || isStripFormatChar(cp)) {
      continue;
    } else if (cp === 0x200d) {
      // Preserve ZWJ only inside emoji sequences; drop orphan ZWJs between plain text.
      const prevCp = i > 0 ? cps[i - 1]!.codePointAt(0)! : 0;
      const nextCp = i + 1 < cps.length ? cps[i + 1]!.codePointAt(0)! : 0;
      if (isEmojiLikeCodePoint(prevCp) && isEmojiLikeCodePoint(nextCp)) {
        out += ch;
      }
    } else {
      out += ch;
    }
  }

  return out.trim().replace(/\s+/g, " ");
}

function stripMarkdown(input: string): string {
  let text = input;

  // Replace [label](target) links with label.
  let searchPos = 0;
  while (searchPos < text.length) {
    const openIdx = text.indexOf("[", searchPos);
    if (openIdx === -1) break;
    const closeIdx = text.indexOf("]", openIdx);
    if (closeIdx === -1) break;
    if (closeIdx + 1 >= text.length || text[closeIdx + 1] !== "(") {
      searchPos = openIdx + 1;
      continue;
    }
    const endIdx = text.indexOf(")", closeIdx + 1);
    if (endIdx === -1) {
      searchPos = openIdx + 1;
      continue;
    }
    const label = text.slice(openIdx + 1, closeIdx);
    text = text.slice(0, openIdx) + label + text.slice(endIdx + 1);
    searchPos = openIdx + label.length;
  }

  text = text.replace(/\*\*/g, "").replace(/__/g, "");

  let wrapped = text;
  let changed = true;
  while (changed) {
    changed = false;
    for (const [leading, trailing] of QUOTE_PAIRS) {
      if (wrapped.length >= 2 && wrapped.startsWith(leading) && wrapped.endsWith(trailing)) {
        wrapped = wrapped.slice(leading.length, wrapped.length - trailing.length);
        changed = true;
      }
    }
    for (const marker of ["*", "_"] as const) {
      if (
        wrapped.length >= 3 &&
        wrapped.startsWith(marker) &&
        wrapped.endsWith(marker)
      ) {
        const inner = wrapped.slice(1, -1);
        if (
          !inner.includes(marker) &&
          !/\s/.test(inner[0]!) &&
          !/\s/.test(inner[inner.length - 1]!)
        ) {
          wrapped = inner;
          changed = true;
        }
      }
    }
  }

  return wrapped.trim();
}

function stripPrefixes(input: string): string {
  let text = input;
  let changed = true;
  while (changed) {
    changed = false;
    const lower = text.toLowerCase();
    for (const prefix of TITLE_PREFIXES) {
      if (lower.startsWith(prefix)) {
        text = text.slice(prefix.length);
        changed = true;
        break;
      }
    }
  }
  text = text.trim();
  for (const marker of LEADING_MARKERS) {
    while (text.startsWith(marker)) {
      text = text.slice(marker.length).trim();
    }
  }
  return text;
}

function trimEdgePunctuation(input: string): string {
  const chars = segmentGraphemes(input.trim());
  let start = 0;
  let end = chars.length;

  while (end > start) {
    const last = chars[end - 1]!;
    if (TRAILING_PUNCTUATION.has(last) || /^\s+$/.test(last)) {
      end -= 1;
    } else {
      break;
    }
  }

  while (start < end) {
    const first = chars[start]!;
    if (LEADING_PUNCTUATION.has(first) || /^\s+$/.test(first)) {
      start += 1;
    } else {
      break;
    }
  }

  return chars.slice(start, end).join("");
}

/**
 * Strips trailing ellipses (`.`, `...`, `…`, `⋯`) and whitespace from stored
 * generated/prompt titles (matching `AgentConversationTitleStore.trimTrailingEllipsis`).
 */
export function trimTrailingEllipsis(text: string): string {
  const chars = segmentGraphemes(text.trim());
  let end = chars.length;
  while (end > 0) {
    const last = chars[end - 1]!;
    if (ELLIPSIS_CHARS.has(last) || /^\s+$/.test(last)) {
      end -= 1;
    } else {
      break;
    }
  }
  return chars.slice(0, end).join("");
}

function isHalfwidthWordGrapheme(grapheme: string): boolean {
  return !/^\s+$/.test(grapheme) && graphemeDisplayWidth(grapheme) === 1;
}

/**
 * Truncates a single-line string to `maxWidth` display columns (wide CJK/emoji = 2,
 * halfwidth = 1) without ever baking in an ellipsis, backing up to a whitespace or
 * CJK/wide boundary when a halfwidth ASCII word would be cut mid-word.
 */
export function truncateDisplayColumns(text: string, maxWidth: number): string | null {
  if (!text || maxWidth <= 0) return null;
  if (displayWidth(text) <= maxWidth) {
    const trimmed = text.trim();
    return trimmed || null;
  }

  const graphemes = segmentGraphemes(text);
  const kept: string[] = [];
  let used = 0;
  let firstDropped: string | null = null;

  for (const grapheme of graphemes) {
    const next = used + graphemeDisplayWidth(grapheme);
    if (next > maxWidth) {
      firstDropped = grapheme;
      break;
    }
    kept.push(grapheme);
    used = next;
  }

  if (
    kept.length > 0 &&
    firstDropped !== null &&
    isHalfwidthWordGrapheme(kept[kept.length - 1]!) &&
    isHalfwidthWordGrapheme(firstDropped)
  ) {
    let boundaryIdx = -1;
    for (let idx = kept.length - 1; idx >= 0; idx -= 1) {
      if (!isHalfwidthWordGrapheme(kept[idx]!)) {
        boundaryIdx = idx;
        break;
      }
    }
    if (boundaryIdx !== -1) {
      const splitIdx = /^\s+$/.test(kept[boundaryIdx]!) ? boundaryIdx : boundaryIdx + 1;
      const wordBounded = kept.slice(0, splitIdx).join("").trim();
      if (wordBounded) {
        return wordBounded;
      }
    }
  }

  const trimmed = kept.join("").trim();
  return trimmed || null;
}

function isRedactedPlaceholderOnly(text: string): boolean {
  return /^(?:\[REDACTED\][\s,.;:!?-]*)+$/i.test(text);
}

/**
 * Turns raw model output or fallback text into one clean, tab-sized title with no
 * ANSI escapes, fenced code blocks, control/BiDi chars, markdown, prefixes, baked-in
 * ellipses, or leaked secrets/sensitive paths, capped to `maxWidth` display columns.
 */
export function sanitizeTitle(
  raw: string,
  options?: SanitizeTitleOptions,
): string | null {
  if (!raw) return null;
  const maxWidth = options?.maxWidth ?? DEFAULT_TITLE_MAX_WIDTH;
  if (maxWidth <= 0) return null;

  let prepared = raw.replace(/\r\n?/g, "\n");
  prepared = stripAnsiAndEscapes(prepared);
  prepared = stripFencedCodeBlocks(prepared);
  if (options?.redact !== false) {
    prepared = redactForTitle(prepared);
  }

  for (const rawLine of prepared.split("\n")) {
    if (!rawLine) continue;
    let text = cleanControlAndWhitespace(rawLine);
    if (!text) continue;

    // Pass 1: markdown first so stripping a leading "*" marker won't orphan its pair.
    text = stripMarkdown(text);
    text = stripPrefixes(text);
    // Pass 2: markdown again for quotes/bold that sat inside a stripped prefix.
    text = stripMarkdown(text);
    text = trimEdgePunctuation(text);
    // Pass 3: unwrap quotes that had trailing punctuation outside them (e.g. "Title"…).
    text = stripMarkdown(text);
    text = trimEdgePunctuation(text);

    if (!text || isRedactedPlaceholderOnly(text)) continue;

    const bounded = truncateDisplayColumns(text, maxWidth);
    if (!bounded) continue;
    const cleaned = trimEdgePunctuation(bounded);
    if (!cleaned || isRedactedPlaceholderOnly(cleaned)) continue;
    return cleaned;
  }

  return null;
}

/**
 * Normalizes a native conversation title into one clean readable line bounded to
 * `maxWidth` (default 120) display columns without baking in ellipses.
 */
export function normalizeDisplayTitle(
  raw: string,
  maxWidth: number = NATIVE_TITLE_MAX_WIDTH,
): string | null {
  if (!raw || maxWidth <= 0) return null;
  const prepared = stripAnsiAndEscapes(raw.replace(/\r\n?/g, "\n"));
  for (const rawLine of prepared.split("\n")) {
    const line = cleanControlAndWhitespace(rawLine);
    if (!line) continue;
    return truncateDisplayColumns(line, maxWidth);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Agent-Decorated Terminal Title Extraction (TerminalTabPresentationResolver)
// ---------------------------------------------------------------------------

function isStatusGlyphCodePoint(cp: number, ch: string): boolean {
  // Braille Patterns U+2800..U+28FF (CLI spinners) + common status glyphs.
  if (cp >= 0x2800 && cp <= 0x28ff) return true;
  return STATUS_GLYPHS.has(ch);
}

function stripLeadingStatusGlyph(text: string): string {
  const cps = Array.from(text);
  if (cps.length < 2) return text;
  const first = cps[0]!;
  const firstCp = first.codePointAt(0)!;
  if (!isStatusGlyphCodePoint(firstCp, first)) return text;
  if (!/\s/.test(cps[1]!)) return text;
  return cps.slice(1).join("").replace(/^\s+/, "");
}

function abbreviateLocalHome(path: string, homeDirectory?: string | null): string {
  if (!homeDirectory || homeDirectory.length <= 1) return path;
  const normHome = homeDirectory.replace(/\/+$/, "");
  if (path === normHome) return "~";
  if (path.startsWith(normHome + "/")) return "~" + path.slice(normHome.length);
  return path;
}

function abbreviateRemoteHome(path: string): string {
  if (path === "/root") return "~";
  if (path.startsWith("/root/")) return "~" + path.slice("/root".length);
  for (const rootPrefix of ["/home/", "/Users/"]) {
    if (path.startsWith(rootPrefix)) {
      const rest = path.slice(rootPrefix.length);
      if (!rest) return path;
      const slash = rest.indexOf("/");
      if (slash === -1) return "~";
      if (slash === 0) return path;
      return "~" + rest.slice(slash);
    }
  }
  return path;
}

function pathLastComponent(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return "";
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

/**
 * Extracts a session title from an agent-decorated terminal title (Claude Code leading
 * status glyph, Codex ` | <folder>`, Pi/OMP `π - ` prefixes), returning `null` for
 * undecorated shell command lines, agent display names, or folder paths.
 */
export function stripAgentDecoratedTerminalTitle(
  raw: string,
  context: AgentTerminalTitleContext,
): string | null {
  const title = stripAnsiAndEscapes(raw).trim();
  if (!title) return null;

  const agentKey = context.agent.trim().toLowerCase();
  let candidate: string | null = null;

  if (agentKey === "claude") {
    const graphemes = segmentGraphemes(title);
    if (graphemes.length < 3) return null;
    const glyph = graphemes[0]!;
    if (
      /[\p{L}\p{N}]/u.test(glyph) ||
      "/~.-_$".includes(glyph) ||
      graphemes[1] !== " "
    ) {
      return null;
    }
    candidate = graphemes.slice(2).join("");
  } else if (agentKey === "codex") {
    const sep = title.lastIndexOf(" | ");
    if (sep === -1) return null;
    candidate = stripLeadingStatusGlyph(title.slice(0, sep));
  } else if (agentKey === "pi" || agentKey === "omp") {
    const matchedPrefix = PI_OMP_PREFIXES.find((p) => title.startsWith(p));
    if (!matchedPrefix) return null;
    candidate = title.slice(matchedPrefix.length);
  } else {
    return null;
  }

  const cleaned = candidate.trim();
  if (Array.from(cleaned).length < 2) return null;

  const lowerCleaned = cleaned.toLowerCase();
  const displayName = (
    context.agentDisplayName ??
    (agentKey === "claude" ? "Claude Code" : context.agent)
  )
    .trim()
    .toLowerCase();
  if (lowerCleaned === displayName || lowerCleaned === agentKey) return null;

  const excluded = new Set<string>(["~"]);
  if (context.directory) {
    excluded.add(context.directory);
    const last = pathLastComponent(context.directory);
    if (last) excluded.add(last);
    if (context.directory === "~" && context.homeDirectory) {
      const homeFolder = pathLastComponent(context.homeDirectory);
      if (homeFolder) excluded.add(homeFolder);
    }
  }
  if (context.rawDirectory) {
    excluded.add(context.rawDirectory);
    const folder = pathLastComponent(context.rawDirectory);
    if (folder) excluded.add(folder);
    excluded.add(abbreviateLocalHome(context.rawDirectory, context.homeDirectory));
    excluded.add(abbreviateRemoteHome(context.rawDirectory));
  }

  if (excluded.has(cleaned)) return null;
  return normalizeDisplayTitle(cleaned, NATIVE_TITLE_MAX_WIDTH);
}

// ---------------------------------------------------------------------------
// Terminal Signal / Noise Filtering (Rex context.lua parity)
// ---------------------------------------------------------------------------

function normalizeProgramName(name: string): string {
  const trimmed = name.trim().replace(/^-+/, "");
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).replace(/\.exe$/i, "");
}

export function isGenericShell(program: string | null | undefined): boolean {
  if (!program) return true;
  const norm = normalizeProgramName(program).toLowerCase();
  return !norm || GENERIC_SHELLS.has(norm);
}

export function isGenericTerminalTitle(
  title: string,
  program?: string | null,
): boolean {
  const t = stripAnsiAndEscapes(title).trim();
  if (!t) return true;
  const lower = t.toLowerCase();
  if (GENERIC_SHELLS.has(lower)) return true;
  if (program && lower === normalizeProgramName(program).toLowerCase()) return true;
  if (/^~(?:\/[\w._\-/]*)?$/.test(t) || /^\/[\w._\-/]*$/.test(t)) return true;
  if (
    /^[\w.\-_]+@[\w.\-_]+:\s*[~/][\w._\-/]*$/.test(t) ||
    /^[\w.\-_]+@[\w.\-_]+$/.test(t)
  ) {
    return true;
  }
  const spaceIdx = t.search(/\s/);
  if (spaceIdx > 0) {
    const firstWord = t.slice(0, spaceIdx).toLowerCase();
    const rest = t.slice(spaceIdx + 1).trim();
    if (GENERIC_SHELLS.has(firstWord) && (!rest || rest.startsWith("~") || rest.startsWith("/"))) {
      return true;
    }
  }
  return false;
}

const UNICODE_PROMPT_GLYPHS = ["❯", "➜", "›", "»", "→", "λ"];

function normalizePromptSymbols(line: string): string {
  return line.replace(/[❯➜›»→λ]/g, ">");
}

function endsWithUnicodePrompt(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return UNICODE_PROMPT_GLYPHS.some((g) => trimmed.endsWith(g));
}

function isPowerlinePromptHeader(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  // Powerline segment delimiters U+E0B0..U+E0B7
  if (/[\uE0B0-\uE0B7]/.test(trimmed)) {
    if (/[\uE0B0-\uE0B7]$/.test(trimmed) || /\s[$>%#]$/.test(trimmed)) {
      return true;
    }
  }
  // Starship/Pure two-line git header: "~/code/app on  main ..."
  if (/^[~/\w.\-_]+\s+on\s+\uE0A0/.test(trimmed)) {
    return true;
  }
  return false;
}

function isBannerOrPromptLine(line: string): boolean {
  if (
    /^Last login:/.test(line) ||
    /^Last failed login:/.test(line) ||
    /^Restored session:/.test(line) ||
    /^Welcome to fish/.test(line) ||
    /^Type\s+help\s+for\s+instructions\s+on\s+how\s+to\s+use\s+fish/.test(line) ||
    /^The default interactive shell is now zsh/.test(line) ||
    /^To update your account to use zsh/.test(line) ||
    /^For more details, please visit https:\/\/support\.apple\.com/.test(line) ||
    /^Saving session\.\.\./.test(line) ||
    /^\.\.\.copying shared history\.\.\./.test(line) ||
    /^\.\.\.saving history\.\.\./.test(line) ||
    /^\.\.\.completed\.$/.test(line)
  ) {
    return true;
  }

  if (endsWithUnicodePrompt(line) || isPowerlinePromptHeader(line)) {
    return true;
  }

  const norm = normalizePromptSymbols(line).trim();
  if (!norm) return true;

  // Strip optional leading virtualenv/conda prompt tag like "(base) " or "(venv) ".
  const stripped = norm.replace(/^\([^)]+\)\s+/, "");

  if (/^[>$%#\s]+$/.test(stripped)) return true;
  if (/^~[\s>$%#]*$/.test(stripped)) return true;
  if (/^[\w.\-_]+@[\w.\-_]+[:\s~/\w.\-_]*[$>%#]\s*$/.test(stripped)) return true;
  if (/^\[[\w.\-_]+@[\w.\-_]+[:\s~/\w.\-_]*\]\s*[$>%#]\s*$/.test(stripped)) return true;
  if (/^[~/\w.\-_]+\s*[>$%#]$/.test(stripped)) return true;
  if (/^[~/\w.\-_]+\s+\([^)]+\)\s*[>$%#]$/.test(stripped)) return true;
  if (/^>\s+[~/\w.\-_]+$/.test(stripped)) return true;
  if (/^~(?:\/[\w._\-/]*)?$/.test(stripped)) return true;
  return false;
}

function isTerminalNoiseLine(line: string): boolean {
  if (!line) return true;
  // Pure ASCII punctuation / separator lines (---, ===, ***, ___, |||)
  if (/^[-=_.*~+|#/:;,\s]+$/.test(line)) return true;
  // Box-drawing-only lines (U+2500..U+257F)
  if (line.replace(/[\u2500-\u257F\s]+/g, "") === "") return true;
  return isBannerOrPromptLine(line);
}

/**
 * Strips ANSI escapes, login/shell banners, Starship/Powerline/bare prompts, and
 * separator lines from terminal scrollback text.
 */
export function cleanTerminalTail(
  rawText: string,
  maxLines: number = 35,
  maxBytes: number = 3000,
): string {
  if (!rawText) return "";
  const cleaned = stripAnsiAndEscapes(rawText).replace(/\r\n?/g, "\n");
  const lines: string[] = [];
  for (const rawLine of cleaned.split("\n")) {
    const trimmed = rawLine.trim();
    if (!isTerminalNoiseLine(trimmed)) {
      lines.push(trimmed);
    }
  }
  if (lines.length === 0) return "";
  const kept = lines.slice(Math.max(0, lines.length - maxLines));
  const joined = kept.join("\n");
  if (utf8ByteLength(joined) <= maxBytes) return joined;

  // Keep UTF-8 safe tail within maxBytes.
  const cps = Array.from(joined);
  let bytes = 0;
  let start = cps.length;
  for (let i = cps.length - 1; i >= 0; i -= 1) {
    const cp = cps[i]!.codePointAt(0)!;
    const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + size > maxBytes) break;
    bytes += size;
    start = i;
  }
  return cps.slice(start).join("");
}

/**
 * Determines whether terminal text + optional foreground program carries meaningful
 * task signal (rejecting fresh blank zsh/bash/fish/Starship/Powerline login shells).
 */
export function isMeaningfulTerminalSignal(
  text: string,
  program?: string | null,
): boolean {
  if (program && !isGenericShell(program)) return true;
  const cleaned = cleanTerminalTail(text);
  if (!cleaned) return false;
  const lines = cleaned.split("\n").filter((l) => l.length > 0);
  return lines.length >= 2 || utf8ByteLength(cleaned) >= 40;
}

// ---------------------------------------------------------------------------
// Local Fallback Title Extraction (No Model Available)
// ---------------------------------------------------------------------------

const POLITE_PREAMBLE_PATTERNS: readonly RegExp[] = [
  // Chinese conversational preambles (longest phrases first)
  /^(?:你好|您好|嗨)[，,！!\s]+/,
  /^麻烦(?:你|您)?(?:帮我)?(?:排查一下|检查一下|看一下|看一看|看看|处理一下|查一下|解决一下|修复一下|分析一下)?[\s，,：:]*/,
  /^请(?:你|您)?帮我(?:排查一下|检查一下|看一下|看一看|看看|处理一下|查一下|分析一下)?[\s，,：:]*/,
  /^帮我(?:排查一下|检查一下|看一下|看一看|看看|处理一下|查一下|分析一下)[\s，,：:]*/,
  /^请(?:你|您)?(?:排查一下|检查一下|看一下|看一看|看看|查一下)[\s，,：:]*/,
  /^请问(?:一下)?[\s，,：:]*/,
  /^(?:能|可以)(?:不能|否)?帮我(?:排查一下|看一下|看看|查一下)?[\s，,：:]*/,
  /^我想(?:让你)?(?:帮我)?[\s，,：:]*/,
  /^帮我[\s，,：:]*/,
  // English conversational preambles (case-insensitive)
  /^(?:hi|hello|hey)[,!\s]+/i,
  /^(?:please\s+)?(?:can|could|would)\s+you\s+(?:please\s+)?(?:help\s+(?:me\s+)?(?:to\s+|with\s+)?|check\s+|look\s+(?:at|into)\s+|investigate\s+)?/i,
  /^please\s+help\s+(?:me\s+)?(?:to\s+|with\s+)?/i,
  /^help\s+me\s+(?:to\s+|with\s+)?/i,
  /^please\s+(?:take\s+a\s+look\s+at\s+|look\s+into\s+|check\s+)?/i,
  /^i\s+(?:want|need)\s+(?:you\s+)?to\s+/i,
  /^issue\s+with\s+/i,
];

function stripConversationalPreambles(line: string): string {
  let current = line.trim();
  for (let pass = 0; pass < 3; pass += 1) {
    let matched = false;
    for (const pattern of POLITE_PREAMBLE_PATTERNS) {
      const m = pattern.exec(current);
      if (m && m[0].length > 0) {
        const rest = current.slice(m[0].length).replace(/^[\s，,：:;；]+/, "").trim();
        // Keep the preamble intact if stripping it would leave no substantive topic text;
        // do NOT fall through to shorter prefix regexes of the same preamble.
        if (!rest || displayWidth(rest) < 4) {
          return current;
        }
        current = rest;
        matched = true;
        break;
      }
    }
    if (!matched) break;
  }
  return current;
}

/**
 * Extracts a concise, safe local fallback title from a raw first user prompt when
 * no AI model is configured or available:
 * `cleanPromptSeedText` -> strip fenced code blocks -> redact secrets & sensitive paths
 * -> strip polite conversational preambles (when substantive topic remains)
 * -> `sanitizeTitle(..., { maxWidth })`.
 */
export function extractLocalFallbackTitle(
  rawPrompt: string,
  maxWidth: number = DEFAULT_TITLE_MAX_WIDTH,
): string | null {
  if (!rawPrompt || maxWidth <= 0) return null;

  let text = cleanPromptSeedText(rawPrompt);
  if (!text) return null;

  text = stripAnsiAndEscapes(text);
  text = stripFencedCodeBlocks(text);
  text = redactForTitle(text);

  for (const rawLine of text.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const withoutPreamble = stripConversationalPreambles(trimmed);
    const sanitized = sanitizeTitle(withoutPreamble, { maxWidth, redact: false });
    if (sanitized) return sanitized;
  }

  return null;
}
