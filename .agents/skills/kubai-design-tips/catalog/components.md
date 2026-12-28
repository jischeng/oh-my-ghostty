# Components and surfaces

## 002 Cascade menu (rule)

- Also called: 级联菜单的安全区域与延时, 级联菜单, 安全三角区, 多级菜单, 子菜单, 二级菜单
- Applies: Menus with submenus in admin panels, editors and settings.
- Signals: SubMenu, DropdownMenu.Sub or other submenu components; children opened on mouseenter with no delay; submenus that close on a diagonal move toward them.
- Skip: No nested menus; touch-only products.
- Demo: https://vibedesign.tips/002-cascade-menu/
- Text: tips/002-cascade-menu.md (6.3k characters)

## 004 Continuous corners (rule)

- Also called: 递进式圆角与连续曲率圆角, 连续曲率圆角, 嵌套圆角, 圆角, 内外圆角, 超椭圆, squircle
- Applies: Any UI with cards, panels, inputs and buttons nested inside each other.
- Signals: Hard-coded border-radius values; the same radius on a container and the box inside it; no radius tokens; rounded-* repeated on parent and child.
- Skip: None: every product with nested boxes.
- Demo: https://vibedesign.tips/004-continuous-corners/
- Text: tips/004-continuous-corners.md (1.4k characters)

## 020 Choice controls (rule)

- Also called: 选择控件的诊断与改造, 选择控件, 开关, 下拉选择, 单选, 多选, 复选框, 分段控件, 下拉菜单, 选择器
- Applies: Any screen where people pick something, turn something on or off, or run an action from a list: settings, forms and dialogs, surveys and onboarding, filters, toolbars and row menus.
- Signals: <select>, Select, Combobox, DropdownMenu, Menu, Switch, Toggle, Checkbox, RadioGroup, SegmentedControl, Tabs; a switch inside a form with a Save button; On / Off as two radios; a select with 2 or 3 options; a dropdown menu used to pick a value; a long list of options without search; radio circles inside a select's list.
- Skip: None: nearly every product has choice controls.
- Demo: https://vibedesign.tips/020-choice-controls/
- Text: tips/020-choice-controls.md (8.7k characters)

## 023 Mobile web pages (rule)

- Also called: 让网页在手机上更好用, 移动端适配, 手机适配, PWA, 底部 Tab, 点击高亮, Safari 状态栏, 手机网页, 触屏, 安全区, 添加到主屏幕, 悬停残留
- Applies: Any website or web app that people open on phones or tablets, above all in Safari on iOS and iPadOS: home screens installed as apps, feeds and lists with tabs, articles and lessons read in order.
- Signals: No web app manifest or a blurry, small app icon; :hover rules outside @media (hover: hover); no -webkit-tap-highlight-color; main tabs across the top of a phone layout; previous and next links only at the end of an article; bottom bars that never make way while scrolling; transparent full-screen fixed layers; scrims or overlays fixed to the window down to its foot; translucent fixed bars at the foot; full-screen fixed sheets that scroll inside themselves; reliance on meta theme-color for Safari.
- Skip: Native apps, and web pages never opened on touch screens. Bars that must stay whole (a checkout total, a composer, a player) keep their place.
- Demo: https://vibedesign.tips/023-mobile-web/
- Text: tips/023-mobile-web.md (17.2k characters)

## 026 Overlay avoidance (rule)

- Also called: 浮层避让的定位规则, 浮层避让, 弹窗避让, 菜单翻转, 边缘碰撞, 视窗边缘, 弹窗限高, 下拉被遮挡, 弹层溢出, tooltip 箭头
- Applies: Anything that floats over or beside the page: menus and submenus, dropdowns and selects, popovers and hover cards, tooltips (with an arrow, or following the pointer), toasts and snackbars, and dialogs, wherever their triggers can sit near an edge, under a sticky header or above a fixed bottom bar.
- Signals: Popover, Menu, Dropdown, Tooltip, Toast or Dialog components; position absolute or fixed with hand-set top and left; Floating UI or Popper setups (flip, shift, size, hide, autoUpdate); a sticky header or a fixed bottom bar; menus cut off by the window or a scrolling panel; tooltips off screen by the right edge; dialogs taller than the window; toasts over a bottom bar.
- Skip: Products with no overlays.
- Demo: https://vibedesign.tips/026-overlay-avoidance/
- Text: tips/026-overlay-avoidance.md (3.3k characters)

## 032 Scroll bars (rule)

- Also called: 滚动条的 6 个设计细节, 滚动条, 自定义滚动条, 细滚动条, 叠加滚动条, 横向滚动条, 搜索标记, 对话刻度, 位置气泡, 滚动条样式, 滚动条隐藏, 表格横向滚动, 对话导航
- Applies: Any scroll area in a product: the page, sidebars and navigation, lists, chat and document views, wide tables, menus, selects and popovers, dialogs and code blocks; long chats or documents that can be searched or have turns and headings; long lists grouped by date, letter or category.
- Signals: ::-webkit-scrollbar styles that force wide classic bars on macOS; panels and narrow lists that lose about 15px to grey scroll bar gutters; a scroll bar library that reimplements scrolling with transforms; a thumb that fills most of a short menu; a wide table whose horizontal bar sits at its own bottom, out of view; in-page search with no marks on the track; long chats with no way to jump between turns; content that sits under an overlay bar and cannot be clicked.
- Skip: Products that keep the platform's own scroll bars on purpose, and native apps whose system scroll indicators already follow the platform.
- Demo: https://vibedesign.tips/032-scrollbars/
- Text: tips/032-scrollbars.md (9.6k characters)

## Note: Design system pass (rule)

- Also called: 去 AI 味的设计系统检查, 设计系统, 去 AI 味, AI Slop, Design Token, 间距体系, 精简文案, 风格统一, 硬编码颜色, 组件重复, 暗色模式
- Applies: Any product with more than a few screens, above all one built quickly with AI.
- Signals: Hex colours and px values written inline across many files; no colour or spacing tokens, or tokens that screens bypass; the same role with several values (radii 6, 8 and 10 on cards; gaps of 5, 7 or 13px); several components doing one job; dark mode patched per screen; helper text under every field, or marketing tone in interface copy.
- Skip: Throwaway prototypes. In a product with a maintained design system, check only for values and components that bypass it.
- Source: https://x.com/Kubai087/status/2123266417671958600, https://x.com/Kubai087/status/2121615225816494303, https://x.com/Kubai087/status/2123279382664077343
- Text: notes/design-system-pass.md (4.0k characters)

## 001 Skeuomorphic buttons (effect)

- Also called: 有按压反馈的拟物按钮, 拟物按钮, 按钮样式, 按钮按压, 按钮层级
- Applies: Admin and tool products that want a calm, tactile button set.
- Signals: A Button component with variants; flat buttons with no pressed state.
- Skip: Products with an established brand button style, unless the user asks.
- Demo: https://vibedesign.tips/001-skeuomorphic-buttons/
- Text: tips/001-skeuomorphic-buttons.md (3.5k characters)

## 010 Liquid glass (effect)

- Also called: 液态玻璃材质, 液态玻璃, 毛玻璃, 磨砂玻璃, 半透明, 折射
- Applies: Cards, players, toolbars and menus over images, wallpapers, video or maps.
- Signals: backdrop-filter or blur( surfaces; overlays on media; players; map controls.
- Skip: Surfaces over a plain background: glass over a flat color looks gray.
- Demo: https://vibedesign.tips/010-liquid-glass/
- Text: tips/010-liquid-glass.md (7.2k characters)

## 012 Message bubbles (effect)

- Also called: 消息气泡的材质与动效, 消息气泡, 聊天气泡, 聊天界面, 发送动画
- Applies: Chat, support and AI conversation screens.
- Signals: A message list with user and assistant roles; chat bubble components; a composer.
- Skip: No chat in the product.
- Demo: https://vibedesign.tips/012-message-bubbles/
- Text: tips/012-message-bubbles.md (16.7k characters)
