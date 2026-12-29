// Commit suggestions are a read-only operation. The only patch source
// accepted here is the checked *index* review for one captured repository.
import { redactContext, truncateUtf8Bytes, utf8ByteLength } from "../ai-rename/redactor";
import type { Change } from "./repository";

export interface StagedSource {
  readonly changes: readonly Change[];
  current(): boolean;
  validate(): Promise<boolean>;
  review(path: string): Promise<string>;
}

export interface DraftModel {
  readonly destination: string;
  current(): boolean;
  generate(excerpt: string, signal: AbortSignal, current: () => boolean,
    validate: () => Promise<boolean>): Promise<string>;
}

export const excerptLimit = 6000;
const maxFiles = 8;
const hidden = /(?:^|\/)(?:\.env(?:\..*)?|\.ssh|\.aws|\.gnupg|\.kube|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.docker|\.config|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|.*(?:secret|credential|password|token|keychain|passwd).*|.*\.(?:key|pem|der|pfx|p12|jks|kdbx|crt|cer|log|sqlite3?|db|keystore))(?=\/|$)/i;
const control = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
const sensitive = /(?:\b(?:api[-_ ]?key|authorization|bearer|password|passwd|cookie|access[-_ ]?token|private[-_ ]?key|secrets?)\b|[A-Za-z0-9_/-]{40,}|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i;

function reviewable(file: Change): boolean {
  return file.area === "staged" && !file.directory && !file.from && file.path.length <= 220 &&
    !file.path.startsWith("/") && !file.path.split("/").some(p => p === "." || p === ".." || !p) &&
    !/[\n\r\t\\]/.test(file.path) && !control.test(file.path) && !hidden.test(file.path) &&
    !sensitive.test(file.path) && redactContext(file.path) === file.path;
}

// Exclude headers, unchanged context, binary data and private material. Do
// not trim a line before checking secrets: a prefix can itself be sensitive.
function excerpt(path: string, patch: string): string {
  if (!patch || patch.length > 512 * 1024 ||
      /GIT binary patch|Binary files |^.*mode (?:120000|160000)|-----BEGIN .*PRIVATE KEY-----/m.test(patch)) return "";
  const lines: string[] = [];
  let inHunk = false;
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("@@ ")) { inHunk = true; continue; }
    if (!inHunk || !/^[+-]/.test(raw) || !raw.slice(1).trim()) continue;
    const line = raw.replace(/\r$/, "");
    if (line.length > 400 || control.test(line) || sensitive.test(line) || redactContext(line) !== line) continue;
    lines.push(line.replace(/\t/g, "  "));
    if (lines.length >= 24) break;
  }
  return lines.length ? path + "\n" + lines.join("\n") : "";
}

export interface DraftPreview {
  readonly text: string;
  readonly included: number;
  readonly total: number;
  readonly truncated: boolean;
}

function stale(): never { throw new Error("Git or model changed. Review the staged changes again."); }

export async function prepareDraft(source: StagedSource, alive: () => boolean): Promise<DraftPreview> {
  const current = () => alive() && source.current();
  if (!current() || source.changes.some(f => f.area === "conflict")) stale();
  const staged = source.changes.filter(f => f.area === "staged");
  const files = staged.filter(reviewable).slice(0, maxFiles);
  let text = "";
  let included = 0;
  let truncated = false;
  for (const file of files) {
    if (!current()) stale();
    const patch = await source.review(file.path);
    if (!current()) stale();
    const part = excerpt(file.path, patch);
    if (!part) continue;
    // Leave space for an actual change after the filename.
    if (excerptLimit - utf8ByteLength(text) < utf8ByteLength(file.path) + 64) {
      truncated = true;
      break;
    }
    included++;
    text += (text ? "\n\n" : "") + part;
    if (utf8ByteLength(text) > excerptLimit) {
      text = truncateUtf8Bytes(text, excerptLimit);
      truncated = true;
      break;
    }
  }
  if (!text) throw new Error("No suitable staged text to share.");
  if (!current() || !await source.validate() || !current()) stale();
  return { text, included, total: staged.length, truncated };
}

export function commitSubject(raw: string): string {
  const text = raw.trim();
  if (!text || utf8ByteLength(text) > 320 || /[\r\n\t]/.test(text) || control.test(text) ||
      text.startsWith("#") || text.startsWith("\x60\x60\x60") || redactContext(text) !== text) {
    throw new Error("The model did not return a usable subject.");
  }
  return text;
}

// The preview is immutable. Configuration, focus and the index are checked
// before sending and after receiving. No write capability enters this API.
export async function requestDraft(
  source: StagedSource, model: DraftModel, preview: DraftPreview, signal: AbortSignal,
): Promise<string> {
  const current = () => !signal.aborted && source.current() && model.current();
  if (!current() || !await source.validate() || !current()) stale();
  const output = await model.generate(preview.text, signal, current, () => source.validate());
  if (!current() || !await source.validate() || !current()) stale();
  return commitSubject(output);
}
