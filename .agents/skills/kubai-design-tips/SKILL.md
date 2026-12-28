---
name: kubai-design-tips
description: UI design rules and effects with exact values (Kubai's Vibe Design Tips). Use whenever the user builds, fixes, reviews or polishes an interface, even if they name no tip and describe only a symptom. Covers buttons, menus, dropdowns, tooltips, dialogs, drawers, toasts, forms, switches, selects, tabs, cards, scroll bars, corner radii, design tokens; hover delays, easing, open and close animation, page transitions, drag and drop, delete, scroll effects; loading, skeletons, empty and error states; changing numbers, streamed AI text, agent status, chat bubbles, generated images; wrapping, truncation, Chinese typography, layout shift, crowded screens, docs pages, mobile web, Safari, home screen icons and installed web apps; glass, holographic, glow, ASCII and 3D card effects. Also when they give a tip's number or name. 做界面、改界面、诊断界面质感时使用，只描述一个小问题也算，如“数字一变旁边就晃”“弹窗被挡住”“悬停提示太慢”；也可以按期号或名称指定，如“019”“液态玻璃”。
---

# Vibe Design Tips

Design rules and effects from Kubai's series "999 tips to make your vibe-coded product feel crafted" (vibedesign.tips). Each tip has a live demo and a full text written in the user's voice: in a tip, I, me and my mean the user.

The catalog also holds a few notes: rules from Kubai's other posts, outside the numbered series. A note has no demo; it links to the posts it comes from. Treat a note like a tip.

## Where the tips are

Paths below (catalog/index.md, tips/017-loading-states.md, notes/popover-origin.md) are relative to the folder that holds this file.

Always start with catalog/index.md: it lists every point each tip covers. Then read only the tips, or for a review the category pages, that the task needs. Never decide from a tip's title, or from memory, that no tip covers something.

## Three ways in

**A. The user names a tip or an effect, or asks about one thing** ("add liquid glass", "019", "给首页加滚动卡片", "the tooltip takes too long to show", "数字一变旁边的字就晃").
Most requests are of the second kind: they describe a symptom, a component or a wish, and the answer is one point inside a tip whose title says nothing about it.
1. Restate the request as what is on screen, what happens to it and when (a number, changes width, on update).
2. Read every line under "Find a tip" in catalog/index.md and match by meaning, on names and on the points after "Covers". Do not stop at the first line that shares a word with the request: a dropdown that is cut off, one that opens from the wrong corner and one that should be a segmented control belong to three different tips.
3. Take every tip that answers the request, usually one to three, and read their texts. If a request has several parts, do this for each part.
4. If no line fits, search the text of tips/ and notes/ for the thing and its synonyms, in English (the texts are in English) and with the CSS property or component name. Only when that finds nothing, say that no tip covers it, then help without one.
5. Say in one line which tips you are using. For one point, follow only the sections that answer it, and skip the tip's product-wide survey, report and questions that do not bear on it. For a whole tip or effect, follow all of it, including the questions it says to ask first.

Ask which tip the user means only when they gave a name that fits several and the request does not settle it. If the Skill was started with nothing but a tip's number or name, this is the way in.

When the user is building or changing a screen without asking for tips, look up its parts the same way and apply the rules that fit as you write the code. Leave effects out unless they ask for one.

**B. The user asks for a review** ("what could feel better in this app?").
1. Read the product: platform and stack, the main screens, shared components, tokens and motion. Tell the user in a few lines what you found.
2. Read catalog/index.md and every category page that has rules, not only those whose title seems to match. Check every rule against its signals in the code. Consider an effect only where the product has the place it fits.
3. Report a table of at most 8 rows, the most value for the least work first: where, what happens now, what to change, the tip (with its demo link, or a note's source link), and the size of the change (S, M or L). Then say in one line what you checked and found fine, and name anything no tip covers.
4. Change no code. Ask which rows to take on.

**C. Turn the chosen rows into tasks.**
For each row, read the tip's full text and write `kubai-tasks/<NNN-name>.md` in the project: the goal; the files and components involved; the tip's open questions, each with a default picked for this product; the steps; and how to check the result. Then ask whether to start one now.

## Rules

- The values in a tip are defaults to start from; fit them to the product.
- Do not paste a tip's full text to the user; quote only what a decision needs.
- Give the demo link whenever you suggest a tip, so the user can see it first; for a note, give its source link.
- Do not suggest an effect the product has no place for, and do not invent tips.

## While making changes

- Build on what the product has: its tokens, components and the names its component library uses. Keep the styles and behaviour the code already sets, unless the tip says to change them.
- Change shared components and tokens rather than adding one-off styles. If a fix would repeat in several places, make it a reusable component first.
- After each change, tidy the code you touched instead of stacking patches on it.
- Check the result in the running product or a browser (devtools, screenshots, the DOM) before calling a task done. To check one component, render it alone on a temporary page and look at its layout, spacing and motion there.

## Version and updates

The version is in VERSION next to this file; a copy without it is an older download from vibedesign.tips. When the user asks to update this Skill, or which version they have, follow https://raw.githubusercontent.com/kubai087/vibedesign-skills/main/INSTALL.md (if GitHub cannot be reached, https://vibedesign.tips/downloads/INSTALL.md). Do not check for updates unasked.
