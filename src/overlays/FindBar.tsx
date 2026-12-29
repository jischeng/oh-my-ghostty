// The search stays anchored to its pane, but is drawn above the pane grid.
// Even a 60 pt split must leave the input and the Close control reachable.
import { cleanup, computed, effect, keymap, signal, Text, untracked, View, type InputRef } from "nsh";
import { find, terminalRef } from "../state/ui";
import { glassOn, IconButton, PanelFrame, PreserveInputFocus, SearchField, size, tooltip } from "../ui";

export function FindBar(props: {
  pane: number;
  area: { w: number; h: number };
  anchor: { x: number; y: number; w: number };
}) {
  let input: InputRef | undefined;
  const focused = signal(false);
  const query = () => find()?.query ?? "";
  const matches = () => query().length > 0 && (find()?.count ?? 0) > 0;
  const step = (backwards: boolean) => {
    if (matches()) terminalRef(props.pane)?.findNext(backwards);
  };
  // PaneArea restores focus only if the same pane is still active and free.
  const close = () => find.set(null);
  cleanup(keymap.bind({
    escape: close,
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
    if (!f.count) return "No results";
    return f.current < 0 ? `${f.count} ${f.count === 1 ? "match" : "matches"}` : `${f.current + 1}/${f.count}`;
  };
  const inset = () => props.anchor.w < 280 ? 4 : 8;
  const width = () => Math.max(0, Math.min(348, props.area.w - 8, Math.max(148, props.anchor.w - 2 * inset())));
  const stacked = () => width() < 300;
  const position = () => {
    const { x, y, w } = props.anchor;
    const height = 2 * size.panelPadding + (glassOn() ? 0 : 2) + (stacked() ? 56 : 28);
    return {
      width: width(),
      left: Math.max(4, Math.min(x + w - width() - inset(), props.area.w - width() - 4)),
      top: Math.max(4, Math.min(y + size.paneHeader + 8, props.area.h - height - 4)),
    };
  };

  return (
    <PanelFrame testID="find-bar" class="absolute" style={position()} enter="none">
      <View class={`gap-1 ${stacked() ? "" : "flex-row items-center"}`}>
        <View class={stacked() ? "min-w-0" : "flex-1 min-w-0"}>
          <SearchField variant="toolbar" testID="find-input" clearTestID="find-clear" label="Find in Terminal" placeholder="Find"
            inputRef={r => { input = r; }} autoFocus value={query()}
            onChange={value => find.update(f => f && { ...f, query: value })}
            onFocus={() => focused.set(true)} onBlur={() => focused.set(false)}
            onSubmit={() => step(false)} onClear={() => {
              find.update(f => f && { ...f, query: "", count: 0, current: -1 });
              input?.focus();
            }} />
        </View>
        <PreserveInputFocus.Provider value={focused}>
          <View class="flex-row items-center gap-0.5 min-w-0">
            <View class={`min-w-0 ${stacked() ? "flex-1 pl-0.5" : "w-[70px] items-end pr-1"}`}>
              <Text testID="find-count" role="status" class={`text-[11px] line-clamp-1 ${query() && !matches() ? "text-destructive" : "text-fg-secondary"}`}
                style={{ fontVariant: ["tabular-nums"] }} tooltip={tooltip(counter(), "bottom", "end")}>{counter()}</Text>
            </View>
            <IconButton testID="find-previous" variant="pane" icon="chevronUp" label="Previous Match" hintAlign="end"
              disabled={!matches()} onPress={() => step(true)} />
            <IconButton testID="find-next" variant="pane" icon="chevronDown" label="Next Match" hintAlign="end"
              disabled={!matches()} onPress={() => step(false)} />
            <IconButton testID="find-close" variant="pane" icon="close" label="Close Find" tooltip="Close Find (Esc)" hintAlign="end" onPress={close} />
          </View>
        </PreserveInputFocus.Provider>
      </View>
    </PanelFrame>
  );
}
