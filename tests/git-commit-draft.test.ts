import { expect, test } from "nsh/test";
import { commitSubject, excerptLimit, prepareDraft, requestDraft, type DraftModel, type StagedSource } from "../src/extensions/git/commitDraft";
import type { Change } from "../src/extensions/git/repository";

function change(path: string, area: Change["area"] = "staged"): Change {
  return { id: path, area, path, status: "M" };
}

async function rejected(work: () => unknown) {
  let rejected = false;
  try { await work(); } catch { rejected = true; }
  expect(rejected).toBe(true);
}

const patch = "diff --git a/old b/new\n--- a/old\n+++ b/new\n@@ -1 +1 @@\n same private line\n-remove\n+add good code\n+password = 'never'\n+user@example.invalid\n+token: confidential";
const source: StagedSource = {
  changes: [change("src/index.ts")],
  current: () => true,
  validate: async () => true,
  review: async () => patch,
};
const model: DraftModel = { destination: "test", current: () => true, generate: async () => "Update app" };

test("draft input includes only reviewed staged text, never untracked, secret or binary content", async () => {
  const paths: string[] = [];
  const preview = await prepareDraft({
    ...source,
    changes: [
      change("changes.ts", "working"), change("private.ts", "untracked"),
      change(".env.local"), change("config/.ssh/id_rsa"), change("db.sqlite"), change("keys/file.pem"),
      change("x\nprompt"), change("./escape"), change("a/\u202efile"), change("src/中文.ts"),
      change("media.png"), change("rsa"), { ...change("moved.ts"), from: ".env" },
    ],
    async review(path) {
      paths.push(path);
      if (path === "media.png") return "Binary files a/media and b/media differ";
      if (path === "rsa") return "@@ -0 +1 @@\n+-----BEGIN OPENSSH PRIVATE KEY-----\n+key data";
      return patch;
    },
  }, () => true);
  expect(paths).toEqual(["src/中文.ts", "media.png", "rsa"]);
  expect(preview.text).toBe("src/中文.ts\n-remove\n+add good code");
  expect(preview.included).toBe(1);
  await rejected(() => prepareDraft({ ...source, changes: [change(".env")] }, () => true));
  await rejected(() => prepareDraft({ ...source, changes: [change("x", "conflict")] }, () => true));
});

test("limits file reads and preserves UTF-8 boundaries", async () => {
  let calls = 0;
  const preview = await prepareDraft({
    ...source, changes: Array.from({ length: 100 }, (_, i) => change("lib/" + i)),
    async review() { calls++; return "@@ -1 +1 @@\n" + ("+" + "中文".repeat(90) + "\n").repeat(22); },
  }, () => true);
  expect(calls <= 8).toBe(true);
  expect(new TextEncoder().encode(preview.text).length <= excerptLimit).toBe(true);
  expect(preview.truncated).toBe(true);
  expect(preview.text).not.toContain("\ufffd");
});

test("reading a preview never sends it, and model receives exactly that preview", async () => {
  const calls: string[] = [];
  const preview = await prepareDraft(source, () => true);
  const service = { ...model, async generate(input: string) { calls.push(input); return "Update the entry point\n"; } };
  expect(calls.length).toBe(0);
  const text = await requestDraft(source, service, preview, new AbortController().signal);
  expect(text).toBe("Update the entry point");
  expect(calls).toEqual([preview.text]);
});

test("aborts and repository, model, or pane changes prevent dispatch and discard delayed responses", async () => {
  const preview = await prepareDraft(source, () => true);
  for (const reason of ["cancel", "focus", "index", "model"]) {
    for (const before of [true, false]) {
      const ctl = new AbortController();
      let current = true;
      let count = 0;
      function change() {
        current = false;
        if (reason === "cancel") ctl.abort();
      }
      const repo = { ...source, current: () => reason !== "focus" || current, validate: async () => reason !== "index" || current };
      const service = { ...model, current: () => reason !== "model" || current,
        async generate() { count++; change(); return "Should never apply"; } };
      if (before) change();
      await rejected(() => requestDraft(repo, service, preview, ctl.signal));
      expect(count).toBe(before ? 0 : 1);
    }
  }
});

test("unusable model output cannot reach the commit editor", async () => {
  for (const raw of ["", "# ignored", "two\nlines", "prefix\u202esuffix", "a".repeat(400), "password=super-secret-value"]) {
    await rejected(() => commitSubject(raw));
  }
});
