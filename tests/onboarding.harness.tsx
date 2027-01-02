// A test entry that shows only the onboarding over an empty pane area, as
// App.tsx's Workspace does, without the Rex server.

import { mount, View } from "nsh";
import { Window } from "nsh/desktop";
import { Onboarding } from "../src/onboarding/Onboarding";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings } from "../src/state/settings";

function Harness() {
  loadSettings();
  applyAppearance();
  return (
    <Window id="main" title="OMG">
      <View class="flex-1 antialiased bg-chrome p-2">
        <View class="flex-1">
          <Onboarding />
        </View>
      </View>
    </Window>
  );
}

mount(Harness);
