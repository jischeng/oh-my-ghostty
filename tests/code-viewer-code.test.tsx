// Headless behavioral tests for `CodeViewer` (`src/extensions/code-viewer/CodeViewer.tsx`).
// Covers rich CJK/Emoji/tab rendering, search/prev/next/options/regex error, Escape layering
// inside EditorHost, Go-to-Line, initialLine, wrap/whitespace toggles, copy, bounded chunked
// Load More, binary/remote-error/stale-target states, large-file highlight degradation, and Dark/Light themes.

import { expect, open, test, type App } from "nsh/test";

const rexStub = {
  "nex-native": {
    "Nex.model": () => () => null,
    "Nex.status": () => () => null,
    "Nex.onEvent": () => () => {},
    "Nex.connect": async () => {},
    "Nex.version": "test",
  },
};

async function openCodeHarness(colorScheme: "dark" | "light" = "dark"): Promise<App> {
  const app = await open("./code-viewer-code.harness.tsx", {
    width: 1080,
    height: 760,
    platform: "macos",
    colorScheme,
    modules: rexStub,
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true,
        colorScheme,
        interfaceStyle: "classic",
        animationStyle: "off",
        revision: 9,
      }),
    },
  });
  await app.waitFor("id:cv", { timeout: 15000 });
  return app;
}

test("renders rich TypeScript with CJK, Emoji, tabs, language detection, and status bar", async () => {
  const app = await openCodeHarness("dark");
  try {
    await app.waitFor("id:cv-editor");
    expect(app.texts("id:cv-title").join("")).toBe("telemetry.ts");
    expect(app.texts("id:cv-status-language").join("")).toBe("TypeScript");
    expect(app.texts("id:cv-status-lines").join("")).toContain("54 lines");
    expect(app.texts("id:cv-status-cursor").join("")).toBe("Ln 1, Col 1");

    // Verify rendered editor content includes CJK & Emoji lines.
    const editorTexts = app.texts("id:cv-editor").join("\n");
    expect(editorTexts).toContain("示例文件");
    expect(editorTexts).toContain("🚀");
    expect(editorTexts).toContain("TelemetryFrame");
  } finally {
    app.dispose();
  }
});

test("Find bar supports case/word/regex options, prev/next, and Escape closes Find before EditorHost", async () => {
  const app = await openCodeHarness("dark");
  try {
    await app.waitFor("id:cv-editor");

    // Open Find via keyboard shortcut.
    await app.keyboard.press("cmd+f");
    await app.waitFor("id:cv-find-bar");
    await app.type("id:viewer-find-input", "NeedleOne");

    // Case-insensitive default matches NeedleOne, needleone, NeedleOneExtra, plus 40 generated rows.
    await app.waitUntil(() => {
      const text = app.texts("id:viewer-find-count").join("");
      return /^(?:\d+\/43|43 matches)$/.test(text);
    });

    // Enable Case Sensitive -> drops `needleone` (42 matches).
    await app.press("id:viewer-find-case");
    await app.waitUntil(() => /^(?:\d+\/42|42 matches)$/.test(app.texts("id:viewer-find-count").join("")));

    // Enable Whole Word -> drops `NeedleOneExtra` (41 matches).
    await app.press("id:viewer-find-word");
    await app.waitUntil(() => /^(?:\d+\/41|41 matches)$/.test(app.texts("id:viewer-find-count").join("")));

    // Step forward and backward through matches.
    await app.press("id:viewer-find-next");
    await app.wait(50);
    const afterNext = app.texts("id:viewer-find-count").join("");
    expect(afterNext).toMatch(/^\d+\/41$/);

    await app.press("id:viewer-find-prev");
    await app.wait(50);
    expect(app.texts("id:viewer-find-count").join("")).toMatch(/^\d+\/41$/);

    // Invalid regex reports clear error state.
    await app.press("id:viewer-find-regex");
    await app.keyboard.press("x");
    expect(app.value("id:viewer-find-input")).toBe("NeedleOnex");
    await app.clear("id:viewer-find-input");
    await app.type("id:viewer-find-input", "[unclosed");
    await app.waitUntil(() => app.texts("id:viewer-find-count").join("") === "Invalid regex");

    // First Escape closes Find bar ONLY — EditorHost must stay open!
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:cv-find-bar") === 0);
    expect(app.shows("id:extension-editor")).toBe(true);
    expect(app.texts("id:host-status").join("")).toBe("host:open");

    // Second Escape (no bar open) passes through to EditorHost and closes it.
    await app.keyboard.press("escape");
    await app.waitFor("id:host-closed-placeholder");
    expect(app.texts("id:host-status").join("")).toBe("host:closed:1");
  } finally {
    app.dispose();
  }
});

test("Go-to-Line supports line:col jump, validation, Escape isolation, and initialLine", async () => {
  const app = await openCodeHarness("dark");
  try {
    await app.waitFor("id:cv-editor");

    await app.keyboard.press("cmd+g");
    await app.waitFor("id:cv-goto-bar");

    // Invalid spec shows inline error and keeps bar open.
    await app.clear("id:viewer-goto-input");
    await app.type("id:viewer-goto-input", "abc");
    await app.press("id:viewer-goto-submit");
    await app.waitFor("id:viewer-goto-error");

    // Escape closes Go-to-Line without closing EditorHost.
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:cv-goto-bar") === 0);
    expect(app.shows("id:extension-editor")).toBe(true);

    // Reopen via status-bar cursor click and jump to line 35:5.
    await app.press("id:cv-status-cursor");
    await app.waitFor("id:cv-goto-bar");
    await app.clear("id:viewer-goto-input");
    await app.type("id:viewer-goto-input", "35:5");
    await app.press("id:viewer-goto-submit");
    await app.waitUntil(() => app.count("id:cv-goto-bar") === 0);
    await app.waitUntil(() => app.texts("id:cv-status-cursor").join("") === "Ln 35, Col 5");

    // Switch to initialLine scenario -> jumps automatically to Ln 30.
    await app.press("id:sc-initial-line");
    await app.waitUntil(() => app.texts("id:cv-status-cursor").join("") === "Ln 30, Col 1");
  } finally {
    app.dispose();
  }
});

test("Soft Wrap, Whitespace toggle, and Copy button work cleanly", async () => {
  const app = await openCodeHarness("dark");
  try {
    await app.waitFor("id:cv-editor");

    // Toggle Soft Wrap via shortcut & button.
    expect(app.accessibility("id:cv-wrap-btn")?.selected).toBe(false);
    await app.keyboard.press("alt+z");
    await app.waitUntil(() => app.accessibility("id:cv-wrap-btn")?.selected === true);
    await app.press("id:cv-wrap-btn");
    await app.waitUntil(() => app.accessibility("id:cv-wrap-btn")?.selected === false);

    // Toggle Whitespace visibility.
    expect(app.accessibility("id:cv-whitespace-btn")?.selected).toBe(false);
    await app.press("id:cv-whitespace-btn");
    await app.waitUntil(() => app.accessibility("id:cv-whitespace-btn")?.selected === true);

    // Copy full file into clipboard with visual "Copied" feedback.
    const tools = ["find", "goto", "wrap", "whitespace", "copy", "close"];
    const positions = () => tools.map(id => app.layout(`id:cv-${id}-btn`)!.x);
    const beforeCopy = positions();
    await app.press("id:cv-copy-btn");
    await app.waitUntil(() => (app.clipboard() ?? "").includes("export interface TelemetryFrame"));
    expect(app.texts("id:cv-copy-btn").join("")).toContain("Copied");
    expect(positions()).toEqual(beforeCopy);
  } finally {
    app.dispose();
  }
});

test("bounded chunked remote file shows truncated banner and expands on Load More", async () => {
  const app = await openCodeHarness("dark");
  try {
    await app.press("id:sc-truncated-remote");
    await app.waitFor("id:cv-truncated-banner", { timeout: 10000 });
    expect(app.texts("id:cv-status-host").join("")).toContain("prod-box");
    expect(app.texts("id:cv-truncated-banner").join("")).toContain("Showing");
    const linesBefore = app.texts("id:cv-status-lines").join("");

    // Click Load More to fetch the next 64 KiB chunk (still partial since file is ~180 KiB).
    await app.press("id:cv-truncated-banner-action");
    await app.waitUntil(() => app.texts("id:cv-status-lines").join("") !== linesBefore, { timeout: 10000 });
    const linesAfterFirst = app.texts("id:cv-status-lines").join("");
    expect(app.shows("id:cv-truncated-banner")).toBe(true);

    // Click Load More again to load the remaining bytes through EOF.
    let clicks = 1;
    while (app.shows("id:cv-truncated-banner-action") && clicks < 8) {
      const prev = app.texts("id:cv-status-lines").join("");
      await app.press("id:cv-truncated-banner-action");
      await app.waitUntil(
        () => app.count("id:cv-truncated-banner") === 0 || app.texts("id:cv-status-lines").join("") !== prev,
        { timeout: 10000 },
      );
      clicks++;
    }
    expect(clicks).toBeGreaterThanOrEqual(2);
    expect(app.count("id:cv-truncated-banner")).toBe(0);
    expect(app.texts("id:cv-status-lines").join("")).toContain("1,500 lines");
    expect(linesAfterFirst).not.toContain("1,500 lines");
  } finally {
    app.dispose();
  }
});

test("handles binary files, remote transport errors (no local fallback), unavailable targets, and stale responses", async () => {
  const app = await openCodeHarness("dark");
  try {
    // Binary file shows explicit Binary notice (no garbled editor).
    await app.press("id:sc-binary-remote");
    await app.waitFor("id:cv-error");
    expect(app.texts("id:cv-error").join(" ")).toContain("Binary file");
    expect(app.count("id:cv-editor")).toBe(0);

    // Remote error shows clear notice + Retry (never falls back to local).
    await app.press("id:sc-remote-error");
    await app.waitFor("id:cv-error");
    expect(app.texts("id:cv-error").join(" ")).toContain("Remote connection unavailable");
    expect(app.shows("id:cv-error-action")).toBe(true);

    // Unavailable target displays custom fallback message.
    await app.press("id:sc-unavailable");
    await app.waitFor("id:cv-unavailable");
    expect(app.texts("id:cv-unavailable").join(" ")).toContain("Connect to a ready pane first.");

    // Stale async discard: trigger slow remote load, immediately switch to fast local load.
    await app.press("id:sc-stale-slow");
    await app.wait(30);
    await app.press("id:sc-stale-fast");
    await app.waitFor("id:cv-editor");
    await app.waitUntil(() => app.texts("id:cv-editor").join("\n").includes("FRESH_FAST_CONTENT_VISIBLE"));

    // Wait past the slow source's 320ms delay and confirm stale output did NOT overwrite screen.
    await app.wait(450);
    const finalText = app.texts("id:cv-editor").join("\n");
    expect(finalText).toContain("FRESH_FAST_CONTENT_VISIBLE");
    expect(finalText).not.toContain("STALE_SLOW_CONTENT_MUST_NOT_APPEAR");
  } finally {
    app.dispose();
  }
});

test("degrades syntax highlighting for ultra-long lines and allows user override + Dark/Light theming", async () => {
  const app = await openCodeHarness("dark");
  try {
    await app.press("id:sc-long-line-degraded");
    await app.waitFor("id:cv-degraded-banner");
    expect(app.shows("id:cv-status-degraded")).toBe(true);

    // User clicks "Enable Highlighting" to override degradation.
    await app.press("id:cv-degraded-banner-action");
    await app.waitUntil(() => app.count("id:cv-degraded-banner") === 0);
    expect(app.count("id:cv-status-degraded")).toBe(0);

    // Verify Dark vs Light theme tokens react cleanly on the viewer surface.
    const darkBg = app.viewStyle("id:cv")?.backgroundColor;
    expect(darkBg).toBeDefined();
    await app.press("id:theme-light");
    await app.waitUntil(() => {
      const next = app.viewStyle("id:cv")?.backgroundColor;
      return next != null && next !== darkBg;
    });
    const lightBg = app.viewStyle("id:cv")?.backgroundColor;
    expect(lightBg).not.toBe(darkBg);
  } finally {
    app.dispose();
  }
});

test("a narrow code preview keeps Find, invalid input and Go to Line within the viewer", async () => {
  const app = await openCodeHarness();
  try {
    await app.waitFor("id:cv-editor");
    const naturalTitle = app.layout("id:cv-title")!.width;
    await app.keyboard.press("cmd+f");
    await app.waitFor("id:viewer-find-input");
    const width = () => app.layout("id:viewer-find-input")!.width;
    const emptyWidth = width();
    await app.type("id:viewer-find-input", "NeedleOne");
    await app.waitFor("id:viewer-find-count");
    expect(width()).toBe(emptyWidth);
    for (const w of [520, 420, 360, 320]) {
      await app.setViewport(w, 640);
      const right = app.layout("id:cv")!.x + app.layout("id:cv")!.width;
      expect(app.layout("id:cv-title")!.width).toBeGreaterThanOrEqual(naturalTitle - 1);
      for (const id of ["cv-title", "cv-close-btn", "cv-find-btn", "cv-wrap-btn", "cv-copy-btn",
        "cv-whitespace-btn", "cv-goto-btn", "viewer-find-input", "viewer-find-count", "viewer-find-close"]) {
        const frame = app.layout("id:" + id)!;
        expect(frame.clipped).toBe(false);
        expect(frame.x + frame.width).toBeLessThanOrEqual(right + 1);
      }
      expect(width()).toBeGreaterThan(80);
      expect(app.value("id:viewer-find-input")).toBe("NeedleOne");
    }
    await app.press("id:viewer-find-regex");
    await app.clear("id:viewer-find-input");
    await app.type("id:viewer-find-input", "[");
    await app.waitFor("text:Invalid regex");
    expect(app.enabled("id:viewer-find-next")).toBe(false);
    await app.keyboard.press("cmd+g");
    await app.waitFor("id:viewer-goto-input");
    expect(app.layout("id:viewer-goto-close")!.clipped).toBe(false);
    await app.press("id:viewer-goto-close");
    await app.press("id:cv-close-btn");
    await app.waitFor("id:host-closed-placeholder");
  } finally { app.dispose(); }
});
