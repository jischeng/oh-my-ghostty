// Settings ▸ Developer: what this build is, and version info to copy into
// a bug report.

import { Clipboard, View } from "nsh";
import { versionInfo } from "../state/commands";
import { appVersion } from "../state/updates";
import { setSetting, settings } from "../state/settings";
import { t } from "../state/i18n";
import { showToast } from "../state/toasts";
import { Button, Card, Row, Section, Switch, Value } from "../ui";

export function DeveloperPage() {
  const copy = async () => {
    await Clipboard.writeText(versionInfo());
    showToast({ kind: "success", title: t("cmd.toast.versionCopied") }, 2500);
  };
  return (
    <View testID="page-developer">
      <Section title="OMG">
        <Card>
          <Row first label={t("settings.developer.version")} control={<Value text={appVersion()} />} />
          <Row label={t("settings.developer.terminalEngine")} control={<Value text="libghostty-vt 1.0.1" />} />
          <Row label={t("settings.developer.versionInfo")} control={<Button label={t("common.copy")} onPress={() => void copy()} />} />
        </Card>
      </Section>
      <Section title={t("settings.developer.diagnostics")}>
        <Card>
          <Row
            first
            label={t("settings.developer.developerMode")}
            description={t("settings.developer.developerModeDesc")}
            control={<Switch label={t("settings.developer.developerMode")} checked={settings().developerMode} onChange={(v) => setSetting("developerMode", v)} />}
          />
          <Row
            label={t("settings.developer.showFps")}
            description={t("settings.developer.showFpsDesc")}
            control={<Switch testID="show-fps" label={t("settings.developer.showFps")} checked={settings().showFps} onChange={(v) => setSetting("showFps", v)} />}
          />
        </Card>
      </Section>
    </View>
  );
}
