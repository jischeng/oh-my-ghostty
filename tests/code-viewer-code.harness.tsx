// Dedicated standalone headless test harness for `CodeViewer` (`tests/code-viewer-code.test.tsx`).
// Wraps `CodeViewer` inside an `EditorHost`-matching shell (`alpha2/src/extensions/editor.tsx`)
// so Escape layering, keyboard shortcuts, chunked/truncated/binary/error/stale flows, and
// Dark/Light theming are verified without modifying `App.tsx` or sibling harnesses.

import { cleanup, effect, keymap, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { CodeViewer } from "../src/extensions/code-viewer/CodeViewer";
import type { CodeViewerProps, ViewerSource } from "../src/extensions/code-viewer/types";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings, setSetting } from "../src/state/settings";
import { IconButton } from "../src/ui";

const encoder = new TextEncoder();

function encodeBytes(text: string): Uint8Array {
  return encoder.encode(text);
}

const RICH_SAMPLE = [
  "// OMG 1.0 CodeViewer 示例文件 — CJK + English + Emoji 🚀",
  "export interface TelemetryFrame {",
  "\tid: string;\t// Tab-indented comment 指标编号",
  "\tmessage: string; // Supports emoji: 🔥✨🎉 and 中文混排",
  "\tlatencyMs: number;",
  "}",
  "",
  "export function computeDigest(frames: TelemetryFrame[]): string {",
  "\tconst alpha = 'NeedleOne';",
  "\tconst beta = 'needleone';",
  "\tconst gamma = 'NeedleOneExtra';",
  "\treturn frames.map((f) => `${f.id}:${f.message}:${alpha}:${beta}:${gamma}`).join('\\n');",
  "}",
  ...Array.from(
    { length: 40 },
    (_, i) => `export const line_${i + 14} = "Row ${i + 14} — 中文内容 🎯 with NeedleOne token";`,
  ),
  `export const longLine = "${"abcdefghij".repeat(60)}";`,
].join("\n");

// Build a ~180 KiB multi-chunk fixture (> 2x 64 KiB block) for bounded Load More testing.
const MULTI_CHUNK_TEXT = Array.from(
  { length: 1500 },
  (_, i) => `line_${String(i + 1).padStart(4, "0")} = "Chunked payload 中文测试 🚀 segment ${i + 1} ${"x".repeat(60)}";`,
).join("\n");

const ULTRA_LONG_LINE_TEXT = [
  "// Minified bundle sample",
  `const bundle = "${"k".repeat(20_000)}";`,
  "export default bundle;",
].join("\n");

const BINARY_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00, 0x42,
]);

type VirtualEntry =
  | { kind: "file"; bytes: Uint8Array }
  | { kind: "dir" }
  | { kind: "denied" }
  | { kind: "fifo" };

function createMockSource(
  id: string,
  host: string,
  remote: boolean,
  files: Record<string, VirtualEntry>,
  opts?: {
    delayMs?: number;
    failMessage?: string;
    returnNull?: boolean;
    onCall?: (argv: string[]) => void;
  },
): ViewerSource {
  return {
    id,
    host,
    remote,
    cwd: "/srv/workspace",
    async run(argv) {
      opts?.onCall?.(argv);
      if (opts?.delayMs) {
        await new Promise((r) => setTimeout(r, opts.delayMs));
      }
      if (opts?.returnNull) return null;
      if (opts?.failMessage) throw new Error(opts.failMessage);

      const script = argv[2] ?? "";
      const path = argv[4] ?? "";
      const entry = files[path];

      if (script.includes("wc -c")) {
        if (!entry) return { code: 2, stdout: [], stderr: [] };
        if (entry.kind === "dir") return { code: 3, stdout: [], stderr: [] };
        if (entry.kind === "denied") return { code: 4, stdout: [], stderr: [] };
        if (entry.kind === "fifo") return { code: 5, stdout: [], stderr: [] };

        const sizeBytes = encodeBytes(String(entry.bytes.byteLength));
        if (script.includes("dd")) {
          // `POSIX_PROBE_AND_READ_SCRIPT`: $1=path (argv[4]), $2=countBlocks (argv[5]), $3=blockSize (argv[6]).
          const count = argv[5] != null && /^\d+$/.test(argv[5]) ? Number(argv[5]) : 8;
          const bs = argv[6] != null && /^\d+$/.test(argv[6]) ? Number(argv[6]) : 65536;
          const slice = entry.bytes.subarray(0, bs * count);
          const out = new Uint8Array(sizeBytes.byteLength + 1 + slice.byteLength);
          out.set(sizeBytes, 0);
          out[sizeBytes.byteLength] = 0;
          out.set(slice, sizeBytes.byteLength + 1);
          return { code: 0, stdout: Array.from(out), stderr: [] };
        }
        return { code: 0, stdout: Array.from(encodeBytes(`${entry.bytes.byteLength}\n`)), stderr: [] };
      }

      if (script.includes("dd")) {
        if (!entry || entry.kind !== "file") return { code: 1, stdout: [], stderr: [] };
        // `POSIX_CHUNK_READ_SCRIPT`: $1=path (argv[4]), $2=skipBlocks (argv[5]), $3=blockSize (argv[6]), $4=countBlocks (argv[7]).
        const skip = argv[5] != null && /^\d+$/.test(argv[5]) ? Number(argv[5]) : 0;
        const bs = argv[6] != null && /^\d+$/.test(argv[6]) ? Number(argv[6]) : 65536;
        const count = argv[7] != null && /^\d+$/.test(argv[7]) ? Number(argv[7]) : 8;
        const start = skip * bs;
        const slice = entry.bytes.subarray(start, start + count * bs);
        return { code: 0, stdout: Array.from(slice), stderr: [] };
      }

      return { code: 1, stdout: [], stderr: Array.from(encodeBytes("unsupported mock command")) };
    },
  };
}

type Scenario =
  | "inline-rich"
  | "initial-line"
  | "truncated-remote"
  | "binary-remote"
  | "remote-error"
  | "stale-slow"
  | "stale-fast"
  | "long-line-degraded"
  | "unavailable";

function CodeViewerHarnessApp() {
  void loadSettings();
  applyAppearance();

  const scenario = signal<Scenario>("inline-rich");
  const hostOpen = signal(true);
  const escapeClosedCount = signal(0);

  // EditorHost-matching Escape binding (`alpha2/src/extensions/editor.tsx`).
  effect(() => {
    if (!hostOpen()) return;
    cleanup(
      keymap.bind(
        "escape",
        () => {
          escapeClosedCount.update((n) => n + 1);
          hostOpen.set(false);
        },
        { when: "always", overFocused: true },
      ),
    );
  });

  const remoteChunkedSource = createMockSource("ssh:prod-box:1", "prod-box", true, {
    "/srv/workspace/big.ts": { kind: "file", bytes: encodeBytes(MULTI_CHUNK_TEXT) },
  });

  const remoteBinarySource = createMockSource("ssh:prod-box:2", "prod-box", true, {
    "/srv/workspace/logo.png": { kind: "file", bytes: BINARY_BYTES },
  });

  const remoteErrorSource = createMockSource(
    "ssh:offline-box:3",
    "offline-box",
    true,
    {},
    { failMessage: "SSH command transport failed" },
  );

  const slowStaleSource = createMockSource(
    "ssh:slow-host:4",
    "slow-host",
    true,
    {
      "/srv/workspace/shared.ts": { kind: "file", bytes: encodeBytes("STALE_SLOW_CONTENT_MUST_NOT_APPEAR\n") },
    },
    { delayMs: 320 },
  );

  const fastFreshSource = createMockSource(
    "local:pane-2:5",
    "Local",
    false,
    {
      "/srv/workspace/shared.ts": { kind: "file", bytes: encodeBytes("FRESH_FAST_CONTENT_VISIBLE\n") },
    },
    { delayMs: 10 },
  );

  const viewerProps = (): CodeViewerProps => {
    switch (scenario()) {
      case "inline-rich":
        return {
          content: RICH_SAMPLE,
          path: "/repo/src/telemetry.ts",
          testID: "cv",
        };
      case "initial-line":
        return {
          content: RICH_SAMPLE,
          path: "/repo/src/telemetry.ts",
          initialLine: 30,
          testID: "cv",
        };
      case "truncated-remote":
        return {
          source: remoteChunkedSource,
          path: "/srv/workspace/big.ts",
          chunkBytes: 65_536,
          maxBytes: 65_536,
          testID: "cv",
        };
      case "binary-remote":
        return {
          source: remoteBinarySource,
          path: "/srv/workspace/logo.png",
          testID: "cv",
        };
      case "remote-error":
        return {
          source: remoteErrorSource,
          path: "/srv/workspace/app.ts",
          testID: "cv",
        };
      case "stale-slow":
        return {
          source: slowStaleSource,
          path: "/srv/workspace/shared.ts",
          testID: "cv",
        };
      case "stale-fast":
        return {
          source: fastFreshSource,
          path: "/srv/workspace/shared.ts",
          testID: "cv",
        };
      case "long-line-degraded":
        return {
          content: ULTRA_LONG_LINE_TEXT,
          path: "/repo/dist/bundle.min.js",
          highlightMaxLineLength: 16_384,
          testID: "cv",
        };
      case "unavailable":
        return {
          source: null,
          path: "/srv/workspace/missing-target.ts",
          unavailable: "Connect to a ready pane first.",
          testID: "cv",
        };
    }
  };

  return (
    <Window id="main" title="CodeViewer Test Harness">
      <View class="flex-1 bg-chrome">
        {/* Harness scenario controls */}
        <View class="h-9 px-2 flex-row items-center gap-1.5 border-b border-pane-border bg-chrome">
          {(
            [
              ["inline-rich", "Rich"],
              ["initial-line", "InitLine"],
              ["truncated-remote", "Trunc"],
              ["binary-remote", "Binary"],
              ["remote-error", "RemErr"],
              ["stale-slow", "Slow"],
              ["stale-fast", "Fast"],
              ["long-line-degraded", "Long"],
              ["unavailable", "Unavail"],
            ] as const
          ).map(([id, label]) => (
            <Text
              testID={`sc-${id}`}
              class="text-[11px] px-1.5 py-0.5 rounded bg-button text-foreground"
              onPress={() => {
                hostOpen.set(true);
                scenario.set(id);
              }}
            >
              {label}
            </Text>
          ))}
          <Text
            testID="theme-dark"
            class="text-[11px] px-1.5 py-0.5 rounded bg-button text-foreground"
            onPress={() => setSetting("colorScheme", "dark")}
          >
            Dark
          </Text>
          <Text
            testID="theme-light"
            class="text-[11px] px-1.5 py-0.5 rounded bg-button text-foreground"
            onPress={() => setSetting("colorScheme", "light")}
          >
            Light
          </Text>
          <Text testID="host-status" class="text-[11px] text-fg-secondary">
            {hostOpen() ? "host:open" : `host:closed:${escapeClosedCount()}`}
          </Text>
        </View>

        {/* EditorHost-matching container (`alpha2/src/extensions/editor.tsx`) */}
        <View class="flex-1 relative p-2">
          {hostOpen() ? (
            <View
              testID="extension-editor"
              class="absolute inset-2 bg-pane rounded-(--radius-pane) overflow-hidden border border-pane-border"
              focusable
            >
              <View class="h-10 pl-3 pr-2 flex-row items-center gap-2 border-b border-pane-border">
                <Text class="flex-1 text-[13px] font-medium text-foreground line-clamp-1">
                  EditorHost Shell
                </Text>
                <IconButton
                  icon="close"
                  testID="editor-close"
                  label="Close Editor"
                  onPress={() => hostOpen.set(false)}
                />
              </View>
              <CodeViewer {...viewerProps()} />
            </View>
          ) : (
            <View testID="host-closed-placeholder" class="flex-1 items-center justify-center">
              <Text class="text-[13px] text-fg-secondary">EditorHost closed</Text>
            </View>
          )}
        </View>
      </View>
    </Window>
  );
}

mount(CodeViewerHarnessApp);
