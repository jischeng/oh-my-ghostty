// Settings ▸ Developer: what this build is, and version info to copy into
// a bug report.

import { Clipboard, View } from "nsh";
import { versionInfo } from "../state/commands";
import { appVersion } from "../state/updates";
import { setSetting, settings } from "../state/settings";
import { showToast } from "../state/toasts";
import { Button, Card, Row, Section, Switch, Value } from "../ui";

export function DeveloperPage() {
  const copy = async () => {
    await Clipboard.writeText(versionInfo());
    showToast({ kind: "success", title: "Version info copied" }, 2500);
  };
  return (
    <View testID="page-developer">
      <Section title="OMG">
        <Card>
          <Row first label="Version" control={<Value text={appVersion()} />} />
          <Row label="Terminal engine" control={<Value text="libghostty-vt 1.0.1" />} />
          <Row label="Version info" control={<Button label="Copy" onPress={() => void copy()} />} />
        </Card>
      </Section>
      <Section title="Diagnostics">
        <Card>
          <Row
            first
            label="Developer mode"
            description="Shows the Diagnostics window in the Command Palette."
            control={<Switch label="Developer mode" checked={settings().developerMode} onChange={(v) => setSetting("developerMode", v)} />}
          />
          <Row
            label="Show FPS monitor"
            description="Shows the performance and frame rate overlay."
            control={<Switch testID="show-fps" label="Show FPS monitor" checked={settings().showFps} onChange={(v) => setSetting("showFps", v)} />}
          />
        </Card>
      </Section>
    </View>
  );
}
