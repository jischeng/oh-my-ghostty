// Settings (⌘,): a window of its own, 740 × 570 as Rex's, Rex's layout: a 214 pt
// sidebar (search, then the categories) and the
// detail area (back/forward, the page title, 560 pt of grouped cards).
// Only settings this app honors are shown.

import { cleanup, computed, effect, platform, Scroll, signal, Text, untracked, View, type ScrollRef } from "nsh";
import { TitleBar } from "nsh/base";
import { Window, type WindowRef } from "nsh/desktop";
import { ownWindowControls, settingsOpen, settingsPage } from "../state/ui";
import { AppIcon, color, glassBackdrop, glassOn, sidebarBevel, glassSurface, IconButton, NavPill, SearchField, secondaryWindowMaterial, WindowControls, type IconName } from "../ui";
import { InterfacePage, PanesPage, TabsPage } from "./InterfacePages";
import { InspectorPage } from "./InspectorPage";
import { ThemesPage } from "./ThemesPage";
import { AdvancedFontPage, TerminalPage } from "./TerminalPage";
import { ShortcutsPage, shortcutsMenu } from "./ShortcutsPage";
import { NotificationsPage, StatusPage } from "./NotificationsPages";
import { DeveloperPage } from "./DeveloperPage";
import { builtins, enabled } from "../extensions/builtins";
import { PluginPage, PluginsPage } from "./PluginsPage";
import { pluginName } from "../state/plugins";
import { GeneralPage } from "./GeneralPage";
import { RemoteHostsPage } from "./RemoteHostsPage";
import { ForwardSection } from "./ForwardSection";

type Tone = Parameters<typeof AppIcon>[0]["tone"];

interface PageDef {
  id: string;
  title: string;
  icon: IconName;
  tone: Tone;
  /** Shown in the sidebar (sub-pages keep their parent selected). */
  parent?: string;
  keywords?: string;
}

export const PAGES: PageDef[] = [
  { id: "general", title: "General", icon: "gear", tone: "general", keywords: "update version check install automatic about github nsh app icon dock status agent activity" },
  { id: "interface", title: "Interface", icon: "window", tone: "interface", keywords: "appearance color scheme toolbar panes animation" },
  { id: "tabs", title: "Tabs", icon: "window", tone: "interface", parent: "interface", keywords: "tab icons fill numbers" },
  { id: "inspector", title: "Right Sidebar", icon: "window", tone: "interface", parent: "interface", keywords: "inspector panels order shortcuts git quota files" },
  { id: "panes", title: "Panes", icon: "window", tone: "interface", parent: "interface", keywords: "padding fade focus follows mouse closing" },
  { id: "themes", title: "Themes", icon: "palette", tone: "themes", keywords: "color theme dark light tint" },
  { id: "terminal", title: "Terminal", icon: "terminal", tone: "terminal", keywords: "font cursor blink thickness rounded smooth force contrast palette bold option alt keyboard scrolling selection links" },
  { id: "terminal:font", title: "Advanced Font Settings", icon: "terminal", tone: "terminal", parent: "terminal", keywords: "character spacing fallback fonts" },
  { id: "shortcuts", title: "Shortcuts", icon: "command", tone: "shortcuts", keywords: "keys keybinding record" },
  { id: "notifications", title: "Notifications", icon: "bell", tone: "notifications", keywords: "activity sounds status working blocked error done" },
  { id: "status:working", title: "Working", icon: "bell", tone: "notifications", parent: "notifications" },
  { id: "status:blocked", title: "Blocked", icon: "bell", tone: "notifications", parent: "notifications" },
  { id: "status:error", title: "Error", icon: "bell", tone: "notifications", parent: "notifications" },
  { id: "status:done", title: "Done", icon: "bell", tone: "notifications", parent: "notifications" },
  { id: "plugins", title: "Plugins", icon: "plug", tone: "plugins", keywords: "rex lua plugin marketplace actions extensions install diffdeck linear jira homemade" },
  ...builtins.filter(ext => ext.preferences).map(({id, title}) =>
    ({ id, title, icon: "plug", tone: "plugins", parent: "plugins" } as const)),
  { id: "remote-hosts", title: "Remote Hosts", icon: "globe", tone: "remote", keywords: "server servers host hosts remote ssh omgd aliases favorites pair pairing revoke unpair address" },
  { id: "developer", title: "Developer", icon: "hammer", tone: "developer", keywords: "diagnostics debug version fps performance frame rate" },
];

const GROUPS = [["general"], ["interface", "themes"], ["terminal", "shortcuts", "notifications"], ["plugins", "remote-hosts", "developer"]];

/** A page by its id; `plugin:<id>` is a plugin's own, under Plugins. */
function pageOf(id: string): PageDef | undefined {
  if (id.startsWith("plugin:")) return { id, title: pluginName(id.slice(7)), icon: "plug", tone: "plugins", parent: "plugins" };
  return PAGES.find((p) => p.id === id);
}

/** Back/forward history of the pages visited. */
const history = signal<string[]>([]);
const forward = signal<string[]>([]);

export function goTo(page: string) {
  if (page === settingsPage()) return;
  history.update((h) => [...h, settingsPage()]);
  forward.set([]);
  settingsPage.set(page);
}

function back() {
  const h = history();
  if (h.length === 0) return;
  forward.update((f) => [settingsPage(), ...f]);
  settingsPage.set(h[h.length - 1]);
  history.set(h.slice(0, -1));
}

function fwd() {
  const f = forward();
  if (f.length === 0) return;
  history.update((h) => [...h, settingsPage()]);
  settingsPage.set(f[0]);
  forward.set(f.slice(1));
}

function SidebarRow(props: { page: PageDef }) {
  const selected = () => {
    const cur = pageOf(settingsPage());
    return settingsPage() === props.page.id || cur?.parent === props.page.id;
  };
  return (
    <View
      testID={`settings-nav-${props.page.id}`}
      role="tab"
      accessibilityLabel={props.page.title}
      accessibilityState={{ selected: selected() }}
      class={`h-8 flex-row items-center gap-2 px-1.5 rounded-[10px] ${
        selected() ? "bg-sidebar-accent" : glassOn() ? "hover:bg-glass-hover" : "hover:bg-tab-hover"
      }`}
      style={selected() ? { borderWidth: 1, borderColor: color("border") } : { borderWidth: 1, borderColor: "transparent" }}
      onPress={() => goTo(props.page.id)}
    >
      <AppIcon icon={props.page.icon} tone={props.page.tone} />
      <Text class={`text-[13px] text-foreground ${selected() ? "font-semibold" : ""}`}>{props.page.title}</Text>
    </View>
  );
}

/** Whether the Settings window is the active one. */
const settingsWindow = signal<WindowRef | null>(null);
const focused = computed(() => settingsWindow()?.state()?.focused ?? true);
const settingsMaximized = computed(() => settingsWindow()?.state()?.mode === "maximized");

function Sidebar() {
  const query = signal("");
  const matches = computed(() => {
    const q = query().trim().toLowerCase();
    if (!q) return null;
    return PAGES.filter(p => !builtins.some(ext => ext.id === p.id && !enabled(ext))).filter((p) => `${p.title} ${p.keywords ?? ""}`.toLowerCase().includes(q));
  });
  return (
    <View
      class={`w-[214px] px-2 gap-3.5 ${glassOn() ? "" : "bg-sidebar"}`}
      // Off macOS (no traffic lights above it) the search field's middle is
      // the back/forward pill's, 26 pt down the 52 pt title bar, and it sits
      // as far from the window's left edge as from its top: 12 pt.
      style={{
        paddingTop: platform.os === "macos" ? 52 : 12,
        borderRightWidth: 1,
        borderRightColor: sidebarBevel().inner,
        ...(glassOn() ? glassSurface(color("sidebar"), 0.72, focused()) : {}),
      }}
    >
      <View class="mx-1">
        <SearchField variant="sidebar" placeholder="Search Settings" value={query()} onChange={(v) => query.set(v)} testID="settings-search" />
      </View>
      <If
        when={matches()}
        else={
          <View class="gap-3">
            {GROUPS.map((g) => (
              <View class="gap-0">
                {g.map((id) => (
                  <SidebarRow page={PAGES.find((p) => p.id === id)!} />
                ))}
              </View>
            ))}
          </View>
        }
      >
        {(list) => (
          <View>
            {list().length === 0 ? <Text class="text-[12px] text-fg-muted px-2">No Results</Text> : null}
            {list().map((p) => (
              <SidebarRow page={p} />
            ))}
          </View>
        )}
      </If>
    </View>
  );
}

function Preferences(props: { ext: (typeof builtins)[number] }) {
  return props.ext.preferences!();
}

function Page() {
  const id = () => settingsPage();
  return (
    <>
      {id() === "general" ? <GeneralPage /> : null}
      {id() === "interface" ? <InterfacePage /> : null}
      {id() === "tabs" ? <TabsPage /> : null}
      {id() === "inspector" ? <InspectorPage /> : null}
      {id() === "panes" ? <PanesPage /> : null}
      {id() === "themes" ? <ThemesPage /> : null}
      {id() === "terminal" ? <TerminalPage /> : null}
      {id() === "terminal:font" ? <AdvancedFontPage /> : null}
      {id() === "shortcuts" ? <ShortcutsPage /> : null}
      {id() === "notifications" ? <NotificationsPage /> : null}
      {id().startsWith("status:") ? <StatusPage kind={id().slice(7) as any} /> : null}
      {id() === "plugins" ? <PluginsPage /> : null}
      {builtins.filter(ext => ext.preferences).map(ext => (
        <If when={id() === ext.id}>{() => enabled(ext) ? <Preferences ext={ext} /> : <PluginsPage />}</If>
      ))}
      {id().startsWith("plugin:") ? <PluginPage id={id().slice(7)} /> : null}
      {id() === "remote-hosts" ? <><ForwardSection /><RemoteHostsPage /></> : null}
      {id() === "developer" ? <DeveloperPage /> : null}
    </>
  );
}

/** The detail's title bar: back/forward, the page title and, on
 * Shortcuts, the Configuration menu (TitleBar keeps clear of the
 * window controls itself). */
function DetailTitleBar(props: { title: string }) {
  return (
    <TitleBar class="h-[52px]">
      <View class="flex-1 h-full flex-row items-center gap-3 pl-2.5 pr-2">
        <NavPill canBack={history().length > 0} canForward={forward().length > 0} onBack={back} onForward={fwd} />
        <Text role="header" class="flex-1 text-[15px] font-bold text-foreground">
          {props.title}
        </Text>
        {settingsPage() === "shortcuts" ? (
          <IconButton variant="toolbar" icon="dots" label="Configuration" testID="shortcuts-menu" onPress={() => void shortcutsMenu()} />
        ) : null}
      </View>
      {ownWindowControls ? <WindowControls class="self-start" maximized={settingsMaximized()} height={32} /> : null}
    </TitleBar>
  );
}

/** Keeps the window whole on its display: centred over the main window,
 * it would hang off the screen when the main window is short or near an
 * edge, so it is moved (and shortened if need be) inside the display's
 * usable area. */
function fitOnScreen(w: WindowRef) {
  const st = w.state();
  const area = st?.display?.visibleBounds;
  if (!st || !area) return;
  const margin = 12;
  const b = st.bounds;
  const width = Math.min(b.size.width, area.size.width - margin * 2);
  const height = Math.min(b.size.height, area.size.height - margin * 2);
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
  const x = clamp(b.origin.x, area.origin.x + margin, area.origin.x + area.size.width - width - margin);
  const y = clamp(b.origin.y, area.origin.y + margin, area.origin.y + area.size.height - height - margin);
  if (x !== b.origin.x || y !== b.origin.y || width !== b.size.width || height !== b.size.height) {
    w.setBounds({ origin: { x, y }, size: { width, height } });
  }
}

export function SettingsWindow() {
  let win: WindowRef | undefined;
  // Each page opens at its top: the detail is one scroll view for every
  // page, which would otherwise keep the last page's offset.
  let scroll: ScrollRef | undefined;
  effect(() => {
    settingsPage();
    untracked(() => scroll?.scrollTo({ y: 0, animated: false }));
  });
  // Once it has opened (and the platform has placed it), keep it on screen.
  effect(() => {
    if (!settingsOpen()) return;
    const t = setTimeout(() => win && fitOnScreen(win), 50);
    cleanup(() => clearTimeout(t));
  });
  const title = () => pageOf(settingsPage())?.title ?? "Settings";
  return (
    <Window
      id="settings"
      open={settingsOpen()}
      ref={(r) => {
        win = r;
        settingsWindow.set(r);
      }}
      onOpenChange={(e) => settingsOpen.set(e.open)}
      title={`Settings - ${title()}`}
      // macOS keeps its traffic lights in a hidden title bar; elsewhere the
      // window is frameless and draws its own buttons (32 pt, as the main
      // window's), since the system's grow to the bar's full 52 pt.
      titleBar={ownWindowControls ? undefined : { style: "hidden", height: 52 }}
      frame={ownWindowControls ? "none" : undefined}
      // Over the middle of the main window, sized to fit beside it.
      parent="main"
      defaultPosition="parentCenter"
      // Rex's: 740 × 570 pt (its sidebar 214).
      defaultSize={{ width: 740, height: 570 }}
      minSize={{ width: 640, height: 440 }}
      transparent={secondaryWindowMaterial().transparent}
      backdrop={secondaryWindowMaterial().backdrop}
      closeOnEscape
    >
      <View class="flex-1 flex-row" macos={{ backdrop: glassOn() ? glassBackdrop() : undefined }} testID="settings-window">
        <Sidebar />
        <View
          class={`flex-1 ${glassOn() ? "" : "bg-settings-detail"}`}
          style={{
            borderLeftWidth: 1,
            borderLeftColor: sidebarBevel().outer,
            ...(glassOn() ? glassSurface(color("settings-detail"), 0.88, focused()) : {}),
          }}
        >
          <DetailTitleBar title={title()} />
          <Scroll class="flex-1" testID="settings-scroll" ref={(r) => (scroll = r)}>
            <View class="self-center w-full max-w-[600px] px-5 pt-3 pb-8">
              <Page />
            </View>
          </Scroll>
        </View>
      </View>
    </Window>
  );
}
