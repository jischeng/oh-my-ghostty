// GTK4/Xvfb comparison at the normal and minimum settings column widths.
// Run with omg-dev test-gui tests/fixtures/ai-rename/SettingsVisual.test.tsx.
import { expect, open, test } from "nsh/test";

for (const width of [526, 426]) {
  test(`AI Rename settings fit the ${width}-point detail column`, async () => {
    const app = await open("./SettingsPanel.tsx", {
      width, height: 580, colorScheme: width === 526 ? "dark" : "light",
    });
    await app.waitFor("id:ai-rename-mode");
    await app.press("Agent Only");
    await app.waitFor("text:Using agent native titles");
    await app.press("Generate");
    await app.waitFor("text:Using local fallback titles");
    await app.screenshot(`.nsh/ai-rename-${width}-style.png`);
    await app.scroll("id:harness-scroll", 450);
    await app.wait(400);
    await app.type("id:ai-rename-base-url", "https://provider.invalid/v1");
    await app.type("id:ai-rename-model-id", "demo");
    await app.screenshot(`.nsh/ai-rename-${width}-provider.png`);
    await app.press("id:ai-rename-save-provider");
    await app.waitFor("text:Provider settings saved.");
    expect(app.enabled("id:ai-rename-action-regenerate")).toBe(false);
    await app.scroll("id:harness-scroll", 1800);
    await app.wait(400);
    await app.screenshot(`.nsh/ai-rename-${width}-actions.png`);
  }, 40000);
}
