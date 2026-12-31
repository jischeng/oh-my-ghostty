import { signal, Text, View, type JSX } from "nsh";
import { t } from "../state/i18n";
import { IconButton } from "./button";
import { Icon } from "./icon";
import type { IconName } from "./icons";
import { Count } from "./marks";

/** Hosts and workspaces share a fixed pair of trailing action slots.
 * The title and the buttons are siblings so a creation never also folds. */
export function SidebarSectionHeader(props: {
  testID: string;
  title: string;
  label: string;
  icon?: IconName;
  selected?: boolean;
  count?: number;
  countID?: string;
  status?: JSX.Element;
  collapsed: boolean;
  dragging?: boolean;
  onSelect?: () => void;
  onToggle: () => void;
  onMenu: () => void;
  create?: { id: string; icon: IconName; label: string; run: () => void };
}) {
  const hover = signal(false);
  const hot = () => hover() && !props.dragging;
  return (
    <View class="h-7 flex-row items-center pl-1 pr-[5px]"
      onMouseEnter={() => hover.set(true)} onMouseLeave={() => hover.set(false)}
      onContextMenu={props.onMenu}>
      <View testID={props.testID} role="button" accessibilityLabel={props.label}
        accessibilityState={{ selected: props.selected, expanded: !props.collapsed }}
        class="flex-1 min-w-0 h-full flex-row items-center gap-1.5"
        onPress={props.onSelect ?? props.onToggle}>
        {props.icon ? <Icon name={props.icon} size={13} tone={hot() ? "foreground" : "fg-muted"} /> : null}
        <Text class={`flex-1 min-w-0 line-clamp-1 font-medium ${props.icon ? "text-[12px]" : "text-[11px]"} ${
          hot() ? "text-foreground" : props.selected || props.icon ? "text-fg-secondary" : "text-fg-muted"
        }`} style={{ textOverflow: "ellipsis-middle" }}>
          {props.title}
        </Text>
      </View>
      <View class="flex-row items-center justify-end shrink-0 w-12">
        {hot() && props.create ? (
          <IconButton variant="tab" testID={props.create.id} icon={props.create.icon}
            label={props.create.label} onPress={props.create.run} focusable={false} />
        ) : props.status}
        <View class="w-6 h-6 items-center justify-center shrink-0">
          {hot() || props.collapsed ? (
            <IconButton variant="tab" testID={props.testID + "-fold"}
              icon={props.collapsed ? "chevronRight" : "chevronDown"}
              label={t(props.collapsed ? "workspace.expandSection" : "workspace.collapseSection", { name: props.title })}
              onPress={props.onToggle} focusable={false} />
          ) : props.count != null ? (
            <Count testID={props.countID} value={props.count} />
          ) : null}
        </View>
      </View>
    </View>
  );
}
