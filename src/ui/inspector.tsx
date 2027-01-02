// Shared NSH chrome for built-in Inspector panels. Layout and event routing
// live in the host. The components here know nothing about sessions or Git.
import { cleanup, computed, context, effect, keymap, reduceMotion, Scroll, signal, Text, untracked, View, type JSX, type ViewRef } from "nsh";
import { Button as BaseButton, Tab, Tabs, type Align, type Placement } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { appearance } from "../state/appearance";
import { t } from "../state/i18n";
import { Button, IconButton, PreserveInputFocus } from "./button";
import { translucent } from "./glass";
import { Icon, type IconTone } from "./icon";
import type { IconName } from "./icons";
import {
  activeCapsuleSurface,
  CAPSULE_GAP,
  CAPSULE_ITEM_SIZE,
  CAPSULE_PAD,
  capsuleHoverFill,
  capsulePressedFill,
  capsuleTrackFill,
  computeCapsuleWindow,
  LogoCapsule,
} from "./logo-capsule";
import { color, colorTransition, duration, inspectorLayout, motion, rowFill, shadow, size } from "./tokens";
import { tooltip } from "./tooltip";

export { activeCapsuleSurface, capsuleHoverFill, capsulePressedFill, capsuleTrackFill } from "./logo-capsule";

interface InspectorChoice<T> {
  value: T;
  label: string;
  icon?: IconName;
  shortcut?: string;
}

const TAB_SIZE = CAPSULE_ITEM_SIZE;
const TAB_GAP = CAPSULE_GAP;

/** Width of a Row 1 tab: uniform 24×24 icon circle inside the 28pt capsule;
 * falls back to compact text width only if a custom extension omits an icon. */
function tabWidth<T>(o: InspectorChoice<T>): number {
  if (o.icon) return TAB_SIZE;
  return Math.max(48, Math.min(92, 16 + Math.ceil(o.label.length * 6.8)));
}

/** Quiet hover wash for borderless Row 1 icon controls. */
function hoverWash(): string {
  return capsuleHoverFill();
}

/** Quiet pressed wash matching `rowFill`, visible on both Glass and Classic. */
function pressedFill(): string {
  return capsulePressedFill();
}

/** Subtle borderless capsule track fill for inline `InspectorPillSwitch` controls. */
function pillTrackFill(): string {
  return capsuleTrackFill();
}

/** Whisper hover wash for inactive options inside `InspectorPillSwitch`. */
function pillHoverFill(): string {
  const dark = appearance() === "dark";
  return translucent(color("foreground"), dark ? 0.045 : 0.035);
}

/** Borderless tonal surface for the active `InspectorPillSwitch` option.
 * Zero outer or inner border outline in both dark and light appearances. */
function activePillSurface() {
  return activeCapsuleSurface();
}

/** Uniform 28×28 borderless icon button shared by Row 1 chrome controls
 * (`InspectorButton` toggle and standalone close button), matching the
 * exact hover geometry and resting tone of Row 1 tabs. */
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
      class="rounded-full items-center justify-center shrink-0 focus-visible:outline-2 focus-visible:outline-ring"
      style={{ width: inspectorLayout.toggleSize, height: inspectorLayout.toggleSize, ...(animate() ? colorTransition() : {}) }}
      hoverStyle={props.disabled ? undefined : { backgroundColor: hoverWash() }}
      activeStyle={props.disabled ? undefined : { backgroundColor: pressedFill() }}
    >
      <Icon
        name={props.icon}
        size={props.size ?? 15}
        tone={props.disabled ? "pane-icon-disabled" : hovered() ? "foreground" : "sidebar-control"}
      />
    </BaseButton>
  );
}

/** The host supplies the enabled panels in registry order and owns the
 * close action. Stays on a single 32pt borderless row aligned with pane
 * headers and aligned to the tree disclosure and refresh centers. Drops below system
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
  const paddingLeft = () => multiple() ? inspectorLayout.capsuleInset : inspectorLayout.inset;
  const paddingRight = () => stacked() || !inset() ? inspectorLayout.toggleInset : inset() + 4;
  const available = () => Math.max(0, width() - paddingLeft() - paddingRight() -
    (inset() ? 0 : inspectorLayout.toggleSize + 8)); // two 4pt gaps around the spacer
  return (
    <View
      testID="inspector-header"
      class="flex-row items-center gap-1 shrink-0"
      style={{
        height: size.paneHeader,
        marginTop: stacked() ? size.paneHeader : 0,
        marginBottom: inspectorLayout.headerGap,
        paddingLeft: paddingLeft(),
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
          label={t("workspace.closeInspector")}
          onPress={props.onClose}
        />
      ) : null}
    </View>
  );
}

/** Uniform, symmetrical, iOS Action Button-style sliding-window logo capsule
 * (`24×24` circular icon buttons inside a `28pt` `rounded-full` pill track).
 * Scales cleanly to 10–16+ plugins without wrapping, clipping, or shrinking;
 * retains drag-to-reorder, context-menu reorder, wheel/trackpad stepping,
 * keyboard Arrow navigation, and delayed tooltips with shortcuts. */
function PanelTabs<T extends string>(props: {
  options: readonly InspectorChoice<T>[];
  value: T;
  available: number;
  onChange: (value: T) => void;
  onMove?: (source: T, destination: T) => void;
  onReset?: () => void;
}) {
  const preserve = PreserveInputFocus();
  const activeIndex = computed(() => Math.max(0, props.options.findIndex(o => o.value === props.value)));
  const maxWidth = computed(() => Math.max(28, props.available || 240));
  const win = computed(() => computeCapsuleWindow(props.options.length, activeIndex(), maxWidth()));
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
    // Convert pointer x relative to the outer strip into track coordinates.
    const trackX = x - CAPSULE_PAD - win().translateX;
    const ws = tabWidths();
    let acc = 0;
    for (let i = 0; i < ws.length; i++) {
      if (trackX < acc + ws[i]! + TAB_GAP / 2) return i;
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
      { label: t("workspace.moveLeft"), disabled: i === 0, onSelect: () => move(i, i - 1) },
      { label: t("workspace.moveRight"), disabled: i === props.options.length - 1, onSelect: () => move(i, i + 1) },
      { type: "separator" },
      { label: t("workspace.resetPanelOrder"), disabled: !props.onReset, onSelect: () => props.onReset?.() },
    ]);
  }
  const dropLineX = (w: ReturnType<typeof computeCapsuleWindow>) => {
    const d = drag();
    if (!d || d.from === d.to) return null;
    const lefts = tabLefts();
    const ws = tabWidths();
    const trackPos =
      d.to > d.from
        ? (lefts[d.to] ?? 0) + (ws[d.to] ?? 0) + TAB_GAP / 2
        : Math.max(1, (lefts[d.to] ?? 0) - TAB_GAP / 2);
    return Math.max(1, Math.min(w.viewportWidth - 1, trackPos + w.translateX));
  };
  return (
    <View
      testID="inspector-panel-strip"
      class="justify-center shrink min-w-0"
      canDrop={v => !!props.onMove && sourceIndex(v) >= 0}
      onDragOver={e => {
        const from = sourceIndex(e.value);
        const to = destination(e.x);
        if (from >= 0 && (drag()?.from !== from || drag()?.to !== to)) drag.set({ from, to });
      }}
      onDragLeave={() => drag.set(null)}
      onDrop={e => { drag.set(null); move(sourceIndex(e.value), destination(e.x)); }}
    >
      <LogoCapsule
        testID="inspector-tabs"
        viewportTestID="inspector-tabs-viewport"
        items={props.options}
        itemKey={o => o.value}
        activeIndex={activeIndex()}
        maxWidth={maxWidth()}
        onStep={nextIdx => {
          const target = props.options[nextIdx];
          if (target && target.value !== props.value) props.onChange(target.value);
        }}
        renderTrack={(children, trackStyle) => (
          <Tabs
            accessibilityLabel={t("workspace.inspectorLabel")}
            orientation="horizontal"
            class="absolute top-0 bottom-0 flex-row items-center"
            style={trackStyle()}
          >
            {children}
          </Tabs>
        )}
        viewportOverlay={(w) => {
          const x = dropLineX(w);
          return x != null ? (
            <View
              testID="inspector-drop-line"
              class="absolute w-[2px] h-4 bg-ring rounded-full"
              style={{ left: x - 1, pointerEvents: "none" }}
            />
          ) : null;
        }}
        renderItem={({ item: o, index, active, visual }) => {
          const w = () => tabWidths()[index()] ?? TAB_SIZE;
          const focused = signal(false);
          const hovered = signal(false);
          effect(() => {
            const position = index();
            if (!focused() || !props.onMove) return;
            cleanup(keymap.bind({
              "ctrl+shift+left": () => move(position, position - 1),
              "ctrl+shift+right": () => move(position, position + 1),
            }, { when: "notEditing", overFocused: true }));
          });
          const hint = () => (o().shortcut ? `${o().label} (${o().shortcut})` : o().label);
          const slotOpacity = () => {
            const vis = visual();
            return hovered() && vis.peeking ? 0.9 : vis.opacity;
          };
          const slotScale = () => {
            const vis = visual();
            if (!vis.inWindow) return vis.scale;
            if (!vis.peeking) return 1;
            return hovered() ? 0.98 : vis.scale;
          };
          return (
            <View
              testID={`inspector-slot-${o().value}`}
              desktop={{ windowDrag: false }}
              class={`h-6 justify-center shrink-0 ${animate() ? "data-dragging:opacity-0" : ""}`}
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
                  class="h-6 flex-row items-center justify-center rounded-full"
                  style={{
                    width: w(),
                    ...activeCapsuleSurface(),
                    boxShadow: shadow.glass,
                    transform: `translate(${-w() / 2}px, -12px)`,
                  }}
                >
                  {o().icon ? (
                    <Icon name={o().icon!} size={14} tone="foreground" />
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
                accessibilityLabel={o().label}
                selected={active()}
                accessibilityDescription={props.onMove ? "Drag or use Control Shift Left or Right to reorder." : undefined}
                tooltip={drag() || !visual().inWindow ? undefined : tooltip(hint(), "bottom", "start")}
                focusable={preserve() ? false : undefined}
                onPress={() => { if (!active()) props.onChange(o().value); }}
                onMouseEnter={() => hovered.set(true)}
                onMouseLeave={() => hovered.set(false)}
                class={`h-6 flex-row items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-ring ${
                  o().icon ? "" : "px-2"
                }`}
                style={{
                  ...(animate() ? colorTransition() : {}),
                  ...(active() ? activeCapsuleSurface() : {}),
                  opacity: slotOpacity(),
                  ...(slotScale() !== 1 ? { transform: `scale(${slotScale()})` } : {}),
                }}
                hoverStyle={active() || drag() ? undefined : { backgroundColor: capsuleHoverFill() }}
                activeStyle={active() || drag() ? undefined : { backgroundColor: capsulePressedFill() }}
              >
                {o().icon ? (
                  <Icon
                    name={o().icon!}
                    size={14}
                    tone={active() || hovered() ? "foreground" : "sidebar-control"}
                  />
                ) : (
                  <Text
                    class={`text-[12px] font-medium line-clamp-1 ${active() || hovered() ? "text-foreground" : "text-sidebar-control"}`}
                    style={{ transform: "translateY(-0.5px)" }}
                  >
                    {o().label}
                  </Text>
                )}
              </Tab>
            </View>
          );
        }}
      />
    </View>
  );
}

// A narrow section trades optional metadata and then view labels for target
// identity. Only the header and controls inside it share this policy.
function sectionLayout(width: number, remote: boolean) {
  return {
    compact: width < (remote ? 340 : 290),
    menu: width < (remote ? 320 : 256),
    showCount: width >= (remote ? 340 : 270),
    hostLimit: width < 250 ? 52 : width < 340 ? 68 : 108,
  };
}
const SectionLayout = context(() => sectionLayout(348, false));

/** Standard plugin frame. A custom leading slot (e.g. filter) replaces the
 * title in the same 32pt row. Navigation stays above the shared body inset. */
export function InspectorSectionHeader(props: {
  testID?: string;
  titleID?: string;
  title?: string;
  titleHint?: string;
  host?: string;
  hostID?: string;
  unavailable?: boolean;
  count?: number;
  countID?: string;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  below?: JSX.Element;
  hairline?: boolean;
}) {
  const width = signal(348);
  const layout = computed(() => sectionLayout(width(), !!props.host));
  return (
    <View class="min-w-0 shrink-0" style={{ paddingBottom: inspectorLayout.bodyGap }}>
      <View
        testID={props.testID}
        onLayout={e => { if (e.bounds.size.width > 0) width.set(e.bounds.size.width); }}
        class={`flex-row items-center gap-1.5 min-w-0 shrink-0 ${
          props.hairline ? "border-b border-separator/45" : ""
        }`}
        style={{ height: size.paneHeader, paddingLeft: inspectorLayout.inset, paddingRight: inspectorLayout.inset }}
      >
        <View class="flex-1 flex-row items-center gap-1.5 min-w-0">
          {props.title ? (
            <Text testID={props.titleID} role="header" class="text-[13px] font-medium text-foreground line-clamp-1 shrink min-w-0"
              style={{ textOverflow: "ellipsis-middle" }} tooltip={tooltip(props.titleHint, "bottom", "end")}>
              {props.title}
            </Text>
          ) : null}
          {props.host ? (
            <InspectorRemoteBadge testID={props.hostID} host={props.host} unavailable={props.unavailable} maxWidth={layout().hostLimit} />
          ) : null}
          {props.count != null && layout().showCount ? (
            <Text testID={props.countID} class="text-[11px] text-sidebar-label shrink-0" style={{ fontVariant: ["tabular-nums"] }}>
              {String(props.count)}
            </Text>
          ) : null}
          {props.leading}
        </View>
        {props.trailing ? (
          <SectionLayout.Provider value={layout}>
            <View class="flex-row items-center gap-0.5 shrink-0">{props.trailing}</View>
          </SectionLayout.Provider>
        ) : null}
      </View>
      {props.below}
    </View>
  );
}

/** Native field picker used by the sidebars when there is room for just
 * the current value. A checked item describes the current field or view. */
export function SidebarMenuButton(props: {
  testID: string;
  labelID?: string;
  label: string;
  title: string;
  items: () => MenuItem[];
  hint?: string;
  align?: "start" | "end";
  focusable?: boolean;
}) {
  const hovered = signal(false);
  const preserve = PreserveInputFocus();
  const open = () => { void Menu.popup(props.items()); };
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={tooltip(props.hint ?? props.label, "bottom", props.align ?? "end")}
      focusable={props.focusable ?? (preserve() ? false : undefined)}
      onPress={open}
      onContextMenu={open}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      class="h-6 px-1 gap-1 flex-row items-center min-w-0 shrink rounded-[6px] focus-visible:outline-2 focus-visible:outline-ring"
      style={reduceMotion() ? undefined : colorTransition()}
      hoverStyle={{ backgroundColor: capsuleHoverFill() }}
      activeStyle={{ backgroundColor: capsulePressedFill() }}
    >
      <Text testID={props.labelID} class={`text-[11px] font-medium line-clamp-1 shrink ${hovered() ? "text-foreground" : "text-sidebar-control"}`}>
        {props.title}
      </Text>
      <Icon name="chevronDown" size={10} tone={hovered() ? "foreground" : "sidebar-control"} />
    </BaseButton>
  );
}

export interface InspectorPillOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly tooltip?: string;
}

/** Compact single-choice switch for Git and Agents. */
export function InspectorPillSwitch<T extends string>(props: {
  testID: string;
  label: string;
  options: readonly InspectorPillOption<T>[];
  value: T;
  onChange: (value: T) => void;
  compact?: boolean;
  optionID?: string;
  /** Collapse the same options into a native checked menu on narrow panels. */
  collapsed?: boolean;
  menuPrefix?: string;
  focusable?: boolean;
}) {
  const preserve = PreserveInputFocus();
  const animate = () => !reduceMotion() && duration(motion.hover) > 0;
  const section = SectionLayout();
  const compact = () => props.compact ?? section().compact;
  const prefix = () => props.optionID ?? props.testID;
  const current = () => props.options.find(o => o.value === props.value);
  const tabs = () => (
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
              testID={`${prefix()}-${o().value}`}
              accessibilityLabel={o().accessibilityLabel ?? o().label}
              selected={active()}
              tooltip={o().tooltip ? tooltip(o().tooltip, "bottom", "end") : undefined}
              focusable={props.focusable ?? (preserve() ? false : undefined)}
              onPress={() => { if (!active()) props.onChange(o().value); }}
              onMouseEnter={() => hovered.set(true)}
              onMouseLeave={() => hovered.set(false)}
              class={`h-5 flex-row items-center justify-center rounded-full shrink-0 focus-visible:outline-2 focus-visible:outline-ring ${
                compact() ? "px-1.5" : "px-2"
              }`}
              style={{
                ...(animate() ? colorTransition() : {}),
                ...(active() ? activePillSurface() : {}),
              }}
              hoverStyle={active() ? undefined : { backgroundColor: pillHoverFill() }}
              activeStyle={active() ? undefined : { backgroundColor: pressedFill() }}
            >
              <Text
                class={`font-medium line-clamp-1 ${compact() ? "text-[11px]" : "text-[11.5px]"} ${
                  active() || hovered() ? "text-foreground" : "text-sidebar-control"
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
  return (
    <If when={props.collapsed ?? section().menu} else={tabs()}>
      <SidebarMenuButton
        testID={`${prefix()}-menu`}
        focusable={props.focusable}
        align={props.menuPrefix ? "start" : "end"}
        title={(props.menuPrefix ?? "") + (current()?.label ?? props.value)}
        label={current()?.accessibilityLabel ?? `${props.label}: ${current()?.label ?? props.value}`}
        items={() => props.options.map(({ value, label }) => ({
          label, checked: props.value === value,
          onSelect: () => { if (value !== props.value) props.onChange(value); },
        }))}
      />
    </If>
  );
}

/** Host identity is read-only. A filled badge is reserved for connection failures. */
export function InspectorRemoteBadge(props: {
  host: string;
  testID?: string;
  unavailable?: boolean;
  maxWidth?: number;
}) {
  return (
    <View
      testID={props.testID}
      class={`flex-row items-center gap-1 h-[18px] min-w-0 shrink-0 ${props.unavailable ? "rounded-full px-1.5 bg-destructive-bg" : ""}`}
      style={{ maxWidth: props.maxWidth ?? 108 }}
      tooltip={tooltip(`Remote host: ${props.host}`, "bottom", "end")}
    >
      <Icon name="server" size={11} tone={props.unavailable ? "destructive" : "sidebar-label"} />
      <Text
        class={`text-[11px] font-medium shrink line-clamp-1 ${
          props.unavailable ? "text-destructive" : "text-sidebar-label"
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
        class={`text-[11px] shrink line-clamp-1 ${props.unavailable ? "text-destructive" : "text-sidebar-label"}`}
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
        <Text class="text-[11px] text-sidebar-label shrink-0" style={{ fontVariant: ["tabular-nums"] }}>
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
  hovered?: boolean;
  onHoverChange?: (hovered: boolean) => void;
}) {
  const preserve = PreserveInputFocus();
  const localHoveredId = signal<string | null>(null);
  const isHovered = () => props.hovered !== undefined ? props.hovered : localHoveredId() === props.testID;
  const setHovered = (value: boolean) => {
    if (props.onHoverChange) props.onHoverChange(value);
    else localHoveredId.set(value ? props.testID : untracked(localHoveredId) === props.testID ? null : untracked(localHoveredId));
  };
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={tooltip(props.tooltip, "top", "end")}
      selected={props.selected}
      focusable={preserve() ? false : undefined}
      onPress={props.onPress}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      class={`mx-1 px-2 flex-row gap-2 items-center rounded-(--radius-row) focus-visible:outline-2 focus-visible:outline-ring ${props.multiline ? "py-1.5" : "h-[30px]"}`}
      style={{
        ...colorTransition(),
        backgroundColor: rowFill(!!props.selected, isHovered()),
      }}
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
