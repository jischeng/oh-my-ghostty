# Type and layout

## 007 Type switches (rule)

- Also called: 中英文排版的CSS设置, 中英文排版, 数字等宽, 标题换行, 孤字, 避头尾, 中英文间距, 两端对齐, 标点挤压
- Applies: Text-heavy web pages: sites, blogs, landing pages, docs, any mixed Chinese and English text.
- Signals: No text-wrap: balance or pretty; numbers in tables or counters without tabular-nums; no lang on <html>; Chinese paragraphs without justify or line-break rules.
- Skip: Native apps (the rules are CSS).
- Demo: https://vibedesign.tips/007-type-switches/
- Text: tips/007-type-switches.md (4.6k characters)

## 008 Wiki layout (rule)

- Also called: 兼顾PC和移动端的Wiki布局, Wiki 布局, 帮助中心布局, 文档站布局, 侧边栏, 目录高亮, 上一篇下一篇
- Applies: Docs, wikis and help centers on desktop and mobile.
- Signals: A docs layout with a sidebar and a table of contents; Docusaurus, VitePress, Nextra, Mintlify, Starlight; a sidebar that scrolls away with the page.
- Skip: Products without a docs or help section.
- Demo: https://vibedesign.tips/008-wiki-layout/
- Text: tips/008-wiki-layout.md (4.3k characters)

## 028 Layout shift (rule)

- Also called: 消除界面里的布局偏移, 界面跳动, 布局偏移, 布局抖动, 页面跳动, 累积布局偏移, 内容跳动, 元素移位, 加载跳动, CLS, 页面抖动, 按钮宽度变化, 滚动条占位
- Applies: Anything that changes size or appears after it is first shown: images, video, embeds and ad slots; lists, cards, feeds and search results that load; buttons and toggles whose label changes; form errors, hints and counters; updating numbers, badges, timers and progress; tabs, filters and navigation marked by weight; banners, toasts and sticky headers in the flow; web fonts; scrollbars and scroll locking; hover and focus styles.
- Signals: img or video without width and height or aspect-ratio; image boxes with no size until loaded; skeletons that differ in size from the content; buttons that swap their text or add a spinner beside it, so their width jumps; error messages rendered only when present; numbers without tabular-nums; tabs or nav items that turn bold when chosen; hover or focus styles that add borders or padding; banners or notices inserted at the top of the page; @font-face without size-adjust or a matched fallback; body overflow hidden for dialogs without scrollbar-gutter; content that differs between server and client render.
- Skip: Static pages where nothing loads or changes after the first paint.
- Demo: https://vibedesign.tips/028-layout-shift/
- Text: tips/028-layout-shift.md (10.2k characters)

## 029 Text overflow (rule)

- Also called: 内容放不下时的处理方式, 文字截断, 文字溢出, 省略号, 中间截断, 截断提示, 渐隐遮罩, 响应式降级, 文件名截断, 多行截断, 标签溢出, 查看更多, 长文本
- Applies: Any text or row of items that can be longer than its room: names, titles and identifiers in lists, tables, menus and selects; invoice numbers, file names, paths, URLs, keys and account numbers that share a start; tabs, chips, filters, breadcrumbs, toolbars and avatar stacks; figures in cards and tables; buttons, placeholders and status pills in narrow windows; clamped previews and user content.
- Signals: text-overflow: ellipsis on every label; IDs or file names that share a start and are cut at the end; tabs or chips each cut with an ellipsis; scrolling lists or tab rows with no edge fade, or a fade that stays at the end; title attributes or tooltips on text that is not cut; tooltips with a long delay or placed far from the text; numbers or prices that can be cut; flex children without min-width: 0 that overflow; no container queries or breakpoints for narrow columns.
- Skip: Screens with fixed, short copy that always fits at every supported width and language.
- Demo: https://vibedesign.tips/029-text-overflow/
- Text: tips/029-text-overflow.md (9.5k characters)

## 033 Crowded layouts (rule)

- Also called: 元素很多时的 4 个布局技巧, 布局, 信息层级, 分隔方式, 框中框, 卡片布局, 信息分组, 组件选择, 四角布局, 信息密度, 边框太多, 分割线, 详情页布局, 表格对齐, 基线对齐, 主次按钮
- Applies: Any screen where a dozen or more elements share a small area: detail panels and drawers, list and board cards, table rows with many fields, settings and profile pages, dashboard cards, forms, headers and toolbars, dialogs.
- Signals: Every fact written as a "Label: value" line; a box with a heading round every group and boxes inside boxes; nested corners that are not concentric; status, owner and date in a different place on every card; labels that repeat what the column or value already says; members listed as a line of names; progress spelled out as a sentence; a status shown as text next to an Edit button; a row of buttons of the same weight; many coloured tags; long descriptions squeezed into a grid of short facts.
- Skip: Screens with only a few elements and clear groups, and dense views that are meant to be read as plain tables or documents.
- Demo: https://vibedesign.tips/033-crowded-layouts/
- Text: tips/033-crowded-layouts.md (7.7k characters)

## 036 Sidebar Styles (rule)

- Also called: 侧边栏的 3 种样式改造, 侧边栏, 侧栏, 导航栏, 折叠侧边栏, 悬浮侧边栏, 图标栏, 抽屉菜单, 全屏菜单
- Applies: Products with a persistent sidebar: consoles and admin panels, dashboards, editors and canvases, inboxes, document and chat apps, and their phone layouts.
- Signals: A sidebar with both a border and its own fill or shadow; icons that move sideways or up when it folds; a fold button that is drawn in two places; labels that wrap while the width animates; a flash of the open sidebar after a reload; a detail pane that squeezes the page; a desktop sidebar shrunk onto a phone.
- Skip: Marketing sites, single-page tools and products with only a few sections that need no sidebar.
- Demo: https://vibedesign.tips/036-sidebar-styles/
- Text: tips/036-sidebar-styles.md (9.3k characters)
