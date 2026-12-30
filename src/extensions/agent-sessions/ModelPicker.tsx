import { cleanup, computed, effect, keymap, linkedSignal, Scroll, signal, Text, View, type InputRef } from "nsh";
import { Input } from "nsh/base";
import { color, frosted, Icon, IconButton, Pressable, rowFill, shadow, translucent } from "../../ui";
import type { Choice, Config } from "./model";

const EFFORT_LADDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Maps an effort value or index to a normalized 0..4 visual intensity tier. */
export function effortTier(value: string, options?: readonly Choice[]): number {
  const norm = value.trim().toLowerCase();
  const ladderIdx = EFFORT_LADDER.indexOf(norm);
  if (ladderIdx === 0 || ladderIdx === 1) return 0;
  if (ladderIdx === 2) return 1;
  if (ladderIdx === 3) return 1;
  if (ladderIdx === 4) return 2;
  if (ladderIdx === 5) return 3;
  if (ladderIdx >= 6) return 4;
  if (options && options.length > 1) {
    const idx = options.findIndex(o => o.value === value);
    if (idx >= 0) return Math.round((idx / (options.length - 1)) * 4);
  }
  return 2;
}

/** Compact Tern-style effort ring indicator drawn cleanly with native borders/dots. */
export function EffortRing(props: { value: string; options?: readonly Choice[]; size?: number }) {
  const tier = () => effortTier(props.value, props.options);
  const s = () => props.size ?? 13;
  const ringTone = () =>
    tier() === 0 ? color("fg-muted")
    : tier() >= 3 ? color("primary")
    : color("foreground");
  const innerSize = () =>
    tier() === 0 ? 0
    : tier() === 1 ? Math.max(3, Math.round(s() * 0.3))
    : tier() === 2 ? Math.max(5, Math.round(s() * 0.48))
    : tier() === 3 ? Math.max(7, Math.round(s() * 0.64))
    : Math.max(8, s() - 4);

  return (
    <View
      testID="agent-effort-ring"
      class="rounded-full items-center justify-center shrink-0"
      style={{
        width: s(),
        height: s(),
        borderWidth: 1.5,
        borderColor: tier() === 0 ? translucent(color("fg-muted"), 0.55) : ringTone(),
      }}
    >
      {innerSize() > 0 ? (
        <View
          class="rounded-full"
          style={{
            width: innerSize(),
            height: innerSize(),
            backgroundColor: ringTone(),
            opacity: tier() === 1 ? 0.65 : tier() === 2 ? 0.8 : 1,
          }}
        />
      ) : null}
    </View>
  );
}

export interface ModelPickerProps {
  model: Config;
  effort?: Config;
  disabled?: boolean;
  onSelectModel: (value: string) => void;
  onSelectEffort: (value: string) => void;
  onClose: () => void;
}

export function ModelPicker(props: ModelPickerProps) {
  const query = signal("");
  const hovered = signal(-1);
  const filtered = computed(() => {
    const q = query().trim().toLowerCase();
    const list = props.model.options;
    if (!q) return list;
    const words = q.split(/\s+/).filter(Boolean);
    return list.filter(o => {
      const hay = `${o.label} ${o.value} ${o.description ?? ""}`.toLowerCase();
      return words.every(w => hay.includes(w));
    });
  });

  const activeIdx = linkedSignal<number>(() => {
    const list = filtered();
    if (!list.length) return -1;
    if (query().trim()) return 0;
    const currentInList = list.findIndex(o => o.value === props.model.value);
    return currentInList >= 0 ? currentInList : 0;
  });

  let searchRef: InputRef | undefined;
  effect(() => {
    const timer = setTimeout(() => searchRef?.focus(), 0);
    cleanup(() => clearTimeout(timer));
  });

  const stepEffort = (delta: number) => {
    const eff = props.effort;
    if (!eff || eff.options.length < 2 || props.disabled) return;
    const idx = eff.options.findIndex(o => o.value === eff.value);
    const next = Math.max(0, Math.min(eff.options.length - 1, (idx < 0 ? 0 : idx) + delta));
    const target = eff.options[next];
    if (target && target.value !== eff.value) props.onSelectEffort(target.value);
  };

  const commit = () => {
    const list = filtered();
    const choice = list[activeIdx()] ?? list[0];
    if (!choice) return;
    if (choice.value !== props.model.value) props.onSelectModel(choice.value);
    props.onClose();
  };

  effect(() => {
    cleanup(keymap.bind("arrowdown", () => {
      const len = filtered().length;
      if (len > 0) activeIdx.set((activeIdx() + 1) % len);
    }, { when: "always", overFocused: true }));
    cleanup(keymap.bind("arrowup", () => {
      const len = filtered().length;
      if (len > 0) activeIdx.set((activeIdx() - 1 + len) % len);
    }, { when: "always", overFocused: true }));
    cleanup(keymap.bind("enter", commit, { when: "always", overFocused: true }));
    if (props.effort && props.effort.options.length > 1) {
      cleanup(keymap.bind("arrowleft", () => {
        if (!query()) stepEffort(-1);
      }, { when: "always", overFocused: true }));
      cleanup(keymap.bind("arrowright", () => {
        if (!query()) stepEffort(1);
      }, { when: "always", overFocused: true }));
    }
  });

  return (
    <View
      testID="agent-model-picker"
      class="w-full rounded-[12px] border border-panel-border overflow-hidden"
      style={{
        maxWidth: 480,
        ...frosted(color("panel"), "popover"),
        boxShadow: shadow.panel,
      }}
    >
      {/* Head: seamless search bar */}
      <View class="h-10 px-3 flex-row items-center gap-2 border-b border-panel-separator">
        <Icon name="search" size={14} tone="fg-muted" />
        <Input
          ref={r => { searchRef = r; }}
          testID="agent-model-search"
          accessibilityLabel="Search models"
          placeholder="Search models…"
          value={query()}
          autoCorrect={false}
          autoCapitalize="none"
          submitBehavior="submit"
          class="flex-1 min-w-0 text-[13px] text-foreground placeholder:text-fg-placeholder"
          style={{ backgroundColor: "transparent", borderWidth: 0, padding: 0 }}
          onChange={e => query.set(e.value)}
          onSubmit={commit}
        />
        {query() ? (
          <IconButton icon="errorCircle" size={12} label="Clear model search" onPress={() => { query.set(""); searchRef?.focus(); }} />
        ) : null}
        <IconButton icon="close" size={13} label="Close model picker" variant="plain" onPress={props.onClose} />
      </View>

      {/* Model options list */}
      <Scroll style={{ maxHeight: 240 }} contentClass="p-1.5 gap-0.5">
        {!filtered().length ? (
          <View class="px-3 py-4 items-center">
            <Text class="text-[12px] text-fg-muted">No matching models</Text>
          </View>
        ) : null}
        <Each of={filtered()} key={o => o.value}>
          {(option, i) => {
            const isCurrent = () => option().value === props.model.value;
            const isHighlighted = () => i() === activeIdx();
            return (
              <Pressable
                testID={"agent-model-option-" + i()}
                label={option().label}
                selected={isCurrent()}
                onPress={() => {
                  if (!props.disabled && option().value !== props.model.value) {
                    props.onSelectModel(option().value);
                  }
                  props.onClose();
                }}
                class="flex-row items-center gap-2.5 px-2.5 py-2 rounded-[8px]"
              >
                <View
                  class="absolute inset-0 rounded-[8px]"
                  style={{ backgroundColor: rowFill(isHighlighted(), hovered() === i()) }}
                  onMouseEnter={() => hovered.set(i())}
                  onMouseLeave={() => { if (hovered() === i()) hovered.set(-1); }}
                />
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class={`text-[13px] line-clamp-1 ${isCurrent() ? "font-semibold text-foreground" : "text-foreground"}`}>
                    {option().label}
                  </Text>
                  {option().description ? (
                    <Text class="text-[11px] text-fg-muted line-clamp-1">{option().description}</Text>
                  ) : null}
                </View>
                {isCurrent() ? <Icon name="check" size={14} tone="primary" /> : null}
              </Pressable>
            );
          }}
        </Each>
      </Scroll>

      {/* Effort / Thinking level bar at bottom when adapter exposes it */}
      {props.effort && props.effort.options.length > 1 ? (
        <View
          testID="agent-effort-bar"
          class="px-3 py-2 border-t border-panel-separator flex-row items-center gap-2 flex-wrap"
        >
          <View class="flex-row items-center gap-1.5 mr-1">
            <EffortRing value={props.effort.value} options={props.effort.options} size={13} />
            <Text class="text-[11px] font-medium text-fg-secondary">{props.effort.label || "Thinking"}</Text>
          </View>
          <View class="flex-1 flex-row items-center justify-end gap-1 flex-wrap">
            <Each of={props.effort.options} key={o => o.value}>
              {opt => {
                const active = () => opt().value === props.effort?.value;
                return (
                  <Pressable
                    testID={"agent-effort-option-" + opt().value}
                    label={opt().label}
                    selected={active()}
                    onPress={() => {
                      if (!props.disabled && opt().value !== props.effort?.value) {
                        props.onSelectEffort(opt().value);
                      }
                    }}
                    class={`h-6 px-2 rounded-full items-center justify-center ${
                      active() ? "bg-primary/15 border border-primary/40" : "hover:bg-tab-hover border border-transparent"
                    }`}
                  >
                    <Text class={`text-[11px] ${active() ? "font-semibold text-primary" : "text-fg-secondary"}`}>
                      {opt().label}
                    </Text>
                  </Pressable>
                );
              }}
            </Each>
          </View>
        </View>
      ) : null}
    </View>
  );
}
