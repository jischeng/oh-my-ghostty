// What a tab is called: at a shell prompt its folder, with the folder it is
// in beside it; a program keeps its own title and its folder.

import { homedir } from "os";
import { expect, test } from "nsh/test";
import type { PaneInfo } from "../src/nex/types";
import { sidebarDetail, tabPaneTitleParts } from "../src/workspace/titles";

function pane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    id: 1,
    name: null,
    title: "zsh",
    cwd: "/tmp/work/nex",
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

const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "");

test("a shell at its prompt names the tab after its folder, the parent path beside it", () => {
  expect(tabPaneTitleParts(pane())).toEqual({ main: "nex", detail: "/tmp/work/" });
  expect(tabPaneTitleParts(pane({ cwd: `${home}/projects/nex` }))).toEqual({ main: "nex", detail: "~/projects/" });
  expect(tabPaneTitleParts(pane({ program: "-bash", title: "peng@mac:~/projects/nex" }))).toEqual({ main: "nex", detail: "/tmp/work/" });
});

test("the home folder and the root have no parent to show", () => {
  expect(tabPaneTitleParts(pane({ cwd: home }))).toEqual({ main: "~", detail: "" });
  expect(tabPaneTitleParts(pane({ cwd: "/" }))).toEqual({ main: "/", detail: "" });
  expect(tabPaneTitleParts(pane({ cwd: "/Users" }))).toEqual({ main: "Users", detail: "/" });
});

test("a program keeps its own title and its folder", () => {
  expect(tabPaneTitleParts(pane({ program: "claude", title: "✳ Claude Code" }))).toEqual({ main: "✳ Claude Code", detail: "/tmp/work/nex" });
  expect(tabPaneTitleParts(pane({ program: "nvim", title: "nvim ~/work/nex/App.tsx" }))).toEqual({ main: "nvim ~/work/nex/App.tsx", detail: "" });
});

test("a pane's own name, or a shell with no folder, is shown as before", () => {
  expect(tabPaneTitleParts(pane({ name: "server" }))).toEqual({ main: "server", detail: "" });
  expect(tabPaneTitleParts(pane({ cwd: "" }))).toEqual({ main: "zsh", detail: "" });
});

test("sidebarDetail shortens parent paths to the immediate folder without mangling non-path status", () => {
  expect(sidebarDetail("~/code/test/", "ghostty-nex")).toBe("test");
  expect(sidebarDetail("/tmp/work/", "nex")).toBe("work");
  expect(sidebarDetail("~/", "projects")).toBe("~");
  expect(sidebarDetail("/", "Users")).toBe("/");
  expect(sidebarDetail("~/code/test/", "oh-my-ghostty-nex")).toBe("");
  expect(sidebarDetail("~/code/test/", "a-very-long-repository-name")).toBe("");
  expect(sidebarDetail("Reconnecting", "prod-box")).toBe("Reconnecting");
  expect(sidebarDetail("", "nex")).toBe("");
});
