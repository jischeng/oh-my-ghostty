import { computed, Scroll, Text, View } from "nsh";
import { settings } from "../../state/settings";
import { t } from "../../state/i18n";
import { Icon, middleTruncate, ProgramGlyph, ProgramTile, type IconTone } from "../../ui";
import { shortPath } from "../../workspace/titles";
import { agentFor } from "./catalog";
import { isMode, selected } from "./model";
import type { Session } from "./session";

export function AgentMark(props: { provider: string; size: number; tone?: IconTone }) {
  const spec = () => agentFor(props.provider);
  const program = () => spec().program;
  if (spec().source === "custom") {
    return <Icon name="plug" size={props.size} tone={props.tone ?? "foreground"} />;
  }
  return <ProgramGlyph kind={program()} size={props.size} tone={props.tone ?? "foreground"} />;
}

export function Welcome(props: { chat: Session; compact: boolean; short: boolean; branch: string }) {
  const spec = () => agentFor(props.chat.provider());
  const info = () => props.chat.state().agentInfo;
  const displayName = () => info()?.title || info()?.name || spec().label;
  const version = () => {
    const v = info()?.version?.trim() ?? "";
    if (!v) return "";
    return /^v?\d/.test(v) && !v.startsWith("v") ? "v" + v : v;
  };
  const modeHint = computed(() => {
    const state = props.chat.state();
    if (state.phase !== "ready") {
      return settings().agentReviewMode
        ? t("ext.agentSessions.welcomeConnectHint")
        : t("ext.agentSessions.welcomeBeginHint");
    }
    const mode = state.config.find(isMode);
    if (!mode) return t("ext.agentSessions.welcomeReadyHint");
    const choice = selected(mode);
    return (choice?.label ?? mode.value) + (choice?.description ? " · " + choice.description : "");
  });

  return (
    <Scroll class="flex-1" contentClass="grow justify-center">
      <View class="items-center py-6 gap-3.5" testID="agent-welcome">
        <View class="flex-row items-center gap-3.5">
          {!props.short ? (
            <ProgramTile kind={spec().program} size={48} radius={14} colored />
          ) : (
            <ProgramTile kind={spec().program} size={36} radius={10} colored />
          )}
          <View class="gap-0.5">
            <Text role="header" testID="agent-welcome-name" class="text-[22px] font-semibold text-foreground" style={{ letterSpacing: -0.3 }}>
              {displayName()}
            </Text>
            {version() ? (
              <Text testID="agent-welcome-version" class="text-[12px] text-fg-muted" style={{ fontVariant: ["tabular-nums"] }}>
                {version()}
              </Text>
            ) : null}
          </View>
        </View>
        <View class="flex-row items-center justify-center flex-wrap gap-2 px-4">
          <View class="flex-row items-center gap-1.5">
            <Icon name="folder" tone="fg-muted" size={12} />
            <Text class="shrink text-[12px] text-fg-secondary line-clamp-1" accessibilityLabel={props.chat.target.cwd}>
              {middleTruncate(shortPath(props.chat.target.cwd), props.compact ? 28 : 64)}
            </Text>
          </View>
          {props.branch ? (
            <View class="flex-row items-center gap-1" testID="agent-welcome-branch">
              <Text class="text-[12px] text-fg-muted">·</Text>
              <Icon name="gitBranch" tone="fg-muted" size={12} />
              <Text class="text-[12px] text-fg-secondary line-clamp-1">{props.branch}</Text>
            </View>
          ) : null}
        </View>
        {!props.chat.state().error && !props.short ? (
          <Text testID="agent-mode-hint" class="text-center text-[12px] text-fg-muted px-4" style={{ maxWidth: 460 }}>
            {modeHint()}
          </Text>
        ) : null}
      </View>
    </Scroll>
  );
}
