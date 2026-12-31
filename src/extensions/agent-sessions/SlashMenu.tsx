import { cleanup, effect, Scroll, Text, View, type ViewRef } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../state/i18n";
import { color, frosted, Keycap, rowFill, shadow, tooltip } from "../../ui";
import type { AgentCommand } from "./model";

export interface Suggestion extends AgentCommand {
  run?: () => void;
}

export function SlashMenu(props: {
  commands: Suggestion[];
  active: number;
  height: number;
  width: number;
  onChoose: (command: Suggestion) => void;
}) {
  const refs = new Map<string, ViewRef>();
  const compact = () => props.width < 380;
  effect(() => {
    const current = props.commands[props.active];
    if (!current) return;
    const timer = setTimeout(() => refs.get(current.name)?.reveal({ vertical: "nearest", animated: false }), 0);
    cleanup(() => clearTimeout(timer));
  });
  return (
    <View testID="agent-slash-menu" class="rounded-[12px] border border-panel-border overflow-hidden"
      style={{ width: props.width, ...frosted(color("panel"), "popover"), boxShadow: shadow.panel }}>
      <Scroll style={{ maxHeight: Math.min(284, props.height) }} contentClass="p-1.5 gap-0.5">
        <Each of={props.commands} key={c => c.name}>
          {(command, index) => {
            const active = () => index() === props.active;
            const label = () => "/" + command().name;
            const detail = () => command().description || t("ext.agentSessions.slash.adapter");
            return (
              <Button testID={"agent-command-" + command().name}
                accessibilityLabel={label() + " · " + detail()} selected={active()}
                tooltip={tooltip([label(), command().hint, detail()].filter(Boolean).join("\n"), "top", "start")}
                onPress={() => props.onChoose(command())}
                class="flex-row items-center gap-2 rounded-[8px] px-2.5 py-2 min-w-0"
                style={{ backgroundColor: rowFill(active()) }}
                hoverStyle={{ backgroundColor: rowFill(active(), true) }}>
                <View ref={r => { if (r) refs.set(command().name, r); else refs.delete(command().name); }}
                  class="absolute inset-0" style={{ pointerEvents: "none" }} />
                <View class={`min-w-0 flex-1 ${compact() ? "gap-0.5" : "flex-row items-center gap-3"}`}>
                  <View class="min-w-0 flex-row items-center gap-1.5" style={{ width: compact() ? undefined : 146, maxWidth: compact() ? "100%" : "50%" }}>
                    <Text class="font-medium text-[13px] text-foreground line-clamp-1 shrink">{label()}</Text>
                    {command().hint ? <Text class="text-[11px] text-fg-muted line-clamp-1 shrink">{command().hint}</Text> : null}
                  </View>
                  <Text class="text-[12px] text-sidebar-label line-clamp-1 shrink">{detail()}</Text>
                </View>
                {active() ? <Keycap label="↵" /> : null}
              </Button>
            );
          }}
        </Each>
      </Scroll>
    </View>
  );
}
