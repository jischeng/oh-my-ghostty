import { expect, test } from "nsh/test";
import { classicAgentIcons } from "../src/extensions/agent-icons/classic";
import type { Layout, PaneInfo, TabInfo } from "../src/nex/types";
import { agentIconThemes, agentNames, currentAgentIcons, registerAgentIcons, type AgentKind } from "../src/state/agentIcons";
import { resetSettings, setSetting, setStatusSetting } from "../src/state/settings";
import { agentMark, identifyProgram } from "../src/ui/program-icon";
import { paneMarkTone } from "../src/ui/tab-icon";
import { MAP_HEIGHT, MAP_WIDTH, paneIconSlots } from "../src/ui/tab-icon-layout";
import { tabPaneSummary } from "../src/workspace/titles";

const pane = (program: string, title = "") => ({ program, title, name: null });

test("the classic pack covers the old agent roster and aliases while Gemini keeps its Nex mark", () => {
  const marks = classicAgentIcons.marks;
  expect(Object.keys(marks).sort()).toEqual([
    "amp", "antigravity", "claude", "cline", "codex", "copilot", "crush", "cursor", "devin", "droid", "grok",
    "hermes", "kimi", "omp", "opencode", "pi", "qoder", "qodercn", "qwen", "reasonix", "trae",
  ]);
  expect(new Set(Object.values(marks).map(asset => asset.url)).size).toBe(20);
  expect(marks.qoder?.url).toBe(marks.qodercn?.url);
  for (const id of Object.keys(marks) as AgentKind[]) {
    expect(identifyProgram(pane(id))).toBe(id);
    expect(identifyProgram(pane("zsh", agentNames[id]))).toBe(id);
    expect(marks[id]!.url.length).toBeGreaterThan(0);
  }
  expect(marks.gemini).toBeUndefined();
  for (const [name, id] of Object.entries({
    "/usr/local/bin/agy": "antigravity", "C:\\CLI\\Claude-Code.EXE": "claude",
    "qoder-cn": "qodercn", qoderclicn: "qodercn", qodercli: "qoder", "trae-cli": "trae",
    "cursor-agent": "cursor", "pi-coding-agent": "pi", "oh-my-pi": "omp", "qwen-code": "qwen",
  })) expect(identifyProgram(pane(name))).toBe(id);
  expect(identifyProgram(pane("zsh", "π-build ~/tools/pi"))).toBe("shell");
  expect(identifyProgram(pane("zsh", "my-amp-project"))).toBe("shell");
  expect(identifyProgram(pane("zsh", "ta"))).toBe("shell");
  expect(identifyProgram(pane("codex", "Claude Code"))).toBe("codex");
  const report = { ...pane("node", "Code review"), program_status: { app: "claude-code", title: "Title" } };
  expect(identifyProgram(report)).toBe("claude");
  // Managed remote panes resolve their actual remote program (parity with local panes).
  expect(identifyProgram({ ...report, program: "omgd", context: { location: { Ssh: { host: "test", session: "id" } }, state: "Ready", generation: "1" } })).toBe("claude");
  expect(identifyProgram({ ...pane("omgd", "omgd"), context: { location: { Ssh: { host: "test", session: "id" } }, state: "Ready", generation: "1" } })).toBe("shell");
  // Unmanaged ad-hoc ssh under This Mac keeps the ssh icon.
  expect(identifyProgram({ ...pane("ssh", "ssh prod"), context: { location: "Unknown", state: "Unknown", generation: "" } })).toBe("ssh");
});

test("enabled packs have independent IDs, partial overrides, reversible unload and no duplicate entries", () => {
  const removeClassic = registerAgentIcons(classicAgentIcons);
  const partial = { id: "test", label: "Test", marks: { codex: classicAgentIcons.marks.claude } };
  const remove = registerAgentIcons(partial);
  try {
    expect(themeIds()).toEqual(["nex", "omg-classic", "test"]);
    expect(() => registerAgentIcons(partial)).toThrow("duplicate");
    expect(agentMark("codex")).toBe(classicAgentIcons.marks.codex!.url);
    expect(agentMark("git")).toBeUndefined();
    expect(agentMark("gemini")).toBeUndefined();
    setSetting("agentIconTheme", "test");
    expect(agentMark("codex")).toBe(classicAgentIcons.marks.claude!.url);
    expect(agentMark("claude")).toBeUndefined();
    remove();
    expect(currentAgentIcons().id).toBe("nex");
    expect(agentMark("codex")).toBeUndefined();
    setSetting("agentIconTheme", "missing");
    expect(currentAgentIcons().id).toBe("nex");
    setSetting("agentIconTheme", "omg-classic");
    removeClassic();
    expect(agentMark("claude")).toBeUndefined();
    const again = registerAgentIcons(classicAgentIcons);
    expect(agentMark("claude")).toBe(classicAgentIcons.marks.claude!.url);
    again();
  } finally {
    remove();
    removeClassic();
    resetSettings(["agentIconTheme"]);
  }
  expect(themeIds()).toEqual(["nex"]);
  function themeIds() { return agentIconThemes().map(t => t.value); }
});

const leaf = (id: number): Layout => ({ Pane: id });
const split = (axis: "Horizontal" | "Vertical", children: Layout[]): Layout =>
  ({ Split: { axis, children: children.map(child => [1 / children.length, child]) } });
const row = (...ids: number[]) => split("Horizontal", ids.map(leaf));
const column = (...ids: number[]) => split("Vertical", ids.map(leaf));

test("maps three columns, two rows, either 2x2 split order and nested T layouts without reordering focus", () => {
  const three = paneIconSlots(row(5, 7, 2));
  expect(three.map(m => m.id)).toEqual([5, 7, 2]);
  expect(three[0].top).toBe(three[2].top);
  expect(three[0].left < three[1].left && three[1].left < three[2].left).toBe(true);
  const horizontal = paneIconSlots(split("Vertical", [row(1, 2), row(3, 4)]));
  const vertical = paneIconSlots(split("Horizontal", [column(1, 3), column(2, 4)]));
  expect(horizontal).toHaveLength(4);
  expect(vertical.sort((a,b) => a.id - b.id)).toEqual(horizontal);
  const [a,b,c] = paneIconSlots(split("Horizontal", [leaf(1), column(2, 3)]));
  expect(a.left < b.left && b.left === c.left && b.top < a.top && a.top < c.top).toBe(true);
  const [d,e,f] = paneIconSlots(split("Vertical", [row(1, 2), leaf(3)]));
  expect(d.top < f.top && d.top === e.top && d.left < f.left && f.left < e.left).toBe(true);
  expect(paneIconSlots(row(1,2,3,4,5))).toHaveLength(0);
  expect(paneIconSlots(row(1,2,3), 24)).toHaveLength(0);
});

test("divider extremes and balanced grids keep every mark legible and non-overlapping", () => {
  const skewed: Layout = { Split: { axis: "Horizontal", children: [[0.9, leaf(1)], [0.05, leaf(2)], [0.05, leaf(3)]] } };
  const before = JSON.stringify(skewed);
  for (const tree of [leaf(1), row(1,2), column(1,2), column(1,2,3), skewed,
    split("Vertical", [row(1,2,3,4), row(5,6,7,8)]), split("Horizontal", [column(1,2,3), column(4,5,6)])]) {
    const slots = paneIconSlots(tree);
    expect(slots.length).toBeGreaterThan(0);
    for (const a of slots) {
      expect(a.size >= 8 && a.left >= 0 && a.top >= 0 && a.left + a.size <= MAP_WIDTH && a.top + a.size <= MAP_HEIGHT).toBe(true);
      for (const b of slots) if (a !== b) {
        expect(a.left + a.size <= b.left || b.left + b.size <= a.left || a.top + a.size <= b.top || b.top + b.size <= a.top).toBe(true);
      }
    }
  }
  expect(JSON.stringify(skewed)).toBe(before);
});

test("activity follows per-state visibility and color preferences, and summary uses safe program names", () => {
  const tab: TabInfo = { id: 9, focused: 2, name: null, muted: false, zoomed: null, layout: row(1,2), floats: [] };
  const lookup = (id?: number | null) => ({ ...pane(id === 1 ? "codex" : "claude", "sensitive title"), activity: id === 1 ? "Blocked" : "Idle" }) as PaneInfo;
  try {
    expect(tabPaneSummary(tab, lookup)).toBe("2 panes\nCodex · Blocked\nClaude Code (focused)");
    expect(paneMarkTone("Blocked", false, true)).toBe("status-blocked");
    setStatusSetting("blocked", "showInTabs", false);
    expect(paneMarkTone("Blocked", false, true)).toBe("fg-secondary");
    expect(tabPaneSummary(tab, lookup)).toBe("2 panes\nCodex\nClaude Code (focused)");
    setSetting("tabIconColor", "forActivePanes");
    expect(paneMarkTone("Error", false, true)).toBe("fg-secondary");
    expect(paneMarkTone("Error", true, true)).toBe("status-error");
    setSetting("tabIconColor", "forActiveTabs");
    expect(paneMarkTone("Error", true, false)).toBe("foreground");
    setSetting("tabIconColor", "never");
    expect(paneMarkTone("Error", true, true)).toBe("foreground");
    setSetting("tabIconColor", "always");
    setSetting("activityInTabs", false);
    expect(paneMarkTone("Working", true, true)).toBe("link");
  } finally {
    resetSettings(["tabIconColor", "status", "activityInTabs"]);
  }
});
