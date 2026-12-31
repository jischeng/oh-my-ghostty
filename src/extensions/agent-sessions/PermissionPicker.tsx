import { cleanup, effect, keymap, Scroll, signal, Text, View, type ViewRef } from "nsh";
import { agentPermissionModes, type AgentPermissionMode } from "../../state/settings";
import { t } from "../../state/i18n";
import { Icon, PanelFrame, rowFill, tooltip } from "../../ui";
import { permissionLabels } from "./permissions";

/** Local to the focused pane, just like the model picker. Moving the
 * highlight never grants a permission. Only an explicit choice changes it. */
export function PermissionPicker(props: {
  value: AgentPermissionMode;
  width: number;
  height: number;
  focused: boolean;
  choose: (value: AgentPermissionMode) => void;
  onClose: () => void;
}) {
  const modes = agentPermissionModes;
  const active = signal(modes.indexOf(props.value));
  const compact = () => props.height < 242 || props.width < 280;
  const title = () => t("ext.agentSessions.sessionPermission");
  const rows: ViewRef[] = [];
  const move = (by: number) => active.set((active() + by + modes.length) % modes.length);
  const confirm = () => props.choose(modes[active()]);
  effect(() => {
    if (!props.focused) return;
    cleanup(keymap.bind({
      up: () => move(-1), down: () => move(1), home: () => active.set(0), end: () => active.set(modes.length - 1),
      tab: props.onClose, "shift+tab": props.onClose, enter: confirm, space: confirm,
    }, { when: "always", overFocused: true }));
  });
  effect(() => {
    if (!props.focused) return;
    const index = active();
    const timer = setTimeout(() => {
      rows[index]?.focus();
      rows[index]?.reveal({ vertical: "nearest", animated: false });
    }, 0);
    cleanup(() => clearTimeout(timer));
  });
  return (
    <PanelFrame testID="agent-permission-picker" width={props.width} enter="fadeInUp">
      <Text role="header" class="h-6 px-2.5 pt-1 text-[11px] font-medium text-sidebar-label line-clamp-1">{title()}</Text>
      <Scroll role="menu" accessibilityLabel={title()} style={{ maxHeight: Math.max(32, props.height - 38) }} contentClass="gap-0.5">
        {modes.map((value, index) => {
          const label = permissionLabels[value];
          const detail = () => t(`ext.agentSessions.permissionSummary.${value}` as const);
          const hint = () => t(`ext.agentSessions.prefs.${value}` as const);
          return (
            <View ref={r => { if (r) rows[index] = r; }} focusable testID={"agent-permission-choice-" + value}
              role="menuitemradio" accessibilityState={{ checked: props.value === value }}
              accessibilityLabel={label} accessibilityDescription={hint()} tooltip={compact() ? tooltip(hint(), "top", "end") : undefined}
              class="flex-row items-center px-2.5 gap-2 rounded-(--radius-row) min-w-0"
              style={{ height: compact() ? 28 : 48, backgroundColor: rowFill(active() === index) }}
              onMouseEnter={() => active.set(index)} onPress={() => props.choose(value)}>
              <View class="flex-1 min-w-0 gap-0.5">
                <View class="flex-row items-center gap-1.5">
                  <Text class={value === "yolo" ? "text-[13px] font-medium text-status-blocked" : "text-[13px] font-medium text-foreground"}>{label}</Text>
                  {value === "yolo" ? <Icon name="warning" size={12} tone="status-blocked" /> : null}
                </View>
                {!compact() ? <Text class="text-[11px] text-sidebar-label line-clamp-1">{detail()}</Text> : null}
              </View>
              {props.value === value ? <Icon name="check" size={14} tone="primary" /> : null}
            </View>
          );
        })}
      </Scroll>
    </PanelFrame>
  );
}
