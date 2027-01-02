// Settings (⌘,): a window of its own, 740 × 570 as Rex's, Rex's layout: a 214 pt
// sidebar (search, then the categories and a collapsible Extensions section)
// and the detail area (back/forward, the page title, 560 pt of grouped cards).
// Only settings this app honors are shown.

import { cleanup, computed, effect, platform, Scroll, signal, Storage, Text, untracked, View, type ScrollRef } from "nsh";
import { TitleBar } from "nsh/base";
import { Window, type WindowRef } from "nsh/desktop";
import { Nex } from "nex-native";
import { mainWindow, ownWindowControls, settingsOpen, settingsPage } from "../state/ui";
import { t } from "../state/i18n";
import { AppIcon, color, colorTransition, glassBackdrop, glassOn, Icon, sidebarBevel, glassSurface, IconButton, NavPill, SearchField, secondaryWindowMaterial, WindowControls, type IconName } from "../ui";
import { InterfacePage, PanesPage, TabsPage } from "./InterfacePages";
import { ThemesPage } from "./ThemesPage";
import { AdvancedFontPage, TerminalPage } from "./TerminalPage";
import { ShortcutsPage, shortcutsMenu } from "./ShortcutsPage";
import { NotificationsPage, StatusPage } from "./NotificationsPages";
import { DeveloperPage } from "./DeveloperPage";
import { extensionById, extensionIcon, extensionPreferencePages, isExtensionEnabled } from "../extensions/registry";
import { PluginPage, PluginsPage } from "./PluginsPage";
import { catalogPlugin } from "../state/plugin-catalog";
import { pluginName, pluginState } from "../state/plugins";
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

interface ExtensionNavItem {
  id: string;
  pageId: string;
  title: string;
  icon: IconName;
  keywords?: string;
  description?: string;
}

export const PAGES: PageDef[] = [
  { id: "general", get title() { return t("settings.nav.general"); }, icon: "gear", tone: "general", keywords: "general update version check install automatic about github nsh app icon dock status agent activity language locale chinese english 通用 语言 中文 英文 更新 图标 关于" },
  { id: "interface", get title() { return t("settings.nav.interface"); }, icon: "window", tone: "interface", keywords: "interface appearance color scheme toolbar panes animation 界面 外观 配色 工具栏 窗格 动画" },
  { id: "tabs", get title() { return t("settings.nav.tabs"); }, icon: "window", tone: "interface", parent: "interface", keywords: "tabs tab icons agent logos theme omg classic pane layout stacked split fill numbers 标签页 图标 编号" },
  { id: "panes", get title() { return t("settings.nav.panes"); }, icon: "window", tone: "interface", parent: "interface", keywords: "panes padding fade focus follows mouse closing 窗格 内边距 焦点 关闭" },
  { id: "themes", get title() { return t("settings.nav.themes"); }, icon: "palette", tone: "themes", keywords: "themes color theme dark light tint 主题 深色 浅色 配色" },
  { id: "terminal", get title() { return t("settings.nav.terminal"); }, icon: "terminal", tone: "terminal", keywords: "terminal font cursor blink thickness rounded smooth force contrast palette bold option alt keyboard scrolling selection links 终端 字体 光标 滚屏 链接" },
  { id: "terminal:font", get title() { return t("settings.nav.terminalFont"); }, icon: "terminal", tone: "terminal", parent: "terminal", keywords: "advanced font character spacing fallback fonts 高级字体 字符间距 回退字体" },
  { id: "shortcuts", get title() { return t("settings.nav.shortcuts"); }, icon: "command", tone: "shortcuts", keywords: "shortcuts keys keybinding record right sidebar inspector switch panels number modifier option 快捷键 键位" },
  { id: "notifications", get title() { return t("settings.nav.notifications"); }, icon: "bell", tone: "notifications", keywords: "notifications activity sounds status working blocked error done 通知 提示音 活动 状态" },
  { id: "status:working", get title() { return t("settings.nav.statusWorking"); }, icon: "bell", tone: "notifications", parent: "notifications", keywords: "working 运行中" },
  { id: "status:blocked", get title() { return t("settings.nav.statusBlocked"); }, icon: "bell", tone: "notifications", parent: "notifications", keywords: "blocked 待确认" },
  { id: "status:error", get title() { return t("settings.nav.statusError"); }, icon: "bell", tone: "notifications", parent: "notifications", keywords: "error 错误" },
  { id: "status:done", get title() { return t("settings.nav.statusDone"); }, icon: "bell", tone: "notifications", parent: "notifications", keywords: "done 已完成" },
  { id: "plugins", get title() { return t("settings.nav.plugins"); }, icon: "plug", tone: "plugins", keywords: "plugins rex lua plugin marketplace actions extensions install diffdeck linear jira homemade 插件 扩展" },
  { id: "remote-hosts", get title() { return t("settings.nav.remoteHosts"); }, icon: "globe", tone: "remote", keywords: "remote hosts server servers host ssh omgd aliases favorites pair pairing revoke unpair address port forward 远程主机 端口转发" },
  { id: "developer", get title() { return t("settings.nav.developer"); }, icon: "hammer", tone: "developer", keywords: "developer diagnostics debug version fps performance frame rate 开发者 诊断 调试 帧率" },
];

const GROUPS = [["general"], ["interface", "themes"], ["terminal", "shortcuts", "notifications"], ["plugins", "remote-hosts", "developer"]];

const EXTENSIONS_EXPANDED_KEY = "nex.settings.extensionsExpanded.v1";
const extensionsExpanded = signal(true);
let extensionsExpandedLoaded = false;
let extensionsExpandedTouched = false;

function loadExtensionsExpanded() {
  if (extensionsExpandedLoaded) return;
  extensionsExpandedLoaded = true;
  void Storage.getItem(EXTENSIONS_EXPANDED_KEY)
    .then((raw) => {
      if (extensionsExpandedTouched) return;
      if (raw === "false" || raw === "0") extensionsExpanded.set(false);
      else if (raw === "true" || raw === "1") extensionsExpanded.set(true);
    })
    .catch(() => {});
}

function toggleExtensionsExpanded() {
  extensionsExpandedTouched = true;
  const next = !extensionsExpanded();
  extensionsExpanded.set(next);
  Storage.setItem(EXTENSIONS_EXPANDED_KEY, next ? "true" : "false").catch(() => {});
}

/** Reactive navigation items for the collapsible Extensions sidebar section:
 * enabled native/runtime extensions with preferences, followed by enabled
 * Rex Lua plugins that have setup fields. */
const extensionNavItems = computed<ExtensionNavItem[]>(() => {
  const nativeItems: ExtensionNavItem[] = extensionPreferencePages().map((page) => ({
    id: page.id,
    pageId: page.id,
    title: page.title,
    icon: page.icon,
    keywords: page.keywords,
    description: page.description,
  }));
  const luaItems: ExtensionNavItem[] = (pluginState()?.plugins ?? [])
    .filter((p) => p.enabled && !p.byInit && (catalogPlugin(p.id)?.fields.length ?? 0) > 0)
    .map((p) => ({
      id: `plugin-${p.id}`,
      pageId: `plugin:${p.id}`,
      title: pluginName(p.id),
      icon: "plug",
      description: catalogPlugin(p.id)?.description,
    }));
  return [...nativeItems, ...luaItems];
});

/** A page by its id; enabled extensions and configurable Lua plugins live in
 * the Extensions section rather than under Plugins. */
function pageOf(id: string): PageDef | undefined {
  const core = PAGES.find((p) => p.id === id);
  if (core) return core;
  const ext = extensionById(id);
  if (ext?.preferences) {
    if (isExtensionEnabled(ext)) {
      return { id: ext.id, title: ext.title, icon: extensionIcon(ext), tone: "plugins" };
    }
    return { id: ext.id, title: t("settings.nav.plugins"), icon: "plug", tone: "plugins", parent: "plugins" };
  }
  if (id.startsWith("plugin:")) {
    const inExtensions = extensionNavItems().some((item) => item.pageId === id);
    return {
      id,
      title: pluginName(id.slice(7)),
      icon: "plug",
      tone: "plugins",
      parent: inExtensions ? undefined : "plugins",
    };
  }
  return undefined;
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
      class={`h-8 flex-row items-center gap-2 px-1.5 rounded-[8px] ${
        selected() ? "bg-sidebar-accent" : glassOn() ? "hover:bg-glass-hover" : "hover:bg-tab-hover"
      }`}
      style={colorTransition()}
      onPress={() => goTo(props.page.id)}
    >
      <AppIcon icon={props.page.icon} tone={props.page.tone} />
      <Text class={`flex-1 min-w-0 line-clamp-1 text-[13px] text-foreground ${selected() ? "font-semibold" : ""}`}>{props.page.title}</Text>
    </View>
  );
}

function ExtensionSidebarRow(props: { item: ExtensionNavItem }) {
  const selected = () => settingsPage() === props.item.pageId;
  return (
    <View
      testID={`settings-nav-ext-${props.item.id}`}
      role="tab"
      accessibilityLabel={props.item.title}
      accessibilityState={{ selected: selected() }}
      class={`h-8 flex-row items-center gap-2 px-1.5 rounded-[8px] ${
        selected() ? "bg-sidebar-accent" : glassOn() ? "hover:bg-glass-hover" : "hover:bg-tab-hover"
      }`}
      style={colorTransition()}
      onPress={() => goTo(props.item.pageId)}
    >
      <View class="w-5 h-5 items-center justify-center shrink-0">
        <Icon name={props.item.icon} size={16} tone={selected() ? "foreground" : "fg-secondary"} />
      </View>
      <Text class={`flex-1 min-w-0 line-clamp-1 text-[13px] text-foreground ${selected() ? "font-semibold" : ""}`}>{props.item.title}</Text>
    </View>
  );
}

type SearchMatch =
  | { kind: "core"; page: PageDef }
  | { kind: "ext"; item: ExtensionNavItem };

/** Whether the Settings window is the active one. */
const settingsWindow = signal<WindowRef | null>(null);
const focused = computed(() => settingsWindow()?.state()?.focused ?? true);
const settingsMaximized = computed(() => settingsWindow()?.state()?.mode === "maximized");

function Sidebar() {
  const query = signal("");
  const activeInExtensions = computed(() => extensionNavItems().some((item) => item.pageId === settingsPage()));
  const matches = computed<SearchMatch[] | null>(() => {
    const q = query().trim().toLowerCase();
    if (!q) return null;
    const coreMatches: SearchMatch[] = PAGES
      .filter((p) => `${p.title} ${p.keywords ?? ""}`.toLowerCase().includes(q))
      .map((page) => ({ kind: "core", page }));
    const extMatches: SearchMatch[] = extensionNavItems()
      .filter((item) => `${item.title} ${item.keywords ?? ""} ${item.description ?? ""}`.toLowerCase().includes(q))
      .map((item) => ({ kind: "ext", item }));
    return [...coreMatches, ...extMatches];
  });
  return (
    <View
      class={`w-[214px] gap-3.5 ${glassOn() ? "" : "bg-sidebar"}`}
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
      <View class="px-3">
        <SearchField variant="sidebar" placeholder={t("settings.searchPlaceholder")} value={query()} onChange={(v) => query.set(v)} testID="settings-search" />
      </View>
      <Scroll class="flex-1 min-h-0" testID="settings-sidebar-scroll">
        <View class="px-2 pb-3">
          <If
            when={matches()}
            else={
              <View>
                <View class="gap-3">
                  {GROUPS.map((g) => (
                    <View class="gap-0">
                      {g.map((id) => (
                        <SidebarRow page={PAGES.find((p) => p.id === id)!} />
                      ))}
                    </View>
                  ))}
                </View>
                <If when={extensionNavItems().length > 0}>
                  <View testID="settings-extensions-section" class="mt-3 pt-2.5 border-t border-separator/50 gap-0.5">
                    <View
                      testID="settings-extensions-toggle"
                      role="button"
                      accessibilityLabel={t("settings.extensions")}
                      accessibilityState={{ expanded: extensionsExpanded() }}
                      class={`group px-2 h-6 flex-row items-center justify-between rounded-[6px] ${
                        !extensionsExpanded() && activeInExtensions()
                          ? "bg-sidebar-accent"
                          : glassOn() ? "hover:bg-glass-hover" : "hover:bg-tab-hover"
                      }`}
                      style={colorTransition()}
                      onPress={toggleExtensionsExpanded}
                    >
                      <Text
                        class={`text-[11.5px] font-medium ${
                          !extensionsExpanded() && activeInExtensions()
                            ? "text-foreground"
                            : "text-fg-muted group-hover:text-fg-secondary"
                        }`}
                      >
                        {t("settings.extensions")}
                      </Text>
                      <View class="flex-row items-center gap-1.5">
                        {!extensionsExpanded() ? (
                          <Text
                            testID="settings-extensions-count"
                            class={`text-[11px] ${activeInExtensions() ? "text-fg-secondary" : "text-fg-muted"}`}
                            style={{ fontVariant: ["tabular-nums"] }}
                          >
                            {extensionNavItems().length}
                          </Text>
                        ) : null}
                        <Icon
                          name={extensionsExpanded() ? "chevronDown" : "chevronRight"}
                          size={12}
                          tone={!extensionsExpanded() && activeInExtensions() ? "foreground" : "fg-muted"}
                        />
                      </View>
                    </View>
                    <If when={extensionsExpanded()}>
                      <View class="gap-0">
                        {extensionNavItems().map((item) => (
                          <ExtensionSidebarRow item={item} />
                        ))}
                      </View>
                    </If>
                  </View>
                </If>
              </View>
            }
          >
            {(list) => (
              <View>
                {list().length === 0 ? <Text class="text-[12px] text-fg-muted px-2">{t("settings.noResults")}</Text> : null}
                {list().map((entry) =>
                  entry.kind === "core" ? <SidebarRow page={entry.page} /> : <ExtensionSidebarRow item={entry.item} />,
                )}
              </View>
            )}
          </If>
        </View>
      </Scroll>
    </View>
  );
}

function ExtensionPage() {
  // Resolve the render function directly so unrelated Settings updates never
  // unmount an active extension preferences view.
  const renderFn = computed(() => extensionPreferencePages().find((p) => p.id === settingsPage())?.render ?? null);
  const disabledFallback = computed(() => {
    if (renderFn()) return false;
    const ext = extensionById(settingsPage());
    return !!ext?.preferences;
  });
  return (
    <>
      {renderFn() ? renderFn()!() : null}
      {disabledFallback() ? <PluginsPage /> : null}
    </>
  );
}

function Page() {
  const id = () => settingsPage();
  return (
    <>
      {id() === "general" ? <GeneralPage /> : null}
      {id() === "interface" ? <InterfacePage /> : null}
      {id() === "tabs" ? <TabsPage /> : null}
      {id() === "panes" ? <PanesPage /> : null}
      {id() === "themes" ? <ThemesPage /> : null}
      {id() === "terminal" ? <TerminalPage /> : null}
      {id() === "terminal:font" ? <AdvancedFontPage /> : null}
      {id() === "shortcuts" ? <ShortcutsPage /> : null}
      {id() === "notifications" ? <NotificationsPage /> : null}
      {id().startsWith("status:") ? <StatusPage kind={id().slice(7) as any} /> : null}
      {id() === "plugins" ? <PluginsPage /> : null}
      <ExtensionPage />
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
          <IconButton variant="toolbar" icon="dots" label={t("settings.configuration")} testID="shortcuts-menu" onPress={() => void shortcutsMenu()} />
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
  loadExtensionsExpanded();
  let win: WindowRef | undefined;
  // Each page opens at its top: the detail is one scroll view for every
  // page, which would otherwise keep the last page's offset.
  let scroll: ScrollRef | undefined;
  effect(() => {
    settingsPage();
    untracked(() => scroll?.scrollTo({ y: 0, animated: false }));
  });
  const applyMacAuxiliaryBehavior = () => {
    if (platform.os !== "macos") return;
    void Nex.configureAuxiliaryWindow?.("Settings").catch(() => {});
  };
  // Snapshot whether the main window is in macOS Full Screen at the moment
  // Settings opens. Using `workspaces="all"` solely for initial presentation
  // over a Full Screen Space lets AppKit include `FullScreenAuxiliary` before
  // `makeKeyAndOrderFront:` (preventing a Space jump or new Full Screen Space);
  // `configureAuxiliaryWindow` immediately refines it to
  // `MoveToActiveSpace | FullScreenAuxiliary` so Settings never bleeds onto
  // other Spaces.
  let openInFullScreen = false;
  let lastOpenState = false;
  const workspacesForOpen = (): "all" | "current" => {
    const open = settingsOpen();
    if (open !== lastOpenState) {
      lastOpenState = open;
      openInFullScreen =
        open &&
        platform.os === "macos" &&
        untracked(() => mainWindow()?.state()?.mode === "fullScreen");
    }
    return openInFullScreen ? "all" : "current";
  };
  // Configure macOS auxiliary window flags once the native NSWindow exists and
  // keep the window whole on its display once placed.
  effect(() => {
    if (!settingsOpen()) return;
    settingsWindow()?.state();
    applyMacAuxiliaryBehavior();
    const t = setTimeout(() => {
      applyMacAuxiliaryBehavior();
      if (win) fitOnScreen(win);
    }, 50);
    cleanup(() => clearTimeout(t));
  });
  const title = () => pageOf(settingsPage())?.title ?? t("settings.title");
  return (
    <Window
      id="settings"
      open={settingsOpen()}
      ref={(r) => {
        win = r;
        settingsWindow.set(r);
      }}
      onOpenChange={(e) => settingsOpen.set(e.open)}
      title={t("settings.windowTitle", { page: title() })}
      // macOS keeps its traffic lights in a hidden title bar; elsewhere the
      // window is frameless and draws its own buttons (32 pt, as the main
      // window's), since the system's grow to the bar's full 52 pt.
      titleBar={ownWindowControls ? undefined : { style: "hidden", height: 52 }}
      frame={ownWindowControls ? "none" : undefined}
      // Over the middle of the main window, sized to fit beside it.
      parent="main"
      defaultPosition="parentCenter"
      // Rex's: 740 × 570 pt (its sidebar 214). Never fullscreenable/maximizable
      // so macOS never spawns a dedicated Full Screen Space for Settings.
      defaultSize={{ width: 740, height: 570 }}
      minSize={{ width: 640, height: 440 }}
      maximizable={false}
      workspaces={workspacesForOpen()}
      transparent={secondaryWindowMaterial().transparent}
      backdrop={secondaryWindowMaterial().backdrop}
      closeOnEscape
    >
      <View class="flex-1 flex-row antialiased" macos={{ backdrop: glassOn() ? glassBackdrop() : undefined }} testID="settings-window">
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
