// Run via scripts/cloud/test-forge.sh. A real terminal and git remotes, fixture CLI.
import { expect, open, test } from "nsh/test";

for (const language of ["zh-CN", "en"]) test("forge list, preview, diff, focus and host changes in " + language, async () => {
  const zh = language === "zh-CN";
  const app = await open("../../App.tsx", {
    width: 1240, height: 780,
    storage: { "nex.settings.v1": JSON.stringify({
      language, revision: 9, onboarded: true, askFullDiskAccess: false, animationStyle: "off",
      colorScheme: zh ? "dark" : "light", interfaceStyle: "classic", keymap: "default", toolbarLayout: "above",
      inspectorWidth: zh ? 396 : 348, forgeEnabled: true, forgeGitlabHosts: "no-login.example", linkHandling: "alwaysOpen",
    }) },
  });
  const shot = async (name: string) => {
    await app.wait(220);
    const bytes = await app.screenshot(".nsh/forge/" + language + "-" + name + ".png");
    expect(bytes.length).toBeGreaterThan(1024);
  };
  const has = (id: string) => app.waitFor("id:" + id, { timeout: 12000 });
  const press = (id: string) => app.press("id:" + id);
  const fit = (id: string) => expect(app.layout("id:" + id)?.clipped).toBe(false);
  const checkDetail = () => {
    const editor = app.layout("id:extension-editor")!;
    const bar = app.layout("id:forge-detail-toolbar")!;
    const doc = app.layout("id:forge-document")!;
    expect(bar.width).toBeGreaterThan(editor.width - 6);
    expect(doc.width).toBeGreaterThan(editor.width - 6);
    expect(doc.y).toBeGreaterThan(bar.y + bar.height - 2);
    fit("forge-detail-close-btn");
  };
  try {
    await has("pane-terminal");
    await app.wait(350);
    await app.type("id:pane-terminal", 'cd "${OMG_FORGE_FIXTURE:?}/forge-demo" && clear');
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:pane-title").join(" ").includes("forge-demo"), { timeout: 12000 });
    await shot("before");
    await press("git-toggle");
    await has("inspector-tabs-forge");
    await press("inspector-tabs-forge");
    await has("forge-pr-185");
    expect(app.texts("id:forge-title").join("")).toBe("orbit/labs/terminal");
    if (app.shows("id:forge-filter-conflict")) {
      await press("forge-filter-conflict");
    } else {
      await press("forge-filter-menu");
      await app.chooseMenuItem(zh ? "冲突 1" : "Conflict 1");
    }
    // AppKit dismisses the native menu before the list applies its new rows.
    await app.waitUntil(() => app.count("id:forge-pr-185") === 0 && app.shows("id:forge-pr-183"));
    if (app.shows("id:forge-filter-all")) await press("forge-filter-all");
    else {
      await press("forge-filter-menu");
      await app.chooseMenuItem(zh ? "全部 5" : "All 5");
    }
    await has("forge-pr-185");
    await press("forge-scope");
    await app.chooseMenuItem(zh ? "已关闭" : "Closed");
    await has("forge-empty");
    await press("forge-scope");
    await app.chooseMenuItem(zh ? "已合并" : "Merged");
    await has("forge-pr-188");
    await press("forge-scope");
    await app.chooseMenuItem(zh ? "所有状态" : "All states");
    await has("forge-pr-185");
    await press("forge-scope");
    await app.chooseMenuItem(zh ? "进行中" : "Open");
    await app.waitUntil(() => app.texts("id:forge-scope").join("") === (zh ? "进行中" : "Open"));
    await has("forge-pr-185");
    await press("forge-refresh");
    await has("forge-pr-183");
    await press("forge-pr-183");
    await press("forge-pr-185");
    await has("forge-body");
    await app.wait(760);
    expect(app.texts("id:forge-heading").join("")).toContain("Restore keyboard focus");
    expect(app.texts("id:forge-status").join("")).toBe(zh ? "可合并" : "Ready");
    expect(app.count("id:pane-terminal")).toBe(1);
    expect(app.texts("id:forge-checks").join(" ")).toContain(zh ? "CI 通过" : "CI passed");
    for (const id of ["forge-remote", "forge-kind", "forge-scope", "forge-heading", "forge-sections-changes", "forge-copy", "forge-detail-close-btn"]) fit(id);
    checkDetail();
    const baseWidth = app.layout("id:forge-base")!.width;
    await press("forge-pr-185");
    await has("forge-thread");
    expect(app.count("id:forge-comment")).toBe(2);
    expect(app.texts("id:forge-comment-location").join(" ")).toContain("src/view.ts:42");
    expect(app.texts("id:forge-thread").join("")).not.toContain("PRIVATE_");
    await shot("overview");
    await press("forge-sections-changes");
    await has("forge-diff");
    await shot("diff");
    await app.keyboard.press("escape");
    await has("forge-body");
    await press("forge-copy");
    await app.waitUntil(() => app.clipboard() === "https://gitlab.com/orbit/labs/terminal/-/merge_requests/185");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:forge-detail") === 0);
    await app.wait(200);
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await has("forge-heading");
    expect(app.texts("id:forge-heading").join("")).toContain("Keep local");
    await app.keyboard.press("escape");
    // Long source branches must leave a short target branch fully readable.
    await press("forge-pr-179");
    await has("forge-body");
    fit("forge-base");
    expect(app.layout("id:forge-base")!.width).toBeGreaterThan(baseWidth - 1);
    await app.keyboard.press("escape");
    await press("forge-kind-issue");
    await has("forge-issue-64");
    await press("forge-find");
    await has("forge-search");
    for (const key of "key") await app.keyboard.press(key);
    await app.keyboard.press(app.count("id:window-controls") ? "ctrl+shift+p" : "cmd+shift+p");
    await has("palette-input");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:palette-input"));
    for (const key of "board") await app.keyboard.press(key);
    expect(app.value("id:forge-search")).toBe("keyboard");
    await app.waitUntil(() => app.count("id:forge-issue-62") === 0);
    await app.keyboard.press("enter");
    await has("forge-body");
    await has("forge-thread");
    expect(app.count("id:forge-sections-changes")).toBe(0);
    expect(app.texts("id:forge-assignees").join("")).toContain("@kai");
    await shot("issue");
    await app.setViewport(520, 320);
    await app.waitUntil(() => !app.shows("id:inspector"));
    checkDetail();
    await shot("compact");
    await app.keyboard.press("escape");
    await has("forge-search");
    expect(app.value("id:forge-search")).toBe("keyboard");
    await shot("compact-list");
    await app.keyboard.press("x");
    expect(app.value("id:forge-search")).toBe("keyboardx");
    await app.keyboard.press("backspace");
    expect(app.value("id:forge-search")).toBe("keyboard");
    await app.setViewport(1240, 780);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:forge-search"));
    // Re-open issue #64 (from disk cache) and confirm switching to PRs keeps the detail visible.
    await press("forge-issue-64");
    await has("forge-body");
    await press("forge-kind-pr");
    await has("forge-pr-185");
    expect(app.count("id:forge-detail")).toBe(1);
    expect(app.texts("id:forge-heading").join("")).toContain("Keyboard focus leaves search");
    // Switching to another remote closes the previous repo's detail view.
    await press("forge-remote");
    await app.chooseMenuItem("mirror · no-login.example/team/terminal");
    await has("forge-error");
    expect(app.count("id:forge-detail")).toBe(0);
    expect(app.texts("id:forge-error").join(" ")).toContain("glab auth login --hostname no-login.example");
    expect(app.texts("id:forge-error").join(" ")).not.toContain("PRIVATE_");
    await press("forge-remote");
    await app.chooseMenuItem("upstream · github.com/orbit/terminal");
    await app.waitUntil(() => app.texts("id:forge-title").join("") === "orbit/terminal");
    await has("forge-pr-185");
    await press("forge-pr-185");
    await has("forge-body");
    await has("forge-thread");
    expect(app.texts("id:forge-heading").join("")).toContain("Preserve focus");
    expect(app.texts("id:forge-thread").join(" ")).toContain("Confirmed on macOS");
    await app.setViewport(920, 610);
    await app.wait(220);
    fit("forge-sections-changes");
    fit("forge-detail-close-btn");
    await app.setViewport(1240, 780);
    await press("inspector-tabs-files");
    await has("files-inspector");
    expect(app.count("id:forge-detail")).toBe(0);
    expect(app.count("id:pane-terminal")).toBe(1);
  } catch (error) {
    await shot("failure");
    throw error;
  } finally { app.dispose(); }
}, 90000);
