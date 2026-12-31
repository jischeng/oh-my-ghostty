import { computed, List, signal, Text, View } from "nsh";
import { foreground } from "../pane";
import { showActivityPane } from "../../nex/activity";
import { share } from "../../nex/share";
import { focusedPaneId, model, status } from "../../nex/client";
import { setInspectorVisible } from "../../inspector/state";
import {
  Count, InspectorNote, InspectorPillSwitch, InspectorRow, InspectorSectionHeader,
  ProgressBar, StatusDot, tooltip,
} from "../../ui";
import { t } from "../../state/i18n";
import { activityLabels, entries, stillHere, type Entry, type GroupBy } from "./model";

const choices = [
  { value: "project", get label() { return t("ext.agentStatus.project"); } },
  { value: "host", get label() { return t("ext.agentStatus.host"); } },
] as const;

/** Persist group selection across Inspector tab switches. */
const savedGroup = signal<GroupBy>("project");

function GroupHeading(props: { item: Entry; by: GroupBy }) {
  const project = () => props.by === "project";
  return (
    <View class="h-7 px-3 flex-row items-center gap-1.5 min-w-0" tooltip={tooltip(props.item.heading, "bottom", "end")}>
      <Text testID="agent-group-heading" role="header"
        class="flex-1 min-w-0 text-[11px] font-semibold text-sidebar-control line-clamp-1"
        style={{ textOverflow: "ellipsis-middle" }}>
        {project() ? props.item.project : props.item.host}
      </Text>
      {project() ? (
        <Text testID="agent-group-host" class="max-w-[43%] text-[11px] text-sidebar-label line-clamp-1"
          style={{ textOverflow: "ellipsis-middle" }}>
          {props.item.host}
        </Text>
      ) : null}
      <Count tone="sidebar-label" value={props.item.groupCount ?? 0} />
    </View>
  );
}

function StatusEntry(props: { item: Entry; by: GroupBy; onPress: () => void }) {
  const row = () => props.item;
  const selected = () => focusedPaneId() === row().pane && foreground(row().pane) === row().source;
  const labelTone = () => selected() ? "text-sidebar-label-selected" : "text-sidebar-label";
  const statusText = () => activityLabels[row().activity];
  const meta = () => [row().sessionName, props.by === "host" ? row().project : ""].filter(Boolean).join(" · ");
  const hint = () => [row().title, row().message, row().project, row().host, row().sessionName + " · #" + row().pane]
    .filter(Boolean).join("\n");
  return (
    <InspectorRow testID={"agent-status-" + row().source + "-" + row().pane} multiline
      label={t("ext.agentStatus.goTo", { title: row().title, host: row().host })} tooltip={hint()}
      selected={selected()} onPress={props.onPress}>
      <View class="flex-1 min-w-0 gap-1">
        <View class="flex-row items-center gap-1.5 min-w-0">
          <Text testID="agent-status-title" class="flex-1 min-w-0 text-[13px] font-medium text-foreground line-clamp-1"
            style={{ textOverflow: "ellipsis-middle" }}>{row().title}</Text>
          <View class="shrink-0 flex-row items-center gap-1.5">
            <StatusDot activity={row().activity} size={6} />
            <Text class={`text-[11px] font-medium ${labelTone()}`}>{statusText()}</Text>
          </View>
        </View>
        {row().message && row().message !== row().title ? (
          <Text class={`text-[12px] line-clamp-2 ${selected() ? "text-sidebar-item" : "text-sidebar-control"}`}>
            {row().message}
          </Text>
        ) : null}
        <View class="flex-row items-center min-w-0 gap-1.5">
          <Text class={`flex-1 min-w-0 text-[11px] line-clamp-1 ${labelTone()}`} style={{ textOverflow: "ellipsis-middle" }}>
            {meta()}
          </Text>
          <Text class={`text-[11px] shrink-0 ${labelTone()}`} style={{ fontVariant: ["tabular-nums"] }}>
            {"#" + row().pane}
          </Text>
        </View>
        {row().progress != null ? (
          <View class="flex-row items-center gap-2">
            <View class="flex-1"><ProgressBar value={row().progress!} /></View>
            <Text testID="agent-status-progress" class={`text-[11px] shrink-0 text-right w-9 ${labelTone()}`}
              style={{ fontVariant: ["tabular-nums"] }}>{row().progress + "%"}</Text>
          </View>
        ) : null}
      </View>
    </InspectorRow>
  );
}

/** Entirely mount-scoped. The existing server model is the only subscription. */
export function AgentStatus() {
  const rows = computed<Entry[]>((last) => share(last, entries(model(), status(), savedGroup())));
  function jump(row: Entry) {
    if (!stillHere(row, model(), status())) return;
    showActivityPane(row.pane, row.source);
    setInspectorVisible(false);
  }
  return (
    <View class="flex-1 min-h-0" testID="agent-status-inspector">
      <InspectorSectionHeader
        testID="agent-status-header"
        title={t("ext.agentStatus.label")}
        count={rows().length}
        countID="agent-status-count"
        trailing={
          <InspectorPillSwitch
            testID="agent-status-group"
            label={t("ext.agentStatus.groupBy")}
            value={savedGroup()}
            options={choices}
            onChange={(value) => savedGroup.set(value)}
          />
        }
      />
      {rows().length ? (
        <List class="flex-1" contentClass="pb-1" testID="agent-status-list" each={rows()} keyExtractor={(row) => row.key} estimatedItemSize={80}>
          {item => (
            <View>
              {item().heading ? <GroupHeading item={item()} by={savedGroup()} /> : null}
              <StatusEntry item={item()} by={savedGroup()} onPress={() => jump(item())} />
            </View>
          )}
        </List>
      ) : (
        <InspectorNote
          testID="agent-status-empty"
          icon="sparkles"
          title={status().state === "connected" ? t("ext.agentStatus.emptyTitle") : undefined}
          text={status().state === "connected"
            ? t("ext.agentStatus.emptyText")
            : t("ext.quota.waitingServer")}
        />
      )}
    </View>
  );
}
