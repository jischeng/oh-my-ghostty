// The update notice, as Rex shows it: a capsule in the notices' corner that
// says what the update is doing and, once it can be installed, offers it.
// It stays until pressed or closed.

import { View } from "nsh";
import { settings } from "../state/settings";
import { t } from "../state/i18n";
import { dismissUpdateNotice, installUpdate, updateNotice } from "../state/updates";
import { Button, glassOn, Icon, IconButton, Marquee, PanelFrame } from "../ui";

export function UpdateNotice() {
  return (
    <If when={updateNotice()}>
      {(n) => (
        <PanelFrame testID="update-notice" width={318} radius={19} elevation="toast" enter={settings().toastPosition.startsWith("top") ? "fadeInDown" : "fadeInUp"}>
          {/* 38 pt in all, with the frame's padding and Classic's border. */}
          <View class="flex-row items-center pl-2 pr-px" style={{ height: glassOn() ? 26 : 24 }} accessibilityLiveRegion="polite">
            {n().busy ? (
              <Icon name="spinner" size={17} tone="status-working" />
            ) : (
              <View class="w-[17px] h-[17px] rounded-full bg-success items-center justify-center">
                <Icon name={n().ready ? "check" : "arrowDown"} size={11} strokeWidth={3} tone="success-foreground" />
              </View>
            )}
            <View class="flex-1 ml-0.5 mr-2">
              <Marquee text={n().text} class={`text-[13px] font-medium ${n().busy ? "text-foreground" : "text-success"}`} />
            </View>
            {n().action ? <Button testID="update-notice-action" variant="success" label={n().action!} onPress={() => void installUpdate()} /> : null}
            <View class="w-1.5" />
            <IconButton testID="update-notice-close" icon="close" variant="filled" label={t("common.dismiss")} onPress={dismissUpdateNotice} />
          </View>
        </PanelFrame>
      )}
    </If>
  );
}
