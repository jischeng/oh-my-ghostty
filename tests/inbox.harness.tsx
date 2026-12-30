// Headless UI test harness for Rex-inspired `InboxSidebar` (`tests/inbox.test.tsx`).

import { cleanup, keymap, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { applyAppearance } from "../src/state/appearance";
import { createInboxStore } from "../src/state/inbox";
import { loadSettings } from "../src/state/settings";
import { InboxSidebar } from "../src/workspace/InboxSidebar";
import type { Model, PaneInfo, SessionInfo, TabInfo } from "../src/nex/types";

const NOW = 1_700_000_000_000;

function pane(id: number, overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    id,
    name: null,
    title: "zsh",
    cwd: "/Users/dev/omg",
    program: "zsh",
    pid: 100 + id,
    cols: 120,
    rows: 36,
    exited: null,
    activity: "Idle",
    activity_message: null,
    progress: null,
    bell: false,
    owner: null,
    last_output_ms: 0,
    at_prompt: true,
    context: { location: "Local", state: "Ready", generation: "g" + id },
    program_status: null,
    ...overrides,
  };
}

function tab(id: number, paneIds: number | number[], name: string | null = null): TabInfo {
  const list = Array.isArray(paneIds) ? paneIds : [paneIds];
  const layout =
    list.length <= 1
      ? { Pane: list[0]! }
      : { Split: { axis: "Horizontal" as const, children: list.map((p) => [1, { Pane: p }] as [number, { Pane: number }]) } };
  return { id, name, layout, focused: list[0]!, zoomed: null, muted: false, floats: [] };
}

function session(id: number, name: string, tabs: TabInfo[]): SessionInfo {
  return { id, name, tabs, active_tab: tabs[0]?.id ?? 0, created_at: 1, last_active_at: 1, hidden: [] };
}

function Harness() {
  void loadSettings();
  applyAppearance();

  const clockSig = signal(NOW);
  const focused = signal<number | null>(2);
  const open = signal(true);
  const jumped = signal<number[]>([]);

  const initialPanes: PaneInfo[] = [
    pane(1, {
      program: "claude",
      title: "Approve prod deploy",
      activity: "Blocked",
      activity_message: "Needs confirmation",
      last_output_ms: 2 * 60_000,
    }),
    pane(2, {
      program: "codex",
      title: "Audit pp agent bot",
      activity: "Working",
      activity_message: "Indexing repository files and verifying long progress summary text",
      progress: 45,
      last_output_ms: 6 * 3_600_000,
    }),
    pane(21, {
      program: "zsh",
      title: "zsh",
      activity: "Idle",
      last_output_ms: 10_000,
    }),
    pane(22, {
      program: "claude",
      title: "Sibling test runner",
      activity: "Done",
      last_output_ms: 4 * 60_000,
    }),
    pane(3, {
      program: "agy",
      title: "Antigravity ~/code/test/oh-my-ghostty",
      activity: "Done",
      last_output_ms: 8 * 60_000,
    }),
    pane(4, {
      program: "agy",
      title: "Cloud SSH latency check",
      activity: "Done",
      last_output_ms: 2 * 3_600_000,
      context: { location: { Ssh: { host: "cloud-1", session: "s1" } }, state: "Ready", generation: "g4" },
    }),
  ];

  const model = signal<Model>({
    version: 1,
    sessions: [
      // Tab 11 is a 3-pane split tab (pane 2 Working, pane 21 Idle, pane 22 Done) -> must render as 1 Inbox row!
      session(1, "deeproute", [tab(10, 1), tab(11, [2, 21, 22])]),
      session(2, "solar-oasis", [tab(12, 3), tab(13, 4)]),
    ],
    panes: initialPanes,
  });

  const store = createInboxStore({
    model,
    focusedPaneId: focused,
    now: () => clockSig(),
    storage: null,
  });
  store.sync();
  // Mark pane 4 already read so we can verify unread dot vs clean read Done row.
  store.markRead(4);

  const toggleEmpty = () => {
    model.set({ version: 2, sessions: [session(1, "solar-oasis", [tab(99, 99)])], panes: [pane(99)] });
    store.sync();
  };

  const bumpPane4ToNewest = () => {
    clockSig.update((t) => t + 10 * 60_000);
    model.set({
      ...model(),
      version: model().version + 1,
      panes: model().panes.map((p) => (p.id === 4 ? { ...p, activity: "Done", activity_message: "Re-ran check" } : p)),
    });
    store.sync();
  };

  cleanup(keymap.bind("ctrl+shift+b", bumpPane4ToNewest, { when: "always", overFocused: true }));

  return (
    <Window id="main" title="Inbox Harness">
      <View class="flex-1 flex-row bg-sidebar">
        <View class="w-[260px] h-full bg-sidebar" testID="sidebar-host">
          {open() ? (
            <InboxSidebar
              store={store}
              now={clockSig}
              autoFocus
              onSelectPane={(paneId) => {
                focused.set(paneId);
                jumped.update((list) => [...list, paneId]);
              }}
              onClose={() => open.set(false)}
            />
          ) : (
            <View testID="inbox-closed" class="p-4"><Text>Closed</Text></View>
          )}
        </View>
        <View class="flex-1 p-3 gap-2">
          <Text testID="harness-state">
            {`open=${open()} focused=${focused()} jumped=${jumped().join(",")} attn=${store.attentionCount()} unread=${store.unreadCount()} done=${store.doneCount()}`}
          </Text>
          <View role="button" testID="btn-empty" onPress={toggleEmpty} class="h-6"><Text>Empty</Text></View>
          <View role="button" testID="btn-bump" onPress={bumpPane4ToNewest} class="h-6"><Text>Bump</Text></View>
          <View role="button" testID="btn-reopen" onPress={() => open.set(true)} class="h-6"><Text>Reopen</Text></View>
        </View>
      </View>
    </Window>
  );
}

mount(Harness);
