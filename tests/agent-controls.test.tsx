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

const permissions = "id:agent-session-permissions";
const picker = "id:agent-permission-picker";
const choice = (value: string) => "id:agent-permission-choice-" + value;

test("closing the permissions menu leaves the policy and draft alone and restores input focus", async () => {
  const app = await workspace({ agentPermissionMode: "sandbox" });
  const policy = () => app.texts(permissions).join(" ");
  try {
    await app.waitFor(model);
    await app.type(input, "draft");
    await app.press(permissions);
    await app.waitFor(picker);
    expect(app.count("id:settings-window")).toBe(0);
    expect(app.accessibility(choice("sandbox"))?.checked).toBe("true");
    await app.keyboard.press("end");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count(picker));
    expect(policy()).toBe("Sandbox");
    await app.keyboard.press("x");
    expect(app.value(input)).toBe("draftx");
    await app.clear(input);
    await app.type(input, "/");
    await app.waitFor("id:agent-slash-menu");
    await app.press(permissions);
    await app.waitFor(picker);
    expect(app.count("id:agent-slash-menu")).toBe(0);
    await app.press("id:agent-permission-dismiss", { position: { x: 5, y: 5 } });
    await app.waitUntil(() => !app.count(picker));
    expect(app.value(input)).toBe("/");
    expect(policy()).toBe("Sandbox");
    await app.clear(input);
    for (const key of ["tab", "shift+tab", "cmd+w"]) {
      await app.press(permissions);
      await app.waitFor(picker);
      await app.keyboard.press("end");
      await app.keyboard.press(key);
      await app.waitUntil(() => !app.count(picker));
      expect(policy()).toBe("Sandbox");
      expect(app.shows(input)).toBe(true);
    }
  } finally { app.dispose(); }
}, 30000);

test("permission choices apply to subsequent requests but not defaults or a different ACP session", async () => {
  const app = await workspace({ agentPermissionMode: "sandbox" });
  const policy = () => app.texts(permissions).join(" ");
  const select = async (value: string, label: string) => {
    await app.press(permissions);
    await app.waitFor(picker);
    await app.press(choice(value));
    await app.waitUntil(() => !app.count(picker) && policy() === label && app.enabled(permissions));
  };
  try {
    await app.waitFor(model);
    await app.press(permissions);
    await app.waitFor(picker);
    await app.keyboard.press("end");
    await app.keyboard.press("enter");
    await app.waitUntil(() => policy() === "YOLO" && app.enabled(permissions));
    expect(app.count("id:agent-user")).toBe(0);
    await app.type(input, "approve");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().join(" ").includes("three attempts") && app.enabled(permissions));
    expect(app.count("id:agent-approval")).toBe(0);
    await select("auto", "Auto");
    await app.type(input, "read-request");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().join(" ").includes("Read decision yes") && app.enabled(permissions));
    await app.type(input, "approve");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-approval");
    expect(app.count(permissions)).toBe(0);
    await app.press("id:agent-permission-reject_once");
    await app.waitUntil(() => app.texts().join(" ").includes("No changes made.") && app.enabled(permissions));
    await select("ask", "Ask");
    await app.type(input, "hold");
    await app.keyboard.press("enter");
    await app.waitFor("id:agent-stop");
    expect(app.enabled(permissions)).toBe(false);
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.enabled(permissions));
    await select("yolo", "YOLO");
    await app.press("id:agent-hide");
    await app.waitFor(terminal);
    await app.press(toggle);
    await app.waitFor(input);
    expect(policy()).toBe("YOLO");
    expect(JSON.parse(app.storage()["nex.settings.v1"]).agentPermissionMode).toBe("sandbox");
    await app.press("id:agent-show-history");
    await app.waitFor("id:agent-resume-0");
    await app.press("id:agent-resume-0");
    await app.waitUntil(() => policy() === "Sandbox" && app.enabled(permissions));
    await app.type(input, "approve");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().join(" ").includes("No changes made."));
    expect(app.count("id:agent-approval")).toBe(0);
  } finally { app.dispose(); }
}, 40000);

test("a permission menu belongs to just one split and follows keyboard focus", async () => {
  const app = await workspace();
  const left = permissions + " >> nth=0";
  const right = permissions + " >> nth=1";
  try {
    await app.waitFor(model);
    await app.keyboard.press("cmd+d");
    await app.waitFor(terminal);
    await app.keyboard.press("cmd+shift+a");
    await app.waitUntil(() => app.count(model) === 2 && app.enabled(right));
    await app.press(right);
    await app.waitFor(picker);
    await app.keyboard.press("end");
    await app.keyboard.press("cmd+alt+left");
    await app.waitUntil(() => !app.count(picker));
    expect(app.texts(right)).toContain("Ask");
    await app.press(left);
    await app.waitFor(choice("yolo"));
    await app.press(choice("yolo"));
    await app.waitUntil(() => app.texts(left).includes("YOLO"));
    expect(app.texts(right)).toContain("Ask");
    await app.setViewport(520, 320);
    await app.press(right);
    await app.waitFor(picker);
    expect(app.accessibility(choice("ask"))?.checked).toBe("true");
    expect(app.layout(picker)!.clipped).toBe(false);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count(picker));
    await app.keyboard.press("escape");
    expect(app.count(input)).toBe(2);
    expect(app.accessibility(left)?.label).toContain("YOLO");
    expect(app.accessibility(right)?.label).toContain("Ask");
  } finally { app.dispose(); }
}, 30000);

test("leaving Sandbox restores only an explicitly negotiated option and preserves the ACP session", async () => {
  const command = fixtureCommand.replace("value='review'", "value='read-only'").replace("name='Review'", "name='Read Only'");
  const app = await workspace({ agentPermissionMode: "ask", agentCustomCommand: command });
  const mode = "id:agent-mode-chip";
  const select = async (value: string) => {
    await app.press(permissions);
    await app.waitFor(choice(value));
    await app.press(choice(value));
    await app.waitUntil(() => !app.count(picker) && app.enabled(permissions));
  };
  try {
    await app.waitFor(model);
    await app.type(input, "before");
    await app.press("id:agent-send");
    await app.waitUntil(() => app.texts().join(" ").includes("Round 1"));
    await app.type(input, "after");
    await select("sandbox");
    expect(app.texts(mode).join(" ")).toContain("Read Only");
    expect(app.enabled(mode)).toBe(false);
    await select("auto");
    expect(app.texts(mode).join(" ")).toContain("Ask");
    expect(app.enabled(mode)).toBe(true);
    expect(app.value(input)).toBe("after");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().join(" ").includes("Round 2 · after"));
    await app.press(mode);
    await app.chooseMenuItem("Read Only");
    await app.waitUntil(() => app.texts(mode).join(" ").includes("Read Only"));
    await select("sandbox");
    await select("ask");
    expect(app.texts(mode).join(" ")).toContain("Read Only");
  } finally { app.dispose(); }
}, 30000);

test("Sandbox remembers the adapter's original mode across history without applying it to another session", async () => {
  const command = fixtureCommand.replace("value='review'", "value='read-only'")
    .replace("name='Review'", "name='Read Only'")
    .replace("mcp=[]", "mcp=[]; modes={}")
    .replace("sid=p['sessionId']", "modes[sid]=mv; sid=p['sessionId']; mv=modes.get(sid,'ask')");
  const app = await workspace({ agentPermissionMode: "ask", agentCustomCommand: command });
  const resume = async (index: number) => {
    await app.press("id:agent-show-history");
    await app.waitFor("id:agent-resume-0");
    if (index) await app.press("id:agent-history-more");
    await app.waitFor("id:agent-resume-" + index);
    await app.press("id:agent-resume-" + index);
    await app.waitUntil(() => app.shows(model) && app.enabled(permissions));
  };
  try {
    await app.waitFor(model);
    await resume(0);
    await app.type(input, "original draft");
    await app.press(permissions);
    await app.press(choice("sandbox"));
    await app.waitUntil(() => app.texts(permissions).includes("Sandbox"));
    await resume(1);
    expect(app.texts(permissions)).toContain("Ask");
    expect(app.value(input)).toBe("");
    await resume(0);
    expect(app.value(input)).toBe("original draft");
    expect(app.texts(permissions)).toContain("Sandbox");
    await app.press(permissions);
    await app.press(choice("auto"));
    await app.waitUntil(() => app.texts(permissions).includes("Auto"));
    expect(app.texts("id:agent-mode-chip").join(" ")).toContain("Ask");
  } finally { app.dispose(); }
}, 30000);

// The second read-only setting refuses a change after the first succeeds.
function partialSandboxCommand(entering: boolean) {
  return fixtureCommand.replace("value='review'", "value='read-only'")
    .replace("name='Review'", "name='Read Only'")
    .replace("mcp=[]", "mcp=[]; sb='write'")
    .replace("dict(id='model'", "dict(id='sandbox',type='select',currentValue=sb,options=[dict(value='write',name='Write'),dict(value='readonly',name='Read Only')]),dict(id='model'")
    .replace("elif cid=='model'", "elif cid=='sandbox': sb='" + (entering ? "write" : "readonly") + "'\\n  elif cid=='model'");
}

for (const entering of [true, false]) test("Sandbox rolls back partial changes when " + (entering ? "entering" : "leaving"), async () => {
  const command = partialSandboxCommand(entering);
  const app = await workspace({ agentPermissionMode: entering ? "ask" : "sandbox", agentCustomCommand: command });
  try {
    await app.waitFor(model);
    await app.waitUntil(() => app.enabled(permissions));
    await app.type(input, "private draft");
    await app.press(permissions);
    await app.press(choice(entering ? "sandbox" : "yolo"));
    await app.waitFor("id:agent-error");
    expect(app.texts(permissions)).toContain(entering ? "Ask" : "Sandbox");
    expect(app.texts("id:agent-mode-chip").join(" ")).toContain(entering ? "Ask" : "Read Only");
    expect(app.value(input)).toBe("private draft");
    expect(app.count("id:agent-user")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("Sandbox disconnects an adapter that also refuses rollback without sending the draft", async () => {
  const command = partialSandboxCommand(true).replace("if cid=='mode': mv=val", "if cid=='mode': mv='read-only'");
  const app = await workspace({ agentPermissionMode: "ask", agentCustomCommand: command });
  try {
    await app.waitFor(model);
    await app.type(input, "keep this draft");
    await app.press(permissions);
    await app.press(choice("sandbox"));
    await app.waitFor("id:agent-retry");
    expect(app.texts(permissions)).toContain("Ask");
    expect(app.value(input)).toBe("keep this draft");
    expect(app.count("id:agent-user")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("a failed Sandbox rollback leaves the draft selectable after earlier turns", async () => {
  const command = partialSandboxCommand(true).replace("if cid=='mode': mv=val", "if cid=='mode': mv='read-only'");
  const app = await workspace({ agentPermissionMode: "ask", agentCustomCommand: command });
  try {
    await app.waitFor(model);
    await app.type(input, "first");
    await app.press("id:agent-send");
    await app.waitUntil(() => app.texts().join(" ").includes("Round 1") && app.enabled(permissions));
    await app.type(input, "do not send");
    await app.press(permissions);
    await app.press(choice("sandbox"));
    await app.waitFor("id:agent-error");
    expect(app.texts("id:agent-unsent-draft")).toContain("do not send");
    expect(app.count("id:agent-send")).toBe(0);
    expect(app.count("id:agent-user")).toBe(1);
    await app.keyboard.press("escape");
    expect(app.shows("id:agent-unsent-draft")).toBe(true);
  } finally { app.dispose(); }
}, 30000);

test("a refused read-only negotiation keeps the last confirmed policy and draft", async () => {
  const command = fixtureCommand.replace("value='review'", "value='read-only'").replace("if cid=='mode': mv=val", "if cid=='mode': mv='ask'");
  const app = await workspace({ agentPermissionMode: "ask", agentCustomCommand: command });
  try {
    await app.waitFor(model);
    await app.type(input, "private draft");
    await app.press(permissions);
    await app.press(choice("sandbox"));
    await app.waitFor("id:agent-error");
    expect(app.texts(permissions)).toContain("Ask");
    expect(app.value(input)).toBe("private draft");
    expect(app.count("id:agent-user")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("an unconfirmed Sandbox exit keeps the draft, original read-only choice and actual edit denial", async () => {
  const command = fixtureCommand.replace("value='review'", "value='read-only'")
    .replace("if cid=='mode': mv=val", "if cid=='mode': mv='read-only'");
  const app = await workspace({ agentPermissionMode: "sandbox", agentCustomCommand: command });
  try {
    await app.waitUntil(() => app.enabled(permissions));
    await app.type(input, "approve");
    await app.press(permissions);
    await app.press(choice("yolo"));
    await app.waitFor("id:agent-error");
    expect(app.texts(permissions)).toContain("Sandbox");
    expect(app.value(input)).toBe("approve");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().join(" ").includes("No changes made."));
    expect(app.count("id:agent-approval")).toBe(0);
  } finally { app.dispose(); }
}, 30000);

test("an empty reply after a Sandbox exit must not leave the adapter writable", async () => {
  const command = fixtureCommand.replace("value='review'", "value='read-only'")
    .replace("if cid=='mode': mv=val", "if cid=='mode' and val=='ask': mv=val; emit(id=i,result={}); continue\\n  if cid=='mode': mv=val")
    .replace("if q=='exit'", "if q=='check-mode': txt('Adapter mode '+mv); done(); continue\\n  if q=='exit'");
  const app = await workspace({ agentPermissionMode: "sandbox", agentCustomCommand: command });
  try {
    await app.waitUntil(() => app.enabled(permissions));
    await app.type(input, "check-mode");
    await app.press(permissions);
    await app.press(choice("yolo"));
    await app.waitFor("id:agent-error");
    expect(app.texts(permissions)).toContain("Sandbox");
    expect(app.value(input)).toBe("check-mode");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.texts().join(" ").includes("Adapter mode "));
    expect(app.texts().join(" ")).toContain("Adapter mode read-only");
  } finally { app.dispose(); }
}, 30000);

test("an incomplete adapter reply cannot erase the previously advertised read-only requirement", async () => {
  const command = fixtureCommand.replace("value='review'", "value='read-only'")
    .replace("if cid=='mode': mv=val", "if cid=='mode': emit(id=i,result={}); continue");
  const app = await workspace({ agentPermissionMode: "ask", agentCustomCommand: command });
  try {
    await app.waitFor(model);
    for (let attempt = 0; attempt < 2; attempt++) {
      await app.press(permissions);
      await app.press(choice("sandbox"));
      await app.waitUntil(() => app.enabled(permissions) && app.shows("id:agent-error"));
      expect(app.texts(permissions)).toContain("Ask");
      expect(app.shows("id:agent-mode-chip")).toBe(true);
      expect(app.shows(model)).toBe(true);
      await app.waitFor("id:agent-retry");
      await app.press("id:agent-retry");
      await app.waitUntil(() => app.enabled(permissions) && !app.count("id:agent-error"));
      expect(app.enabled("id:agent-mode-chip")).toBe(true);
    }
  } finally { app.dispose(); }
}, 30000);

test("default permission selection persists and only takes effect for new sessions", async () => {
  const app = await workspace({ agentPermissionMode: undefined });
  try {
    await app.waitFor(model);
    expect(app.texts(permissions)).toContain("Sandbox");
    await app.press("id:agent-settings");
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
    // Establish the CLI report while its terminal is still in front, so a
    // late initial report cannot race the approval toast under test.
    await app.press("id:toolbar-activity");
    await app.waitUntil(() => app.texts("id:activity-popover").join(" ").includes("CLI work"));
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.count("id:activity-popover"));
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
