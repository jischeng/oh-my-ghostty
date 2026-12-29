// Headless behavioral & layout tests for `DiffViewer` (`src/extensions/code-viewer/DiffViewer.tsx`).
// Covers:
// - All 4 `DiffInput` kinds (`texts`, `patch`, `patchLines`, `git` with mocked `Run`)
// - Unified vs Split layout switching & automatic narrow-window adaptation (`< 840px`)
// - Old/new line numbers & `+add -del` stats
// - Hunk navigation (buttons + `f7`/`shift+f7` + `alt+down`/`alt+up`)
// - Inline diff, Ignore Whitespace, Soft Wrap (`alt+z`), Expand/Collapse Context, and Copy feedback
// - Find-in-Diff (`mod+f`, case/word/regex/invalid-regex, prev/next, Escape isolation vs EditorHost)
// - Added, Deleted, Renamed (0-hunk), Binary, Empty, and >1 MiB `--numstat` fallback states
// - Remote error fail-closed (no local fallback) & stale async discard on mid-load input switch
// - Large-diff highlight degradation & Dark/Light theme overflow checks

import { expect, open, test, type App, type LayoutTreeNode } from "nsh/test";

const rexStub = {
  "nex-native": {
    "Nex.model": () => () => null,
    "Nex.status": () => () => null,
    "Nex.onEvent": () => () => {},
    "Nex.connect": async () => {},
    "Nex.version": "test",
  },
};

async function openDiffHarness(opts?: {
  width?: number;
  height?: number;
  colorScheme?: "dark" | "light";
}): Promise<App> {
  const colorScheme = opts?.colorScheme ?? "dark";
  const app = await open("./code-viewer-diff.harness.tsx", {
    width: opts?.width ?? 1100,
    height: opts?.height ?? 760,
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
  await app.waitFor("id:dv", { timeout: 15000 });
  return app;
}

function findTreeNode(nodes: readonly LayoutTreeNode[], testID: string): LayoutTreeNode | null {
  for (const node of nodes) {
    if (node.testID === testID) return node;
    const found = findTreeNode(node.children, testID);
    if (found) return found;
  }
  return null;
}

function assertToolbarWithinBounds(app: App, toolbarID = "dv-toolbar", rootID = "dv") {
  const root = app.layout(`id:${rootID}`);
  expect(root).not.toBeNull();
  const toolbarNode = findTreeNode(app.layoutTree(), toolbarID);
  expect(toolbarNode).not.toBeNull();

  const minX = root!.x - 1;
  const maxRight = root!.x + root!.width + 1;
  const violations: string[] = [];

  const visit = (node: LayoutTreeNode) => {
    if (!node.hidden && node.frame.width > 0) {
      const right = node.frame.x + node.frame.width;
      if (node.frame.x < minX || right > maxRight) {
        violations.push(
          `${node.type}(${node.testID ?? "anon"}): x=${node.frame.x.toFixed(1)}, right=${right.toFixed(1)} outside [${minX.toFixed(1)}, ${maxRight.toFixed(1)}]`,
        );
      }
    }
    for (const child of node.children) visit(child);
  };

  visit(toolbarNode!);
  expect(violations).toEqual([]);
}

test("texts input renders split diff with line numbers, stats, hunk navigation, expand/collapse, and copy", async () => {
  const app = await openDiffHarness({ width: 1100, height: 760, colorScheme: "dark" });
  try {
    await app.waitFor("id:dv-diff");
    expect(app.texts("id:dv-title").join("")).toBe("service.ts");
    expect(app.texts("id:dv-status-badge").join("")).toBe("Modified");
    expect(app.texts("id:dv-status-language").join("")).toBe("TypeScript");
    expect(app.texts("id:dv-status-layout").join("")).toBe("Split (Auto)");

    // Stats show non-zero additions & deletions and 3 hunks
    const statsText = app.texts("id:dv-stats").join(" ");
    expect(statsText).toContain("+");
    expect(statsText).toContain("-");
    expect(app.texts("id:dv-hunk-counter").join("")).toContain("3 hunks");

    // DiffView renders old & new content and gutter line numbers
    const diffTexts = app.texts("id:dv-diff").join("\n");
    expect(diffTexts).toContain("1.0.0");
    expect(diffTexts).toContain("1.1.0");
    expect(diffTexts).toContain("1");
    expect(diffTexts).toContain("2");

    // Hunk navigation via buttons & keyboard shortcuts (`f7`, `shift+f7`, `alt+down`, `alt+up`).
    // Hunk 0 (line 1) starts at the top of the viewport, so first Next steps to Hunk 2/3, then 3/3, then wraps to 1/3.
    const toolPositions = () => ["layout-auto", "prev-hunk-btn", "next-hunk-btn", "find-btn", "copy-btn", "close-btn"]
      .map(id => app.layout("id:dv-" + id)!.x);
    const beforeNavigation = toolPositions();
    await app.press("id:dv-next-hunk-btn");
    await app.waitUntil(() => /Hunk 2\/3|2\/3/.test(app.texts("id:dv-hunk-counter").join("")));

    await app.keyboard.press("f7");
    await app.waitUntil(() => /Hunk 3\/3|3\/3/.test(app.texts("id:dv-hunk-counter").join("")));

    await app.keyboard.press("alt+down");
    await app.waitUntil(() => /Hunk 1\/3|1\/3/.test(app.texts("id:dv-hunk-counter").join("")));

    await app.keyboard.press("shift+f7");
    await app.waitUntil(() => /Hunk 3\/3|3\/3/.test(app.texts("id:dv-hunk-counter").join("")));

    await app.keyboard.press("alt+up");
    await app.waitUntil(() => /Hunk 2\/3|2\/3/.test(app.texts("id:dv-hunk-counter").join("")));

    // Expand / Collapse Context toggle in texts mode
    await app.waitFor("id:dv-expand-btn");
    expect(app.accessibility("id:dv-expand-btn")?.selected).toBe(false);
    await app.press("id:dv-expand-btn");
    await app.waitUntil(() => app.accessibility("id:dv-expand-btn")?.selected === true);
    await app.press("id:dv-expand-btn");
    await app.waitUntil(() => app.accessibility("id:dv-expand-btn")?.selected === false);

    // Copy writes diff text to clipboard and displays Copied feedback
    await app.press("id:dv-copy-btn");
    await app.waitUntil(() => app.texts("id:dv-copy-btn").join("").includes("Copied"));
    expect(app.clipboard()).toContain("1.1.0");
    expect(toolPositions()).toEqual(beforeNavigation);

    assertToolbarWithinBounds(app);
  } finally {
    app.dispose();
  }
});

test("layout switches automatically to Unified on narrow windows and supports manual layout tabs", async () => {
  const app = await openDiffHarness({ width: 1100, height: 760, colorScheme: "dark" });
  try {
    await app.waitFor("id:dv-diff");
    expect(app.texts("id:dv-status-layout").join("")).toBe("Split (Auto)");
    expect(app.accessibility("id:dv-layout-auto")?.selected).toBe(true);

    // Resize below 840px -> auto-collapses to Unified and preserves the Auto selection
    await app.setViewport(720, 760);
    await app.waitUntil(() => app.texts("id:dv-status-layout").join("") === "Unified (Auto)");
    expect(app.accessibility("id:dv-layout-auto")?.selected).toBe(true);
    expect(app.texts("id:dv-status-layout").join("")).toBe("Unified (Auto)");
    assertToolbarWithinBounds(app);

    // Select Split without changing the toolbar geometry
    await app.press("Split");
    await app.waitUntil(() => app.texts("id:dv-status-layout").join("") === "Split");
    expect(app.accessibility("id:dv-layout-split")?.selected).toBe(true);
    expect(app.accessibility("id:dv-layout-auto")?.selected).toBe(false);

    // Restore Auto -> snaps back to Unified while narrow
    await app.press("id:dv-layout-auto");
    await app.waitUntil(() => app.accessibility("id:dv-layout-auto")?.selected === true);
    expect(app.texts("id:dv-status-layout").join("")).toBe("Unified (Auto)");

    // Resize back above 840px -> auto-restores Split
    await app.setViewport(1100, 760);
    await app.waitUntil(() => app.texts("id:dv-status-layout").join("") === "Split (Auto)");
    expect(app.accessibility("id:dv-layout-auto")?.selected).toBe(true);

    // Manual toggle to Unified while wide
    await app.press("Unified");
    await app.waitUntil(() => app.texts("id:dv-status-layout").join("") === "Unified");
  } finally {
    app.dispose();
  }
});

test("inline diff, ignore whitespace, and soft wrap toggles behave cleanly", async () => {
  const app = await openDiffHarness({ width: 1100, height: 760, colorScheme: "dark" });
  try {
    await app.waitFor("id:dv-diff");

    // Inline toggle on -> off -> on, plus status bar cycle
    expect(app.texts("id:dv-status-inline").join("")).toBe("Inline: Smart words");
    await app.press("id:dv-inline-btn");
    await app.waitUntil(() => app.texts("id:dv-status-inline").join("") === "Inline: Off");
    await app.press("id:dv-inline-btn");
    await app.waitUntil(() => app.texts("id:dv-status-inline").join("") === "Inline: Smart words");
    await app.press("id:dv-status-inline");
    await app.waitUntil(() => app.texts("id:dv-status-inline").join("") === "Inline: Words");

    // Soft wrap via toolbar & alt+z shortcut
    expect(app.accessibility("id:dv-wrap-btn")?.selected).toBe(false);
    await app.keyboard.press("alt+z");
    await app.waitUntil(() => app.accessibility("id:dv-wrap-btn")?.selected === true);
    await app.press("id:dv-wrap-btn");
    await app.waitUntil(() => app.accessibility("id:dv-wrap-btn")?.selected === false);

    // Ignore Whitespace on whitespace-only diff collapses diff into helpful notice with action
    await app.press("id:sc-whitespace");
    await app.waitFor("id:dv-diff");
    await app.press("id:dv-whitespace-btn");
    await app.waitFor("id:dv-empty");
    expect(app.texts("id:dv-empty").join(" ")).toContain("Only whitespace differences");
    await app.press("id:dv-empty-action");
    await app.waitFor("id:dv-diff");
  } finally {
    app.dispose();
  }
});

test("Find-in-Diff supports case/word/regex, next/prev stepping, and Escape closes Find before EditorHost", async () => {
  const app = await openDiffHarness({ width: 1100, height: 760, colorScheme: "dark" });
  try {
    await app.waitFor("id:dv-diff");

    await app.keyboard.press("cmd+f");
    await app.waitFor("id:dv-find-bar");
    await app.type("id:viewer-find-input", "NeedleAlpha");

    // Should find multiple matches across old/new sides (NeedleAlpha, needlealpha, NeedleAlphaExtra)
    await app.waitUntil(() => /^1\/\d+$/.test(app.texts("id:viewer-find-count").join("")));
    const initialCount = app.texts("id:viewer-find-count").join("");
    const totalAll = Number(initialCount.split("/")[1]);
    expect(totalAll).toBeGreaterThanOrEqual(4);

    // Next / Prev match stepping updates active match index
    await app.press("id:viewer-find-next");
    await app.waitUntil(() => app.texts("id:viewer-find-count").join("").startsWith("2/"));
    await app.press("id:viewer-find-prev");
    await app.waitUntil(() => app.texts("id:viewer-find-count").join("").startsWith("1/"));

    // Case sensitive + Whole word tighten match count
    await app.press("id:viewer-find-case");
    await app.waitUntil(() => {
      const nextTotal = Number(app.texts("id:viewer-find-count").join("").split("/")[1]);
      return nextTotal > 0 && nextTotal < totalAll;
    });
    const caseTotal = Number(app.texts("id:viewer-find-count").join("").split("/")[1]);

    await app.press("id:viewer-find-word");
    await app.waitUntil(() => {
      const nextTotal = Number(app.texts("id:viewer-find-count").join("").split("/")[1]);
      return nextTotal > 0 && nextTotal < caseTotal;
    });

    // Invalid regex displays clear error without crashing
    await app.press("id:viewer-find-regex");
    await app.clear("id:viewer-find-input");
    await app.type("id:viewer-find-input", "[broken");
    await app.waitUntil(() => app.texts("id:viewer-find-count").join("") === "Invalid regex");

    // First Escape closes Find bar ONLY — EditorHost remains open!
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:dv-find-bar") === 0);
    expect(app.shows("id:extension-editor")).toBe(true);
    expect(app.texts("id:host-status").join("")).toBe("host:open");

    // Second Escape closes EditorHost cleanly
    await app.keyboard.press("escape");
    await app.waitFor("id:host-closed-placeholder");
    expect(app.texts("id:host-status").join("")).toBe("host:closed:1");
  } finally {
    app.dispose();
  }
});

test("patch, multi-file jumper, patchLines, added, deleted, pure rename, binary, and empty states render cleanly", async () => {
  const app = await openDiffHarness({ width: 1100, height: 760, colorScheme: "dark" });
  try {
    // 1. Multi-file patch input + file jumper bar
    await app.press("id:sc-patch-multi");
    await app.waitFor("id:dv-file-jumper");
    await app.waitFor("id:dv-diff");
    expect(app.texts("id:dv-title").join("")).toBe("3 files changed");
    expect(app.shows("id:dv-file-chip-0")).toBe(true);
    expect(app.shows("id:dv-file-chip-1")).toBe(true);
    expect(app.shows("id:dv-file-chip-2")).toBe(true);
    await app.press("id:dv-file-chip-1");
    await app.waitUntil(() => app.accessibility("id:dv-file-chip-1")?.selected === true);

    // 2. PatchLine[] handoff input
    await app.press("id:sc-patchLines");
    await app.waitFor("id:dv-diff");
    expect(app.texts("id:dv-title").join("")).toBe("inspector.ts");
    expect(app.texts("id:dv-diff").join("\n")).toContain("PATCH_LINES_OK");

    // 3. Added file
    await app.press("id:sc-added");
    await app.waitFor("id:dv-diff");
    expect(app.texts("id:dv-status-badge").join("")).toBe("Added");
    expect(app.texts("id:dv-diff").join("\n")).toContain("created = true");

    // 4. Deleted file
    await app.press("id:sc-deleted");
    await app.waitFor("id:dv-diff");
    expect(app.texts("id:dv-status-badge").join("")).toBe("Deleted");
    expect(app.texts("id:dv-diff").join("\n")).toContain("legacy = true");

    // 5. 100% pure rename (0 hunks) -> refined notice card with Renamed badge & path arrow
    await app.press("id:sc-patch-rename");
    await app.waitFor("id:dv-renamed");
    expect(app.texts("id:dv-notice-badge").join("")).toBe("Renamed");
    expect(app.texts("id:dv-notice-path").join("")).toContain("src/old-name.ts → src/new-name.ts");

    // 6. Binary patch -> refined notice card with Binary badge
    await app.press("id:sc-patch-binary");
    await app.waitFor("id:dv-binary");
    expect(app.texts("id:dv-notice-badge").join("")).toBe("Binary");
    expect(app.texts("id:dv-notice-path").join("")).toContain("assets/logo.png");

    // 7. Empty patch -> refined notice card (never blank canvas)
    await app.press("id:sc-patch-empty");
    await app.waitFor("id:dv-empty");
    expect(app.texts("id:dv-empty").join(" ")).toContain("No changes");
  } finally {
    app.dispose();
  }
});

test("git input supports live remote diff, >1 MiB --numstat fallback file selector, remote error fail-closed, and stale async discard", async () => {
  const app = await openDiffHarness({ width: 1100, height: 760, colorScheme: "dark" });
  try {
    // 1. Live remote git diff
    await app.press("id:sc-git-live");
    await app.waitFor("id:dv-diff");
    expect(app.texts("id:dv-status-host").join("")).toBe("gpu-node-1");
    expect(app.texts("id:dv-diff").join("\n")).toContain("GIT_LIVE_OK");

    // 2. Oversized >1 MiB commit triggers --numstat fallback list, and selecting a file loads its diff
    await app.press("id:sc-git-oversized");
    await app.waitFor("id:dv-oversized");
    expect(app.shows("id:dv-oversized-file-0")).toBe(true);
    expect(app.shows("id:dv-oversized-file-1")).toBe(true);
    expect(app.texts("id:dv-oversized-file-0").join(" ")).toContain("src/big-one.ts");

    await app.press("id:dv-oversized-file-0");
    await app.waitFor("id:dv-diff");
    expect(app.texts("id:dv-diff").join("\n")).toContain("OVERSIZED_FILE_0_LOADED");
    // File jumper persists so user can switch straight to file 2 or return to All files
    await app.waitFor("id:dv-file-jumper");
    await app.press("id:dv-file-chip-1");
    await app.waitUntil(() => app.texts("id:dv-diff").join("\n").includes("OVERSIZED_FILE_1_LOADED"));
    await app.press("id:dv-files-all");
    await app.waitFor("id:dv-oversized");

    // 3. Remote SSH failure renders explicit remote error (zero local fallback)
    await app.press("id:sc-git-remote-error");
    await app.waitFor("id:dv-error");
    const errText = app.texts("id:dv-error").join(" ");
    expect(errText).toContain("Remote connection unavailable");
    expect(app.count("id:dv-diff")).toBe(0);

    // 4. Stale null response (pane disconnected/changed) renders warning notice
    await app.press("id:sc-git-stale-null");
    await app.waitFor("id:dv-stale");
    expect(app.texts("id:dv-stale").join(" ")).toContain("Active pane changed");

    // 5. Missing target/source renders unavailable notice
    await app.press("id:sc-git-unavailable");
    await app.waitFor("id:dv-unavailable");
    expect(app.texts("id:dv-unavailable").join(" ")).toContain("No verified repository target");

    // 6. Stale async discard: kick off slow diff (350ms), immediately switch to fast diff (20ms)
    await app.press("id:sc-git-slow");
    await app.wait(30);
    await app.press("id:sc-git-fast");
    await app.waitFor("id:dv-diff");
    await app.waitUntil(() => app.texts("id:dv-diff").join("\n").includes("FRESH_FAST_DIFF_MARKER"));
    // Wait past the slow request's completion time and verify stale output NEVER overwrites fresh diff
    await app.wait(450);
    const finalText = app.texts("id:dv-diff").join("\n");
    expect(finalText).toContain("FRESH_FAST_DIFF_MARKER");
    expect(finalText).not.toContain("STALE_LATE_DIFF_MARKER");
  } finally {
    app.dispose();
  }
});

test("large-diff highlight degradation pauses highlighting with override toggle and Light theme renders cleanly", async () => {
  const app = await openDiffHarness({ width: 1100, height: 760, colorScheme: "light" });
  try {
    await app.waitFor("id:dv-diff");
    assertToolbarWithinBounds(app);

    // Switch to ultra-long-line diff -> triggers automatic highlight degradation
    await app.press("id:sc-large-longline");
    await app.waitFor("id:dv-diff");
    await app.waitFor("id:dv-degraded-banner");
    expect(app.shows("id:dv-status-degraded")).toBe(true);

    // Clicking "Enable Highlighting" re-enables highlighting and clears degradation banner/chip
    await app.press("id:dv-degraded-banner-action");
    await app.waitUntil(() => app.count("id:dv-degraded-banner") === 0);
    expect(app.shows("id:dv-status-degraded")).toBe(false);

    // Switch theme live Light -> Dark -> Light cleanly
    await app.press("id:theme-dark");
    await app.wait(50);
    await app.press("id:theme-light");
    await app.wait(50);
    assertToolbarWithinBounds(app);
  } finally {
    app.dispose();
  }
});

test("narrow diffs keep every view option reachable without clipping the filename or Close", async () => {
  const app = await openDiffHarness();
  try {
    await app.waitFor("id:dv-diff");
    for (const width of [980, 840, 720, 690, 640, 520, 420, 360, 320, 1100]) {
      await app.setViewport(width, 640);
      assertToolbarWithinBounds(app);
      for (const id of ["title", "layout-auto", "layout-split", "layout-unified", "inline-btn", "whitespace-btn",
        "wrap-btn", "expand-btn", "prev-hunk-btn", "hunk-counter", "next-hunk-btn", "find-btn", "copy-btn", "close-btn"]) {
        const frame = app.layout("id:dv-" + id);
        if (!frame || frame.clipped || frame.width < 8) throw new Error(`${id} at ${width}: ${JSON.stringify(frame)}`);
      }
      expect(app.layout("id:dv-title")!.width).toBeGreaterThan(44);
      if (width === 320) {
        await app.press("id:dv-layout-split");
        await app.waitUntil(() => app.texts("id:dv-status-layout").join("") === "Split");
        await app.press("id:dv-layout-auto");
        await app.waitUntil(() => app.texts("id:dv-status-layout").join("") === "Unified (Auto)");
        await app.press("id:dv-wrap-btn");
        expect(app.accessibility("id:dv-wrap-btn")?.selected).toBe(true);
      }
    }
    expect(app.accessibility("id:dv-wrap-btn")?.selected).toBe(true);
    await app.press("id:dv-close-btn");
    await app.waitFor("id:host-closed-placeholder");
  } finally { app.dispose(); }
});
