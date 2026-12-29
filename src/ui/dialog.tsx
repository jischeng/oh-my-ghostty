// Modal surfaces: a centred dialog over a scrim (confirmations). Escape,
// Enter and the scrim cancel: the safe action is the default.
//
// Layout: the message (an icon in its tone beside the title, the body
// under it), then a footer bar under a hairline, a shade darker, with the
// actions on the right: Cancel quiet (a faint fill, a hairline and its Esc
// key), the action that ends something solid red with a white label.

import { cleanup, platform, Text, View, type JSX, type KeyEvent } from "nsh";
import { Dialog as NativeDialog } from "nsh/base";
import { Button, type ButtonVariant } from "./button";
import { Icon } from "./icon";
import type { IconName } from "./icons";
import { Keycap } from "./marks";
import { PanelFrame } from "./panel";
import { color, type ColorToken } from "./tokens";
import { glassOn, translucent } from "./glass";
import { dialogsOpen } from "../state/ui";

export interface DialogAction {
  label: string;
  variant?: ButtonVariant;
  run: () => void;
  testID?: string;
}

export function Dialog(props: {
  title: string;
  body?: string;
  icon?: IconName;
  iconTone?: ColorToken;
  /** Escape, Enter and the scrim run it. */
  cancel: DialogAction;
  actions: DialogAction[];
  width?: number;
  testID?: string;
  children?: JSX.Element;
}) {
  dialogsOpen.update((n) => n + 1);
  cleanup(() => dialogsOpen.update((n) => n - 1));
  // NSH owns the focus scope, Escape, and the backdrop. Enter remains
  // Cancel even when the user tabbed to the destructive action.
  const onKeyDown = (e: KeyEvent) => {
    if (e.key === "Enter" && !e.isComposing && !e.repeat) props.cancel.run();
  };
  const surface = (body: JSX.Element) => (
    <NativeDialog open role="alertdialog" animation="none" accessibilityLabel={props.title}
      accessibilityDescription={props.body} class="m-auto" backdropClass="bg-scrim"
      backdropStyle={glassOn() && platform.os === "macos" ? { backgroundColor: translucent(color("scrim"), 0.35) } : undefined}
      onOpenChange={e => { if (!e.open) props.cancel.run(); }}>
      {body}
    </NativeDialog>
  );
  if (glassOn() && platform.os === "macos") {
    // Liquid Glass alert (macOS 26, as Rex draws it): one rounded glass card,
    // the symbol above a left-aligned title and message, and the buttons
    // sharing the full width as capsules.
    return surface(
      <PanelFrame width={props.width ?? 300} radius={22} testID={props.testID} elevation="dialog">
        <View class="p-3.5 gap-3" captureKeys={["enter"]} onKeyDown={onKeyDown}>
          {props.icon ? <Icon name={props.icon} size={28} tone={props.iconTone ?? "status-blocked"} /> : null}
          <View class="gap-1">
            <Text role="header" class="text-[13px] font-bold text-foreground">
              {props.title}
            </Text>
            {props.body ? <Text class="text-[12px] text-fg-secondary">{props.body}</Text> : null}
            {props.children}
          </View>
          <View class="flex-row gap-2 pt-1">
            <Button testID={props.cancel.testID} label={props.cancel.label} variant={props.cancel.variant ?? "quiet"} size="lg" grow onPress={props.cancel.run} />
            {props.actions.map((a) => (
              <Button testID={a.testID} label={a.label} variant={a.variant ?? "danger"} size="lg" grow onPress={a.run} />
            ))}
          </View>
        </View>
      </PanelFrame>
    );
  }
  return surface(
    <PanelFrame width={props.width ?? 380} testID={props.testID} elevation="dialog">
      {/* The frame pads 6 pt; the footer bleeds to its edges. */}
      <View captureKeys={["enter"]} onKeyDown={onKeyDown}>
        <View class="flex-row gap-2.5 items-start px-2.5 pt-2.5 pb-3.5">
          {props.icon ? (
            <View class="pt-px">
              <Icon name={props.icon} size={17} tone={props.iconTone ?? "status-blocked"} />
            </View>
          ) : null}
          <View class="flex-1 gap-1">
            <Text role="header" class="text-[14px] font-semibold text-foreground">
              {props.title}
            </Text>
            {props.body ? <Text class="text-[12.5px] leading-[18px] text-fg-secondary">{props.body}</Text> : null}
            {props.children}
          </View>
        </View>
        <View class="-mx-1.5 -mb-1.5 px-3 py-2.5 flex-row justify-end items-center gap-2 border-t border-panel-separator bg-dialog-footer">
          <Button
            testID={props.cancel.testID}
            label={props.cancel.label}
            variant={props.cancel.variant ?? "quiet"}
            size="dialog"
            onPress={props.cancel.run}
            trailing={<Keycap label="Esc" muted />}
          />
          {props.actions.map((a) => (
            <Button testID={a.testID} label={a.label} variant={a.variant ?? "danger"} size="dialog" onPress={a.run} />
          ))}
        </View>
      </View>
    </PanelFrame>
  );
}
