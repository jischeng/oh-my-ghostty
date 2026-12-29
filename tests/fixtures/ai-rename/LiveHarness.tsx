// Uses the real embedded session server. Only HTTP is stubbed by nsh/test.
import { cleanup, mount, signal, Text, View } from "nsh";
import { aiRename, AiRenameSettings } from "../../../src/extensions/ai-rename/integration";
import { closeSession, newSession, renamePane, renameSession, renameTab } from "../../../src/nex/actions";
import { currentSession, currentTab, focusedPaneId, paneInfo, startRex } from "../../../src/nex/client";
import { paneTitle, sessionTitle, tabTitle } from "../../../src/workspace/titles";

function LiveHarness() {
  const finished = signal(false);
  aiRename.enable();
  cleanup(() => aiRename.dispose());
  void startRex().then(() => newSession(undefined, "/tmp", [
    "/bin/sh", "-c",
    // Explicit title "Review cache", activity message "Private brief".
    "printf '\\033]7501;state=working:app=codex:title=UmV2aWV3IGNhY2hl:msg=UHJpdmF0ZSBicmllZg==\\007' ; " +
      "printf '\\033]2;Private terminal\\007Private screen' ; exec /bin/cat",
  ]));
  return (
    <View class="flex-1">
      <Text>{`Pane ${paneTitle(paneInfo(focusedPaneId()))}`}</Text>
      <Text>{`Tab ${currentTab() ? tabTitle(currentTab()!) : ""}`}</Text>
      <Text>{`Session ${sessionTitle(currentSession())}`}</Text>
      <View testID="set-tab" onPress={() => void renameTab(currentTab()!.id, "My tab")}><Text>Tab lock</Text></View>
      <View testID="set-pane" onPress={() => void renamePane(focusedPaneId()!, "My pane")}><Text>Pane lock</Text></View>
      <View testID="set-session" onPress={() => void renameSession(currentSession()!.id, "lunar-basin")}><Text>Session lock</Text></View>
      <View testID="restore" onPress={aiRename.restore}><Text>Restore</Text></View>
      <View testID="regenerate" onPress={aiRename.regenerate}><Text>Regenerate</Text></View>
      <View testID="finish" onPress={() => void closeSession(currentSession()!.id).then(() => finished.set(true))}><Text>Close</Text></View>
      {finished() ? <Text>Closed</Text> : null}
      <View testID="disable" onPress={aiRename.disable}><Text>Disable</Text></View>
      <View testID="enable" onPress={aiRename.enable}><Text>Enable</Text></View>
      <AiRenameSettings />
    </View>
  );
}
mount(LiveHarness);
