// Headless NSH UI tests for OMG 1.0's Files Inspector (`src/extensions/files/*`).
//
// Run inside worktree:
//   omg-dev test-headless tests/files-inspector.test.tsx

import { describe, expect, open, test, type App, type LayoutTreeNode } from "nsh/test";
import { resolveEntryIcon } from "../src/extensions/files/icons";

const rexStub = {
  "nex-native": {
    "Nex.model": () => () => null,
    "Nex.status": () => () => null,
    "Nex.onEvent": () => () => {},
    "Nex.connect": async () => {},
    "Nex.version": "test",
  },
};

async function openHarness(colorScheme: "dark" | "light" = "dark"): Promise<App> {
  const app = await open("./files-inspector.harness.tsx", {
    width: 780,
    height: 700,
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
  await app.waitFor("id:files-inspector", { timeout: 15000 });
  await app.waitFor("id:files-tree-list", { timeout: 10000 });
  return app;
}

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

function assertNoHorizontalOverflow(app: App, stageTestID = "files-stage") {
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

describe("OMG 0.x Material Icon Theme resolution", () => {
  test("resolves distinct Material Icon Theme SVGs for folders, languages, configs, compound extensions, and dark/light contrast", () => {
    const file = (name: string, extra: Partial<{ isDirectory: boolean; isSymlink: boolean; symlinkTargetKind: "file" | "directory" | "broken" | null; isHidden: boolean }> = {}) => ({
      name,
      isDirectory: extra.isDirectory ?? false,
      isSymlink: extra.isSymlink ?? false,
      symlinkTargetKind: extra.symlinkTargetKind ?? null,
      isHidden: extra.isHidden ?? name.startsWith("."),
    });

    const ts = resolveEntryIcon(file("app.ts"));
    const tsx = resolveEntryIcon(file("FileRow.tsx"));
    const dts = resolveEntryIcon(file("types.d.ts"));
    const testTs = resolveEntryIcon(file("inbox.test.tsx"));
    const rs = resolveEntryIcon(file("main.rs"));
    const py = resolveEntryIcon(file("train.py"));
    const md = resolveEntryIcon(file("notes.md"));
    const readme = resolveEntryIcon(file("README.md"));
    const json = resolveEntryIcon(file("data.json"));
    const pkg = resolveEntryIcon(file("package.json"));
    const tomlDark = resolveEntryIcon(file("Cargo.toml"), false, false);
    const tomlLight = resolveEntryIcon(file("Cargo.toml"), false, true);
    const sh = resolveEntryIcon(file("deploy.sh"));
    const docker = resolveEntryIcon(file("Dockerfile"));
    const gitignore = resolveEntryIcon(file(".gitignore"));
    const png = resolveEntryIcon(file("logo.png"));
    const srcClosed = resolveEntryIcon(file("src", { isDirectory: true }), false);
    const srcOpen = resolveEntryIcon(file("src", { isDirectory: true }), true);
    const testsDir = resolveEntryIcon(file("tests", { isDirectory: true }), false);
    const gitDir = resolveEntryIcon(file(".git", { isDirectory: true }), false);
    const broken = resolveEntryIcon(file("broken.lnk", { isSymlink: true, symlinkTargetKind: "broken" }));

    expect(ts.materialKey).toBe("typescript");
    expect(tsx.materialKey).toBe("react_ts");
    expect(dts.materialKey).toBe("typescript-def");
    expect(testTs.materialKey).toBe("test-ts");
    expect(rs.materialKey).toBe("rust");
    expect(py.materialKey).toBe("python");
    expect(md.materialKey).toBe("markdown");
    expect(readme.materialKey).toBe("readme");
    expect(json.materialKey).toBe("json");
    expect(pkg.materialKey).toBe("nodejs");
    expect(sh.materialKey).toBe("console");
    expect(docker.materialKey).toBe("docker");
    expect(gitignore.materialKey).toBe("git");
    expect(png.materialKey).toBe("image");
    expect(srcClosed.materialKey).toBe("folder-src");
    expect(srcOpen.materialKey).toBe("folder-src-open");
    expect(testsDir.materialKey).toBe("folder-test");
    expect(gitDir.materialKey).toBe("folder-git");

    // All resolved entries produce valid SVG data URIs with distinct colors; broken symlink falls back to destructive glyph.
    for (const icon of [ts, tsx, dts, testTs, rs, py, md, readme, json, pkg, tomlDark, sh, docker, gitignore, png, srcClosed, srcOpen, testsDir, gitDir]) {
      expect(icon.svg?.startsWith("data:image/svg+xml,")).toBe(true);
    }
    expect(srcClosed.svg).not.toBe(srcOpen.svg);
    expect(tomlDark.svg).not.toBe(tomlLight.svg);
    expect(broken.svg).toBeUndefined();
    expect(broken.tone).toBe("destructive");
  });
});

describe("FilesInspector UI", () => {
  test("renders folders-first natural order, git badges, symlinks, CJK/quotes, expand/collapse & openFile", async () => {
    const app = await openHarness("dark");
    try {
      expect(app.texts("id:files-root-name")).toEqual(["project"]);
      expect(app.shows("id:files-host-badge")).toBe(false);

      // Folders first, natural sort: docs, link-dir, locked, src, then files:
      // broken.lnk, file2.ts, file10.ts, hello 'world' 1.txt, latest.log, README.md, 中文说明.md
      const rowTexts = app.texts();
      const idxDocs = rowTexts.indexOf("docs");
      const idxSrc = rowTexts.indexOf("src");
      const idxFile2 = rowTexts.indexOf("file2.ts");
      const idxFile10 = rowTexts.indexOf("file10.ts");
      expect(idxDocs).toBeGreaterThanOrEqual(0);
      expect(idxSrc).toBeGreaterThan(idxDocs);
      expect(idxFile2).toBeGreaterThan(idxSrc);
      expect(idxFile10).toBeGreaterThan(idxFile2);
      expect(rowTexts).toContain("中文说明.md");
      expect(rowTexts).toContain("hello 'world' 1.txt");
      expect(rowTexts).toContain("broken.lnk");
      // Hidden dotfiles excluded by default
      expect(rowTexts).not.toContain(".env");
      expect(rowTexts).not.toContain(".git");

      // Git status badges & folder dirty rollup dot
      expect(rowTexts).toContain("M");
      expect(rowTexts).toContain("A");
      expect(rowTexts).toContain("U");
      expect(app.shows("id:files-row-git-rollup-3")).toBe(true); // src/ has modified + conflicted children

      // Single-click folder expands lazily and reveals children
      await app.press("label:Folder src");
      await app.waitFor("label:File app.tsx");
      await app.waitFor("label:File utils.ts");
      expect(app.texts()).toContain("!");

      // Single-click file calls onOpenFile with target & raw absolute path
      await app.press("label:File hello 'world' 1.txt");
      await app.waitFor("text:open:Local:/work/project/hello 'world' 1.txt");

      await app.press("label:File 中文说明.md");
      await app.waitFor("text:open:Local:/work/project/中文说明.md");

      // Single-click expanded folder collapses it
      await app.press("label:Folder src");
      await app.waitUntil(() => !app.shows("label:File app.tsx"), { timeout: 5000 });
    } finally {
      app.dispose();
    }
  }, 30000);

  test("toolbar controls: hidden toggle, parent navigation + return to cwd, collapse all, refresh & close", async () => {
    const app = await openHarness("dark");
    try {
      // Toggle hidden files on -> reveals .env, .git, .gitignore
      await app.press("id:files-action-hidden");
      await app.waitFor("label:File .env");
      expect(app.shows("label:Folder .git")).toBe(true);

      // Toggle hidden files off
      await app.press("id:files-action-hidden");
      await app.waitUntil(() => !app.shows("label:File .env"), { timeout: 5000 });

      // Expand folder then Collapse All via More menu
      await app.press("label:Folder docs");
      await app.waitFor("label:File guide.md");
      await app.press("id:files-action-more");
      await app.chooseMenuItem("Collapse All Folders");
      await app.waitUntil(() => !app.shows("label:File guide.md"), { timeout: 5000 });

      // Navigate to parent directory via More menu -> shows breadcrumb strip + Return to cwd
      await app.press("id:files-action-more");
      await app.chooseMenuItem("Parent Directory (..)");
      await app.waitUntil(() => app.texts("id:files-root-name")[0] === "work", { timeout: 5000 });
      expect(app.shows("id:files-nav-context")).toBe(true);
      expect(app.shows("id:files-return-cwd")).toBe(true);
      expect(app.shows("label:Folder other-repo")).toBe(true);

      // One-click Return to cwd returns straight back to /work/project
      await app.press("id:files-return-cwd");
      await app.waitUntil(() => app.texts("id:files-root-name")[0] === "project", { timeout: 5000 });
      expect(app.shows("id:files-nav-context")).toBe(false);

      // Refresh keeps layout stable
      const titleBefore = app.layout("id:files-root-name")!;
      await app.press("id:files-action-refresh");
      await app.wait(100);
      const titleAfter = app.layout("id:files-root-name")!;
      expect(Math.abs(titleAfter.x - titleBefore.x)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(titleAfter.y - titleBefore.y)).toBeLessThanOrEqual(0.5);

      // Close button invokes onClose
      await app.press("id:files-action-close");
      await app.waitFor("text:close:1");
    } finally {
      app.dispose();
    }
  }, 30000);

  test("right-click context menu offers strictly read-only actions and wires copy & insertPath", async () => {
    const app = await openHarness("dark");
    try {
      // Right-click a file at standard 310px width -> menu is wide enough for all 5 labels
      await app.rightClick("label:File README.md");
      await app.waitFor("id:files-context-menu");
      expect(app.layout("id:files-context-menu")!.width).toBeGreaterThanOrEqual(236);
      const fileMenuTexts = app.texts("id:files-context-menu >> role:menuitem");
      expect(fileMenuTexts).toEqual([
        "Open File",
        "Copy Path",
        "Copy Relative Path",
        "Copy Name",
        "Insert Path into Terminal",
      ]);
      // Strictly read-only v1: no delete, rename, or move items
      const joined = fileMenuTexts.join(" ").toLowerCase();
      expect(joined).not.toContain("delete");
      expect(joined).not.toContain("rename");
      expect(joined).not.toContain("move");

      // Copy Path
      await app.press("id:files-menu-copy-path");
      await app.waitUntil(() => !app.shows("id:files-context-menu"), { timeout: 5000 });
      await app.waitFor("text:clip:/work/project/README.md");

      // Copy Relative Path on nested file
      await app.press("label:Folder src");
      await app.waitFor("label:File app.tsx");
      await app.rightClick("label:File app.tsx");
      await app.waitFor("id:files-context-menu");
      await app.press("id:files-menu-copy-relative");
      await app.waitFor("text:clip:src/app.tsx");

      // Copy Name
      await app.rightClick("label:File app.tsx");
      await app.waitFor("id:files-context-menu");
      await app.press("id:files-menu-copy-name");
      await app.waitFor("text:clip:app.tsx");

      // Insert Path into Terminal
      await app.rightClick("label:File hello 'world' 1.txt");
      await app.waitFor("id:files-context-menu");
      await app.press("id:files-menu-insert-path");
      await app.waitFor("text:insert:Local:/work/project/hello 'world' 1.txt");

      // Right-click an expanded folder offers Collapse (not Open File)
      await app.rightClick("label:Folder src");
      await app.waitFor("id:files-context-menu");
      expect(app.texts("id:files-context-menu >> role:menuitem")[0]).toBe("Collapse");
      await app.press("id:files-menu-toggle");
      await app.waitUntil(() => !app.shows("label:File app.tsx"), { timeout: 5000 });

      // Escape dismisses open context menu
      await app.rightClick("label:Folder docs");
      await app.waitFor("id:files-context-menu");
      await app.keyboard.press("escape");
      await app.waitUntil(() => !app.shows("id:files-context-menu"), { timeout: 5000 });
    } finally {
      app.dispose();
    }
  }, 30000);

  test("filename filter, match count/jump, and bounded depth<=2 shallow locate", async () => {
    const app = await openHarness("dark");
    try {
      expect(app.count("id:files-search-input")).toBe(0);
      await app.press("id:files-action-search");
      await app.type("id:files-search-input", "file");
      await app.waitFor("id:files-search-count");
      expect(app.texts("id:files-search-count")[0]).toBe("2");
      expect(app.shows("label:File file2.ts")).toBe(true);
      expect(app.shows("label:File file10.ts")).toBe(true);
      expect(app.shows("label:File README.md")).toBe(false);

      // Jump to first then second match
      await app.press("id:files-search-next");
      await app.waitUntil(() => app.texts("id:files-search-count")[0] === "1/2", { timeout: 5000 });
      await app.press("id:files-search-next");
      await app.waitUntil(() => app.texts("id:files-search-count")[0] === "2/2", { timeout: 5000 });

      // Clear search
      await app.press("id:files-search-clear");
      await app.waitFor("label:File README.md");

      // Query with 0 loaded matches -> shows empty matches state + Search subfolders button
      await app.type("id:files-search-input", "deep-helper");
      await app.waitFor("id:files-no-matches-state");
      await app.press("id:files-empty-locate-shallow");
      await app.waitFor("id:files-shallow-panel");
      await app.waitFor("id:files-shallow-result-0");
      expect(app.texts("id:files-shallow-panel").join(" ")).toContain("deep-helper.ts");

      // Clicking a shallow match reveals and opens it
      await app.press("id:files-shallow-result-0");
      await app.waitFor("text:open:Local:/work/project/src/nested/deep-helper.ts");
      await app.waitFor("label:File deep-helper.ts");
    } finally {
      app.dispose();
    }
  }, 30000);

  test("a subfolder search cannot open an old result on a different host", async () => {
    const app = await openHarness("dark");
    try {
      await app.press("id:btn-toggle-delay");
      await app.press("id:files-action-search");
      await app.type("id:files-search-input", "deep-helper");
      await app.press("id:files-search-locate");
      await app.waitFor("id:files-shallow-result-0");
      await app.press("id:files-shallow-result-0");
      await app.waitFor("text:Listing paused");
      await app.press("id:btn-remote");
      await app.waitFor("label:File deploy.sh");
      await app.press("id:btn-toggle-delay");
      await app.waitFor("text:SlowExpand");
      await app.wait(0);
      expect(app.texts("id:telemetry-open")).toEqual(["open:none"]);
      expect(app.count("id:files-search-input")).toBe(0);
      expect(app.shows("label:File deep-helper.ts")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  for (const mode of ["dark", "light"] as const) {
    test("the selected folder remains distinct from hover after focus leaves in " + mode, async () => {
      const app = await openHarness(mode);
      try {
        await app.press("label:Folder src");
        await app.waitFor("label:Folder nested");
        const selected = () => app.viewStyle("label:Folder src")!.backgroundColor;
        const before = selected();
        await app.type("id:external-terminal-input", "x");
        await app.hover("label:Folder docs");
        expect(app.accessibility("label:Folder src")?.selected).toBe(true);
        expect(app.accessibility("label:Folder docs")?.selected).toBe(false);
        expect(selected()).toBe(before);
        expect(selected()).not.toBe(app.viewStyle("label:Folder docs")!.backgroundColor);
      } finally { app.dispose(); }
    });
  }

  test("keyboard navigation when focused (Up/Down/Right/Left/Enter/Home/End/slash/Esc) and terminal isolation", async () => {
    const app = await openHarness("dark");
    try {
      // Focus the panel by clicking the first folder (docs expands) then collapse via Left
      await app.press("label:Folder docs");
      await app.waitFor("label:File guide.md");

      // Left collapses expanded folder
      await app.keyboard.press("left");
      await app.waitUntil(() => !app.shows("label:File guide.md"), { timeout: 5000 });

      // Right expands collapsed folder, second Right moves to first child (design-spec.md)
      await app.keyboard.press("right");
      await app.waitFor("label:File design-spec.md");
      await app.keyboard.press("right");
      await app.waitUntil(
        () => app.accessibility("label:File design-spec.md")?.selected === true,
        { timeout: 5000 },
      );

      // Enter opens selected file
      await app.keyboard.press("enter");
      await app.waitFor("text:open:Local:/work/project/docs/design-spec.md");

      // Left from child moves back to parent folder (docs)
      await app.keyboard.press("left");
      await app.waitUntil(
        () => app.accessibility("label:Folder docs")?.selected === true,
        { timeout: 5000 },
      );

      // End jumps to last visible row (中文说明.md), Home jumps back to docs
      await app.keyboard.press("end");
      await app.waitUntil(
        () => app.accessibility("label:File 中文说明.md")?.selected === true,
        { timeout: 5000 },
      );
      await app.keyboard.press("home");
      await app.waitUntil(
        () => app.accessibility("label:Folder docs")?.selected === true,
        { timeout: 5000 },
      );

      // Slash focuses search input, Escape clears and returns focus
      await app.keyboard.press("/");
      for (const ch of "readme") await app.keyboard.press(ch);
      await app.waitUntil(() => app.value("id:files-search-input") === "readme", { timeout: 5000 });
      await app.keyboard.press("escape");
      await app.waitFor("id:files-action-search");
      expect(app.count("id:files-search-input")).toBe(0);
      await app.keyboard.press("cmd+f");
      await app.waitFor("id:files-search-input");
      await app.keyboard.press("escape");
      await app.waitFor("id:files-action-search");

      // Focus external terminal input: typing '/' and 'down' must NOT hijack terminal input
      await app.type("id:external-terminal-input", "ls /tmp");
      expect(app.value("id:external-terminal-input")).toBe("ls /tmp");
      expect(app.count("id:files-search-input")).toBe(0);
    } finally {
      app.dispose();
    }
  }, 30000);

  test("virtualizes 1,200-entry directory smoothly and auto-scrolls End/Home", async () => {
    const app = await openHarness("dark");
    try {
      await app.press("id:btn-large");
      await app.waitFor("label:File item-1.txt");
      expect(app.texts("id:files-root-count")[0]).toContain("1,200");

      // Virtualized List must NOT mount all 1,200 rows at once
      const mountedCount = app.count("role:treeitem");
      expect(mountedCount).toBeGreaterThan(5);
      expect(mountedCount).toBeLessThan(120);

      // Focus tree and jump to End -> item-1200.txt becomes visible
      await app.press("label:File item-1.txt");
      await app.keyboard.press("end");
      await app.waitFor("label:File item-1200.txt", { timeout: 5000 });

      // Jump back to Home -> item-1.txt returns into view
      await app.keyboard.press("home");
      await app.waitFor("label:File item-1.txt", { timeout: 5000 });
    } finally {
      app.dispose();
    }
  }, 30000);

  test("handles empty, hidden-only, per-dir & root permission errors, remote SSH & disconnected states with zero local fallback", async () => {
    const app = await openHarness("dark");
    try {
      // Per-directory permission error inside expanded folder
      await app.press("label:Folder locked");
      await app.waitFor("text:Permission denied: /work/project/locked");

      // Empty directory
      await app.press("id:btn-empty");
      await app.waitFor("id:files-empty-state");
      expect(app.texts("id:files-empty-state").join(" ")).toContain("Empty directory");

      // Hidden-only directory offers one-click Show hidden files
      await app.press("id:btn-hidden-only");
      await app.waitFor("id:files-empty-show-hidden");
      await app.press("id:files-empty-show-hidden");
      await app.waitFor("label:File .secret-config");

      // Root permission error
      await app.press("id:btn-root-error");
      await app.waitFor("id:files-error-state");
      expect(app.texts("id:files-error-state").join(" ")).toContain("Permission denied");
      expect(app.shows("id:files-error-retry")).toBe(true);

      // Switch to Remote SSH pane -> shows connected SSH badge & remote files (no local files)
      await app.press("id:btn-remote");
      await app.waitFor("label:File deploy.sh");
      expect(app.shows("id:files-host-badge")).toBe(true);
      expect(app.texts("id:files-host-badge").join(" ")).toContain("prod-gpu-01");
      const connectedBadgeBg = app.viewStyle("id:files-host-badge")!.backgroundColor;
      expect(app.shows("label:File README.md")).toBe(false);

      await app.press("label:File deploy.sh");
      await app.waitFor("text:open:prod-gpu-01:/srv/remote-app/deploy.sh");

      // Remote disconnected -> clears remote rows, switches wide host badge to error style, never falls back to local files
      await app.press("id:btn-disconnected");
      await app.waitFor("id:files-unavailable-state");
      expect(app.viewStyle("id:files-host-badge")!.backgroundColor).not.toBe(connectedBadgeBg);
      expect(app.texts("id:files-unavailable-state").join(" ")).toContain("Disconnected from prod-gpu-01");
      expect(app.shows("label:File deploy.sh")).toBe(false);
      expect(app.shows("label:File README.md")).toBe(false);

      // Transition to reconnecting updates unavailable state reactively
      await app.press("id:btn-reconnecting");
      await app.waitUntil(
        () => app.texts("id:files-unavailable-state").join(" ").includes("Reconnecting to prod-gpu-01"),
        { timeout: 5000 },
      );

      // Transition to unmanaged remote
      await app.press("id:btn-unmanaged");
      await app.waitUntil(
        () => app.texts("id:files-unavailable-state").join(" ").includes("Unmanaged SSH host"),
        { timeout: 5000 },
      );
      expect(app.shows("id:files-open-remote-hosts")).toBe(true);
    } finally {
      app.dispose();
    }
  }, 30000);

  test("narrow 220px layout, Dark/Light themes, and clean unmount disposal", async () => {
    const app = await openHarness("dark");
    try {
      const darkHeaderColor = app.spanStyle("id:files-root-name >> text:project").color;

      // Narrow 220px with local tree + breadcrumbs + search + context menu -> ZERO overflow
      await app.press("id:btn-width-220");
      await app.wait(50);
      assertNoHorizontalOverflow(app);

      const y = app.layout("id:files-tree-container")!.y;
      const tools = app.layout("id:files-tools")!;
      await app.press("id:files-action-search");
      expect(app.layout("id:files-search-bar")!.width).toBe(tools.width);
      expect(app.layout("id:files-tree-container")!.y).toBe(y);
      const fieldWidth = app.layout("id:files-search-input")!.width;
      expect(fieldWidth).toBeGreaterThan(116);
      await app.type("id:files-search-input", "file");
      await app.waitFor("id:files-search-next");
      expect(app.layout("id:files-search-input")!.width).toBe(fieldWidth);
      expect(app.layout("id:files-row-label-0")!.width).toBe(app.layout("id:files-row-label-1")!.width);
      assertNoHorizontalOverflow(app);
      expect(app.layout("id:files-tree-container")!.y).toBe(y);
      await app.press("id:files-search-clear");
      expect(app.value("id:files-search-input")).toBe("");
      await app.press("id:files-search-close");
      expect(app.layout("id:files-tree-container")!.y).toBe(y);
      await app.press("id:files-action-more");
      await app.chooseMenuItem("Parent Directory (..)");
      await app.waitFor("id:files-nav-context");
      assertNoHorizontalOverflow(app);

      await app.press("id:files-return-cwd");
      await app.waitUntil(() => !app.shows("id:files-nav-context"), { timeout: 5000 });

      await app.rightClick("label:File README.md");
      await app.waitFor("id:files-context-menu");
      assertNoHorizontalOverflow(app);
      await app.keyboard.press("escape");

      // Narrow 220px on Remote SSH -> host badge moves cleanly to strip with ZERO overflow
      await app.press("id:btn-remote");
      await app.waitFor("label:File deploy.sh");
      assertNoHorizontalOverflow(app);

      // Light theme updates semantic token colors cleanly
      await app.press("id:btn-theme-light");
      await app.waitUntil(
        () => app.spanStyle("id:files-root-name >> text:remote-app").color !== darkHeaderColor,
        { timeout: 5000 },
      );
      assertNoHorizontalOverflow(app);

      // Unmount disposes controller and drops every adapter listener to 0
      await app.press("id:btn-check-listeners");
      await app.waitUntil(
        () => app.texts("id:telemetry-listeners")[0] !== "listeners:0/0/0",
        { timeout: 5000 },
      );
      await app.press("id:btn-toggle-mount");
      await app.waitUntil(() => app.count("id:files-inspector") === 0, { timeout: 5000 });
      await app.waitFor("text:listeners:0/0/0");
    } finally {
      app.dispose();
    }
  }, 30000);
});
