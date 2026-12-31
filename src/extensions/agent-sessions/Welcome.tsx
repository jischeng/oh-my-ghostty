import { Scroll, Text, View } from "nsh";
import { ProgramGlyph, type IconTone } from "../../ui";
import { agentFor } from "./catalog";
import type { Session } from "./session";

export function AgentMark(props: { provider: string; size: number; tone?: IconTone }) {
  return <ProgramGlyph kind={agentFor(props.provider).program} size={props.size} tone={props.tone ?? "foreground"} />;
}

export function Welcome(props: { chat: Session; short: boolean }) {
  return (
    <Scroll class="flex-1 min-h-0" contentClass="grow justify-center">
      <View testID="agent-welcome" class="flex-row items-center justify-center gap-3 px-3 py-2 min-w-0">
        <AgentMark provider={props.chat.provider()} size={props.short ? 27 : 36} />
        <Text role="header" testID="agent-welcome-name"
          class={`font-semibold text-foreground line-clamp-1 shrink ${props.short ? "text-[17px]" : "text-[21px]"}`}
          style={{ letterSpacing: -0.2, textOverflow: "ellipsis-middle" }}>
          {props.chat.agent().label}
        </Text>
      </View>
    </Scroll>
  );
}
