// In-app notices in the corner Settings ▸ Notifications chooses, and the
// close confirmation, which names what will end and defaults to keeping
// it running, and the launch's Full Disk Access request (macOS).

import { effect, Text, View } from "nsh";
import { diskAccessPrompt, dismissDiskAccess, openDiskAccessSettings, restartServer } from "../state/diskAccess";
import { settings } from "../state/settings";
import { dismissToast, toasts, type Toast } from "../state/toasts";
import { confirmClose } from "../state/ui";
import { t } from "../state/i18n";
import { UpdateNotice } from "./UpdateNotice";
import { Button, Dialog, Icon, IconButton, PanelFrame, popTransition, type ColorToken, type IconName } from "../ui";

const KIND_ICON: Record<Toast["kind"], [IconName, ColorToken]> = {
  info: ["info", "fg-secondary"],
  error: ["errorCircle", "status-error"],
  working: ["spinner", "status-working"],
  blocked: ["hand", "status-blocked"],
  done: ["doneCircle", "status-done"],
  success: ["doneCircle", "success"],
};

/** How far notices keep from the window's edges. */
const EDGE = 10;

export function Toasts(props: { onShowPane: (pane: number) => void }) {
  const pos = () => settings().toastPosition;
  const place = () => {
    const p = pos();
    const s: Record<string, number> = {};
    if (p.startsWith("top")) s.top = 54;
    else s.bottom = EDGE;
    if (p.endsWith("Left")) s.left = EDGE;
    else if (p.endsWith("Right")) s.right = EDGE;
    else {
      s.left = 0;
      s.right = 0;
    }
    return s;
  };
  return (
    <View class={`absolute gap-2 ${pos().endsWith("Center") ? "items-center" : ""}`} style={place()}>
      <Each of={toasts()} key={(toast) => toast.id}>
        {(toast) => {
          const [icon, tone] = KIND_ICON[toast().kind];
          return (
            <View
              testID="toast"
              style={popTransition()}
              onPress={() => {
                if (toast().pane != null) {
                  if (toast().action) toast().action!.run();
                  else props.onShowPane(toast().pane!);
                }
                dismissToast(toast().id);
              }}
            >
              <PanelFrame width={320} elevation="toast">
                <View class="flex-row items-start gap-2.5 p-1.5" accessibilityLiveRegion="polite">
                  <View class="pt-0.5">
                    <Icon name={icon} size={16} tone={tone} />
                  </View>
                  <View class="flex-1 gap-0.5">
                    <Text class="text-[13px] font-semibold text-foreground">{toast().title}</Text>
                    {toast().body ? (
                      <Text  class="line-clamp-3 text-[12px] text-fg-secondary">
                        {toast().body}
                      </Text>
                    ) : null}
                  </View>
                  {toast().action ? (
                    <Button
                      size="sm"
                      label={toast().action!.label}
                      onPress={() => {
                        toast().action!.run();
                        dismissToast(toast().id);
                      }}
                    />
                  ) : null}
                  <IconButton icon="close" label={t("common.dismiss")} onPress={() => dismissToast(toast().id)} />
                </View>
              </PanelFrame>
            </View>
          );
        }}
      </Each>
      <UpdateNotice />
    </View>
  );
}

/** "Close this tab?" with Cancel as the default (Enter, Escape). */
export function ConfirmClose() {
  effect(() => {
    const pending = confirmClose();
    if (pending && !pending.valid()) confirmClose.set(null);
  });
  return (
    <If when={confirmClose()}>
      {(c) => (
        <Dialog
          testID="confirm-close"
          title={c().title}
          body={c().body}
          icon="warning"
          cancel={{ label: t("common.cancel"), testID: "confirm-keep", run: () => confirmClose.set(null) }}
          actions={[
            {
              label: c().confirm,
              variant: "danger",
              testID: "confirm-close-action",
              run: () => {
                const run = c().run;
                confirmClose.set(null);
                run();
              },
            },
          ]}
        />
      )}
    </If>
  );
}

/** The app or its server lacks Full Disk Access: "Not Now" (the default)
 * asks again at the next launch. */
export function DiskAccessRequest() {
  return (
    <If when={diskAccessPrompt()}>
      {(p) =>
        p() === "grant" ? (
          <Dialog
            testID="disk-access"
            title={t("notices.diskGrantTitle")}
            body={t("notices.diskGrantBody")}
            icon="warning"
            width={420}
            cancel={{ label: t("notices.notNow"), testID: "disk-access-later", run: () => dismissDiskAccess(false) }}
            actions={[
              { label: t("notices.dontAskAgain"), variant: "secondary", testID: "disk-access-never", run: () => dismissDiskAccess(true) },
              { label: t("notices.openSystemSettings"), variant: "primary", testID: "disk-access-open", run: openDiskAccessSettings },
            ]}
          />
        ) : (
          <Dialog
            testID="disk-access"
            title={t("notices.diskRestartTitle")}
            body={t("notices.diskRestartBody")}
            icon="warning"
            width={420}
            cancel={{ label: t("notices.notNow"), testID: "disk-access-later", run: () => dismissDiskAccess(false) }}
            actions={[
              { label: t("notices.dontAskAgain"), variant: "secondary", testID: "disk-access-never", run: () => dismissDiskAccess(true) },
              { label: t("notices.restartServer"), variant: "danger", testID: "disk-access-restart", run: restartServer },
            ]}
          />
        )
      }
    </If>
  );
}
