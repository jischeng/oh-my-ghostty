// Minimal harness for headless i18n UI verification: mounts GeneralPage +
// CommandPalette with live language switching and locale state indicators.

import { mount, Text, View } from "nsh";
import { CommandPalette } from "../src/overlays/CommandPalette";
import { GeneralPage } from "../src/settings/GeneralPage";
import { resolvedLocale, setLanguage, startI18n, t } from "../src/state/i18n";
import { openPalette, overlay } from "../src/state/ui";
import { Button } from "../src/ui";

startI18n();

mount(() => (
  <View class="flex-1 bg-pane p-4 gap-3">
    <View testID={`i18n-resolved-${resolvedLocale()}`} class="flex-row items-center gap-2">
      <Text>{t("settings.nav.general")}</Text>
      <Button testID="open-palette" label="Palette" onPress={() => openPalette()} />
      <Button testID="switch-en" label="EN" onPress={() => setLanguage("en")} />
      <Button testID="switch-zh" label="ZH" onPress={() => setLanguage("zh-CN")} />
    </View>
    <GeneralPage />
    <If when={overlay()?.kind === "palette"}>
      <CommandPalette />
    </If>
  </View>
));
