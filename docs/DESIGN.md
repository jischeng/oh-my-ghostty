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
3. Files、Git、Agents 和 Quota 统一使用 `InspectorSectionHeader`。新插件在可滚动正文之前放置这个组件，传入 `title`、可选的 `titleHint`、`host`、`count` 和 `trailing`。自定义搜索框放入 `leading` 替换标题，附加导航用 `below`。正文不要再加顶部占位。组件会为远端身份预留宽度，窄窗先收起计数，`InspectorPillSwitch` 自动将视图选项折叠为带勾选的菜单。正常主机显示服务器图标与名称，连接异常保留错误底色。详见[下方布局约定](#inspector)。
4. 顶部插件栏和左侧底部的 Tab Groups 共用 `LogoCapsule`。侧栏的定位由各自宿主管理。插件栏保留拖放、右键、键盘重排、悬停提示和滑动窗口。文件树保留 Material Icon Theme 图标、中间省略和完整路径提示。额度在固定标题下纵向排列各个可用提供方。Inbox 每个标签只显示一行，按 `Blocked > Error > Bell > Working > Done > Idle` 聚合并跳转至相应分屏。分组、排序、筛选和键盘选择规则见下文。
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
| `MeterRing` / `LevelMark` | `nsh/base/plot` arcs / native views | continuous usage with a numeric value, stepped intensity for discrete levels |
| `Stepper` | `NumberInput` | with unit |
| `Slider` / `LevelSlider` | `nsh/base` Slider | numeric range or ordered levels with a centered label and a 26 pt track |
| `TextField` | `Input` | normal, mono, large |
| `Tile` | View (radio) | accent ring when selected |
| `Section` / `Card` / `Row` / `DisclosureRow` / `Footnote` / `Value` / `AppIcon` | — | inset-grouped forms |
| `PanelFrame` / `PanelSearch` / `PanelRow` / `PanelHeader` / `PanelSeparator` / `Highlighted` / `EmptyRow` | — | popover chrome and lists with fuzzy-match highlighting |
| `Keycap` / `ShortcutChip` / `StatusDot` / `ProgressBar` / `ShellTile` / `Badge` | — | marks |
| `Dialog` | `nsh/base` Dialog | confirmations with a focus scope and Cancel as the default |
| `LogoCapsule` | View + `LayoutAnimation` | Shared borderless `28 pt` `rounded-full` sliding-window icon capsule (`24 × 24` circles, edge falloff, wheel & arrow stepping) used by `InspectorHeader` and bottom-right Tab Groups |
| `InspectorHeader` / `InspectorSectionHeader` / `InspectorPillSwitch` | `nsh/base` Tabs and Tab | Optically aligned plugin switcher, 32 pt plugin header and responsive view picker |
| `PanelResults` / `PanelItem` | Scroll and View | Bounded popover lists with keyboard selection |
| `SearchField` / `ToolbarToggle` | `nsh/base` Input and Button | Sidebar and toolbar search, fixed action slots and selection |

Native context menus (tab, pane, terminal) use `Menu.popup` from `nsh/desktop`, as Rex uses the system's menus.

## Inspector

The docked Inspector shares the left sidebar ground. Below 600 pt of workspace width it overlays the workspace. Escape dismisses the floating drawer before reaching the pane. Docked panels, tabs and splits stay open. Keep the drawer, toggle and plugin switcher in the host. Only the currently active panel is mounted. Disable or reorder plugins without changing the saved positions of disabled entries.

The following measurements are relative to the Inspector surface, excluding the pane gutter. Use `inspectorLayout` from `src/ui/tokens.ts`. The two 32 pt rows and the start of the body occupy 74 pt in total for the standard one-line layout.

| Element | Geometry |
|---|---|
| `InspectorHeader` | Center it on the terminal header. A 6 pt inset, 2 pt track padding and a 24 pt button put the first icon center 20 pt from the left, aligned with the Files disclosure arrow. Keep the single-plugin title on the 12 pt text inset. |
| Toggle | The 28 pt target sits 10 pt from the right on macOS. Its icon shares the refresh center at 24 pt from the right. Preserve native caption clearance elsewhere. |
| `InspectorSectionHeader` | Leave 4 pt after the switcher. Title and actions use 12 pt insets. The header owns 6 pt of space below it, including when its leading slot holds a search input. Put the list or scroll view immediately below the header. |
| `InspectorPillSwitch` | With a remote host, hide the count below 340 pt and use a menu below 320 pt. Without one, hide the count below 270 pt and use a menu below 256 pt. Keep the selected view while resizing. |

Use the shared title, host and action slots in [the runtime extension example](../tests/inspector-runtime.harness.tsx). Keep plugin-specific content in the body. The [layout tests](../tests/inspector.test.tsx) exercise registration and unloading. The [native sidebar tests](../tests/gui/sidebar-layout.test.tsx) check both appearances. The [Files tests](../tests/gui/inspector-files.test.tsx) check action centers, filtering and reordering.

Use `sidebar-item` for regular tree text, `sidebar-control` for available tools and `sidebar-label` or `sidebar-label-selected` for secondary text. Keep status and error colors. A selected file retains its fill after focus returns to the terminal. Hover is lighter. File path tips open below the row so the first row leaves the toolbar visible.

Inbox opens with status sections by default. Only Group and Host appear in the compact 24 pt capsule. Selecting one switches the section headings. Pressing the active choice again restores status sections. Show status on the second line in views without status headings. The icon-only sort menu offers Updated, Created, optional clustering within a section, a flat list and Filter. The tooltip and accessible name describe the active sort and any extra options. Clustering keeps group before host and time order within a cluster. Show shared fields once beside the heading and differing fields on each tab’s second line. Filter or / replaces the 32 pt toolbar in place. A focus ring follows keyboard navigation while only the active tab reports selected. For matching titles and subtitles, show a short directory suffix only if it distinguishes the tab. Never append tab numbers or IDs. Keep display hints out of persisted activity snapshots.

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
| Level slider | Drag previews a level. Release commits it. | Low-rate ripples while the picker is open, still under reduced motion or Off. The gradient remains without shaders. | 24 fps |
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
