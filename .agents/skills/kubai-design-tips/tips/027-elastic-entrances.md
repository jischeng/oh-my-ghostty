# 027 Elastic entrances

Vibe Design Tips, issue 027. Demo: https://vibedesign.tips/027-elastic-entrances/

Written in the user's voice: I, me and my mean the user. Where it says to ask first, stop and ask the user before going on.

Refine how things come into view in my product: every component and module that appears, opens, expands or is replaced. That covers overlays (menus, submenus, dropdowns, popovers, tooltips, hover cards, dialogs, sheets, drawers, command palettes, previews opened by a click), floating toolbars, toasts and banners, accordions and expanding sections, lists, grids and cards as they load or change, tab panels, and page or route changes. An entrance is never only a fade or a slide: movement, deformation and opacity work together, and so do the elements around the one that enters. A tuning panel shows the key numbers as sliders, set to the defaults below, so I can tune them live on my own screens. Diagnose first, and change only what I approve.

This is a change to my product, not a demo. Work inside my code, on my stack, with my components and motion tokens. Keep what each element shows, where it ends up and what triggers it; change only how it comes in, goes out and moves what is around it. Do not add a dependency without asking. Every value below is a default to start from.

0. Read the product first
- Find everything that appears or changes in place, and the component behind each: my own, or a library (Radix, Headless UI, Floating UI, MUI, Ant Design, Motion / Framer Motion, React Spring, View Transitions, SwiftUI, Compose).
- For each, note what triggers it (a button, a row in another menu, hover, a shortcut, a click on content, a text selection, data arriving, navigation), which way it comes from (down, up, a side, an edge of the window, centred, the point clicked), its size, what around it should react, and how it animates today: transform, origin, duration, curve, opacity, and whether a close interrupts an open cleanly.
- Find the motion tokens (durations, curves, springs), how reduced motion is handled, and my slider, segmented-control and panel components, if any.
- Tell me in a few lines what you found, then ask me where the tuning panel (section 4) should live: only in development (recommended), behind a toggle, or not at all.

1. Five principles for every entrance
a. A little bounce, sized to the element. Small things that open from a trigger (menus, popovers, small dialogs, chips) may run a few percent past their end and settle. The larger the element, the less it bounces: about 3% of its size at most for a large window, none for sheets, drawers, full panels and pages. Text never bounces on its own, and the page behind never bounces.
b. Come from where it was triggered. Put the transform origin on the trigger's side (the corner by the button, the edge by the parent, the point clicked) and start 6-8px back toward it. Squash it along the way it opens, about 0.86 along that axis and 0.96 across it, and turn the squash and the offset with the direction when it flips. An element with no trigger (a centred palette, a page) scales evenly instead; one that slides in from an edge comes from that edge.
c. Fast, and smaller the faster it is. Use fast-in, slow-out curves: cubic-bezier(0.22, 1, 0.36, 1) by default, cubic-bezier(0.2, 1.45, 0.35, 1) where a small overlay should bounce. Most entrances take 150-360ms. Opacity finishes in about half the transform's time, so the element is fully shown before it settles. The shorter the motion, the smaller its change: a 120ms entrance moves at most 4px and scales from 0.98; a 360ms one may squash to 0.86. Leaving is shorter, about 140-160ms on ease-in, with no bounce.
d. Related elements move with it. Behind a dialog or preview, the content recedes to scale(0.95) and blurs about 4px over 360ms on cubic-bezier(0.2, 0.9, 0.1, 1), into its own background colour, without a bounce. Elements that share the space make room on the same curve and time as the one entering: the content under an expanding section moves down with its height, list items close up or open a gap, a stack of toasts shifts. An element that continues from one state to the next (a card that opens into a page) moves as one rather than being swapped.
e. Container first, content after. The surface or container leads; the content inside starts 20-30ms later, sliding in from 4% of the width (6-10px) and from opacity 0.72 or 0; the items of a list or grid follow 20-40ms apart, up to about eight, then the rest together. The lag between the layers gives the give.

2. Measured presets
a. Menu or dropdown below or above its trigger: origin the corner nearest the trigger; from translateY(-6px) scale(0.96, 0.86), the offset pointing back toward the trigger; transform 360ms cubic-bezier(0.2, 1.45, 0.35, 1) (about 6.6% past the end); opacity 170ms ease.
b. Submenu to one side: from translateX(-8px) scale(0.88, 0.98) with origin left center when it opens to the right; translateX(8px) and origin right center when it flips left. Same curve and opacity as a.
c. Panel centred on the window (command palette, search, centred dialog): origin center, from translateY(8px) scale(0.94); a spring with a damping ratio of about 0.68 landing in 180ms (about 5% overshoot), as CSS linear(0, 0.0617, 0.2047, 0.3798, 0.5541, 0.708, 0.8325, 0.9253, 0.9888, 1.0278, 1.0478, 1.0542, 1.0518, 1.0446, 1.0352, 1.0256, 1.0171, 1.01, 1.0047, 1.0011, 1), falling back to 150ms cubic-bezier(0.18, 1.32, 0.32, 1); opacity 80ms ease-out. If it opens more than about 280ms after the key press, show it at once without the entrance.
d. Window opened by a click on content (link or file preview, image viewer, card detail): origin the point clicked, clamped inside the window; from scale(0.78) on a spring with stiffness 600 and damping 26 (about 540ms, about 3% overshoot in size); opacity 110ms ease-out. The content behind recedes as in principle d. The window's own buttons follow 60ms later from scale(0.7) on a softer spring (stiffness 640, damping 38).
e. Toolbar over content (text selection, floating actions): no overshoot. The surface fades in over 140ms and settles from translateY(-3px) scale(0.96) over 160ms, both ease. Its material widens from 0 over 240ms, the content area 20ms behind over 260ms, and the buttons slide in from 6-10px to the left, from opacity 0.72, over 280ms starting 30ms in, all on cubic-bezier(0.22, 1, 0.36, 1).
f. Tooltip and hover card: from the side of the trigger, translate 4px toward it and scale(0.97), 140ms cubic-bezier(0.22, 1, 0.36, 1), opacity 100ms. No bounce.
g. Accordion or expanding section: the height grows from 0 to its content (interpolate-size: allow-keywords, grid-template-rows from 0fr to 1fr, or a measured height) over 280ms cubic-bezier(0.22, 1, 0.36, 1), and what is below moves with it. The content fades in and slides 6px down, starting 40ms in; the chevron turns on the same curve. Collapsing takes 200ms, the content fading out first.
h. List, grid or cards loading or changing: items rise 8px and fade in, 30ms apart, about eight at most, the rest together. A new item opens its own height from 0 while the others make room, then fades in; a removed one fades, then closes its gap.
i. Toast or banner: from the edge it lives on, 12px out and scale(0.96), on a spring with stiffness 600 and damping 30; the toasts already shown shift on the same spring.
j. Tab panel, sheet, drawer or page change: the outgoing view fades out over 120ms and moves 8px away from the direction of travel; the incoming one comes 8px from that direction over 240ms on cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms. Sheets and drawers slide from their edge with no overshoot, the page behind receding as in principle d.

3. Rules for every one
- Animate transform and opacity (and heights or widths where the layout must move), and clear will-change when the motion ends.
- A close or a new open interrupts the running motion from where it is, never from its start; opening and closing quickly never leaves an element stuck part-way, half transparent or in the wrong place.
- When an element is already placed with a transform (centring with translate(-50%)), add the entrance on top of it (the Web Animations API with composite: 'add') so it lands where it was.
- Springs: in CSS, sample the spring into linear() so it runs on the compositor. Libraries that take stiffness and damping (Motion, React Spring) use the numbers above with mass 1; SwiftUI and Compose take the damping ratio and a duration or response.
- Reduced motion: no squash, offset, stagger or bounce; opacity only, and layout changes happen at once.

4. The tuning panel
- A small floating panel that tunes the entrances live on my real screens. A tab for each kind my product uses (the presets in section 2); under the tabs, one row per value: its name, a slider with the default marked on the track, and the value with its unit in a box.
- Rows, defaults and ranges:
  - Menu: Squash, the height it starts at, 0.86 (0.5-1); Offset 6px (0-24); Bounce, the curve's overshoot: cubic-bezier(0.2, y1, 0.35, 1) with y1 1.45 (1-2.2), shown as its overshoot, +6.6% (0-33%).
  - Submenu: Squash, the width it starts at, 0.88 (0.5-1); Offset 8px (0-24); Bounce as for menus.
  - Panel: Start scale 0.94 (0.6-1); Damping ratio 0.68 (0.35-1).
  - Preview: Start scale 0.78 (0.5-1); Damping 26 at stiffness 600 (16-50).
  - Toolbar: Lag, how far the buttons trail the surface, 30ms (0-120), the content area trailing by two thirds of it; Slide 10px (0-40).
  - For the other kinds: Duration, Offset and Stagger, at the values above.
  - On every tab: Speed, a factor on every duration, 1 (0.5-2).
- Beside the tabs, a speed switch (1x and 0.25x) and a Replay button that plays the current element again at that speed; letting go of a slider replays it too. A Reset button, shown only once something has moved, puts the kind back to its defaults.
- Under the rows, the curve: progress over time, with the overshoot's peak marked and its time in ms; it changes as the sliders move.
- The panel writes the same motion tokens the components read, and a Copy button copies the current values in my project's token format, so what I settle on goes back into the code.
- Use my slider and segmented-control components if I have them; otherwise a plain range input with an outlined track filled up to the value, an upright handle and a number box beside it, and tabs with a sliding knob.

5. The report
Before changing anything, give me one table, one row per element:
| Element | Triggered by, from where | Preset (2a-2j) | Today (transform, origin, duration, curve, what moves around it) | Change |
Then list the shared changes (motion tokens, a spring helper, a stagger helper, the surface components) separately from the per-element ones. Ask me which rows to change, and change only those.

6. Check the result
- Slow everything down (DevTools' animation panel at 25%) and check each element: it comes from its trigger, squashed along the way it opens, is fully visible before it settles, and bounces no more than its size allows.
- A submenu that flips to the left squashes and offsets from its right edge; a preview grows from the exact point clicked; the page behind never bounces.
- Content under an accordion, items around a new list entry and stacked toasts move on the same curve as the element that changed, with no jump.
- Containers lead and their content follows; lists stagger and stop staggering after about eight items.
- Opening and closing quickly many times never leaves anything stuck, half transparent or in the wrong place.
- With reduced motion on, everything only fades.
- Every slider moves its element live; Reset brings back the defaults above.
