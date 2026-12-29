import { cleanup, computed, signal, View, type JSX } from "nsh";
import { setSetting } from "../state/settings";
import { beginInspectorResize, defaultInspectorWidth, endInspectorResize, inspectorOpen, inspectorWidth, moveInspectorResize } from "./state";

/** The host owns layout and focus. Only mount a provider while visible. */
export function InspectorHost(props: { children?: JSX.Element; panel: () => JSX.Element }) {
  const room = signal(0);
  // Leave space for the terminal and its title bar. Overlay in narrow windows.
  const overlay = computed(() => room() < 600);
  const maxWidth = () => Math.max(0, room() - (overlay() ? 0 : 320));
  const width = computed(() => Math.min(inspectorWidth(), maxWidth()));
  cleanup(() => endInspectorResize(undefined, true));
  return (
    <View
      class="flex-1 flex-row overflow-hidden"
      testID="inspector-host"
      onLayout={(e) => room.set(e.bounds.size.width)}
      onMouseMove={(e) => moveInspectorResize(e.pagePosition.x)}
      onMouseUp={() => endInspectorResize()}
    >
      <View class="flex-1" testID="inspector-content">{props.children}</View>
      {inspectorOpen() ? (
        <View
          testID="inspector"
          class={`overflow-hidden bg-chrome border-l border-pane-border ${overlay() ? "absolute right-0 top-0 bottom-0" : ""}`}
          style={{ width: width() }}
        >
          {props.panel()}
          <View
            testID="inspector-resize"
            class="absolute top-0 bottom-0 left-0 w-[5px] hover:bg-primary"
            style={{ cursor: "col-resize" }}
            onPressDown={(e) => beginInspectorResize(e.pagePosition.x, width(), maxWidth())}
            onPanEnd={(e) => endInspectorResize(e.translation.x, e.cancelled)}
            onPress={(e) => { if (e.clickCount === 2) setSetting("inspectorWidth", defaultInspectorWidth); }}
          />
        </View>
      ) : null}
    </View>
  );
}
