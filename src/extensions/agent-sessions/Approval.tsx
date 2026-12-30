import { computed, Scroll, Text, View } from "nsh";
import { Menu } from "nsh/desktop";
import { focusedPaneId } from "../../nex/client";
import { confirmClose } from "../../state/ui";
import { t } from "../../state/i18n";
import { Button, color, frosted, Icon, IconButton, shadow } from "../../ui";
import type { Permission } from "./model";
import type { Session } from "./session";
import { ToolDetail } from "./Transcript";

// Docked directly above the composer. Keep approvals outside the recycled
// transcript. No keyboard binding or default option can grant permission on
// the user's behalf, Reject stays first, and `allow_always` always requires
// secondary confirmation.
export function Approval(props: { chat: Session; request: Permission; height: number; width: number }) {
  type Option = Permission["options"][number];

  const choose = (option: Option, request = props.request) => {
    const run = () => props.chat.answer(request, option.id);
    if (option.kind !== "allow_always") return run();
    confirmClose.set({
      title: t("ext.agentSessions.rememberPermissionTitle"),
      body: option.name + ". The agent controls the scope and duration.",
      valid: () => props.chat.state().permissions.includes(request) && props.chat.target.pane === focusedPaneId(),
      confirm: t("ext.agentSessions.allowAndRemember"),
      run,
    });
  };

  const badge = (kind: string) =>
    kind === "allow_always" ? t("ext.agentSessions.alwaysAllow")
    : kind === "reject_always" ? t("ext.agentSessions.alwaysReject")
    : kind === "allow_once" ? t("ext.agentSessions.allowOnce")
    : t("ext.agentSessions.rejectOnce");

  const label = (o: Option) =>
    /^(yes|no)$/i.test(o.name) || o.name.toLowerCase() === badge(o.kind).toLowerCase()
      ? badge(o.kind)
      : badge(o.kind) + " · " + o.name;

  const actions = computed(() => {
    const options = props.request.options;
    // Standard one-time choices should remain a single click in narrow
    // splits. Longer labels and remembered grants have a full native menu.
    const available = Math.min(736, props.width) - (props.width < 570 ? 44 : 68);
    const total = options.reduce((n, o) => n + 30 + label(o).replace(/[^\x00-\x7f]/g, "xx").length * 8, 0);
    if (total <= available) return { shown: options, more: [] as Option[] };
    const once = options.filter(o => o.kind.endsWith("_once") && label(o) === badge(o.kind));
    const shown = available >= 252 ? once.slice(0, 2) : [];
    return { shown, more: options.filter(o => !shown.includes(o)) };
  });

  const more = () => {
    const request = props.request;
    void Menu.popup(actions().more.map(o => ({ label: label(o), onSelect: () => choose(o, request) })));
  };

  const pendingCount = () => props.chat.state().permissions.length;

  return (
    <View
      testID="agent-approval"
      class="self-center w-full rounded-[14px] border border-status-blocked overflow-hidden"
      style={{
        maxWidth: 736,
        ...frosted(color("panel"), "popover"),
        boxShadow: shadow.panel,
      }}
    >
      <View class="p-3 gap-2.5">
        <View class="flex-row gap-2 items-center">
          <View class="w-5 h-5 rounded-full items-center justify-center bg-status-blocked/15">
            <Icon name="hand" tone="status-blocked" size={12} />
          </View>
          <Text class="flex-1 text-[13px] font-semibold text-foreground line-clamp-1">
            {pendingCount() > 1 ? t("ext.agentSessions.permissionsCount", { count: pendingCount() }) : t("ext.agentSessions.permissionNeeded")}
            <Text class="font-normal text-fg-secondary">{" · " + props.request.tool.kind}</Text>
          </Text>
          <IconButton icon="stop" label="Stop response" testID="agent-stop" variant="pane" onPress={() => props.chat.cancel()} />
        </View>
        <Scroll testID="agent-permission-details" style={{ maxHeight: Math.min(220, Math.max(48, props.height - 172)) }}>
          <View class="gap-1.5 pr-1">
            <Text class="text-[13px] text-foreground" style={{ userSelect: "text" }}>
              {props.request.tool.title}
            </Text>
            <ToolDetail tool={props.request.tool} />
          </View>
        </Scroll>
        <View class="flex-row items-center gap-1.5 pt-0.5">
          <Each of={actions().shown} key={o => o.id}>
            {option => (
              <Button
                label={label(option())}
                testID={"agent-permission-" + option().kind}
                size="md"
                variant={option().kind === "allow_once" ? "tinted" : "quiet"}
                onPress={() => choose(option())}
              />
            )}
          </Each>
          {actions().more.length ? (
            actions().shown.length ? (
              <IconButton testID="agent-permission-more" variant="pane" icon="dots" label="More permission options" onPress={more} />
            ) : (
              <Button testID="agent-permission-more" size="md" label={t("ext.agentSessions.reviewOptions")} variant="quiet" onPress={more} />
            )
          ) : null}
        </View>
      </View>
    </View>
  );
}
