// Shared NSH chrome for built-in Inspector panels. Layout and event routing
// live in the host. The components here know nothing about sessions or Git.
import { computed, effect, reduceMotion, Scroll, Text, View, type JSX, type ViewRef } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { IconButton, Pressable, PreserveInputFocus } from "./button";
import { Icon } from "./icon";
import type { IconName } from "./icons";
import { Count } from "./marks";
import { colorTransition, duration, motion, rowFill } from "./tokens";
import { tooltip } from "./tooltip";

interface InspectorChoice<T> {
  value: T;
  label: string;
  icon?: IconName;
}

/** Plugin tabs use a quiet fill. Views inside a plugin use a baseline so
 * the two levels are distinguishable even with colour disabled. */
export function InspectorTabs<T extends string>(props: {
  label: string;
  testID: string;
  options: readonly InspectorChoice<T>[];
  value: T;
  onChange: (value: T) => void;
  level?: "panel" | "view";
}) {
  const preserve = PreserveInputFocus();
  const views = () => props.level === "view";
  const animate = computed(() => !reduceMotion() && duration(motion.popover) > 0);
  return (
    <Scroll horizontal class="shrink min-w-0" scrollbar={false}>
      <Tabs
        testID={props.testID}
        accessibilityLabel={props.label}
        orientation="horizontal"
        class={`flex-row items-center ${views() ? "h-8 gap-3" : "h-7 gap-0.5"}`}
        indicatorClass={views() && animate() ? "bottom-0 h-[2px] rounded-full bg-foreground" : undefined}
      >
        <Each of={props.options} key={o => o.value}>
          {(o) => {
            const active = computed(() => o().value === props.value);
            let ref: ViewRef | undefined;
            // A panel selected by shortcut can be outside a crowded strip.
            effect(() => {
              if (active() && !views()) ref?.reveal({ horizontal: "nearest", vertical: "nearest", animated: false });
            });
            return (
              <Tab
                testID={`${props.testID}-${o().value}`}
                ref={r => { ref = r; }}
                accessibilityLabel={o().label}
                selected={active()}
                focusable={preserve() ? false : undefined}
                onPress={() => { if (!active()) props.onChange(o().value); }}
                class={`flex-row items-center justify-center gap-1.5 focus-visible:outline-2 focus-visible:outline-ring ${views()
                  ? "h-8" : "h-7 px-2 rounded-(--radius-row)"} ${!active() && !views() ? "hover:bg-toolbar-pressed" : ""}`}
                style={{ ...colorTransition(), ...(active() && !views() ? { backgroundColor: rowFill(true) } : {}) }}
              >
                {o().icon ? <Icon name={o().icon!} size={14} tone={active() ? "foreground" : "fg-secondary"} /> : null}
                <Text class={`${views() ? "text-[12px]" : "text-[13px]"} font-medium ${active() ? "text-foreground" : "text-fg-secondary"}`}>{o().label}</Text>
                {views() && active() && !animate() ? <View class="absolute bottom-0 left-0 right-0 h-[2px] rounded-full bg-foreground" /> : null}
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

export function InspectorHostLabel(props: { host: string; remote: boolean; testID?: string; ownLine?: boolean }) {
  return (
    <View
      testID={props.testID}
      class={`flex-row items-center gap-1 min-w-0 ${props.ownLine ? "max-w-[75%]" : "max-w-[40%]"}`}
      tooltip={tooltip(props.remote ? `Remote host: ${props.host}` : props.host, "bottom", "end")}
    >
      <Icon name={props.remote ? "server" : "laptop"} size={12} tone="fg-secondary" />
      <Text class="text-[11px] text-fg-secondary shrink line-clamp-1" style={{ textOverflow: "ellipsis-middle" }}>{props.host}</Text>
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
