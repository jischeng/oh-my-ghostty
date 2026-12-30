// Run with ./scripts/cloud/omg-dev isolated-ssh test-gui scripts/cloud/workflow.test.tsx.
// The disposable remote shell owns this test's temp repository. The provider
// is an NSH fixture; no credentials or real model calls are used.
import { expect, open, test } from "nsh/test";

test("Files and Git read different versions of the same Markdown document over SSH", async () => {
  const app = await open("../../App.tsx", {
    width: 1350, height: 796, platform: "linux",
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true, keymap: "default", revision: 9, sidebarVisible: true, colorScheme: "dark",
        aiRenameEnabled: true, gitInspectorEnabled: true, filesInspectorEnabled: true, closeConfirm: "never",
      }),
      "omg.ai-rename.config.v1": JSON.stringify({
        allowExternalRequests: true, mode: "off", language: "en",
        providers: [{ id: "demo", kind: "openai", name: "Test", enabled: true,
          baseURL: "https://draft.invalid/v1", models: [{ id: "sample" }] }],
        route: { kind: "provider", providerId: "demo", model: "sample" },
      }),
    },
    network: {
      "POST https://draft.invalid/v1/chat/completions": {
        body: { choices: [{ message: { content: "Document SSH session recovery" } }] },
      },
      "GET https://images.invalid/blocked": { error: "offline" },
    },
  });
  const term = "id:pane-terminal";
  const enter = async (cmd: string) => {
    await app.type(term, cmd);
    await app.keyboard.press("enter");
  };
  const shot = async (name: string) => {
    await app.wait(150);
    await app.screenshot(".nsh/flow-" + name + ".png");
  };
  try {
    await app.waitFor(term, { timeout: 15000 });
    await app.keyboard.press("ctrl+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", "omg ssh");
    await app.press("id:palette-row-tab.omgSSH");
    await app.type("id:palette-input", "omg-ssh-test");
    await app.press("id:palette-row-omg-ssh-connect");
    const title = () => app.texts("id:pane-title").join(" ");
    await app.waitUntil(() => title().includes("omg-ssh-test") && title().trimEnd().endsWith("~"), { timeout: 25000 });
    await enter([
      'd=$(mktemp -d /tmp/omg-rel-flow-XXXXXXXX)',
      'cd "$d"',
      "trap 'cd /; case \"$d\" in /tmp/omg-rel-flow-????????) rm -rf -- \"$d\";; esac' EXIT",
      'git init -q -b isolated',
      'printf "# Reconnecting\\n\\nRestore the original SSH workspace.\\n" > README.md',
      'printf "SECRET=excluded_value\\n" > .env.local',
      'git add README.md .env.local',
      'printf "\\n## Checklist\\n\\n- [x] Keep the remote shell\\n- [ ] Review pending changes\\n\\n![Image](https://images.invalid/blocked)\\n" >> README.md',
      'clear',
    ].join(" && "));
    await app.waitUntil(() => title().includes("omg-rel-flow-"), { timeout: 15000 });
    await app.keyboard.press("ctrl+alt+f");
    await app.waitFor("label:File README.md", { timeout: 15000 });
    await app.press("label:File README.md");
    await app.waitFor("id:code-viewer-markdown-toggle", { timeout: 12000 });
    expect(app.texts("id:code-viewer-status-host").join("")).toBe("omg-ssh-test");
    await app.press("id:code-viewer-markdown-toggle");
    await app.waitFor("id:code-viewer-markdown");
    expect(app.texts("id:code-viewer-markdown").join(" ")).toContain("Checklist");
    await shot("markdown");
    await app.keyboard.press("ctrl+f");
    await app.waitFor("id:viewer-find-input");
    await app.type("id:viewer-find-input", "Checklist");
    await app.waitUntil(() => /^(?:1 match|(?:\d+|–)\/1)$/.test(app.texts("id:viewer-find-count").join("")));
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count("id:viewer-find-input"));
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count("id:extension-editor"));
    await app.press("id:inspector-tabs-git");
    await app.waitFor("label:Staged README.md", { timeout: 15000 });
    await app.waitFor("label:Unstaged README.md");
    await app.press("id:git-commit");
    await app.waitFor("id:commit-draft-preview");
    await app.press("id:commit-draft-preview");
    await app.waitFor("id:commit-draft-send", { timeout: 20000 });
    const preview = app.texts("id:commit-draft-excerpt").join(" ");
    expect(preview).toContain("Restore the original");
    expect(preview).not.toContain("Checklist");
    expect(preview).not.toContain("excluded_value");
    expect(app.requests()).toHaveLength(0);
    await shot("review");
    await app.press("id:commit-draft-send");
    await app.waitUntil(() => app.value("id:git-message") === "Document SSH session recovery", { timeout: 15000 });
    expect(app.requests()).toHaveLength(1);
    expect(app.requests()[0].body).not.toContain("omg-rel-flow");
    expect(app.requests()[0].body).not.toContain("Checklist");
    await app.press("id:git-cancel");
    await app.waitFor("label:Staged README.md");
    await app.press("id:git-close");
    await enter("exit");
    await app.waitUntil(() => !title().includes("omg-rel-flow-"), { timeout: 12000 });
  } catch (error) {
    await shot("failure");
    throw error;
  } finally { app.dispose(); }
}, 130000);
