// Headless UI behavior tests for `AiRenameSettingsPage` and `AiRenameActions`.
// Mounted in isolation via `tests/fixtures/ai-rename/SettingsHarness.tsx` using
// NSH's headless test driver (`nsh/test`).
//
//   NEX_HOME=<temp dir> XDG_CONFIG_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/ai-rename-settings.test.tsx

import { describe, expect, open, test } from "nsh/test";
import { AI_RENAME_CONFIG_STORAGE_KEY } from "../src/extensions/ai-rename/config";

const HARNESS = "./fixtures/ai-rename/SettingsHarness.tsx";

async function openSettings(storage?: Record<string, string>) {
  const app = await open(HARNESS, {
    platform: "macos",
    width: 780,
    height: 1500,
    storage,
  });
  await app.waitFor("id:page-ai-rename", { timeout: 10000 });
  return app;
}

function readStoredConfig(app: Awaited<ReturnType<typeof open>>): Record<string, unknown> {
  const raw = app.storage()[AI_RENAME_CONFIG_STORAGE_KEY];
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

describe("AiRenameSettingsPage & AiRenameActions", () => {
  test("renders defaults cleanly with external AI opt-in off and local fallback status", async () => {
    const app = await openSettings();
    try {
      expect(app.shows("id:ai-rename-status-card")).toBe(true);
      expect(app.shows("text:Local Fallback")).toBe(true);
      expect(app.shows("text:Using local fallback titles")).toBe(true);
      expect(app.accessibility("id:ai-rename-enabled")?.checked).toBe("true");
      expect(app.accessibility("id:ai-rename-always-use-ai")?.checked).toBe("false");
      expect(app.accessibility("id:ai-rename-allow-external")?.checked).toBe("false");
      expect(app.value("id:ai-rename-max-width")).toBe("36");
      expect(app.enabled("id:ai-rename-action-regenerate")).toBe(false);
      expect(app.enabled("id:ai-rename-action-restore-auto")).toBe(true);
    } finally {
      app.dispose();
    }
  });

  test("toggling enabled off pauses status and disables action buttons; turning back on restores them", async () => {
    const app = await openSettings();
    try {
      await app.press("id:ai-rename-enabled");
      await app.waitFor("text:AI Rename is disabled");
      expect(app.accessibility("id:ai-rename-enabled")?.checked).toBe("false");
      expect(app.enabled("id:ai-rename-action-regenerate")).toBe(false);
      expect(app.enabled("id:ai-rename-action-restore-auto")).toBe(false);
      await app.waitUntil(() => readStoredConfig(app).enabled === false);

      await app.press("id:ai-rename-enabled");
      await app.waitFor("text:Using local fallback titles");
      expect(app.enabled("id:ai-rename-action-regenerate")).toBe(false);
      expect(app.enabled("id:ai-rename-action-restore-auto")).toBe(true);
      await app.waitUntil(() => readStoredConfig(app).enabled === true);
    } finally {
      app.dispose();
    }
  });

  test("switches naming mode (off / native / generate) and gates alwaysUseAI to generate mode", async () => {
    const app = await openSettings();
    try {
      // Default is Generate -> alwaysUseAI can be toggled on.
      await app.press("id:ai-rename-always-use-ai");
      await app.waitUntil(() => readStoredConfig(app).alwaysUseAI === true);

      // Switch to Agent Only (native) -> alwaysUseAI disabled, status updates.
      await app.press("Agent Only");
      await app.waitFor("text:Using agent native titles");
      await app.waitUntil(() => readStoredConfig(app).mode === "native");
      expect(app.enabled("id:ai-rename-always-use-ai")).toBe(false);

      // Switch to Off -> manual only status, alwaysUseAI stays disabled.
      await app.press("Off");
      await app.waitFor("text:Background naming is off");
      await app.waitUntil(() => readStoredConfig(app).mode === "off");
      expect(app.enabled("id:ai-rename-always-use-ai")).toBe(false);

      // Switch back to Generate -> alwaysUseAI re-enabled.
      await app.press("Generate");
      await app.waitFor("text:Using local fallback titles");
      await app.waitUntil(() => readStoredConfig(app).mode === "generate");
      expect(app.enabled("id:ai-rename-always-use-ai")).toBe(true);
    } finally {
      app.dispose();
    }
  });

  test("updates title language, clamps maxWidth, and persists customPrompt", async () => {
    const app = await openSettings();
    try {
      await app.press("id:ai-rename-language");
      await app.press("Simplified Chinese");
      await app.waitUntil(() => readStoredConfig(app).language === "zh-CN");

      await app.clear("id:ai-rename-max-width");
      await app.type("id:ai-rename-max-width", "48");
      await app.submit("id:ai-rename-max-width");
      await app.waitUntil(() => readStoredConfig(app).maxWidth === 48);

      // Out-of-range value clamps to 80.
      await app.clear("id:ai-rename-max-width");
      await app.type("id:ai-rename-max-width", "120");
      await app.submit("id:ai-rename-max-width");
      await app.waitUntil(() => readStoredConfig(app).maxWidth === 80);

      await app.type("id:ai-rename-custom-prompt", "Keep module names concise");
      await app.waitUntil(() => readStoredConfig(app).customPrompt === "Keep module names concise");
    } finally {
      app.dispose();
    }
  });

  test("configures provider & masked API key with privacy opt-in without leaking key into storage JSON", async () => {
    const app = await openSettings();
    try {
      const secretKey = "sk-test-super-secret-value-9876543210";

      // Configure Anthropic provider before enabling opt-in.
      await app.press("Anthropic");
      await app.type("id:ai-rename-base-url", "https://api.anthropic.com");
      await app.type("id:ai-rename-model-id", "claude-3-5-haiku-latest");
      await app.type("id:ai-rename-api-key", secretKey);
      await app.press("id:ai-rename-save-provider");

      await app.waitFor("text:Provider settings and API key saved.");
      await app.waitFor("text:secret:present");
      // Secret input clears after save; status warns opt-in is still off.
      expect(app.value("id:ai-rename-api-key")).toBe("");
      expect(app.shows("text:External AI opt-in is off")).toBe(true);
      expect(app.shows("text:Local Only")).toBe(true);

      // Verify persisted settings JSON NEVER contains the API key.
      const rawJson = app.storage()[AI_RENAME_CONFIG_STORAGE_KEY] ?? "";
      expect(rawJson).toContain("https://api.anthropic.com");
      expect(rawJson).toContain("claude-3-5-haiku-latest");
      expect(rawJson).not.toContain(secretKey);
      expect(rawJson).not.toContain("sk-test");

      // Enabling explicit opt-in transitions status card to AI Ready.
      await app.press("id:ai-rename-allow-external");
      await app.waitFor("text:AI Ready");
      expect(app.shows("text:Model: claude-3-5-haiku-latest · Redacted context only")).toBe(true);

      // Clearing key removes it from SecretStoreHost.
      await app.press("id:ai-rename-clear-key");
      await app.waitFor("text:Saved API key cleared.");
      await app.waitFor("text:secret:empty");

      // Switching back to OpenAI-Compatible updates the default provider label cleanly.
      await app.press("OpenAI-Compatible");
      await app.clear("id:ai-rename-base-url");
      await app.type("id:ai-rename-base-url", "https://api.openai.com/v1");
      await app.clear("id:ai-rename-model-id");
      await app.type("id:ai-rename-model-id", "gpt-4o-mini");
      await app.press("id:ai-rename-save-provider");
      await app.waitFor("text:External AI opt-in is off");
      expect(readStoredConfig(app).allowExternalRequests).toBe(false);
      await app.press("id:ai-rename-allow-external");
      await app.waitFor("text:Ready with OpenAI Compatible");
    } finally {
      app.dispose();
    }
  });

  test("rejects remote plain-HTTP base URL inline and never transitions to AI Ready", async () => {
    const app = await openSettings();
    try {
      expect(app.enabled("id:ai-rename-allow-external")).toBe(false);
      await app.type("id:ai-rename-api-key", "old-key");
      await app.type("id:ai-rename-base-url", "http://api.openai.com/v1");
      expect(app.value("id:ai-rename-api-key")).toBe("");
      await app.type("id:ai-rename-model-id", "gpt-4o-mini");
      await app.press("id:ai-rename-save-provider");

      await app.waitFor("text:Plain HTTP is only allowed for loopback, private, or local hosts.");
      expect(app.shows("text:AI Ready")).toBe(false);
      expect(app.storage()[AI_RENAME_CONFIG_STORAGE_KEY]).toBe(undefined);
      expect(readStoredConfig(app).route ?? null).toBeNull();
    } finally {
      app.dispose();
    }
  });

  test("manual regenerate shows success and error feedback, and restore auto-naming unlocks locked tabs", async () => {
    const app = await openSettings();
    try {
      // Starts locked -> Restore Auto-Naming enabled.
      expect(app.shows("text:Manual Lock")).toBe(true);
      expect(app.enabled("id:ai-rename-action-restore-auto")).toBe(true);

      await app.press("id:ai-rename-action-restore-auto");
      await app.waitFor("text:Automatic naming restored and refreshed.");
      expect(app.shows("text:Auto")).toBe(true);
      expect(app.enabled("id:ai-rename-action-restore-auto")).toBe(false);

      // Manual regenerate succeeds and updates tab title.
      await app.press("id:ai-rename-action-regenerate");
      await app.waitFor("text:Renamed to “AI Title #1”.");
      expect(app.shows("text:AI Title #1")).toBe(true);

      // Simulate manual regenerate failure -> clear inline error feedback.
      await app.press("id:harness-scenario-regenerate_error");
      await app.press("id:ai-rename-action-regenerate");
      await app.waitFor("text:Request timed out while contacting provider.");
    } finally {
      app.dispose();
    }
  });

  test("displays circuit-paused, auth-blocked, and timeout runtime status feedback", async () => {
    const app = await openSettings();
    try {
      await app.press("id:harness-scenario-paused");
      await app.waitFor("text:Paused");
      expect(app.shows("text:Temporarily paused after errors")).toBe(true);
      expect(app.shows("text:Paused for 5m after 3 consecutive failures.")).toBe(true);

      await app.press("id:harness-scenario-auth_blocked");
      await app.waitFor("text:Auth Blocked");
      expect(app.shows("text:API authentication failed")).toBe(true);
      expect(app.shows("text:HTTP 401 Unauthorized from provider.")).toBe(true);

      await app.press("id:harness-scenario-timeout");
      await app.waitFor("text:AI request timed out");
      expect(app.shows("text:Request exceeded 15s timeout.")).toBe(true);
    } finally {
      app.dispose();
    }
  });

  test("persists saved configuration cleanly across reload via StorageHost", async () => {
    let snapshot: Record<string, string> = {};
    const first = await openSettings();
    try {
      await first.press("id:ai-rename-always-use-ai");
      await first.press("id:ai-rename-language");
      await first.press("English");
      await first.clear("id:ai-rename-max-width");
      await first.type("id:ai-rename-max-width", "44");
      await first.submit("id:ai-rename-max-width");
      await first.type("id:ai-rename-custom-prompt", "Use short noun phrases");
      await first.type("id:ai-rename-base-url", "https://api.openai.com/v1");
      await first.type("id:ai-rename-model-id", "gpt-4o-mini");
      await first.press("id:ai-rename-save-provider");
      await first.waitFor("text:Provider settings saved.");
      await first.press("id:ai-rename-allow-external");
      await first.waitFor("text:AI Ready");
      snapshot = { ...first.storage() };
    } finally {
      first.dispose();
    }

    const reloaded = await openSettings(snapshot);
    try {
      await reloaded.waitFor("text:AI Ready");
      expect(reloaded.accessibility("id:ai-rename-always-use-ai")?.checked).toBe("true");
      expect(reloaded.accessibility("id:ai-rename-allow-external")?.checked).toBe("true");
      expect(reloaded.value("id:ai-rename-max-width")).toBe("44");
      expect(reloaded.value("id:ai-rename-custom-prompt")).toBe("Use short noun phrases");
      expect(reloaded.value("id:ai-rename-base-url")).toBe("https://api.openai.com/v1");
      expect(reloaded.value("id:ai-rename-model-id")).toBe("gpt-4o-mini");
    } finally {
      reloaded.dispose();
    }
  });
});
