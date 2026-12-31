import { computed, Scroll, Text, View } from "nsh";
import { Menu } from "nsh/desktop";
import { focusedPaneId } from "../../nex/client";
import { confirmClose } from "../../state/ui";
import { t, tEn } from "../../state/i18n";
import { Button, color, Icon, IconButton, translucent } from "../../ui";
import { caption, type Permission } from "./model";
import type { Session } from "./session";
import { ToolDetail } from "./Transcript";

function toolKind(kind: string) {
  switch (kind) {
    case "read": return t("ext.agentSessions.toolKind.read");
    case "edit": return t("ext.agentSessions.toolKind.edit");
    case "delete": return t("ext.agentSessions.toolKind.delete");
    case "move": return t("ext.agentSessions.toolKind.move");
    case "search": return t("ext.agentSessions.toolKind.search");
    case "execute": return t("ext.agentSessions.toolKind.execute");
    case "think": return t("ext.agentSessions.toolKind.think");
    case "fetch": return t("ext.agentSessions.toolKind.fetch");
    case "switch_mode": return t("ext.agentSessions.toolKind.switch_mode");
    case "other": return t("ext.agentSessions.toolKind.other");
    default: return kind;
  }
}

// Replaces the composer during a request. Keep approvals outside the recycled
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
      body: caption(request.tool.title, 120) + "\n" + t("ext.agentSessions.permissionScope", { option: label(option) }),
      valid: () => props.chat.state().permissions[0] === request && props.chat.target.pane === focusedPaneId(),
      confirm: t("ext.agentSessions.allowAndRemember"),
      run,
    });
  };

  const badgeKey = (kind: string) =>
    kind === "allow_always" ? "ext.agentSessions.alwaysAllow"
    : kind === "reject_always" ? "ext.agentSessions.alwaysReject"
    : kind === "allow_once" ? "ext.agentSessions.allowOnce"
    : "ext.agentSessions.rejectOnce";

  // Standard ACP labels often arrive in English even when the UI is Chinese.
  // Keep any additional scope the adapter asks the user to review.
  const label = (o: Option) => {
    const key = badgeKey(o.kind);
    const badge = t(key);
    const name = o.name.trim().toLowerCase();
    return /^(yes|no)$/.test(name) || name === badge.toLowerCase() || name === tEn(key).toLowerCase()
      ? badge : badge + " · " + o.name;
  };

  const actions = computed(() => {
    const options = props.request.options;
    // Standard one-time choices should remain a single click in narrow
    // splits. Longer labels and remembered grants have a full native menu.
    const available = props.width - 26;
    const total = options.reduce((n, o) => n + 30 + label(o).replace(/[^\x00-\x7f]/g, "xx").length * 8, 0);
    if (total <= available) return { shown: options, more: [] as Option[] };
    const once = options.filter(o => o.kind.endsWith("_once") && label(o) === t(badgeKey(o.kind)));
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
      class="self-center w-full rounded-[12px] border bg-card overflow-hidden shrink-0"
      style={{ borderColor: translucent(color("status-blocked"), 0.5) }}
    >
      <View class="p-3 gap-2">
        <View class="flex-row gap-2 items-center">
          <View class="w-5 h-5 rounded-full items-center justify-center bg-status-blocked/15">
            <Icon name="hand" tone="status-blocked" size={12} />
          </View>
          <Text class="flex-1 text-[13px] font-semibold text-foreground line-clamp-1">
            {pendingCount() > 1 ? t("ext.agentSessions.permissionsCount", { count: pendingCount() }) : t("ext.agentSessions.permissionNeeded")}
            <Text class="font-normal text-sidebar-label">{" · " + toolKind(props.request.tool.kind)}</Text>
          </Text>
          <IconButton icon="stop" label={t("ext.agentSessions.stopResponse")} testID="agent-stop" variant="pane" onPress={() => props.chat.cancel()} />
        </View>
        <Scroll testID="agent-permission-details" style={{ maxHeight: Math.min(220, Math.max(48, props.height - 172)) }}>
          <View class="gap-1.5 pr-1">
            <Text class="text-[13px] font-medium text-foreground" style={{ userSelect: "text" }}>
              {props.request.tool.title}
            </Text>
            <ToolDetail tool={props.request.tool} />
          </View>
        </Scroll>
        <View class="flex-row items-center gap-1.5 pt-1 shrink-0">
          <Each of={actions().shown} key={o => o.id}>
            {option => (
              <Button
                label={label(option())}
                testID={"agent-permission-" + option().kind}
                size="md"
                variant={option().kind === "allow_once" ? "tinted" : option().kind === "reject_once" ? "secondary" : "quiet"}
                onPress={() => choose(option())}
              />
            )}
          </Each>
          {actions().more.length ? (
            actions().shown.length ? (
              <IconButton testID="agent-permission-more" variant="pane" icon="dots" label={t("ext.agentSessions.morePermissions")} onPress={more} />
            ) : (
              <Button testID="agent-permission-more" size="md" label={t("ext.agentSessions.reviewOptions")} variant="quiet" onPress={more} />
            )
          ) : null}
        </View>
      </View>
    </View>
  );
}
