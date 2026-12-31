import { cleanup, computed, effect, signal, Text, View, type InputRef } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { appearance } from "../../state/appearance";
import { t } from "../../state/i18n";
import { settings } from "../../state/settings";
import { Button, color, colorTransition, Icon, IconButton, Keycap, LevelMark, MeterRing, Pressable, shadow, StatusDot, tooltip, translucent } from "../../ui";
import { agentFor } from "./catalog";
import {
  caption, effortConfig, extraConfig, formatElapsed, modeConfig, modelConfig, selected,
  type Config, type ContextUsage,
} from "./model";
import { effortFraction } from "./ModelPicker";
import { permissionLabels } from "./permissions";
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

export function contextPercent({ used, size }: ContextUsage): string {
  if (used <= 0) return "0%";
  if (used < size * .01) return "<1%";
  if (used >= size) return "100%";
  return Math.min(99, Math.round(used / size * 100)) + "%";
}

function ContextMeter(props: { usage: ContextUsage; compact: boolean }) {
  const ratio = () => props.usage.used / props.usage.size;
  const percent = () => contextPercent(props.usage);
  const label = () => t("ext.agentSessions.context") + " · " + percent() + "  (" +
    (formatCompactTokens(props.usage.used) || "0") + " / " + formatCompactTokens(props.usage.size) + ")";
  const tone = () => ratio() >= .95 ? "status-error" : ratio() >= .8 ? "status-blocked" : "sidebar-control";
  return (
    <View testID="agent-context-tip" role="progressbar" accessibilityLabel={label()}
      accessibilityValue={{ min: 0, max: props.usage.size, now: Math.min(props.usage.used, props.usage.size), text: percent() }}
      tooltip={tooltip(label(), "top", "end")} class="h-7 px-1 flex-row items-center gap-1.5 shrink-0">
      <MeterRing ratio={ratio()} tone={ratio() < .8 ? "primary" : tone()} />
      {!props.compact ? (
        <Text testID="agent-context-pct" class="text-[11px] font-medium" style={{ color: color(tone()), fontVariant: ["tabular-nums"] }}>
          {percent()}
        </Text>
      ) : null}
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
      {props.chat.state().phase === "working" ? <Keycap label="Esc" /> : null}
    </View>
  );
}

export function showModeMenu(chat: Session) {
  const m = modeConfig(chat.state().config);
  if (!m || !chat.canConfigure(m) || chat.state().phase !== "ready") return;
  void Menu.popup(m.options.map(o => ({
    label: o.label,
    checked: m.value === o.value,
    onSelect: () => void chat.configure(m, o.value),
  })));
}

export interface ComposerProps {
  chat: Session;
  compact: boolean;
  width: number;
  height: number;
  focused: boolean;
  branch: string;
  composing: boolean;
  picker: "model" | "permission" | null;
  setPicker: (picker: "model" | "permission" | null) => void;
  status: string;
  needsCommand: boolean;
  canSend: boolean;
  onMeasure: (height: number) => void;
  onInputRef: (ref: InputRef | undefined) => void;
  onFocusChange: (focused: boolean) => void;
  onCompositionChange: (composing: boolean) => void;
  onFocusPane: () => void;
  onSend: () => void;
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
  // Preserve the send and permission targets in a split. Fold the mode
  // into the existing options menu before squeezing out the model name.
  const otherOptions = computed(() => extraConfig(config()).filter(c => chat.canConfigure(c)));
  const foldMode = () => props.width < (otherOptions().length ? 326 : 264);
  const extras = computed(() => {
    const m = mode();
    return foldMode() && m && chat.canConfigure(m) ? [m, ...otherOptions()] : otherOptions();
  });
  const isConsole = () => settings().agentChatStyle === "console";
  const isGenerating = () => generating(state().phase);
  const ready = () => state().phase === "ready";
  const modelLabel = () => {
    const m = model();
    if (!m) return "";
    const raw = selected(m)?.label ?? m.value;
    return raw.replace(/^default \(recommended\)$/i, t("common.default"));
  };

  const modelDetail = () => {
    const e = effort();
    return e ? modelLabel() + " · " + t("ext.agentSessions.effortName", { name: selected(e)?.label ?? e.value }) : modelLabel();
  };
  const modeLabel = () => {
    const m = mode();
    return m ? selected(m)?.label ?? m.value : "";
  };
  const workMode = () => t("ext.agentSessions.modeName", { name: modeLabel() });

  // The adapter's mode (often also called Ask) and the host's approval
  // policy can differ. Keep the effective policy bound to this session.
  const policy = () => state().permissionMode;
  const policyIcons = { sandbox: "shield", ask: "hand", auto: "zap", yolo: "warning" } as const;
  const policyLabel = () => t("ext.agentSessions.currentPermission", { name: permissionLabels[policy()] });
  const openExtrasMenu = () => {
    const list = extras();
    if (!list.length || !ready()) return;
    props.setPicker(null);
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
  const cardShadow = () => isConsole() ? undefined : shadow.glass;

  return (
    <View class="self-center w-full gap-1.5 shrink-0">
      {/* Live working row directly above composer */}
      <If when={isGenerating()}>{() => <WorkingRow chat={chat} />}</If>

      {/* Floating Composer Card */}
      <View
        testID="agent-composer"
        onLayout={e => props.onMeasure(e.bounds.size.height)}
        class={`${isConsole() ? "rounded-[8px]" : "rounded-[12px]"} border bg-card`}
        style={{
          borderColor: color(props.focused ? "pane-border-active" : "pane-border"),
          boxShadow: cardShadow(),
        }}
      >
        {/* Multiline Input */}
        <Input
          ref={r => props.onInputRef(r)}
          testID="agent-input"
          accessibilityLabel={t("ext.agentSessions.messageAgent")}
          multiline
          submitBehavior="submit"
          autoCorrect={false}
          autoCapitalize="none"
          scrollbar
          class={`${isConsole() ? "font-mono text-[13px]" : "text-[14px]"} text-foreground placeholder:text-sidebar-label`}
          style={{
            height: Math.min(Math.max(44, props.height * 0.3), Math.max(44, inputHeight() + 18)),
            paddingHorizontal: 14,
            paddingTop: 11,
            paddingBottom: 8,
            backgroundColor: "transparent",
            borderWidth: 0,
            lineHeight: 21,
            caretColor: color("link"),
          }}
          placeholder={isGenerating() ? t("ext.agentSessions.draftFollowUp") : props.compact ? t("ext.agentSessions.messagePlaceholder") : t("ext.agentSessions.askPlaceholder", { name: caption(agentFor(chat.provider()).label, 38) })}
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
        <View testID="agent-composer-actions" class={`pb-2.5 pt-0.5 flex-row items-center min-w-0 ${props.width < 300 ? "px-1.5 gap-1" : "px-2.5 gap-1.5"}`}>
          {/* Model Chip (with effort indicator when available) */}
          {model() ? (
            <BaseButton
              testID="agent-model-chip"
              accessibilityLabel={t("ext.agentSessions.modelName", { name: modelDetail() })}
              tooltip={props.picker === "model" ? undefined : tooltip(modelDetail(), "top", "start")}
              selected={props.picker === "model"}
              onPress={() => props.setPicker("model")}
              disabled={!ready()}
              class={`h-7 px-2 rounded-full flex-row items-center gap-1.5 max-w-[220px] min-w-0 shrink focus-visible:outline-2 focus-visible:outline-ring ${
                !ready() ? "opacity-50" : "hover:bg-tab-hover active:bg-toolbar-pressed"
              }`}
              style={{ backgroundColor: props.picker === "model" ? color("segment-selected") : chipBg() }}
            >
              {effort() ? (
                <LevelMark level={Math.round(4 * effortFraction(effort()!.value, effort()!.options))} />
              ) : (
                <Icon name="sparkles" size={12} tone="fg-secondary" />
              )}
              <Text class="text-[12px] font-medium text-foreground line-clamp-1 min-w-0 shrink" style={{ textOverflow: "ellipsis-middle" }}>{modelLabel()}</Text>
              <Icon name="chevronDown" size={11} tone="sidebar-control" />
            </BaseButton>
          ) : effort() ? (
            <Pressable
              testID="agent-effort-chip"
              label={t("ext.agentSessions.effortName", { name: selected(effort()!)?.label ?? effort()!.value })}
              tooltip={t("ext.agentSessions.cycleEffort")}
              onPress={cycleEffort}
              class={`h-7 px-2 rounded-full flex-row items-center gap-1.5 max-w-[160px] min-w-0 shrink ${
                !ready() ? "opacity-50" : "hover:bg-tab-hover active:bg-toolbar-pressed"
              }`}
            >
              <View class="absolute inset-0 rounded-full" style={{ backgroundColor: chipBg() }} />
              <LevelMark level={Math.round(4 * effortFraction(effort()!.value, effort()!.options))} />
              <Text class="text-[12px] font-medium text-foreground line-clamp-1 shrink min-w-0">
                {selected(effort()!)?.label ?? effort()!.value}
              </Text>
            </Pressable>
          ) : null}

          {/* Independent Mode Chip */}
          {mode() && !foldMode() ? (
            <Pressable
              testID="agent-mode-chip"
              label={workMode()}
              tooltip={[workMode(), selected(mode()!)?.description].filter(Boolean).join("\n")}
              disabled={!ready() || !chat.canConfigure(mode())}
              onPress={() => { props.setPicker(null); showModeMenu(chat); }}
              class={`h-7 px-2 rounded-full flex-row items-center gap-1 max-w-[160px] min-w-[60px] shrink ${
                !ready() ? "opacity-50" : "hover:bg-tab-hover active:bg-toolbar-pressed"
              }`}
            >
              <View class="absolute inset-0 rounded-full" style={{ backgroundColor: chipBg() }} />
              <Text class="text-[12px] font-medium text-sidebar-item line-clamp-1 min-w-0 shrink" style={{ textOverflow: "ellipsis-middle" }}>
                {props.compact ? modeLabel() : workMode()}
              </Text>
              <Icon name="chevronDown" size={11} tone="sidebar-control" />
            </Pressable>
          ) : null}

          {/* Extra adapter config options in a small gear menu */}
          {extras().length ? (
            <IconButton
              testID="agent-extra-config"
              variant="plain"
              icon="gear"
              size={13}
              label={t("ext.agentSessions.moreOptions")}
              disabled={!ready()}
              onPress={openExtrasMenu}
            />
          ) : null}

          <View class="flex-1 min-w-0 flex-row items-center gap-2 overflow-hidden">
            {chat.draft().length > 128000 ? (
              <Text class="text-[11px] text-status-error line-clamp-1">{t("ext.agentSessions.messageTooLong")}</Text>
            ) : props.status ? (
              <Text testID="agent-phase" class="text-[11px] text-sidebar-label shrink line-clamp-1">{props.status}</Text>
            ) : props.width >= 580 && state().rows.length > 0 ? (
              <View testID="agent-composer-meta" class="flex-row items-center gap-2 min-w-0 shrink" tooltip={tooltip([chat.target.cwd, props.branch].filter(Boolean).join("\n"))}>
                <View class="flex-row items-center gap-1 min-w-0 shrink">
                  <Icon name="folder" size={11} tone="fg-muted" />
                  <Text class="text-[11px] text-sidebar-label line-clamp-1 min-w-0 shrink" style={{ textOverflow: "ellipsis-middle" }} accessibilityLabel={chat.target.cwd}>
                    {folderBasename(chat.target.cwd)}
                  </Text>
                </View>
                {props.branch ? (
                  <View testID="agent-composer-branch" class="flex-row items-center gap-1 min-w-0 shrink">
                    <Icon name="gitBranch" size={11} tone="fg-muted" />
                    <Text class="text-[11px] text-sidebar-label line-clamp-1 min-w-0 shrink" style={{ textOverflow: "ellipsis-middle" }}>{props.branch}</Text>
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>

          <If when={settings().agentContextBar ? state().contextUsage : null}>
            {usage => <ContextMeter usage={usage()} compact={props.width < 460} />}
          </If>
          <Pressable testID="agent-session-permissions" label={policyLabel()}
            tooltip={props.picker ? undefined : [policyLabel(), t(`ext.agentSessions.prefs.${policy()}` as const)].join("\n")}
            hintAlign="end" selected={props.picker === "permission"}
            disabled={!chat.canChangePermission() || props.composing}
            onPress={() => props.setPicker("permission")}
            class="h-7 px-1.5 rounded-full flex-row items-center gap-1 shrink-0 hover:bg-tab-hover active:bg-toolbar-pressed focus-visible:outline-2 focus-visible:outline-ring">
            <Icon name={policyIcons[policy()]} size={14} tone={policy() === "yolo" ? "status-blocked" : "sidebar-control"} />
            {props.width >= 390 || (policy() === "yolo" && props.width >= 310) ? (
              <>
                <Text class={policy() === "yolo" ? "text-[12px] text-status-blocked" : "text-[12px] text-sidebar-control"}>
                  {permissionLabels[policy()]}
                </Text>
                <Icon name="chevronDown" size={11} tone="sidebar-control" />
              </>
            ) : null}
          </Pressable>

          {isGenerating() ? (
            <BaseButton
              testID="agent-stop"
              accessibilityLabel={t("ext.agentSessions.stopResponse")}
              tooltip={tooltip(t("ext.agentSessions.stopResponse") + " (Esc)")}
              disabled={state().phase === "stopping"}
              onPress={() => chat.cancel()}
              class={`w-7 h-7 shrink-0 rounded-full items-center justify-center bg-destructive-bg ${
                state().phase === "stopping" ? "opacity-45" : "hover:opacity-90 active:opacity-80"
              }`}
              style={colorTransition()}
            >
              <Icon name="stop" size={11} tone="destructive" />
            </BaseButton>
          ) : props.needsCommand ? (
            <Button label={t("ext.agentSessions.setCommand")} size="sm" variant="tinted" onPress={props.onSettings} />
          ) : (
            <BaseButton
              testID="agent-send"
              accessibilityLabel={t("ext.agentSessions.sendMessage")}
              disabled={!props.canSend}
              onPress={props.onSend}
              class={`w-7 h-7 shrink-0 rounded-full items-center justify-center ${
                props.canSend
                  ? "bg-primary hover:opacity-90 active:opacity-80"
                  : "bg-button"
              }`}
              style={colorTransition()}
            >
              <Icon name="arrowUp" size={14} tone={props.canSend ? "primary-foreground" : "fg-secondary"} />
            </BaseButton>
          )}
        </View>
      </View>
    </View>
  );
}
