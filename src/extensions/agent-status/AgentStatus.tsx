import { computed, List, signal, Text, View } from "nsh";
import { showActivityPane } from "../../nex/activity";
import { share } from "../../nex/share";
import { model, status } from "../../nex/client";
import { setInspectorVisible } from "../../inspector/state";
import { Icon, middleTruncate, Pressable, ProgressBar, Segmented, StatusDot } from "../../ui";
import { activityLabels, entries, stillHere, type Entry, type GroupBy } from "./model";

const choices = [{ value: "project", label: "Project" }, { value: "host", label: "Host" }] as const;

/** Entirely mount-scoped. The existing server model is the only subscription. */
export function AgentStatus() {
  const group = signal<GroupBy>("project");
  const rows = computed<Entry[]>((last) => share(last, entries(model(), status(), group())));
  function jump(row: Entry) {
    if (!stillHere(row, model(), status())) return;
    showActivityPane(row.pane);
    setInspectorVisible(false);
  }
  return (
    <View class="flex-1" testID="agent-status-inspector">
      <View class="px-3 pt-1 pb-2 gap-2">
        <View class="flex-row items-center gap-2">
          <Icon name="layers" size={14} tone="fg-secondary" />
          <Text class="flex-1 text-[13px] font-semibold text-foreground">Agent Status</Text>
          <Text class="text-[11px] text-fg-secondary">{rows().length + (rows().length === 1 ? " pane" : " panes")}</Text>
        </View>
        <Segmented fullWidth testID="agent-status-group" label="Group by" value={group()} options={[...choices]} onChange={(value) => group.set(value)} />
      </View>
      {rows().length ? (
        <List class="flex-1" testID="agent-status-list" each={rows()} keyExtractor={(row) => String(row.pane)} estimatedItemSize={80}>
          {(item) => (
            <View class="px-2">
              {item().heading ? (
                <Text class="px-2 pt-3 pb-1 text-[11px] font-semibold text-fg-secondary line-clamp-2">
                  {middleTruncate(item().heading, 68)}
                </Text>
              ) : null}
              <Pressable testID={"agent-status-pane-" + item().pane} label={"Go to " + item().title + " · " + item().host}
                class="px-2 py-2 gap-1 rounded-(--radius-row) hover:bg-tab-hover active:bg-toolbar-pressed"
                onPress={() => jump(item())}>
                <View class="flex-row items-center gap-1.5">
                  <StatusDot activity={item().activity} />
                  <Text class="flex-1 text-[13px] font-semibold text-foreground line-clamp-1">{item().title}</Text>
                  <Text class="text-[11px] text-fg-secondary">{activityLabels[item().activity]}</Text>
                  {item().progress != null ? <Text class="text-[11px] text-fg-secondary">{item().progress + "%"}</Text> : null}
                </View>
                {item().message ? <Text class="text-[12px] text-fg-secondary line-clamp-2">{item().message}</Text> : null}
                <Text class="text-[11px] text-fg-muted line-clamp-1">
                  {item().sessionName + " · #" + item().pane + (group() === "host" ? " · " + middleTruncate(item().project, 40) : "")}
                </Text>
                {item().progress != null ? <ProgressBar value={item().progress!} /> : null}
              </Pressable>
            </View>
          )}
        </List>
      ) : (
        <View class="flex-1 items-center justify-center px-5 gap-2" testID="agent-status-empty">
          <Icon name="layers" size={20} tone="fg-muted" />
          <Text class="text-[12px] text-center text-fg-secondary">
            {status().state === "connected" ? "No panes reporting activity or progress." : "Waiting for the session server…"}
          </Text>
        </View>
      )}
    </View>
  );
}
