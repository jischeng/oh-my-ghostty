// Standalone realistic Inspector-sized host harness for real Linux GTK4 + Xvfb
// GUI rendering & visual acceptance of OMG 1.0's Files Inspector (`tests/files-gui.test.tsx`).
//
// Mounts `<FilesInspector>` in an authentic right-hand Inspector column beside a
// simulated terminal workspace without touching `App.tsx`, supporting:
// - Dark & Light themes
// - Standard (~312px) and narrow (~220px) Inspector widths
// - Rich showcase repo (expanded folders, icons, Git M/A/D/U/R/! badges & dir rollups, CJK, spaces, quotes, symlinks)
// - Large 1,200-entry directory (smooth scrolling & virtualization)
// - Real remote SSH directory from `omg-ssh-test` via Protocol 9 `Nex` + `createNexFilesHostAdapter`
// - Context menu & search/filter active
// - Rapid target switching, disconnected & remote transport-error states (no local fallback)

import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { exitFixtureShell } from "./ssh-fixture-shell";
import {
  createFilesController,
  createMockFilesHostAdapter,
  createNexFilesHostAdapter,
  FilesInspector,
  type CommandResult,
  type FilesHostAdapter,
  type PaneTarget,
  type TargetStatus,
} from "../src/extensions/files";
import { newRemoteTab, newSession } from "../src/nex/actions";
import {
  currentSessionId,
  focusedPaneTarget,
  paneInfo,
  startRex,
  status,
} from "../src/nex/client";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings, setSetting } from "../src/state/settings";

const enc = (s: string) => Array.from(new TextEncoder().encode(s));

type MockEntry = {
  code: "d" | "f" | "ld" | "lf" | "lb";
  name: string;
  size?: number;
  linkTarget?: string;
};

function encodeListing(entries: MockEntry[]): CommandResult {
  const parts: string[] = ["OMG_FILES_V1", "OK", `${entries.length}:0`];
  for (const e of entries) {
    const head = e.size != null ? `${e.code}:${e.size}` : e.code;
    parts.push(head, e.name, e.linkTarget ?? "");
  }
  parts.push("END", "");
  return { code: 0, stdout: enc(parts.join("\0")), stderr: [] };
}

function encodeDirError(tag: "EACCES" | "ENOENT", message: string): CommandResult {
  return {
    code: 0,
    stdout: enc(["OMG_FILES_V1", `ERR:${tag}`, message, "END", ""].join("\0")),
    stderr: [],
  };
}

function encodeGitStatus(repoRoot: string, records: string[]): CommandResult {
  const parts = ["OMG_GIT_V1", "OK", repoRoot, "", ...records, "OMG_GIT_END", ""];
  return { code: 0, stdout: enc(parts.join("\0")), stderr: [] };
}

const SHOWCASE_TARGET: PaneTarget = {
  pane: 101,
  location: "Local",
  cwd: "/workspace/oh-my-ghostty",
  generation: "gui-local-1",
  serverGeneration: 1,
};

const LARGE_TARGET: PaneTarget = {
  pane: 102,
  location: "Local",
  cwd: "/workspace/large-dataset",
  generation: "gui-large-1",
  serverGeneration: 1,
};

const REMOTE_ERR_TARGET: PaneTarget = {
  pane: 103,
  location: { Ssh: { host: "omg-ssh-test", session: "pty-err-1" } },
  cwd: "/srv/gpu-cluster/model",
  generation: "gui-remote-err-1",
  serverGeneration: 1,
};

const RAPID_B_TARGET: PaneTarget = {
  pane: 104,
  location: { Ssh: { host: "build-node-02", session: "pty-b-1" } },
  cwd: "/srv/pipeline",
  generation: "gui-rapid-b-1",
  serverGeneration: 1,
};

const LARGE_ENTRIES: MockEntry[] = Array.from({ length: 1200 }, (_, i) => ({
  code: i < 12 ? "d" : "f",
  name: i < 12 ? `shard-${String(i + 1).padStart(2, "0")}` : `frame_${i + 1}.parquet`,
  size: i < 12 ? undefined : 4096 + i * 17,
}));

const MOCK_DIRS: Record<string, MockEntry[] | { err: "EACCES"; msg: string }> = {
  "/workspace": [
    { code: "d", name: "oh-my-ghostty" },
    { code: "d", name: "large-dataset" },
    { code: "f", name: "notes.md", size: 120 },
  ],
  "/workspace/oh-my-ghostty": [
    { code: "d", name: "src" },
    { code: "d", name: "crates" },
    { code: "d", name: "docs" },
    { code: "d", name: "中文资料" },
    { code: "ld", name: "current-build", linkTarget: "./crates" },
    { code: "d", name: "restricted" },
    { code: "f", name: ".env.local", size: 42 },
    { code: "f", name: ".gitignore", size: 180 },
    { code: "f", name: "Cargo.toml", size: 640 },
    { code: "f", name: "package.json", size: 820 },
    { code: "f", name: "file2.ts", size: 210 },
    { code: "f", name: "file10.ts", size: 340 },
    { code: "f", name: "README.md", size: 2048 },
    { code: "f", name: "设计规范 & 验收清单.md", size: 1520 },
    { code: "f", name: "very-long-configuration-module-name-for-narrow-truncation-check.config.ts", size: 960 },
    { code: "lf", name: "latest.log", size: 88, linkTarget: "logs/run.log" },
    { code: "lb", name: "broken-link.txt", linkTarget: "missing/target.txt" },
  ],
  "/workspace/oh-my-ghostty/src": [
    { code: "d", name: "extensions" },
    { code: "f", name: "App.tsx", size: 4120 },
    { code: "f", name: "theme.json", size: 3100 },
  ],
  "/workspace/oh-my-ghostty/src/extensions": [
    { code: "f", name: "FilesInspector.tsx", size: 18400 },
    { code: "f", name: "controller.ts", size: 14200 },
    { code: "f", name: "provider.ts", size: 12100 },
  ],
  "/workspace/oh-my-ghostty/crates": [
    { code: "f", name: "lib.rs", size: 2560 },
    { code: "f", name: "proto.rs", size: 4920 },
  ],
  "/workspace/oh-my-ghostty/docs": [
    { code: "f", name: "DESIGN.md", size: 3800 },
    { code: "f", name: "remote-runtime.md", size: 2900 },
  ],
  "/workspace/oh-my-ghostty/中文资料": [
    { code: "f", name: "远程开发说明 2026.md", size: 760 },
    { code: "f", name: "release 'v1.0' notes.txt", size: 540 },
  ],
  "/workspace/oh-my-ghostty/restricted": {
    err: "EACCES",
    msg: "Permission denied: /workspace/oh-my-ghostty/restricted",
  },
  "/workspace/large-dataset": LARGE_ENTRIES,
  "/srv/pipeline": [
    { code: "d", name: "jobs" },
    { code: "f", name: "deploy.sh", size: 410 },
    { code: "f", name: "pipeline.yaml", size: 880 },
  ],
};

function GuiPill(props: { testID: string; label: string; active?: boolean; onPress: () => void }) {
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`h-[20px] px-2 rounded-[4px] items-center justify-center border ${
        props.active
          ? "bg-primary border-primary"
          : "bg-button border-separator hover:bg-tab-hover"
      }`}
    >
      <Text
        class={`text-[10px] font-medium ${
          props.active ? "text-primary-foreground" : "text-foreground"
        }`}
        style={{ numberOfLines: 1 }}
      >
        {props.label}
      </Text>
    </View>
  );
}

function FilesGuiHarness() {
  void loadSettings();
  applyAppearance();

  const inspectorWidth = signal(312);
  const themeMode = signal<"dark" | "light">("dark");
  const modeLabel = signal("Showcase (Dark)");
  const sshState = signal("idle");
  const lastAction = signal("none");

  const mockAdapter = createMockFilesHostAdapter({
    initialTarget: SHOWCASE_TARGET,
    async runPaneCommand(target, argv) {
      const script = argv[2] ?? "";
      if (target.pane === REMOTE_ERR_TARGET.pane) {
        if (script.includes("OMG_FILES_V1")) {
          throw new Error("SSH channel disconnected: connection reset by peer");
        }
        return null;
      }
      if (script.includes("OMG_FILES_V1")) {
        const dirPath = argv[4] ?? "";
        const entry = MOCK_DIRS[dirPath];
        if (!entry) return encodeDirError("ENOENT", `Not found: ${dirPath}`);
        if (!Array.isArray(entry)) return encodeDirError(entry.err, entry.msg);
        return encodeListing(entry);
      }
      if (script.includes("OMG_GIT_V1")) {
        const dirPath = argv[4] ?? "";
        if (dirPath.startsWith("/workspace/oh-my-ghostty")) {
          return encodeGitStatus("/workspace/oh-my-ghostty", [
            " M file2.ts",
            "A  Cargo.toml",
            "R  package.json",
            "package.old.json",
            "?? 设计规范 & 验收清单.md",
            " M src/App.tsx",
            "A  src/extensions/FilesInspector.tsx",
            "UU crates/proto.rs",
            " M 中文资料/远程开发说明 2026.md",
          ]);
        }
        if (dirPath.startsWith("/srv/pipeline")) {
          return encodeGitStatus("/srv/pipeline", [" M deploy.sh"]);
        }
        return { code: 0, stdout: enc("OMG_GIT_V1\0NOT_REPO\0END\0"), stderr: [] };
      }
      return { code: 0, stdout: enc("OMG_LOCATE_V1\x00OK\x001:0\x00END\x00"), stderr: [] };
    },
    onOpenFile(target, path) {
      const host = target.location === "Local" ? "Local" : target.location.Ssh.host;
      lastAction.set(`open:${host}:${path}`);
    },
    onInsertPath(target, path) {
      const host = target.location === "Local" ? "Local" : target.location.Ssh.host;
      lastAction.set(`insert:${host}:${path}`);
    },
    onClose() {
      lastAction.set("close");
    },
  });

  const activeAdapter = signal<FilesHostAdapter>(mockAdapter);

  let realSshAdapter: FilesHostAdapter | null = null;
  let remoteTarget: PaneTarget | null = null;

  const connectRealSsh = async () => {
    sshState.set("connecting");
    modeLabel.set("Real SSH (omg-ssh-test)");
    try {
      if (!remoteTarget) {
        await startRex();
        const deadline = Date.now() + 15_000;
        while (status().state !== "connected" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 40));
        }
        const sid = await newSession("gui-ssh");
        if (sid != null) {
          currentSessionId.set(sid);
          // Wait for initial local pane before opening SSH tab.
          const t0 = Date.now() + 8_000;
          while (!focusedPaneTarget() && Date.now() < t0) {
            await new Promise((r) => setTimeout(r, 40));
          }
          await newRemoteTab(sid, "omg-ssh-test");
          const t1 = Date.now() + 20_000;
          while (Date.now() < t1) {
            const target = focusedPaneTarget();
            if (target && typeof target.location === "object" && target.location.Ssh.host === "omg-ssh-test") {
              remoteTarget = target;
              break;
            }
            await new Promise((r) => setTimeout(r, 50));
          }
        }
      }
      if (!remoteTarget) {
        sshState.set("error");
        return;
      }
      if (!realSshAdapter) {
        realSshAdapter = createNexFilesHostAdapter({
          onOpenFile: (target, path) => {
            const host = target.location === "Local" ? "Local" : target.location.Ssh.host;
            lastAction.set(`open:${host}:${path}`);
          },
          onInsertPath: (target, path) => {
            const host = target.location === "Local" ? "Local" : target.location.Ssh.host;
            lastAction.set(`insert:${host}:${path}`);
          },
          onClose: () => lastAction.set("close"),
        });
      }
      activeAdapter.set(realSshAdapter);
      sshState.set("ready");
    } catch (e) {
      sshState.set(`error:${String(e)}`);
    }
  };

  const switchMock = (label: string, fn: () => void) => {
    modeLabel.set(label);
    activeAdapter.set(mockAdapter);
    fn();
    if (remoteTarget) {
      const target = remoteTarget;
      remoteTarget = null;
      sshState.set("closing");
      void exitFixtureShell(target, paneInfo, status()).then(() => sshState.set("closed"),
        e => sshState.set(`error:${String(e)}`));
    }
  };

  const setTheme = (mode: "dark" | "light") => {
    themeMode.set(mode);
    setSetting("colorScheme", mode);
  };

  // Expose a helper reference only for type hygiene check (unused runtime).
  void createFilesController;

  return (
    <Window id="main" title="OMG 1.0 — Files Inspector Visual Acceptance">
      <View testID="gui-root" class="flex-1 flex-row bg-chrome overflow-hidden">
        {/* Left simulated terminal workspace */}
        <View class="flex-1 p-2 gap-2 min-w-0">
          <View class="flex-1 bg-pane border border-pane-border rounded-(--radius-pane) overflow-hidden">
            {/* Simulated pane header */}
            <View class="h-8 px-3 flex-row items-center justify-between border-b border-pane-border">
              <Text class="text-[12px] font-medium text-foreground">
                {`zsh — ${modeLabel()}`}
              </Text>
              <Text testID="gui-ssh-state" class="font-mono text-[10px] text-fg-muted">
                {`ssh:${sshState()}`}
              </Text>
            </View>

            {/* Simulated terminal content + QA scenario switcher */}
            <View class="flex-1 p-3 gap-3 justify-between">
              <View class="gap-1">
                <Text class="font-mono text-[12px] text-status-done">
                  omg@cloud ~/workspace/oh-my-ghostty (nex/files-inspector)
                </Text>
                <Text class="font-mono text-[12px] text-foreground">
                  $ omg-dev test-gui tests/files-gui.test.tsx
                </Text>
                <Text class="font-mono text-[11px] text-fg-secondary">
                  Inspecting real GTK4 layout, contrast, truncation, virtualization & SSH safety.
                </Text>
                <Text testID="gui-last-action" class="font-mono text-[11px] text-link pt-1">
                  {`action:${lastAction()}`}
                </Text>
              </View>

              <View class="gap-1.5 pt-2 border-t border-separator">
                <Text class="text-[10px] font-semibold text-fg-muted">QA SCENARIOS</Text>
                <View class="flex-row flex-wrap gap-1">
                  <GuiPill
                    testID="gui-btn-dark"
                    label="Dark"
                    active={themeMode() === "dark"}
                    onPress={() => setTheme("dark")}
                  />
                  <GuiPill
                    testID="gui-btn-light"
                    label="Light"
                    active={themeMode() === "light"}
                    onPress={() => setTheme("light")}
                  />
                  <GuiPill
                    testID="gui-btn-w312"
                    label="312px"
                    active={inspectorWidth() === 312}
                    onPress={() => inspectorWidth.set(312)}
                  />
                  <GuiPill
                    testID="gui-btn-w220"
                    label="220px"
                    active={inspectorWidth() === 220}
                    onPress={() => inspectorWidth.set(220)}
                  />
                  <GuiPill
                    testID="gui-btn-showcase"
                    label="Showcase"
                    onPress={() =>
                      switchMock("Showcase", () => mockAdapter.setTarget(SHOWCASE_TARGET))
                    }
                  />
                  <GuiPill
                    testID="gui-btn-large"
                    label="Large 1200"
                    onPress={() =>
                      switchMock("Large 1,200 Entries", () => mockAdapter.setTarget(LARGE_TARGET))
                    }
                  />
                  <GuiPill
                    testID="gui-btn-real-ssh"
                    label="Real SSH"
                    onPress={() => void connectRealSsh()}
                  />
                  <GuiPill
                    testID="gui-btn-rapid-switch"
                    label="Rapid Switch"
                    onPress={() => {
                      activeAdapter.set(mockAdapter);
                      mockAdapter.setTarget(SHOWCASE_TARGET);
                      mockAdapter.setTarget(RAPID_B_TARGET);
                      mockAdapter.setTarget(REMOTE_ERR_TARGET);
                      modeLabel.set("Remote Error (No Local Fallback)");
                    }}
                  />
                  <GuiPill
                    testID="gui-btn-disconnected"
                    label="Disconnected"
                    onPress={() =>
                      switchMock("SSH Disconnected", () => {
                        const statusObj: TargetStatus = {
                          kind: "disconnected",
                          target: null,
                          isRemote: true,
                          hostLabel: "omg-ssh-test",
                          message: "Disconnected from omg-ssh-test. Local files are not shown.",
                        };
                        mockAdapter.setTargetStatus(statusObj);
                      })
                    }
                  />
                </View>
              </View>
            </View>
          </View>
        </View>

        {/* Right authentic Inspector column */}
        <View
          testID="gui-inspector-column"
          class="bg-chrome border-l border-pane-border overflow-hidden shrink-0"
          style={{ width: inspectorWidth(), flexShrink: 0 }}
        >
          <FilesInspector
            adapter={activeAdapter()}
            width={inspectorWidth()}
          />
        </View>
      </View>
    </Window>
  );
}

mount(FilesGuiHarness);
