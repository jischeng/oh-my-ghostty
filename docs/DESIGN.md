# OMG 1.0 · NSH design system

OMG uses NSH controls, shared components in `src/ui` and the semantic tokens in `theme.json`. The original Nex chrome took its measurements from Rex. Check the current tokens and the layouts below when adding controls.

## Layers

| Layer | Where | What |
|---|---|---|
| Colour tokens | `theme.json` | Semantic roles in light and dark appearances use classes such as `bg-chrome`, `text-fg-muted`, `border-pane-border`, `bg-selection-row`… At run time "Tint with theme" re-derives the chrome roles from the terminal theme (`src/state/themes.ts` `chromeTokens`). |
| Other tokens | `src/ui/tokens.ts` | `radius`, `space`, `size`, `type`, `motion`, `shadow`; `duration()` scales motion by Settings ▸ Interface ▸ Animation; `color(token)` reads a colour token. |
| Components | `src/ui/*`, exported from `src/ui/index.ts` | The shared components compose NSH primitives and `nsh/base` controls for focus, keyboard and accessibility. |
| Features | `src/workspace`, `src/overlays`, `src/settings`, … | Compose `ui` components only. A missing look becomes a `ui` variant first. |

## OMG 1.0 工作区与插件

工作区和插件用同一套 NSH 组件。先让人看清正在操作的对象、输入目标和状态，再提供路径、时间和来源。标题和操作沿同一基线，数量与比例右对齐，窄窗先压缩路径和辅助文字。用留白和层级区分区域，减少嵌套边框。选中行用 `rowFill`，键盘选择可加一条短标记。保留文件状态、远端警示和错误的语义色。

### 接入右侧面板

1. 在 [builtins.tsx](../src/extensions/builtins.tsx) 登记稳定的 `id`、启用设置、`inspector` 和命令。只在面板可见时需要的资源随渲染创建，在 NSH `cleanup` 中释放。顺序和启用状态由宿主解析，不在插件里写死数字键。
2. [InspectorHost](../src/inspector/Inspector.tsx) 负责停靠、窄窗覆盖、拖动、窗口按钮避让、切换和关闭。使用 [src/ui](../src/ui/index.ts) 导出的 [Inspector 组件](../src/ui/inspector.tsx)，避免在每个扩展里重复创建插件标签、关闭按钮和拖动条。
3. 四个右侧插件（Files、Git、Agents、Quota）统一锁定在 12 点左右对齐轨道上，采用单行 32 点无边框 `InspectorSectionHeader`（Row 1 与 Row 2 之间留 6 点呼吸间距，Row 2 与正文间保持统一 4 点留白，且 Quota 顶栏固定在 `<Scroll>` 之外）：左侧为克制的 13 点中等字重身份标题（Files 目录名、Git 分支名、Agents + 计数、Quota，不再重复 Row 1 已高亮的图标；远端 SSH 时仅以 `InspectorRemoteBadge` 提示，本地隐藏冗余 `Local` 标签，完整路径放入 tooltip）；右侧放无边框悬停圆角图标按钮（`24 × 24`、`rounded-[6px]`）、无边框 `InspectorPillSwitch`（Git `Changes | History`、Agents `Project | Host`，柔色轨道 `rgba(fg, 0.045)` + 纯净无描边选中态）与固定 24 点 `InspectorRefresh`。Quota 采用纵向 `<Scroll>` 堆叠无外框色阶卡片展示所有可用 Provider（Codex、Claude、Antigravity 自动通过只读 `agy usage --json` 刷新，并支持扩展注册外部 Provider），不可用项自动隐藏、全部不可用时展示双层 `InspectorNote`。分组使用 `InspectorHeading`，通用行用 `InspectorRow`，空态和错误用 `InspectorNote`。文件树采用官方 MIT 协议 VS Code Material Icon Theme 多彩语义文件夹与文件图标（浅色主题含对比度校准）与柔和 `rounded-[6px]` 选中态。
4. 宿主的 `InspectorHeader` 与左侧栏右下角 Tab Groups 切换器共用滑动窗口 `<LogoCapsule />`（`src/ui/logo-capsule.tsx`）：28 点无边框 `rounded-full` 柔色胶囊轨道（暗色 `rgba(fg, 0.045)` / 亮色 `rgba(fg, 0.04)`，`p-[2px]`），内置统一 `24 × 24` 圆形纯图标按钮（选中态暗色 `rgba(fg, 0.12)` / 亮色 `#ffffff` 轻阴影，未选中态静默透明并带延迟 tooltip，如 `Files (⌥2)`），候选较多时以居中窗口平滑滑动并对溢出边缘做透明度与缩放衰减，支持点击、滚轮与方向键步进；`InspectorHeader` 与 `InspectorPillSwitch` 使用 `nsh/base` 的 `Tabs` 和 `Tab`，右侧折叠开关 `InspectorIconButton` 为圆形无边框悬停几何并对齐 12 点右轨。支持拖动排序、右键调整、Tab 进入、方向键导航与键盘重排。给图标按钮提供可访问名称，完整路径通过 `tooltip()` 传入 NSH 提示组件。左侧栏 Inbox 以标签页（Tab）为粒度聚合同一标签下所有分屏的最高紧急状态（`Blocked > Error > Bell > Working > Done > Idle`），每标签最多一行、点击直达最紧急分屏、聚焦标签内任意分屏即整页已读，并保留右对齐定宽 `tabular-nums` 进度槽位。
5. 工作区可用宽度小于 600 点时，面板以磨砂浮层覆盖在终端一侧。常规宽度在 268 至 720 点间调节，默认 348 点，停靠时复用左侧栏同材质的无外框玻璃/Classic 基底。拖动热区宽 8 点，悬停或拖动时只在中央显示 2 × 32 点的 `InspectorGrip`，双击恢复默认宽度。单组件布局额外测到 220 点。
6. 通过 [只读编辑区](../src/extensions/editor.tsx) 打开文件或 Diff，绑定捕获时的目标。目标变更或扩展卸载后关闭预览。键盘操作仅在当前层生效。预览打开时暂停底层文件树的快捷键，逐次按 Esc 依次关闭命令面板、查找和预览，文件筛选保持原样。

### 焦点和验收

- 终端、快速输入、筛选框和预览各自管理输入。刷新、固定、队列和导航等辅助操作使用 `PreserveInputFocus` 保持草稿焦点。取消浮层时只恢复原窗格中仍存在的输入，执行命令后由命令决定焦点。
- 双击标签或用快捷键直接打开重命名时，Esc 直接退出。从命令面板进入子页时，Esc 先恢复搜索词和所选命令，第二次再退出。验证见[命令返回测试](../tests/palette-return.test.tsx)。
- 弹出列表通过 `PanelResults` 限制高度，`PanelItem` 负责选中标记和键盘滚入。查询和固定操作留在列表外。虚拟化的命令面板自行管理滚动位置。关闭确认使用原生 `Dialog`，Esc 和 Return 均取消，包括 Tab 移动到危险操作之后。
- 在明暗外观、520 × 320 最小窗口、分屏和多会话下检查输入、长标题、同名文件及路径、刷新和返回。用按键验证焦点，避免直接对目标输入框调用 `app.type` 掩盖焦点丢失。测试入口包括 [三插件布局](../tests/inspector.test.tsx)、[预览](../tests/inspector-preview.test.tsx)、[终端查找](../tests/terminal-find.test.tsx)、[浮层](../tests/overlay-panels.test.tsx) 和 [关闭确认](../tests/dialog-focus.test.tsx)。

## Colour roles (selection)

| Role | Default dark theme | Use |
|---|---|---|
| `chrome` | `#0c0e11` | Window ground, toolbar, gutter |
| `pane` / `pane-border` | `#0d1117` / `#2e3135` | Pane cards |
| `tab` / `tab-border` / `tab-icon` | `#1e2023` / `#424549` / `#1c1f22` | Tab and shell tile surfaces |
| `toolbar-icon` / `toolbar-pressed` | `#82878c` / `#1c1f22` | Toolbar glyphs, pressed state |
| `panel` / `panel-border` / `panel-border-outer` | `#1e2023` / `#2e3135` / `#020203` | Popover chrome (palette, switcher, activity, find) |
| `panel-field` | `#2d2f32` | Popover search field |
| `selection-row` / `shortcut` / `shortcut-selected` | `#2f81f7` / `#666a6f` / `#b2ccec` | Accent selections and their shortcut labels. Workspace rows use `rowFill` instead. |
| `card` / `separator` | `#1e2023` / `#2e3135` | Settings cards and row hairlines |
| `toggle-on` / `toggle-off` | `#2f81f7` / `#2e3135` | Switch tracks |
| `ring` / `link` | `#2f81f7` / `#3485fa` | Selection rings, focus, link buttons |
| `destructive` / `destructive-bg` | `#ff7b72` / `#2e2125` | Stop Server…, Close… |
| `status-working/blocked/error/done` | `#58a6ff` / `#d29922` / `#ff7b72` / `#3fb950` | Activity |
| `find-match` | `#f4d722` | Current find match |

## Metrics

| Surface | Measurements in points |
|---|---|
| Workspace | Toolbar 46 high, tabs 30 high with radius 8 and width up to 240 (320 with Fill), comfortable pane inset 8, pane radius 8 and header 32 |
| Popovers | Radius 12, padding 6, search field 30, result rows 28. The palette is 331 wide and starts 75 from the top. The session switcher is 212 wide. Activity is 301 wide with 44 high rows. |
| Settings | Sidebar 214, rows 32, content 560, card radius 10, form rows 39 or 46 with a description |
| Controls | Switch 36 × 20, segmented control 28 high, buttons 22–30 high, shortcut chips 160 × 24 |

Use the system UI font at 13 for body text, 11 for captions and 15 bold for page titles. The terminal uses its own font, size and line height settings.

## Components

| Component | Base | Variants |
|---|---|---|
| `Icon` | `Image` (tinted SVG) | 60+ glyphs in one stroke family (`icons.ts`) |
| `Button` | `nsh/base` Button | secondary, primary, destructive, tinted, link × sm, md, lg |
| `IconButton` | `nsh/base` Button | toolbar, pane, plain, capsule; pressed, dim, disabled |
| `Switch` | `nsh/base` Switch | — |
| `PopupSelect` | `nsh/base` Select | Rex's value + ⌃⌄ badge pop-up |
| `Segmented` | `ToggleGroup` / `Toggle` | text or icon + text |
| `Stepper` | `NumberInput` | with unit |
| `Slider` | `nsh/base` Slider | — |
| `TextField` | `Input` | normal, mono, large |
| `Tile` | View (radio) | accent ring when selected |
| `Section` / `Card` / `Row` / `DisclosureRow` / `Footnote` / `Value` / `AppIcon` | — | inset-grouped forms |
| `PanelFrame` / `PanelSearch` / `PanelRow` / `PanelHeader` / `PanelSeparator` / `Highlighted` / `EmptyRow` | — | popover chrome and lists with fuzzy-match highlighting |
| `Keycap` / `ShortcutChip` / `StatusDot` / `ProgressBar` / `ShellTile` / `Badge` | — | marks |
| `Dialog` | `nsh/base` Dialog | confirmations with a focus scope and Cancel as the default |
| `LogoCapsule` | View + `LayoutAnimation` | Shared borderless `28 pt` `rounded-full` sliding-window icon capsule (`24 × 24` circles, edge falloff, wheel & arrow stepping) used by `InspectorHeader` and bottom-right Tab Groups |
| `InspectorHeader` / `InspectorSectionHeader` / `InspectorPillSwitch` | `nsh/base` Tabs and Tab | `LogoCapsule`-backed top plugin switcher on 12 pt rails, unified 32 pt single-row plugin headers, and borderless `rounded-full` inline pill switches |
| `PanelResults` / `PanelItem` | Scroll and View | Bounded popover lists with keyboard selection |
| `SearchField` / `ToolbarToggle` | `nsh/base` Input and Button | Sidebar and toolbar search, fixed action slots and selection |

Native context menus (tab, pane, terminal) use `Menu.popup` from `nsh/desktop`, as Rex uses the system's menus.

## Inspector

Docked on the right, the Inspector mirrors the left sidebar's frameless ground (transparent over the window's Liquid Glass material or clean Classic chrome with no outer card border) and switches to a frosted panel surface only when overlaying narrow viewports (< 600 pt). Row 1 (`InspectorHeader`), Row 2 (`InspectorSectionHeader`), and panel bodies lock onto one disciplined 12 pt left and right rail. `InspectorHeader` stays on a single borderless 32 pt row aligned with pane headers (with a calm 6 pt gap before Row 2) and shares `<LogoCapsule />` (`src/ui/logo-capsule.tsx`) with the left sidebar's bottom-right Tab Groups switcher: a borderless `28 pt` `rounded-full` pill track (`rgba(fg, 0.045)` dark / `rgba(fg, 0.04)` light, `p-[2px]`) holding `24 × 24` circular icon buttons (`rgba(fg, 0.12)` dark / `#ffffff` subtle lift light on active; transparent with delayed tooltips like `Files (⌥2)` when inactive) paired with a circular `InspectorIconButton` on the 12 pt right rail. When candidates exceed available width, `<LogoCapsule />` keeps the active icon centered in an overflow-clipped sliding viewport with tapered edge opacity/scale and wheel/arrow stepping, yielding zero layout shift or clipping across 220–720 pt. Drag-to-reorder, context-menu reorder, and keyboard Arrow / `Ctrl+Shift+Left/Right` navigation stay intact. Keep disabled IDs in their stored slots and resolve shortcuts from the visible order.

All four Inspector plugins share one unified 32 pt `InspectorSectionHeader` (pinned outside `<Scroll>` in Quota as well as Files, Git, and Agents) with consistent 4 pt body spacing, zero stray divider lines, zero duplicate icons/titles repeating Row 1, and zero redundant `Local` badges (showing a muted `InspectorRemoteBadge` only for remote SSH targets; full paths live in tooltips). Secondary mode switches in Git (`Changes | History`) and Agents (`Project | Host`) share the compact borderless `rounded-full` `InspectorPillSwitch`. Quota stacks all available providers (built-ins Codex, Claude, and auto-refreshed Antigravity via read-only `agy usage --json`, plus external plugin providers via `registerQuotaProvider` / `ExtensionDescriptor.quotaProviders`) vertically in one scrollable column of borderless tonal cards, auto-hiding unavailable providers and falling back to a calm 2-tier `InspectorNote` when none are active.

Files uses the same single 32 pt header row and morphs it smoothly in-place into the inline filter field without shifting the tree's vertical origin or field width, keeping the remote host badge visible during remote filtering. The magnifier and Escape must both work with reduced motion. File rows render official MIT-licensed VS Code Material Icon Theme multicolor semantic folder and file SVGs (calibrated for light surfaces) with soft `rounded-[6px]` selection washes. Left Sidebar Inbox aggregates at the Tab level (at most one row per tab, ranked by most urgent pane `Blocked > Error > Bell > Working > Done > Idle`, clicking jumps directly to the urgent pane, focusing any pane in the tab marks it read, with a dedicated right-aligned `tabular-nums` progress slot).

## Icons

OMG has four icon families. Each has one job; don't borrow one for another.

| Family | Where | Look |
|---|---|---|
| Glyphs | `Icon`, `src/ui/icons.ts` | Lucide, one stroke family, tinted with a token. Toolbar, panes, menus, rows. |
| Settings tiles | `AppIcon` (`src/ui/form.tsx`, `src/ui/settings-art.ts`) | A 20 pt full-colour tile per Settings category. The rules below. |
| Program marks | `TabIcon`, `ProgramGlyph` and `ProgramTile` | [Agent icon themes](../src/extensions/agent-icons/README.md) supply template marks. The host draws them in split order or on stacked cards. |
| App icon | `assets/icon/omg*.png` | OMG's original default, success, error and waiting marks. Onboarding uses the default and success marks. |

### Program marks

The icon theme and the presentation of split panes are independent, and every
tab keeps a fixed 22 × 22 pt icon column so splits never shift titles
horizontally. `stacked` is the default split presentation: up to 3 layered
tiles (focused front card carrying the program glyph, background layers peeking
above with depth sheen, and a trailing pane count for multi-pane tabs). Opt-in
`panes` mode renders a fixed 22 × 20 pt miniature wireframe window preserving
split axes, nesting, and focus/activity contrast without crowding micro-glyphs
into multi-pane tabs. Single-pane tabs show one 20 × 16 pt program tile. The
tab tooltip and accessibility description list programs and focus without
exposing other panes' titles.

### Settings tiles

Every tile is a small piece of art, not a glyph on a colour. The set reads as one family because they share an anatomy, and each stays recognisable because no two share a hue or a signature.

**Anatomy** (every new tile; the six View tiles in `form.tsx` have the fill, glyph and signature but not yet the sheen, rim and depth)

- 20 × 20 pt, corner radius 5. Drawn as SVG on a 40-unit canvas (2 units a point) in `settings-art.ts`, or as a View with a gradient in `form.tsx`.
- **Fill**: a top-to-bottom gradient, lighter at the top. Keep the drop between the two stops visible (about 10–30% lightness); a flat fill is not a tile.
- **Sheen and rim**: white from 22% to 0 over the upper half, and a 0.5 pt white hairline at 14% inside the edge. `tile()` in `settings-art.ts` draws both.
- **Glyph**: 12 pt, centred, stroke 2.25 on Lucide's 24-unit grid, or our own drawing. White on saturated tiles, dark on light ones (General, Developer), a colour on dark ones (Terminal, Plugins).
- **Depth under the glyph**: a 0.5 pt drop of the glyph in a darker shade of the tile (white glyphs) or a light one (dark glyphs), at 35–45%.
- **One signature**: the detail that makes the tile its own. Examples: Interface's traffic lights, Themes' colour wheel, Terminal's green prompt on near-black, Plugins' lit gradient glyph and halo, Remote Hosts' "connected" light.

**The set today** (same in dark and light appearances)

| Category | Fill (top → bottom) | Glyph | Signature |
|---|---|---|---|
| General | silver `#c3d2dc` → `#7590a8` | gear, dark `#26313c` | the one cool metal tile |
| Interface | graphite `#3b3c3f` → `#151516` | our window drawing | red / yellow / green lights, two panes |
| Themes | conic of `chart-1…5` | palette, white | colour wheel |
| Terminal | green-black `#33432f` → `#141d13` | `>_`, green `#5fd068` | lit prompt on near-black |
| Shortcuts | grey `#6b6b6c` → `#39393a` | ⌘, light grey `#c4c6c8` | the neutral key-cap |
| Notifications | red-orange `#ff7a5a` → `#ff3a22` | bell, white | the only red |
| Plugins | graphite `#3b3c40` → `#1b1c1f` | puzzle, pink `#ff5cb0` → violet `#a95cff` → blue `#3d8bff` | gradient glyph over a halo of itself |
| Remote Hosts | magenta `#d64dfe` → `#ab00ff` | globe, white | mint `#4cf2b8` light at the top right, cut out of the tile |
| Developer | amber `#ffd866` → `#f59c12` | hammer, dark brown `#4a2a00` | the only warm light tile; light depth line under a dark glyph |

Rex is the reference for Interface, Themes, Terminal, Shortcuts, Notifications, Plugins (Rex's Integrations) and Remote Hosts. Developer departs from Rex's blue-grey because General, which Rex doesn't have, owns that hue. The art tiles' colours are written in `settings-art.ts`, not tokens: like the app icon, a tile is the same in every theme (an exception to rule 1).

**Adding a tile**

1. Pick a hue no tile above uses. Free today: yellow-green, teal / cyan, saturated blue, pink. Two tiles may share graphite only if their glyph colours differ (Interface, Plugins).
2. Give it one signature from the list: a coloured or gradient glyph, an illustrative glyph of our own (more than one Lucide icon), a second colour mark (light, badge, dot), or a special fill (conic, two-tone). A gradient tile with a plain white Lucide glyph is not enough.
3. Draw it in `settings-art.ts` with `tile()` and `glyph()`, and add it to the table above.
4. Check it at 1× and 2× next to its neighbours in a real Settings window, in dark and light, selected and not: it must read at 20 pt and not be mistaken for another tile.

Sub-pages (Tabs, Panes, a plugin's page, the four statuses) use their parent's tile.

## Motion inventory

Durations come from `motion` and pass through `duration()` (Snappy ×1, Natural ×1.6 with springs, Off = 0). Terminal content never animates, only its cursor.

| Surface | Change | Tool | Tokens |
|---|---|---|---|
| Toolbar buttons, session pill, rows, chips | hover / press fill | colour transition | `motion.hover`, `easeOut` |
| Tab bar | Hover reveals Close in its reserved slot. Selecting a tab brings it into view. | instant | — |
| Inspector | Hover shows the short neutral grip. The terminal follows the drag directly. | colour and opacity | `motion.hover` |
| Sidebar | a subtle fill and brighter text on hover, fixed 24 pt slot for Close and activity, tooltip towards the terminal | instant, delayed tooltip | `tab-hover` / `glass-hover` |
| Activity marks (working) | pulse | keyframe `pulse` | 1400 ms loop |
| Switch | knob slides | transform transition | spring(700, 38) |
| Popovers (palette, switcher, activity, notices, dialogs) | appear | opacity + scale transition on mount (`PanelFrame`) | `motion.popover` × animation style |
| Cursor | blink | 600 ms toggle (stops while typing, off when unfocused) | — |
| Cursor | glides to its next cell (jumps in a new shell, on another pane, a new font size, after being hidden, under reduced motion) | critically damped `Spring` on an animated translate, focused pane only | `motion.cursor` |
| Panes | split, close, zoom, divider drag | instant re-layout (Rex: terminals never animate) | — |

## Rules

1. Colours come from tokens; a theme's own colours are data (theme tiles, terminal).
2. Controls come from `src/ui`; never restyle a control in a feature.
3. Show only what works: a setting the app does not honor is not shown.
4. Keyboard first: every action has a command (`src/state/commands.ts`), a default shortcut where Rex has one (⌘ on macOS, Ctrl+Shift elsewhere so Ctrl+letters reach programs), and appears in the Command Palette.
5. Closing names what ends and defaults to Cancel (Escape and Enter): the program keeps running.
6. A new Settings category gets its own tile by "Icons ▸ Adding a tile": an unused hue and one signature, never a plain gradient with a white glyph.
