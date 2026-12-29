import { expect, open, test } from "nsh/test";

// The shell is created in the isolated NEX_HOME provided by omg-dev.
// Keep an unstaged change to the very same file plus a staged secret.
const setup = [
  'set -eu',
  'test -n "$NEX_HOME"',
  'root=$(mktemp -d "$NEX_HOME/draft.XXXXXXXX")',
  'cd "$root"',
  'git init -q -b draft-test',
  'printf "export const tries = 2;\\n" > retry.ts',
  'git add retry.ts',
  'git -c user.name=Test -c user.email=test@example.invalid commit -qm "First"',
  'printf "export const tries = 3;\\n" > retry.ts',
  'printf "SECRET=never_include_me\\n" > .env.local',
  'git add retry.ts .env.local',
  'printf "unstaged_only\\n" >> retry.ts',
  'printf "\\033[2J\\033[Hprivate_screen\\n"',
  'git --no-pager diff --cached -- retry.ts',
  'exec /bin/sh',
].join("; ");

const url = "https://draft.invalid/v1/chat/completions";
const subject = "Increase the retry limit to three";

export function registerGitDraftCases(gtk: boolean) {
  function openApp(allow: boolean, delay = 0) {
    return open(gtk ? "../../App.tsx" : "../App.tsx", {
      platform: "linux", width: 1100, height: 740,
      storage: {
        "nex.settings.v1": JSON.stringify({
          onboarded: true, keymap: "default", revision: 9, toolbarLayout: "above",
          aiRenameEnabled: true, gitInspectorEnabled: true, closeConfirm: "never",
        }),
        "omg.ai-rename.config.v1": JSON.stringify({
          allowExternalRequests: allow, mode: "off", language: "en",
          providers: [{ id: "draft", kind: "openai", name: "Test", enabled: true,
            baseURL: "https://draft.invalid/v1", models: [{ id: "test" }] }],
          route: { kind: "provider", providerId: "draft", model: "test" },
        }),
      },
      modules: gtk ? undefined : { "nex-native": { "Nex.launch": { cwd: "/tmp", command: ["/bin/sh", "-c", setup], title: null } } },
      network: { ["POST " + url]: { delay, body: { choices: [{ message: { content: subject } }] } } },
    });
  }

  async function openCommit(app: Awaited<ReturnType<typeof openApp>>) {
    await app.waitFor("id:pane-terminal", { timeout: 15000 });
    if (gtk) {
      await app.wait(450);
      // AppKit synthesizes each scripted keystroke for type(). Send the
      // multi-command fixture as one real terminal paste instead.
      await app.drag("id:pane-terminal", { x: 0, y: 0 });
      await app.paste("id:pane-terminal", { text: setup });
      await app.keyboard.press("enter");
      await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("draft."), { timeout: 12000 });
    }
    await app.press("id:git-toggle");
    await app.waitFor("label:Staged retry.ts", { timeout: 15000 });
    await app.waitFor("label:Staged .env.local");
    await app.waitFor("label:Unstaged retry.ts");
    await app.press("id:git-commit");
    await app.waitFor("id:git-message");
  }

  test("an opt-in preview sends only reviewed index lines and yields an editable draft", async () => {
    const app = await openApp(true);
    try {
      await openCommit(app);
      await app.waitFor("id:commit-draft-preview");
      await app.press("id:commit-draft-preview");
      await app.waitFor("id:commit-draft-send", { timeout: 12000 });
      if (gtk) await app.screenshot(".nsh/draft-preview.png");
      const excerpt = app.texts("id:commit-draft-excerpt").join(" ");
      expect(excerpt).toContain("tries = 3");
      expect(excerpt).not.toContain("unstaged_only");
      expect(excerpt).not.toContain(".env");
      expect(app.requests()).toHaveLength(0);
      await app.press("id:commit-draft-cancel");
      expect(app.requests()).toHaveLength(0);
      await app.type("id:git-message", "My draft");
      expect(app.count("id:commit-draft-preview")).toBe(0);
      await app.clear("id:git-message");
      await app.press("id:commit-draft-preview");
      await app.waitFor("id:commit-draft-send", { timeout: 12000 });
      await app.press("id:commit-draft-send");
      await app.waitUntil(() => app.value("id:git-message") === subject, { timeout: 12000 });
      expect(app.requests()).toHaveLength(1);
      const body = app.requests()[0]!.body!;
      expect(body).toContain("tries = 3");
      for (const omitted of ["never_include_me", ".env", "unstaged_only", "private_screen", "draft-test", "/tmp/"]) {
        expect(body).not.toContain(omitted);
      }
      expect(JSON.stringify(app.storage())).not.toContain(subject);
      expect(app.enabled("id:git-confirm")).toBe(true);
      if (gtk) await app.screenshot(".nsh/draft-result.png");
      await app.press("id:git-cancel");
      await app.waitFor("label:Staged retry.ts");
      await app.waitFor("label:Staged .env.local");
    } finally { app.dispose(); }
  }, 60000);

  test("Git remains usable without permission to send model requests", async () => {
    const app = await openApp(false);
    try {
      await openCommit(app);
      await app.type("id:git-message", "Typed subject");
      expect(app.value("id:git-message")).toBe("Typed subject");
      expect(app.count("id:commit-draft-preview")).toBe(0);
      expect(app.requests()).toHaveLength(0);
      await app.press("id:git-cancel");
    } finally { app.dispose(); }
  }, 40000);


  test("a short Inspector keeps the excerpt and each confirmation button reachable", async () => {
    const app = await openApp(true);
    try {
      await openCommit(app);
      await app.setViewport(520, 320);
      await app.wait(180);
      const fits = (id: string) => {
        const box = app.layout("id:" + id)!;
        expect(box.clipped).toBe(false);
        expect(box.height).toBeGreaterThan(12);
        expect(box.y + box.height <= 320).toBe(true);
        expect(box.x + box.width <= 520).toBe(true);
      };
      for (const id of ["git-message", "git-cancel", "git-confirm", "commit-draft-preview"]) fits(id);
      await app.press("id:commit-draft-preview");
      await app.waitFor("id:commit-draft-send", { timeout: 12000 });
      await app.wait(180);
      for (const id of ["commit-draft-excerpt", "commit-draft-status", "commit-draft-send", "commit-draft-cancel"]) fits(id);
      expect(app.count("id:git-confirm")).toBe(0);
      if (gtk) await app.screenshot(".nsh/draft-compact.png");
      await app.press("id:commit-draft-cancel");
      await app.waitFor("id:git-message");
      expect(app.requests()).toHaveLength(0);
      await app.press("id:git-cancel");
      await app.waitFor("label:Staged retry.ts");
    } finally { app.dispose(); }
  }, 45000);

  test("typing while a suggestion is pending preserves the human draft", async () => {
    const app = await openApp(true, 1500);
    try {
      await openCommit(app);
      await app.press("id:commit-draft-preview");
      await app.waitFor("id:commit-draft-send", { timeout: 12000 });
      await app.press("id:commit-draft-send");
      await app.waitUntil(() => app.requests().length === 1, { timeout: 10000 });
      await app.type("id:git-message", "Keep my subject");
      await app.wait(1700);
      expect(app.value("id:git-message")).toBe("Keep my subject");
      expect(app.count("id:commit-draft-send")).toBe(0);
      expect(app.requests()).toHaveLength(1);
    } finally { app.dispose(); }
  }, 45000);

  if (gtk) test("changes to the real index after preview block dispatch", async () => {
    const app = await openApp(true);
    try {
      await openCommit(app);
      await app.press("id:commit-draft-preview");
      await app.waitFor("id:commit-draft-send", { timeout: 12000 });
      await app.drag("id:pane-terminal", { x: 0, y: 0 });
      await app.paste("id:pane-terminal", { text: "git add retry.ts" });
      await app.keyboard.press("enter");
      await app.wait(800);
      await app.press("id:commit-draft-send");
      await app.waitUntil(() => app.texts("id:commit-draft-status").join("").includes("No draft applied"));
      expect(app.requests()).toHaveLength(0);
      expect(app.value("id:git-message")).toBe("");
    } finally { app.dispose(); }
  }, 45000);
}
