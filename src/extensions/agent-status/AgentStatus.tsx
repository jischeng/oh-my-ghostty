import { computed, List, signal, Text, View } from "nsh";
import { showActivityPane } from "../../nex/activity";
import { share } from "../../nex/share";
import { model, status } from "../../nex/client";
import { setInspectorVisible } from "../../inspector/state";
import {
  colorTransition, InspectorHeading, InspectorNote,
  middleTruncate, Pressable, ProgressBar, rowFill, StatusDot,
} from "../../ui";
import { InspectorPillSwitch, InspectorSectionHeader } from "../../ui/inspector";
import { activityLabels, entries, stillHere, type Entry, type GroupBy } from "./model";

const choices = [{ value: "project", label: "Project" }, { value: "host", label: "Host" }] as const;

/** Persist group selection across Inspector tab switches. */
const savedGroup = signal<GroupBy>("project");

/** Middle-truncate the project path before appending the host label so
 * `· Local` or `· SSH · host` is never clipped off by `line-clamp-1`. */
function groupHeading(row: Entry, by: GroupBy): string {
  if (!row.heading) return "";
  if (by === "project") return `${middleTruncate(row.project, 30)} · ${middleTruncate(row.host, 24)}`;
  return middleTruncate(row.host, 36);
}

/** Entirely mount-scoped. The existing server model is the only subscription. */
export function AgentStatus() {
  const rows = computed<Entry[]>((last) => share(last, entries(model(), status(), savedGroup())));
  function jump(row: Entry) {
    if (!stillHere(row, model(), status())) return;
    showActivityPane(row.pane);
    setInspectorVisible(false);
  }
  return (
    <View class="flex-1 min-h-0" testID="agent-status-inspector">
      <InspectorSectionHeader
        testID="agent-status-header"
        leading={
          <>
            <Text role="header" class="text-[13px] font-medium text-foreground line-clamp-1 shrink">
              Agents
            </Text>
            <Text
              testID="agent-status-count"
              class="text-[11px] text-fg-muted shrink-0"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {String(rows().length)}
            </Text>
          </>
        }
        trailing={
          <InspectorPillSwitch
            testID="agent-status-group"
            label="Group by"
            value={savedGroup()}
            options={choices}
            onChange={(value) => savedGroup.set(value)}
          />
        }
      />
      {rows().length ? (
        <List class="flex-1" contentClass="py-1" testID="agent-status-list" each={rows()} keyExtractor={(row) => String(row.pane)} estimatedItemSize={80}>
          {(item) => {
            const hovered = signal(false);
            return (
              <View>
                {item().heading ? (
                  <InspectorHeading title={groupHeading(item(), savedGroup())} count={item().groupCount} />
                ) : null}
                <View
                  class="mx-1 rounded-[6px]"
                  style={{ ...colorTransition(), backgroundColor: rowFill(false, hovered()) }}
                  onMouseEnter={() => hovered.set(true)}
                  onMouseLeave={() => hovered.set(false)}
                >
                  <Pressable testID={"agent-status-pane-" + item().pane} label={"Go to " + item().title + " · " + item().host}
                    class="px-2 py-2 gap-1 rounded-[6px] focus-visible:outline-2 focus-visible:outline-ring"
                    onPress={() => jump(item())}>
                    <View class="flex-row items-center gap-1.5">
                      <StatusDot activity={item().activity} />
                      <Text class="flex-1 text-[13px] font-semibold text-foreground line-clamp-1">{item().title}</Text>
                      <Text class="text-[11px] text-fg-secondary">{activityLabels[item().activity]}</Text>
                      {item().progress != null ? (
                        <Text class="text-[11px] text-fg-secondary" style={{ fontVariant: ["tabular-nums"] }}>
                          {item().progress + "%"}
                        </Text>
                      ) : null}
                    </View>
                    {item().message ? <Text class="text-[12px] text-fg-secondary line-clamp-2">{item().message}</Text> : null}
                    <Text class="text-[11px] text-fg-muted line-clamp-1">
                      {item().sessionName + " · #" + item().pane + (savedGroup() === "host" ? " · " + middleTruncate(item().project, 40) : "")}
                    </Text>
                    {item().progress != null ? <ProgressBar value={item().progress!} /> : null}
                  </Pressable>
                </View>
              </View>
            );
          }}
        </List>
      ) : (
        <InspectorNote
          testID="agent-status-empty"
          icon="sparkles"
          title={status().state === "connected" ? "No active agents" : undefined}
          text={status().state === "connected"
            ? "Panes reporting progress or waiting for input appear here."
            : "Waiting for the session server…"}
        />
      )}
    </View>
  );
}
