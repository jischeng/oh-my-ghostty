// The search stays anchored to its pane, drawn above the pane grid as a
// single-surface frosted capsule (stacking cleanly inside narrow splits).
import { cleanup, computed, effect, keymap, signal, Text, untracked, View, type InputRef } from "nsh";
import { Input } from "nsh/base";
import { cancelOverlay, find, resumeAfterPopup, terminalRef } from "../state/ui";
import { t } from "../state/i18n";
import { color, glassOn, IconButton, PanelFrame, PreserveInputFocus, size, tooltip } from "../ui";

export function FindBar(props: {
  pane: number;
  area: { w: number; h: number };
  anchor: { x: number; y: number; w: number };
}) {
  let input: InputRef | undefined;
  const focused = signal(false);
  resumeAfterPopup(focused, () => input?.focus());
  const query = () => find()?.query ?? "";
  const matches = () => query().length > 0 && (find()?.count ?? 0) > 0;
  const step = (backwards: boolean) => {
    if (matches()) terminalRef(props.pane)?.findNext(backwards);
  };
  cleanup(keymap.bind({
    escape: cancelOverlay,
    "shift+enter": () => step(true),
  }, { when: "always", overFocused: true }));

  // Repeating Find selects the old query. Neither live output nor moving
  // between results should reselect the text under the user's caret.
  const request = computed(() => find()?.focusRequest);
  effect(() => {
    if (!request()) return;
    untracked(() => {
      input?.focus();
      input?.setSelection(0, query().length);
    });
  });
  const counter = () => {
    const f = find();
    if (!f?.query) return "";
    if (!f.count) return t("common.noResults");
    return f.current < 0 ? (f.count === 1 ? t("find.oneMatch", { count: f.count }) : t("find.manyMatches", { count: f.count })) : `${f.current + 1}/${f.count}`;
  };
  const inset = () => (props.anchor.w < 280 ? 4 : 10);
  const width = () => Math.max(0, Math.min(320, props.area.w - 8, Math.max(148, props.anchor.w - 2 * inset())));
  const stacked = () => width() < 280;
  const position = () => {
    const { x, y, w } = props.anchor;
    const height = 2 * size.panelPadding + (glassOn() ? 0 : 2) + (stacked() ? 58 : 26);
    return {
      width: width(),
      left: Math.max(4, Math.min(x + w - width() - inset(), props.area.w - width() - 4)),
      top: Math.max(4, Math.min(y + size.paneHeader + 8, props.area.h - height - 4)),
    };
  };

  const clear = () => {
    find.update(f => f && { ...f, query: "", count: 0, current: -1 });
    input?.focus();
  };

  const field = (
    <Input
      ref={r => { input = r; }}
      testID="find-input"
      accessibilityLabel={t("find.label")}
      class="flex-1 min-w-0 text-[13px] text-foreground placeholder:text-panel-placeholder"
      style={{ backgroundColor: "transparent", borderWidth: 0, padding: 0, caretColor: color("link") }}
      placeholder={t("find.placeholder")}
      autoFocus
      autoCorrect={false}
      autoCapitalize="none"
      submitBehavior="submit"
      value={query()}
      onChange={e => find.update(f => f && { ...f, query: e.value })}
      onFocus={() => focused.set(true)}
      onBlur={() => focused.set(false)}
      onSubmit={() => step(false)}
    />
  );

  return (
    <PanelFrame testID="find-bar" class="absolute" radius={stacked() ? 12 : 19} style={position()} enter="none">
      <PreserveInputFocus.Provider value={focused}>
        {stacked() ? (
          <View class="gap-1">
            <View class="h-[26px] flex-row items-center pl-2 pr-0.5 gap-1">
              {field}
              <View class="w-6 h-6 shrink-0 items-center justify-center">
                {query() ? (
                  <IconButton testID="find-clear" icon="errorCircle" size={12} focusable={false}
                    label={t("find.clearSearch")} hintAlign="end" hintSide="bottom" onPress={clear} />
                ) : null}
              </View>
            </View>
            <View class="h-px bg-panel-separator" />
            <View class="h-6 flex-row items-center gap-0.5 pl-1.5 min-w-0">
              <View class="flex-1 min-w-0">
                <Text
                  testID="find-count"
                  role="status"
                  class={`text-[11px] line-clamp-1 ${query() && !matches() ? "text-destructive" : "text-fg-secondary"}`}
                  style={{ fontVariant: ["tabular-nums"] }}
                  tooltip={tooltip(counter(), "bottom", "end")}
                >
                  {counter()}
                </Text>
              </View>
              <IconButton testID="find-previous" variant="plain" icon="chevronUp" label={t("find.previousMatch")} hintAlign="end"
                disabled={!matches()} onPress={() => step(true)} />
              <IconButton testID="find-next" variant="plain" icon="chevronDown" label={t("find.nextMatch")} hintAlign="end"
                disabled={!matches()} onPress={() => step(false)} />
              <IconButton testID="find-close" variant="plain" icon="close" label={t("find.closeFind")} tooltip={t("find.closeFindTooltip")} hintAlign="end" onPress={cancelOverlay} />
            </View>
          </View>
        ) : (
          <View class="h-[26px] flex-row items-center pl-2.5 pr-0.5 gap-0.5 min-w-0">
            {field}
            {query() ? (
              <IconButton testID="find-clear" icon="errorCircle" size={12} focusable={false}
                label={t("find.clearSearch")} hintAlign="end" hintSide="bottom" onPress={clear} />
            ) : null}
            <Text
              testID="find-count"
              role="status"
              class={`text-[12px] line-clamp-1 shrink-0 ${query() ? "px-1" : ""} ${query() && !matches() ? "text-destructive" : "text-fg-secondary"}`}
              style={{ fontVariant: ["tabular-nums"] }}
              tooltip={tooltip(counter(), "bottom", "end")}
            >
              {counter()}
            </Text>
            <View class="w-px h-4 bg-panel-separator mx-0.5 shrink-0" />
            <IconButton testID="find-previous" variant="plain" icon="chevronUp" label={t("find.previousMatch")} hintAlign="end"
              disabled={!matches()} onPress={() => step(true)} />
            <IconButton testID="find-next" variant="plain" icon="chevronDown" label={t("find.nextMatch")} hintAlign="end"
              disabled={!matches()} onPress={() => step(false)} />
            <IconButton testID="find-close" variant="plain" icon="close" label={t("find.closeFind")} tooltip={t("find.closeFindTooltip")} hintAlign="end" onPress={cancelOverlay} />
          </View>
        )}
      </PreserveInputFocus.Provider>
    </PanelFrame>
  );
}
