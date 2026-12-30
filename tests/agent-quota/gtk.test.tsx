// Visual screenshot tour for the unified vertical Agent Quota Inspector
// (macOS headless or Linux GTK4 + Xvfb).
import { expect, open, test } from "nsh/test";

test("Inspector vertical quota stack screenshots across dark, light, narrow, plugin, remote, and empty states", async () => {
  const app = await open("../agent-quota-integration.harness.tsx", { width: 640, height: 680 });
  try {
    const shot = async (name: string) => {
      await app.wait(250);
      const image = await app.screenshot(`.nsh/agent-quota/${name}.png`);
      expect(image.length).toBeGreaterThan(1024);
    };

    // 1. Local vertical stack (dark, 348px): Codex + Antigravity, Claude hidden
    await app.press("id:choose-Dark");
    await app.waitFor("id:quota-provider-card-codex", { timeout: 15000 });
    await app.waitFor("id:quota-provider-card-antigravity", { timeout: 15000 });
    expect(app.count("id:quota-provider-card-claude")).toBe(0);
    await shot("local-dark");

    // 2. Local vertical stack (light, 348px)
    await app.press("id:choose-Light");
    await shot("local-light");

    // 3. Narrow 268px (dark)
    await app.press("id:choose-Dark");
    await app.press("id:choose-Narrow");
    await shot("narrow-dark");

    // 4. External plugin provider stacked below Antigravity (dark, 348px)
    await app.press("id:choose-Wide");
    await app.press("id:choose-PluginAdd");
    await app.waitFor("id:quota-provider-card-cursor", { timeout: 10000 });
    await shot("plugin-dark");
    await app.press("id:choose-PluginRemove");

    // 5. Remote SSH target (dark, 348px)
    await app.press("id:choose-SSH");
    await app.waitFor("text:24% left", { timeout: 10000 });
    await shot("remote-dark");

    // 6. Remote disconnected preserving cached remote snapshots
    await app.press("id:choose-Fail");
    await app.waitFor("id:quota-provider-codex-disconnected-banner", { timeout: 10000 });
    await shot("cached-error");

    // 7. Empty host (all providers unavailable -> serene 2-tier InspectorNote)
    await app.press("id:choose-Empty");
    await app.waitFor("id:quota-inspector-empty", { timeout: 10000 });
    await shot("empty-dark");

    // 8. Pane offline
    await app.press("id:choose-Offline");
    await app.waitFor("id:agent-quota-unavailable", { timeout: 10000 });
    await shot("offline");
  } finally {
    app.dispose();
  }
}, 60000);
