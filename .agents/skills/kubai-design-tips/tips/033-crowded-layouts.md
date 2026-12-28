# 033 Crowded layouts

Vibe Design Tips, issue 033. Demo: https://vibedesign.tips/033-crowded-layouts/

Written in the user's voice: I, me and my mean the user. Where it says to ask first, stop and ask the user before going on.

Arrange the crowded screens in my product: detail panels, list and board cards, settings pages, forms, toolbars and dialogs, wherever a dozen or more elements share a small area. The usual build writes every fact as a "Label: value" line, puts a box with a heading round every part and lines up every action as a button of the same weight: every element is there, but the reader cannot see the structure. Four principles fix it: groups are separated with the weakest means that works; things people look for by position keep a fixed place; short facts of one kind form blocks; and each piece of information takes the component that suits its kind. Nothing is removed: whatever is folded away stays one hover, click or menu away. Diagnose first, and change only what I approve.

Work only on my product, with what it already has. This is a change to my code, not a demo, a redesign or a new system:
- Fix things where they are built: in my shared components, layout primitives and tokens first (panel, card, list row, property list, toolbar, section, divider), so every use gets the fix, then in the screens that build their own.
- Use my own components, icons, menus, avatars, tooltips and design tokens. Use the platform (CSS grid, subgrid, container queries) before adding code.
- Do not add a dependency or a new component library unless I ask. Do not change copy, data or features; change where things sit, how they are grouped and how groups are separated.

0. Read the product first
Find the densest screens: detail panels and drawers, list and board cards, table rows with many fields, settings and profile pages, dashboard cards, forms, headers and toolbars, dialogs. For each, list every element (title, IDs, status, owner, members, dates, tags, counts, progress, description, files, actions, meta) and note:
- where it sits now;
- which facts are written as "Label: value" lines, one to a row;
- how many buttons share one weight, and where the main action is;
- how the parts are separated: boxes, boxes in boxes, lines, fills, headings that only label a box.
Tell me in a few lines what you found.

1. Separate groups, lightest first
Space, a line, a fill and a border separate with rising strength and rising noise. Separation carries no information of its own, so use the smallest difference that is still seen.
- Space: the gap between groups is clearly larger than the gap inside a group, about twice. This is the default.
- Line: a 1px hairline between items of one group; where items have icons, it starts at the text. No heavier line between groups.
- Fill: a pale fill for one group that must stand apart (a properties block, a sidebar section, a settings group). Lines may sit inside it; no border round it. The text inside keeps the panel's left edge: pull the fill out by its own padding.
- Border: only round things that are objects on their own: inputs, selectable or draggable cards, files, popovers.
- One kind of separation per area, never a box in a box. Drop headings whose only job is to name a box when the content says what it is; keep quiet headings where the content needs one.
- Lists: rows divided by lines, with a fill for the chosen row, rather than a bordered card for every row, unless the cards are dragged or picked as objects.
Nested containers keep their corners concentric: the inner radius is the outer radius minus the gap between them (a round control sits in a corner as a circle of that radius). A piece set at least a corner radius in from the edge is free of this.

2. Give fixed things fixed places
People find what they use often by where it is, not by reading. Once a place carries a meaning, the label that said it becomes noise. Corners are the easiest places to remember.
- In a card or list row: what it is top left (the title), how it stands top right (status, priority), its owner or next action bottom right, its date and ID bottom left.
- In a panel, drawer or dialog: the ID or breadcrumb top left, the tools and close top right, the one main action bottom right in a footer that stays put.
- The same thing goes in the same place on every screen. Then drop "Status:"-style prefixes wherever the value says what it is; keep a label only where the value alone is ambiguous.

3. Group short facts into blocks
People scan in groups, not single elements: items close together read as one group, so fourteen lines become three units once grouped.
- Short facts of one kind that are read together (status, priority, owner, members, dates, progress, amounts) join one block: two or three columns, label above value, columns aligned, no box inside the block. Facts scattered over a row of tags, a list of lines and the footer move into it.
- Long text (descriptions, notes) always gets a full row. Files, images and linked items sit side by side as tiles.
- The block drops to two columns, then one, as its container narrows (container queries), instead of cutting text.

4. Match each component to the kind of information
The same fact can be text, a graphic or a control. Pick by its kind: a set of people, a ratio, a state that can change, a long collection. Rank actions by how often they are used.
- a list of people: an avatar stack with +N, the names on hover;
- progress written out: a short bar with "6 of 10";
- a status as text plus an Edit button: a select or menu that shows the status and changes it;
- many coloured tags: the first few, in a neutral colour, then +N;
- a row of equal buttons: one main button, two or three icon buttons for frequent actions (each with a tooltip and an accessible name), and a More menu for the rest; destructive actions in the menu keep their confirmation;
- a "View details" button on a card: the whole card is the link;
- Edit buttons for single fields: fields that edit in place, where my product supports it.
Every piece of information stays reachable: by hover, click, menu or detail page, and for keyboard and screen readers.

5. Smaller alignment rules on the same screens
- Text of different sizes in one row (a price and its unit, a figure and its change, a title and a "View all" link) aligns on the baseline (align-items: baseline), not the top or the centre.
- Tables: text columns align left; number columns align right with tabular figures and the same number of decimals; each header follows its column; never centre a whole table.
- Cards side by side are the same height with their buttons pinned to the bottom; use subgrid where their rows must line up.
- Centre only one or two short lines (empty states, button labels); body text and lists align left. A play triangle moves right by about a sixth of its width to look centred.

6. The report
Before changing anything, give me one table, one row per screen:
| Screen | Elements | Separation now -> proposed | Fixed places | Blocks | Components | Shared or local |
Then list the shared changes (in which components, layout primitives or tokens) separately from the per-screen ones, and say what each shared change also fixes elsewhere. Ask me which rows to change, and change only those.

7. Check the result
- Every element is still there, or one hover, click or menu away; keyboard and screen readers reach all of it.
- The same things sit in the same corners on every screen; each panel has one main action.
- At the narrowest width, blocks drop columns and nothing is cut.
- No box sits in a box; count the borders before and after.
- Dark mode keeps the fills and lines visible; right-to-left languages mirror the corners.
