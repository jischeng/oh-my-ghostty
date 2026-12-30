// First-run onboarding: Rex's "Get Started with Rex" pages (spec 132–137)
// over the pane area of the main window while `settings().onboarded` is
// false. Rex's steps are Welcome, Appearance, Integrations & Permissions,
// Migration and Finish; this app has no system permissions to grant and no
// agent config to migrate, so its steps are Welcome, Appearance (the
// settings this app honours), Keyboard (the keymap, and the bindings it
// gives on this platform) and
// Finish. "Start Using Rex" and "Skip for now" set `onboarded`.

import { batch, Scroll, signal, Storage, Text, View, type JSX } from "nsh";
import { appearance } from "../state/appearance";
import { commandsById, KEYMAPS, keysOf, openSettings, SUPER_KEYS } from "../state/commands";
import { setSetting, settings, type AnimationStyle, type ColorScheme, type PaneStyle } from "../state/settings";
import { t } from "../state/i18n";
import { builtInThemes } from "../state/themes";
import { onboardingLeaving } from "../state/ui";
import {
  AnimationArt,
  BackButton,
  Button,
  CardRule,
  duration,
  HeroIcon,
  Icon,
  KeyCombo,
  motion,
  PaneStyleArt,
  Row,
  Segmented,
  SchemeArt,
  StepButton,
  StepCard,
  ThemeArt,
  Tile,
  TileCaption,
  type HeroTone,
  type IconName,
  WheelScroll,
} from "../ui";

type Step = "welcome" | "appearance" | "keyboard" | "finish";
const ORDER: Step[] = ["welcome", "appearance", "keyboard", "finish"];

/** How far a step slides as it leaves and the next arrives. */
const SLIDE = 24;

// ---------------------------------------------------------------- layout

function Hero(props: { tone: HeroTone; size?: number; complete?: boolean; title: string; large?: boolean; subtitle: string }) {
  return (
    <View class="items-center">
      <HeroIcon tone={props.tone} size={props.size} complete={props.complete} />
      <Text role="header" class={`mt-5 text-center font-bold text-foreground ${props.large ? "text-[32px]" : "text-[26px]"}`}>
        {props.title}
      </Text>
      <Text class="mt-3 max-w-[440px] text-center text-[15px] text-fg-muted">{props.subtitle}</Text>
    </View>
  );
}

/** Back (←) and Continue →, 24 pt under the card. */
function Nav(props: { onBack: () => void; onNext: () => void }) {
  return (
    <View class="flex-row items-center gap-2.5 mt-6">
      <BackButton onPress={props.onBack} />
      <StepButton label={t("common.continue")} arrow onPress={props.onNext} />
    </View>
  );
}

// ----------------------------------------------------------------- steps

function Welcome(props: { next: () => void; skip: () => void }) {
  return (
    <View class="items-center">
      <Hero
        tone="brand"
        size={140}
        large
        title={t("onboarding.header")}
        subtitle={t("onboarding.welcomeSubtitle")}
      />
      <View class="mt-6">
        <StepButton label={t("common.continue")} arrow size="lg" onPress={props.next} />
      </View>
      <View class="mt-5">
        <Button variant="link" label={t("onboarding.skipForNow")} onPress={props.skip} />
      </View>
    </View>
  );
}

function Appearance(props: { back: () => void; next: () => void }) {
  const s = settings;
  const mode = () => appearance();
  const themeKey = () => (mode() === "dark" ? "darkTheme" : "lightTheme");
  const current = () => s()[themeKey()];
  const defaultTheme = () => builtInThemes.find((t_) => t_.id === (mode() === "dark" ? "merino-dark" : "merino-light"))!;
  const others = () => builtInThemes.filter((t_) => t_.appearance === mode() && t_.id !== defaultTheme().id);
  const scheme = (c: ColorScheme) => (c === "auto" ? t("settings.interface.schemeAuto") : c === "light" ? t("settings.interface.schemeLight") : t("settings.interface.schemeDark"));

  return (
    <View class="items-center">
      <Hero tone="appearance" title={t("onboarding.appearanceTitle")} subtitle={t("onboarding.appearanceSubtitle")} />
      <StepCard width={479} class="mt-5 gap-[18px]">
        <View class="flex-row gap-3">
          <View class="gap-2">
            <TileCaption text={t("settings.interface.colorScheme")} />
            <View class="flex-row gap-2">
              {(["auto", "light", "dark"] as ColorScheme[]).map((c) => (
                <Tile width={70} height={62} selected={s().colorScheme === c} label={scheme(c)} onPress={() => setSetting("colorScheme", c)}>
                  <SchemeArt scheme={c} />
                </Tile>
              ))}
            </View>
          </View>
          <CardRule vertical />
          <View class="gap-2">
            <TileCaption text={t("settings.interface.paneStyle")} />
            <View class="flex-row gap-2">
              {(["comfortable", "compact"] as PaneStyle[]).map((p) => (
                <Tile width={70} height={62} selected={s().paneStyle === p} label={p === "compact" ? t("settings.interface.compact") : t("settings.interface.comfortable")} onPress={() => setSetting("paneStyle", p)}>
                  <PaneStyleArt style={p} />
                </Tile>
              ))}
            </View>
          </View>
        </View>
        <CardRule />
        <View class="gap-2">
          <TileCaption text={t("settings.interface.animation")} />
          <View class="flex-row gap-2">
            {(["snappy", "natural", "off"] as AnimationStyle[]).map((a) => (
              <Tile
                width={131}
                height={62}
                selected={s().animationStyle === a}
                label={a === "snappy" ? t("settings.interface.snappy") : a === "natural" ? t("settings.interface.natural") : t("common.off")}
                onPress={() => setSetting("animationStyle", a)}
              >
                <AnimationArt style={a} />
              </Tile>
            ))}
          </View>
        </View>
        <CardRule />
        <View class="flex-row gap-3">
          <View class="gap-2">
            <TileCaption text={t("onboarding.defaultTheme")} />
            <Tile width={112} height={62} selected={current() === defaultTheme().id} label={defaultTheme().name} onPress={() => setSetting(themeKey(), defaultTheme().id)}>
              <ThemeArt theme={defaultTheme()} />
            </Tile>
          </View>
          <CardRule vertical />
          <View class="flex-1 gap-2 overflow-hidden">
            <TileCaption text={t("onboarding.builtInThemes")} />
            <WheelScroll testID="onboarding-themes" contentClass="gap-2">
              {others().map((theme) => (
                <Tile width={112} height={62} selected={current() === theme.id} label={theme.name} onPress={() => setSetting(themeKey(), theme.id)}>
                  <ThemeArt theme={theme} />
                </Tile>
              ))}
            </WheelScroll>
          </View>
        </View>
      </StepCard>
      <Nav onBack={props.back} onNext={props.next} />
    </View>
  );
}

/** One command and its first keystroke on this platform (with the
 * person's override), or "Not assigned". The key as it is pressed: with
 * Omarchy's Super set to Option, Option is what the keycap says. */
function KeyRow(props: { id: string; label: string; first?: boolean; inset?: number }) {
  const keys = () => {
    const c = commandsById.get(props.id);
    return c ? keysOf(c) : [];
  };
  return (
    <View>
      {props.first ? null : <View class="h-px bg-separator" style={{ marginLeft: props.inset ?? 0, marginRight: props.inset ?? 0 }} />}
      <View class="flex-row items-center gap-3 min-h-[40px]" style={{ paddingLeft: props.inset ?? 0, paddingRight: props.inset ?? 0 }}>
        <Text class="flex-1 text-[13px] font-medium text-foreground">{props.label}</Text>
        {keys().length ? <KeyCombo keystroke={keys()[0]} /> : <Text class="text-[12px] text-fg-tertiary">{t("common.notAssigned")}</Text>}
      </View>
    </View>
  );
}

function KeyColumn(props: { title: string; icon: IconName; rows: { id: string; label: string }[] }) {
  return (
    <View class="flex-1 gap-1">
      <View class="flex-row items-center gap-1.5 mb-1">
        <Icon name={props.icon} size={13} tone="fg-muted" />
        <Text class="text-[11px] font-medium text-fg-muted">{props.title}</Text>
      </View>
      {props.rows.map((r, i) => (
        <KeyRow id={r.id} label={r.label} first={i === 0} />
      ))}
    </View>
  );
}

function Keyboard(props: { back: () => void; next: () => void }) {
  const omarchy = () => settings().keymap === "omarchy";
  return (
    <View class="items-center">
      <Hero tone="keyboard" title={t("onboarding.keyboardTitle")} subtitle={t("onboarding.keyboardSubtitle")} />
      <StepCard width={520} class="mt-5 gap-4">
        <View>
          <Row
            first
            label={t("settings.shortcuts.keymap")}
            control={
              <Segmented
                testID="onboarding-keymap"
                label={t("settings.shortcuts.keymap")}
                value={settings().keymap}
                options={KEYMAPS.map((k) => ({ value: k.id, label: k.name }))}
                onChange={(v) => setSetting("keymap", v)}
              />
            }
          />
          {omarchy() ? (
            <Row
              label={t("settings.shortcuts.superKey")}
              control={<Segmented testID="onboarding-super-key" label={t("settings.shortcuts.superKey")} value={settings().superKey} options={SUPER_KEYS} onChange={(v) => setSetting("superKey", v)} />}
            />
          ) : null}
        </View>
        <CardRule />
        <View class="flex-row gap-5">
          <KeyColumn
            title={t("onboarding.sessionsAndTabs")}
            icon="stack"
            rows={[
              { id: "session.new", label: t("onboarding.newSession") },
              { id: "session.change", label: t("onboarding.switchSession") },
              { id: "tab.new", label: t("onboarding.newTab") },
              { id: "tab.next", label: t("onboarding.nextTab") },
            ]}
          />
          <CardRule vertical />
          <KeyColumn
            title={t("onboarding.panes")}
            icon="splitRight"
            rows={[
              // Omarchy has one split, where there is room, not one a side.
              ...(omarchy()
                ? [
                    { id: "pane.splitBestFit", label: t("onboarding.splitPane") },
                    { id: "pane.close", label: t("onboarding.closePane") },
                  ]
                : [
                    { id: "pane.splitRight", label: t("onboarding.splitRight") },
                    { id: "pane.splitDown", label: t("onboarding.splitDown") },
                  ]),
              { id: "pane.focusNext", label: t("onboarding.nextPane") },
              { id: "pane.zoom", label: t("onboarding.zoomPane") },
            ]}
          />
        </View>
        <CardRule />
        <View class="items-center gap-2">
          <View class="flex-row items-center gap-2">
            <Text class="text-[12px] text-fg-muted">{t("onboarding.everythingInPalette")}</Text>
            <KeyCombo keystroke={keysOf(commandsById.get("app.commandPalette")!)[0] ?? "mod+shift+p"} />
          </View>
          <Button variant="secondary" label={t("onboarding.customizeShortcuts")} icon="keyboard" onPress={() => openSettings("shortcuts")} />
        </View>
      </StepCard>
      <Nav onBack={props.back} onNext={props.next} />
    </View>
  );
}

function Finish(props: { back: () => void; done: () => void }) {
  return (
    <View class="items-center">
      <Hero tone="brand" size={100} complete title={t("onboarding.finishTitle")} subtitle={t("onboarding.finishSubtitle")} />
      <StepCard width={400} class="mt-5 py-0 px-0">
        <KeyRow first inset={14} id="app.commandPalette" label={t("onboarding.commandPalette")} />
        <KeyRow inset={14} id="session.change" label={t("onboarding.switchSession")} />
        <KeyRow inset={14} id="pane.splitBestFit" label={t("onboarding.splitPane")} />
      </StepCard>
      <View class="mt-6">
        <StepButton label={t("onboarding.startUsing")} size="lg" onPress={props.done} />
      </View>
      <View class="mt-5">
        <Button variant="link" icon="arrowLeft" label={t("onboarding.returnToShortcuts")} onPress={props.back} />
      </View>
    </View>
  );
}

// ------------------------------------------------------------------ page

function OnboardingPage() {
  const step = signal<Step>("welcome");
  // The step's slide: where it is, and whether moving there animates.
  const pose = signal({ opacity: 1, x: 0, animate: true });
  let target: Step | null = null;

  const go = (next: Step) => {
    const d = duration(motion.sheet);
    if (d === 0) {
      step.set(next);
      return;
    }
    // A press while a step is leaving retargets it.
    const moving = target !== null;
    target = next;
    if (moving) return;
    const dir = ORDER.indexOf(next) >= ORDER.indexOf(step()) ? 1 : -1;
    pose.set({ opacity: 0, x: -dir * SLIDE, animate: true });
    setTimeout(() => {
      batch(() => {
        step.set(target!);
        pose.set({ opacity: 0, x: dir * SLIDE, animate: false });
      });
      target = null;
      setTimeout(() => pose.set({ opacity: 1, x: 0, animate: true }), 16);
    }, Math.round(d / 2));
  };

  const finish = () => {
    const d = duration(motion.sheet);
    if (d === 0) {
      setSetting("onboarded", true);
      return;
    }
    // The keyboard goes to the terminal now, not once the fade is over.
    onboardingLeaving.set(true);
    setTimeout(() => {
      setSetting("onboarded", true);
      onboardingLeaving.set(false);
    }, d);
  };

  const at = (s: Step) => step() === s;
  const half = () => Math.round(duration(motion.sheet) / 2);

  let body: JSX.Element = (
    <View
      class="items-center"
      style={{
        opacity: pose().opacity,
        transform: `translateX(${pose().x}px)`,
        transitionProperty: "opacity, transform",
        transitionDuration: pose().animate ? half() : 0,
        transitionTimingFunction: motion.easeOut,
      }}
    >
      {at("welcome") ? <Welcome next={() => go("appearance")} skip={finish} /> : null}
      {at("appearance") ? <Appearance back={() => go("welcome")} next={() => go("keyboard")} /> : null}
      {at("keyboard") ? <Keyboard back={() => go("appearance")} next={() => go("finish")} /> : null}
      {at("finish") ? <Finish back={() => go("keyboard")} done={finish} /> : null}
    </View>
  );

  return (
    <View
      testID="onboarding"
      // Shaped as the panes it covers, so picking a pane style shows at once.
      class={`absolute inset-0 bg-pane overflow-hidden ${settings().paneStyle === "compact" ? "" : "rounded-(--radius-pane) border border-pane-border"}`}
      style={{
        opacity: onboardingLeaving() ? 0 : 1,
        // A second press while it fades would take the keyboard back.
        pointerEvents: onboardingLeaving() ? "none" : "auto",
        transitionProperty: "opacity",
        transitionDuration: duration(motion.sheet),
        transitionTimingFunction: motion.easeInOut,
      }}
    >
      <View class="flex-row items-center gap-1.5 h-8 px-2.5">
        <Icon name="sparkles" size={13} tone="pane-icon-hover" />
        <Text class="text-[13px] font-semibold text-foreground">{t("onboarding.header")}</Text>
      </View>
      <Scroll class="flex-1" contentClass="grow items-center justify-center px-4 py-6">
        {body}
      </Scroll>
    </View>
  );
}

/** Rex's onboarding over the pane area while `settings().onboarded` is
 * false. Mount it as the last child of the view the panes fill: it covers
 * that view. It waits for the saved settings so it never flashes for
 * someone already onboarded, and starts at Welcome each time it opens
 * (Open Onboarding Session… sets `onboarded` back to false). */
export function Onboarding() {
  const ready = signal(false);
  // The app's `loadSettings` read the same document first; once this read
  // is answered, the saved settings are in place.
  Storage.getItem("nex.settings.v1")
    .catch(() => null)
    .finally(() => setTimeout(() => ready.set(true), 0));
  return (
    <If when={ready() && !settings().onboarded}>
      <OnboardingPage />
    </If>
  );
}
