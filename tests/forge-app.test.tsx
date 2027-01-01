// Run in a real PTY with an empty temporary repository. CI needs no CLI
// accounts or external network, even if the project checkout has remotes.
import { expect, open, test } from "nsh/test";

test("Issues & PRs follows the terminal, validates hosts and unregisters when disabled", async () => {
  const key = "nex.settings.v1";
  const app = await open("../App.tsx", {
    platform: "macos", width: 1160, height: 750,
    storage: { [key]: JSON.stringify({
      language: "en", revision: 9, onboarded: true, askFullDiskAccess: false, keymap: "default",
      inspectorWidth: 268, inspectorVisible: false, animationStyle: "off",
    }) },
    network: {
      "GET https://bedirhangull.github.io/rex-plugin-registry/registry.json": { error: "offline" },
      "GET https://rexplugins.dev/index.json": { error: "offline" },
    },
  });
  const saved = () => JSON.parse(app.storage()[key]);
  const has = (name: string) => app.waitFor("id:" + name, { timeout: 15000 });
  const press = (name: string) => app.press("id:" + name);
  const palette = async () => {
    await app.keyboard.press("cmd+shift+p");
    await has("palette-input");
    await app.type("id:palette-input", "gitlab");
  };
  try {
    await has("pane-terminal");
    await app.type("id:pane-terminal", 'folder=$(mktemp -d "${NEX_HOME:?}/forge.XXXXXX") && git init -q "$folder/empty-project" && cd "$folder"');
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("forge."), { timeout: 12000 });
    await palette();
    await press("palette-row-view.toggleForge");
    await has("forge-error");
    expect(app.texts("id:forge-error").join(" ")).toContain("Open a Git repository");
    await app.type("id:pane-terminal", "cd empty-project");
    await app.keyboard.press("enter");
    await has("forge-settings");
    expect(app.texts("id:forge-error").join(" ")).toContain("No supported remote");
    expect(app.layout("id:forge-settings")!.clipped).toBe(false);
    await press("forge-settings");
    await has("forge-github-hosts");
    await app.type("id:forge-github-hosts", "git.example.org");
    await app.type("id:forge-gitlab-hosts", "git.example.org");
    expect(app.texts().join(" ")).toContain("Enter a distinct domain");
    await app.clear("id:forge-gitlab-hosts");
    await app.type("id:forge-gitlab-hosts", "lab.example.org");
    await press("forge-save");
    await app.waitUntil(() => saved().forgeGitlabHosts === "lab.example.org");
    expect(saved().forgeGithubHosts).toBe("git.example.org");
    await press("settings-nav-plugins");
    await press("forge-enabled");
    await app.waitUntil(() => !saved().forgeEnabled && !app.count("id:forge-inspector"));
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => !app.count("id:settings-window"));
    await palette();
    expect(app.count("id:palette-row-view.toggleForge")).toBe(0);
    expect(app.count("id:palette-row-forge.refresh")).toBe(0);
    await app.keyboard.press("escape");
    await app.keyboard.press("cmd+,");
    await has("settings-nav-plugins");
    await press("settings-nav-plugins");
    await press("forge-enabled");
    await app.waitUntil(() => saved().forgeEnabled);
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => !app.count("id:settings-window"));
    await palette();
    await has("palette-row-view.toggleForge");
    expect(app.count("id:pane-terminal")).toBe(1);
  } finally { app.dispose(); }
}, 60000);
