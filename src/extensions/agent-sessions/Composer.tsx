import { cleanup, computed, effect, signal, Text, View, type InputRef } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { appearance } from "../../state/appearance";
import { t } from "../../state/i18n";
import { settings } from "../../state/settings";
import { Button, color, colorTransition, Icon, IconButton, Keycap, Pressable, shadow, StatusDot, translucent } from "../../ui";
import { agentFor } from "./catalog";
import {
  caption, effortConfig, extraConfig, formatElapsed, modeConfig, modelConfig, selected,
  type Config, type ContextUsage,
} from "./model";
import { EffortRing, ModelPicker } from "./ModelPicker";
import { generating, type Session } from "./session";

/** Formats a token window size compactly (`1000000` -> `"1M"`, `200000` -> `"200K"`). */
export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return (Number.isInteger(m) ? String(m) : m.toFixed(1).replace(/\.0$/, "")) + "M";
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return (k >= 100 || Number.isInteger(k) ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, "")) + "K";
  }
  return String(Math.round(n));
}

function folderBasename(cwd: string): string {
  const clean = cwd.replace(/[\\/]+$/, "");
  if (!clean) return cwd || "/";
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function ContextMeter(props: { usage: ContextUsage }) {
  const ratio = () => Math.max(0, Math.min(1, props.usage.used / Math.max(1, props.usage.size)));
  const pct = () => ratio() * 100;
  const pctLabel = () => {
    const r = ratio();
    if (props.usage.used > 0 && r < 0.01) return "<1%";
    return Math.round(r * 100) + "%";
  };
  const level = () => ratio() >= 0.85 ? "error" : ratio() >= 0.6 ? "warn" : "normal";
  const barColor = () =>
    level() === "error" ? color("status-error")
    : level() === "warn" ? color("status-blocked")
    : translucent(color("foreground"), appearance() === "dark" ? 0.42 : 0.36);
  const labelClass = () =>
    level() === "error" ? "text-status-error"
    : level() === "warn" ? "text-status-blocked"
    : "text-fg-muted";

  return (
    <View testID="agent-context-bar" class="px-3.5 pt-2 pb-0.5 gap-1">
      <View class="flex-row items-center justify-between">
        <Text testID="agent-context-pct" class={`text-[10px] ${labelClass()}`} style={{ fontVariant: ["tabular-nums"] }}>
          {pctLabel()}
        </Text>
        <Text testID="agent-context-window" class="text-[10px] text-fg-muted" style={{ fontVariant: ["tabular-nums"] }}>
          {formatCompactTokens(props.usage.size)}
        </Text>
      </View>
      <View
        class="w-full rounded-full overflow-hidden"
        style={{ height: 1.5, backgroundColor: translucent(color("foreground"), appearance() === "dark" ? 0.1 : 0.09) }}
      >
        <View
          class="h-full rounded-full"
          style={{
            width: `${Math.max(props.usage.used > 0 ? 1 : 0, Math.min(100, pct()))}%`,
            backgroundColor: barColor(),
          }}
        />
      </View>
    </View>
  );
}

function WorkingRow(props: { chat: Session }) {
  const now = signal(Date.now());
  effect(() => {
    const started = props.chat.state().turnStartedAt;
    if (started == null) return;
    const timer = setInterval(() => now.set(Date.now()), 1000);
    cleanup(() => clearInterval(timer));
  });

  const elapsed = () => {
    const started = props.chat.state().turnStartedAt;
    if (started == null) return "";
    return formatElapsed(Math.max(0, Math.max(now(), started) - started));
  };
  const label = () => {
    if (props.chat.state().phase === "stopping") return t("ext.agentSessions.stopping");
    return props.chat.activityMessage() || t("ext.agentSessions.working");
  };

  return (
    <View testID="agent-working" class="flex-row items-center gap-2 px-2 pb-1.5 min-w-0">
      <StatusDot activity="Working" size={7} />
      {elapsed() ? (
        <Text testID="agent-working-elapsed" class="text-[12px] text-fg-secondary shrink-0" style={{ fontVariant: ["tabular-nums"] }}>
          {elapsed()}
        </Text>
      ) : null}
      {elapsed() ? <Text class="text-[12px] text-fg-muted">·</Text> : null}
      <Text testID="agent-working-label" class="flex-1 min-w-0 text-[12px] text-fg-secondary line-clamp-1">
        {label()}
      </Text>
      <Pressable
        testID="agent-working-stop"
        label="Stop generation"
        tooltip="Stop (Esc)"
        onPress={() => props.chat.cancel()}
        class="flex-row items-center gap-1.5 h-6 px-2 rounded-full hover:bg-tab-hover active:bg-toolbar-pressed shrink-0"
      >
        <Keycap label="Esc" />
        <Text class="text-[11px] font-medium text-fg-secondary">{t("common.stop")}</Text>
      </Pressable>
    </View>
  );
}

export interface ComposerProps {
  chat: Session;
  compact: boolean;
  height: number;
  focused: boolean;
  branch: string;
  composing: boolean;
  pickerOpen: boolean;
  setPickerOpen: (open: boolean) => void;
  canChoose: boolean;
  adapter: string;
  needsCommand: boolean;
  firstConnect: boolean;
  canSend: boolean;
  suggestions: string[];
  onInputRef: (ref: InputRef | undefined) => void;
  onFocusChange: (focused: boolean) => void;
  onCompositionChange: (composing: boolean) => void;
  onFocusPane: () => void;
  onSend: () => void;
  onSuggest: (text: string) => void;
  onSettings: () => void;
}

export function Composer(props: ComposerProps) {
  const chat = props.chat;
  const inputHeight = signal(22);
  const state = () => chat.state();
  const config = () => state().config;
  const model = computed(() => modelConfig(config()));
  const effort = computed(() => effortConfig(config()));
  const mode = computed(() => modeConfig(config()));
  const extras = computed(() => extraConfig(config()));
  const isConsole = () => settings().agentChatStyle === "console";
  const isGenerating = () => generating(state().phase);
  const ready = () => state().phase === "ready";
  const pickerVisible = computed(() => props.pickerOpen && !!model());

  const modelLabel = () => {
    const m = model();
    if (!m) return "";
    const raw = selected(m)?.label ?? m.value;
    return caption(raw.replace(/^default \(recommended\)$/i, "Default"), props.compact ? 18 : 28);
  };

  const modeLabel = () => {
    const m = mode();
    if (!m) return "";
    return caption(selected(m)?.label ?? m.value, props.compact ? 14 : 22);
  };

  const openModeMenu = () => {
    const m = mode();
    if (!m || !ready()) return;
    props.setPickerOpen(false);
    const items: MenuItem[] = m.options.map(o => ({
      label: o.label,
      checked: m.value === o.value,
      onSelect: () => void chat.configure(m, o.value),
    }));
    void Menu.popup(items);
  };

  const openExtrasMenu = () => {
    const list = extras();
    if (!list.length || !ready()) return;
    props.setPickerOpen(false);
    const items: MenuItem[] = list.map((c: Config) => ({
      label: c.label,
      submenu: c.options.map(o => ({
        label: o.label,
        checked: c.value === o.value,
        onSelect: () => void chat.configure(c, o.value),
      })),
    }));
    void Menu.popup(items);
  };

  const cycleEffort = () => {
    const eff = effort();
    if (!eff || eff.options.length < 2 || !ready()) return;
    const idx = eff.options.findIndex(o => o.value === eff.value);
    const next = eff.options[(idx + 1) % eff.options.length];
    if (next) void chat.configure(eff, next.value);
  };

  const chipBg = () => translucent(color("foreground"), appearance() === "dark" ? 0.06 : 0.05);
  const cardShadow = () => isConsole() ? undefined : shadow.panel;

  return (
    <View class="self-center w-full gap-1.5" style={{ maxWidth: isConsole() ? 1000 : 736 }}>
      {/* Live working row directly above composer */}
      <If when={isGenerating()}>{() => <WorkingRow chat={chat} />}</If>

      {/* Floating Model + Effort picker above composer */}
      <If when={pickerVisible() ? model() : null}>
        {m => (
          <View class="items-start pb-0.5">
            <ModelPicker
              model={m()}
              effort={effort()}
              disabled={!ready()}
              onSelectModel={v => void chat.configure(m(), v)}
              onSelectEffort={v => {
                const eff = effort();
                if (eff) void chat.configure(eff, v);
              }}
              onClose={() => props.setPickerOpen(false)}
            />
          </View>
        )}
      </If>

      {/* Slash command popup completion above composer */}
      {!pickerVisible() && props.suggestions.length ? (
        <View
          testID="agent-slash-menu"
          class="rounded-[10px] border border-panel-border bg-panel p-1.5 flex-row flex-wrap gap-1"
          style={{ boxShadow: shadow.panel }}
        >
          <Each of={props.suggestions} key={c => c}>
            {c => (
              <Button
                size="sm"
                label={"/" + c()}
                variant="quiet"
                onPress={() => props.onSuggest("/" + c() + " ")}
              />
            )}
          </Each>
        </View>
      ) : null}

      {/* Floating Composer Card */}
      <View
        testID="agent-composer"
        class={`${isConsole() ? "rounded-[10px]" : "rounded-[16px]"} border bg-card overflow-hidden`}
        style={{
          borderColor: color(props.focused ? "pane-border-active" : "pane-border"),
          boxShadow: cardShadow(),
        }}
      >
        {/* Top-edge Context Meter */}
        <If when={settings().agentContextBar && state().contextUsage && state().contextUsage!.size > 0}>
          {() => <ContextMeter usage={state().contextUsage!} />}
        </If>

        {/* Multiline Input */}
        <Input
          ref={r => props.onInputRef(r)}
          testID="agent-input"
          accessibilityLabel="Message agent"
          multiline
          submitBehavior="submit"
          autoCorrect={false}
          autoCapitalize="none"
          scrollbar
          class={`${isConsole() ? "font-mono text-[13px]" : "text-[14px]"} text-foreground placeholder:text-fg-placeholder`}
          style={{
            height: Math.min(Math.max(44, props.height * 0.3), Math.max(44, inputHeight() + 18)),
            paddingHorizontal: 14,
            paddingTop: settings().agentContextBar && state().contextUsage ? 6 : 11,
            paddingBottom: 8,
            backgroundColor: "transparent",
            borderWidth: 0,
            lineHeight: 21,
            caretColor: color("link"),
          }}
          placeholder={isGenerating() ? t("ext.agentSessions.draftFollowUp") : t("ext.agentSessions.askPlaceholder", { name: agentFor(chat.provider()).label })}
          value={chat.draft()}
          onChange={e => chat.draft.set(e.value)}
          onCompositionChange={e => props.onCompositionChange(e.composing)}
          onFocus={() => {
            props.onFocusChange(true);
            props.onFocusPane();
          }}
          onBlur={() => props.onFocusChange(false)}
          onContentSizeChange={e => inputHeight.set(Math.ceil(e.size.height))}
          onSubmit={props.onSend}
        />

        {/* Bottom bar inside composer: Model/Effort chip, Mode chip, Extra gear, cwd/branch meta, Send/Stop */}
        <View class="px-3 pb-2.5 pt-0.5 flex-row items-center gap-1.5 min-w-0">
          {/* Model Chip (with effort indicator when available) */}
          {model() ? (
            <Pressable
              testID="agent-model-chip"
              label={"Model: " + modelLabel()}
              tooltip="Switch model and thinking level"
              selected={props.pickerOpen}
              onPress={() => { if (ready()) props.setPickerOpen(!props.pickerOpen); }}
              class={`h-7 px-2.5 rounded-full flex-row items-center gap-1.5 max-w-[220px] shrink ${
                !ready() ? "opacity-50" : "hover:bg-tab-hover active:bg-toolbar-pressed"
              }`}
            >
              <View class="absolute inset-0 rounded-full" style={{ backgroundColor: chipBg() }} />
              {effort() ? (
                <EffortRing value={effort()!.value} options={effort()!.options} size={13} />
              ) : (
                <Icon name="sparkles" size={12} tone="fg-secondary" />
              )}
              <Text class="text-[12px] font-medium text-foreground line-clamp-1 shrink">{modelLabel()}</Text>
              <Icon name="chevronDown" size={11} tone="fg-muted" />
            </Pressable>
          ) : effort() ? (
            <Pressable
              testID="agent-effort-chip"
              label={"Thinking: " + (selected(effort()!)?.label ?? effort()!.value)}
              tooltip="Cycle thinking level"
              onPress={cycleEffort}
              class={`h-7 px-2.5 rounded-full flex-row items-center gap-1.5 ${
                !ready() ? "opacity-50" : "hover:bg-tab-hover active:bg-toolbar-pressed"
              }`}
            >
              <View class="absolute inset-0 rounded-full" style={{ backgroundColor: chipBg() }} />
              <EffortRing value={effort()!.value} options={effort()!.options} size={13} />
              <Text class="text-[12px] font-medium text-foreground line-clamp-1">
                {selected(effort()!)?.label ?? effort()!.value}
              </Text>
            </Pressable>
          ) : null}

          {/* Independent Mode Chip */}
          {mode() ? (
            <Pressable
              testID="agent-mode-chip"
              label={"Mode: " + modeLabel()}
              tooltip="Switch permission / work mode"
              onPress={openModeMenu}
              class={`h-7 px-2.5 rounded-full flex-row items-center gap-1 max-w-[160px] shrink ${
                !ready() ? "opacity-50" : "hover:bg-tab-hover active:bg-toolbar-pressed"
              }`}
            >
              <View class="absolute inset-0 rounded-full" style={{ backgroundColor: chipBg() }} />
              <Text class="text-[12px] text-fg-secondary line-clamp-1 shrink">{modeLabel()}</Text>
              <Icon name="chevronDown" size={11} tone="fg-muted" />
            </Pressable>
          ) : null}

          {/* Extra adapter config options in a small gear menu */}
          {extras().length ? (
            <IconButton
              testID="agent-extra-config"
              variant="plain"
              icon="gear"
              size={13}
              label="More session options"
              disabled={!ready()}
              onPress={openExtrasMenu}
            />
          ) : null}

          {/* Pre-connect button before session starts (when not in review mode) */}
          {!config().length && props.canChoose && props.adapter && !props.firstConnect ? (
            <Button
              label={t("ext.agentSessions.connect")}
              size="sm"
              variant="quiet"
              icon="plug"
              testID="agent-connect"
              onPress={() => void chat.start()}
            />
          ) : null}

          {/* Quiet folder + git branch meta (NO quota) */}
          <View class="flex-1 min-w-0 flex-row items-center gap-2 pl-1">
            {chat.draft().length > 128000 ? (
              <Text class="text-[11px] text-status-error line-clamp-1">{t("ext.agentSessions.messageTooLong")}</Text>
            ) : !props.compact ? (
              <View testID="agent-composer-meta" class="flex-row items-center gap-2 min-w-0">
                <View class="flex-row items-center gap-1 min-w-0 shrink">
                  <Icon name="folder" size={11} tone="fg-muted" />
                  <Text class="text-[11px] text-fg-muted line-clamp-1" accessibilityLabel={chat.target.cwd}>
                    {folderBasename(chat.target.cwd)}
                  </Text>
                </View>
                {props.branch ? (
                  <View testID="agent-composer-branch" class="flex-row items-center gap-1 min-w-0 shrink">
                    <Icon name="gitBranch" size={11} tone="fg-muted" />
                    <Text class="text-[11px] text-fg-muted line-clamp-1">{props.branch}</Text>
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>

          {/* Right action: Stop, Set command, Connect (review mode), or circular Send */}
          {isGenerating() ? (
            <BaseButton
              testID="agent-stop"
              accessibilityLabel="Stop response"
              disabled={state().phase === "stopping"}
              onPress={() => chat.cancel()}
              class={`w-7 h-7 rounded-full items-center justify-center bg-destructive-bg ${
                state().phase === "stopping" ? "opacity-45" : "hover:opacity-90 active:opacity-80"
              }`}
              style={colorTransition()}
            >
              <Icon name="stop" size={11} tone="destructive" />
            </BaseButton>
          ) : props.needsCommand ? (
            <Button label={t("ext.agentSessions.setCommand")} size="sm" variant="tinted" onPress={props.onSettings} />
          ) : props.firstConnect ? (
            <Button
              label={t("ext.agentSessions.connect")}
              icon="plug"
              size="md"
              variant="primary"
              testID="agent-connect"
              disabled={props.composing}
              onPress={props.onSend}
            />
          ) : (
            <BaseButton
              testID="agent-send"
              accessibilityLabel="Send message"
              disabled={!props.canSend}
              onPress={props.onSend}
              class={`w-7 h-7 rounded-full items-center justify-center ${
                props.canSend
                  ? "bg-primary hover:opacity-90 active:opacity-80"
                  : "bg-button opacity-45"
              }`}
              style={colorTransition()}
            >
              <Icon name="arrowUp" size={14} tone={props.canSend ? "primary-foreground" : "fg-muted"} />
            </BaseButton>
          )}
        </View>
      </View>
    </View>
  );
}
