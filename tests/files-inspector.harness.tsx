// Standalone NSH test harness for OMG 1.0's Files Inspector UI tests.
//
// Provides a deterministic mock filesystem + Git + shallow-locate provider
// behind `createMockFilesHostAdapter`, switchable scenarios (normal, remote,
// large 1,200-entry dir, empty, hidden-only, root-error, disconnected,
// reconnecting, attention, unmanaged-remote), width presets (220/320),
// Dark/Light theme switching, external focus target, and mount/unmount toggle
// for disposal verification.

import { mount, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { Window } from "nsh/desktop";
import {
  createMockFilesHostAdapter,
  FilesInspector,
  type CommandResult,
  type PaneTarget,
  type TargetStatus,
} from "../src/extensions/files";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings, setSetting } from "../src/state/settings";

const enc = (s: string) => Array.from(new TextEncoder().encode(s));

type MockEntry = {
  code: "d" | "f" | "ld" | "lf" | "lb";
  name: string;
  size?: number;
  linkTarget?: string;
};

function encodeListing(
  entries: MockEntry[],
  opts: { total?: number; truncated?: boolean } = {},
): CommandResult {
  const total = opts.total ?? entries.length;
  const trunc = opts.truncated ? "1" : "0";
  const parts: string[] = ["OMG_FILES_V1", "OK", `${total}:${trunc}`];
  for (const e of entries) {
    const head = e.size != null ? `${e.code}:${e.size}` : e.code;
    parts.push(head, e.name, e.linkTarget ?? "");
  }
  parts.push("END", "");
  return { code: 0, stdout: enc(parts.join("\0")), stderr: [] };
}

function encodeDirError(tag: "EACCES" | "ENOENT" | "ENOTDIR", message: string): CommandResult {
  return {
    code: 0,
    stdout: enc(["OMG_FILES_V1", `ERR:${tag}`, message, "END", ""].join("\0")),
    stderr: [],
  };
}

function encodeGitStatus(
  repoRoot: string,
  prefix: string,
  records: string[],
): CommandResult {
  const parts = ["OMG_GIT_V1", "OK", repoRoot, prefix, ...records, "OMG_GIT_END", ""];
  return { code: 0, stdout: enc(parts.join("\0")), stderr: [] };
}

function encodeNotGitRepo(): CommandResult {
  return { code: 0, stdout: enc("OMG_GIT_V1\0NOT_REPO\0END\0"), stderr: [] };
}

function encodeShallowLocate(
  matches: Array<{ code: "d" | "f" | "ld" | "lf" | "lb"; rel: string }>,
  scannedDirs = 4,
): CommandResult {
  const parts = ["OMG_LOCATE_V1", "OK", `${scannedDirs}:0`];
  for (const m of matches) {
    parts.push(m.code, m.rel);
  }
  parts.push("END", "");
  return { code: 0, stdout: enc(parts.join("\0")), stderr: [] };
}

const LOCAL_TARGET: PaneTarget = {
  pane: 1,
  location: "Local",
  cwd: "/work/project",
  generation: "local-gen-1",
  serverGeneration: 1,
};

const REMOTE_TARGET: PaneTarget = {
  pane: 2,
  location: { Ssh: { host: "prod-gpu-01", session: "sess-remote-1" } },
  cwd: "/srv/remote-app",
  generation: "remote-gen-1",
  serverGeneration: 1,
};

const LARGE_TARGET: PaneTarget = {
  pane: 3,
  location: "Local",
  cwd: "/work/huge-dir",
  generation: "large-gen-1",
  serverGeneration: 1,
};

const EMPTY_TARGET: PaneTarget = {
  pane: 4,
  location: "Local",
  cwd: "/work/empty-dir",
  generation: "empty-gen-1",
  serverGeneration: 1,
};

const HIDDEN_ONLY_TARGET: PaneTarget = {
  pane: 5,
  location: "Local",
  cwd: "/work/hidden-only",
  generation: "hidden-gen-1",
  serverGeneration: 1,
};

const ROOT_ERROR_TARGET: PaneTarget = {
  pane: 6,
  location: "Local",
  cwd: "/root/secret",
  generation: "err-gen-1",
  serverGeneration: 1,
};

const LARGE_ENTRIES: MockEntry[] = Array.from({ length: 1200 }, (_, i) => ({
  code: "f",
  name: `item-${i + 1}.txt`,
  size: 128,
}));

const LOCAL_DIRS: Record<string, MockEntry[] | { err: "EACCES"; msg: string }> = {
  "/work": [
    { code: "d", name: "project" },
    { code: "d", name: "other-repo" },
    { code: "f", name: "notes.txt", size: 42 },
  ],
  "/work/project": [
    { code: "d", name: "src" },
    { code: "d", name: "docs" },
    { code: "d", name: "locked" },
    { code: "ld", name: "link-dir", linkTarget: "./src" },
    { code: "d", name: ".git" },
    { code: "f", name: ".env", size: 24 },
    { code: "f", name: ".gitignore", size: 50 },
    { code: "f", name: "file10.ts", size: 200 },
    { code: "f", name: "file2.ts", size: 100 },
    { code: "f", name: "README.md", size: 512 },
    { code: "f", name: "中文说明.md", size: 300 },
    { code: "f", name: "hello 'world' 1.txt", size: 64 },
    { code: "lf", name: "latest.log", size: 16, linkTarget: "logs/2026.log" },
    { code: "lb", name: "broken.lnk", linkTarget: "missing/file" },
  ],
  "/work/project/src": [
    { code: "d", name: "nested" },
    { code: "f", name: "app.tsx", size: 1024 },
    { code: "f", name: "utils.ts", size: 512 },
  ],
  "/work/project/src/nested": [
    { code: "f", name: "deep-helper.ts", size: 256 },
  ],
  "/work/project/docs": [
    { code: "f", name: "guide.md", size: 400 },
    { code: "f", name: "design-spec.md", size: 800 },
  ],
  "/work/project/locked": {
    err: "EACCES",
    msg: "Permission denied: /work/project/locked",
  },
  "/work/project/link-dir": [
    { code: "f", name: "linked-entry.ts", size: 88 },
  ],
  "/work/huge-dir": LARGE_ENTRIES,
  "/work/empty-dir": [],
  "/work/hidden-only": [
    { code: "f", name: ".secret-config", size: 12 },
  ],
  "/root/secret": {
    err: "EACCES",
    msg: "Permission denied: /root/secret",
  },
  "/root": [{ code: "d", name: "secret" }],
};

const REMOTE_DIRS: Record<string, MockEntry[]> = {
  "/srv/remote-app": [
    { code: "d", name: "cluster" },
    { code: "f", name: "deploy.sh", size: 320 },
    { code: "f", name: "remote-config.yaml", size: 180 },
  ],
  "/srv/remote-app/cluster": [
    { code: "f", name: "node.json", size: 90 },
  ],
};

function FilesHarness() {
  void loadSettings();
  applyAppearance();

  const panelWidth = signal(310);
  const mounted = signal(true);
  const showClose = signal(true);
  const slowExpand = signal(false);

  const lastOpened = signal("none");
  const lastInserted = signal("none");
  const lastClipboard = signal("none");
  const closeCount = signal(0);
  const listenerSnapshot = signal("0/0/0");
  const externalValue = signal("");

  let resumeListing: (() => void) | undefined;
  const listingPending = signal(false);

  const adapter = createMockFilesHostAdapter({
    initialTarget: LOCAL_TARGET,
    async runPaneCommand(target, argv) {
      const script = argv[2] ?? "";
      // Identify script type: LIST_DIR vs GIT_STATUS vs SHALLOW_LOCATE
      if (script.includes("OMG_FILES_V1")) {
        const dirPath = argv[4] ?? "";
        if (slowExpand() && dirPath.endsWith("/src")) {
          await new Promise<void>(resolve => {
            resumeListing = resolve;
            listingPending.set(true);
          });
          listingPending.set(false);
        }
        if (target.location !== "Local") {
          const entries = REMOTE_DIRS[dirPath];
          if (!entries) return encodeDirError("ENOENT", `Not found: ${dirPath}`);
          return encodeListing(entries);
        }
        const entry = LOCAL_DIRS[dirPath];
        if (!entry) return encodeDirError("ENOENT", `Not found: ${dirPath}`);
        if (!Array.isArray(entry)) return encodeDirError(entry.err, entry.msg);
        return encodeListing(entry);
      }

      if (script.includes("OMG_GIT_V1")) {
        const dirPath = argv[4] ?? "";
        if (target.location !== "Local") {
          return encodeGitStatus("/srv/remote-app", "", [" M deploy.sh"]);
        }
        if (dirPath.startsWith("/work/project")) {
          const prefix =
            dirPath === "/work/project" ? "" : dirPath.slice("/work/project/".length) + "/";
          return encodeGitStatus("/work/project", prefix, [
            " M file2.ts",
            "A  README.md",
            "?? 中文说明.md",
            " M src/app.tsx",
            "UU src/utils.ts",
          ]);
        }
        return encodeNotGitRepo();
      }

      if (script.includes("OMG_LOCATE_V1")) {
        const query = (argv[5] ?? "").toLowerCase();
        const matches: Array<{ code: "d" | "f"; rel: string }> = [];
        if ("deep-helper.ts".includes(query)) {
          matches.push({ code: "f", rel: "src/nested/deep-helper.ts" });
        }
        if ("guide.md".includes(query)) {
          matches.push({ code: "f", rel: "docs/guide.md" });
        }
        if ("design-spec.md".includes(query)) {
          matches.push({ code: "f", rel: "docs/design-spec.md" });
        }
        return encodeShallowLocate(matches, 3);
      }

      return null;
    },
    onOpenFile(target, path) {
      const host = target.location === "Local" ? "Local" : target.location.Ssh.host;
      lastOpened.set(`${host}:${path}`);
    },
    onInsertPath(target, path) {
      const host = target.location === "Local" ? "Local" : target.location.Ssh.host;
      lastInserted.set(`${host}:${path}`);
    },
    onClose() {
      closeCount.update((n) => n + 1);
    },
  });

  // Intercept clipboard writes for deterministic assertions.
  const origWriteClipboard = adapter.writeClipboard.bind(adapter);
  adapter.writeClipboard = (text: string) => {
    origWriteClipboard(text);
    lastClipboard.set(text);
  };

  const setRemoteStatus = (status: TargetStatus) => {
    adapter.setTargetStatus(status);
  };

  const snapshotListeners = () => {
    const c = adapter.getListenerCounts();
    listenerSnapshot.set(`${c.target}/${c.paneEvent}/${c.windowFocus}`);
  };

  return (
    <Window id="main" title="OMG Files Inspector Harness">
      <View testID="harness-root" class="flex-1 bg-background p-2 gap-1.5">
        {/* Scenario & layout controls */}
        <View class="flex-row flex-wrap items-center gap-1 pb-1.5 border-b border-separator">
          <Text
            testID="btn-local"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => adapter.setTarget(LOCAL_TARGET)}
          >
            Local
          </Text>
          <Text
            testID="btn-remote"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => adapter.setTarget(REMOTE_TARGET)}
          >
            Remote
          </Text>
          <Text
            testID="btn-large"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => adapter.setTarget(LARGE_TARGET)}
          >
            Large1200
          </Text>
          <Text
            testID="btn-empty"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => adapter.setTarget(EMPTY_TARGET)}
          >
            Empty
          </Text>
          <Text
            testID="btn-hidden-only"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => adapter.setTarget(HIDDEN_ONLY_TARGET)}
          >
            HiddenOnly
          </Text>
          <Text
            testID="btn-root-error"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => adapter.setTarget(ROOT_ERROR_TARGET)}
          >
            RootError
          </Text>
          <Text
            testID="btn-disconnected"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() =>
              setRemoteStatus({
                kind: "disconnected",
                target: null,
                isRemote: true,
                hostLabel: "prod-gpu-01",
                message: "Disconnected from prod-gpu-01. Local files are not shown.",
              })
            }
          >
            Disconnected
          </Text>
          <Text
            testID="btn-reconnecting"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() =>
              setRemoteStatus({
                kind: "reconnecting",
                target: null,
                isRemote: true,
                hostLabel: "prod-gpu-01",
                message: "Reconnecting to prod-gpu-01… Local files are not shown.",
              })
            }
          >
            Reconnecting
          </Text>
          <Text
            testID="btn-unmanaged"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() =>
              setRemoteStatus({
                kind: "unmanaged-remote",
                target: null,
                isRemote: true,
                hostLabel: null,
                message: "Use Connect via OMG SSH for a managed remote terminal.",
              })
            }
          >
            Unmanaged
          </Text>
          <Text
            testID="btn-width-220"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => panelWidth.set(220)}
          >
            220px
          </Text>
          <Text
            testID="btn-width-310"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => panelWidth.set(310)}
          >
            310px
          </Text>
          <Text
            testID="btn-theme-light"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => setSetting("colorScheme", "light")}
          >
            Light
          </Text>
          <Text
            testID="btn-theme-dark"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => setSetting("colorScheme", "dark")}
          >
            Dark
          </Text>
          <Text
            testID="btn-toggle-close"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => showClose.update((v) => !v)}
          >
            ToggleClose
          </Text>
          <Text
            testID="btn-toggle-delay"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => {
              const next = !slowExpand();
              slowExpand.set(next);
              if (!next) {
                resumeListing?.();
                resumeListing = undefined;
              }
            }}
          >
            {listingPending() ? "Listing paused" : "SlowExpand"}
          </Text>
          <Text
            testID="btn-toggle-mount"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={() => {
              mounted.update((v) => !v);
              setTimeout(snapshotListeners, 0);
            }}
          >
            ToggleMount
          </Text>
          <Text
            testID="btn-check-listeners"
            class="px-1.5 py-0.5 text-[10px] bg-button text-foreground rounded-[4px]"
            onPress={snapshotListeners}
          >
            CheckListeners
          </Text>
        </View>

        {/* Telemetry strip */}
        <View class="flex-row flex-wrap items-center gap-2">
          <Text testID="telemetry-open" class="font-mono text-[10px] text-fg-muted">
            {`open:${lastOpened()}`}
          </Text>
          <Text testID="telemetry-insert" class="font-mono text-[10px] text-fg-muted">
            {`insert:${lastInserted()}`}
          </Text>
          <Text testID="telemetry-clip" class="font-mono text-[10px] text-fg-muted">
            {`clip:${lastClipboard()}`}
          </Text>
          <Text testID="telemetry-close" class="font-mono text-[10px] text-fg-muted">
            {`close:${closeCount()}`}
          </Text>
          <Text testID="telemetry-listeners" class="font-mono text-[10px] text-fg-muted">
            {`listeners:${listenerSnapshot()}`}
          </Text>
        </View>

        {/* Main stage: external focus input (simulating terminal) + Inspector panel */}
        <View class="flex-1 flex-row gap-2 min-h-0">
          <View class="flex-1 bg-pane rounded-[8px] border border-pane-border p-2 gap-1">
            <Text class="text-[11px] text-fg-muted">Simulated Terminal Focus Area</Text>
            <Input
              testID="external-terminal-input"
              accessibilityLabel="Simulated Terminal Input"
              value={externalValue()}
              onChange={(e) => externalValue.set(e.value)}
              class="h-7 px-2 rounded-[6px] bg-field border border-field-border text-[12px] text-foreground"
            />
          </View>

          <View
            testID="files-stage"
            class="bg-chrome border border-pane-border rounded-[8px] overflow-hidden"
            style={{ width: panelWidth() }}
          >
            <If when={mounted()}>
              <FilesInspector
                adapter={adapter}
                onClose={showClose() ? () => closeCount.update((n) => n + 1) : undefined}
                width={panelWidth()}
              />
            </If>
          </View>
        </View>
      </View>
    </Window>
  );
}

mount(FilesHarness);
