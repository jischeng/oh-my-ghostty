// Real application, OpenSSH + omgd and PTYs. Requires test-extensions.sh.
// Disconnect only the private ProxyCommand for this test's remote pane.
import { expect, open, test } from "nsh/test";

const editor = "id:quick-input-editor";
const term = "id:pane-terminal";
const quota = "id:agent-quota-inspector";
const out = ".nsh/extensions";

test("the workspace keeps local and remote input, Files, viewers, Git and quota isolated through an SSH outage", async () => {
  const app = await open("../../App.tsx", {
    width: 1340, height: 810, platform: "linux",
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, revision: 9, keymap: "default", colorScheme: "dark", toolbarLayout: "above",
      aiRenameEnabled: true, agentQuotaEnabled: true, quickInputEnabled: true, closeConfirm: "never",
    }) },
    network: {
      "GET https://bedirhangull.github.io/rex-plugin-registry/registry.json": { error: "offline" },
      "GET https://rexplugins.dev/index.json": { error: "offline" },
    },
  });
  const shot = async (name: string) => {
    await app.wait(300);
    const bytes = await app.screenshot(`${out}/${name}.png`);
    expect(bytes.length).toBeGreaterThan(1024);
  };
  const command = async (query: string, id: string) => {
    await app.keyboard.press("ctrl+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", query);
    await app.press("id:palette-row-" + id);
  };
  const compose = async (text: string) => {
    await app.type(editor, text);
    await app.waitUntil(() => app.enabled("id:quick-input-send"));
    await app.keyboard.press("ctrl+enter");
    await app.waitUntil(() => app.value(editor) === "", { timeout: 6000 });
  };
  const copyTerminal = async (needle: string) => {
    await app.wait(350);
    await app.keyboard.press("ctrl+shift+a");
    await app.wait(100);
    await app.keyboard.press("ctrl+shift+c");
    await app.waitUntil(() => !!app.clipboard()?.includes(needle), { timeout: 4000 });
    return app.clipboard()!;
  };
  try {
    await app.waitFor(term, { timeout: 20000 });
    await app.wait(600);
    await app.press("id:quick-input-toggle");
    await app.waitFor(editor);
    await app.press("id:quick-input-pin");
    await compose('cd "$OMG_E2E_ROOT/project"');
    await app.press("id:git-toggle");
    await app.waitFor("id:git-file-0", { timeout: 10000 });
    await app.type(editor, "Review the working tree\nExplain the change in the README.");
    await shot("01-git-input");
    await app.press("id:git-file-0");
    await app.waitFor("id:git-expand");
    const before = app.layout(term)!.width;
    await app.press("id:git-expand");
    await app.waitFor("id:diff-viewer-diff");
    expect(app.count("id:extension-editor")).toBe(1);
    expect(app.count("id:diff-viewer-close-btn")).toBe(1);
    expect(app.texts("id:diff-viewer-diff").join(" ")).toContain("Check the remote terminal");
    expect(app.layout(term)!.width).toBe(before);
    await shot("02-diff");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:extension-editor") === 0);
    await app.keyboard.press("ctrl+alt+f");
    await app.waitFor("label:File README.md");
    expect(app.count("id:git-inspector")).toBe(0);
    expect(app.count("id:files-action-close")).toBe(0);
    expect(app.layout(term)!.width).toBe(before);
    await app.press("id:files-action-search");
    await app.type("id:files-search-input", "readme");
    await app.waitFor("id:files-search-count");
    await shot("02a-files");
    await app.press("label:File README.md");
    await app.waitFor("id:code-viewer-editor");
    expect(app.texts("id:code-viewer-status-host").join("")).toBe("Local");
    expect(app.texts("id:code-viewer-editor").join(" ")).toContain("Check the remote terminal");
    expect(app.layout(term)!.width).toBe(before);
    await app.keyboard.press("ctrl+f");
    await app.waitFor("id:viewer-find-input");
    await app.type("id:viewer-find-input", "terminal");
    await app.waitFor("id:viewer-find-count");
    await shot("02b-file-preview");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:viewer-find-input"));
    expect(app.count("id:extension-editor")).toBe(1);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:extension-editor"));
    expect(app.value("id:files-search-input")).toBe("readme");
    expect(app.value(editor)).toContain("Explain the change in the README.");
    await app.press("Quota");
    await app.waitFor("text:83% left", { timeout: 10000 });
    await app.drag("id:inspector-resize", { x: -54, y: 0 });
    await app.waitUntil(() => app.layout("id:inspector")?.width === 402);
    await shot("03-quota-local");
    expect(JSON.stringify(app.storage())).not.toContain("unrelated-private-text");

    await command("omg ssh", "tab.omgSSH");
    await app.type("id:palette-input", "omg-ssh-test");
    await app.press("id:palette-row-omg-ssh-connect");
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("/home/omgtest"), { timeout: 20000 });
    await app.waitUntil(() => app.texts(quota).join(" ").includes("omg-ssh-test"));
    expect(app.texts(quota).join(" ")).not.toContain("83% left");
    expect(app.value(editor)).toBe("");
    await compose('cd "$HOME/repos/demo-repo"\nexport OMG_BOUND_PID=$$');
    await app.press("Git");
    await app.waitFor("id:git-file-0", { timeout: 12000 });
    expect(app.texts("id:git-file-0").join(" ")).toContain("note.txt");
    await app.press("id:inspector-tabs-files");
    await app.waitFor("label:File note.txt", { timeout: 12000 });
    expect(app.texts("id:files-host-badge").join("")).toBe("omg-ssh-test");
    await shot("03a-files-ssh");
    await app.press("label:File note.txt");
    await app.waitFor("id:code-viewer-editor", { timeout: 12000 });
    expect(app.texts("id:code-viewer-status-host").join("")).toBe("omg-ssh-test");
    expect(app.texts("id:code-viewer-editor").join(" ")).not.toContain("Check the remote terminal");
    await shot("03b-preview-ssh");
    await command("split with local", "pane.splitLocal");
    await app.waitUntil(() => app.count(term) === 2, { timeout: 10000 });
    await app.waitUntil(() => !app.shows("id:extension-editor"));
    await app.waitFor("id:files-local-host");
    expect(app.count("id:files-host-badge")).toBe(0);
    await app.press("Quota");
    await app.waitFor("text:83% left", { timeout: 10000 });
    await compose('export OMG_LOCAL_ONLY=local');
    await app.type(editor, "keep this local");
    await app.keyboard.press("ctrl+alt+left");
    await app.waitUntil(() => app.value(editor) === "");
    await app.type(editor, "export OMG_ONLY_AFTER_CONFIRM=yes");
    await app.press("id:quick-input-enqueue");
    await app.waitFor("id:quick-input-queue");
    await app.press("id:quick-input-queue-toggle");
    await app.waitFor("id:quick-input-queue-item-0");
    await app.type(editor, "remote draft");
    await shot("04-mixed");
    await app.keyboard.press("ctrl+alt+right");
    await app.waitUntil(() => app.value(editor) === "keep this local");
    await app.press("id:quick-input-close");
    // Do not send offline control commands through the remote pane.
    await app.type(term + " >> nth=1", 'test -d "$OMG_E2E_ROOT" && (touch "$OMG_E2E_ROOT/offline"; sleep 6; rm -f "$OMG_E2E_ROOT/offline") &');
    await app.keyboard.press("enter");
    await app.keyboard.press("ctrl+alt+left");
    await app.keyboard.press("ctrl+alt+e");
    await app.waitFor("id:quick-input-guard-banner", { timeout: 6000 });
    await app.waitFor("id:agent-quota-unavailable");
    expect(app.value(editor)).toBe("remote draft");
    expect(app.enabled("id:quick-input-send")).toBe(false);
    expect(app.enabled("id:quick-input-enqueue")).toBe(false);
    expect(app.texts(quota).join(" ")).not.toContain("83% left");
    expect(app.count("id:quick-input-queue-confirm")).toBe(0);
    await shot("05-interrupted");
    await app.waitUntil(() => app.enabled("id:quick-input-send"), { timeout: 30000 });
    await app.waitFor("id:quick-input-queue-confirm");
    expect(app.value(editor)).toBe("remote draft");
    await shot("06-restored");
    await app.clear(editor);
    await compose('test "$OMG_BOUND_PID" = "$$" && test -z "$OMG_ONLY_AFTER_CONFIRM$OMG_LOCAL_ONLY" && printf "BOUND_%s\\n" OK');
    await app.press("id:quick-input-close");
    await copyTerminal("BOUND_OK");
    await app.keyboard.press("ctrl+alt+e");
    await app.waitFor("id:quick-input-queue-confirm");
    if (!app.shows("id:quick-input-queue-list")) await app.press("id:quick-input-queue-toggle");
    await app.waitFor("id:quick-input-queue-item-0");
    expect(app.enabled("id:quick-input-queue-send-0")).toBe(false);
    await app.press("id:quick-input-queue-confirm");
    await app.waitUntil(() => app.count("id:quick-input-queue-confirm") === 0);
    await app.waitUntil(() => app.enabled("id:quick-input-queue-send-0"));
    await app.press("id:quick-input-queue-send-0");
    await app.waitUntil(() => app.count("id:quick-input-queue") === 0);
    await compose('printf "AFTER_%s\\n" "$OMG_ONLY_AFTER_CONFIRM"');
    await app.press("id:quick-input-close");
    await copyTerminal("AFTER_yes");
    await app.keyboard.press("ctrl+alt+right");
    await app.waitFor("text:83% left", { timeout: 10000 });
    await app.keyboard.press("ctrl+alt+e");
    expect(app.value(editor)).toBe("keep this local");
    await app.clear(editor);
    await compose('test -z "$OMG_ONLY_AFTER_CONFIRM$OMG_BOUND_PID" && printf "CHECK_%s\\n" "$OMG_LOCAL_ONLY"');
    await app.press("id:quick-input-close");
    await copyTerminal("CHECK_local");
    // End this test's own PTY after proving which shell it belongs to.
    await app.keyboard.press("ctrl+alt+left");
    await app.waitUntil(() => app.texts(quota).join(" ").includes("omg-ssh-test"));
    await app.type(term + " >> nth=0", "exit");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.count(term) === 1, { timeout: 8000 });
  } catch (error) {
    await shot("ssh-failure");
    throw error;
  } finally { app.dispose(); }
}, 150000);
