import { computed, Scroll, Text, View } from "nsh";
import { settings } from "../../state/settings";
import { t } from "../../state/i18n";
import { Icon, ProgramGlyph, ProgramTile, tooltip, type IconTone } from "../../ui";
import { shortPath } from "../../workspace/titles";
import { agentFor } from "./catalog";
import { isMode, selected } from "./model";
import type { Session } from "./session";

export function AgentMark(props: { provider: string; size: number; tone?: IconTone }) {
  return <ProgramGlyph kind={agentFor(props.provider).program} size={props.size} tone={props.tone ?? "foreground"} />;
}

export function Welcome(props: { chat: Session; short: boolean; branch: string }) {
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
    <Scroll class="flex-1 min-h-0" contentClass="grow justify-center">
      <View class={`items-center min-w-0 px-3 ${props.short ? "py-2 gap-2" : "py-5 gap-3"}`} testID="agent-welcome">
        <View class="flex-row items-center justify-center gap-3 max-w-full min-w-0">
          <ProgramTile kind={spec().program} size={props.short ? 32 : 42} radius={props.short ? 9 : 12} colored />
          <View class="gap-0.5 shrink min-w-0">
            <Text role="header" testID="agent-welcome-name"
              class={`font-semibold text-foreground line-clamp-1 ${props.short ? "text-[17px]" : "text-[21px]"}`}
              tooltip={tooltip(displayName())} style={{ letterSpacing: -0.2, textOverflow: "ellipsis-middle" }}>
              {displayName()}
            </Text>
            {version() ? (
              <Text testID="agent-welcome-version" class="text-[11px] text-sidebar-label line-clamp-1" style={{ fontVariant: ["tabular-nums"] }}>
                {version()}
              </Text>
            ) : null}
          </View>
        </View>
        <View class="flex-row items-center justify-center gap-3 max-w-full min-w-0">
          <View class="flex-row items-center gap-1.5 shrink min-w-0" tooltip={tooltip(props.chat.target.cwd)}>
            <Icon name="folder" tone="sidebar-label" size={12} />
            <Text class="shrink min-w-0 text-[12px] text-sidebar-control line-clamp-1" style={{ textOverflow: "ellipsis-middle" }} accessibilityLabel={props.chat.target.cwd}>
              {shortPath(props.chat.target.cwd)}
            </Text>
          </View>
          {props.branch ? (
            <View class="flex-row items-center gap-1.5 min-w-0 shrink max-w-[46%]" testID="agent-welcome-branch" tooltip={tooltip(props.branch)}>
              <Icon name="gitBranch" tone="sidebar-label" size={12} />
              <Text class="text-[12px] text-sidebar-control shrink min-w-0 line-clamp-1" style={{ textOverflow: "ellipsis-middle" }}>{props.branch}</Text>
            </View>
          ) : null}
        </View>
        {!props.chat.state().error && !props.short ? (
          <Text testID="agent-mode-hint" class="text-center text-[12px] text-sidebar-label px-4 line-clamp-2" style={{ maxWidth: 460 }}>
            {modeHint()}
          </Text>
        ) : null}
      </View>
    </Scroll>
  );
}
