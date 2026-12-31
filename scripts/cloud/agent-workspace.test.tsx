// Native GTK/AppKit regression: open a file above an existing Agent pane,
// replace it from Files and close it without losing the draft or terminal.
import { expect, open, test } from "nsh/test";
import { agentSettings } from "../../tests/agent-sessions.fixture";

test("sidebar actions and adaptive file previews share the active pane's title strip", async () => {
  const app = await open("../../App.tsx", {
    width: 1230, height: 765,
    storage: agentSettings({ toolbarLayout: "left", sidebarVisible: true, inspectorWidth: 308,
      sshFavorites: ["omg-ssh-test"], paneStyle: "comfortable", colorScheme: "light", interfaceStyle: "classic",
      playSounds: false, systemNotifications: false, animationStyle: "off" }),
  });
  const terminal = "id:pane-terminal";
  const input = "id:agent-input";
  const editor = "id:extension-editor";
  const viewer = "id:code-viewer-editor";
  const shot = async (name: string) => {
    await app.wait(160);
    await app.screenshot(".nsh/workspace-" + name + ".png");
  };
  try {
    await app.waitFor(terminal, { timeout: 20000 });
    const mac = !app.count("id:window-controls");
    const close = mac ? "cmd+w" : "ctrl+shift+w";
    await app.waitFor("id:sidebar-host-local");
    await app.hover("id:sidebar-host-local");
    await app.waitFor("id:sidebar-host-local-new");
    await app.hover("id:sidebar-host-local-new");
    await shot("host");
    await app.hover("id:sidebar-session-0");
    await app.waitFor("id:sidebar-session-new-0");
    await app.hover("id:sidebar-session-0-fold");
    await shot("workspace");
    await app.press("id:sidebar-session-0-fold");
    await app.waitUntil(() => !app.count("id:sidebar-tab-0"));
    await app.press("id:sidebar-session-0-fold");
    await app.waitFor("id:sidebar-tab-0");
    await app.hover("id:sidebar-tab-0");
    await app.waitFor("id:sidebar-tab-close-0");
    await app.hover("id:sidebar-tab-close-0");
    await shot("close");
    await app.type(terminal, 'cd "$(mktemp -d "${NEX_HOME:?}/preview.XXXXXX")" && printf "First document\\n" >one.md && printf "Second document\\n" >two.md');
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:pane-title").join("").includes("preview."));
    await app.press("id:agent-sessions-toggle");
    await app.waitFor("id:agent-model-chip");
    await app.type(input, "Keep this draft");
    await app.press("id:git-toggle");
    await app.waitFor("id:inspector-tabs-files");
    await app.press("id:inspector-tabs-files");
    await app.waitFor("label:File one.md", { timeout: 10000 });
    await app.press("label:File one.md");
    await app.waitFor(viewer);
    await app.waitUntil(() => app.texts(viewer).join(" ").includes("First document"));
    await shot("wide");
    const area = app.layout("id:inspector-content")!;
    const bounds = app.layout(editor)!;
    expect(bounds.y).toBe(area.y);
    expect(bounds.width).toBe(area.width);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(app.layout("id:inspector")!.x + 1);
    await app.press("label:File two.md");
    await app.waitUntil(() => app.texts(viewer).join(" ").includes("Second document"));
    expect(app.count(editor)).toBe(1);
    await app.setViewport(680, 420);
    await app.waitUntil(() => !app.shows("id:inspector"));
    await shot("narrow");
    expect(app.layout("id:code-viewer-close-btn")!.clipped).toBe(false);
    await app.keyboard.press(close);
    await app.waitUntil(() => !app.count(editor));
    await app.waitFor("id:inspector");
    await app.setViewport(1230, 765);
    await app.waitFor(input);
    expect(app.value(input)).toBe("Keep this draft");
    await app.press("label:File one.md");
    await app.waitFor(viewer);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count(editor));
    expect(app.value(input)).toBe("Keep this draft");
    await app.keyboard.press(close);
    await app.waitFor(terminal);
    expect(app.texts("id:pane-title").join(" ")).not.toContain("Custom");
    await app.press("id:agent-sessions-toggle");
    await app.waitFor(input);
    expect(app.value(input)).toBe("Keep this draft");
  } catch (error) {
    await shot("failure");
    throw error;
  } finally { app.dispose(); }
}, 60000);

test("Chinese Agent tab keeps its title and draft after closing the picker and pressing Escape", async () => {
  const app = await open("../../App.tsx", {
    width: 1120, height: 730,
    storage: agentSettings({ language: "zh-CN", toolbarLayout: "above", agentPermissionMode: undefined,
      colorScheme: "light", animationStyle: "off", systemNotifications: false, playSounds: false }),
  });
  const text = (id: string) => app.texts("id:" + id).join(" ");
  const shot = async (name: string) => {
    await app.wait(180);
    await app.screenshot(".nsh/workspace-zh-" + name + ".png");
  };
  const input = "id:agent-input";
  const picker = "id:agent-model-picker";
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    const close = app.count("id:window-controls") ? "ctrl+shift+w" : "cmd+w";
    await app.press("id:toolbar-new-tab-shell");
    await app.chooseMenuItem("新建智能体（Custom）");
    await app.waitFor("id:agent-model-chip");
    expect(text("tab-1")).toContain("Custom");
    expect(text("tab-1")).not.toContain("智能体");
    expect(text("agent-welcome")).toBe("Custom");
    expect(text("agent-session-permissions")).toContain("Sandbox");
    expect(text("agent-mode-chip")).toContain("工作模式 · Ask");
    await app.hover("id:agent-welcome");
    await shot("welcome");
    for (const key of ["escape", close]) {
      await app.press("id:agent-model-chip");
      await app.waitFor("id:agent-model-search");
      await app.wait(400);
      expect(app.shows(picker)).toBe(true);
      await app.type("id:agent-model-search", "opus");
      await app.waitUntil(() => text("agent-model-option-0").includes("Opus"));
      await app.keyboard.press(key);
      await app.waitUntil(() => !app.count(picker));
      expect(app.shows(input)).toBe(true);
    }
    await app.press("id:agent-model-chip");
    await app.waitFor("id:agent-effort-options");
    await shot("models");
    await app.press("id:agent-model-option-1");
    await app.waitUntil(() => text("agent-model-chip").includes("Opus"));
    await app.type(input, "/");
    await app.waitFor("id:agent-command-review");
    expect(text("agent-command-model")).toContain("选择模型和思考强度");
    await app.hover("id:agent-command-mode");
    await app.wait(750);
    expect(app.accessibility("id:agent-command-review")?.label).toContain("[path]");
    await shot("slash");
    await app.keyboard.press("escape");
    await app.clear(input);
    await app.type(input, "approve");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-context-tip");
    expect(text("agent-transcript")).toContain("No changes made.");
    expect(app.accessibility("id:agent-context-tip")?.label).toContain("4%");
    expect(text("agent-context-pct")).toBe("4%");
    expect(app.layout("id:agent-context-tip")!.y).toBe(app.layout("id:agent-session-permissions")!.y);
    await app.hover("id:agent-context-tip");
    await app.wait(750);
    await shot("context");
    const permissions = "id:agent-session-permissions";
    await app.press(permissions);
    await app.waitFor("id:agent-permission-choice-yolo");
    expect(app.count("id:settings-window")).toBe(0);
    expect(text("agent-permission-picker")).toContain("本次会话权限");
    await app.hover("id:agent-context-tip");
    await shot("permissions");
    await app.keyboard.press("end");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count("id:agent-permission-picker"));
    expect(text("agent-session-permissions")).toBe("Sandbox");
    await app.press(permissions);
    await app.waitFor("id:agent-permission-choice-auto");
    await app.press("id:agent-permission-choice-auto");
    await app.waitUntil(() => text("agent-session-permissions") === "Auto");
    await app.keyboard.press("x");
    expect(app.value(input)).toBe("x");
    await app.clear(input);
    await app.type(input, "保留草稿");
    await app.keyboard.press("escape");
    await app.wait(150);
    expect(app.shows(input)).toBe(true);
    expect(app.value(input)).toBe("保留草稿");
    expect(text("tab-1")).toContain("Review the retry policy");
    expect(app.count("id:tab-1 >> id:pane-mark-agent")).toBe(1);
    await shot("agent-open");
    await app.keyboard.press(close);
    await app.waitFor("id:confirm-close");
    await app.press("id:confirm-close-action");
    await app.waitUntil(() => !app.count("id:tab-1"));
    await app.waitFor("id:pane-terminal");
  } catch (error) {
    await shot("failure");
    throw error;
  } finally { app.dispose(); }
}, 60000);

test("Chinese CLI notification reveals its terminal while the Agent approval stays pending", async () => {
  const app = await open("../../App.tsx", {
    width: 1140, height: 726,
    storage: agentSettings({ language: "zh-CN", colorScheme: "dark", playSounds: false,
      systemNotifications: false, animationStyle: "off" }),
  });
  const pty = "id:pane-terminal";
  const reports = () => app.texts("id:activity-popover").join(" ");
  try {
    await app.waitFor(pty, { timeout: 20000 });
    // A terminal run titled 'CLI review' asks for confirmation after the
    // Agent has taken focus. Both reports belong to the same pane.
    await app.type(pty,
      "printf '\\033]7501;state=working:app=codex:title=Q0xJIHJldmlldw==\\007'; sleep 4; " +
      "printf '\\033]7501;state=blocked:app=codex:title=Q0xJIHJldmlldw==:msg=Q0xJIGNvbmZpcm1hdGlvbg==\\007'; sleep 20");
    await app.keyboard.press("enter");
    await app.press("id:agent-sessions-toggle");
    await app.waitFor("id:agent-model-chip");
    await app.type("id:agent-input", "approve");
    await app.press("id:agent-send");
    await app.waitFor("id:agent-approval");
    await app.waitUntil(() => app.texts("id:toast").join(" ").includes("CLI confirmation"), { timeout: 9000 });
    expect(app.texts("id:toast").join(" ")).toContain("待确认");
    expect(app.texts("id:pane-title").join(" ")).toContain("Review the retry policy");
    await app.screenshot(".nsh/workspace-zh-cli-notice.png");
    await app.press("id:toast");
    await app.waitFor(pty);
    expect(app.count("id:agent-approval")).toBe(0);
    expect(app.texts("id:pane-title").join(" ")).not.toContain("Review the retry policy");
    await app.press("id:toolbar-activity");
    await app.waitFor("id:activity-popover");
    expect(reports()).toContain("CLI review");
    expect(reports()).toContain("CLI confirmation");
    expect(reports()).toContain("Update retry limit");
    await app.screenshot(".nsh/workspace-zh-both.png");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-approval");
    await app.press("id:agent-permission-reject_once");
    await app.waitFor("id:agent-markdown");
    await app.keyboard.press("escape");
    await app.wait(150);
    expect(app.shows("id:agent-input")).toBe(true);
    expect(app.count(pty)).toBe(0);
    await app.press("id:toolbar-activity");
    await app.waitFor("id:activity-popover");
    expect(reports()).toContain("CLI confirmation");
  } finally { app.dispose(); }
}, 40000);
