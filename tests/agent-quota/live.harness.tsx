import { effect, mount, Text, untracked, View } from "nsh";
import { Window } from "nsh/desktop";
import { AgentQuotaInspector } from "../../src/extensions/agent-quota/integration";
import * as A from "../../src/nex/actions";
import { currentSession, focusedPaneId, focusedPaneTarget, reconcileSession, sessions, startRex, status } from "../../src/nex/client";
import { Button } from "../../src/ui";

function Harness() {
  void startRex();
  effect(() => { sessions(); untracked(reconcileSession); });
  return (
    <Window id="main" title="Quota on a managed SSH target">
      <View class="flex-1 bg-chrome flex-row">
        <View class="flex-1 items-start px-3 py-2 gap-1">
          <Button testID="open-remote" label="SSH" onPress={() => void A.newRemoteTab(currentSession()!.id, "omg-ssh-test")} />
          <Button testID="open-local" label="Local split" onPress={() => void A.splitLocal(focusedPaneId()!)} />
          <Text class="text-fg-muted">{status().state}</Text>
          <Text class="text-fg-muted">{focusedPaneTarget()?.cwd ?? "unknown"}</Text>
        </View>
        <View class="border-l border-pane-border" style={{ width: 348 }}>
          <AgentQuotaInspector />
        </View>
      </View>
    </Window>
  );
}
mount(Harness);
