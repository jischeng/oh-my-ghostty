// Shared NSH chrome for built-in Inspector panels. Layout and event routing
// live in the host. The components here know nothing about sessions or Git.
import { cleanup, computed, effect, keymap, reduceMotion, Scroll, signal, Text, View, type JSX, type ViewRef } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { Menu } from "nsh/desktop";
import { segmentSurface, segmentTrack } from "./controls";
import { glassOn } from "./glass";
import { IconButton, Pressable, PreserveInputFocus } from "./button";
import { Icon } from "./icon";
import type { IconName } from "./icons";
import { Count } from "./marks";
import { colorTransition, duration, motion, selectedGlass, shadow, size } from "./tokens";
import { tooltip } from "./tooltip";

interface InspectorChoice<T> {
  value: T;
  label: string;
  icon?: IconName;
  shortcut?: string;
}

/** The host supplies the enabled panels in registry order and owns the
 * close action. Even a single plugin keeps the same header height. */
export function InspectorHeader<T extends string>(props: {
  options: readonly InspectorChoice<T>[];
  value: T;
  onChange: (value: T) => void;
  onClose: () => void;
  onMove?: (source: T, destination: T) => void;
  onReset?: () => void;
  /** Width reserved for the window toolbar, including its own close toggle. */
  inset?: number;
}) {
  const width = signal(0);
  const multiple = computed(() => props.options.length > 1);
  const inset = () => props.inset ?? 0;
  const stacked = () => inset() > 0 && width() - inset() < 28 + props.options.length * 64;
  const remaining = () => width() - (stacked() ? 0 : inset());
  return (
    <View testID="inspector-header" class="h-10 flex-row items-center pl-2 pr-3 gap-1 border-b border-separator"
      style={{
        height: inset() && !stacked() ? size.paneHeader + 2 : 40,
        marginTop: stacked() ? size.paneHeader : 0,
        paddingRight: stacked() || !inset() ? 12 : 4 + inset(),
      }}
      onLayout={e => width.set(e.bounds.size.width)}>
      {multiple() ? (
        <PanelTabs options={props.options} value={props.value}
          available={remaining() - (inset() ? stacked() ? 20 : 12 : 52)}
          onChange={props.onChange} onMove={props.onMove} onReset={props.onReset} />
      ) : (
        <View class="pl-1 flex-row items-center gap-1.5 shrink">
          <Icon name={props.options[0]?.icon ?? "sidebarRight"} size={14} tone="fg-secondary" />
          <Text class="text-[13px] font-semibold text-foreground line-clamp-1 shrink">{props.options[0]?.label}</Text>
        </View>
      )}
      <View class="flex-1" />
      {!inset() ? (
        <IconButton testID={`${props.value}-close`} variant="pane" hintSide="bottom" hintAlign="end" icon="close"
          label="Close Inspector" onPress={props.onClose} />
      ) : null}
    </View>
  );
}

/** The tab list owns no application state. A drag moves neighbouring
 * tabs visually, then commits exactly once on an accepted drop. */
function PanelTabs<T extends string>(props: {
  options: readonly InspectorChoice<T>[];
  value: T;
  available: number;
  onChange: (value: T) => void;
  onMove?: (source: T, destination: T) => void;
  onReset?: () => void;
}) {
  const preserve = PreserveInputFocus();
  const step = computed(() => Math.max(54, Math.min(82, Math.floor((props.available - 4) / props.options.length))));
  const animate = () => !reduceMotion() && duration(motion.popover) > 0;
  const drag = signal<{ from: number; to: number } | null>(null);
  const sourceIndex = (value: unknown) => {
    const panel = (value as { inspectorPanel?: unknown } | null)?.inspectorPanel;
    return props.options.findIndex(option => option.value === panel);
  };
  function destination(x: number) {
    return Math.min(props.options.length - 1, Math.max(0, Math.floor((x - 2) / step())));
  }
  function move(from: number, to: number) {
    const source = props.options[from];
    const target = props.options[to];
    if (source && target && source !== target) props.onMove?.(source.value, target.value);
  }
  function offset(i: number) {
    const d = drag();
    if (!d || !animate()) return 0;
    if (i > d.from && i <= d.to) return -step();
    if (i < d.from && i >= d.to) return step();
    return 0;
  }
  function menu(i: number) {
    if (!props.onMove) return;
    void Menu.popup([
      { label: "Move Left", disabled: i === 0, onSelect: () => move(i, i - 1) },
      { label: "Move Right", disabled: i === props.options.length - 1, onSelect: () => move(i, i + 1) },
      { type: "separator" },
      { label: "Reset Panel Order", disabled: !props.onReset, onSelect: () => props.onReset?.() },
    ]);
  }
  const indicator = () => animate() && !drag();
  const line = () => {
    const d = drag();
    if (!d || d.from === d.to) return null;
    return 2 + (d.to + (d.to > d.from ? 1 : 0)) * step();
  };
  return (
    <Scroll horizontal class="shrink min-w-0" scrollbar={false}>
      <View
        testID="inspector-panel-strip" class="justify-center"
        canDrop={v => !!props.onMove && sourceIndex(v) >= 0}
        onDragOver={e => {
          const from = sourceIndex(e.value);
          const to = destination(e.x);
          if (from >= 0 && (drag()?.from !== from || drag()?.to !== to)) drag.set({ from, to });
        }}
        onDragLeave={() => drag.set(null)}
        onDrop={e => { drag.set(null); move(sourceIndex(e.value), destination(e.x)); }}
      >
        <Tabs testID="inspector-tabs" accessibilityLabel="Inspector" orientation="horizontal"
          class={segmentTrack()} style={segmentSurface()}
          indicatorClass={indicator() ? "top-0.5 bottom-0.5 rounded-full bg-segment-selected" : undefined}
          indicatorStyle={indicator() && glassOn() ? selectedGlass() : undefined}>
          <Each of={props.options} key={o => o.value}>
            {(o, index) => {
              const active = () => o().value === props.value;
              const focused = signal(false);
              let ref: ViewRef | undefined;
              effect(() => {
                const position = index();
                if (active() && props.available > 0) ref?.reveal({ horizontal: "nearest", vertical: "nearest", animated: false });
                if (!focused() || !props.onMove) return;
                cleanup(keymap.bind({
                  "ctrl+shift+left": () => move(position, position - 1),
                  "ctrl+shift+right": () => move(position, position + 1),
                }, { when: "notEditing", overFocused: true }));
              });
              const hint = () => [o().label, o().shortcut].filter(Boolean).join("  ");
              return (
                <View
                  testID={`inspector-slot-${o().value}`} desktop={{ windowDrag: false }}
                  class={`h-6 justify-center ${animate() ? "data-dragging:opacity-0" : ""}`}
                  style={{ width: step(), cursor: drag() ? "grabbing" : props.onMove ? "grab" : "pointer",
                    transform: `translateX(${offset(index())}px)`,
                    ...(drag() && animate() ? { transitionProperty: "transform", transitionDuration: duration(motion.popover), transitionTimingFunction: motion.spring } : {}),
                  }}
                  dragValue={props.onMove ? { inspectorPanel: o().value } : undefined}
                  dragPreview={props.onMove && animate() ? (
                    <View class="h-6 flex-row gap-1 items-center justify-center rounded-full bg-segment-selected"
                      style={{ width: step(), boxShadow: shadow.glass, transform: `translate(${-step() / 2}px, -14px)` }}>
                      {o().icon && step() >= 62 ? <Icon name={o().icon!} size={13} /> : null}
                      <Text class="text-[12px] text-foreground font-medium">{o().label}</Text>
                    </View>
                  ) : undefined}
                  onContextMenu={() => menu(index())}
                  onFocusIn={() => focused.set(true)} onFocusOut={() => focused.set(false)}
                >
                  <Tab testID={`inspector-tabs-${o().value}`} ref={r => { ref = r; }}
                    accessibilityLabel={o().label} selected={active()}
                    accessibilityDescription={props.onMove ? "Drag or use Control Shift Left or Right to reorder." : undefined}
                    tooltip={drag() ? undefined : tooltip(props.onMove ? `${hint()}\nDrag to reorder` : hint(), "bottom", "end")}
                    focusable={preserve() ? false : undefined}
                    onPress={() => { if (!active()) props.onChange(o().value); }}
                    class={`h-6 flex-row items-center justify-center gap-1 rounded-full focus-visible:outline-2 focus-visible:outline-ring ${
                      active() ? (indicator() ? "" : "bg-segment-selected") : drag() ? "" : "hover:bg-tab-hover"
                    }`}
                    style={active() && !indicator() && glassOn() ? selectedGlass() : undefined}>
                    {o().icon && step() >= 62 ? <Icon name={o().icon!} size={13} tone={active() ? "foreground" : "fg-secondary"} /> : null}
                    <Text class={`font-medium line-clamp-1 ${step() < 70 ? "text-[12px]" : "text-[13px]"} ${active() ? "text-foreground" : "text-fg-secondary"}`}>{o().label}</Text>
                  </Tab>
                </View>
              );
            }}
          </Each>
        </Tabs>
        {line() != null ? <View testID="inspector-drop-line" class="absolute w-[2px] h-4 bg-ring rounded-full"
          style={{ left: line()! - 1, pointerEvents: "none" }} /> : null}
      </View>
    </Scroll>
  );
}

/** Secondary views use a baseline, distinct from the panel capsule. */
export function InspectorTabs<T extends string>(props: {
  label: string;
  testID: string;
  options: readonly InspectorChoice<T>[];
  value: T;
  onChange: (value: T) => void;
}) {
  const preserve = PreserveInputFocus();
  const animate = computed(() => !reduceMotion() && duration(motion.popover) > 0);
  return (
    <Scroll horizontal class="shrink min-w-0" scrollbar={false}>
      <Tabs testID={props.testID} accessibilityLabel={props.label} orientation="horizontal" class="flex-row items-center h-8 gap-3"
        indicatorClass={animate() ? "bottom-0 h-[2px] rounded-full bg-foreground" : undefined}>
        <Each of={props.options} key={o => o.value}>
          {(o) => {
            const active = () => o().value === props.value;
            return (
              <Tab testID={`${props.testID}-${o().value}`} accessibilityLabel={o().label}
                selected={active()} focusable={preserve() ? false : undefined}
                onPress={() => { if (!active()) props.onChange(o().value); }}
                class="flex-row items-center justify-center focus-visible:outline-2 focus-visible:outline-ring h-8 gap-1.5"
                style={colorTransition()}>
                {o().icon ? <Icon name={o().icon!} size={14} tone={active() ? "foreground" : "fg-secondary"} /> : null}
                <Text class={`text-[12px] font-medium ${active() ? "text-foreground" : "text-fg-secondary"}`}>{o().label}</Text>
                {active() && !animate() ? <View class="absolute bottom-0 left-0 right-0 h-[2px] rounded-full bg-foreground" /> : null}
              </Tab>
            );
          }}
        </Each>
      </Tabs>
    </Scroll>
  );
}

/** All panels share this first line and a second line for the current
 * path or account. Actions stay at the trailing edge of the first line. */
export function InspectorContext(props: {
  testID?: string;
  title: JSX.Element;
  actions?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <View testID={props.testID} class="px-3 py-2 gap-1 min-w-0">
      <View class="flex-row items-center min-w-0 gap-1.5">
        <View class="flex-1 flex-row items-center gap-1.5 min-w-0">{props.title}</View>
        {props.actions}
      </View>
      {props.children}
    </View>
  );
}

export function InspectorHostLabel(props: { host: string; remote: boolean; testID?: string; ownLine?: boolean; unavailable?: boolean }) {
  return (
    <View
      testID={props.testID}
      class={`flex-row items-center gap-1 min-w-0 shrink ${props.ownLine ? "" : "max-w-[40%]"} ${
        props.unavailable ? "rounded-(--radius-field) px-1 bg-destructive-bg" : ""
      }`}
      tooltip={tooltip(props.remote ? `Remote host: ${props.host}` : props.host, "bottom", "end")}
    >
      <Icon name={props.remote ? "server" : "laptop"} size={12} tone={props.unavailable ? "destructive" : "fg-secondary"} />
      <Text class={`text-[11px] shrink line-clamp-1 ${props.unavailable ? "text-destructive" : "text-fg-secondary"}`}
        style={{ textOverflow: "ellipsis-middle" }}>{props.host}</Text>
    </View>
  );
}

/** A fixed refresh slot for idle, busy and manual-only states. */
export interface InspectorRefreshProps {
  isRefreshing?: boolean;
  hidden?: boolean;
  disabled?: boolean;
  label: string;
  onPress?: () => void;
  testID?: string;
  buttonTestID?: string;
}

export function InspectorRefresh(props: InspectorRefreshProps) {
  return (
    <View testID={props.testID} class="w-6 h-6 items-center justify-center shrink-0">
      <If when={!props.hidden}>
        <If when={props.isRefreshing} else={
          <IconButton
            testID={props.buttonTestID ?? (props.testID ? `${props.testID}-btn` : undefined)}
            variant="pane" icon="refresh" hintAlign="end" hintSide="bottom" label={props.label}
            disabled={props.disabled || !props.onPress} onPress={props.onPress}
          />
        }>
          <View
            testID={props.testID ? `${props.testID}-spinner` : undefined}
            role="status" accessibilityLabel={`Refreshing: ${props.label}`} accessibilityState={{ busy: true }}
            style={reduceMotion() || !duration(motion.hover) ? {} : {
              animationName: "spin", animationDuration: 900, animationTimingFunction: "linear", animationIterationCount: "infinite",
            }}
          >
            <Icon name="spinner" size={14} tone="fg-secondary" />
          </View>
        </If>
      </If>
    </View>
  );
}

export function InspectorHeading(props: { title: string; count?: number; testID?: string; trailing?: JSX.Element }) {
  return (
    <View testID={props.testID} class="h-8 px-3 flex-row items-center gap-1.5">
      <Text role="header" class="text-[12px] font-semibold text-fg-secondary line-clamp-1 shrink">{props.title}</Text>
      {props.count != null ? <Count value={props.count} /> : null}
      <View class="flex-1" />
      {props.trailing}
    </View>
  );
}

export function InspectorRow(props: {
  testID: string;
  label: string;
  tooltip?: string;
  onPress: () => void;
  children?: JSX.Element;
  multiline?: boolean;
}) {
  return (
    <Pressable
      testID={props.testID} label={props.label} tooltip={props.tooltip} hintAlign="end" onPress={props.onPress}
      class={`mx-1 px-2 flex-row gap-2 items-center rounded-(--radius-row) hover:bg-tab-hover active:bg-toolbar-pressed focus-visible:outline-2 focus-visible:outline-ring ${props.multiline ? "py-1.5" : "h-[30px]"}`}
    >
      {props.children}
    </Pressable>
  );
}

export function InspectorNote(props: { testID?: string; icon: IconName; text: string; error?: boolean }) {
  return (
    <View testID={props.testID} class="flex-1 items-center justify-center gap-2 px-4 py-3">
      <Icon name={props.error ? "warning" : props.icon} tone={props.error ? "status-blocked" : "fg-secondary"} size={18} />
      <Text class="text-[12px] text-center text-fg-secondary line-clamp-5">{props.text}</Text>
    </View>
  );
}

/** The hit area is much taller than the feedback, which stays neutral. */
export function InspectorGrip(props: { testID?: string }) {
  return (
    <View testID={props.testID} class="w-[2px] h-8 rounded-full bg-fg-secondary opacity-0 group-hover:opacity-60 group-active:opacity-90"
      style={{ ...colorTransition(), transitionProperty: "opacity", pointerEvents: "none" }} />
  );
}
