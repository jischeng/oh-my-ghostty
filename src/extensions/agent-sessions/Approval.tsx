import { computed, Scroll, Text, View } from "nsh";
import { Menu } from "nsh/desktop";
import { focusedPaneId } from "../../nex/client";
import { confirmClose } from "../../state/ui";
import { Button, color, Icon, IconButton, translucent } from "../../ui";
import { caption, type Permission } from "./model";
import type { Session } from "./session";
import { ToolDetail } from "./Transcript";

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
      title: "Remember this permission?",
      body: caption(request.tool.title, 120) + "\n" + option.name + ". The agent controls the scope and duration.",
      valid: () => props.chat.state().permissions[0] === request && props.chat.target.pane === focusedPaneId(),
      confirm: "Allow and Remember",
      run,
    });
  };

  const badge = (kind: string) =>
    kind === "allow_always" ? "Always allow"
    : kind === "reject_always" ? "Always reject"
    : kind === "allow_once" ? "Allow once"
    : "Reject once";

  const label = (o: Option) =>
    /^(yes|no)$/i.test(o.name) || o.name.toLowerCase() === badge(o.kind).toLowerCase()
      ? badge(o.kind)
      : badge(o.kind) + " · " + o.name;

  const actions = computed(() => {
    const options = props.request.options;
    // Standard one-time choices should remain a single click in narrow
    // splits. Longer labels and remembered grants have a full native menu.
    const available = props.width - 26;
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
      class="self-center w-full rounded-[12px] border bg-card overflow-hidden shrink-0"
      style={{ borderColor: translucent(color("status-blocked"), 0.5) }}
    >
      <View class="p-3 gap-2">
        <View class="flex-row gap-2 items-center">
          <View class="w-5 h-5 rounded-full items-center justify-center bg-status-blocked/15">
            <Icon name="hand" tone="status-blocked" size={12} />
          </View>
          <Text class="flex-1 text-[13px] font-semibold text-foreground line-clamp-1">
            {pendingCount() > 1 ? `1 of ${pendingCount()} permissions` : "Permission needed"}
            <Text class="font-normal text-sidebar-label">{" · " + props.request.tool.kind}</Text>
          </Text>
          <IconButton icon="stop" label="Stop response" testID="agent-stop" variant="pane" onPress={() => props.chat.cancel()} />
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
              <IconButton testID="agent-permission-more" variant="pane" icon="dots" label="More permission options" onPress={more} />
            ) : (
              <Button testID="agent-permission-more" size="md" label="Review options" variant="quiet" onPress={more} />
            )
          ) : null}
        </View>
      </View>
    </View>
  );
}
