import { cleanup, computed, effect, keymap, linkedSignal, Scroll, signal, Text, View, type InputRef, type ViewRef } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { t } from "../../state/i18n";
import { color, frosted, Icon, IconButton, Pressable, rowFill, shadow, tooltip, translucent } from "../../ui";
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
  width: number;
  height: number;
  effort?: Config;
  disabled?: boolean;
  onSelectModel: (value: string) => void;
  onSelectEffort: (value: string) => void;
  onClose: () => void;
}

export function ModelPicker(props: ModelPickerProps) {
  const query = signal("");
  const composing = signal(false);
  const searchFocused = signal(false);
  const compact = () => props.height < 245 || props.width < 340;
  const hasEffort = () => (props.effort?.options.length ?? 0) > 1;
  const listHeight = computed(() => Math.min(240, Math.max(42, props.height - (hasEffort() ? 94 : 50))));
  const optionRefs = new Map<string, ViewRef>();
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
    if (props.disabled || composing()) return;
    const list = filtered();
    const choice = list[activeIdx()] ?? list[0];
    if (!choice) return;
    if (choice.value !== props.model.value) props.onSelectModel(choice.value);
    props.onClose();
  };

  effect(() => {
    // A shorter popup must keep the current row in sight after it is fitted.
    listHeight();
    const current = filtered()[activeIdx()];
    if (!current) return;
    const timer = setTimeout(() => optionRefs.get(current.value)?.reveal({ vertical: "nearest", animated: false }), 0);
    cleanup(() => clearTimeout(timer));
  });

  // Let the native input handle Return, marked text and cursor movement.
  // No global arrow bindings survive a click outside the search field.
  effect(() => {
    if (!searchFocused() || composing() || props.disabled) return;
    const step = (delta: number) => {
      const length = filtered().length;
      if (length) activeIdx.set((activeIdx() + delta + length) % length);
    };
    cleanup(keymap.bind({ down: () => step(1), up: () => step(-1) },
      { when: "always", overFocused: true, repeat: true }));
    if (!query() && props.effort && props.effort.options.length > 1) {
      cleanup(keymap.bind({ left: () => stepEffort(-1), right: () => stepEffort(1) },
        { when: "always", overFocused: true }));
    }
  });

  return (
    <View
      testID="agent-model-picker"
      class="rounded-[12px] border border-panel-border overflow-hidden"
      style={{
        width: props.width,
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
          accessibilityLabel={t("ext.agentSessions.modelSearch")}
          placeholder={t("ext.agentSessions.modelSearch") + "…"}
          value={query()}
          autoCorrect={false}
          autoCapitalize="none"
          submitBehavior="submit"
          class="flex-1 min-w-0 text-[13px] text-foreground placeholder:text-sidebar-label"
          style={{ backgroundColor: "transparent", borderWidth: 0, padding: 0 }}
          onChange={e => query.set(e.value)}
          onFocus={() => searchFocused.set(true)}
          onBlur={() => searchFocused.set(false)}
          onCompositionChange={e => composing.set(e.composing)}
          onSubmit={commit}
        />
        {query() ? (
          <IconButton icon="errorCircle" size={12} label={t("ext.agentSessions.clearModels")} onPress={() => { query.set(""); searchRef?.focus(); }} />
        ) : null}
        <IconButton icon="close" size={13} label={t("ext.agentSessions.closeModels")} variant="plain" onPress={props.onClose} />
      </View>

      {/* Model options list */}
      <Scroll testID="agent-model-options" style={{ maxHeight: listHeight() }} contentClass="p-1.5 gap-0.5">
        {!filtered().length ? (
          <View class="px-3 py-4 items-center">
            <Text class="text-[12px] text-sidebar-label">{t("ext.agentSessions.noModels")}</Text>
          </View>
        ) : null}
        <Each of={filtered()} key={o => o.value}>
          {(option, i) => {
            const isCurrent = () => option().value === props.model.value;
            const isHighlighted = () => i() === activeIdx();
            return (
              <BaseButton
                testID={"agent-model-option-" + i()}
                accessibilityLabel={option().label}
                disabled={props.disabled}
                tooltip={tooltip(option().label.length > 26 ? option().label : undefined, "top", "start")}
                selected={isCurrent()}
                onPress={() => {
                  if (props.disabled) return;
                  if (option().value !== props.model.value) {
                    props.onSelectModel(option().value);
                  }
                  props.onClose();
                }}
                class="flex-row items-center gap-2.5 px-2.5 py-2 rounded-[8px] focus-visible:outline-2 focus-visible:outline-ring"
                style={{ backgroundColor: rowFill(isHighlighted()) }}
                hoverStyle={isHighlighted() ? undefined : { backgroundColor: rowFill(false, true) }}
              >
                <View
                  ref={r => { if (r) optionRefs.set(option().value, r); else optionRefs.delete(option().value); }}
                  class="absolute inset-0 rounded-[8px]"
                  style={{ pointerEvents: "none" }}
                />
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text style={{ textOverflow: "ellipsis-middle" }} class={`text-[13px] line-clamp-1 ${isCurrent() ? "font-semibold text-foreground" : "text-foreground"}`}>
                    {option().label}
                  </Text>
                  {option().description && !compact() ? (
                    <Text class={`text-[11px] line-clamp-1 ${isHighlighted() ? "text-sidebar-label-selected" : "text-sidebar-label"}`}>{option().description}</Text>
                  ) : null}
                </View>
                {isCurrent() ? <Icon name="check" size={14} tone="primary" /> : null}
              </BaseButton>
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
          <View class="flex-row items-center gap-1.5 shrink-0">
            <EffortRing value={props.effort.value} options={props.effort.options} size={13} />
            {!compact() ? <Text class="text-[11px] font-medium text-sidebar-control">{props.effort.label || t("ext.agentSessions.effort")}</Text> : null}
          </View>
          <Scroll horizontal scrollbar={false} class="flex-1 min-w-0 h-6" contentClass="flex-row items-center justify-end gap-1 grow">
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
                    <Text class={`text-[11px] ${active() ? "font-semibold text-foreground" : "text-sidebar-control"}`}>
                      {opt().label}
                    </Text>
                  </Pressable>
                );
              }}
            </Each>
          </Scroll>
        </View>
      ) : null}
    </View>
  );
}
