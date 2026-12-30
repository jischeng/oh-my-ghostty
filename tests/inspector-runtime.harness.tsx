// Register a plugin after the Inspector has mounted. No layout offsets are
// supplied by the plugin. The frame and the shared header own both gaps.
import { cleanup, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { registerRuntimeExtension } from "../src/extensions/registry";
import { InspectorHost } from "../src/inspector/Inspector";
import { loadSettings } from "../src/state/settings";
import { InspectorPillSwitch, InspectorRefresh, InspectorSectionHeader } from "../src/ui";

function ExamplePanel() {
  const mode = signal("open");
  return (
    <View class="flex-1">
      <InspectorSectionHeader
        testID="sample-header"
        title="Sample"
        titleID="sample-title"
        host="cloud"
        hostID="sample-host"
        trailing={<>
          <InspectorPillSwitch testID="sample-mode" label="Sample view" value={mode()} onChange={mode.set}
            options={[{ value: "open", label: "Open" }, { value: "all", label: "All" }]} />
          <InspectorRefresh label="Refresh" testID="sample-action" />
        </>}
      />
      <View testID="sample-body" class="flex-1" />
    </View>
  );
}

function Harness() {
  void loadSettings();
  let remove: (() => void) | undefined;
  const add = () => {
    remove ??= registerRuntimeExtension({
      id: "sample", title: "Sample", description: "Inspector layout fixture", commands: [],
      inspector: { label: "Sample", icon: "plug", command: "sample.open", render: ExamplePanel },
    });
  };
  cleanup(() => remove?.());
  return (
    <Window id="main" title="Inspector extension">
      <InspectorHost titleBar>
        <View class="flex-1">
          <Text testID="install-sample" onPress={add}>Install</Text>
          <Text testID="uninstall-sample" onPress={() => { remove?.(); remove = undefined; }}>Remove</Text>
        </View>
      </InspectorHost>
    </Window>
  );
}
mount(Harness);
