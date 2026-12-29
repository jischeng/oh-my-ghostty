// Standalone NSH test & real Linux GTK4 GUI screenshot harness for OMG 1.0's
// Code Viewer and Git Diff Viewer (`src/extensions/code-viewer`).
//
// Mounts `<CodeViewer />` and `<DiffViewer />` inside an exact `EditorHost`
// overlay shell (matching `alpha2/src/extensions/editor.tsx`) with deterministic
// fixtures for Dark/Light themes, CJK/Emoji/tabs, ultra-long lines, 10k/100k
// line files, bounded chunking/truncation, binary/remote/stale errors, and
// Split/Unified/multi-file/special-state diffs.

import { cleanup, computed, effect, keymap, mount, signal, Storage, Text, untracked, View, type ViewRef } from "nsh";
import { Window } from "nsh/desktop";
import {
  CodeViewer,
  DiffViewer,
  type DiffInput,
  type PatchLine,
  type Repository,
  type ViewerSource,
} from "../src/extensions/code-viewer";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings, setSetting } from "../src/state/settings";
import { IconButton, Pressable } from "../src/ui";

export type HarnessFixtureId =
  | "code-rich"
  | "code-longline"
  | "code-10k"
  | "code-100k"
  | "code-truncated"
  | "code-binary"
  | "code-remote-error"
  | "code-stale"
  | "diff-split"
  | "diff-multi"
  | "diff-rename"
  | "diff-binary"
  | "diff-patchlines"
  | "diff-remote-error"
  | "special-states";

interface HarnessOptions {
  fixture?: HarnessFixtureId;
  clean?: boolean;
}

const HARNESS_OPTIONS_KEY = "harness.codeViewer.options.v1";
const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// Deterministic rich fixtures
// ---------------------------------------------------------------------------

const RICH_CODE_TS = `// OMG 1.0 Session Bridge — 远程会话桥接与 PTY 同步 🚀
// Supports UTF-8 CJK comments, tabs, emoji (✅ ⚠️ 🔒), and syntax highlighting.

import type { PaneTarget } from "../nex/target";

export interface BridgeConfig {
\thost: string;
\tsessionId: string;
\ttimeoutMs: number;
\tmaxOutputBytes: number;
\treconnectBackoffMs: readonly number[];
}

export type BridgeState = "connecting" | "ready" | "reconnecting" | "disconnected";

const DEFAULT_TIMEOUT_MS = 10_000;
const EXEC_OUTPUT_LIMIT = 1024 * 1024; // 1 MiB hard cap

/**
 * Manages target-scoped command execution for a remote SSH pane.
 * 中文说明：当远端断线或切换焦点时，绝不回退到本地文件系统执行。
 */
export class SessionBridge {
\tprivate state: BridgeState = "connecting";
\tprivate generation = 0;

\tconstructor(private readonly config: BridgeConfig) {}

\tasync connect(target: PaneTarget): Promise<BridgeState> {
\t\tconst startedAt = Date.now();
\t\tif (!target.cwd || target.location === "Local") {
\t\t\tthis.state = "ready";
\t\t\treturn this.state;
\t\t}
\t\t// Validate sessionBridge handshake with remote omgd daemon 🔒
\t\tconst label = \`sessionBridge:\${this.config.host}/\${this.config.sessionId}\`;
\t\tconst elapsed = Date.now() - startedAt;
\t\tif (elapsed > this.config.timeoutMs) {
\t\t\tthrow new Error(\`⚠️ \${label} timed out after \${elapsed}ms\`);
\t\t}
\t\tthis.generation += 1;
\t\tthis.state = "ready";
\t\treturn this.state;
\t}

\tswitchState(next: BridgeState): string {
\t\tswitch (next) {
\t\t\tcase "ready":
\t\t\t\treturn "✅ sessionBridge ready — 状态正常";
\t\t\tcase "reconnecting":
\t\t\t\treturn "⚠️ sessionBridge reconnecting — 正在重连远端主机";
\t\t\tcase "disconnected":
\t\t\t\treturn "🔒 sessionBridge disconnected — fail-closed (no local fallback)";
\t\t\tdefault:
\t\t\t\treturn "⏳ sessionBridge connecting…";
\t\t}
\t}

\tisWithinOutputLimit(bytes: number): boolean {
\t\tconst timeoutMs = this.config.timeoutMs || DEFAULT_TIMEOUT_MS;
\t\treturn timeoutMs > 0 && bytes <= Math.min(this.config.maxOutputBytes, EXEC_OUTPUT_LIMIT);
\t}
}

export function createSessionBridge(host: string, sessionId: string): SessionBridge {
\treturn new SessionBridge({
\t\thost,
\t\tsessionId,
\t\ttimeoutMs: DEFAULT_TIMEOUT_MS,
\t\tmaxOutputBytes: EXEC_OUTPUT_LIMIT,
\t\treconnectBackoffMs: [250, 500, 1000, 2000],
\t});
}
`;

const LONGLINE_CODE_TS = [
  "// Structured trace & ultra-long line showcase (horizontal scroll vs soft-wrap toggle)",
  "// 中文提示：切换 Wrap (Alt+Z) 对比水平滚动与软换行效果 🚀",
  "export interface TraceRecord {",
  "\treadonly seq: number;",
  "\treadonly host: string;",
  "\treadonly payload: string;",
  "}",
  "",
  "export const TRACE_RECORDS: readonly TraceRecord[] = [",
  ...Array.from({ length: 48 }, (_, i) => {
    const n = i + 1;
    if (n === 4 || n === 12 || n === 24 || n === 42) {
      const segs = Array.from(
        { length: 8 },
        (_, k) => `segment_${k}=alpha_${n}_${k}_payload_with_tabs_and_unicode_测试_${k}`,
      ).join(" | ");
      return `\t{ seq: ${n}, host: "gpu-cluster-${n % 4}", payload: "LONG_LINE_${n}: ${segs} :: END_OF_LONG_RECORD_${n}" },`;
    }
    return `\t{ seq: ${n}, host: "local-dev", payload: "compact event #${n} — latency=${(n * 1.3).toFixed(1)}ms" },`;
  }),
  "];",
].join("\n") + "\n";

let cached10k: string | null = null;
let cached100k: string | null = null;

function generateLargeTypeScript(lines: number): string {
  const parts = new Array<string>(lines);
  parts[0] = `// Generated ${lines.toLocaleString("en-US")}-line benchmark fixture (MARKER_LINE_000001)`;
  parts[1] = "export const BENCHMARK_LINES = [";
  for (let i = 2; i < lines - 1; i++) {
    const ln = i + 1;
    const padded = String(ln).padStart(6, "0");
    if (ln === 50000 || ln === 5000 || ln === lines - 1) {
      parts[i] = `  { line: ${ln}, marker: "MARKER_LINE_${padded}", status: "ok", latencyMs: ${(ln % 97) + 1} },`;
    } else if (ln % 25 === 0) {
      parts[i] = `  // Section ${ln / 25}: 性能基准测试行 #${ln} — sessionBridge batch check`;
    } else {
      parts[i] = `  { line: ${ln}, key: "entry_${padded}", value: ${(ln * 17) % 10000}, ok: ${ln % 2 === 0} },`;
    }
  }
  parts[lines - 1] = `] as const; // MARKER_LINE_${String(lines).padStart(6, "0")}`;
  return parts.join("\n") + "\n";
}

function get10kText(): string {
  if (!cached10k) cached10k = generateLargeTypeScript(10_000);
  return cached10k;
}

function get100kText(): string {
  if (!cached100k) cached100k = generateLargeTypeScript(100_000);
  return cached100k;
}

const DIFF_OLD_TEXT = [
  "// OMG 1.0 Remote Execution Guard",
  "import type { PaneTarget } from '../nex/target';",
  "",
  "export interface ExecRequest {",
  "  target: PaneTarget;",
  "  argv: string[];",
  "  timeoutMs: number;",
  "}",
  "",
  "export const DEFAULT_TIMEOUT = 5000;",
  "export const MAX_BYTES = 512 * 1024;",
  "",
  "export function validateArgv(argv: string[]): boolean {",
  "  if (argv.length === 0) return false;",
  "  if (argv[0].startsWith('-')) return false;",
  "  return true;",
  "}",
  "",
  ...Array.from({ length: 18 }, (_, i) => `const paddingA_${i + 1} = ${i + 1};`),
  "",
  "export function formatRemoteError(host: string, code: number): string {",
  "  if (code === 255) return 'SSH failed';",
  "  return `Remote command exited with code ${code} on ${host}`;",
  "}",
  "",
  ...Array.from({ length: 18 }, (_, i) => `const paddingB_${i + 1} = "ctx_${i + 1}";`),
  "",
  "export function decodeChunk(bytes: Uint8Array): string {",
  "  // Simple decode without streaming boundary carry",
  "  return new TextDecoder('utf-8').decode(bytes);",
  "}",
  "",
  ...Array.from({ length: 18 }, (_, i) => `const paddingC_${i + 1} = ${i * 2};`),
  "",
  "export function summarizeTarget(target: PaneTarget): string {",
  "  return `${target.pane}:${target.cwd}`;",
  "}",
].join("\n") + "\n";

const DIFF_NEW_TEXT = [
  "// OMG 1.0 Remote Execution Guard — 远端命令安全门禁",
  "import type { PaneTarget } from '../nex/target';",
  "",
  "export interface ExecRequest {",
  "  readonly target: PaneTarget;",
  "  readonly argv: readonly string[];",
  "  readonly timeoutMs: number;",
  "  readonly chunkBytes?: number;",
  "}",
  "",
  "export const DEFAULT_TIMEOUT = 10_000;",
  "export const MAX_BYTES = 1024 * 1024;",
  "",
  "export function validateArgv(argv: readonly string[]): boolean {",
  "  if (argv.length === 0 || argv.length > 512) return false;",
  "  if (!argv[0] || argv[0].startsWith('-')) return false;",
  "  return argv.every((arg) => !arg.includes('\\0'));",
  "}",
  "",
  ...Array.from({ length: 18 }, (_, i) => `const paddingA_${i + 1} = ${i + 1};`),
  "",
  "export function formatRemoteError(host: string, code: number): string {",
  "  if (code === 252) return `Output exceeded 1 MiB limit on ${host}`;",
  "  if (code === 253) return `SSH relay offline on ${host} (no local fallback)`;",
  "  if (code === 255) return `SSH transport failed for ${host}`;",
  "  return `Remote command exited with code ${code} on ${host}`;",
  "}",
  "",
  ...Array.from({ length: 18 }, (_, i) => `const paddingB_${i + 1} = "ctx_${i + 1}";`),
  "",
  "export function decodeChunk(decoder: TextDecoder, bytes: Uint8Array, done: boolean): string {",
  "  // Streaming UTF-8 decode preserves CJK/Emoji across 512 KiB chunk boundaries",
  "  return decoder.decode(bytes, { stream: !done });",
  "}",
  "",
  ...Array.from({ length: 18 }, (_, i) => `const paddingC_${i + 1} = ${i * 2};`),
  "",
  "export function summarizeTarget(target: PaneTarget): string {",
  "  const loc = target.location === 'Local' ? 'Local' : target.location.Ssh.host;",
  "  return `${loc} · pane ${target.pane} · ${target.cwd}`;",
  "}",
].join("\n") + "\n";

const MULTI_FILE_PATCH = `diff --git a/src/transport/ssh.ts b/src/transport/ssh.ts
index 1111111..2222222 100644
--- a/src/transport/ssh.ts
+++ b/src/transport/ssh.ts
@@ -1,3 +1,4 @@
 export function connectSsh(host: string) {
-  return { host, retry: false };
+  if (!host.trim()) throw new Error("Missing host");
+  return { host, retry: true, failClosed: true };
 }
diff --git a/src/transport/retryPolicy.ts b/src/transport/retryPolicy.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/transport/retryPolicy.ts
@@ -0,0 +1,5 @@
+export const RETRY_DELAYS_MS = [250, 500, 1000, 2000] as const;
+
+export function nextDelay(attempt: number): number {
+  return RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]!;
+}
diff --git a/src/transport/legacyPoll.ts b/src/transport/legacyPoll.ts
deleted file mode 100644
index 4444444..0000000
--- a/src/transport/legacyPoll.ts
+++ /dev/null
@@ -1,3 +0,0 @@
-export function pollLegacySocket() {
-  return setInterval(() => {}, 1000);
-}
diff --git a/src/old/bridge.ts b/src/transport/bridge.ts
similarity index 82%
rename from src/old/bridge.ts
rename to src/transport/bridge.ts
index 5555555..6666666 100644
--- a/src/old/bridge.ts
+++ b/src/transport/bridge.ts
@@ -1,3 +1,4 @@
+// Moved to src/transport/bridge.ts
 export function bridgeVersion() {
-  return 1;
+  return 2;
 }
diff --git a/assets/splash.png b/assets/splash.png
new file mode 100644
index 0000000..7777777
Binary files /dev/null and b/assets/splash.png differ
`;

const PURE_RENAME_PATCH = `diff --git a/src/legacy/session_view.ts b/src/extensions/code-viewer/session_view.ts
similarity index 100%
rename from src/legacy/session_view.ts
rename to src/extensions/code-viewer/session_view.ts
`;

const BINARY_ONLY_PATCH = `diff --git a/assets/icons/omg-logo.png b/assets/icons/omg-logo.png
index 99a1b2c..44d5e6f 100644
Binary files a/assets/icons/omg-logo.png and b/assets/icons/omg-logo.png differ
`;

const SAMPLE_PATCH_LINES: PatchLine[] = [
  { kind: "hunk", text: "@@ -10,4 +10,5 @@ export function readConfig()", number: "" },
  { kind: "context", text: " const root = '/srv/app';", number: "10" },
  { kind: "remove", text: "-const limit = 1024;", number: "11" },
  { kind: "add", text: "+const limit = 512 * 1024;", number: "11" },
  { kind: "add", text: "+const strictUtf8 = true;", number: "12" },
  { kind: "context", text: " return { root, limit };", number: "13" },
];

// ---------------------------------------------------------------------------
// Mock bounded POSIX ViewerSources (no nex-native needed)
// ---------------------------------------------------------------------------

function makeMockFileSource(
  id: string,
  host: string,
  remote: boolean,
  bytes: Uint8Array,
): ViewerSource {
  return {
    id,
    host,
    remote,
    cwd: "/srv/project",
    async run(argv) {
      const script = argv[0] === "sh" && argv[1] === "-c" ? (argv[2] ?? "") : argv.join(" ");
      const hasWc = script.includes("wc -c");
      const hasDd = script.includes("dd ");

      if (hasWc && hasDd) {
        // Single-RTT header + first chunk (`source.ts`: $1=path, $2=countBlocks, $3=blockSize)
        const countBlocks = Number(argv[5] ?? /count=(\d+)/.exec(script)?.[1] ?? "8");
        const bs = Number(argv[6] ?? /bs=(\d+)/.exec(script)?.[1] ?? "65536");
        const header = encoder.encode(`${bytes.byteLength}\0`);
        const slice = bytes.subarray(0, Math.min(bytes.byteLength, countBlocks * bs));
        const out = new Uint8Array(header.length + slice.length);
        out.set(header, 0);
        out.set(slice, header.length);
        return { code: 0, stdout: Array.from(out), stderr: [] };
      }

      if (hasWc) {
        return { code: 0, stdout: Array.from(encoder.encode(`${bytes.byteLength}\n`)), stderr: [] };
      }

      if (hasDd) {
        // Continuation chunk (`source.ts`: $1=path, $2=skipBlocks, $3=blockSize, $4=countBlocks)
        const skipBlocks = Number(argv[5] ?? /skip=(\d+)/.exec(script)?.[1] ?? "0");
        const bs = Number(argv[6] ?? /bs=(\d+)/.exec(script)?.[1] ?? "65536");
        const countBlocks = Number(argv[7] ?? /count=(\d+)/.exec(script)?.[1] ?? "8");
        const start = skipBlocks * bs;
        const end = Math.min(bytes.byteLength, start + countBlocks * bs);
        return {
          code: 0,
          stdout: Array.from(bytes.subarray(start, end)),
          stderr: [],
        };
      }

      return { code: 0, stdout: Array.from(bytes), stderr: [] };
    },
  };
}

let cachedTruncatedBytes: Uint8Array | null = null;
function getTruncatedSource(): ViewerSource {
  if (!cachedTruncatedBytes) {
    const lines = Array.from(
      { length: 2400 },
      (_, i) => `export const remoteLine_${i + 1} = "chunked remote content line #${i + 1} — 远端分块读取";`,
    ).join("\n") + "\n";
    cachedTruncatedBytes = encoder.encode(lines);
  }
  return makeMockFileSource("mock:truncated:cloud-gpu-01", "cloud-gpu-01", true, cachedTruncatedBytes);
}

const BINARY_SAMPLE_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x5c, 0x72, 0xa8,
]);

const mockBinarySource = makeMockFileSource("mock:binary:cloud-gpu-01", "cloud-gpu-01", true, BINARY_SAMPLE_BYTES);

const mockRemoteErrorSource: ViewerSource = {
  id: "mock:error:gpu-build-02",
  host: "gpu-build-02",
  remote: true,
  cwd: "/srv/ml-pipeline",
  async run() {
    throw new Error("SSH command transport failed (gpu-build-02 disconnected)");
  },
};

const mockStaleSource: ViewerSource = {
  id: "mock:stale:gpu-build-03",
  host: "gpu-build-03",
  remote: true,
  cwd: "/srv/ml-pipeline",
  async run() {
    return null;
  },
};

const mockRepo: Repository = {
  root: "/srv/ml-pipeline",
  branch: "main",
  oid: "a".repeat(40),
  changes: [{ id: "working:src/train.py", area: "working", status: "M", path: "src/train.py" }],
};

// ---------------------------------------------------------------------------
// Harness UI helpers
// ---------------------------------------------------------------------------

function HarnessPill(props: {
  testID: string;
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={props.testID}
      label={props.label}
      selected={props.active}
      onPress={props.onPress}
      class={`h-[20px] px-1.5 rounded-[4px] items-center justify-center border shrink-0 ${
        props.active
          ? "bg-primary border-primary"
          : "bg-button border-separator hover:bg-tab-hover"
      }`}
    >
      <Text
        class={`text-[10px] font-medium ${props.active ? "text-primary-foreground" : "text-foreground"}`}
        style={{ numberOfLines: 1 }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

const FIXTURE_LABELS: readonly { id: HarnessFixtureId; label: string; title: string }[] = [
  { id: "code-rich", label: "Code", title: "src/runtime/sessionBridge.ts" },
  { id: "code-longline", label: "LongLine", title: "logs/structured-trace.ts" },
  { id: "code-10k", label: "10k", title: "benchmarks/events-10k.ts" },
  { id: "code-100k", label: "100k", title: "benchmarks/events-100k.ts" },
  { id: "code-truncated", label: "Trunc", title: "cloud-gpu-01 · /srv/project/large.ts" },
  { id: "code-binary", label: "Bin", title: "cloud-gpu-01 · /srv/project/icon.png" },
  { id: "code-remote-error", label: "RemErr", title: "gpu-build-02 · /srv/ml-pipeline/config.yaml" },
  { id: "code-stale", label: "Stale", title: "gpu-build-03 · /srv/ml-pipeline/stale.ts" },
  { id: "diff-split", label: "DiffSplit", title: "Diff · src/nex/execGuard.ts" },
  { id: "diff-multi", label: "DiffMulti", title: "Commit · Transport Refactor (5 files)" },
  { id: "diff-rename", label: "Rename", title: "Diff · session_view.ts (Renamed)" },
  { id: "diff-binary", label: "DiffBin", title: "Diff · omg-logo.png (Binary)" },
  { id: "diff-patchlines", label: "PatchLines", title: "Diff · config.ts (PatchLines)" },
  { id: "diff-remote-error", label: "DiffErr", title: "Diff · gpu-build-02 (Remote Error)" },
  { id: "special-states", label: "Specials", title: "Special States Showcase (Rename · Binary · Multi · Remote Error)" },
];

/**
 * Exact EditorHost-matching shell (mirrors `alpha2/src/extensions/editor.tsx`):
 * `absolute inset-0 bg-pane rounded-(--radius-pane) overflow-hidden`,
 * `h-10` title bar with `editor-close`, and `escape` bound with
 * `{ when: "always", overFocused: true }` BEFORE child viewer mounts.
 */
function EditorHostShell(props: {
  title: string;
  onClose: () => void;
  children: () => ReturnType<typeof View>;
}) {
  let hostRef: ViewRef | undefined;
  effect(() => {
    const timer = setTimeout(() => hostRef?.focus(), 0);
    cleanup(() => clearTimeout(timer));
    cleanup(keymap.bind("escape", props.onClose, { when: "always", overFocused: true }));
  });
  return (
    <View
      class="absolute inset-0 bg-pane rounded-(--radius-pane) overflow-hidden"
      testID="extension-editor"
      focusable
      ref={(r) => {
        hostRef = r;
      }}
    >
      <View class="h-10 pl-3 pr-2 flex-row items-center gap-2 border-b border-pane-border">
        <Text testID="editor-host-title" class="flex-1 text-[13px] font-medium text-foreground line-clamp-1">
          {props.title}
        </Text>
        <IconButton icon="close" testID="editor-close" label="Close Editor" onPress={props.onClose} />
      </View>
      {props.children()}
    </View>
  );
}

function CodeViewerHarnessApp() {
  applyAppearance();

  const ready = signal(false);
  const fixture = signal<HarnessFixtureId>("code-rich");
  const themeMode = signal<"dark" | "light">("dark");
  const showControls = signal(true);
  const editorOpen = signal(true);
  const timingSummary = signal("fixture:code-rich genMs:0.0 mountMs:0.0");

  // Toggle harness control strip cleanly for pure full-window PNG screenshots.
  cleanup(
    keymap.bind(
      {
        "ctrl+alt+h": () => showControls.update((v) => !v),
        "ctrl+alt+r": () => editorOpen.set(true),
      },
      { when: "always", overFocused: true },
    ),
  );

  void (async () => {
    await loadSettings();
    try {
      const raw = await Storage.getItem(HARNESS_OPTIONS_KEY);
      if (raw) {
        const opts = JSON.parse(raw) as HarnessOptions;
        if (opts.fixture) fixture.set(opts.fixture);
        if (opts.clean) showControls.set(false);
      }
    } catch {
      // Ignore malformed harness options.
    }
    ready.set(true);
  })();

  const switchTheme = (mode: "dark" | "light") => {
    themeMode.set(mode);
    setSetting("colorScheme", mode);
  };

  const selectFixture = (next: HarnessFixtureId) => {
    const t0 = performance.now();
    let genMs = 0;
    if (next === "code-10k") {
      const g0 = performance.now();
      get10kText();
      genMs = performance.now() - g0;
    } else if (next === "code-100k") {
      const g0 = performance.now();
      get100kText();
      genMs = performance.now() - g0;
    }
    editorOpen.set(true);
    fixture.set(next);
    setTimeout(() => {
      const mountMs = performance.now() - t0;
      timingSummary.set(`fixture:${next} genMs:${genMs.toFixed(1)} mountMs:${mountMs.toFixed(1)}`);
    }, 0);
  };

  const editorTitle = computed(
    () => FIXTURE_LABELS.find((f) => f.id === fixture())?.title ?? "Code Viewer",
  );

  const renderActiveViewer = () => {
    const id = fixture();
    switch (id) {
      case "code-rich":
        return (
          <CodeViewer
            testID="code-viewer"
            path="src/runtime/sessionBridge.ts"
            content={RICH_CODE_TS}
            language="typescript"
          />
        );
      case "code-longline":
        return (
          <CodeViewer
            testID="code-viewer"
            path="logs/structured-trace.ts"
            content={LONGLINE_CODE_TS}
            language="typescript"
            initialSoftWrap={false}
          />
        );
      case "code-10k":
        return (
          <CodeViewer
            testID="code-viewer"
            path="benchmarks/events-10k.ts"
            content={get10kText()}
            language="typescript"
          />
        );
      case "code-100k":
        return (
          <CodeViewer
            testID="code-viewer"
            path="benchmarks/events-100k.ts"
            content={get100kText()}
            language="typescript"
          />
        );
      case "code-truncated":
        return (
          <CodeViewer
            testID="code-viewer"
            source={getTruncatedSource()}
            path="/srv/project/large.ts"
            maxBytes={32 * 1024}
            chunkBytes={16 * 1024}
          />
        );
      case "code-binary":
        return (
          <CodeViewer
            testID="code-viewer"
            source={mockBinarySource}
            path="/srv/project/icon.png"
          />
        );
      case "code-remote-error":
        return (
          <CodeViewer
            testID="code-viewer"
            source={mockRemoteErrorSource}
            path="/srv/ml-pipeline/config.yaml"
          />
        );
      case "code-stale":
        return (
          <CodeViewer
            testID="code-viewer"
            source={mockStaleSource}
            path="/srv/ml-pipeline/stale.ts"
          />
        );
      case "diff-split": {
        const input: DiffInput = {
          kind: "texts",
          oldText: DIFF_OLD_TEXT,
          newText: DIFF_NEW_TEXT,
          path: "src/nex/execGuard.ts",
          language: "TypeScript",
        };
        return <DiffViewer testID="diff-viewer" input={input} layout="auto" inline="wordAlt" />;
      }
      case "diff-multi": {
        const input: DiffInput = {
          kind: "patch",
          patch: MULTI_FILE_PATCH,
          path: "Transport Refactor",
        };
        return <DiffViewer testID="diff-viewer" input={input} layout="auto" inline="wordAlt" />;
      }
      case "diff-rename": {
        const input: DiffInput = {
          kind: "patch",
          patch: PURE_RENAME_PATCH,
          path: "src/extensions/code-viewer/session_view.ts",
          oldPath: "src/legacy/session_view.ts",
          status: "renamed",
        };
        return <DiffViewer testID="diff-viewer" input={input} layout="auto" />;
      }
      case "diff-binary": {
        const input: DiffInput = {
          kind: "patch",
          patch: BINARY_ONLY_PATCH,
          path: "assets/icons/omg-logo.png",
          binary: true,
        };
        return <DiffViewer testID="diff-viewer" input={input} layout="auto" />;
      }
      case "diff-patchlines": {
        const input: DiffInput = {
          kind: "patchLines",
          lines: SAMPLE_PATCH_LINES,
          path: "src/config.ts",
          language: "typescript",
        };
        return <DiffViewer testID="diff-viewer" input={input} layout="auto" />;
      }
      case "diff-remote-error": {
        const input: DiffInput = {
          kind: "git",
          source: mockRemoteErrorSource,
          repo: mockRepo,
          item: mockRepo.changes[0]!,
        };
        return <DiffViewer testID="diff-viewer" input={input} layout="auto" />;
      }
      case "special-states":
        return (
          <View testID="special-states-grid" class="flex-1 p-2 gap-2 bg-chrome">
            <View class="flex-1 flex-row gap-2">
              <View class="flex-1 rounded-(--radius-pane) border border-pane-border overflow-hidden">
                <DiffViewer
                  testID="special-rename-viewer"
                  title="Renamed File (100%)"
                  input={{
                    kind: "patch",
                    patch: PURE_RENAME_PATCH,
                    path: "src/extensions/code-viewer/session_view.ts",
                    oldPath: "src/legacy/session_view.ts",
                    status: "renamed",
                  }}
                />
              </View>
              <View class="flex-1 rounded-(--radius-pane) border border-pane-border overflow-hidden">
                <DiffViewer
                  testID="special-binary-viewer"
                  title="Binary Asset Diff"
                  input={{
                    kind: "patch",
                    patch: BINARY_ONLY_PATCH,
                    path: "assets/icons/omg-logo.png",
                    binary: true,
                  }}
                />
              </View>
            </View>
            <View class="flex-1 flex-row gap-2">
              <View class="flex-1 rounded-(--radius-pane) border border-pane-border overflow-hidden">
                <DiffViewer
                  testID="special-multi-viewer"
                  title="Added · Deleted · Renamed"
                  layout="unified"
                  input={{
                    kind: "patch",
                    patch: MULTI_FILE_PATCH,
                    path: "Transport Refactor",
                  }}
                />
              </View>
              <View class="flex-1 rounded-(--radius-pane) border border-pane-border overflow-hidden">
                <CodeViewer
                  testID="special-remote-err-viewer"
                  title="Remote SSH Error (Fail-Closed)"
                  source={mockRemoteErrorSource}
                  path="/srv/ml-pipeline/config.yaml"
                />
              </View>
            </View>
          </View>
        );
    }
  };

  return (
    <Window id="main" title="OMG Code Viewer Harness">
      <View testID="code-viewer-harness-root" class="flex-1 bg-chrome p-2 gap-2">
        {showControls() ? (
          <View
            testID="harness-controls"
            class="px-2 py-1.5 rounded-(--radius-row) bg-card border border-pane-border gap-1"
          >
            <View class="flex-row items-center flex-wrap gap-1">
              <HarnessPill
                testID="harness-theme-dark"
                label="Dark"
                active={themeMode() === "dark"}
                onPress={() => switchTheme("dark")}
              />
              <HarnessPill
                testID="harness-theme-light"
                label="Light"
                active={themeMode() === "light"}
                onPress={() => switchTheme("light")}
              />
              <HarnessPill
                testID="harness-reopen-editor"
                label="Reopen"
                active={editorOpen()}
                onPress={() => editorOpen.set(true)}
              />
              <HarnessPill
                testID="harness-hide-controls"
                label="Clean"
                active={!showControls()}
                onPress={() => showControls.set(false)}
              />
              {FIXTURE_LABELS.map((item) => (
                <HarnessPill
                  testID={`harness-fixture-${item.id}`}
                  label={item.label}
                  active={fixture() === item.id}
                  onPress={() => selectFixture(item.id)}
                />
              ))}
            </View>
            <View class="flex-row items-center justify-between gap-2">
              <Text testID="harness-ready" class="font-mono text-[10px] text-fg-muted">
                {`ready:${ready() ? "yes" : "no"} theme:${themeMode()} open:${editorOpen() ? "yes" : "no"}`}
              </Text>
              <Text testID="harness-timing" class="font-mono text-[10px] text-fg-muted">
                {timingSummary()}
              </Text>
            </View>
          </View>
        ) : null}

        {/* Workspace pane container with EditorHost overlay */}
        <View class="flex-1 relative">
          <View
            testID="mock-workspace-pane"
            class="flex-1 bg-pane rounded-(--radius-pane) border border-pane-border items-center justify-center gap-1"
          >
            <Text testID="editor-closed-marker" class="font-mono text-[12px] text-fg-muted">
              EditorHost closed — live terminal pane restored
            </Text>
          </View>
          {editorOpen() ? (
            <EditorHostShell
              title={editorTitle()}
              onClose={() => editorOpen.set(false)}
              children={() => renderActiveViewer()}
            />
          ) : null}
        </View>
      </View>
    </Window>
  );
}

mount(CodeViewerHarnessApp);
