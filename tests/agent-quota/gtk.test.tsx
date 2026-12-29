// Opt in with omg-dev test-gui tests/agent-quota/gtk.test.tsx.
import { expect, open, test } from "nsh/test";

test("GTK Inspector provider picker and quota states at both panel widths", async () => {
  const app = await open("../agent-quota-integration.harness.tsx", { width: 640, height: 600 });
  const shot = async (name: string) => {
    await app.wait(250);
    const image = await app.screenshot(`.nsh/agent-quota/${name}.png`);
    expect(image.length).toBeGreaterThan(1024);
  };
  await app.waitFor("text:83% left", { timeout: 15000 });
  await shot("local");
  await app.press("id:choose-SSH");
  await app.waitFor("text:24% left");
  await app.press("id:choose-Narrow");
  await shot("remote");
  await app.press("id:quota-provider");
  await shot("picker");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("id:quota-inspector-claude-statusline-hint");
  await shot("claude");
  await app.press("id:choose-Dark");
  await shot("claude-dark");
  await app.press("id:choose-Agy");
  await app.waitFor("id:quota-inspector-manual-check-btn");
  await shot("manual");
  await app.press("id:quota-inspector-manual-check-btn");
  await app.waitFor("text:75% left");
  await shot("antigravity");
  await app.press("id:choose-Fail");
  await app.waitFor("id:quota-inspector-disconnected-banner");
  await shot("cached-error");
  await app.press("id:choose-Offline");
  await app.waitFor("id:agent-quota-unavailable");
  await shot("offline");
}, 60000);
