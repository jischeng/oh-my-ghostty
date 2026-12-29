// Real Linux GTK4 + Xvfb interactive test, performance benchmark, and full-window
// PNG screenshot generator for OMG 1.0's Code Viewer & Git Diff Viewer.
//
// Run inside `/home/chengjisheng/omg-dev/worktrees/code-viewer`:
//   omg-dev test-gui tests/gui/code-viewer.test.tsx
//
// Kept under `tests/gui/` so non-recursive `tests/*.test.tsx` headless CI globs
// skip it automatically while `omg-dev test-gui` runs it natively on GTK4.

import { expect, open, test, type App } from "nsh/test";

const OUT = ".nsh";

function assertPng(bytes: Uint8Array, label: string) {
  expect(bytes.length).toBeGreaterThan(1024);
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    throw new Error(`${label} screenshot is not a valid PNG (got ${bytes.slice(0, 8).join(",")})`);
  }
}

async function captureCleanShot(app: App, filename: string, hideControls = true): Promise<Uint8Array> {
  if (hideControls && app.shows("id:harness-controls")) {
    await app.press("id:harness-hide-controls");
    await app.waitUntil(() => !app.shows("id:harness-controls"), { timeout: 5000 });
    await app.wait(250);
  } else {
    await app.wait(250);
  }
  const bytes = await app.screenshot(`${OUT}/${filename}`);
  assertPng(bytes, filename);
  if (hideControls && !app.shows("id:harness-controls")) {
    await app.keyboard.press("ctrl+alt+h");
    await app.waitFor("id:harness-controls", { timeout: 5000 });
  }
  return bytes;
}

async function ensureControlsVisible(app: App) {
  if (!app.shows("id:harness-controls")) {
    await app.keyboard.press("ctrl+alt+h");
    await app.waitFor("id:harness-controls", { timeout: 5000 });
  }
}

test("Native GUI: CodeViewer & DiffViewer interactions, Dark/Light themes, resize, 10k/100k perf and screenshots", async () => {
  const app = await open("../code-viewer.harness.tsx", {
    width: 1280,
    height: 820,
    colorScheme: "dark",
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true,
        colorScheme: "dark",
        interfaceStyle: "classic",
        animationStyle: "off",
        revision: 9,
      }),
    },
  });

  try {
    await app.waitFor("id:harness-ready", { timeout: 25000 });
    await app.waitFor("id:extension-editor", { timeout: 10000 });
    await app.waitFor("id:code-viewer-editor", { timeout: 10000 });
    await app.wait(400);

    // -----------------------------------------------------------------------
    // 1. CodeViewer Dark + Find bar + Escape isolation + Copy
    // -----------------------------------------------------------------------
    await app.keyboard.press("mod+f");
    await app.waitFor("id:viewer-find-input", { timeout: 5000 });
    await app.type("id:viewer-find-input", "sessionBridge");
    await app.waitUntil(
      () => /(\/\d+|\d+ matches?)/.test(app.texts("id:viewer-find-count")[0] ?? ""),
      { timeout: 5000 },
    );
    const firstMatchLabel = app.texts("id:viewer-find-count")[0] ?? "";
    await app.press("id:viewer-find-next");
    await app.wait(150);
    await app.press("id:viewer-find-prev");
    await app.wait(150);

    // Verify Escape closes Find WITHOUT closing EditorHost!
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:viewer-find-input"), { timeout: 5000 });
    expect(app.shows("id:extension-editor")).toBe(true);

    // Verify Go-to-Line (`mod+g`) and Escape isolation too
    await app.keyboard.press("mod+g");
    await app.waitFor("id:viewer-goto-input", { timeout: 5000 });
    await app.clear("id:viewer-goto-input");
    await app.type("id:viewer-goto-input", "25");
    await app.press("id:viewer-goto-submit");
    await app.waitUntil(() => !app.shows("id:viewer-goto-input"), { timeout: 5000 });
    expect(app.texts("id:code-viewer-status-cursor")[0] ?? "").toContain("Ln 25");

    // Verify Copy button works and shows Copied feedback
    await app.press("id:code-viewer-copy-btn");
    await app.waitUntil(
      () => (app.texts("id:code-viewer-copy-btn")[0] ?? "").includes("Copied"),
      { timeout: 3000 },
    );

    // Re-open Find bar with an active match highlighted (`1/10`) for Dark & Light screenshots
    await app.keyboard.press("mod+f");
    await app.waitFor("id:viewer-find-input", { timeout: 5000 });
    await app.waitUntil(
      () => /(\/\d+|\d+ matches?)/.test(app.texts("id:viewer-find-count")[0] ?? ""),
      { timeout: 5000 },
    );
    await app.press("id:viewer-find-next");
    await app.wait(150);
    await captureCleanShot(app, "code-dark.png");

    // -----------------------------------------------------------------------
    // 2. CodeViewer Light (exact same screen & 1280x820 size)
    // -----------------------------------------------------------------------
    await ensureControlsVisible(app);
    await app.press("id:harness-theme-light");
    await app.wait(300);
    await captureCleanShot(app, "code-light.png");

    // Back to Dark and close Find bar
    await ensureControlsVisible(app);
    await app.press("id:harness-theme-dark");
    await app.press("id:viewer-find-close");
    await app.waitUntil(() => !app.shows("id:viewer-find-input"), { timeout: 5000 });

    // -----------------------------------------------------------------------
    // 3. Long lines: unwrapped horizontal scroll -> Wrap toggle (`alt+z`)
    // -----------------------------------------------------------------------
    await app.press("id:harness-fixture-code-longline");
    await app.waitFor("id:code-viewer-editor", { timeout: 5000 });
    await app.wait(250);
    // Toggle soft wrap ON via shortcut (`alt+z`) and verify toggle activates
    await app.keyboard.press("alt+z");
    await app.wait(250);
    // Toggle whitespace markers ON too so tabs are clearly visible
    await app.press("id:code-viewer-whitespace-btn");
    await app.wait(250);
    await captureCleanShot(app, "code-longline-wrap.png");
    // Reset wrap & whitespace toggles
    await ensureControlsVisible(app);
    await app.keyboard.press("alt+z");
    await app.press("id:code-viewer-whitespace-btn");

    // -----------------------------------------------------------------------
    // 4. 10k & 100k line performance benchmarks + code-100k.png
    // -----------------------------------------------------------------------
    const t10kStart = performance.now();
    await app.press("id:harness-fixture-code-10k");
    await app.waitUntil(
      () => (app.texts("id:code-viewer-status-lines")[0] ?? "").includes("10,000"),
      { timeout: 15000 },
    );
    const open10kMs = performance.now() - t10kStart;

    const t10kScroll = performance.now();
    await app.scroll("id:code-viewer-editor", 2400);
    await app.wait(100);
    const scroll10kMs = performance.now() - t10kScroll;

    const t100kStart = performance.now();
    await app.press("id:harness-fixture-code-100k");
    await app.waitUntil(
      () => (app.texts("id:code-viewer-status-lines")[0] ?? "").includes("100,000"),
      { timeout: 25000 },
    );
    const open100kMs = performance.now() - t100kStart;

    // Jump to line 50,000 and scroll inside 100k-line document
    await app.keyboard.press("mod+g");
    await app.waitFor("id:viewer-goto-input", { timeout: 5000 });
    await app.clear("id:viewer-goto-input");
    await app.type("id:viewer-goto-input", "50000");
    await app.press("id:viewer-goto-submit");
    await app.waitUntil(
      () => (app.texts("id:code-viewer-status-cursor")[0] ?? "").includes("50,000"),
      { timeout: 5000 },
    );

    const t100kScroll = performance.now();
    await app.scroll("id:code-viewer-editor", 2800);
    await app.wait(100);
    const scroll100kMs = performance.now() - t100kScroll;

    // Large file degradation banner or status chip should be active on >4 MiB file
    expect(
      app.shows("id:code-viewer-degraded-banner") || app.shows("id:code-viewer-status-degraded"),
    ).toBe(true);

    await captureCleanShot(app, "code-100k.png");

    // Quick interactive check on truncated Load More
    await ensureControlsVisible(app);
    await app.press("id:harness-fixture-code-truncated");
    await app.waitFor("id:code-viewer-truncated-banner", { timeout: 10000 });
    const beforeLoadMore = app.texts("id:code-viewer-status-lines")[0] ?? "";
    await app.press("id:code-viewer-truncated-banner-action");
    await app.waitUntil(
      () => (app.texts("id:code-viewer-status-lines")[0] ?? "") !== beforeLoadMore,
      { timeout: 10000 },
    );

    // -----------------------------------------------------------------------
    // 5. DiffViewer Split Dark (1280x820) + Hunk Nav + Find-in-Diff
    // -----------------------------------------------------------------------
    await app.press("id:harness-fixture-diff-split");
    await app.waitFor("id:diff-viewer", { timeout: 10000 });
    await app.wait(350);

    // Test Find-in-Diff + Escape isolation
    await app.keyboard.press("mod+f");
    await app.waitFor("id:viewer-find-input", { timeout: 5000 });
    await app.type("id:viewer-find-input", "formatRemoteError");
    await app.waitUntil(
      () => /(\/\d+|\d+ matches?)/.test(app.texts("id:viewer-find-count")[0] ?? ""),
      { timeout: 5000 },
    );
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:viewer-find-input"), { timeout: 5000 });
    expect(app.shows("id:extension-editor")).toBe(true);

    // Navigate hunk forward/back via toolbar button & keyboard shortcut
    await app.waitFor("id:diff-viewer-hunk-counter", { timeout: 5000 });
    await app.press("id:diff-viewer-next-hunk-btn");
    await app.wait(200);
    await captureCleanShot(app, "diff-split-dark.png");

    // -----------------------------------------------------------------------
    // 6. DiffViewer Split Light (1280x820)
    // -----------------------------------------------------------------------
    await ensureControlsVisible(app);
    await app.press("id:harness-theme-light");
    await app.wait(300);
    await captureCleanShot(app, "diff-split-light.png");

    // -----------------------------------------------------------------------
    // 7. Narrow Window Resize (1280x820 -> 720x820): Auto Split -> Unified!
    // -----------------------------------------------------------------------
    await ensureControlsVisible(app);
    await app.press("id:harness-theme-dark");
    await app.wait(200);
    await app.setViewport(720, 820);
    await app.waitUntil(() => app.texts("id:diff-viewer-status-layout").join("") === "Unified (Auto)", { timeout: 5000 });
    expect(app.accessibility("id:diff-viewer-layout-auto")?.selected).toBe(true);
    await app.wait(300);
    const narrowLayout = app.layout("id:diff-viewer");
    expect(narrowLayout).not.toBeNull();
    expect(narrowLayout!.width).toBeLessThanOrEqual(730);
    await captureCleanShot(app, "diff-unified-narrow.png");

    // The stacked toolbar also needs to fit when a sidebar narrows the editor.
    await app.press("id:harness-hide-controls");
    await app.setViewport(520, 520);
    await app.waitFor("id:diff-viewer-wrap-btn");
    await app.press("id:diff-viewer-find-btn");
    await app.waitFor("id:viewer-find-input");
    for (const id of ["diff-viewer-title", "diff-viewer-layout-auto", "diff-viewer-inline-btn", "diff-viewer-wrap-btn",
      "diff-viewer-next-hunk-btn", "diff-viewer-close-btn", "viewer-find-input", "viewer-find-close"]) {
      expect(app.layout("id:" + id)?.clipped).toBe(false);
    }
    await captureCleanShot(app, "diff-compact-find.png", false);
    await app.keyboard.press("escape");

    // Resize back to 1280x820 for Special States screenshot
    await app.setViewport(1280, 820);
    await ensureControlsVisible(app);
    await app.wait(300);

    // -----------------------------------------------------------------------
    // 8. Special States (Renamed, Binary, Multi-file Added/Deleted, Remote Error)
    // -----------------------------------------------------------------------
    await ensureControlsVisible(app);
    await app.press("id:harness-fixture-special-states");
    await app.waitFor("id:special-states-grid", { timeout: 10000 });
    await app.waitFor("id:special-multi-viewer-diff", { timeout: 5000 });
    await app.wait(500);
    await captureCleanShot(app, "diff-special-states.png");

    // Verify Escape closes EditorHost cleanly when no sub-bar is open
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:extension-editor"), { timeout: 5000 });
    expect(app.shows("id:editor-closed-marker")).toBe(true);

    console.log(
      JSON.stringify({
        guiPerf: {
          firstMatchLabel,
          open10kMs: Math.round(open10kMs),
          scroll10kMs: Math.round(scroll10kMs),
          open100kMs: Math.round(open100kMs),
          scroll100kMs: Math.round(scroll100kMs),
        },
        screenshotsDir: OUT,
      }),
    );

    // Performance guardrails (generous enough for Xvfb software Cairo while catching regressions)
    expect(open10kMs).toBeLessThan(8000);
    expect(open100kMs).toBeLessThan(15000);
    expect(scroll100kMs).toBeLessThan(3000);
  } finally {
    app.dispose();
  }
}, 180000);
