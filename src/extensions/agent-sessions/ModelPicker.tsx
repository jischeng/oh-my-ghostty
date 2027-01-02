import { cleanup, computed, effect, keymap, linkedSignal, Scroll, signal, Text, View, type InputRef, type ViewRef } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { t } from "../../state/i18n";
import { color, frosted, Icon, IconButton, LevelSlider, PopupSelect, rowFill, shadow, tooltip } from "../../ui";
import { effortLevels, type Choice, type Config } from "./model";

/** Leave room for every stop and for the widest value in the fixed center badge. */
export function effortFits(options: readonly Choice[], width: number): boolean {
  const available = width - (width < 276 ? 26 : 100);
  return options.length > 1 && options.length <= 8 && available >= options.length * 28 &&
    options.every(o => 32 + o.label.replace(/[^\x00-\x7f]/g, "xx").length * 7 <= available * .65);
}

export interface ModelPickerProps {
  model: Config;
  composing: import("nsh").Signal<boolean>;
  width: number;
  height: number;
  effort?: Config;
  disabled?: boolean;
  onSelectModel: (value: string) => void;
  onSelectEffort: (value: string) => void | Promise<void>;
  onClose: () => void;
}

export function ModelPicker(props: ModelPickerProps) {
  const query = signal("");
  const composing = props.composing;
  cleanup(() => composing.set(false));
  const searchFocused = signal(false);
  const compact = () => props.height < 245 || props.width < 340;
  const hasEffort = () => (props.effort?.options.length ?? 0) > 1;
  const tight = () => props.height < 164;
  const listHeight = computed(() => {
    const header = tight() ? 32 : 40;
    const footer = hasEffort() ? (tight() ? 35 : 45) : 0;
    return Math.min(264, Math.max(34, props.height - header - footer - 2));
  });
  let searchRef: InputRef | undefined;
  const pendingEffort = signal<string | null>(null);
  const selectEffort = async (value: string) => {
    if (props.disabled || pendingEffort() || composing() || value === props.effort?.value) return;
    pendingEffort.set(value);
    // The slider drops focus when disabled during the adapter round trip.
    // Return to search now, so a later reply never steals focus from a split.
    searchRef?.focus();
    try { await props.onSelectEffort(value); }
    finally { pendingEffort.set(null); }
  };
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

  effect(() => {
    const timer = setTimeout(() => searchRef?.focus(), 0);
    cleanup(() => clearTimeout(timer));
  });

  const stepEffort = (delta: number) => {
    const eff = props.effort;
    if (!eff || eff.options.length < 2 || props.disabled) return;
    const idx = eff.options.findIndex(o => o.value === eff.value);
    const next = idx < 0 ? (delta > 0 ? 0 : eff.options.length - 1) : idx + delta;
    if (eff.options[next]) selectEffort(eff.options[next].value);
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
      <View class="px-3 flex-row items-center gap-2 border-b border-panel-separator" style={{ height: tight() ? 32 : 40 }}>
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
      <Scroll testID="agent-model-options" style={{ maxHeight: listHeight() }} contentClass={tight() ? "p-1 gap-0.5" : "p-1.5 gap-0.5"}>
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
                disabled={props.disabled || composing()}
                tooltip={tooltip(option().label.length > 26 ? option().label : undefined, "top", "start")}
                selected={isCurrent()}
                onPress={() => {
                  if (props.disabled || composing()) return;
                  if (option().value !== props.model.value) {
                    props.onSelectModel(option().value);
                  }
                  props.onClose();
                }}
                class={`flex-row items-center gap-2.5 px-2.5 ${tight() ? "py-1" : "py-2"} rounded-[8px] focus-visible:outline-2 focus-visible:outline-ring`}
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

      <If when={hasEffort() ? props.effort : undefined}>
        {effort => (
          <View testID="agent-effort-bar"
            class={`border-t border-panel-separator flex-row items-center min-w-0 ${props.width >= 276 ? "pl-[18px] pr-[14px] gap-3.5" : "px-3 gap-2"}`}
            style={{ height: tight() ? 35 : 45 }}>
            {effortFits(effort().options, props.width) && effort().options.some(o => o.value === effort().value) ? (
              <>
                {props.width >= 276 ? <Text class="text-[12px] text-sidebar-control">{t("ext.agentSessions.effort")}</Text> : null}
                <LevelSlider testID="agent-effort-slider" label={t("ext.agentSessions.effort")}
                  value={pendingEffort() ?? effort().value} options={effortLevels(effort().options)} disabled={props.disabled || composing()}
                  onChange={selectEffort} />
              </>
            ) : (
              <>
                <Text class="flex-1 min-w-0 text-[12px] text-sidebar-control line-clamp-1">{t("ext.agentSessions.effort")}</Text>
                <PopupSelect testID="agent-effort-select" placement="top" maxLabelWidth={Math.max(30, props.width - 128)}
                  value={effort().value} options={effort().options} disabled={props.disabled || composing()}
                  label={t("ext.agentSessions.effort")} onChange={selectEffort} />
              </>
            )}
          </View>
        )}
      </If>
    </View>
  );
}
