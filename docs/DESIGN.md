# Rex NSH design system

Rex NSH reproduces the Rex app's design (source: `docs/design/rex-spec-part1.md` and `rex-spec-part2.md`, measured from Rex's screenshots at 1 pt = 1 px). Everything visible is built from `src/ui` and the theme tokens; feature code never styles controls itself or uses raw colours.

## Layers

| Layer | Where | What |
|---|---|---|
| Colour tokens | `theme.json` | Semantic roles in dark (Merino Dark chrome) and light (Merino Light) appearances. Classes name them: `bg-chrome`, `text-fg-muted`, `border-pane-border`, `bg-selection-row`… At run time "Tint with theme" re-derives the chrome roles from the terminal theme (`src/state/themes.ts` `chromeTokens`). |
| Other tokens | `src/ui/tokens.ts` | `radius`, `space`, `size`, `type`, `motion`, `shadow`; `duration()` scales motion by Settings ▸ Interface ▸ Animation; `color(token)` reads a colour token. |
| Components | `src/ui/*`, exported from `src/ui/index.ts` | Each wraps its `nsh/base` counterpart for focus, keyboard and accessibility. |
| Features | `src/workspace`, `src/overlays`, `src/settings`, … | Compose `ui` components only. A missing look becomes a `ui` variant first. |

## Colour roles (selection)

| Role | Dark | Use |
|---|---|---|
| `chrome` | `#0b0f13` | Window ground, toolbar, gutter |
| `pane` / `pane-border` | `#0f1217` / `#22252a` | Pane cards |
| `tab` / `tab-border` / `tab-icon` | `#2a2c30` / `#3b3d41` / `#3a3d41` | Active tab pill, shell tile |
| `toolbar-icon` / `toolbar-pressed` | `#a3a9af` / `#1c2125` | Toolbar glyphs, pressed state |
| `panel` / `panel-border` / `panel-border-outer` | `#1c1d20` / `#333436` / `#020203` | Popover chrome (palette, switcher, activity, find) |
| `panel-field` | `#333436` | Popover search field |
| `selection-row` / `shortcut` / `shortcut-selected` | `#0055bf` / `#727274` / `#b2ccec` | Selected list rows and their shortcuts |
| `card` / `separator` | `#12161a` / `#26292d` | Settings cards and row hairlines |
| `toggle-on` / `toggle-off` | `#0676fd` / `#292d30` | Switch tracks |
| `ring` / `link` | `#0073ff` / `#0a84ff` | Selection rings, focus, link buttons |
| `destructive` / `destructive-bg` | `#ff5658` / `#3a2023` | Stop Server…, Close… |
| `status-working/blocked/error/done` | `#0a86fe` / `#ffae0f` / `#ff7352` / `#92cb5c` | Activity |
| `find-match` | `#f4d722` | Current find match |

## Metrics

Toolbar 46 · tab pill 30 × 240 (capsule) · pane inset 8, radius 10, header 32 · popover radius 12, padding 6, field 30, rows 28 · palette 331 wide, 75 from the top · switcher anchored under the session pill · activity 301 wide, rows 44 · Settings: sidebar 214, rows 32; content 560; card radius 10, rows 39 (46 with a description) · toggles 36 × 20 · segmented 28 · buttons 22–30 capsules · shortcut chips 160 × 24.

Type: system UI font (Segoe UI Variable on Windows, SF Pro on macOS) at 13 body / 11 captions / 15 bold page titles; terminal text in the terminal font (Meslo LG S, shipped with the app, on macOS; Cascadia Mono on Windows until NSH's canvas draws bundled fonts there) at 14 (13 on macOS) with a 1.25 line.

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
| `Dialog` | View over a scrim | confirmations; the safe action is the default |

Native context menus (tab, pane, terminal) use `Menu.popup` from `nsh/desktop`, as Rex uses the system's menus.

## Inspector

The top-level panel tabs share the 28 pt segmented track. The 24 pt selection follows the active panel. Narrow layouts remove the icons before shortening a label. View selectors inside a plugin keep their underline. Dragging reorders enabled panels without activating them. Keep disabled IDs in their stored slots and resolve shortcuts from the visible order.

Files reserves a single 28 pt row for the directory actions or an expanded filter. Never let the search count change the field width or push the tree down. Keep the host visible in a remote filter. The magnifier and Escape must both work with reduced motion.

## Icons

Nex has four icon families. Each has one job; don't borrow one for another.

| Family | Where | Look |
|---|---|---|
| Glyphs | `Icon`, `src/ui/icons.ts` | Lucide, one stroke family, tinted with a token. Toolbar, panes, menus, rows. |
| Settings tiles | `AppIcon` (`src/ui/form.tsx`, `src/ui/settings-art.ts`) | A 20 pt full-colour tile per Settings category. The rules below. |
| Program tiles | `ProgramTile` / `TabIconStack` (`src/ui/program-icon.tsx`) | The program in a pane (Claude, Codex, git…) as a framed card in tabs. |
| App icon | `assets/icons/*.svg` → `assets/icon` (`scripts/render-macos-icons.ts`) | The pixel prompt in five colours on black, graphite or white. |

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
| Tabs (tab bar and sidebar) | hover: the title brightens and the close button appears, with no fill | instant (Rex) | — |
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
