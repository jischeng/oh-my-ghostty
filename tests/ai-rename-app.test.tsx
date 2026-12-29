import { expect, open, test } from "nsh/test";

test("AI Rename uses the reported title, not PTY contents, for a real palette request", async () => {
  const app = await open("../App.tsx", {
    platform: "linux", width: 1200, height: 700,
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true, askFullDiskAccess: false, revision: 9, aiRenameEnabled: true,
        toolbarLayout: "above", sidebarVisible: false,
        agentQuotaEnabled: true, quickInputEnabled: true, gitInspectorEnabled: true,
      }),
      "omg.ai-rename.config.v1": JSON.stringify({
        allowExternalRequests: true, alwaysUseAI: false,
        providers: [{ id: "demo", kind: "openai", name: "Demo", enabled: true, baseURL: "https://provider.invalid/v1", models: [{ id: "demo" }] }],
        route: { kind: "provider", providerId: "demo", model: "demo" },
      }),
    },
    network: {
      "POST https://provider.invalid/v1/chat/completions": {
        body: { choices: [{ message: { content: "Cache audit" } }] },
      },
    },
    modules: { "nex-native": { "Nex.launch": {
      cwd: "/tmp", title: null,
      command: ["/bin/sh", "-c", "printf '\\033]7501;state=working:app=codex:title=UmV2aWV3IGNhY2hl:msg=UHJpdmF0ZSBicmllZg==\\007' ; printf '\\033]2;Private terminal\\007Private screen' ; exec /bin/cat"],
    } } },
  });
  try {
    await app.waitFor("role:tab[Review cache]", { timeout: 15000 });
    expect(app.requests()).toHaveLength(0);
    await app.keyboard.press("ctrl+alt+e");
    await app.waitFor("id:quick-input-editor");
    await app.type("id:quick-input-editor", "Private draft");
    await app.press("id:toolbar-palette");
    await app.type("id:palette-input", "regenerate ai");
    await app.press("id:palette-row-aiRename.regenerate");
    await app.waitFor("role:tab[Cache audit]");
    expect(app.accessibility("id:session-pill")?.name).toBe("Sessions: Cache audit");
    expect(app.accessibility("id:pane-title")?.name).toContain("Cache audit");
    expect(app.requests()).toHaveLength(1);
    expect(app.requests()[0]?.body).toContain("Review cache");
    expect(app.requests()[0]?.body).not.toContain("Private");
    expect(JSON.stringify(app.storage())).not.toContain("Cache audit");
    expect(app.value("id:quick-input-editor")).toBe("Private draft");
  } finally { app.dispose(); }
}, 30000);
