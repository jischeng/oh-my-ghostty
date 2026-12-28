# 029 Text overflow

Vibe Design Tips, issue 029. Demo: https://vibedesign.tips/029-text-overflow/

Written in the user's voice: I, me and my mean the user. Where it says to ask first, stop and ask the user before going on.

Handle text that runs out of room in my product: every place where a label, a name, a number or a row of items can be longer than the room it gets, at any width, in any language and with real data. An ellipsis at the end is the usual answer everywhere, and often the worst one: it cuts the part that tells items apart, hides that there is more, and leaves no way to read the rest. The rule behind every fix: decide what the reader must keep, let the layout give way first, and when text still has to be cut, cut it where it loses least and make the full text easy to reach. Diagnose first, and change only what I approve.

Work only on my product, with what it already has. This is a change to my code, not a demo, a redesign or a new system:
- Fix things where they are built: in my shared components, styles and tokens first (text, list row, table cell, tabs, menu, select, tooltip, button, card), so every use gets the fix, then in the screens that build their own.
- Use my own components, libraries and conventions (my tooltip, my menu, my tabs, my scroll area, my number and date formatting, my design tokens). Use the platform (CSS, container queries, Intl) before adding code.
- Do not add a dependency, a new component library or a text-measuring library unless I ask. Do not change copy, data or layout where everything already fits; change only what happens when it does not.

0. Read the product first
Find every place where text or a row of items can run out of room. Try the narrowest window and phone width the product supports, the longest real data (names, titles, file names, IDs, amounts) and the longest translation. Look through, at least:
- Names and titles: people, companies, workspaces, projects, channels, chat and document titles, product names, page, dialog and card titles, notification and email subjects.
- Identifiers that share a start: invoice, order and ticket numbers; file names with versions or dates; URLs and paths; branch names and commit hashes; API keys and tokens; bank accounts and card numbers; email addresses; tracking codes.
- Rows of items: tabs, segmented controls, navigation bars, breadcrumbs, toolbars and button groups, chips, tags and filters, avatar stacks, steppers, carousels.
- Lists and tables: rows with a title and a meta line, table columns, sidebars and tree views, menus, selects and comboboxes (the options and the chosen value), autocomplete and search results with highlighted matches.
- Numbers: prices, totals and balances, KPI cards, counts and badges, percentages, dates and times, chart labels and legends.
- Controls with text: buttons, input placeholders, form labels and hints, status pills, toasts and banners, empty states.
- Long text: descriptions and previews clamped to a few lines, comments and messages, user content with long words, URLs or no spaces, mixed CJK and Latin text, emoji.
For each, note what is cut today (where, how, at what width), what is lost, and whether the full text can be reached. Tell me in a few lines what you found.

1. Fixes, by kind
a. Keep what tells items apart. Where items share a start (INV-2026-10-0425 and INV-2026-10-0431; Report-v2-final.pdf and Report-v3-final.pdf; long paths and URLs), cut in the middle and keep the end: a file's version and extension, a path's last folder and file, an ID's last digits, an email's domain. Codes people check by eye (bank accounts, card numbers, keys, hashes) keep both ends and drop whole groups from the middle, never half a group. Measure with the element's own font, cut whole characters (grapheme clusters, not bytes), and for long lists do it once per width, not per frame. Keep the full value for copying, search and screen readers (an aria-label or visually hidden text).
b. Show that there is more, and let it be reached. A list, a row of tabs or chips, a menu or a table that scrolls fades the edge where more content sits (mask-image on the scrolling element), and only while there is more: the fade goes when the reader reaches that end. Rows of tabs, chips and filters scroll as a whole instead of each item being cut. The chosen item stays fully in view, clear of the fade, and each faded edge gets a quiet arrow icon over the cleared edge (not a floating round button), besides wheel, trackpad and keyboard scrolling. Where scrolling is wrong (a toolbar, a nav bar), move the items that do not fit into a "More" menu, last first. Breadcrumbs keep the first and the last two and fold the middle into a menu. Avatar stacks show a few and a +N count. A long name in a menu or select fades into its row instead of ending in an ellipsis, so all rows keep one rhythm.
c. A tooltip only where text was cut. Show the full text in a tooltip only when that element is actually cut (scrollWidth greater than clientWidth, or the cut text differs from the full one), never on text that fits, and never in place of fixing the layout. Use my tooltip component and place it right next to the text: just above it, its start lined up with the text's start and its arrow pointing at it, in the same type. Show it after a short wait (300 to 500ms on hover, at once on keyboard focus); once one has shown, show the next at once while the reader moves along the list. It must not cover the next row the reader is moving to, and it stays inside the viewport. On touch, a long press, the item's detail view or tapping to expand shows the full text. A cut link or button keeps its full text as its accessible name.
d. Give way before clipping. When a container narrows, lower-priority things step back first, in an order set per component, and text is cut only when nothing else is left: a workspace or account switcher folds to its avatar; a search placeholder shortens; secondary buttons drop their labels and keep their icons (the label becomes their tooltip and accessible name); a page or card title wraps to two lines instead of being cut; secondary details (a comparison note, a meta line, list avatars) go before the primary text; a status pill becomes a coloured dot, with its label kept for screen readers; a sidebar collapses to icons. Decide this with container queries on the component (or my layout's breakpoints), so a component in a narrow column behaves as it does on a narrow screen, and write the order down in the component.
e. Numbers are never cut. A figure that does not fit first shrinks a little (to about 85% of its size), then switches to a shorter format from my formatting (Intl.NumberFormat with compact notation: €128.4k; fewer decimals), with the exact value in a tooltip and in the accessible name. Figures in one row or column change size and format together, so they stay comparable. Dates shorten by format (12 Oct 2026, 12 Oct, 12/10), never by cutting characters.
f. Long text. Multi-line previews clamp to a set number of lines (line-clamp) with "Show more" where the reader may want the rest. A long word, URL or string without spaces breaks inside its box (overflow-wrap: anywhere) instead of widening the layout. Flex and grid children that hold text get min-width: 0, so they shrink instead of overflowing. The ellipsis follows the text's direction in right-to-left languages, and nothing is cut inside an emoji sequence.
g. Plain ellipsis, done right. Where cutting the end is right (a description, a name whose start is what matters), use overflow: hidden, white-space: nowrap and text-overflow: ellipsis on the element that holds the text, with min-width: 0 up to its container, and add the tooltip from 1c.

2. Rules
- Decide for each piece of text what must stay readable, and cut only the rest.
- Let the layout give way (wrap, fold, drop, shorten) before cutting text; cut last.
- Never cut a number, a status, or the part of a name that tells it from its neighbours.
- Every cut text can be read in full: on hover or focus, by a tap on touch, and by screen readers.
- Show that there is more, and only while there is.
- Test with the longest real data and translation, never only with sample text.

3. The report
Before changing anything, give me one table, one row per place:
| Where | Component | What is cut now, and at what width | What is lost | Fix (1a-1g) | Shared or local |
Then list the shared changes (in which components, styles or tokens) separately from the per-screen ones, and say what each shared change also fixes elsewhere. Ask me which rows to change, and change only those.

4. Check the result
- Drag every main screen from its widest to its narrowest width, and try a phone: things give way in the planned order, and text is cut only after that.
- Fill names, titles, file names and IDs with the longest real values; switch to the longest translation, and to a right-to-left language if the product has one.
- In every list of similar items (invoices, files, versions), items can still be told apart at the narrowest width.
- Hover and focus every cut text: a tooltip shows next to it, soon, and the next one at once; text that fits shows none.
- Scroll every tab row, chip row, list and menu to both ends: the fade shows only where more sits, the chosen tab stays clear of it, and the arrows work.
- No number, status or date is cut at any width.
- A screen reader reads the full text of every cut element.
