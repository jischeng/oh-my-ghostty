// Shared NSH chrome for built-in Inspector panels. Layout and event routing
// live in the host. The components here know nothing about sessions or Git.
import { cleanup, computed, effect, keymap, reduceMotion, Scroll, signal, Text, View, type JSX, type ViewRef } from "nsh";
import { Button as BaseButton, Tab, Tabs, type Align, type Placement } from "nsh/base";
import { Menu } from "nsh/desktop";
import { appearance } from "../state/appearance";
import { Button, IconButton, PreserveInputFocus } from "./button";
import { translucent } from "./glass";
import { Icon, type IconTone } from "./icon";
import type { IconName } from "./icons";
import { color, colorTransition, duration, motion, rowFill, shadow, size } from "./tokens";
import { tooltip } from "./tooltip";

interface InspectorChoice<T> {
  value: T;
  label: string;
  icon?: IconName;
  shortcut?: string;
}

const TAB_SIZE = 28;
const TAB_GAP = 4;

/** Width of a Row 1 tab: uniform 28×28 icon square for all icon tabs; falls
 * back to compact text width only if a custom extension omits an icon. */
function tabWidth<T>(o: InspectorChoice<T>): number {
  if (o.icon) return TAB_SIZE;
  return Math.max(50, Math.min(92, 16 + Math.ceil(o.label.length * 6.8)));
}

/** Quiet hover wash for borderless Row 1 icon tabs and controls. */
function hoverWash(): string {
  const dark = appearance() === "dark";
  return translucent(color("foreground"), dark ? 0.055 : 0.045);
}

/** Quiet pressed wash matching `rowFill`, visible on both Glass and Classic. */
function pressedFill(): string {
  const dark = appearance() === "dark";
  return translucent(color("foreground"), dark ? 0.095 : 0.075);
}

/** Calm borderless tonal surface for the active Row 1 icon tab (zero outline). */
function activeTabSurface() {
  const dark = appearance() === "dark";
  return {
    backgroundColor: dark
      ? translucent(color("foreground"), 0.11)
      : "rgba(0,0,0,0.08)",
  };
}

/** Subtle borderless capsule track fill for inline `InspectorPillSwitch` controls. */
function pillTrackFill(): string {
  return translucent(color("foreground"), 0.045);
}

/** Whisper hover wash for inactive options inside `InspectorPillSwitch`. */
function pillHoverFill(): string {
  const dark = appearance() === "dark";
  return translucent(color("foreground"), dark ? 0.045 : 0.035);
}

/** Borderless tonal surface for the active `InspectorPillSwitch` option.
 * Zero outer or inner border outline in both dark and light appearances. */
function activePillSurface() {
  const dark = appearance() === "dark";
  return dark
    ? {
        backgroundColor: translucent(color("foreground"), 0.11),
      }
    : {
        backgroundColor: "#ffffff",
        boxShadow: "0 1px 2px rgba(0,0,0,0.06)",
      };
}

/** Uniform 28×28 borderless icon button shared by Row 1 chrome controls
 * (`InspectorButton` toggle and standalone close button), matching the
 * exact hover geometry and quiet `fg-muted` → `foreground` tone of Row 1 tabs. */
export function InspectorIconButton(props: {
  icon: IconName;
  label: string;
  tooltip?: string;
  hintSide?: Placement;
  hintAlign?: Align;
  onPress?: () => void;
  focusable?: boolean;
  disabled?: boolean;
  size?: number;
  testID?: string;
}) {
  const preserve = PreserveInputFocus();
  const hovered = signal(false);
  const animate = () => !reduceMotion() && duration(motion.hover) > 0;
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.disabled ? undefined : tooltip(props.tooltip ?? props.label, props.hintSide ?? "bottom", props.hintAlign ?? "end")}
      disabled={props.disabled}
      focusable={props.focusable ?? (preserve() ? false : undefined)}
      onPress={props.onPress}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      class="w-7 h-7 rounded-[8px] items-center justify-center shrink-0 focus-visible:outline-2 focus-visible:outline-ring"
      style={animate() ? colorTransition() : undefined}
      hoverStyle={props.disabled ? undefined : { backgroundColor: hoverWash() }}
      activeStyle={props.disabled ? undefined : { backgroundColor: pressedFill() }}
    >
      <Icon
        name={props.icon}
        size={props.size ?? 15}
        tone={props.disabled ? "pane-icon-disabled" : hovered() ? "foreground" : "fg-muted"}
      />
    </BaseButton>
  );
}

/** The host supplies the enabled panels in registry order and owns the
 * close action. Stays on a single 32pt borderless row aligned with pane
 * headers and locked to the 12px left/right rails; only drops below system
 * window controls when non-macOS caption buttons leave fewer than 120pt. */
export function InspectorHeader<T extends string>(props: {
  options: readonly InspectorChoice<T>[];
  value: T;
  onChange: (value: T) => void;
  onClose: () => void;
  onMove?: (source: T, destination: T) => void;
  onReset?: () => void;
  /** Width reserved for the window toolbar, including its own close toggle. */
  inset?: number;
  /** Initial width hint so frame 1 never flashes a narrower layout mode. */
  widthHint?: number;
}) {
  const measuredWidth = signal<number | null>(null);
  const width = () => measuredWidth() ?? props.widthHint ?? 348;
  const multiple = computed(() => props.options.length > 1);
  const inset = () => props.inset ?? 0;
  // Never wrap on macOS (inset ~40px for the toggle button alone). Reserve
  // row-2 fallback solely for Windows/Linux caption controls in tight widths.
  const stacked = () => inset() > 80 && width() - inset() < 120;
  const paddingRight = () => (stacked() || !inset() ? 12 : inset() + 4);
  const available = () => Math.max(0, width() - 12 - (stacked() ? 12 : inset() ? inset() + 4 : 44));
  return (
    <View
      testID="inspector-header"
      class="flex-row items-center pl-3 gap-1"
      style={{
        height: size.paneHeader,
        marginTop: stacked() ? size.paneHeader : 0,
        marginBottom: 6,
        paddingRight: paddingRight(),
      }}
      onLayout={e => {
        if (e.bounds.size.width > 0) measuredWidth.set(e.bounds.size.width);
      }}
    >
      {multiple() ? (
        <PanelTabs
          options={props.options}
          value={props.value}
          available={available()}
          onChange={props.onChange}
          onMove={props.onMove}
          onReset={props.onReset}
        />
      ) : (
        <View class="flex-row items-center gap-1.5 shrink min-w-0">
          <Icon name={props.options[0]?.icon ?? "sidebarRight"} size={15} tone="fg-secondary" />
          <Text class="text-[13px] font-medium text-foreground line-clamp-1 shrink">{props.options[0]?.label}</Text>
        </View>
      )}
      <View class="flex-1" />
      {!inset() ? (
        <InspectorIconButton
          testID={`${props.value}-close`}
          hintSide="bottom"
          hintAlign="end"
          icon="close"
          label="Close Inspector"
          onPress={props.onClose}
        />
      ) : null}
    </View>
  );
}

/** Uniform, symmetrical, borderless icon tabs (`28×28`, `rounded-[8px]`, `gap-1`).
 * Zero layout shift, zero mode switching, and zero clipping across 220–720px;
 * retains drag-to-reorder, context-menu reorder, keyboard Arrow navigation,
 * and delayed tooltips with shortcuts. */
function PanelTabs<T extends string>(props: {
  options: readonly InspectorChoice<T>[];
  value: T;
  available: number;
  onChange: (value: T) => void;
  onMove?: (source: T, destination: T) => void;
  onReset?: () => void;
}) {
  const preserve = PreserveInputFocus();
  const tabWidths = computed(() => props.options.map(tabWidth));
  const tabLefts = computed(() => {
    const ws = tabWidths();
    const out: number[] = [];
    let x = 0;
    for (let i = 0; i < ws.length; i++) {
      out.push(x);
      x += ws[i]! + TAB_GAP;
    }
    return out;
  });

  const animate = () => !reduceMotion() && duration(motion.popover) > 0;
  const drag = signal<{ from: number; to: number } | null>(null);
  const sourceIndex = (value: unknown) => {
    const panel = (value as { inspectorPanel?: unknown } | null)?.inspectorPanel;
    return props.options.findIndex(option => option.value === panel);
  };
  function destination(x: number) {
    const ws = tabWidths();
    let acc = 0;
    for (let i = 0; i < ws.length; i++) {
      if (x < acc + ws[i]! + TAB_GAP / 2) return i;
      acc += ws[i]! + TAB_GAP;
    }
    return Math.max(0, ws.length - 1);
  }
  function move(from: number, to: number) {
    const source = props.options[from];
    const target = props.options[to];
    if (source && target && source !== target) props.onMove?.(source.value, target.value);
  }
  function offset(i: number) {
    const d = drag();
    if (!d || !animate()) return 0;
    const shift = (tabWidths()[d.from] ?? TAB_SIZE) + TAB_GAP;
    if (i > d.from && i <= d.to) return -shift;
    if (i < d.from && i >= d.to) return shift;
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
  const line = () => {
    const d = drag();
    if (!d || d.from === d.to) return null;
    const lefts = tabLefts();
    const ws = tabWidths();
    if (d.to > d.from) return (lefts[d.to] ?? 0) + (ws[d.to] ?? 0) + TAB_GAP / 2;
    return Math.max(1, (lefts[d.to] ?? 0) - TAB_GAP / 2);
  };
  return (
    <Scroll horizontal class="shrink min-w-0" scrollbar={false}>
      <View
        testID="inspector-panel-strip"
        class="justify-center"
        canDrop={v => !!props.onMove && sourceIndex(v) >= 0}
        onDragOver={e => {
          const from = sourceIndex(e.value);
          const to = destination(e.x);
          if (from >= 0 && (drag()?.from !== from || drag()?.to !== to)) drag.set({ from, to });
        }}
        onDragLeave={() => drag.set(null)}
        onDrop={e => { drag.set(null); move(sourceIndex(e.value), destination(e.x)); }}
      >
        <Tabs
          testID="inspector-tabs"
          accessibilityLabel="Inspector"
          orientation="horizontal"
          class="flex-row items-center h-7"
          style={{ gap: TAB_GAP }}
        >
          <Each of={props.options} key={o => o.value}>
            {(o, index) => {
              const active = () => o().value === props.value;
              const w = () => tabWidths()[index()] ?? TAB_SIZE;
              const focused = signal(false);
              const hovered = signal(false);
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
              const hint = () => (o().shortcut ? `${o().label} (${o().shortcut})` : o().label);
              return (
                <View
                  testID={`inspector-slot-${o().value}`}
                  desktop={{ windowDrag: false }}
                  class={`h-7 justify-center ${animate() ? "data-dragging:opacity-0" : ""}`}
                  style={{
                    width: w(),
                    cursor: drag() ? "grabbing" : props.onMove ? "grab" : "pointer",
                    transform: `translateX(${offset(index())}px)`,
                    ...(drag() && animate()
                      ? { transitionProperty: "transform", transitionDuration: duration(motion.popover), transitionTimingFunction: motion.spring }
                      : {}),
                  }}
                  dragValue={props.onMove ? { inspectorPanel: o().value } : undefined}
                  dragPreview={props.onMove && animate() ? (
                    <View
                      class="h-7 flex-row items-center justify-center rounded-[8px]"
                      style={{
                        width: w(),
                        ...activeTabSurface(),
                        boxShadow: shadow.glass,
                        transform: `translate(${-w() / 2}px, -14px)`,
                      }}
                    >
                      {o().icon ? (
                        <Icon name={o().icon!} size={15} tone="foreground" />
                      ) : (
                        <Text class="text-[12px] text-foreground font-medium">{o().label}</Text>
                      )}
                    </View>
                  ) : undefined}
                  onContextMenu={() => menu(index())}
                  onFocusIn={() => focused.set(true)}
                  onFocusOut={() => focused.set(false)}
                >
                  <Tab
                    testID={`inspector-tabs-${o().value}`}
                    ref={r => { ref = r; }}
                    accessibilityLabel={o().label}
                    selected={active()}
                    accessibilityDescription={props.onMove ? "Drag or use Control Shift Left or Right to reorder." : undefined}
                    tooltip={drag() ? undefined : tooltip(hint(), "bottom", "start")}
                    focusable={preserve() ? false : undefined}
                    onPress={() => { if (!active()) props.onChange(o().value); }}
                    onMouseEnter={() => hovered.set(true)}
                    onMouseLeave={() => hovered.set(false)}
                    class={`h-7 flex-row items-center justify-center rounded-[8px] focus-visible:outline-2 focus-visible:outline-ring ${
                      o().icon ? "" : "px-2"
                    }`}
                    style={{
                      ...(animate() ? colorTransition() : {}),
                      ...(active() ? activeTabSurface() : {}),
                    }}
                    hoverStyle={active() || drag() ? undefined : { backgroundColor: hoverWash() }}
                    activeStyle={active() || drag() ? undefined : { backgroundColor: pressedFill() }}
                  >
                    {o().icon ? (
                      <Icon
                        name={o().icon!}
                        size={15}
                        tone={active() || hovered() ? "foreground" : "fg-muted"}
                      />
                    ) : (
                      <Text
                        class={`text-[12px] font-medium line-clamp-1 ${active() || hovered() ? "text-foreground" : "text-fg-muted"}`}
                        style={{ transform: "translateY(-0.5px)" }}
                      >
                        {o().label}
                      </Text>
                    )}
                  </Tab>
                </View>
              );
            }}
          </Each>
        </Tabs>
        {line() != null ? (
          <View
            testID="inspector-drop-line"
            class="absolute w-[2px] h-4 bg-ring rounded-full"
            style={{ left: line()! - 1, pointerEvents: "none" }}
          />
        ) : null}
      </View>
    </Scroll>
  );
}

/** Unified single-row 32pt header shared by all 4 Inspector plugins
 * (Files, Git, Agents, Quota). Flows directly into the scrollable body with
 * zero stray lines so switching plugins never shifts vertical rhythm. */
export function InspectorSectionHeader(props: {
  testID?: string;
  leading: JSX.Element;
  trailing?: JSX.Element;
  hairline?: boolean;
}) {
  return (
    <View
      testID={props.testID}
      class={`h-8 px-3 flex-row items-center gap-1.5 min-w-0 shrink-0 ${
        props.hairline ? "border-b border-separator/45" : ""
      }`}
    >
      <View class="flex-1 flex-row items-center gap-1.5 min-w-0">{props.leading}</View>
      {props.trailing ? (
        <View class="flex-row items-center gap-0.5 shrink-0">{props.trailing}</View>
      ) : null}
    </View>
  );
}

export interface InspectorPillOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly tooltip?: string;
}

/** Compact borderless `rounded-full` inline switcher shared by Git
 * (`Changes | History`), Agents (`Project | Host`), and Quota
 * (`Codex | Claude | Agy`). */
export function InspectorPillSwitch<T extends string>(props: {
  testID: string;
  label: string;
  options: readonly InspectorPillOption<T>[];
  value: T;
  onChange: (value: T) => void;
  compact?: boolean;
}) {
  const preserve = PreserveInputFocus();
  const animate = () => !reduceMotion() && duration(motion.hover) > 0;
  return (
    <Tabs
      testID={props.testID}
      accessibilityLabel={props.label}
      orientation="horizontal"
      class="flex-row items-center h-6 p-[2px] rounded-full shrink-0"
      style={{ gap: 1, backgroundColor: pillTrackFill() }}
    >
      <Each of={props.options} key={o => o.value}>
        {(o) => {
          const active = () => o().value === props.value;
          const hovered = signal(false);
          return (
            <Tab
              testID={`${props.testID}-${o().value}`}
              accessibilityLabel={o().accessibilityLabel ?? o().label}
              selected={active()}
              tooltip={o().tooltip ? tooltip(o().tooltip, "bottom", "end") : undefined}
              focusable={preserve() ? false : undefined}
              onPress={() => { if (!active()) props.onChange(o().value); }}
              onMouseEnter={() => hovered.set(true)}
              onMouseLeave={() => hovered.set(false)}
              class={`h-5 flex-row items-center justify-center rounded-full shrink-0 focus-visible:outline-2 focus-visible:outline-ring ${
                props.compact ? "px-1.5" : "px-2"
              }`}
              style={{
                ...(animate() ? colorTransition() : {}),
                ...(active() ? activePillSurface() : {}),
              }}
              hoverStyle={active() ? undefined : { backgroundColor: pillHoverFill() }}
              activeStyle={active() ? undefined : { backgroundColor: pressedFill() }}
            >
              <Text
                class={`font-medium line-clamp-1 ${props.compact ? "text-[11px]" : "text-[11.5px]"} ${
                  active() ? "text-foreground" : hovered() ? "text-fg-secondary" : "text-fg-muted"
                }`}
                style={{ transform: "translateY(-0.5px)" }}
              >
                {o().label}
              </Text>
            </Tab>
          );
        }}
      </Each>
    </Tabs>
  );
}

/** Quiet remote-host pill rendered ONLY when inspecting a remote SSH target
 * (redundant `Local` badges are hidden across all 4 Inspector plugins). */
export function InspectorRemoteBadge(props: {
  host: string;
  testID?: string;
  unavailable?: boolean;
  maxWidth?: number;
}) {
  const bg = () => {
    if (props.unavailable) return color("destructive-bg");
    const dark = appearance() === "dark";
    return translucent(color("foreground"), dark ? 0.07 : 0.055);
  };
  return (
    <View
      testID={props.testID}
      class="flex-row items-center gap-1 rounded-full px-1.5 h-[18px] min-w-0 shrink"
      style={{ maxWidth: props.maxWidth ?? 108, backgroundColor: bg() }}
      tooltip={tooltip(`Remote host: ${props.host}`, "bottom", "end")}
    >
      <Icon name="server" size={10} tone={props.unavailable ? "destructive" : "fg-secondary"} />
      <Text
        class={`text-[10.5px] font-medium shrink line-clamp-1 ${
          props.unavailable ? "text-destructive" : "text-fg-secondary"
        }`}
        style={{ textOverflow: "ellipsis-middle" }}
      >
        {props.host}
      </Text>
    </View>
  );
}

/** Secondary views inside a plugin use a quiet baseline underline — distinct
 * from the top-level tab strip, with optional right-aligned status/count. */
export function InspectorTabs<T extends string>(props: {
  label: string;
  testID: string;
  options: readonly InspectorChoice<T>[];
  value: T;
  onChange: (value: T) => void;
  trailing?: JSX.Element;
}) {
  const preserve = PreserveInputFocus();
  const animate = computed(() => !reduceMotion() && duration(motion.popover) > 0);
  const strip = () => (
    <Scroll horizontal class={props.trailing ? "flex-1 min-w-0" : "shrink min-w-0"} scrollbar={false}>
      <Tabs
        testID={props.testID}
        accessibilityLabel={props.label}
        orientation="horizontal"
        class="flex-row items-center h-8 gap-3.5"
        indicatorClass={animate() ? "bottom-0 h-[2px] rounded-full bg-foreground" : undefined}
      >
        <Each of={props.options} key={o => o.value}>
          {(o) => {
            const active = () => o().value === props.value;
            return (
              <Tab
                testID={`${props.testID}-${o().value}`}
                accessibilityLabel={o().label}
                selected={active()}
                focusable={preserve() ? false : undefined}
                onPress={() => { if (!active()) props.onChange(o().value); }}
                class="flex-row items-center justify-center focus-visible:outline-2 focus-visible:outline-ring h-8 gap-1.5"
                style={colorTransition()}
              >
                {o().icon ? <Icon name={o().icon!} size={13} tone={active() ? "foreground" : "fg-secondary"} /> : null}
                <Text class={`text-[12px] font-medium ${active() ? "text-foreground" : "text-fg-secondary"}`}>{o().label}</Text>
                {active() && !animate() ? <View class="absolute bottom-0 left-0 right-0 h-[2px] rounded-full bg-foreground" /> : null}
              </Tab>
            );
          }}
        </Each>
      </Tabs>
    </Scroll>
  );
  if (props.trailing) {
    return (
      <View class="flex-1 flex-row items-center gap-2 min-w-0">
        {strip()}
        <View class="shrink-0 flex-row items-center">{props.trailing}</View>
      </View>
    );
  }
  return strip();
}

/** All panels share this first line and a second line for the current
 * path or account. Actions stay at the trailing edge of the first line. */
export function InspectorContext(props: {
  testID?: string;
  title: JSX.Element;
  actions?: JSX.Element;
  children?: JSX.Element;
  border?: boolean;
}) {
  return (
    <View testID={props.testID} class={`px-3 py-2 gap-1 min-w-0 ${props.border ? "border-b border-separator/60" : ""}`}>
      <View class="min-h-6 flex-row items-center min-w-0 gap-1.5">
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
      <Text
        class={`text-[11px] shrink line-clamp-1 ${props.unavailable ? "text-destructive" : "text-fg-secondary"}`}
        style={{ textOverflow: "ellipsis-middle" }}
      >
        {props.host}
      </Text>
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
            variant="pane"
            icon="refresh"
            hintAlign="end"
            hintSide="bottom"
            label={props.label}
            disabled={props.disabled || !props.onPress}
            onPress={props.onPress}
          />
        }>
          <View
            testID={props.testID ? `${props.testID}-spinner` : undefined}
            role="status"
            accessibilityLabel={`Refreshing: ${props.label}`}
            accessibilityState={{ busy: true }}
            style={reduceMotion() || !duration(motion.hover) ? {} : {
              animationName: "spin",
              animationDuration: 900,
              animationTimingFunction: "linear",
              animationIterationCount: "infinite",
            }}
          >
            <Icon name="spinner" size={14} tone="fg-secondary" />
          </View>
        </If>
      </If>
    </View>
  );
}

/** Calm section heading with quiet right-aligned tabular count (no boxy pill). */
export function InspectorHeading(props: { title: string; count?: number | string; testID?: string; trailing?: JSX.Element }) {
  return (
    <View testID={props.testID} class="h-7 px-3 flex-row items-center gap-1.5">
      <Text role="header" class="text-[11px] font-semibold text-fg-secondary line-clamp-1 shrink">{props.title}</Text>
      <View class="flex-1" />
      {props.count != null ? (
        <Text class="text-[11px] text-fg-muted shrink-0" style={{ fontVariant: ["tabular-nums"] }}>
          {String(props.count)}
        </Text>
      ) : null}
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
  selected?: boolean;
}) {
  const preserve = PreserveInputFocus();
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={tooltip(props.tooltip, "top", "end")}
      selected={props.selected}
      focusable={preserve() ? false : undefined}
      onPress={props.onPress}
      class={`mx-1 px-2 flex-row gap-2 items-center rounded-(--radius-row) focus-visible:outline-2 focus-visible:outline-ring ${props.multiline ? "py-1.5" : "h-[30px]"}`}
      style={{
        ...colorTransition(),
        backgroundColor: props.selected ? rowFill(true) : undefined,
      }}
      hoverStyle={props.selected ? undefined : { backgroundColor: rowFill(false, true) }}
      activeStyle={{ backgroundColor: pressedFill() }}
    >
      {props.children}
    </BaseButton>
  );
}

/** Optically centered empty, loading, or error state with optional title and action. */
export function InspectorNote(props: {
  testID?: string;
  icon: IconName;
  title?: string;
  text: string;
  tone?: IconTone;
  error?: boolean;
  action?: { label: string; onPress: () => void; testID?: string };
}) {
  const iconTone = (): IconTone => props.tone ?? (props.error ? "status-blocked" : "fg-muted");
  return (
    <View testID={props.testID} class="flex-1 items-center justify-center gap-1.5 px-5 pt-3 pb-[12%]">
      <Icon name={props.error ? "warning" : props.icon} tone={iconTone()} size={18} />
      {props.title ? (
        <Text class="text-[13px] font-medium text-center text-foreground line-clamp-2" style={{ maxWidth: 240 }}>
          {props.title}
        </Text>
      ) : null}
      <Text class="text-[12px] text-center text-fg-secondary line-clamp-5" style={{ maxWidth: 240 }}>
        {props.text}
      </Text>
      {props.action ? (
        <View class="pt-1">
          <Button
            testID={props.action.testID}
            label={props.action.label}
            variant="quiet"
            size="sm"
            onPress={props.action.onPress}
          />
        </View>
      ) : null}
    </View>
  );
}

/** The hit area is much taller than the feedback, which stays neutral. */
export function InspectorGrip(props: { testID?: string }) {
  return (
    <View
      testID={props.testID}
      class="w-[2px] h-8 rounded-full bg-fg-secondary opacity-0 group-hover:opacity-60 group-active:opacity-90"
      style={{ ...colorTransition(), transitionProperty: "opacity", pointerEvents: "none" }}
    />
  );
}
