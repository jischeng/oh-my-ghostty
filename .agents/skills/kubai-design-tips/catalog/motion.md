# Motion and transitions

## 005 Drag to reorder (rule)

- Also called: 带避让动效的拖拽排序, 拖拽排序, 拖动排序, 拖放, 落点提示
- Applies: Kanban boards, to-do lists, layer panels, tab or tag reordering.
- Signals: dnd-kit, @hello-pangea/dnd, react-beautiful-dnd, SortableJS, draggable=, onDragStart, SwiftUI .onMove, Compose reorderable; no drop indicator; items jumping into place.
- Skip: No reordering in the product.
- Demo: https://vibedesign.tips/005-drag-ripple/
- Text: tips/005-drag-ripple.md (1.7k characters)

## 011 Easing curves (rule)

- Also called: 按场景选择缓动曲线, 缓动曲线, 动画曲线, 动画时长, 贝塞尔曲线, ease-out
- Applies: Any product with transitions or animations.
- Signals: transition: with no curve, or ease / linear on movement; ease-in on things that appear; @keyframes; Framer Motion, GSAP or Web Animations durations; no motion tokens.
- Skip: Products with no motion at all.
- Demo: https://vibedesign.tips/011-easing-curves/
- Text: tips/011-easing-curves.md (4.9k characters)

## 015 UI continuity (rule)

- Also called: 界面连续性诊断与改造, 界面连续性, 共享元素转场, 页面转场, 页面切换, 卡片展开, 标签指示器
- Applies: Lists that open details, cards that expand, mini players, search, tabs, buttons that open menus, on phone or desktop.
- Signals: Route changes with hard cuts; modals or sheets opening from an unrelated edge; no View Transitions, layoutId, matchedGeometryEffect or Hero; whole-screen cross-fades.
- Skip: Single-screen tools with no navigation.
- Demo: https://vibedesign.tips/015-ui-continuity/
- Text: tips/015-ui-continuity.md (10.2k characters)

## 027 Elastic entrances (rule)

- Also called: 让元素的入场更精致, 弹性入场, 入场动画, 弹性动画, 浮层入场, 菜单动画, 弹簧动画, 回弹, 错开动画, 打开动画, 弹窗动画, 手风琴, 折叠展开, 列表入场
- Applies: Anything that appears, opens, expands or is replaced: menus, submenus, dropdowns, popovers, tooltips, hover cards, dialogs, sheets, drawers, command palettes, previews opened by a click, floating toolbars, toasts and banners, accordions, lists, grids and cards as they load or change, tab panels and page changes.
- Signals: Elements that only fade in, or scale evenly from 0.9 or 0.95 with no regard to where they open from; transform-origin left at its default; one ease or ease-out on every entrance; springs or overshoot on large panels or on the page behind a dialog; previews that grow from the window centre instead of the click; accordions or new list items that jump the content below; containers and their content appearing at the same instant; closes that restart from the start instead of reversing.
- Skip: Products with no motion at all by design, and screens where nothing appears or changes in place.
- Demo: https://vibedesign.tips/027-elastic-entrances/
- Text: tips/027-elastic-entrances.md (11.8k characters)

## 030 Streaming text (rule)

- Also called: AI 流式文字的出现效果, 流式输出, 流式文字, 打字机效果, 逐字出现, 文字入场, AI 回答动画, 思考中动画, AI 输出, 大模型回复, 逐字输出, 自动滚动
- Applies: Any place AI text streams in as it is generated: chat answers, AI writing and editing, search summaries, agent steps and tool output, code blocks and tables written live, and the wait before the first words.
- Signals: Chunks appended to the text as each one lands, so it jerks between bursts and stalls; a re-render per chunk; new words with no transition, or a fade restarted on every re-render; a generic spinner or three dots before the first words; a typewriter caret effect with a fixed delay per character; half-written Markdown markers shown while streaming; auto-scroll that pulls the reader back down while they read.
- Skip: Products that show AI answers only once they are complete, and text that does not stream.
- Demo: https://vibedesign.tips/030-streaming-text/
- Text: tips/030-streaming-text.md (10.3k characters)

## 031 Agent loaders (rule)

- Also called: AI Agent 状态加载动画, 加载动画, Loading 动画, 转圈, 思考中动画, Agent 状态, 工具调用进度, 审批确认, AI 状态, 工具调用, 执行步骤, loader
- Applies: Any place an AI agent or assistant shows what it is doing: thinking indicators, step and tool-call lists, approval prompts, status lines, queued or rate-limited states, and how a step or a turn ends, in success or failure.
- Signals: One generic spinner for every state, or three bouncing dots; a different icon per step that swaps without transition; no visible difference between thinking, running a tool and waiting for the user; a spinner that is replaced abruptly by a check mark; a list where every row carries its own spinner; elapsed times that disagree with what is printed afterwards; approval prompts that show raw code instead of the plan.
- Skip: Products without an AI agent or long-running steps, and simple one-off loading of a page or an image.
- Demo: https://vibedesign.tips/031-agent-loaders/
- Text: tips/031-agent-loaders.md (11.4k characters)

## 035 Number Transitions (rule)

- Also called: 数字变化的 6 种动效, 数字动画, 数字滚动, 数字翻牌, 翻页时钟, 计数动画, 余额动画, 点赞动画, 等宽数字, 倒计时, 数字跳动, 点赞数, 计数器, 数字缩写
- Applies: Any product with numbers that change while they are on screen: balances, prices and totals, cart quantities, like and follower counts, report figures, live stats and countdowns.
- Signals: A number set by textContent or state with no transition; a count-up used for every number; digits that jump sideways as they change (proportional figures, or tabular-nums lost to a font shorthand); compact counts such as 10K; a countdown; libraries such as react-countup, odometer or NumberFlow.
- Skip: Numbers that change several times a second, large tables and dense lists, and static figures that never change while in view.
- Demo: https://vibedesign.tips/035-number-transitions/
- Text: tips/035-number-transitions.md (11.2k characters)

## Note: Popover origin (rule)

- Also called: 弹出层从触发处展开, 弹出层锚点, 下拉菜单锚点, transform-origin, 下拉动画, 菜单展开方向, 右键菜单
- Applies: Dropdown and select menus, context menus, popovers, combobox lists, tooltips and popconfirms that open with a scale animation.
- Signals: Menus or popovers that animate scale (scale(0.95), zoom-in, scaleEffect) with no transform-origin or with transform-origin: center; component library popovers that ignore the origin variable they provide (--radix-*-content-transform-origin, --transform-origin); menus that flip above their button while still growing from the top.
- Skip: Overlays that only fade or do not animate; centred dialogs and full-screen sheets, which have no trigger to grow from.
- Source: https://x.com/Kubai087/status/2123076115464098210
- Text: notes/popover-origin.md (2.4k characters)

## 006 Book cards (effect)

- Also called: 悬停时像书一样翻开的卡片, 书本卡片, 翻书效果, 翻页卡片
- Applies: Card grids of documents, templates, books, notes or portfolio items, used with a pointer.
- Signals: Card grid components for docs or templates; an existing hover lift on cards.
- Skip: Touch-only products; dense data lists.
- Demo: https://vibedesign.tips/006-book-cards/
- Text: tips/006-book-cards.md (9.7k characters)

## 014 Card delete (effect)

- Also called: 卡片删除的四种消失效果, 卡片删除, 燃烧, 撕贴纸, 删除动画, 粒子消散, 列表删除
- Applies: Cards or list items with their own delete action.
- Signals: onDelete or remove handlers; trash icons on items; an exit that only fades, or none.
- Skip: Tables with bulk delete only; serious contexts such as finance or medical records, unless the user asks.
- Demo: https://vibedesign.tips/014-card-delete/
- Text: tips/014-card-delete.md (22.1k characters)

## 019 Scroll cards (effect)

- Also called: 滚动驱动的五种卡片交互, 滚动卡片, 层叠卡片, 卡组飞出, 横向展廊, 封面轮播, 图片展开, 滚动动画, 吸顶堆叠, 视差滚动, 横向滚动
- Applies: Long pages read from top to bottom: landing and product pages, portfolios and case studies, launches, editorial stories, label, event and exhibition pages.
- Signals: A long marketing or product page; a features or steps section with three to five items; a horizontal carousel of work, products or albums; testimonials or picks shown one at a time; a large hero image or video; existing reveal-on-scroll, parallax, Swiper or GSAP ScrollTrigger code.
- Skip: Apps and dashboards people work in, documentation, forms, checkout, and any page people scan or search rather than read through.
- Demo: https://vibedesign.tips/019-scroll-cards/
- Text: tips/019-scroll-cards.md (13.1k characters)
