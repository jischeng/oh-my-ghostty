// Nex Diagnostics (Developer mode): a window of its own, 960 × 640, with the
// terminal traffic trace (Rex's Network page layout): messages, requests,
// throughput, under a transparent title bar with the page's actions and the
// inspector toggle, and a 279 pt inspector column.

import { effect, Text, View } from "nsh";
import { TitleBar } from "nsh/base";
import { Window } from "nsh/desktop";
import { diagnosticsOpen } from "../state/ui";
import { t } from "../state/i18n";
import { IconButton, ToolbarPill } from "../ui";
import { NetworkInspector, NetworkPage } from "./NetworkPage";
import { clearNet, inspectorOpen, refreshNet } from "./state";

function Header() {
  return (
    <TitleBar class="h-[52px]">
      <View class="flex-1 h-full flex-row items-center gap-3 px-3">
        <View class="flex-1">
          <Text role="header" class="text-[13px] font-bold text-foreground">
            {t("diagnostics.network")}
          </Text>
          <Text class="text-[11px] text-fg-secondary">{t("diagnostics.subtitle")}</Text>
        </View>
        <ToolbarPill>
          <IconButton icon="clear" label={t("diagnostics.clearTrace")} onPress={clearNet} />
        </ToolbarPill>
        <ToolbarPill>
          <IconButton
            icon="info"
            label={inspectorOpen() ? t("diagnostics.hideInspector") : t("diagnostics.showInspector")}
            pressed={inspectorOpen()}
            onPress={() => inspectorOpen.set(!inspectorOpen())}
            testID="diag-inspector-toggle"
          />
        </ToolbarPill>
      </View>
    </TitleBar>
  );
}

/** The window's content (also mounted alone by the headless test). */
export function DiagnosticsContent() {
  // The trace is read while the window is open.
  effect(() => {
    if (!diagnosticsOpen()) return;
    refreshNet();
    const timer = setInterval(refreshNet, 500);
    return () => clearInterval(timer);
  });
  return (
    <View class="flex-1 bg-background antialiased" testID="diagnostics-window">
      <Header />
      <View class="flex-1 flex-row">
        <NetworkPage />
        {inspectorOpen() ? (
          <View testID="diag-inspector" class="w-[279px] bg-card border-l border-separator px-2.5 pt-2">
            <NetworkInspector />
          </View>
        ) : null}
      </View>
    </View>
  );
}

export function DiagnosticsWindow() {
  return (
    <Window
      id="diagnostics"
      open={diagnosticsOpen()}
      onOpenChange={(e) => diagnosticsOpen.set(e.open)}
      title={t("diagnostics.title")}
      titleBar={{ style: "hidden", height: 52 }}
      defaultSize={{ width: 960, height: 640 }}
      minSize={{ width: 760, height: 480 }}
      closeOnEscape
    >
      <DiagnosticsContent />
    </Window>
  );
}
