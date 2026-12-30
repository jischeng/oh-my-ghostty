// In-app notices in the corner Settings ▸ Notifications chooses, and the
// close confirmation, which names what will end and defaults to keeping
// it running, and the launch's Full Disk Access request (macOS).

import { effect, Text, View } from "nsh";
import { diskAccessPrompt, dismissDiskAccess, openDiskAccessSettings, restartServer } from "../state/diskAccess";
import { settings } from "../state/settings";
import { dismissToast, toasts, type Toast } from "../state/toasts";
import { confirmClose } from "../state/ui";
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
      <Each of={toasts()} key={(t) => t.id}>
        {(t) => {
          const [icon, tone] = KIND_ICON[t().kind];
          return (
            <View
              testID="toast"
              style={popTransition()}
              onPress={() => {
                if (t().pane != null) {
                  if (t().action) t().action!.run();
                  else props.onShowPane(t().pane!);
                }
                dismissToast(t().id);
              }}
            >
              <PanelFrame width={320} elevation="toast">
                <View class="flex-row items-start gap-2.5 p-1.5" accessibilityLiveRegion="polite">
                  <View class="pt-0.5">
                    <Icon name={icon} size={16} tone={tone} />
                  </View>
                  <View class="flex-1 gap-0.5">
                    <Text class="text-[13px] font-semibold text-foreground">{t().title}</Text>
                    {t().body ? (
                      <Text  class="line-clamp-3 text-[12px] text-fg-secondary">
                        {t().body}
                      </Text>
                    ) : null}
                  </View>
                  {t().action ? (
                    <Button
                      size="sm"
                      label={t().action!.label}
                      onPress={() => {
                        t().action!.run();
                        dismissToast(t().id);
                      }}
                    />
                  ) : null}
                  <IconButton icon="close" label="Dismiss" onPress={() => dismissToast(t().id)} />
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
          cancel={{ label: "Cancel", testID: "confirm-keep", run: () => confirmClose.set(null) }}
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
            title="Give OMG Full Disk Access"
            body={
              "Without it, macOS keeps asking whether OMG may access data from other apps whenever a program in a terminal reads their files. " +
              "Turn on OMG under Privacy & Security ▸ Full Disk Access, then quit and reopen OMG. " +
              "If OMG is already on, an OMG update changed its signature: remove it with − and add it again."
            }
            icon="warning"
            width={420}
            cancel={{ label: "Not Now", testID: "disk-access-later", run: () => dismissDiskAccess(false) }}
            actions={[
              { label: "Don't Ask Again", variant: "secondary", testID: "disk-access-never", run: () => dismissDiskAccess(true) },
              { label: "Open System Settings", variant: "primary", testID: "disk-access-open", run: openDiskAccessSettings },
            ]}
          />
        ) : (
          <Dialog
            testID="disk-access"
            title="Restart the session server?"
            body={
              "OMG has Full Disk Access, but its session server was started before it did, so macOS still asks whether OMG may access data from other apps. " +
              "Restarting the server gives it the access, and ends every program running in OMG."
            }
            icon="warning"
            width={420}
            cancel={{ label: "Not Now", testID: "disk-access-later", run: () => dismissDiskAccess(false) }}
            actions={[
              { label: "Don't Ask Again", variant: "secondary", testID: "disk-access-never", run: () => dismissDiskAccess(true) },
              { label: "Restart Server", variant: "danger", testID: "disk-access-restart", run: restartServer },
            ]}
          />
        )
      }
    </If>
  );
}
