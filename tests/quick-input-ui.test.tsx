// Headless NSH UI tests for OMG 1.x Quick Input (`src/extensions/quick-input/*.tsx`).
// Run serially inside this worktree with isolated data dirs:
//
//   TMP_NEX="$(mktemp -d)" && NEX_HOME="$TMP_NEX/nex" XDG_CONFIG_HOME="$TMP_NEX/xdg" \
//     NEX_NO_DAEMON=1 nsh test tests/quick-input-ui.test.tsx

import { describe, expect, open, test } from "nsh/test";
import { QUICK_INPUT_STORAGE_KEY, QUICK_INPUT_STORAGE_VERSION } from "../src/extensions/quick-input/types";

const HARNESS_CONFIG_KEY = "harness.quickInput.options.v1";

async function launchHarness(opts: {
  width?: number;
  height?: number;
  colorScheme?: "light" | "dark";
  interfaceStyle?: "classic" | "glass";
  autoOpen?: boolean;
  compact?: boolean;
  config?: Record<string, unknown>;
  persistedState?: Record<string, unknown>;
} = {}) {
  const storage: Record<string, string> = {
    "nex.settings.v1": JSON.stringify({
      onboarded: true,
      interfaceStyle: opts.interfaceStyle ?? "classic",
      animationStyle: "off",
      revision: 9,
    }),
    [HARNESS_CONFIG_KEY]: JSON.stringify({
      autoOpen: opts.autoOpen ?? false,
      compact: opts.compact ?? false,
      config: opts.config ?? {},
    }),
  };
  if (opts.persistedState) {
    storage[QUICK_INPUT_STORAGE_KEY] = JSON.stringify(opts.persistedState);
  }
  const app = await open("./QuickInputHarness.tsx", {
    platform: "macos",
    width: opts.width ?? 960,
    height: opts.height ?? 700,
    colorScheme: opts.colorScheme ?? "dark",
    storage,
  });
  await app.waitFor("id:harness-ready", { timeout: 10000 });
  if (opts.autoOpen) {
    await app.waitFor("id:quick-input-panel", { timeout: 5000 });
  }
  return app;
}

describe("Quick Input native UI", () => {
  test("multiline input handles mixed Chinese/English text and preserves newlines", async () => {
    const app = await launchHarness({ autoOpen: true });
    await app.type("id:quick-input-editor", "你好 world\n第二行 mixed text");
    expect(app.value("id:quick-input-editor")).toBe("你好 world\n第二行 mixed text");
  });

  test("CJK IME composition blocks premature Escape/Send and commits cleanly on send", async () => {
    const app = await launchHarness({ autoOpen: true });
    await app.type("id:quick-input-editor", "前缀 ");
    await app.compose("id:quick-input-editor", "nihao");

    // Escape and Mod+Enter during active IME composition must NOT close or send.
    await app.keyboard.press("escape");
    expect(app.shows("id:quick-input-panel")).toBe(true);
    await app.keyboard.press("mod+enter");
    expect(app.texts("id:harness-delivered-count")[0]).toBe("delivered:0");

    // End composition, commit final CJK text, then send via primary Send button.
    await app.compose("id:quick-input-editor", "");
    await app.type("id:quick-input-editor", "你好世界");
    await app.press("id:quick-input-send");
    await app.waitUntil(
      () => app.texts("id:harness-delivered-count")[0] === "delivered:1",
      { timeout: 5000 },
    );
    expect(app.texts("id:harness-last-delivery")[0]).toBe("last:1:前缀 你好世界");
  });

  test("auto-grow expands on multiline content, top-edge drag enters manual height, double-click resets", async () => {
    const app = await launchHarness({ autoOpen: true });
    const initialHeight = app.layout("id:quick-input-composer")!.height;

    await app.type("id:quick-input-editor", "L1\nL2\nL3\nL4\nL5\nL6");
    await app.waitUntil(
      () => app.layout("id:quick-input-composer")!.height > initialHeight,
      { timeout: 5000 },
    );
    const autoGrownHeight = app.layout("id:quick-input-composer")!.height;
    expect(autoGrownHeight).toBeGreaterThan(initialHeight);

    // Drag top handle upward to increase height into manual mode.
    await app.drag("id:quick-input-resize-handle", { x: 0, y: -90 }, { hold: 120 });
    await app.waitUntil(
      () => app.layout("id:quick-input-composer")!.height > autoGrownHeight + 20,
      { timeout: 5000 },
    );
    expect(app.shows("id:quick-input-reset-height")).toBe(true);
    const manualHeight = app.layout("id:quick-input-composer")!.height;

    // Double-press on resize handle resets back to auto-grow mode.
    await app.press("id:quick-input-resize-handle");
    await app.press("id:quick-input-resize-handle");
    await app.waitUntil(
      () => !app.shows("id:quick-input-reset-height"),
      { timeout: 5000 },
    );
    expect(app.layout("id:quick-input-composer")!.height).toBeLessThan(manualHeight);
  });

  test("per-pane drafts stay isolated across local and SSH pane switches", async () => {
    const app = await launchHarness({ autoOpen: true });
    await app.press("id:quick-input-pin");
    await app.type("id:quick-input-editor", "local pane draft");
    expect(app.value("id:quick-input-editor")).toBe("local pane draft");

    // Switch to SSH pane 2 -> editor clears to pane 2's empty draft and shows SSH host.
    await app.press("id:harness-pane-2");
    await app.waitUntil(() => app.value("id:quick-input-editor") === "", { timeout: 5000 });
    expect(app.texts("id:quick-input-target")[0]).toContain("alice@build");

    await app.type("id:quick-input-editor", "remote ssh draft");
    expect(app.value("id:quick-input-editor")).toBe("remote ssh draft");

    // Switch back to pane 1 -> pane 1 draft restored intact.
    await app.press("id:harness-pane-1");
    await app.waitUntil(
      () => app.value("id:quick-input-editor") === "local pane draft",
      { timeout: 5000 },
    );
  });

  test("show/hide toggle via shortcut opens composer and Escape/Close restore terminal focus", async () => {
    const app = await launchHarness({ autoOpen: false });
    expect(app.shows("id:quick-input-panel")).toBe(false);

    await app.keyboard.press("mod+shift+e");
    await app.waitFor("id:quick-input-panel");
    expect(app.shows("id:quick-input-editor")).toBe(true);

    // Escape closes and restores focus to pane 1.
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:quick-input-panel"), { timeout: 5000 });
    expect(app.texts("id:harness-focus-restores")[0]).toBe("restores:1:1");

    // Reopen and dismiss via Close button -> restores focus again.
    await app.keyboard.press("mod+shift+e");
    await app.waitFor("id:quick-input-panel");
    await app.press("id:quick-input-close");
    await app.waitUntil(() => !app.shows("id:quick-input-panel"), { timeout: 5000 });
    expect(app.texts("id:harness-focus-restores")[0]).toBe("restores:2:1");
  });

  test("FIFO queue UI supports enqueue, expand, reorder, edit, cancel, and send-now", async () => {
    const app = await launchHarness({ autoOpen: true });
    await app.press("id:quick-input-pin");

    await app.type("id:quick-input-editor", "first queued job");
    await app.press("id:quick-input-enqueue");
    await app.waitFor("id:quick-input-queue");

    await app.type("id:quick-input-editor", "second queued job");
    await app.press("id:quick-input-enqueue");
    await app.waitUntil(
      () => app.texts("id:quick-input-queue-toggle")[0]?.includes("Queue · 2") ?? false,
      { timeout: 5000 },
    );

    // Expand queue list if collapsed.
    if (!app.shows("id:quick-input-queue-list")) {
      await app.press("id:quick-input-queue-toggle");
      await app.waitFor("id:quick-input-queue-list");
    }
    expect(app.texts("id:quick-input-queue-item-0")[0]).toContain("first queued job");
    expect(app.texts("id:quick-input-queue-item-1")[0]).toContain("second queued job");

    // Reorder #2 up to #1.
    await app.press("id:quick-input-queue-up-1");
    await app.waitUntil(
      () => app.texts("id:quick-input-queue-item-0")[0]?.includes("second queued job") ?? false,
      { timeout: 5000 },
    );

    // Type an unsent draft, then edit #1 and save in place -> unsent draft must be restored.
    await app.type("id:quick-input-editor", "keep my draft");
    await app.press("id:quick-input-queue-edit-0");
    await app.waitFor("id:quick-input-editing-banner");
    expect(app.value("id:quick-input-editor")).toBe("second queued job");

    await app.clear("id:quick-input-editor");
    await app.type("id:quick-input-editor", "second edited job");
    await app.press("id:quick-input-send");
    await app.waitUntil(() => !app.shows("id:quick-input-editing-banner"), { timeout: 5000 });
    expect(app.value("id:quick-input-editor")).toBe("keep my draft");
    if (!app.shows("id:quick-input-queue-list")) {
      await app.press("id:quick-input-queue-toggle");
      await app.waitFor("id:quick-input-queue-list");
    }
    expect(app.texts("id:quick-input-queue-item-0")[0]).toContain("second edited job");

    // Cancel #2 (first queued job).
    await app.press("id:quick-input-queue-cancel-1");
    await app.waitUntil(
      () => app.texts("id:quick-input-queue-toggle")[0]?.includes("Queue · 1") ?? false,
      { timeout: 5000 },
    );

    // Send Now #1 directly from queue.
    await app.press("id:quick-input-queue-send-0");
    await app.waitUntil(
      () => app.texts("id:harness-delivered-count")[0] === "delivered:1",
      { timeout: 5000 },
    );
    expect(app.texts("id:harness-last-delivery")[0]).toBe("last:1:second edited job");
    expect(app.shows("id:quick-input-queue")).toBe(false);
  });

  test("restored post-restart queue requires explicit confirmation before auto-delivery", async () => {
    const now = Date.now();
    const app = await launchHarness({
      autoOpen: true,
      persistedState: {
        version: QUICK_INPUT_STORAGE_VERSION,
        savedAt: now,
        pinned: true,
        heightMode: "auto",
        manualHeight: 165,
        drafts: {},
        queues: {
          "local:1": [
            {
              id: "restored-q-1",
              text: "deploy production",
              targetKey: "local:1",
              boundTarget: {
                key: "local:1",
                paneId: 1,
                tabId: 10,
                sessionId: 100,
                location: "Local",
                cwd: "/work/app",
                serverGeneration: 1,
                contextGeneration: "gen-local-1",
              },
              boundAgentId: "claude-1",
              boundAgentEpoch: 1,
              createdAt: now - 5000,
              updatedAt: now - 5000,
            },
          ],
        },
        history: [],
      },
    });

    await app.waitFor("id:quick-input-queue");
    expect(app.shows("id:quick-input-queue-confirm")).toBe(true);

    // Agent completion before confirmation MUST NOT auto-deliver the restored queue item.
    await app.press("id:harness-agent-done");
    await app.wait(60);
    expect(app.texts("id:harness-delivered-count")[0]).toBe("delivered:0");

    // Explicit Confirm clears the unconfirmed gate.
    await app.press("id:quick-input-queue-confirm");
    await app.waitUntil(() => !app.shows("id:quick-input-queue-confirm"), { timeout: 5000 });
  });

  test("history search, keyboard navigation, Append vs Replace apply cleanly without sending", async () => {
    const app = await launchHarness({ autoOpen: true });
    await app.press("id:quick-input-pin");

    await app.type("id:quick-input-editor", "git status -sb");
    await app.press("id:quick-input-send");
    await app.waitUntil(
      () => app.texts("id:harness-delivered-count")[0] === "delivered:1",
      { timeout: 5000 },
    );

    await app.type("id:quick-input-editor", "cargo test --locked");
    await app.press("id:quick-input-send");
    await app.waitUntil(
      () => app.texts("id:harness-delivered-count")[0] === "delivered:2",
      { timeout: 5000 },
    );

    // Start a draft, open history, filter for "cargo", apply in Append mode.
    await app.type("id:quick-input-editor", "notes:");
    await app.press("id:quick-input-history-toggle");
    await app.waitFor("id:quick-input-history");
    await app.type("id:quick-input-history-search", "cargo");
    await app.waitFor("id:quick-input-history-row-0");
    await app.press("id:quick-input-history-mode-append");
    await app.keyboard.press("enter");

    await app.waitUntil(() => !app.shows("id:quick-input-history"), { timeout: 5000 });
    expect(app.value("id:quick-input-editor")).toBe("notes:\ncargo test --locked");
    // Applying history never sends automatically.
    expect(app.texts("id:harness-delivered-count")[0]).toBe("delivered:2");

    // Reopen history, clear query, switch to Replace mode, navigate down to older entry, apply.
    await app.press("id:quick-input-history-toggle");
    await app.waitFor("id:quick-input-history");
    if (app.shows("id:quick-input-history-clear-query")) {
      await app.press("id:quick-input-history-clear-query");
    }
    await app.press("id:quick-input-history-mode-replace");
    await app.keyboard.press("down");
    await app.keyboard.press("enter");

    await app.waitUntil(() => !app.shows("id:quick-input-history"), { timeout: 5000 });
    expect(app.value("id:quick-input-editor")).toBe("git status -sb");
    expect(app.texts("id:harness-delivered-count")[0]).toBe("delivered:2");
  });

  test("history reveals the keyboard selection and confirms clearing across panes", async () => {
    const app = await launchHarness({ autoOpen: true, width: 440, height: 460 });
    try {
      await app.press("id:quick-input-pin");
      for (let i = 0; i < 9; i++) {
        await app.type("id:quick-input-editor", `item ${i}`);
        await app.press("id:quick-input-enqueue");
      }
      await app.type("id:quick-input-editor", "draft");
      await app.press("id:quick-input-history-toggle");
      await app.waitFor("id:quick-input-history-search");
      for (let i = 0; i < 7; i++) await app.keyboard.press("down");
      const seventh = "id:quick-input-history-row-7";
      await app.waitUntil(() => app.layout(seventh)?.clipped === false);
      expect(app.accessibility(seventh)?.selected).toBe(true);
      await app.type("id:quick-input-history-search", "8");
      await app.waitUntil(() => app.layout("id:quick-input-history-row-0")?.clipped === false);
      let title = "";
      app.onDialog(dialog => { title = dialog.title ?? ""; return "Cancel"; });
      await app.press("id:quick-input-history-clear");
      await app.waitUntil(() => title.includes("all Quick Input history"));
      expect(app.shows("id:quick-input-history-row-0")).toBe(true);
      app.onDialog(() => "Clear All");
      await app.press("id:quick-input-history-clear");
      await app.waitUntil(() => !app.shows("id:quick-input-history-row-0"));
      await app.press("id:quick-input-history-clear-query");
      expect(app.count("id:quick-input-history-row-0")).toBe(0);
      await app.keyboard.press("escape");
      expect(app.value("id:quick-input-editor")).toBe("draft");
      expect(app.texts("id:quick-input-queue-toggle").join(" ")).toContain("Queue · 9");
      expect(app.texts("id:harness-delivered-count")).toEqual(["delivered:0"]);
    } finally { app.dispose(); }
  }, 30000);

  test("inline Up/Down arrow history recall uses two-press entry, continuous step, and restores stashed draft", async () => {
    const app = await launchHarness({ autoOpen: true });
    await app.press("id:quick-input-pin");

    await app.type("id:quick-input-editor", "older command");
    await app.press("id:quick-input-send");
    await app.waitUntil(
      () => app.texts("id:harness-delivered-count")[0] === "delivered:1",
      { timeout: 5000 },
    );

    await app.type("id:quick-input-editor", "newer command");
    await app.press("id:quick-input-send");
    await app.waitUntil(
      () => app.texts("id:harness-delivered-count")[0] === "delivered:2",
      { timeout: 5000 },
    );

    // Type an unsent working draft; first Up arms without overwriting draft.
    await app.type("id:quick-input-editor", "working draft");
    await app.keyboard.press("up");
    expect(app.value("id:quick-input-editor")).toBe("working draft");

    // Second Up enters continuous browsing and recalls newest history entry.
    await app.keyboard.press("up");
    await app.waitUntil(
      () => app.value("id:quick-input-editor") === "newer command",
      { timeout: 5000 },
    );

    // Third Up steps continuously to older entry (programmatic selection must NOT reset browsing).
    await app.keyboard.press("up");
    await app.waitUntil(
      () => app.value("id:quick-input-editor") === "older command",
      { timeout: 5000 },
    );

    // Down steps forward to newer entry, then restores the stashed draft.
    await app.keyboard.press("down");
    await app.waitUntil(
      () => app.value("id:quick-input-editor") === "newer command",
      { timeout: 5000 },
    );

    await app.keyboard.press("down");
    await app.waitUntil(
      () => app.value("id:quick-input-editor") === "working draft",
      { timeout: 5000 },
    );
    expect(app.texts("id:harness-delivered-count")[0]).toBe("delivered:2");
  });

  test("per-row history quick actions support Append, Replace, and Delete", async () => {
    const app = await launchHarness({ autoOpen: true });
    await app.press("id:quick-input-pin");

    await app.type("id:quick-input-editor", "cmd alpha");
    await app.press("id:quick-input-send");
    await app.waitUntil(
      () => app.texts("id:harness-delivered-count")[0] === "delivered:1",
      { timeout: 5000 },
    );

    await app.type("id:quick-input-editor", "cmd beta");
    await app.press("id:quick-input-send");
    await app.waitUntil(
      () => app.texts("id:harness-delivered-count")[0] === "delivered:2",
      { timeout: 5000 },
    );

    // Append newest row (row 0 = "cmd beta") onto current draft.
    await app.type("id:quick-input-editor", "draft line");
    await app.press("id:quick-input-history-toggle");
    await app.waitFor("id:quick-input-history-append-0");
    await app.press("id:quick-input-history-append-0");
    await app.waitUntil(() => !app.shows("id:quick-input-history"), { timeout: 5000 });
    expect(app.value("id:quick-input-editor")).toBe("draft line\ncmd beta");

    // Replace draft with older row (row 1 = "cmd alpha").
    await app.press("id:quick-input-history-toggle");
    await app.waitFor("id:quick-input-history-replace-1");
    await app.press("id:quick-input-history-replace-1");
    await app.waitUntil(() => !app.shows("id:quick-input-history"), { timeout: 5000 });
    expect(app.value("id:quick-input-editor")).toBe("cmd alpha");

    // Delete newest row (row 0 = "cmd beta") -> only "cmd alpha" remains.
    await app.press("id:quick-input-history-toggle");
    await app.waitFor("id:quick-input-history-delete-0");
    expect(app.texts("id:quick-input-history-scope")[0]).toContain("(2)");
    await app.press("id:quick-input-history-delete-0");
    await app.waitUntil(
      () => app.texts("id:quick-input-history-scope")[0]?.includes("(1)") ?? false,
      { timeout: 5000 },
    );
    expect(app.texts("id:quick-input-history-row-0")[0]).toContain("cmd alpha");
  });

  test("Global Pin keeps composer open after send and across pane switches, while Close still dismisses", async () => {
    const app = await launchHarness({ autoOpen: true });
    await app.press("id:quick-input-pin");

    await app.type("id:quick-input-editor", "pinned prompt");
    await app.press("id:quick-input-send");
    await app.waitUntil(
      () => app.texts("id:harness-delivered-count")[0] === "delivered:1",
      { timeout: 5000 },
    );
    expect(app.shows("id:quick-input-panel")).toBe(true);

    // Switching panes keeps composer open.
    await app.press("id:harness-pane-2");
    expect(app.shows("id:quick-input-panel")).toBe(true);

    // Explicit Close dismisses even when pinned.
    await app.press("id:quick-input-close");
    await app.waitUntil(() => !app.shows("id:quick-input-panel"), { timeout: 5000 });
  });

  test("guard banners lock Send on password input and disconnect, and unlock when safe", async () => {
    const app = await launchHarness({ autoOpen: true });
    await app.type("id:quick-input-editor", "echo hello");
    expect(app.enabled("id:quick-input-send")).toBe(true);

    // Password input locks Send and displays guard banner.
    await app.press("id:harness-toggle-password");
    await app.waitFor("id:quick-input-guard-banner");
    expect(app.texts("id:quick-input-guard-banner")[0]).toContain("Password");
    expect(app.enabled("id:quick-input-send")).toBe(false);

    // Clearing password input unlocks Send.
    await app.press("id:harness-toggle-password");
    await app.waitUntil(() => !app.shows("id:quick-input-guard-banner"), { timeout: 5000 });
    expect(app.enabled("id:quick-input-send")).toBe(true);

    // Disconnect blocks Send and displays disconnect warning.
    await app.press("id:harness-disconnect");
    await app.waitFor("id:quick-input-guard-banner");
    expect(app.texts("id:quick-input-guard-banner")[0]).toContain("reconnecting");
    expect(app.enabled("id:quick-input-send")).toBe(false);

    // Reconnect restores Ready state.
    await app.press("id:harness-reconnect");
    await app.waitUntil(() => !app.shows("id:quick-input-guard-banner"), { timeout: 5000 });
    expect(app.enabled("id:quick-input-send")).toBe(true);
  });

  test("renders cleanly across Light, Dark, and Glass appearances", async () => {
    const app = await launchHarness({
      autoOpen: true,
      colorScheme: "light",
      interfaceStyle: "classic",
    });
    expect(app.layout("id:quick-input-surface")!.height).toBeGreaterThan(0);

    await app.setColorScheme("dark");
    await app.wait(30);
    expect(app.layout("id:quick-input-surface")!.height).toBeGreaterThan(0);

    await app.press("id:harness-toggle-glass");
    await app.waitUntil(
      () => app.texts("id:harness-ready")[0]?.includes("glass:yes") ?? false,
      { timeout: 5000 },
    );
    expect(app.layout("id:quick-input-surface")!.height).toBeGreaterThan(0);
    expect(app.shows("id:quick-input-editor")).toBe(true);
  });

  test("responsive layout fits narrow, standard, wide, and short viewports without crushing terminal", async () => {
    const app = await launchHarness({ autoOpen: true, width: 960, height: 700 });
    await app.type("id:quick-input-editor", "line 1\nline 2\nline 3");

    const viewports: readonly [number, number][] = [
      [420, 500],
      [960, 700],
      [1440, 900],
      [960, 360],
    ];

    for (const [w, h] of viewports) {
      await app.setViewport(w, h);
      await app.wait(40);
      const panel = app.layout("id:quick-input-panel")!;
      const terminal = app.layout("id:mock-terminal")!;
      const send = app.layout("id:quick-input-send")!;

      expect(panel.width).toBeLessThanOrEqual(w);
      expect(panel.x + panel.width).toBeLessThanOrEqual(w + 1);
      expect(panel.y + panel.height).toBeLessThanOrEqual(h + 1);
      expect(panel.clipped).toBe(false);
      expect(terminal.height).toBeGreaterThanOrEqual(120);
      expect(send.width).toBeGreaterThan(0);
      expect(send.clipped).toBe(false);
    }
  });

  test("disabling extension unmounts UI and releases shortcuts; re-enabling restores cleanly", async () => {
    const app = await launchHarness({ autoOpen: true });
    expect(app.shows("id:quick-input-panel")).toBe(true);

    // Disable extension -> panel unmounts immediately.
    await app.press("id:harness-toggle-enabled");
    await app.waitUntil(() => !app.shows("id:quick-input-panel"), { timeout: 5000 });
    expect(app.texts("id:harness-ready")[0]).toContain("enabled:no");

    // Toggle shortcut while disabled MUST NOT open Quick Input.
    await app.keyboard.press("mod+shift+e");
    await app.wait(40);
    expect(app.shows("id:quick-input-panel")).toBe(false);

    // Re-enable extension -> shortcut works cleanly again.
    await app.press("id:harness-toggle-enabled");
    await app.waitUntil(
      () => app.texts("id:harness-ready")[0]?.includes("enabled:yes") ?? false,
      { timeout: 5000 },
    );
    await app.keyboard.press("mod+shift+e");
    await app.waitFor("id:quick-input-panel");
    expect(app.shows("id:quick-input-editor")).toBe(true);
  });
});
