# 032 Scroll bars

Vibe Design Tips, issue 032. Demo: https://vibedesign.tips/032-scrollbars/

Written in the user's voice: I, me and my mean the user. Where it says to ask first, stop and ask the user before going on.

Make the scroll bars in my product thin, quiet and useful. The system's own bars, when the system shows them always (macOS set to "Always", or a mouse plugged in, and most Windows setups), take about 15px from every scroll area and draw a grey track on every panel; styling them with ::-webkit-scrollbar gives a bar that takes width on macOS too, whatever the setting. The method: keep the browser's own scrolling, hide only its bar, draw a thin bar of my own on top, and follow the system's setting for when bars show. Then let the bar carry information where it helps: a capped thumb length, a sticky bar for wide tables, search matches, landmarks and the current group. Diagnose first, and change only what I approve.

Work only on my product, with what it already has. This is a change to my code, not a demo or a redesign:
- Build the bar once, as a shared scroll area component, then use it in the places I approve.
- Scrolling itself stays native: wheel, trackpad momentum, keyboard, touch, scroll anchoring and find-in-page keep working. Never reimplement scrolling with transforms, and do not confuse this with list virtualisation.
- Use my components, colours and conventions. Do not add a dependency or a scroll library unless I ask.
- Every value below comes from a working demo and is a default, not a requirement.

0. Start from what exists
- Find every scroll area: the page, sidebars and navigation, lists, chat or document views, tables and other wide content, menus, selects and popovers, dialogs, code blocks, text areas.
- For each, note how it scrolls, whether it is long, grouped, searchable or wide, and what its bar looks like today, with the system set to show bars always and when scrolling.
- Find any scroll bar styling already there (::-webkit-scrollbar, scrollbar-width, scrollbar-color, a library), the framework, the colour tokens, dark mode, reduced motion and high contrast support.
- Report one row per area: where, what shows now, what is wrong, and which parts of sections 1 to 7 would apply. Ask me which areas and which parts to change; change only those.

1. The bar
- On the scrolling element: scrollbar-width: none (and ::-webkit-scrollbar { display: none } for older WebKit). Do not style ::-webkit-scrollbar itself.
- Over its edge, outside the scrolling content, a hit zone 16px deep along the edge, holding a track and a thumb. The bar does not take layout width.
- Thumb: 4px wide, 3px from the edge, 3px from each end of the track, fully rounded, ink at 40%. While the pointer is over the hit zone: 8px wide at 50%, over an 8px track at 6%; while dragged, 60%. Width and colour change over 150ms.
- The thumb's length is the share in view times the track, at least 32px. Its position follows the scroll position on every frame. When the length changes because content or rules changed, ease it: len += (target - len) x (1 - e^(-14 dt)); scrolling only moves it.
- Interaction: dragging the thumb scrolls in proportion; clicking the track pages by 90% of the view, eased over about 260ms. The bar is aria-hidden and not focusable: the scrolling element itself stays the focusable, scrollable element.
- Keep content clear of the hit zone: give the content right padding of at least 16px, or nothing at that edge can be clicked or selected.
- Inside a menu or popover, give the list a 10px lane on the bar's side (padding-right: 10px) and put the thumb in its middle, 6px from the highlight of the rows and 6px from the menu's edge, so the thumb never sits on a row's highlight.

2. Follow the system setting
- Measure, do not guess by platform: a hidden probe element with overflow: scroll; if offsetWidth - clientWidth > 0 the system draws classic bars ("Always"), if 0 it draws overlay bars ("When scrolling"). Measure again on resize and when the window regains focus.
- "Always": the bar stays shown.
- "When scrolling": the bar is hidden at rest (opacity 0, still taking pointer events); it shows while the position changes, whoever changed it, while the pointer is over the hit zone and while dragging, and fades out 800ms after the last of these, over 200ms. Thumb at 30% here.
- macOS "Automatically based on mouse or trackpad" reports one or the other depending on the device, so the measurement covers it. Most Windows browsers report classic bars, so the thin bar stays shown there. On Linux it depends on the desktop and the browser (GNOME's overlay bars, for one, are followed by Firefox but usually not by Chrome). Phones and tablets report overlay bars; see Touch in section 8.
- The web cannot read the system setting itself, only what the browser does with it. Following that measurement keeps my bars in step with every other page in the same browser, even where the browser ignores the system's switch.

3. Cap the thumb's length
- When the content is only a little taller than the view, the thumb fills most of the track and reads as a heavy block. Cap its length at 40% of the track; the floor stays 32px.

4. A sticky bar for wide content
- A table or other wide block with its own horizontal scroll keeps its bar at its own bottom, out of view while the block is taller than the view. Make that bar position: sticky; bottom: 2px inside the vertical scroll area, so it stays at the bottom of the view while any of the block is in view.
- While stuck over content, draw its thumb solid and light (an opaque light grey, #d6d6d6 on white, with a 2px ring of the surface colour) so text does not show through; back to the normal thumb when pointed at, dragged, or no longer stuck.

5. Search matches on the track
- With in-page search open, mark every match on the vertical track at its position: 12 x 4px, fully rounded, in the highlight colour, 1px from the edge; the current match in the stronger highlight colour; 16px wide on hover; a hit area of 5px around it.
- Hover shows a card beside the track: the words around the match (about 30 characters before and 44 after, cut at word boundaries, with ... where cut), the match highlighted, and a small tag for where it is when that helps ("Table header"). No counters or "Match 3 of 6" line.
- Click goes to that match: scroll it to 35% of the view over about 420ms and make it current in the search bar.

6. Landmarks on the track
For long views with a structure (a chat's turns, a document's headings, a feed's days):
- One tick per landmark on the track: 8 x 3px, 14px from the edge, ink at 22%; the one being read (the last landmark above 30% of the view) at 55%.
- Hidden at rest. They show when the pointer is over the hit zone or the thumb is dragged, fading in over 180ms, 30ms apart from the top.
- Ticks near the pointer grow, like a dock: width 6 + 20 x k^1.6 px, k = max(0, 1 - |pointer y - tick y| / 100).
- Hover shows a card beside the track: for a chat turn, the question and the start of the answer (whole sentences, at least 40 characters, two lines at most), plus a tag for what the answer holds ("Table with 17 rows"); for a heading, its title and first line. No numbering.
- Click scrolls the landmark to 24px from the top.

7. A position bubble for long grouped lists
- While the thumb of a long list grouped by date, letter or category is dragged, show the group of the row beside the thumb's centre in a small dark pill beside the thumb (15px semibold, 9 x 14px padding), vertically centred on it. It follows the thumb and fades over 140ms when the drag ends.

8. Cards, colour, platforms and accessibility
- Hover cards: 330px wide, 16px padding, 18px radius, white with a 1px hairline and a soft shadow, placed 44px from the edge, centred on their mark and kept inside the view. They show at once; moving from one mark to the next replaces the content.
- Colours: ink at the opacities above on light surfaces; on dark surfaces, the light ink at the same opacities. Match and landmark colours come from my tokens.
- Windows high contrast (forced-colors: active): give the scrolling element its native bar back (scrollbar-width: auto) and hide the custom one.
- Touch: there is no hover, so the pointer rules do not apply. Show the thumb only while scrolling, make it draggable with a larger hit area, or keep the native bar; drop hover cards.
- Reduced motion: no fades or easing on the thumb, marks and ticks; show and hide at once.
- Screen readers: the custom bar, marks, ticks and bubble are hidden; search results and landmarks stay reachable through my own search and navigation.

9. Build
- Web: one requestAnimationFrame loop for all visible scroll areas, reading scrollTop and sizes and writing transforms; ResizeObserver for size changes; stop when nothing is shown or moving.
- Native apps: use the platform's own scroll indicators and the system setting (NSScroller's preferred style on macOS, UIScrollView indicators on iOS, Android's fading scrollbars); adapt sections 3 to 7 as overlays on them.

10. Check
- With the system set to Always and to When scrolling (and on Windows): no area loses width, bars show and hide as the setting says, and nothing under the hit zone is lost.
- A view barely taller than its content: the thumb is at most 40% of the track.
- A wide table taller than the view: its bar is reachable without scrolling to its bottom, and stuck it never makes text hard to read.
- Search, landmarks and the bubble land where they point; dark mode, reduced motion, high contrast, touch and keyboard scrolling checked.
