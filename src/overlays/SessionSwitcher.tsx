// The Session Switcher (⌘K, or the session pill): anchored under the
// pill, or neatly at the sidebar edge when the sidebar is open. Typing
// filters the sessions; a name that matches none is offered as a new
// session. ⌘1–⌘9 pick a session, Enter the selected one; the current
// session carries a check.

import { cleanup, computed, effect, keymap, platform, signal, untracked, View, windowSize } from "nsh";
import { titleBar } from "nsh/desktop";
import * as A from "../nex/actions";
import { currentSessionId, sessions } from "../nex/client";
import { bindingsOf, commandsById } from "../state/commands";
import { fuzzyFilter } from "../state/fuzzy";
import { t } from "../state/i18n";
import { settings } from "../state/settings";
import { sessionTitle } from "../workspace/titles";
import { barHeight, sidebarHidden, sidebarOpen, sidebarSide } from "../workspace/Sidebar";
import { measureSessionTrigger } from "../workspace/tabMove";
import { cancelOverlay, closeOverlay, ownWindowControls } from "../state/ui";
import { PanelFrame, PanelResults, PanelRow, PanelSearch, PanelSeparator, shortcutLabel, size } from "../ui";

export function SessionSwitcher() {
  const query = signal("");
  const measured = signal<{ x: number; y: number; w: number; h: number } | null>(null);
  // Start on the current session, as Rex does.
  let running = false;
  const runSelected = () => {
    if (running) return;
    running = true;
    queueMicrotask(() => (running = false));
    items()[index()]?.run();
  };
  const selected = signal(Math.max(0, sessions().findIndex((s) => s.id === currentSessionId())));
  const mac = platform.os === "macos";

  effect(() => {
    windowSize();
    sidebarOpen();
    settings().toolbarLayout;
    let live = true;
    cleanup(() => { live = false; });
    untracked(() => {
      if (sidebarOpen()) {
        measured.set(null);
        return;
      }
      void measureSessionTrigger().then((m) => {
        if (!live) return;
        measured.set(m ? { x: m.pagePosition.x, y: m.pagePosition.y, w: m.bounds.size.width, h: m.bounds.size.height } : null);
      });
    });
  });

  type Item = { key: string; label: string; matches?: number[]; check?: boolean; shortcut?: string | null; icon?: "stackPlus"; run: () => void };

  const items = computed<Item[]>(() => {
    const q = query().trim();
    const list = fuzzyFilter(q, sessions(), sessionTitle);
    const out: Item[] = list.map(({ item, match }, i) => ({
      key: `s${item.id}`,
      label: sessionTitle(item),
      matches: match.indices,
      check: item.id === currentSessionId(),
      shortcut: i < 9 && !q ? shortcutLabel(mac ? `cmd+${i + 1}` : `alt+${i + 1}`) : null,
      run: () => {
        currentSessionId.set(item.id);
        closeOverlay();
      },
    }));
    const exact = sessions().some((s) => sessionTitle(s).toLowerCase() === q.toLowerCase());
    out.push({
      key: "new",
      label: q && !exact ? t("switcher.newSessionNamed", { name: q }) : t("switcher.newSession"),
      icon: "stackPlus",
      shortcut: shortcutLabel(bindingsOf(commandsById.get("session.new")!)[0]),
      run: () => {
        closeOverlay();
        A.newSession(q && !exact ? q : undefined);
      },
    });
    return out;
  });

  const matches = computed(() => items().slice(0, -1));
  const create = computed(() => items()[items().length - 1]);
  const index = computed(() => Math.min(selected(), items().length - 1));
  const move = (d: number) => {
    const n = items().length;
    selected.set((index() + d + n) % n);
  };
  const bindings: Record<string, () => void> = {
    up: () => move(-1),
    down: () => move(1),
    escape: cancelOverlay,
    enter: runSelected,
  };
  for (let i = 1; i <= 9; i++) {
    bindings[mac ? `cmd+${i}` : `alt+${i}`] = () => {
      const s = sessions()[i - 1];
      if (s) {
        currentSessionId.set(s.id);
        closeOverlay();
      }
    };
  }
  cleanup(keymap.bind(bindings, { when: "always", repeat: true, overFocused: true }));

  const position = computed<{ left?: number; right?: number; top?: number; bottom?: number }>(() => {
    const maxLeft = Math.max(4, windowSize().width - size.switcherWidth - 8);
    if (sidebarOpen()) {
      const top = barHeight() + (sidebarSide() === "right" && ownWindowControls ? 32 : 0) + 4;
      return sidebarSide() === "right" ? { right: 8, top } : { left: 8, top };
    }
    const m = measured();
    if (m) {
      const left = Math.max(3, Math.min(Math.round(m.x - 7), maxLeft));
      if (settings().toolbarLayout === "below") {
        return { left, bottom: Math.max(8, Math.round(windowSize().height - m.y + 4)) };
      }
      return { left, top: Math.round(m.y + m.h + 4) };
    }
    // 7 pt left of the pill (Rex), which starts past macOS's traffic lights and
    // the button that shows a hidden sidebar (32 pt, 2 apart).
    const fallbackLeft = Math.max(3, Math.min(titleBar().left + 8 + (sidebarHidden() ? 34 : 0) - 7, maxLeft));
    return settings().toolbarLayout === "below" ? { left: 3, bottom: 42 } : { left: fallbackLeft, top: 42 };
  });

  const edge = () => position().top ?? position().bottom ?? 42;

  return (
    <View class="absolute inset-0" onPress={cancelOverlay}>
      <View class="absolute" style={position()}>
        <PanelFrame width={size.switcherWidth} testID="session-switcher">
          <View onPress={() => {}}>
            <PanelSearch
              testID="switcher-input"
              placeholder={t("switcher.placeholder")}
              value={query()}
              onChange={(v) => {
                query.set(v);
                selected.set(0);
              }}
              onSubmit={runSelected}
            />
            <If when={matches().length > 0}>
              <View class="mt-1.5">
                <PanelResults testID="switcher-list" edge={edge()} query={query()} rowHeight={size.panelRow} footer={size.panelRow + 9}>
                  <Each of={matches()} key={it => it.key}>
                    {(it, i) => (
                      <PanelRow testID={`switcher-${it().key}`} label={it().label} matches={it().matches}
                        check={it().check} checkColumn bold shortcut={it().shortcut}
                        selected={i() === index()} onPress={() => it().run()} />
                    )}
                  </Each>
                </PanelResults>
              </View>
            </If>
            <PanelSeparator />
            <PanelRow testID="switcher-new" label={create().label} checkColumn icon={create().icon}
              shortcut={create().shortcut} selected={index() === matches().length} onPress={() => create().run()} />
          </View>
        </PanelFrame>
      </View>
    </View>
  );
}
