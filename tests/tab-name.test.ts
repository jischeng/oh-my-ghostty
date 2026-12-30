// What a tab is called: at a shell prompt its folder, with the folder it is
// in beside it; a program keeps its own title and its folder.

import { homedir } from "os";
import { expect, test } from "nsh/test";
import type { PaneInfo, TabInfo } from "../src/nex/types";
import {
  paneTitle,
  paneTitleParts,
  paneTooltip,
  shortRemotePath,
  sidebarDetail,
  tabPaneTitleParts,
  tabTitle,
  tabTooltip,
  titleProvider,
} from "../src/workspace/titles";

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

function remotePane(
  overrides: Partial<PaneInfo> = {},
  host = "cloud",
  state: PaneInfo["context"]["state"] = "Ready",
): PaneInfo {
  return pane({
    id: 2,
    program: "omgd",
    title: "omgd",
    cwd: "/home/chengjisheng",
    at_prompt: false,
    context: { location: { Ssh: { host, session: "sess-1" } }, state, generation: "ssh-1" },
    ...overrides,
  });
}

function fakeTab(focused: number, name: string | null = null): TabInfo {
  return { id: 10, name, layout: { Pane: focused }, focused, zoomed: null, muted: false, floats: [] };
}

test("shortRemotePath abbreviates remote home directories without consulting the local home dir", () => {
  expect(shortRemotePath("/home/chengjisheng", "cloud")).toBe("~");
  expect(shortRemotePath("/home/chengjisheng/", "cloud")).toBe("~");
  expect(shortRemotePath("/home/chengjisheng/code/oh-my-ghostty-nex", "cloud")).toBe("~/code/oh-my-ghostty-nex");
  expect(shortRemotePath("/Users/dev/work", "dev@mac-mini")).toBe("~/work");
  expect(shortRemotePath("/Users/Shared/work", "mac-mini")).toBe("/Users/Shared/work");
  expect(shortRemotePath("/root", "cloud")).toBe("~");
  expect(shortRemotePath("/root/deploy", "root@prod:2222")).toBe("~/deploy");
  expect(shortRemotePath("/root-backup", "cloud")).toBe("/root-backup");
  expect(shortRemotePath("/home/alice/repo", "alice@build")).toBe("~/repo");
  expect(shortRemotePath("/home/bob/repo", "alice@build")).toBe("/home/bob/repo");
  expect(shortRemotePath("/home/chengjisheng-extra", "chengjisheng@cloud")).toBe("/home/chengjisheng-extra");
  expect(shortRemotePath("/home/other/repo", "cloud", "chengjisheng@cloud: /home/other/repo")).toBe("/home/other/repo");
  expect(shortRemotePath("/tmp/work", "cloud")).toBe("/tmp/work");
  expect(shortRemotePath("/home", "cloud")).toBe("/home");
  expect(shortRemotePath("/", "cloud")).toBe("/");
});

test("managed remote shell tabs match local tab presentation without repeating the host", () => {
  const homeShell = remotePane({ cwd: "/home/chengjisheng", title: "chengjisheng@cloud: ~" });
  expect(tabPaneTitleParts(homeShell, "connected")).toEqual({ main: "~", detail: "" });
  expect(tabPaneTitleParts(remotePane({ cwd: "/home/chengjisheng", title: "omgd" }), "connected")).toEqual({ main: "~", detail: "" });
  expect(tabPaneTitleParts(remotePane({ cwd: "/home/chengjisheng", title: "~" }), "connected")).toEqual({ main: "~", detail: "" });

  const repoShell = remotePane({
    cwd: "/home/chengjisheng/code/oh-my-ghostty-nex",
    title: "..ghostty-nex",
  });
  expect(tabPaneTitleParts(repoShell, "connected")).toEqual({ main: "oh-my-ghostty-nex", detail: "~/code/" });
  expect(sidebarDetail("~/code/", "oh-my-ghostty-nex")).toBe("");

  const shortRepo = remotePane({ cwd: "/home/chengjisheng/code/nex", title: "~/code/nex" });
  expect(tabPaneTitleParts(shortRepo, "connected")).toEqual({ main: "nex", detail: "~/code/" });
  expect(sidebarDetail("~/code/", "nex")).toBe("code");

  expect(tabPaneTitleParts(remotePane({ cwd: "/tmp/work/nex", title: "zsh" }), "connected")).toEqual({ main: "nex", detail: "/tmp/work/" });
  expect(tabPaneTitleParts(remotePane({ cwd: "/", title: "omgd" }), "connected")).toEqual({ main: "/", detail: "" });
});

test("managed remote running programs, renames, tooltips and pane headers stay clean and informative", () => {
  const claude = remotePane({
    title: "✳ Claude Code",
    cwd: "/home/chengjisheng/code/nex",
  });
  expect(tabPaneTitleParts(claude, "connected")).toEqual({ main: "✳ Claude Code", detail: "~/code/nex" });
  expect(paneTitleParts(claude, "connected")).toEqual({ main: "✳ Claude Code · cloud", detail: "~/code/nex" });
  expect(paneTitle(claude, "connected")).toBe("✳ Claude Code · cloud · ~/code/nex");
  expect(paneTooltip(claude, "connected")).toBe("✳ Claude Code · cloud · /home/chengjisheng/code/nex");
  expect(tabTooltip(fakeTab(claude.id), () => claude, "connected")).toBe("✳ Claude Code · cloud · /home/chengjisheng/code/nex");

  const codex = remotePane({
    title: "omgd",
    cwd: "/home/chengjisheng/code/nex",
    program_status: { app: "codex", title: "Implementing tests" },
  });
  expect(tabPaneTitleParts(codex, "connected")).toEqual({ main: "Implementing tests", detail: "~/code/nex" });
  expect(paneTitleParts(codex, "connected")).toEqual({ main: "Implementing tests · cloud", detail: "~/code/nex" });

  const nvim = remotePane({
    title: "nvim ~/code/nex/App.tsx",
    cwd: "/home/chengjisheng/code/nex",
  });
  expect(tabPaneTitleParts(nvim, "connected")).toEqual({ main: "nvim ~/code/nex/App.tsx", detail: "" });

  const renamed = remotePane({ name: "deploy", cwd: "/home/chengjisheng" });
  expect(tabPaneTitleParts(renamed, "connected")).toEqual({ main: "deploy", detail: "" });
  expect(paneTitleParts(renamed, "connected")).toEqual({ main: "deploy · cloud", detail: "" });
  expect(tabTooltip(fakeTab(renamed.id), () => renamed, "connected")).toBe("deploy · cloud · /home/chengjisheng");

  const homeShell = remotePane({ cwd: "/home/chengjisheng", title: "omgd" });
  expect(paneTitleParts(homeShell, "connected")).toEqual({ main: "cloud", detail: "~" });
  expect(paneTooltip(homeShell, "connected")).toBe("cloud · /home/chengjisheng");
  expect(tabTitle(fakeTab(homeShell.id), () => homeShell, "connected")).toBe("~");
  expect(tabTooltip(fakeTab(homeShell.id), () => homeShell, "connected")).toBe("cloud · /home/chengjisheng");

  // AI auto-title provider applies identically on managed remote panes.
  try {
    titleProvider.set(() => "Fix auth flow");
    expect(tabPaneTitleParts(homeShell, "connected")).toEqual({ main: "Fix auth flow", detail: "~" });
    expect(paneTitleParts(homeShell, "connected")).toEqual({ main: "Fix auth flow · cloud", detail: "~" });
  } finally {
    titleProvider.set(null);
  }
});

test("managed remote offline states and unmanaged ad-hoc ssh remain clearly surfaced", () => {
  const reconnecting = remotePane({ cwd: "" }, "cloud", "Reconnecting");
  expect(tabPaneTitleParts(reconnecting, "connected")).toEqual({ main: "cloud", detail: "Reconnecting" });
  expect(tabTitle(fakeTab(reconnecting.id), () => reconnecting, "connected")).toBe("cloud · Reconnecting");
  expect(tabTooltip(fakeTab(reconnecting.id), () => reconnecting, "connected")).toBe("cloud · Reconnecting");

  const claudeOffline = remotePane({ title: "✳ Claude Code", cwd: "" }, "cloud", "Reconnecting");
  expect(tabPaneTitleParts(claudeOffline, "connected")).toEqual({ main: "✳ Claude Code", detail: "Reconnecting" });
  expect(paneTitleParts(claudeOffline, "connected")).toEqual({ main: "✳ Claude Code · cloud", detail: "Reconnecting" });

  const serverDown = remotePane({ cwd: "/home/chengjisheng" }, "cloud", "Ready");
  expect(tabPaneTitleParts(serverDown, "disconnected")).toEqual({ main: "cloud", detail: "Server disconnected" });
  expect(tabTooltip(fakeTab(serverDown.id), () => serverDown, "disconnected")).toBe("cloud · Server disconnected");

  const adhocSsh = pane({
    program: "ssh",
    title: "ssh prod-box",
    cwd: "",
    context: { location: "Unknown", state: "Unknown", generation: "" },
  });
  expect(tabPaneTitleParts(adhocSsh, "connected")).toEqual({ main: "ssh prod-box", detail: "" });
  expect(tabTooltip(fakeTab(adhocSsh.id), () => adhocSsh, "connected")).toBe("ssh prod-box");
});
