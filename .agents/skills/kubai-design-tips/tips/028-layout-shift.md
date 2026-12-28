# 028 Layout shift

Vibe Design Tips, issue 028. Demo: https://vibedesign.tips/028-layout-shift/

Written in the user's voice: I, me and my mean the user. Where it says to ask first, stop and ask the user before going on.

Remove layout shift from my product: every place where something already on screen moves after it has appeared, whether because something near it changed size, something was inserted before it, or a font or style arrived late. Text being read gets pushed away; the button about to be pressed moves out from under the pointer. The rule behind every fix is the same: an element takes the same room in every state it can be in (loading, loaded, empty, chosen, busy, done, with an error, translated, in another theme), and changes happen inside that room; where a size really has to change, it eases to the new size instead of jumping. Diagnose first, and change only what I approve.

Work only on my product, with what it already has. This is a change to my code, not a demo, a redesign or a new system:
- Fix things where they are built: in my shared components, styles and tokens first, so every use gets the fix, then in the screens that build their own.
- Use my own components, libraries and conventions (my image component, my skeletons, my button, my form field, my tabs, my toast, my design tokens). Use the platform (CSS, HTML attributes) before adding code.
- Do not add a dependency, a new component library, a skeleton system or a layout-shift monitor unless I ask. Do not change how anything looks or behaves once it has settled; change only how much room it takes while it changes.

0. Read the product first
Find what changes size or appears after the first paint, and what moves because of it. Look through, at least:
- Media: images, avatars, logos, thumbnails, background images, video and audio players, iframes and embeds (maps, social posts, payment and video widgets), ad slots, charts and canvases that size themselves after their data arrives, icons that load as images or fonts.
- Content that loads: lists, tables, grids and feeds; cards; search results and their counts; comment threads; dashboards' widgets; pages that render on the server and change on the client (hydration, feature flags, A/B tests, user-specific content); infinite scroll and "load more"; empty states that turn into content; skeletons and spinners that are replaced.
- Text: web fonts swapping in; translated strings longer than the original; labels that change ("Follow" / "Following", "Copy" / "Copied", "Show more" / "Show less"); relative times ("just now" / "2 minutes ago"); names and titles that load; text that turns bold or changes size when chosen or hovered; truncation that kicks in late.
- Numbers: prices and totals, counts and badges (9 becoming 10), likes and views, timers and countdowns, progress percentages, scores, stock or rate figures, chart axes and legends.
- Controls with states: buttons with loading, success or copied states; toggles such as follow, like, save and subscribe; tabs, segmented controls, navigation and filters marked by weight; dropdowns and selects whose label is the chosen option; chips and tags added or removed; steppers; accordions and "read more"; search fields that widen.
- Forms: validation errors, helper text, character counters, password-strength meters, success messages, fields that appear depending on another, autofill.
- Things inserted into the flow: cookie and consent banners, announcement bars, "new posts" bars, install prompts, toasts and alerts placed in the flow, sticky or hiding headers whose height changes, the on-screen keyboard on phones.
- The page itself: scrollbars appearing, scroll locking for dialogs, layout that changes after a font, a stylesheet or a script arrives, breakpoints decided by script, hover and focus styles that add borders or padding.
For each, note what triggers it and what moves. If the product runs in a browser, record a page load and the main flows with Chrome DevTools (Performance panel's Layout shifts track; Rendering > Layout shift regions, which flashes what moved) and note the worst ones and the page's CLS. Tell me in a few lines what you found.

1. Fixes, most common and most harmful first
a. Media. Give every img and video width and height attributes, or its box aspect-ratio and object-fit; give embeds, maps, players, charts and ad slots a fixed size or aspect-ratio before they load. Show my existing placeholder or skeleton in the reserved room (a pale surface, a slow light sweep, or a small blurred preview) and fade the content in over it. Avatars and logos keep their size whether the image loaded or a fallback shows.
b. Buttons and controls whose label or icon changes. Do not reserve the width of the longest label: the shorter ones would sit in empty room. While the control is busy (saving, sending, following), hold the width it had when pressed, set from its own measured width, and show only a spinner, centred, in place of the label; keep the height too. When it settles on a label of another length (Follow / Following, Save / Saved, Show more / Show less), measure the new label and ease the control's width to it over about 240ms on an ease-out, cross-fading the old label out and the new one in, so what sits beside it glides instead of jumping; with reduced motion, change at once. Controls that flip often (play/pause, like) use labels of about the same length, or change only icon and colour. Where a control's width changes, put it at the end of its row, next to free room, when the layout allows.
c. Messages under fields. Keep a line under each field that can show one: a hint when there is one, empty room otherwise, replaced by the error in the same place. Counters and strength meters have their room from the start. A message longer than its room wraps inside room planned for it, or goes in a tooltip. Fields that appear depending on another reveal with an animated height, not a jump.
d. Numbers. Give every number that changes, and every column of numbers, font-variant-numeric: tabular-nums. Where the number of digits can change (9% to 10%, 99+ badges, prices), give its box a min-width in ch for the longest value and right-align it when what follows must stay put. Badges keep one size from 1 to 99+.
e. Text marked by weight or size. Keep each tab, filter or nav item at its bold width: .tab { display: inline-grid; } .tab::after { content: attr(data-label); font-weight: 700; height: 0; visibility: hidden; overflow: hidden; }, or mark the chosen item with colour, a background, an underline or a variable font's grade instead. Hover and focus never add borders or padding that change size: use outline, box-shadow or a border that is always there but transparent.
f. Content that loads. Skeletons and placeholders match what replaces them: the same line heights, image ratios and number of rows, using my components in their loading state. Lists that update while being read keep the reader's position (overflow-anchor, or anchor the scroll on the item in view) and add new items at the end or behind a "show new" control. Empty states take about the room of the content that replaces them. What the server renders matches the first client render.
g. Inserted UI. Banners, cookie notices, "new posts" bars and toasts float over the content, or have their room reserved from the start, or are inserted only below what the reader can see. Sticky headers keep one height; if they shrink on scroll, the content does not move with them.
h. Fonts. Match the fallback to the web font with @font-face size-adjust, ascent-override, descent-override and line-gap-override (or the font tooling my framework already has), preload the main font, and use font-display: optional where a late font is not worth a jump.
i. Scrollbars and scroll locking. Use scrollbar-gutter: stable on scrolling elements (html for the page); when a dialog locks scrolling, keep the gutter so the page does not move sideways.
j. Movement that is meant. An accordion opening, a list item added or removed, toasts stacking: the elements around them should move, so animate that movement (height, grid rows or a transform) on my motion tokens instead of letting it jump.

2. Rules
- Decide every element's room from its largest state, not its first one; controls whose label changes are the exception (1b).
- Change size only on purpose, and animate it when it is on purpose.
- Use transforms and opacity for things that appear or move; they do not push other elements.
- Never switch an element between display: none and shown inside the flow without reserving its room.
- Check text against my longest translation, not only the language I write in.

3. The report
Before changing anything, give me one table, one row per jump:
| Where | Component | Triggered by | What moves, and how far | Fix (1a-1j) | Shared or local |
Then list the shared changes (in which components, styles or tokens) separately from the per-screen ones, and say what each shared change also fixes elsewhere. Ask me which rows to change, and change only those.

4. Check the result
- Throttle the network (Slow 4G) and the CPU, and reload each main page: nothing below an image, an embed, a font or loaded data moves when it arrives.
- Go through every tab bar, filter and navigation: nothing moves when another item is chosen or hovered.
- Watch every updating number: nothing beside it moves, including when the number gains a digit.
- Press every control that changes its label: it keeps its width while busy, and its neighbours glide, never jump, when the label changes.
- Submit every form with errors and with success: what is below stays put.
- Open and close dialogs and menus: the page does not move sideways.
- Try the longest translation and a narrow phone width.
- Each page's CLS is under 0.1. CLS leaves out shifts that come within half a second of a click or key press, so it does not show a button that widens when pressed, an error that appears on submit or a tab that grows when chosen, though they move what is under the pointer. Check those with Rendering > Layout shift regions on (the main flows should flash nothing) and by eye, one by one.
