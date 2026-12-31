// Use the same real stdio fixture on the headless runner, GTK and AppKit.
import { expect, open, test } from "nsh/test";
import { agentSettings } from "./agent-sessions.fixture";

test("live language changes preserve a hidden Agent approval, its Inbox target and draft", async () => {
  const app = await open("../App.tsx", {
    width: 1190, height: 740, platform: "macos",
    storage: agentSettings({
      language: "zh-CN", toolbarLayout: "left", sidebarVisible: true,
      agentStatusEnabled: true, inspectorWidth: 278,
      systemNotifications: false, playSounds: false, animationStyle: "off",
    }),
  });
  const text = (id: string) => app.texts("id:" + id).join(" ");
  const command = async (query: string, id: string) => {
    await app.keyboard.press(app.count("id:window-controls") ? "ctrl+shift+p" : "cmd+shift+p");
    await app.waitFor("id:palette-input");
    await app.type("id:palette-input", query);
    await app.waitFor("id:palette-row-" + id);
    await app.press("id:palette-row-" + id);
  };
  const language = async (value: "en" | "zh-CN") => {
    await command("change language", "view.changeLanguage");
    await app.waitFor("id:palette-row-lang-" + value);
    await app.press("id:palette-row-lang-" + value);
    await app.waitUntil(() => !app.count("id:palette-input"));
  };
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.press("id:agent-sessions-toggle");
    await app.waitFor("id:agent-input");
    await app.waitFor("id:agent-model-chip");
    await app.type("id:agent-input", "approve");
    await app.press("id:agent-send");
    await app.waitFor("id:agent-approval", { timeout: 8000 });
    expect(text("agent-work-fold")).toContain("等待审批");
    expect(text("agent-approval")).toContain("需要权限确认");
    expect(text("agent-permission-allow_once")).toBe("允许一次");
    expect(text("agent-permission-reject_once")).toBe("拒绝一次");
    expect(text("agent-approval")).toContain("编辑");
    await app.press("id:agent-permission-allow_always");
    await app.waitFor("id:confirm-close");
    expect(text("confirm-close")).toContain("始终允许");
    expect(text("confirm-close")).not.toContain("Always allow");
    await app.press("id:confirm-keep");
    await app.waitUntil(() => !app.count("id:confirm-close"));
    await app.press("id:agent-hide");
    await app.waitFor("id:pane-terminal");
    await app.press("id:toolbar-activity");
    await app.waitFor("id:inbox-section-attention");
    expect(text("inbox-section-attention")).toContain("需要关注");
    expect(text("inbox-section-attention")).toContain("刚刚");
    await command("agent status", "view.toggleAgentStatus");
    await app.waitFor("id:agent-status-list");
    expect(text("agent-status-list")).toContain("等待中");
    expect(text("agent-status-list")).toContain("Update retry limit");
    await language("en");
    await app.waitUntil(() => text("agent-status-list").includes("Waiting"));
    expect(text("inbox-section-attention")).toContain("Needs Attention");
    expect(text("inbox-section-attention")).toContain("now");
    expect(app.count("id:agent-approval")).toBe(0);
    await app.press("id:agent-status-title");
    await app.waitFor("id:agent-approval");
    expect(text("agent-permission-reject_once")).toBe("Reject once");
    await app.press("id:agent-permission-reject_once");
    await app.waitFor("id:agent-markdown");
    await app.type("id:agent-input", "保留这段草稿");
    await language("zh-CN");
    await app.waitUntil(() => !!app.accessibility("id:agent-context-tip")?.label?.includes("上下文"));
    expect(app.value("id:agent-input")).toBe("保留这段草稿");
    expect(text("agent-markdown")).toContain("No changes made.");
  } finally { app.dispose(); }
}, 60000);
