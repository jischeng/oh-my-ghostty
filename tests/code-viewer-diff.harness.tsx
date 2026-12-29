// Dedicated standalone headless test harness for `DiffViewer` (`tests/code-viewer-diff.test.tsx`).
// Mounts `DiffViewer` inside an `EditorHost`-matching shell (`alpha2/src/extensions/editor.tsx`)
// so all 4 `DiffInput` modes, responsive Split/Unified auto-adaptation, hunk navigation,
// Find-in-Diff + Escape isolation, special states, >1 MiB `--numstat` fallback, remote fail-closed
// errors, stale async discard, large-diff degradation, and Dark/Light themes are exercised cleanly.

import { cleanup, effect, keymap, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { DiffViewer } from "../src/extensions/code-viewer/DiffViewer";
import type {
  Change,
  Commit,
  DiffInput,
  DiffLayoutPreference,
  PatchLine,
  Repository,
  ViewerSource,
} from "../src/extensions/code-viewer/types";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings, setSetting } from "../src/state/settings";
import { IconButton } from "../src/ui";

const encoder = new TextEncoder();
const enc = (text: string): number[] => Array.from(encoder.encode(text));

const COMMIT_OID = "a".repeat(40);
const OVERSIZED_OID = "b".repeat(40);
const STALE_OID = "c".repeat(40);
const FRESH_OID = "d".repeat(40);

const MOCK_REPO: Repository = {
  root: "/srv/omg-repo",
  branch: "nex/code-viewer",
  oid: COMMIT_OID,
  changes: [],
};

// Multi-hunk texts fixture (3 well-separated hunks so context collapses and hunk navigation steps cleanly).
const TEXTS_OLD = [
  "// Header comment",
  "export const VERSION = '1.0.0';",
  "export const TOKEN = 'NeedleAlpha';",
  ...Array.from({ length: 14 }, (_, i) => `const fillerA_${i + 1} = ${i + 1};`),
  "export function greet(name: string): string {",
  "  return `Hello ${name}`;",
  "}",
  ...Array.from({ length: 14 }, (_, i) => `const fillerB_${i + 1} = ${i + 1};`),
  "export function compute(x: number): number {",
  "  const factor = 2;",
  "  return x * factor; // needlealpha",
  "}",
  "export const FOOTER = 'NeedleAlphaExtra';",
].join("\n") + "\n";

const TEXTS_NEW = [
  "// Header comment updated",
  "export const VERSION = '1.1.0';",
  "export const TOKEN = 'NeedleAlpha';",
  ...Array.from({ length: 14 }, (_, i) => `const fillerA_${i + 1} = ${i + 1};`),
  "export function greet(name: string, polite = true): string {",
  "  return polite ? `Welcome ${name}` : `Hi ${name}`;",
  "}",
  ...Array.from({ length: 14 }, (_, i) => `const fillerB_${i + 1} = ${i + 1};`),
  "export function compute(x: number): number {",
  "  const factor = 3;",
  "  return x * factor + 1; // NeedleAlpha",
  "}",
  "export const FOOTER = 'NeedleAlphaExtra';",
].join("\n") + "\n";

const WHITESPACE_OLD = "function pad() {\n  return 1;\n}\n";
const WHITESPACE_NEW = "function pad() {\n    return 1;\n}\n";

const ADDED_OLD = "";
const ADDED_NEW = "export const created = true;\nexport const count = 42;\n";

const DELETED_OLD = "export const legacy = true;\nexport const obsolete = 0;\n";
const DELETED_NEW = "";

const MULTI_FILE_PATCH = [
  "diff --git a/src/alpha.ts b/src/alpha.ts",
  "index 1111111..2222222 100644",
  "--- a/src/alpha.ts",
  "+++ b/src/alpha.ts",
  "@@ -1,3 +1,4 @@",
  " export const alpha = 1;",
  "-export const mode = 'old';",
  "+export const mode = 'new';",
  "+export const extra = true;",
  " export const end = 9;",
  "diff --git a/src/beta.ts b/src/beta.ts",
  "new file mode 100644",
  "index 0000000..3333333",
  "--- /dev/null",
  "+++ b/src/beta.ts",
  "@@ -0,0 +1,3 @@",
  "+export function beta() {",
  "+  return 'BETA_MARKER';",
  "+}",
  "diff --git a/src/gamma.ts b/src/gamma.ts",
  "deleted file mode 100644",
  "index 4444444..0000000",
  "--- a/src/gamma.ts",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-export const gone = 1;",
  "-export const removed = 2;",
  "",
].join("\n");

const PURE_RENAME_PATCH = [
  "diff --git a/src/old-name.ts b/src/new-name.ts",
  "similarity index 100%",
  "rename from src/old-name.ts",
  "rename to src/new-name.ts",
  "",
].join("\n");

const BINARY_PATCH = [
  "diff --git a/assets/logo.png b/assets/logo.png",
  "index 1234567..89abcde 100644",
  "Binary files a/assets/logo.png and b/assets/logo.png differ",
  "",
].join("\n");

const PATCH_LINES_SAMPLE: PatchLine[] = [
  { kind: "meta", text: "diff --git a/src/inspector.ts b/src/inspector.ts", number: "" },
  { kind: "hunk", text: "@@ -10,3 +10,4 @@ export function inspect()", number: "" },
  { kind: "context", text: " const before = 1;", number: "10" },
  { kind: "remove", text: "-const status = 'idle';", number: "11" },
  { kind: "add", text: "+const status = 'active';", number: "11" },
  { kind: "add", text: "+const patchLineToken = 'PATCH_LINES_OK';", number: "12" },
  { kind: "context", text: " return status;", number: "13" },
];

const LONG_LINE_OLD = `const bundle = "${"a".repeat(18_500)}";\nexport default bundle;\n`;
const LONG_LINE_NEW = `const bundle = "${"b".repeat(18_500)}";\nexport default bundle;\n`;

// Track mock git invocations for assertions.
const gitCallCount = signal(0);

function createGitSuccessSource(): ViewerSource {
  return {
    id: "ssh:gpu-node-1:/srv/omg-repo:gen1",
    host: "gpu-node-1",
    remote: true,
    cwd: "/srv/omg-repo",
    async run(argv) {
      gitCallCount.update((n) => n + 1);
      const joined = argv.join(" ");
      // Single-file working change diff
      if (joined.includes("src/live.ts")) {
        const patch = [
          "diff --git a/src/live.ts b/src/live.ts",
          "index 1111111..2222222 100644",
          "--- a/src/live.ts",
          "+++ b/src/live.ts",
          "@@ -1,3 +1,4 @@",
          " export const host = 'gpu-node-1';",
          "-export const liveRev = 1;",
          "+export const liveRev = 2;",
          "+export const liveMarker = 'GIT_LIVE_OK';",
          " export const tail = true;",
          "",
        ].join("\n");
        return { code: 0, stdout: enc(patch), stderr: [] };
      }
      return { code: 0, stdout: [], stderr: [] };
    },
  };
}

function createOversizedCommitSource(): ViewerSource {
  return {
    id: "ssh:gpu-node-big:/srv/omg-repo:gen2",
    host: "gpu-node-big",
    remote: true,
    cwd: "/srv/omg-repo",
    async run(argv) {
      gitCallCount.update((n) => n + 1);
      // Individual file diff when selectedPath is requested
      if (argv.includes("src/big-one.ts")) {
        const patch = [
          "diff --git a/src/big-one.ts b/src/big-one.ts",
          "index 1111111..2222222 100644",
          "--- a/src/big-one.ts",
          "+++ b/src/big-one.ts",
          "@@ -1,2 +1,3 @@",
          " export const file = 'big-one';",
          "-export const size = 100;",
          "+export const size = 200;",
          "+export const loaded = 'OVERSIZED_FILE_0_LOADED';",
          "",
        ].join("\n");
        return { code: 0, stdout: enc(patch), stderr: [] };
      }
      if (argv.includes("src/big-two.ts")) {
        const patch = [
          "diff --git a/src/big-two.ts b/src/big-two.ts",
          "index 3333333..4444444 100644",
          "--- a/src/big-two.ts",
          "+++ b/src/big-two.ts",
          "@@ -1,1 +1,1 @@",
          "-export const two = 'old';",
          "+export const two = 'OVERSIZED_FILE_1_LOADED';",
          "",
        ].join("\n");
        return { code: 0, stdout: enc(patch), stderr: [] };
      }
      // Fallback --numstat -z query
      if (argv.includes("--numstat")) {
        const raw = argv.includes("-z")
          ? "120\t15\tsrc/big-one.ts\x0045\t8\tsrc/big-two.ts\x00-\t-\tassets/model.bin\x00"
          : "120\t15\tsrc/big-one.ts\n45\t8\tsrc/big-two.ts\n-\t-\tassets/model.bin\n";
        return { code: 0, stdout: enc(raw), stderr: [] };
      }
      // Full commit diff hits ExecPane 1 MiB output limit (exit 252)
      return {
        code: 252,
        stdout: [],
        stderr: enc("\x1eOMG-EXEC-LIMIT\x1fPane command output exceeded 1 MiB"),
      };
    },
  };
}

function createRemoteErrorSource(): ViewerSource {
  return {
    id: "ssh:unreachable-box:/srv/omg-repo:gen3",
    host: "unreachable-box",
    remote: true,
    cwd: "/srv/omg-repo",
    async run() {
      gitCallCount.update((n) => n + 1);
      return {
        code: 255,
        stdout: [],
        stderr: enc("ssh: connect to host unreachable-box port 22: Connection timed out"),
      };
    },
  };
}

function createStaleNullSource(): ViewerSource {
  return {
    id: "ssh:dropped-pane:/srv/omg-repo:gen4",
    host: "dropped-pane",
    remote: true,
    cwd: "/srv/omg-repo",
    async run() {
      gitCallCount.update((n) => n + 1);
      return null;
    },
  };
}

function createDelayedSource(id: string, host: string, delayMs: number, marker: string): ViewerSource {
  return {
    id,
    host,
    remote: true,
    cwd: "/srv/omg-repo",
    async run() {
      gitCallCount.update((n) => n + 1);
      await new Promise((r) => setTimeout(r, delayMs));
      const patch = [
        "diff --git a/src/race.ts b/src/race.ts",
        "index 1111111..2222222 100644",
        "--- a/src/race.ts",
        "+++ b/src/race.ts",
        "@@ -1,1 +1,1 @@",
        "-export const tag = 'before';",
        `+export const tag = '${marker}';`,
        "",
      ].join("\n");
      return { code: 0, stdout: enc(patch), stderr: [] };
    },
  };
}

const LIVE_CHANGE: Change = {
  id: "working:src/live.ts",
  area: "working",
  status: "M",
  path: "src/live.ts",
};

const OVERSIZED_COMMIT: Commit = {
  id: OVERSIZED_OID,
  author: "Alice",
  date: "2026-12-29",
  subject: "Massive refactor commit (>1 MiB)",
};

const STALE_COMMIT: Commit = {
  id: STALE_OID,
  author: "Bob",
  date: "2026-12-29",
  subject: "Slow stale commit",
};

const FRESH_COMMIT: Commit = {
  id: FRESH_OID,
  author: "Carol",
  date: "2026-12-29",
  subject: "Fast fresh commit",
};

type Scenario =
  | "texts"
  | "whitespace"
  | "added"
  | "deleted"
  | "patch-multi"
  | "patch-rename"
  | "patch-binary"
  | "patch-empty"
  | "patchLines"
  | "git-live"
  | "git-oversized"
  | "git-remote-error"
  | "git-stale-null"
  | "git-slow"
  | "git-fast"
  | "git-unavailable"
  | "large-longline";

const SCENARIOS: readonly { id: Scenario; label: string }[] = [
  { id: "texts", label: "Texts" },
  { id: "whitespace", label: "WS" },
  { id: "added", label: "Added" },
  { id: "deleted", label: "Deleted" },
  { id: "patch-multi", label: "Multi" },
  { id: "patch-rename", label: "Rename" },
  { id: "patch-binary", label: "Binary" },
  { id: "patch-empty", label: "Empty" },
  { id: "patchLines", label: "Lines" },
  { id: "git-live", label: "GitLive" },
  { id: "git-oversized", label: "BigGit" },
  { id: "git-remote-error", label: "RemErr" },
  { id: "git-stale-null", label: "StaleNull" },
  { id: "git-slow", label: "Slow" },
  { id: "git-fast", label: "Fast" },
  { id: "git-unavailable", label: "NoSrc" },
  { id: "large-longline", label: "LongLine" },
];

const gitLiveSource = createGitSuccessSource();
const gitOversizedSource = createOversizedCommitSource();
const gitRemoteErrorSource = createRemoteErrorSource();
const gitStaleNullSource = createStaleNullSource();
const gitSlowSource = createDelayedSource("ssh:slow:/srv/omg-repo:s1", "slow-host", 350, "STALE_LATE_DIFF_MARKER");
const gitFastSource = createDelayedSource("ssh:fast:/srv/omg-repo:s2", "fast-host", 20, "FRESH_FAST_DIFF_MARKER");

function buildInput(scenario: Scenario): DiffInput {
  switch (scenario) {
    case "texts":
      return {
        kind: "texts",
        oldText: TEXTS_OLD,
        newText: TEXTS_NEW,
        path: "src/service.ts",
        status: "modified",
      };
    case "whitespace":
      return {
        kind: "texts",
        oldText: WHITESPACE_OLD,
        newText: WHITESPACE_NEW,
        path: "src/indent.ts",
        status: "modified",
      };
    case "added":
      return {
        kind: "texts",
        oldText: ADDED_OLD,
        newText: ADDED_NEW,
        path: "src/new-feature.ts",
        status: "added",
      };
    case "deleted":
      return {
        kind: "texts",
        oldText: DELETED_OLD,
        newText: DELETED_NEW,
        path: "src/deprecated.ts",
        status: "deleted",
      };
    case "patch-multi":
      return {
        kind: "patch",
        patch: MULTI_FILE_PATCH,
      };
    case "patch-rename":
      return {
        kind: "patch",
        patch: PURE_RENAME_PATCH,
      };
    case "patch-binary":
      return {
        kind: "patch",
        patch: BINARY_PATCH,
      };
    case "patch-empty":
      return {
        kind: "patch",
        patch: "",
        path: "src/unchanged.ts",
      };
    case "patchLines":
      return {
        kind: "patchLines",
        lines: PATCH_LINES_SAMPLE,
        path: "src/inspector.ts",
        status: "modified",
      };
    case "git-live":
      return {
        kind: "git",
        source: gitLiveSource,
        repo: MOCK_REPO,
        item: LIVE_CHANGE,
        fullContext: false,
      };
    case "git-oversized":
      return {
        kind: "git",
        source: gitOversizedSource,
        repo: MOCK_REPO,
        item: OVERSIZED_COMMIT,
      };
    case "git-remote-error":
      return {
        kind: "git",
        source: gitRemoteErrorSource,
        repo: MOCK_REPO,
        item: LIVE_CHANGE,
      };
    case "git-stale-null":
      return {
        kind: "git",
        source: gitStaleNullSource,
        repo: MOCK_REPO,
        item: LIVE_CHANGE,
      };
    case "git-slow":
      return {
        kind: "git",
        source: gitSlowSource,
        repo: MOCK_REPO,
        item: STALE_COMMIT,
      };
    case "git-fast":
      return {
        kind: "git",
        source: gitFastSource,
        repo: MOCK_REPO,
        item: FRESH_COMMIT,
      };
    case "git-unavailable":
      return {
        kind: "git",
        source: null,
        repo: MOCK_REPO,
        item: LIVE_CHANGE,
      };
    case "large-longline":
      return {
        kind: "texts",
        oldText: LONG_LINE_OLD,
        newText: LONG_LINE_NEW,
        path: "dist/bundle.min.js",
        status: "modified",
      };
  }
}

function HarnessApp() {
  void loadSettings();
  applyAppearance();

  const scenario = signal<Scenario>("texts");
  const layoutPref = signal<DiffLayoutPreference>("auto");
  const editorOpen = signal(true);
  const closeCount = signal(0);

  // EditorHost-matching Escape binding (`alpha2/src/extensions/editor.tsx`)
  effect(() => {
    if (!editorOpen()) return;
    cleanup(
      keymap.bind(
        "escape",
        () => {
          editorOpen.set(false);
          closeCount.update((n) => n + 1);
        },
        { when: "always", overFocused: true },
      ),
    );
  });

  return (
    <Window id="main" title="DiffViewer Test Harness">
      <View class="flex-1 bg-chrome">
        {/* Compact scenario selector strip */}
        <View
          testID="harness-bar"
          class="px-2 py-1 flex-row flex-wrap items-center gap-1 border-b border-pane-border bg-chrome"
        >
          {SCENARIOS.map((s) => (
            <Text
              testID={`sc-${s.id}`}
              onPress={() => {
                scenario.set(s.id);
                editorOpen.set(true);
              }}
              class={`px-1.5 py-0.5 rounded-[4px] text-[10px] ${
                scenario() === s.id
                  ? "bg-button-tinted text-link font-medium"
                  : "bg-button text-fg-secondary"
              }`}
            >
              {s.label}
            </Text>
          ))}
          <Text
            testID="theme-dark"
            onPress={() => setSetting("colorScheme", "dark")}
            class="px-1.5 py-0.5 rounded-[4px] bg-button text-[10px] text-foreground"
          >
            Dark
          </Text>
          <Text
            testID="theme-light"
            onPress={() => setSetting("colorScheme", "light")}
            class="px-1.5 py-0.5 rounded-[4px] bg-button text-[10px] text-foreground"
          >
            Light
          </Text>
          <Text testID="host-status" class="text-[10px] font-mono text-fg-muted ml-1">
            {editorOpen() ? "host:open" : `host:closed:${closeCount()}`}
          </Text>
          <Text testID="git-calls" class="text-[10px] font-mono text-fg-muted ml-1">
            {`calls:${gitCallCount()}`}
          </Text>
        </View>

        {/* EditorHost-matching container */}
        <View class="flex-1 min-h-0 relative p-1">
          {editorOpen() ? (
            <View
              testID="extension-editor"
              class="flex-1 min-h-0 bg-pane rounded-(--radius-pane) overflow-hidden border border-pane-border"
              focusable
            >
              <View class="h-10 pl-3 pr-2 flex-row items-center gap-2 border-b border-pane-border">
                <Text class="flex-1 text-[13px] font-medium text-foreground line-clamp-1">
                  {`Diff · ${scenario()}`}
                </Text>
                <IconButton
                  icon="close"
                  testID="editor-close"
                  label="Close Editor"
                  onPress={() => {
                    editorOpen.set(false);
                    closeCount.update((n) => n + 1);
                  }}
                />
              </View>
              <DiffViewer
                testID="dv"
                input={buildInput(scenario())}
                layout={layoutPref()}
                splitBreakpoint={840}
                unavailable="No verified repository target"
              />
            </View>
          ) : (
            <View testID="host-closed-placeholder" class="flex-1 items-center justify-center bg-pane">
              <Text class="text-[13px] text-fg-secondary">Editor closed</Text>
            </View>
          )}
        </View>
      </View>
    </Window>
  );
}

mount(HarnessApp);
