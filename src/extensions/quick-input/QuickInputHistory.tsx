// Compact History search & navigation panel for OMG 1.x Quick Input.
// Built with `src/ui/` popover primitives (`PanelFrame`, `Highlighted`, `EmptyRow`),
// CJK IME-safe search input, keyboard navigation, and Append vs Replace insertion.

import {
  cleanup,
  computed,
  effect,
  keymap,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  windowSize,
  type InputRef,
} from "nsh";
import { Input } from "nsh/base";
import {
  Button,
  color,
  colorTransition,
  EmptyRow,
  glassOn,
  Highlighted,
  Icon,
  IconButton,
  middleTruncate,
  PanelFrame,
} from "../../ui";
import type {
  HistoryDeliveryStatus,
  HistorySearchMatch,
  QuickInputHistoryProps,
  QuickInputHistoryScope,
} from "./types";

const SCOPE_LABELS: Record<QuickInputHistoryScope, string> = {
  pane: "Pane",
  tab: "Tab",
  global: "Global",
};

function formatPreview(text: string): { display: string; indexMap: Map<number, number> } {
  // Collapse line breaks into " ↵ " while preserving character index mapping for Highlighted.
  const rawMap = new Map<number, number>();
  let out = "";
  let outLen = 0;
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === "\r") {
      if (chars[i + 1] === "\n") i++;
      out += " ↵ ";
      outLen += 3;
    } else if (ch === "\n") {
      out += " ↵ ";
      outLen += 3;
    } else {
      rawMap.set(i, outLen);
      out += ch;
      outLen += 1;
    }
  }
  const leadingTrim = outLen - Array.from(out.trimStart()).length;
  const trimmed = out.trim();
  const trimmedLen = Array.from(trimmed).length;
  if (trimmedLen <= 72) {
    const indexMap = new Map<number, number>();
    for (const [src, dst] of rawMap) {
      const shifted = dst - leadingTrim;
      if (shifted >= 0 && shifted < trimmedLen) {
        indexMap.set(src, shifted);
      }
    }
    return { display: trimmed, indexMap };
  }
  return { display: middleTruncate(trimmed, 72), indexMap: new Map() };
}

function mappedMatches(match: HistorySearchMatch, indexMap: Map<number, number>): number[] {
  if (match.indices.length === 0 || indexMap.size === 0) return [];
  const out: number[] = [];
  for (const idx of match.indices) {
    const mapped = indexMap.get(idx);
    if (mapped != null) out.push(mapped);
  }
  return out;
}

function formatShortTime(timestamp: number): string {
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const now = new Date();
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `${hh}:${mm}`;
  }
  const mon = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${mon}/${day} ${hh}:${mm}`;
}

function statusTag(status: HistoryDeliveryStatus): { label: string; class: string } | null {
  switch (status) {
    case "queued":
      return { label: "Queued", class: "text-link" };
    case "cancelled":
      return { label: "Cancelled", class: "text-fg-muted" };
    case "failed":
      return { label: "Failed", class: "text-status-error" };
    case "sent":
    default:
      return null;
  }
}

function HistorySurface(props: QuickInputHistoryProps) {
  const composing = signal(false);
  const focused = signal(false);
  let searchRef: InputRef | undefined;
  const mode = (choice: "append" | "replace") => {
    props.controller.setHistoryInsertionMode(choice);
    searchRef?.focus();
  };

  const selectedEntry = computed(() => {
    const list = props.results;
    if (list.length === 0) return null;
    const idx = Math.max(0, Math.min(list.length - 1, props.cursor));
    return list[idx]?.entry ?? null;
  });

  const applySelected = (mode?: "append" | "replace") => {
    if (!untracked(() => props.open)) return;
    if (untracked(composing)) return;
    const entry = untracked(selectedEntry);
    if (!entry) return;
    props.controller.applyHistoryEntry(entry.id, mode);
  };

  // Focus-scoped keyboard navigation while history is open and search IME is not composing.
  effect(() => {
    if (!focused() || composing()) return;
    const offs: (() => void)[] = [];
    const bind = (key: string, fn: () => void, repeat = false) => {
      try {
        offs.push(keymap.bind(key, fn, { when: "always", overFocused: true, repeat }));
      } catch {
        // Ignore platform-reserved keystrokes.
      }
    };
    bind("up", () => props.controller.navigateHistoryPicker(-1), true);
    bind("down", () => props.controller.navigateHistoryPicker(1), true);
    bind("enter", () => applySelected(), false);
    bind("escape", () => props.controller.closeHistory(), false);
    cleanup(() => {
      for (const off of offs) off();
    });
  });

  return (
    <View class="mb-1.5" testID={props.testID ?? "quick-input-history"}
      onFocusIn={() => { focused.set(true); props.controller.setFocused(true); }}
      onFocusOut={() => focused.set(false)}>
      <PanelFrame enter="fadeInUp" elevation="popover">
        {/* Search header */}
        <View class="h-8 px-2 flex-row items-center gap-1.5 border-b border-panel-separator">
          <Icon name="search" size={13} tone="panel-glyph" />
          <Input
            ref={r => { searchRef = r; }}
            testID="quick-input-history-search"
            accessibilityLabel="Search Quick Input History"
            class="flex-1 text-[13px] text-foreground placeholder:text-fg-placeholder"
            style={{
              backgroundColor: "transparent",
              borderWidth: 0,
              padding: 0,
              caretColor: color("link"),
            }}
            placeholder="Search history…"
            value={props.query}
            autoFocus
            onFocus={() => focused.set(true)}
            autoCorrect={false}
            autoCapitalize="none"
            submitBehavior="submit"
            onChange={(e) => props.controller.setHistoryQuery(e.value)}
            onCompositionChange={(e) => composing.set(e.composing)}
            onSubmit={() => {
              if (!composing()) applySelected();
            }}
          />
          {props.query.length > 0 ? (
            <IconButton
              testID="quick-input-history-clear-query"
              variant="plain"
              icon="clear"
              size={12}
              label="Clear Search Query"
              onPress={() => props.controller.setHistoryQuery("")}
            />
          ) : null}
          <IconButton
            testID="quick-input-history-close"
            variant="plain"
            icon="close"
            size={12}
            label="Close History"
            onPress={() => props.controller.closeHistory()}
          />
        </View>

        {/* Non-blocking storage warning */}
        <If when={!!props.storageError}>
          <View
            testID="quick-input-history-error"
            class="px-2.5 py-1 flex-row items-center gap-1.5 border-b border-panel-separator"
          >
            <Icon name="warning" size={12} tone="status-blocked" />
            <Text class="flex-1 line-clamp-1 text-[11px] text-status-blocked">
              {props.storageError ?? ""}
            </Text>
          </View>
        </If>

        {/* Matching entries list */}
        <Scroll
          testID="quick-input-history-list"
          class="py-1"
          style={{ maxHeight: Math.max(64, Math.min(168, Math.floor(windowSize().height * 0.28))) }}
        >
          {/* Keep the keyed rows mounted across pane model updates, even
              when a refresh lands between pointer down and release. */}
          <If
            when={props.results.length > 0}
            else={<EmptyRow text={props.query.trim() ? "No matching history" : "No history yet"} />}
          >
            <Each of={props.results} key={(m) => m.entry.id}>
              {(m, index) => {
                const selected = () => index() === props.cursor;
                const preview = () => formatPreview(m().entry.text);
                const matches = () => mappedMatches(m(), preview().indexMap);
                const tag = () => statusTag(m().entry.status);
                const timeText = () => formatShortTime(m().entry.createdAt);

                return (
                  <View
                    testID={`quick-input-history-row-${index()}`}
                    role="menuitem"
                    accessibilityLabel={preview().display}
                    accessibilityState={{ selected: selected() }}
                    class={`h-[30px] px-2 rounded-(--radius-row) flex-row items-center gap-1.5 ${
                      selected()
                        ? "bg-selection-row"
                        : glassOn()
                          ? "hover:bg-glass-hover"
                          : "hover:bg-panel-hover"
                    }`}
                    onPress={() => props.controller.applyHistoryEntry(m().entry.id)}
                    onMouseEnter={() => props.controller.setHistoryCursor(index())}
                  >
                    <Highlighted
                      text={preview().display}
                      matches={matches()}
                      selected={selected()}
                      class={`flex-1 min-w-0 text-[12px] font-medium ${
                        selected() ? "text-selection-row-foreground" : "text-foreground"
                      }`}
                    />

                    {tag() ? (
                      <Text
                        class={`text-[10px] font-medium ${
                          selected() ? "text-shortcut-selected" : tag()!.class
                        }`}
                      >
                        {tag()!.label}
                      </Text>
                    ) : null}

                    {timeText() ? (
                      <Text
                        class={`text-[11px] ${
                          selected() ? "text-shortcut-selected" : "text-fg-muted"
                        }`}
                        style={{ fontVariant: ["tabular-nums"] }}
                      >
                        {timeText()}
                      </Text>
                    ) : null}

                    <View class="flex-row items-center">
                      <IconButton
                        testID={`quick-input-history-append-${index()}`}
                        variant="plain"
                        icon="plus"
                        size={11}
                        label="Append History Entry"
                        onPress={() =>
                          props.controller.applyHistoryEntry(m().entry.id, "append")
                        }
                      />
                      <IconButton
                        testID={`quick-input-history-replace-${index()}`}
                        variant="plain"
                        icon="returnKey"
                        size={11}
                        label="Replace Draft with History Entry"
                        onPress={() =>
                          props.controller.applyHistoryEntry(m().entry.id, "replace")
                        }
                      />
                      <IconButton
                        testID={`quick-input-history-delete-${index()}`}
                        variant="plain"
                        icon="trash"
                        size={11}
                        label="Delete History Entry"
                        onPress={() => props.controller.deleteHistoryEntry(m().entry.id)}
                      />
                    </View>
                  </View>
                );
              }}
            </Each>
          </If>
        </Scroll>

        {/* Compact footer controls: Append/Replace, Scope, Share by Directory, Clear */}
        <View class="h-7 px-2 flex-row items-center gap-1.5 border-t border-panel-separator">
          {/* Append / Replace mode switch */}
          <View class="flex-row items-center gap-0.5 rounded-(--radius-field) p-0.5 bg-panel-field-alt">
            <View
              testID="quick-input-history-mode-append"
              focusable={false}
              role="button"
              accessibilityLabel="Append mode"
              accessibilityState={{ selected: props.insertionMode === "append" }}
              onPress={() => mode("append")}
              class={`h-5 px-2 rounded-[5px] items-center justify-center ${
                props.insertionMode === "append"
                  ? "bg-selection-row"
                  : glassOn()
                    ? "hover:bg-glass-hover"
                    : "hover:bg-panel-hover"
              }`}
              style={colorTransition()}
            >
              <Text
                class={`text-[11px] font-medium ${
                  props.insertionMode === "append"
                    ? "text-selection-row-foreground"
                    : "text-fg-secondary"
                }`}
              >
                Append
              </Text>
            </View>
            <View
              testID="quick-input-history-mode-replace"
              focusable={false}
              role="button"
              accessibilityLabel="Replace mode"
              accessibilityState={{ selected: props.insertionMode === "replace" }}
              onPress={() => mode("replace")}
              class={`h-5 px-2 rounded-[5px] items-center justify-center ${
                props.insertionMode === "replace"
                  ? "bg-selection-row"
                  : glassOn()
                    ? "hover:bg-glass-hover"
                    : "hover:bg-panel-hover"
              }`}
              style={colorTransition()}
            >
              <Text
                class={`text-[11px] font-medium ${
                  props.insertionMode === "replace"
                    ? "text-selection-row-foreground"
                    : "text-fg-secondary"
                }`}
              >
                Replace
              </Text>
            </View>
          </View>

          {/* Scope selector */}
          <View
            testID="quick-input-history-scope"
            role="button"
            accessibilityLabel={`History scope: ${SCOPE_LABELS[props.scope]}`}
            onPress={() => props.controller.cycleHistoryScope()}
            class={`h-5 px-2 rounded-(--radius-field) flex-row items-center gap-1 ${
              glassOn() ? "hover:bg-glass-hover" : "hover:bg-panel-hover"
            }`}
            style={colorTransition()}
          >
            <Text
              class="text-[11px] text-fg-secondary"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {`${SCOPE_LABELS[props.scope]} (${props.results.length})`}
            </Text>
          </View>

          {props.scope !== "global" ? (
            <IconButton
              testID="quick-input-history-share-dir"
              variant="pane"
              icon="folder"
              size={12}
              active={props.shareByDirectory}
              pressed={props.shareByDirectory}
              label={
                props.shareByDirectory
                  ? "Share by directory enabled"
                  : "Share by directory disabled"
              }
              onPress={() =>
                props.controller.setHistoryShareByDirectory(!props.shareByDirectory)
              }
            />
          ) : null}

          <View class="flex-1" />

          {props.results.length > 0 ? (
            <Button
              testID="quick-input-history-clear"
              variant="link"
              size="sm"
              label="Clear"
              onPress={() => props.controller.clearHistory()}
            />
          ) : null}
        </View>
      </PanelFrame>
    </View>
  );
}

export function QuickInputHistory(props: QuickInputHistoryProps) {
  return (
    <If when={props.open}>
      <HistorySurface {...props} />
    </If>
  );
}
