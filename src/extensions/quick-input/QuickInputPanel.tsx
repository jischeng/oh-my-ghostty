// Top-level mountable Quick Input extension view for OMG 1.x (Nex).
// Composes History popover, FIFO Queue drawer, and native multiline Composer on a
// unified Light/Dark/Glass surface. Registers window-level shortcuts only while
// enabled and tears down cleanly when disabled or unmounted.

import { cleanup, computed, effect, keymap, signal, View, windowSize } from "nsh";
import { color, frosted, glassOn, paneGlassOutline, PreserveInputFocus, translucent } from "../../ui";
import { QuickInputComposer } from "./QuickInputComposer";
import { QuickInputHistory } from "./QuickInputHistory";
import { QuickInputQueue } from "./QuickInputQueue";
import type { QuickInputPanelProps } from "./types";

export function QuickInputPanel(props: QuickInputPanelProps) {
  const containerWidth = signal(windowSize().width);
  const panelHeight = signal(0);

  // Register module-level toggle and history shortcuts ONLY while enabled.
  // Disabling or unmounting tears down all bindings immediately.
  effect(() => {
    if (props.hostShortcuts || !props.controller.enabled()) return;
    const cfg = props.controller.config();
    const offs: (() => void)[] = [];
    const bind = (key: string, fn: () => void) => {
      if (!key) return;
      try {
        offs.push(keymap.bind(key, fn, { when: "always", overFocused: true }));
      } catch {
        // Ignore platform-reserved or invalid bindings.
      }
    };
    bind(cfg.toggleShortcut, () => props.controller.toggle());
    bind(cfg.historyShortcut, () => props.controller.toggleHistory());
    cleanup(() => {
      for (const off of offs) off();
    });
  });

  // Clamp composer height so short viewports always retain usable terminal height.
  const maxComposerHeight = computed(() => {
    const cfg = props.controller.config();
    const vh = windowSize().height;
    const hasQueue = props.controller.activeQueue().length > 0;
    const queue = hasQueue ? 30 + (props.controller.queueExpanded() ? Math.min(170, vh * 0.25) : 0) : 0;
    const availableForComposer = Math.max(98, vh - cfg.minTerminalHeight - queue);
    const ratioCap = Math.max(48, Math.floor(vh * 0.48));
    const callerCap = props.maxHeight ?? cfg.maxManualHeight;
    return Math.max(48, Math.min(cfg.maxManualHeight, callerCap, availableForComposer, ratioCap));
  });

  const surfaceClass = computed(() => {
    const base = "overflow-hidden";
    if (glassOn()) {
      return props.compact ? base : `${base} rounded-(--radius-pane)`;
    }
    if (props.compact) {
      return `${base} bg-pane border-t border-pane-border`;
    }
    return `${base} bg-sidebar border border-pane-border rounded-(--radius-pane)`;
  });

  const surfaceStyle = computed(() => {
    const active = props.controller.focused() && !props.controller.historyOpen();
    const focus = active ? `inset 0 0 0 1px ${translucent(color("ring"), 0.55)}` : undefined;
    if (!glassOn()) return { borderColor: active ? translucent(color("ring"), 0.7) : color("pane-border") };
    return {
      ...frosted(color("panel"), "popover"),
      boxShadow: focus ?? paneGlassOutline(),
    };
  });

  return (
    <If when={props.controller.enabled() && props.controller.visible()}>
      <PreserveInputFocus.Provider value={props.controller.focused}>
        <View
          testID={props.testID ?? "quick-input-panel"}
          class={props.compact ? "w-full" : "w-full pt-2"}
          onLayout={(e) => {
            if (e.bounds.size.width > 0) {
              containerWidth.set(e.bounds.size.width);
              panelHeight.set(e.bounds.size.height);
            }
          }}
        >
          <View
            testID="quick-input-surface"
            class={surfaceClass()}
            style={surfaceStyle()}
          >
            <QuickInputQueue
              controller={props.controller}
              items={props.controller.activeQueue()}
              editingItemId={props.controller.editingQueueItemId()}
              guardState={props.controller.guardState()}
              expanded={props.controller.queueExpanded()}
              onToggleExpanded={() => props.controller.toggleQueueExpanded()}
            />

            {/* Each target gets a fresh native input. Marked text, selection
                and late input events must not migrate to the next pane. */}
            <Each of={[props.controller.activeTargetKey() ?? ""]} key={(key) => key}>
              {() => (
                <QuickInputComposer
                  controller={props.controller}
                  containerWidth={containerWidth()}
                  maxHeight={maxComposerHeight()}
                />
              )}
            </Each>
          </View>
          {/* Float history over the panes so search never resizes a live PTY. */}
          <View class="absolute left-0 right-0 max-w-[660px]" style={{ bottom: windowSize().height - panelHeight() < 360 ? 0 : "100%" }}>
            <QuickInputHistory
              controller={props.controller}
              open={props.controller.historyOpen()}
              query={props.controller.historyQuery()}
              results={props.controller.historyResults()}
              cursor={props.controller.historyCursor()}
              insertionMode={props.controller.historyInsertionMode()}
              scope={props.controller.historyScope()}
              shareByDirectory={props.controller.historyShareByDirectory()}
              storageError={props.controller.storageError()}
            />
          </View>
        </View>
      </PreserveInputFocus.Provider>
    </If>
  );
}
