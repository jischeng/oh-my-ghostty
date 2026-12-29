// Use the isolated SSH target. No request ever connects to a forwarded
// service in this UI test. The Rust PTY suite checks actual duplex traffic.
import { expect, open, test } from "nsh/test";

test("forward a loopback port, copy its address, reject duplicates and stop it", async () => {
  const app = await open("../../App.tsx", {
    width: 1150, height: 740, platform: "linux",
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, colorScheme: "dark", keymap: "default", toolbarLayout: "above", revision: 9,
      closeConfirm: "never",
    }) },
  });
  const command = async (query: string, id: string) => {
    await app.keyboard.press("ctrl+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", query);
    await app.press("id:palette-row-" + id);
  };
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await command("omg ssh", "tab.omgSSH");
    await app.type("id:palette-input", "omg-ssh-test");
    await app.press("id:palette-row-omg-ssh-connect");
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("/home/omgtest"), { timeout: 25000 });
    await command("forward ssh", "app.forwardPort");
    await app.waitFor("id:ports-remote", { timeout: 12000 });
    await app.type("id:ports-remote", "9090");
    await app.type("id:ports-local", "12");
    await app.waitFor("id:ports-error");
    expect(app.enabled("id:ports-open")).toBe(false);
    await app.clear("id:ports-local");
    await app.waitUntil(() => app.enabled("id:ports-open"));
    await app.press("id:ports-open");
    await app.waitFor("id:ports-row-9090");
    const address = app.texts("id:ports-row-9090").join(" ").match(/127\.0\.0\.1:\d+/)?.[0];
    expect(!!address).toBe(true);
    await app.press("id:ports-copy-9090");
    await app.waitUntil(() => app.clipboard() === address);
    await app.type("id:ports-remote", "9090");
    expect(app.enabled("id:ports-open")).toBe(false);
    await app.waitFor("id:ports-error");
    await app.clear("id:ports-remote");
    await app.press("id:ports-refresh");
    await app.waitUntil(() => app.enabled("id:ports-stop-9090"));
    await app.screenshot(".nsh/ports-gtk.png");
    await app.press("id:ports-stop-9090");
    await app.waitUntil(() => app.count("id:ports-row-9090") === 0);
    await app.press("id:ports-refresh");
    await app.waitUntil(() => app.enabled("id:ports-refresh"));
    expect(app.count("id:ports-row-9090")).toBe(0);
    expect(JSON.stringify(app.storage())).not.toContain(address!);
  } catch (error) {
    await app.screenshot(".nsh/ports-error.png");
    throw error;
  } finally { app.dispose(); }
}, 100000);
