// Real Linux GTK4 + Xvfb interactive GUI verification & screenshot capture
// for OMG 1.0's Files Inspector (`src/extensions/files/*`).
//
// Run under real GTK4 + Xvfb:
//   omg-dev test-gui tests/files-gui.test.tsx
// Also passes cleanly under pure headless NSH tests (`omg-dev test-headless`),
// where screenshot assertions gracefully no-op while layout/overflow/behavior
// assertions still run in full.

import { cloudSshTest } from "./cloud-ssh";
import { expect, open, test, type App, type LayoutTreeNode } from "nsh/test";

// NSH creates .nsh before the first native run. The test sandbox cannot
// create a directory in the screenshot writer’s working directory.
const SHOT_PREFIX = ".nsh/files-gui-";

function findTreeNode(
  nodes: readonly LayoutTreeNode[],
  testID: string,
): LayoutTreeNode | null {
  for (const node of nodes) {
    if (node.testID === testID) return node;
    const found = findTreeNode(node.children, testID);
    if (found) return found;
  }
  return null;
}

function assertNoHorizontalOverflow(app: App, stageTestID = "gui-inspector-column") {
  const stage = app.layout(`id:${stageTestID}`);
  expect(stage).not.toBeNull();
  const root = findTreeNode(app.layoutTree(), stageTestID);
  expect(root).not.toBeNull();

  const minX = stage!.x - 1;
  const maxRight = stage!.x + stage!.width + 1;
  const violations: string[] = [];

  const visit = (node: LayoutTreeNode) => {
    if (!node.hidden && node.frame.width > 0) {
      const right = node.frame.x + node.frame.width;
      if (node.frame.x < minX || right > maxRight) {
        violations.push(
          `${node.type}(${node.testID ?? "anon"}): x=${node.frame.x.toFixed(1)}, w=${node.frame.width.toFixed(1)}, right=${right.toFixed(1)} outside [${minX.toFixed(1)}, ${maxRight.toFixed(1)}]`,
        );
      }
    }
    for (const child of node.children) visit(child);
  };

  visit(root!);
  expect(violations).toEqual([]);
}

async function captureShot(app: App, name: string): Promise<boolean> {
  try {
    const bytes = await app.screenshot(`${SHOT_PREFIX}${name}`);
    if (bytes && bytes.length > 0) {
      expect(bytes.length).toBeGreaterThan(1024);
      expect(bytes[0]).toBe(0x89);
      expect(bytes[1]).toBe(0x50);
      expect(bytes[2]).toBe(0x4e);
      expect(bytes[3]).toBe(0x47);
      return true;
    }
    return false;
  } catch (err) {
    const msg = String(err);
    if (
      msg.includes("UNSUPPORTED") ||
      msg.includes("headless") ||
      msg.includes("draws nothing") ||
      msg.includes("target")
    ) {
      return false;
    }
    throw err;
  }
}

const openFiles = () => open("./files-gui.harness.tsx", {
  width: 900,
  height: 680,
  platform: "linux",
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

test("GTK4 visual & interactive verification across Dark, Light, Narrow 220px, Large 1200, Context Menu/Search, and Error/Disconnect", async () => {
  const app = await openFiles();
  try {
    await app.waitFor("id:files-inspector", { timeout: 15_000 });
    await app.waitFor("id:files-tree-list", { timeout: 10_000 });

    // 1. Dark theme (312px width): expand folders (`src`, `src/extensions`, `中文资料`),
    //    verify file icons, Git badges/rollups, CJK, spaces, quotes, symlinks, broken symlink.
    await app.press("label:Folder src");
    await app.waitFor("label:File App.tsx", { timeout: 5_000 });
    await app.press("label:Folder extensions");
    await app.waitFor("label:File FilesInspector.tsx", { timeout: 5_000 });
    await app.press("label:Folder 中文资料");
    await app.waitFor("label:File 远程开发说明 2026.md", { timeout: 5_000 });
    await app.press("label:File FilesInspector.tsx");
    await app.waitFor("text:action:open:Local:/workspace/oh-my-ghostty/src/extensions/FilesInspector.tsx");
    assertNoHorizontalOverflow(app);
    await app.wait(250);
    await captureShot(app, "01-dark-standard.png");

    // 2. Light theme (same expanded layout): verify token contrast, borders, selection & badges.
    await app.press("id:gui-btn-light");
    await app.wait(300);
    assertNoHorizontalOverflow(app);
    await captureShot(app, "02-light-standard.png");

    // 3. Narrow panel (220px width, Dark theme + navigated-away breadcrumbs + long filename):
    //    verify clean truncation, toolbar fit, ZERO clipping/horizontal overflow.
    await app.press("id:gui-btn-dark");
    await app.press("id:gui-btn-w220");
    await app.wait(250);
    assertNoHorizontalOverflow(app);
    await captureShot(app, "03-narrow-220px.png");

    // Restore 312px for remaining scenarios.
    await app.press("id:gui-btn-w312");
    await app.wait(150);

    // 4. Large directory (1,200 entries), scrolled mid-list: verify virtualization & smooth rendering.
    await app.press("id:gui-btn-large");
    await app.waitFor("label:Folder shard-01", { timeout: 8_000 });
    expect(app.texts("id:files-footer-text")[0]).toContain("1,200 items");
    // Must virtualize — never mount all 1,200 rows.
    expect(app.count("role:treeitem")).toBeLessThan(120);
    await app.scroll("id:files-tree-list", 4200);
    await app.wait(250);
    assertNoHorizontalOverflow(app);
    await captureShot(app, "04-large-1200-scrolled.png");

    // 6. Context menu open & search/filter active (on Showcase tree):
    await app.press("id:gui-btn-showcase");
    await app.waitFor("label:File README.md", { timeout: 8_000 });
    await app.press("label:Folder src");
    await app.waitFor("label:File App.tsx", { timeout: 5_000 });
    await app.press("id:files-action-search");
    await app.type("id:files-search-input", "file");
    await app.waitFor("id:files-search-count", { timeout: 5_000 });
    await app.waitFor("label:File file2.ts", { timeout: 5_000 });
    await app.rightClick("label:File file2.ts");
    await app.waitFor("id:files-context-menu", { timeout: 5_000 });
    const menuText = app.texts("id:files-context-menu").join(" ");
    expect(menuText).toContain("Open File");
    expect(menuText).toContain("Insert Path into Terminal");
    expect(menuText.toLowerCase()).not.toContain("delete");
    assertNoHorizontalOverflow(app);
    await app.wait(250);
    await captureShot(app, "06-search-and-context-menu.png");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:files-context-menu"), { timeout: 5_000 });

    // 7a. Rapid target switching -> Remote transport-error state (no local fallback, stale search cleared).
    await app.press("id:gui-btn-rapid-switch");
    await app.waitFor("id:files-error-state", { timeout: 8_000 });
    expect(app.texts("id:files-error-state").join(" ")).toContain("Remote command failed");
    expect(app.shows("id:files-search-input")).toBe(false);
    expect(app.shows("label:File README.md")).toBe(false);
    assertNoHorizontalOverflow(app);
    await app.wait(250);
    await captureShot(app, "07a-remote-error-no-fallback.png");

    // 7b. Remote disconnected state (clear state UI, no local fallback).
    await app.press("id:gui-btn-disconnected");
    await app.waitFor("id:files-unavailable-state", { timeout: 8_000 });
    const discText = app.texts("id:files-unavailable-state").join(" ");
    expect(discText).toContain("Disconnected from omg-ssh-test");
    expect(discText).toContain("Local files are not shown");
    expect(app.shows("label:File README.md")).toBe(false);
    assertNoHorizontalOverflow(app);
    await app.wait(250);
    await captureShot(app, "07b-disconnected-state.png");
  } finally {
    app.dispose();
  }
}, 120_000);

cloudSshTest("Files Inspector browses and filters the isolated SSH repository", async () => {
  const app = await openFiles();
  try {
    await app.waitFor("id:files-inspector", { timeout: 15_000 });
    // Keep the real host badge, files and search checks separate from the portable UI.
    await app.press("id:gui-btn-real-ssh");
    await app.waitFor("text:ssh:ready", { timeout: 25_000 });
    await app.waitFor("id:files-host-badge", { timeout: 10_000 });
    expect(app.texts("id:files-host-badge").join(" ")).toContain("omg-ssh-test");
    await app.waitFor("label:Folder repos", { timeout: 10_000 });
    await app.press("label:Folder repos");
    await app.waitFor("label:Folder demo-repo", { timeout: 8_000 });
    await app.press("label:Folder demo-repo");
    await app.waitFor("label:File note.txt", { timeout: 8_000 });
    await app.waitFor("label:File README.md", { timeout: 8_000 });
    assertNoHorizontalOverflow(app);
    await app.wait(250);
    await captureShot(app, "05-real-remote-ssh.png");
    const treeY = app.layout("id:files-tree-container")!.y;
    await app.press("id:files-action-search");
    await app.waitFor("id:files-search-input");
    for (const key of "note") await app.keyboard.press(key);
    await app.waitFor("id:files-search-count");
    expect(app.texts("id:files-host-badge").join("")).toContain("omg-ssh-test");
    expect(app.layout("id:files-tree-container")!.y).toBe(treeY);
    await app.wait(240);
    await captureShot(app, "05a-remote-search.png");
    await app.keyboard.press("escape");
    await app.waitFor("id:files-action-search");
    await app.waitFor("label:File README.md");
    await app.press("id:gui-btn-showcase");
    await app.waitFor("text:ssh:closed", { timeout: 8000 });
    await app.waitFor("label:Folder src", { timeout: 8_000 });
  } finally { app.dispose(); }
}, 60000);
