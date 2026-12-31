import { expect, open, test } from "nsh/test";
import { agentSettings, fixtureCommand } from "./agent-sessions.fixture";
import { decidePermission } from "../src/extensions/agent-sessions/permissions";
import { permission, readCommands } from "../src/extensions/agent-sessions/model";
import { agentPermissionMode, defaultSettings } from "../src/state/settings";

const input = "id:agent-input";
const model = "id:agent-model-chip";
const terminal = "id:pane-terminal";
const toggle = "id:agent-sessions-toggle";

async function workspace(extra: object = {}, activate = true) {
  const app = await open("../App.tsx", {
    platform: "macos", width: 1112, height: 720,
    storage: agentSettings({ animationStyle: "off", playSounds: false, systemNotifications: false, ...extra }),
  });
  await app.waitFor(terminal, { timeout: 20000 });
  if (activate) {
    await app.press(toggle);
    await app.waitFor(input);
  }
  return app;
}

test("adapter commands keep hints and descriptions, reject malformed names, deduplicate and bound input", () => {
  expect(readCommands([
    { name: "/review", description: "Review\nthe diff", input: { hint: "[file]" } },
    { name: "REVIEW" }, { name: "bad name" }, { name: "one/two" }, { name: "" }, null,
  ])).toEqual([{ name: "review", description: "Review the diff", hint: "[file]" }]);
  expect(readCommands(Array.from({ length: 101 }, (_, i) => ({ name: String(i) }))).length).toBe(100);
});

test("permissions default to Sandbox, fail closed for unknown values and never automate persistent grants", () => {
  expect(defaultSettings.agentPermissionMode).toBe("sandbox");
  for (const value of ["YOLO", true, 1, "sometimes", null]) expect(agentPermissionMode(value)).toBe("sandbox");
  const grant = { optionId: "ok", name: "Allow", kind: "allow_once" };
  const always = { optionId: "remember", name: "Allow always", kind: "allow_always" };
  const ask = (kind: string, options: object[] = [grant, always]) =>
    permission(1, { toolCall: { toolCallId: "call", kind }, options }, [])!;
  expect(decidePermission("sandbox", ask("execute"))).toEqual({ answer: undefined, denied: true });
  expect(decidePermission("sandbox", ask("read"))).toMatchObject({ ask: { options: [{ id: "ok" }] } });
  expect(decidePermission("auto", ask("search"))).toEqual({ answer: "ok", denied: false });
  for (const kind of ["execute", "move", "edit", "fetch", "other", "unknown"]) {
    expect("ask" in decidePermission("auto", ask(kind))).toBe(true);
    expect("ask" in decidePermission("ask", ask(kind))).toBe(true);
  }
  expect("ask" in decidePermission("yolo", ask("edit", [always]))).toBe(true);
  expect("ask" in decidePermission("yolo", ask("edit", [grant, { ...grant, optionId: "alt" }]))).toBe(true);
});

test("Sandbox negotiates read-only when advertised and refuses edits without a persistent grant", async () => {
  const command = fixtureCommand.replace("value='review'", "value='read-only'").replace("name='Review'", "name='Read Only'");
  const app = await workspace({ agentPermissionMode: undefined, agentCustomCommand: command });
  try {
    await app.waitUntil(() => app.texts("id:agent-mode-chip").join(" ").includes("Read Only"));
    expect(app.enabled("id:agent-mode-chip")).toBe(false);
    await app.type(input, "approve");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-markdown");
    expect(app.texts("id:agent-markdown").join(" ")).toContain("No changes made.");
    expect(app.count("id:agent-approval")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("Sandbox preserves the draft if the negotiated read-only option was not applied", async () => {
  const command = fixtureCommand.replace("value='review'", "value='read-only'").replace("if cid=='mode': mv=val", "if cid=='mode': mv='ask'");
  const app = await workspace({ agentPermissionMode: "sandbox", agentCustomCommand: command });
  try {
    await app.waitFor("id:agent-retry");
    await app.type(input, "private draft");
    await app.press("id:agent-retry");
    await app.waitFor("id:agent-retry");
    expect(app.value(input)).toBe("private draft");
    expect(app.count("id:agent-user")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("Auto permits a single read then asks for an edit on the real stdio path", async () => {
  const app = await workspace({ agentPermissionMode: "auto" });
  try {
    await app.waitFor(model);
    await app.type(input, "read-request");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-markdown");
    expect(app.texts().join(" ")).toContain("Read decision yes");
    await app.type(input, "approve");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-approval");
    await app.press("id:agent-permission-reject_once");
    await app.waitUntil(() => app.texts().join(" ").includes("No changes made."));
  } finally { app.dispose(); }
}, 30000);

test("explicit YOLO allows an edit once without clicking Always allow", async () => {
  const app = await workspace({ agentPermissionMode: "yolo" });
  try {
    await app.waitFor(model);
    await app.type(input, "approve");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().join(" ").includes("three attempts"));
    expect(app.count("id:agent-approval")).toBe(0);
    expect(app.count("id:confirm-close")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("slash keyboard navigation, local commands and dismissal preserve the draft and input focus", async () => {
  const app = await workspace();
  try {
    await app.waitFor(model);
    const bounds = app.layout("id:agent-composer")!;
    await app.type(input, "/");
    await app.waitFor("id:agent-command-review");
    expect(app.layout("id:agent-composer")!.y).toBe(bounds.y);
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-model-search");
    await app.keyboard.press("escape");
    expect(app.value(input)).toBe("");
    await app.type(input, "/rev");
    await app.keyboard.press("tab");
    expect(app.value(input)).toBe("/review ");
    expect(app.count("id:agent-user")).toBe(0);
    await app.clear(input);
    await app.type(input, "/");
    await app.keyboard.press("escape");
    expect(app.count("id:agent-slash-menu")).toBe(0);
    expect(app.value(input)).toBe("/");
    await app.keyboard.press("s");
    await app.waitFor("id:agent-command-sessions");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-history-search");
    await app.keyboard.press("escape");
    await app.waitFor(input);
    expect(app.count("id:agent-user")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("default permission selection persists and only takes effect for new sessions", async () => {
  const app = await workspace({ agentPermissionMode: undefined });
  try {
    await app.waitFor(model);
    const permissions = "id:agent-session-permissions";
    expect(app.texts(permissions)).toContain("Sandbox");
    await app.press(permissions);
    const select = "id:agent-permission-mode";
    await app.waitFor(select);
    expect(app.texts(select).join(" ")).toContain("Sandbox");
    await app.press(select);
    await app.press("text:YOLO");
    await app.waitUntil(() => JSON.parse(app.storage()["nex.settings.v1"] ?? "{}").agentPermissionMode === "yolo");
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => !app.count("id:settings-window"));
    expect(app.texts(permissions)).toContain("Sandbox");
    await app.type(input, "approve");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().join(" ").includes("No changes made."));
    await app.press("id:agent-new");
    await app.press("id:confirm-close-action");
    await app.waitFor(model);
    expect(app.texts(permissions)).toContain("YOLO");
    await app.type(input, "approve");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().join(" ").includes("three attempts"));
  } finally { app.dispose(); }
}, 30000);

test("Escape closes a floating inspector before the active turn and keeps a docked inspector and Agent open", async () => {
  const app = await workspace();
  try {
    await app.waitFor(model);
    await app.type(input, "hold");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-stop");
    await app.setViewport(520, 360);
    await app.press("id:git-toggle");
    await app.waitFor("id:git-inspector");
    await app.keyboard.press("cmd+shift+p");
    await app.waitFor("id:palette-input");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:palette-input"));
    expect(app.shows("id:git-inspector")).toBe(true);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:inspector"));
    expect(app.shows("id:agent-stop")).toBe(true);
    await app.keyboard.press("escape");
    await app.waitFor("Stopped");
    await app.setViewport(1112, 720);
    await app.press("id:git-toggle");
    await app.waitFor("id:git-inspector");
    await app.type(input, "keep");
    await app.keyboard.press("escape");
    expect(app.shows("id:git-inspector")).toBe(true);
    expect(app.value(input)).toBe("keep");
  } finally { app.dispose(); }
}, 30000);

test("Escape keeps a dedicated Agent tab visible, while Cmd+W still closes it normally", async () => {
  const app = await workspace({}, false);
  try {
    const tabs = app.count("role:tab");
    await app.press("id:toolbar-new-tab-shell");
    await app.chooseMenuItem("New Agent (Custom)");
    await app.waitFor(model);
    const tab = "id:tab-" + tabs;
    expect(app.texts(tab).join(" ")).toContain("Custom");
    expect(app.texts(tab).join(" ")).not.toContain("Agent");
    expect(app.count(tab + " >> id:pane-mark-agent")).toBe(1);
    await app.type(input, "private draft");
    await app.keyboard.press("escape");
    await app.wait(150);
    expect(app.shows(input)).toBe(true);
    expect(app.value(input)).toBe("private draft");
    expect(app.count(tab + " >> id:pane-mark-agent")).toBe(1);
    expect(app.texts(tab).join(" ")).toContain("Custom");
    expect(app.count(terminal)).toBe(0);
    await app.keyboard.press("cmd+w");
    await app.waitFor("id:confirm-close");
    await app.press("id:confirm-close-action");
    await app.waitUntil(() => app.count("role:tab") === tabs);
    await app.waitFor(terminal);
  } finally { app.dispose(); }
}, 30000);

test("Cmd+W dismisses local controls before a dedicated pane and Escape keeps it visible", async () => {
  const app = await workspace({}, false);
  try {
    const tabs = app.count("role:tab");
    await app.press("id:toolbar-new-tab-shell");
    await app.chooseMenuItem("New Agent (Custom)");
    await app.waitFor(model);
    await app.press(model);
    await app.waitFor("id:agent-model-search");
    await app.keyboard.press("cmd+w");
    await app.waitUntil(() => !app.count("id:agent-model-picker"));
    await app.waitFor(input);
    await app.keyboard.press("/");
    await app.waitFor("id:agent-slash-menu");
    await app.keyboard.press("cmd+w");
    expect(app.count("id:agent-slash-menu")).toBe(0);
    expect(app.value(input)).toBe("/");
    await app.press("id:agent-show-history");
    await app.waitFor("id:agent-history-search");
    await app.keyboard.press("cmd+w");
    await app.waitFor(input);
    expect(app.value(input)).toBe("/");
    expect(app.count("id:confirm-close")).toBe(0);
    expect(app.count("role:tab")).toBe(tabs + 1);
    await app.keyboard.press("escape");
    await app.wait(150);
    expect(app.shows(input)).toBe(true);
    expect(app.value(input)).toBe("/");
    expect(app.count("id:agent-model-picker")).toBe(0);
    expect(app.count("id:agent-slash-menu")).toBe(0);
    expect(app.count("id:agent-history-search")).toBe(0);
    expect(app.count(terminal)).toBe(0);
    await app.keyboard.press("cmd+w");
    await app.waitFor("id:confirm-close");
    await app.press("id:confirm-keep");
    await app.waitFor(input);
    expect(app.count("role:tab")).toBe(tabs + 1);
  } finally { app.dispose(); }
}, 30000);

test("real terminal OSC and ACP reports in one pane route Activity and approvals back to their owners", async () => {
  const app = await workspace({}, false);
  try {
    // OSC 7501, with the base64 brief 'CLI work'. No external CLI or login.
    await app.type(terminal, "printf '\\033]7501;state=working:app=claude-code:msg=Q0xJIHdvcms=\\007'; sleep 20");
    await app.keyboard.press("enter");
    await app.press(toggle);
    await app.waitFor(model);
    await app.type(input, "slow-block");
    await app.press("id:toolbar-activity");
    await app.waitFor("id:activity-popover");
    await app.waitUntil(() => app.texts("id:activity-popover").join(" ").includes("CLI work"));
    await app.keyboard.press("enter");
    await app.waitFor(terminal);
    expect(app.count(input)).toBe(0);
    await app.press(toggle);
    await app.waitFor(input);
    expect(app.value(input)).toBe("slow-block");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-working");
    await app.keyboard.press("cmd+w");
    await app.waitFor(terminal);
    await app.waitFor("id:toast");
    expect(app.texts("id:toast").join(" ")).toContain("Update retry limit");
    expect(app.count("id:toast")).toBe(1);
    await app.press("id:toast");
    await app.waitFor("id:agent-approval");
    await app.press("id:toolbar-activity");
    await app.waitFor("id:activity-popover");
    const reports = () => app.texts("id:activity-popover").join(" ");
    expect(reports()).toContain("CLI work");
    expect(reports()).toContain("Update retry limit");
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitFor(terminal);
    await app.press("id:toolbar-activity");
    await app.waitFor("id:activity-popover");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-approval");
    await app.press("id:agent-permission-reject_once");
    await app.waitFor("id:agent-markdown");
    await app.press("id:toolbar-activity");
    await app.waitFor("id:activity-popover");
    expect(app.texts("id:activity-popover").join(" ")).toContain("CLI work");
    await app.keyboard.press("enter");
    await app.waitFor(terminal);
  } finally { app.dispose(); }
}, 35000);
