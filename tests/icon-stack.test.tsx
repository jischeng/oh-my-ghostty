// Icon stack & program recognition unit tests: classifying panes from
// OSC titles / live foreground programs, ordering stacked pane icons with
// the focused pane in front, tabIconColor modes, and title + cwd pairing.

import { expect, test } from "nsh/test";
import type { PaneInfo, TabInfo } from "../src/nex/types";
import { setSetting } from "../src/state/settings";
import { identifyProgram, stackLayerGeometry, tabStackPanes, tileColored } from "../src/ui/program-icon";
import { paneWireframeCells, WIREFRAME_HEIGHT, WIREFRAME_WIDTH } from "../src/ui/tab-icon-layout";
import { paneTitleParts } from "../src/workspace/titles";

function fakePane(id: number, overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    id,
    name: null,
    title: "zsh",
    cwd: "/tmp/project",
    program: "zsh",
    pid: null,
    cols: 80,
    rows: 24,
    exited: null,
    activity: "Idle",
    activity_message: null,
    progress: null,
    bell: false,
    owner: null,
    last_output_ms: 0,
    at_prompt: true,
    context: { location: "Local", state: "Ready", generation: "test" },
    ...overrides,
  };
}

test("identifyProgram matches agents, editors, tools and falls back to shell", () => {
  expect(identifyProgram(fakePane(1, { title: "Antigravity" }))).toBe("antigravity");
  expect(identifyProgram(fakePane(1, { title: "zsh", program: "agy" }))).toBe("antigravity");
  expect(identifyProgram(fakePane(1, { title: "✳ Claude Code" }))).toBe("claude");
  expect(identifyProgram(fakePane(1, { title: "codex ~/work/nex", program: "codex" }))).toBe("codex");
  expect(identifyProgram(fakePane(1, { title: "gemini", program: "gemini" }))).toBe("gemini");
  expect(identifyProgram(fakePane(1, { title: "nvim src/App.tsx", program: "nvim" }))).toBe("editor");
  expect(identifyProgram(fakePane(1, { title: "lazygit", program: "lazygit" }))).toBe("git");
  expect(identifyProgram(fakePane(1, { title: "docker compose logs", program: "docker" }))).toBe("docker");
  expect(identifyProgram(fakePane(1, { title: "ssh prod", program: "ssh" }))).toBe("ssh");
  expect(identifyProgram(fakePane(1, { title: "nsh", program: "nsh" }))).toBe("build");
  expect(identifyProgram(fakePane(1, { title: "python3", program: "python3" }))).toBe("runtime");
  expect(identifyProgram(fakePane(1, { title: "zsh", program: "zsh" }))).toBe("shell");
  expect(identifyProgram(undefined)).toBe("shell");
});

test("tabStackPanes places the focused pane first and caps at tabIconCount", () => {
  const panes = new Map<number, PaneInfo>([
    [1, fakePane(1, { title: "Antigravity", program: "agy" })],
    [2, fakePane(2, { title: "nsh", program: "nsh" })],
    [3, fakePane(3, { title: "zsh", program: "zsh" })],
    [4, fakePane(4, { title: "nvim", program: "nvim" })],
  ]);
  const tab: TabInfo = {
    id: 10,
    name: null,
    focused: 3,
    zoomed: null,
    muted: false,
    floats: [],
    layout: {
      Split: {
        axis: "Horizontal",
        children: [
          [0.5, { Pane: 1 }],
          [
            0.5,
            {
              Split: {
                axis: "Vertical",
                children: [
                  [0.34, { Pane: 2 }],
                  [0.33, { Pane: 3 }],
                  [0.33, { Pane: 4 }],
                ],
              },
            },
          ],
        ],
      },
    },
  };

  // Focused pane (3: zsh) jumps to front; remaining panes follow layout order up to 3.
  const stack3 = tabStackPanes(tab, 3, (id) => panes.get(id));
  expect(stack3.map((p) => p?.id)).toEqual([3, 1, 2]);

  // Switching focus to Antigravity (1) brings it to front and shifts others behind.
  const focusedAg = tabStackPanes({ ...tab, focused: 1 }, 3, (id) => panes.get(id));
  expect(focusedAg.map((p) => p?.id)).toEqual([1, 2, 3]);

  // Respects tabIconCount = 1 and 2.
  expect(tabStackPanes(tab, 1, (id) => panes.get(id)).map((p) => p?.id)).toEqual([3]);
  expect(tabStackPanes(tab, 2, (id) => panes.get(id)).map((p) => p?.id)).toEqual([3, 1]);
});

test("tileColored honours all four tabIconColor settings", () => {
  setSetting("tabIconColor", "always");
  expect([tileColored(0, true), tileColored(1, true), tileColored(0, false)]).toEqual([true, true, true]);

  setSetting("tabIconColor", "forActiveTabs");
  expect([tileColored(0, true), tileColored(1, true), tileColored(0, false)]).toEqual([true, true, false]);

  setSetting("tabIconColor", "forActivePanes");
  expect([tileColored(0, true), tileColored(1, true), tileColored(0, false)]).toEqual([true, false, false]);

  setSetting("tabIconColor", "never");
  expect([tileColored(0, true), tileColored(1, true), tileColored(0, false)]).toEqual([false, false, false]);

  setSetting("tabIconColor", "always");
});

test("paneTitleParts appends cwd detail to pathless program titles like Antigravity", () => {
  const ag = fakePane(1, { title: "Antigravity", program: "agy", cwd: "/tmp/nsh" });
  expect(paneTitleParts(ag)).toEqual({ main: "Antigravity", detail: "/tmp/nsh" });

  // Titles that already contain a path do not repeat cwd.
  const withPath = fakePane(2, { title: "jason@mac:~/work/nex", program: "zsh", cwd: "/tmp/nex" });
  expect(paneTitleParts(withPath)).toEqual({ main: "jason@mac:~/work/nex", detail: "" });

  // Plain foreground commands show program + cwd.
  const cmd = fakePane(3, { title: "nsh", program: "nsh", cwd: "/tmp/nex" });
  expect(paneTitleParts(cmd)).toEqual({ main: "nsh", detail: "/tmp/nex" });
});

test("stackLayerGeometry fits stacked layers inside a square bounding box with a wider front card", () => {
  const g3 = stackLayerGeometry(22, 3);
  expect(g3.length).toBe(3);
  // Overall stack fills 22×22 square: back2 starts at top=0, front ends at 22.
  expect(g3[2].top).toBe(0);
  expect(g3[0].top + g3[0].height).toBe(22);
  expect(g3[0].width).toBe(22);
  // Front card is wider than it is tall (~4:3 landscape, matching Rex).
  expect(g3[0].width > g3[0].height).toBe(true);
  // Progressive width narrowing from front to back.
  expect(g3[0].width > g3[1].width).toBe(true);
  expect(g3[1].width > g3[2].width).toBe(true);

  // One alone is landscape too, in the middle.
  const [g1] = stackLayerGeometry(22, 1);
  expect([g1.width, g1.height, g1.left, g1.top]).toEqual([20, 16, 1, 3]);

  const g2 = stackLayerGeometry(22, 2);
  expect(g2[1].top).toBe(0);
  expect(g2[0].top + g2[0].height).toBe(22);
  expect(g2[0].width > g2[0].height).toBe(true);
});

test("paneWireframeCells keeps every split pane non-overlapping inside a fixed 22x20 mini-window", () => {
  const leaf = (id: number) => ({ Pane: id });
  const dense = {
    Split: {
      axis: "Vertical" as const,
      children: [
        [0.5, { Split: { axis: "Horizontal" as const, children: [[0.25, leaf(1)], [0.25, leaf(2)], [0.25, leaf(3)], [0.25, leaf(4)]] } }],
        [0.5, { Split: { axis: "Horizontal" as const, children: [[0.34, leaf(5)], [0.33, leaf(6)], [0.33, leaf(7)]] } }],
      ],
    },
  };
  const cells = paneWireframeCells(dense);
  expect(cells.map((c) => c.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  for (const a of cells) {
    expect(a.left >= 0 && a.top >= 0 && a.width >= 1.5 && a.height >= 1.5).toBe(true);
    expect(a.left + a.width <= WIREFRAME_WIDTH && a.top + a.height <= WIREFRAME_HEIGHT).toBe(true);
    for (const b of cells) {
      if (a === b) continue;
      expect(a.left + a.width <= b.left || b.left + b.width <= a.left || a.top + a.height <= b.top || b.top + b.height <= a.top).toBe(true);
    }
  }
});
