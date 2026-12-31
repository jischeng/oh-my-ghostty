// Run with omg-dev test-gui scripts/cloud/agent-sessions.test.tsx
// or locally with `nsh test scripts/cloud/agent-sessions.test.tsx --target macos --headless`.
// Real application, PTY and process pipes, scripted agent.
import { expect, open, test } from "nsh/test";
import { agentSettings, fixtureCommand } from "../../tests/agent-sessions.fixture";

const root = ".nsh/agent-sessions-";
const input = "id:agent-input";

test("agent welcome, model/effort picker, conversation styles, approval, diff, history, settings and inbox", async () => {
  const app = await open("../../App.tsx", {
    width: 1180, height: 790,
    storage: agentSettings({
      colorScheme: "dark",
      interfaceStyle: "classic",
      toolbarLayout: "left",
      sidebarVisible: true,
      agentStatusEnabled: true,
      inspectorWidth: 278,
      playSounds: false,
      systemNotifications: false,
    }),
  });
  const shot = async (name: string) => {
    await app.wait(220);
    const bytes = await app.screenshot(root + name + ".png");
    expect(bytes.length).toBeGreaterThan(1024);
  };
  try {
    await app.waitFor("id:pane-terminal", { timeout: 25000 });
    await app.wait(400);
    await shot("00-terminal");

    // 1. Welcome lockup + Composer + Model/Effort picker
    await app.press("id:agent-sessions-toggle");
    await app.waitFor(input);
    await app.waitFor("id:agent-model-chip");
    const head = app.layout("id:agent-welcome-name")!;
    const dock = app.layout("id:agent-composer")!;
    await shot("01-welcome");
    await app.press("id:agent-model-chip");
    await app.waitFor("id:agent-model-picker");
    expect(app.layout("id:agent-welcome-name")!.y).toBe(head.y);
    expect(app.layout("id:agent-composer")!.y).toBe(dock.y);
    await shot("01-welcome-picker");
    const slider = "id:agent-effort-slider";
    const rail = app.layout(slider)!;
    await app.press(slider, { position: { x: rail.width - 6, y: rail.height / 2 } });
    await app.waitUntil(() => app.texts(slider + "-label").includes("high"));
    await app.waitUntil(() => !!app.accessibility("id:agent-model-chip")?.label?.includes("High"));
    await shot("01-welcome-picker-high");
    await app.waitUntil(() => app.enabled("id:agent-model-option-0"));
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:agent-model-picker") === 0);

    await app.type(input, "/");
    await app.waitFor("id:agent-command-review");
    await shot("01-slash");
    await app.keyboard.press("escape");
    expect(app.value(input)).toBe("/");
    await app.clear(input);

    // 2. Active conversation: approval -> Reader style with folded work -> expanded diff
    await app.type(input, "approve");
    await app.press("id:agent-send");
    await app.waitFor("id:agent-approval", { timeout: 8000 });
    expect(app.texts("id:agent-work-fold").join("")).toContain("Waiting for approval");
    expect(app.layout("id:agent-approval")!.x).toBe(dock.x);
    expect(app.layout("id:agent-approval")!.width).toBe(dock.width);
    await shot("02-permission");
    await app.press("id:agent-permission-allow_once");
    await app.waitFor("id:agent-markdown");
    await app.waitUntil(() => app.count("id:agent-stop") === 0);
    await app.waitFor("id:agent-work-fold");
    expect(app.layout("id:agent-transcript")!.x).toBe(dock.x);
    expect(app.layout("id:agent-transcript")!.width).toBe(dock.width);
    await shot("03-reader-folded");

    // Expand work fold + diff
    await app.press("id:agent-work-fold");
    await app.waitFor("role:button[Update retry limit]");
    await app.press("role:button[Update retry limit]");
    await app.waitFor("id:agent-diff");
    await shot("04-diff");

    // 3. Agents Settings page + switch to Spine & Console
    await app.press("id:agent-settings");
    await app.waitFor("id:page-agent-sessions");
    await app.wait(350);
    const prefs = app.window("settings");
    await prefs.screenshot(root + "05-settings.png");
    await app.press("id:agent-install-codex");
    expect(app.clipboard()).toBe("npm install -g @agentclientprotocol/codex-acp");

    await app.press("id:agent-chat-style >> text:Spine");
    await app.wait(250);
    await app.waitFor("id:agent-style-spine");
    await app.window("main").screenshot(root + "06-spine.png");

    await app.press("id:agent-chat-style >> text:Console");
    await app.wait(250);
    await app.waitFor("id:agent-style-console");
    await app.window("main").screenshot(root + "07-console.png");
    await app.press("id:agent-chat-style >> text:Reader");
    await app.wait(150);
    await app.keyboard.press(app.count("id:window-controls") === 0 ? "cmd+w" : "ctrl+w");
    await app.waitUntil(() => app.count("id:settings-window") === 0);

    // 4. Left Sidebar / Inbox showing ACP agent states
    const mac = app.count("id:window-controls") === 0;
    await app.press("id:toolbar-new-tab");
    await app.chooseMenuItem("New Tab");
    await app.waitFor("id:sidebar-tab-1", { timeout: 8000 });
    await app.press("id:sidebar-tab-0");
    await app.waitFor(input);
    await app.type(input, "slow-block");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-working", { timeout: 5000 });
    await app.press("id:agent-hide");
    await app.waitFor("id:pane-terminal");
    await app.press("id:sidebar-tab-1");
    await app.waitFor("id:toolbar-activity-dot", { timeout: 6000 });
    await app.press("id:toolbar-activity");
    await app.waitFor("id:inbox-sidebar");
    await app.waitFor("id:inbox-section-attention", { timeout: 5000 });
    await shot("08-inbox-acp");
    await app.keyboard.press(mac ? "cmd+shift+p" : "ctrl+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", "agent status");
    await app.press("id:palette-row-view.toggleAgentStatus");
    await app.waitFor("id:agent-status-list");
    expect(app.texts("id:agent-status-list").join(" ")).toContain("Update retry limit");
    await shot("08-agents");
    await app.press("id:agent-status-title");
    await app.waitUntil(() => !app.count("id:agent-status-list"));
    await app.waitFor("id:agent-approval");
    expect(app.texts("id:agent-approval").join(" ")).toContain("Update retry limit");
    await app.press("id:toolbar-activity");
    await app.press("id:agent-permission-allow_once");
    await app.waitFor("id:agent-markdown");

    // 5. History + split
    await app.press("id:agent-show-history");
    await app.waitFor("id:agent-resume-0");
    expect(app.texts().join(" ")).not.toContain("Custom: Needs permission");
    await app.hover("id:sidebar-list");
    await shot("09-history");
    await app.press("id:agent-resume-0");
    await app.waitFor("id:agent-markdown");
    await app.keyboard.press(mac ? "cmd+d" : "ctrl+shift+d");
    await app.waitFor("id:pane-terminal");
    await shot("10-split");
  } catch (e) {
    console.log(app.texts().join(" · ").slice(-1300));
    await shot("failed");
    throw e;
  } finally { app.dispose(); }
}, 90000);

test("long names, many models, narrow viewports and approval controls stay reachable", async () => {
  const provider = "Custom build agent for the 研发工具链 pre-release workspace";
  const command = fixtureCommand
    .replace("Fixture Agent", provider)
    .replace("Claude Sonnet 4", "Research mode for cross-platform verification / extended preview")
    .replace("name='Ask'", "name='Ask before changing local files and build settings'")
    .replace("name='High'", "name='High reasoning effort'")
    .replace("name='GPT-5 Codex',description='Agentic engineering')",
      "name='GPT-5 Codex')]+[dict(value='e'+str(k),name='Model revision '+str(k)) for k in range(12)");
  const app = await open("../../App.tsx", {
    width: 520, height: 320,
    storage: agentSettings({colorScheme:"light", interfaceStyle:"classic", revision:11, toolbarLayout:"left",
      sidebarWidth:260, sidebarVisible:true, agentDefault:"design-test", agentCustomCommand:"",
      agentCustomAgents:[{id:"design-test",name:provider,command,args:[],env:{}}]}),
  });
  const rect = (id: string) => app.layout("id:agent-" + id)!;
  const check = (id: string) => {
    const r = rect(id);
    const pane = rect("pane");
    expect(r.y).toBeGreaterThanOrEqual(pane.y - 1);
    expect(r.x).toBeGreaterThanOrEqual(pane.x - 1);
    expect(r.x + r.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
    expect(r.y + r.height).toBeLessThanOrEqual(pane.y + pane.height + 1);
    expect(r.clipped).toBe(false);
  };
  const capture = async (name: string) => {
    await app.hover("id:sidebar-list");
    await app.wait(180);
    await app.screenshot(root + "narrow-" + name + ".png");
  };
  try {
    await app.waitFor("id:pane-terminal", {timeout: 15000});
    await app.press("id:agent-sessions-toggle");
    await app.waitFor("id:agent-model-chip");
    expect(app.count("id:agent-provider")).toBe(0);
    expect(app.count("id:agent-connect")).toBe(0);
    await app.waitFor("id:agent-hide");
    await capture("connected");
    for (const id of ["welcome-name","model-chip","mode-chip","send"]) check(id);
    await app.press("id:agent-model-chip");
    await app.waitFor("id:agent-model-search");
    await capture("models");
    expect(rect("model-picker").y).toBeGreaterThanOrEqual(7);
    expect(rect("model-search").y).toBeGreaterThanOrEqual(7);
    expect(rect("model-picker").y + rect("model-picker").height).toBeLessThanOrEqual(rect("composer").y + 1);
    await app.keyboard.press("up");
    await app.wait(230);
    const last = rect("model-option-14");
    const menu = rect("model-options");
    expect(last.y).toBeGreaterThanOrEqual(menu.y - 1);
    expect(last.y + last.height).toBeLessThanOrEqual(menu.y + menu.height + 1);
    await app.screenshot(root + "narrow-last.png");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:agent-model-chip").join("").includes("Model revision 11"));
    await app.type(input, "approve");
    await app.press("id:agent-send");
    await app.waitFor("id:agent-approval");
    await capture("approval");
    check("permission-reject_once");
    check("permission-allow_once");
    await app.press("id:agent-permission-reject_once");
    await app.waitFor("id:agent-markdown");
    await capture("finished");
    check("send");
    check("context-tip");
    check("session-permissions");
    await app.press("id:agent-session-permissions");
    await app.waitFor("id:agent-permission-picker");
    await capture("policies");
    check("permission-picker");
    check("permission-choice-yolo");
    await app.keyboard.press("end");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count("id:agent-permission-picker"));
    expect(app.accessibility("id:agent-session-permissions")?.label).toContain("Ask");

    // A multiline draft leaves less room above the card. Reopening must reveal the selected row.
    const draft = "Continue reviewing the release notes and compare all the changes. ".repeat(4);
    await app.type(input, draft);
    await app.waitFor("id:agent-context-tip");
    await app.press("id:agent-model-chip");
    await app.waitFor("id:agent-model-search");
    await capture("reopened");
    expect(rect("model-picker").y).toBeGreaterThanOrEqual(0);
    expect(rect("model-picker").y + rect("model-picker").height).toBeLessThanOrEqual(rect("composer").y + 1);
    expect(rect("model-option-14").y + rect("model-option-14").height)
      .toBeLessThanOrEqual(rect("model-options").y + rect("model-options").height + 1);
    await app.press("id:agent-effort-select");
    await app.waitFor("text:High reasoning effort");
    await app.press("text:High reasoning effort");
    await app.waitUntil(() => !!app.accessibility("id:agent-model-chip")?.label?.includes("High reasoning effort"));
    await app.type("id:agent-model-search", "opus");
    await app.waitUntil(() => !app.count("id:agent-model-option-1"));
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts("id:agent-model-chip").join("").includes("Claude Opus 4"));
    expect(app.value(input)).toBe(draft);
  } catch (e) {
    await capture("failure");
    throw e;
  } finally { app.dispose(); }
}, 60000);

test("small light pane retains send, history and the approval choices", async () => {
  const app = await open("../../App.tsx", {
    width: 520, height: 360,
    storage: agentSettings({ colorScheme: "light", interfaceStyle: "classic" }),
  });
  try {
    await app.waitFor("id:pane-terminal", { timeout: 25000 });
    await app.wait(400);
    await app.keyboard.press(app.count("id:window-controls") ? "ctrl+alt+a" : "cmd+shift+a");
    await app.waitFor(input);
    await app.screenshot(root + "11-small.png");
    await app.type(input, "approve");
    await app.waitFor("id:agent-mode-chip");
    expect(app.value(input)).toBe("approve");
    await app.screenshot(root + "11-small-ready.png");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-approval");
    await app.wait(180);
    for (const action of ["allow_once", "reject_once"]) {
      const bounds = app.layout("id:agent-permission-" + action)!;
      const pane = app.layout("id:agent-pane")!;
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(pane.y + pane.height);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(pane.x + pane.width);
    }
    await app.screenshot(root + "12-small-permission.png");
    await app.press("id:agent-permission-reject_once");
    await app.waitFor("id:agent-markdown");
    await app.wait(350);
    await app.screenshot(root + "13-small-reply.png");
  } catch (e) {
    console.log(app.texts().join(" · ").slice(-1300));
    await app.screenshot(root + "small-failed.png");
    throw e;
  } finally { app.dispose(); }
}, 45000);

test("minimum 520 × 320 window with sidebar and a pinned Quick Input draft", async () => {
  const app = await open("../../App.tsx", {
    width: 520, height: 320, storage: agentSettings({
      sidebarVisible: true, toolbarLayout: "left", sidebarWidth: 260, paneStyle: "comfortable", colorScheme: "dark",
    }),
  });
  const shot = async (name: string) => {
    await app.wait(300);
    await app.screenshot(root + "min-" + name + ".png");
  };
  const inside = (id: string) => {
    const rect = app.layout("id:" + id);
    if (!rect) throw new Error(`Missing ${id} in the minimum window (focused=${app.window("main").state()?.focused})`);
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.y).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(520);
    expect(rect.y + rect.height).toBeLessThanOrEqual(320);
  };
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.wait(350);
    await app.press("id:quick-input-toggle");
    await app.press("id:quick-input-pin");
    await app.type("id:quick-input-editor", "Continue in the terminal.");
    await shot("terminal");
    inside("agent-sessions-toggle");
    await app.waitFor("id:tab-group-capsule");
    inside("tab-group-capsule");
    inside("toolbar-new-tab");
    expect(app.count("id:toolbar-new-menu")).toBe(0);
    await app.press("id:agent-sessions-toggle");
    await app.waitFor("id:agent-input");
    await shot("welcome");
    inside("agent-send");
    expect(app.count("id:quick-input-editor")).toBe(0);
    await app.waitFor("id:agent-mode-chip");
    await app.type("id:agent-input", "approve");
    await shot("draft");
    const dock = app.layout("id:agent-composer")!;
    await app.press("id:agent-model-chip");
    await app.waitFor("id:agent-model-search");
    await app.waitFor("id:agent-effort-bar");
    await shot("picker");
    inside("agent-model-search");
    inside("agent-effort-bar");
    inside("agent-send");
    expect(app.layout("id:agent-composer")!.y).toBe(dock.y);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count("id:agent-model-picker"));
    expect(app.value("id:agent-input")).toBe("approve");
    await app.press("id:agent-send");
    await app.waitFor("id:agent-approval");
    await shot("permission");
    inside("agent-permission-allow_once");
    inside("agent-permission-reject_once");
    inside("agent-permission-more");
    await app.press("id:agent-permission-more");
    await app.chooseMenuItem("Always allow");
    await app.waitFor("id:confirm-close");
    await app.press("id:confirm-keep");
    await app.waitFor("id:agent-approval");
    await app.press("id:agent-permission-reject_once");
    await app.waitFor("id:agent-markdown");
    await app.hover("id:sidebar-list");
    await shot("reply");
    await app.press("id:agent-hide");
    await app.waitFor("id:pane-terminal");
    await app.waitFor("id:quick-input-editor");
    expect(app.value("id:quick-input-editor")).toBe("Continue in the terminal.");
    await shot("restored");
  } catch (e) {
    console.log(app.texts().join(" · ").slice(-680));
    await shot("failed");
    throw e;
  } finally { app.dispose(); }
}, 45000);
