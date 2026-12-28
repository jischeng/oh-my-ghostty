# 035 Number Transitions

Vibe Design Tips, issue 035. Demo: https://vibedesign.tips/035-number-transitions/

Written in the user's voice: I, me and my mean the user. Where it says to ask first, stop and ask the user before going on.

Animate the numbers in my product when they change: balances and totals, prices, quantities, counts, stats, countdowns. Most products either swap the old value for the new one in a single frame, so the change goes unseen, or use one count-up for everything. A number's change should show which way it went and roughly by how much, without slowing anyone down or moving the layout. Here each number gets the transition that suits who changed it and how, from six: Odometer, Count up, Slide, Pop, Blur morph and Flip, or none at all.

Work only on my product, with what it already has. This is a change to my code, not a demo or a redesign:
- Use my components, fonts, colours and number formatting. Do not add a dependency or an animation library unless I ask. A number at rest looks exactly as it does now.
- Every value below comes from a working demo and is a default, not a requirement.

0. Start from what exists
- Find every number that changes while it is on screen. For each: what changes it (the user's own tap, a value pushed from the server, a timer, a filter or range switch, a first load), how often, which way and by how much, and how it is formatted (currency, separators, decimals, units, compact forms such as 10K or 1.2万).
- Find the framework, where numbers are formatted, the fonts and whether they have tabular figures, and how the project handles reduced motion and screen readers.
- Report one row per number: where it is, what changes it, how it changes now, and the effect you suggest from section 1, with the reason in a few words.
- Then ask me, one at a time, with the recommended answer marked:
  1. Which rows to change: the ones where the change itself matters to the reader, such as a balance, a cart, a like or a report (recommended), every row, or the ones I name.
  2. Whether to add the tuning panel (section 5): in development only (recommended), or not at all.
  Change only what I approve.

1. Which effect where
Choose by three questions: who changed the number, which way it moved, and whether its format changed.
- A value that arrives from elsewhere and matters at any size (a balance, an order total, a live figure): Odometer. Each digit rolls up for a rise and down for a drop, so the direction reads at a glance and only the places that changed move.
- A set of figures that appear or change together (a report opening, a week to month switch): Count up, from zero on first view and from the old values after, with any bar or ring that shows them.
- A small number the user steps up or down (a quantity, a seat count, a page), and anything that follows from it (the total): Slide, up for more and down for less, both together.
- A count the user just changed with a tap (a like, a vote, a reaction): Pop on the icon and the count, so the tap is answered. When someone else changes it, Pop on the count alone.
- A value whose format changes (9,999 to 10K, 59s to 1m, 1 item to 2 items): Blur morph. The digits no longer line up, so rolling them one by one means nothing.
- A countdown shown large, where the passing of time is the point (a launch, an event, a sale ending): Flip, once a second.
- No motion: numbers that change several times a second (upload speed, a timer in milliseconds, scroll position), large tables and dense lists, and any number on its first render (except Count up). Give these tabular figures only.
Timing follows the same split: an answer to the user's own tap stays short (Pop 420ms, Slide 380ms); a change that comes from elsewhere may take longer to be noticed (Odometer 700ms, Count up 1200ms); nothing takes longer than about 1.2s to settle.

2. Rules for every effect
- Format with the platform's number formatter (Intl.NumberFormat and formatToParts, NumberFormatter, DecimalFormat), never by hand, so locales and compact forms come out right. Animate only the parts that change: currency signs, separators, the decimal point and units stay still.
- Tabular figures (font-variant-numeric: tabular-nums) on every number that counts or changes, so it does not shift sideways. Check that the font has them; a font shorthand later in the stylesheet can reset them. The Odometer is the exception (section 3).
- When a number gains or loses a place or changes width, its box eases to the new width over the effect's duration, so what sits beside it slides instead of jumping.
- If a new value arrives mid-animation, carry on from where the number is now to the newest value. Never jump back to the old value, restart, or queue the steps in between.
- Show a number at rest when it first renders or comes back into view; animate only changes the reader can see. In a hidden tab, set the final value at once.
- Reduced motion: show the new value at once, or crossfade over 150ms. No rolling, flipping, sliding, scaling or blur.
- Screen readers hear the final value once (aria-live polite on the number or its label), never the frames in between; the moving parts are hidden from them. Selecting and copying a number gives the plain value, not a column of 0123456789.
- If rises and drops are coloured, follow my market: red for a rise in mainland China, green for a rise in most other markets.

3. The six effects
Ease-out is cubic-bezier(0, 0, 0.2, 1); standard is cubic-bezier(0.4, 0, 0.2, 1); back-out is p = 1 + (c + 1)(t - 1)^3 + c(t - 1)^2.
- Odometer (a balance): each digit is a column of 0 to 9, repeated, clipped to one figure, with soft fades at the top and bottom (a mask from transparent to solid over 18% at each end). A column rolls to its new digit over 700ms on back-out with c = 0.66 (Bounce 30% x 2.2), up for a rise and down for a drop, by less than one full turn, never through every value in between. The lowest place moves first and each place to the left 45ms later. Key the columns by their place from the right, so a new leading digit does not move the others. A new place, and the separator that comes with it, opens from zero width and fades in; a lost place rolls to 0 as it closes. Use proportional figures here, and ease each column's width to its new digit, so a 1 leaves no gap.
- Count up (a report): the figures run from their old values (zero on first view) to the new ones over 1200ms on expo-out, 1 - 2^(-10t); bars and rings move on the same curve. Round to each figure's own precision on every frame, and keep the units still.
- Slide (a quantity): over 380ms on the standard curve, the old value moves out and the new one moves in from the other side, by 70% of the height of what holds it (the stepper's well, the button), with a 2px blur on the move: up for more, down for less. The old value fades out over the first 60% of the time, the new one in from 20% to 80%. Clip both at the edges of the holder, not at the text's own box. The quantity and the total move together, the same way.
- Pop (a like): over 420ms, the icon scales up to 1.3 in the first 30%, then settles with a small dip below 1: s = 1 + 0.3 (1 - u) cos(1.25 pi u), u being the time after the peak, from 0 to 1. The count swells 70% as much (to 1.21). The icon fills in its colour at once, never fading through another colour. Behind it, its own outline grows from 1 to 2.1 times its size over 600ms, eased out, fading as 1 - e^2 and thinning to half its line. No shadow or glow.
- Blur morph (a follower count): the old value and the new one share one place, centred on the same point. Over 460ms, the old one fades out, blurs to 6px and shrinks to 0.94; the new one fades in from 6px of blur and from 1.06 down to 1; both eased out, each taking two thirds of the time, overlapping by half of that. The box eases to the new width on the standard curve.
- Flip (a countdown): each digit is a card split across its middle at a hinge. Over 560ms: in the first half, the top flap, with the old digit, turns from 0 to -90deg about the hinge, eased in (cubic-bezier(0.5, 0, 0.85, 0.35)), uncovering the new digit's top half behind it; in the second half, the bottom flap, with the new digit, turns from 90deg to 0 on back-out with c = 0.45 and covers the old digit's bottom half. Use perspective(300px). Shade: the falling flap darkens to 45% as it turns away; the half it uncovers starts at 60% of that and clears; the old bottom half darkens to half of it under the coming flap. Turn only the cards whose digit changed, all at once. Draw the cards like a real split-flap: the top half a little lighter than the bottom, a dark hinge line with a pin at each end, a narrow condensed figure, and two or three leaves stacked beneath.

4. Where the number sits
- The number that carries a screen (a balance, a countdown) is large and heavy; a count beside an icon is the size of the text around it, and its icons' lines match its weight.
- Choose a face whose figures suit the place: a clean grotesk for money and counts, a condensed face for a split-flap. Check that its tabular figures and the digits 1, 4 and 7 are drawn well.
- Nothing covers the number while it moves: not the pointer, a toast or a tooltip.

5. A temporary tuning panel
- If I want it: a panel in development only, one row per value with a slider, the default marked and the value beside it, and Replay and Reset. Each effect keeps its own values.
- Rows and defaults:
  Odometer: Duration 700ms (200-1400), Stagger 45ms (0-120), Bounce 30% (0-100).
  Count up: Duration 1200ms (300-2500), Curve Expo (Linear, Ease out, Expo).
  Slide: Duration 380ms (100-900), Distance 70% (20-120), Blur 2px (0-10).
  Pop: Scale 1.3x (1-1.8), Duration 420ms (120-800), Outline 600ms (0-1500).
  Blur morph: Duration 460ms (150-1000), Blur 6px (0-20), Overlap 50% (0-100).
  Flip: Duration 560ms (200-900), Shade 45% (0-90), Depth 300px (120-800).
- Once I have chosen, write the values into my code as named constants or tokens, and remove the panel.

6. How to build it, by platform
These are suggestions; check them against my stack and versions.
- Web (as in the demo): one span per changing part, moved with transform and opacity only; one requestAnimationFrame loop for the page; clip with overflow: clip so nothing can be scrolled. Flip: two static halves and two flaps per card, backface-visibility hidden.
- iOS: SwiftUI contentTransition(.numericText(value:)) for Odometer and Slide; rotation3DEffect for Flip; scaleEffect in a spring or keyframe animation for Pop. Android: Compose AnimatedContent with slide and fade per digit, animateFloatAsState for Count up. Flutter: AnimatedSwitcher and TweenAnimationBuilder. React Native: Reanimated.

7. Check
- Change every number up and down, by one and by a lot, across a new place and a new separator, into a new format, and again mid-animation.
- Nothing shifts sideways while it counts; separators and units stay still; no box jumps in width; neighbours slide.
- Odometer columns never turn the wrong way or more than once; Flip turns only the changed cards and never shows a blank half.
- Light and dark, reduced motion, a screen reader, copy and paste, and a hidden tab checked; 60 fps on a mid-range phone.
