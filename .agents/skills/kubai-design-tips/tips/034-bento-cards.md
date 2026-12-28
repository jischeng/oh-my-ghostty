# 034 Layered Wave Light

Vibe Design Tips, issue 034. Demo: https://vibedesign.tips/034-bento-cards/

Written in the user's voice: I, me and my mean the user. Where it says to ask first, stop and ask the user before going on.

Light the cards in my product from the inside when the pointer is over them: bento tiles, feature cards, settings and agent cards, pricing and dashboard cards. The usual hover is a lift, a shadow or one blurred gradient on the border, all at one brightness. Here the light comes in layers, each with its own job and its own beat: a wide stain of the deepest shade, two clashing hues that each hold a stretch of the edge, narrow bright patches, two comets that run round the edge, a white edge light on top, and a grid of small dithered pixels that follows the light's strength. Outside the card a field of fine dots fades in, each dot's size set by a formula. The card's content stays solid or acrylic, so the light sits under it. A settings panel shows the key numbers as sliders, set to the defaults below, so they can be tuned live.

Every value here comes from a working demo and is a default, not a requirement. Build it with these values first, then let me tune them with the sliders (section 9).

Before building, look at my project (section 0) and ask me these, one at a time, with the recommended answer marked:
1. Where it goes: the one or two hero cards on a page (recommended; list them), every card in a grid, or the ones I name.
2. Which palette: one for the whole product (recommended: the one closest to my brand from section 6), one per card, or my own four colours.
3. The settings panel: only in development (recommended), behind a toggle, or for everyone.
Then sum up my answers, say how you will build it on my platform (section 11), and wait for my go-ahead.

0. Start from what exists
- Find the cards: their component, size, corner radius, padding, background and border, how hover is handled now, and what sits inside them (text, fields, buttons, images).
- Find how the project draws (DOM, canvas, WebGL, a native view tree), its framework, its slider component, its dark and light themes, its reduced-motion setting and its corner style (CSS corner-shape, a squircle helper, plain border-radius).
- Tell me in a few lines what you found before asking.

1. How it runs
- One fragment shader under the card's content draws, per pixel, either the card's surface and its light or the page with its dots. The content is ordinary UI on top.
- Hover: the light comes in with time constant 160ms and goes out with 320ms (value += (target - value) * (1 - e^(-dt / tau))), so it never pops. Once the reader is using the sliders, keep the card lit, from its top right corner, so every change shows at once.
- One clock, the loop, runs from 0 to 1 over a fixed period (33.6s in the demo), scaled by the Flow slider. Every wave below moves by turn(n) = 2π * n * loop with n a whole number, so all the layers drift in and out of step and the loop still closes without a jump.
- The waves are in page space (sin of p.x and p.y), not along the outline, so nothing seams where an angle wraps round.

2. Depth from the edge
- Every layer starts at the card's edge and fades inward. Do not use the true distance to a rounded rectangle for this: it creases along the diagonals, and a wide glow drawn from it shows an X.
- Instead blend the distances to the four sides smoothly: e = the four distances in from the left, right, top and bottom (each at least 0); depth = max(-K * log(sum of e^(-e_i / K)), 0), K = 18. The light of two sides adds up in the corners and there is no crease.
- Each layer's front is pushed in and out by its own travelling wave, so it never leaves a dark gap at the edge.

3. The layers
hueW is the Hue width slider in px. breath(n, phase) = 0.5 + 0.5 * sin(turn(n) + phase).
- Stain: the deepest shade, the widest and slowest. front = 22 * sin(0.009x + turn(3)) * cos(0.007y - turn(2) + 0.6); stain = e^(-max(depth - 10 - front, 0) / (1.6 * hueW)) * (0.8 + 0.2 * breath(4)). It does not brighten the card; it mixes the card's base towards the stain colour (85%).
- Hue: the body of the colour. front = 18 * sin(0.017x - turn(7) + 1.3) + 12 * sin(0.021y + turn(9)); hue = e^(-max(depth - 4 - front, 0) / hueW) * (0.6 + 0.4 * sin(0.008x + 0.005y + turn(5))) * (0.85 + 0.15 * breath(6, 1)).
- Which hue: the two clashing hues hold different stretches of the edge and trade places slowly. side = smoothstep(-0.22, 0.22, sin(0.006x - 0.004y + turn(3)) + 0.4 * sin(0.011y + turn(4))); colour = mix(hue A, hue B, side). Keep the transition this narrow so they meet rather than blur into a muddy middle.
- Bright: narrow patches of the lightest shade that run along the edges, faster than the hue. front = 9 * sin(0.03x + turn(13)) + 7 * sin(0.034y - turn(11)); field = 0.75 * (0.5 + 0.5 * sin(0.012x - 0.006y - turn(8) + 0.7))^2 + 0.5 * (0.5 + 0.5 * sin(0.014y + 0.004x + turn(6) + 2))^2; bright = e^(-max(depth - 2 - front, 0) / (0.4 * hueW)) * field * (0.7 + 0.3 * breath(10, 2)).
- Comets: two spots of light run round the edge, half a lap apart, one lap per 1/6 of the loop. Place each on the perimeter, Gaussian 120px wide (e^(-r^2 / 120^2)), fading inward with e^(-depth / (0.8 * hueW)), tinted 30% towards white.
- Sum, on dark: light = (hue colour * hue * 0.55 + bright colour * bright * 0.55 + comet colour * comets * 0.5) * low * guard * hover, where low = 0.8 + 0.4 * smoothstep(-0.4, 1, y from the centre / half height), a little more light low in the card. Add it to the base as 1 - e^(-light * 1.15), so strong light rolls off instead of clipping.
- Edge light: white light added on top, as CSS's lighter or plus-lighter would. sheen = e^(-depth / 7) * (0.45 + 0.55 * (0.5 + 0.5 * sin(0.02x + 0.013y - turn(12)))^2 + 1.2 * comets) * (0.8 + 0.2 * breath(14, 0.4)); a hairline rim sits on the very edge, e^(-((inward - 0.6) / 0.5)^2). Both grow where a comet passes and on the side facing the pointer (facing = e^(-(distance to the pointer / (0.9 * half the longer side))^2)): white = (sheen * (0.35 + 0.5 facing) + rim * (0.25 + 0.6 facing + 0.5 comets)) * hover * guard.
- The card's own edge is a faint hairline at all times (12% on dark), up to 42% near the pointer (a Gaussian 240px wide), so the card is readable before it lights.

4. The pixels
- A grid of small squares, 5px, each wholly lit or off. For each cell, read the light at the cell's centre: level = clamp(0.55 * hue + 0.9 * bright + 0.8 * comets - 0.12). Light the cell where level > bayer8(cell) + 0.02, an 8 x 8 ordered (Bayer) dither, so the pixels come in patches that follow the glow: solid where it is strong, thinning out where it fades.
- Draw each lit cell as a square 70% of the cell, antialiased, in the hue colour 45% towards white, at 22% strength, under the guard. Never random noise or particles; they distract from the content.

5. The dots outside the card
- A square grid of fine dots, pitch 12px. For the dot at the centre of each cell: d = distance from the card's outline, a = angle round the card's centre, q = its place on the page. Skip dots closer than 5px.
- fade = (1 - d / reach)^1.6 * hover (reach is the Dot reach slider). value = v * fade + 0.05 fade, radius = 0.35 + 1.05 * value px, strength (0.2 + 0.9 value) * Intensity.
- v, the dot's size, from one of four formulas, one per palette:
  Rings: 0.5 + 0.5 * sin(0.16d - turn(16)), rings running out from the card.
  Lattice: 0.5 + 0.5 * sin(0.13d - turn(12)) * cos(8a + turn(4)), rings crossed with rays.
  Waves: clamp(0.5 + (sin(0.035qx + turn(5)) + sin(0.05qy - turn(7)) + sin(0.022(qx + qy) + turn(4))) / 4), three waves drifting across the page.
  Arms: 0.5 + 0.5 * sin(0.1d + 3a - turn(11)), arms turning round the card.
- Switching palettes blends the old formula into the new and the colours with them: 700ms ease in-out when it happens on its own, 280ms ease-out when the reader picks one, so a press answers at once.
- Colour: the midpoint of the two hues, 50% towards white, added as light on dark; plain white on the light page.

6. Palettes
Each is stain, hue A, hue B, bright, then its dots. Hue A and hue B are meant to clash.
- Lagoon: #082f55, #28c8ff, #ff785a, #ffdcb4. Lattice.
- Aurora: #16236e, #508cff, #ff6eb4, #ffbe8c. Rings.
- Halo: #47160a, #ff963c, #ff4f8f, #ffe178. Arms.
- Spark: #26106e, #8c64ff, #ffc86e, #ffebaa. Lattice.
- Frost: #063c3a, #50dcaf, #4a8cff, #b4f096. Waves.
- Citrus: #2b0f5c, #aa5aff, #beff5a, #f0ffbe. Arms.
Lagoon, Aurora and Halo glow best on dark; Spark, Frost and Citrus keep their colour best on light. If my brand has its own colours, build a palette the same way: a deep shade of the brand, the brand hue, a clashing hue and a pale bright.

7. The content and the card
- The light sits under the content, so the content must be solid or acrylic, never a bare outline over the light: fields and buttons on an acrylic sheet (dark rgba(34, 33, 47, 0.72), light rgba(255, 255, 255, 0.7), backdrop blur 24px and saturate 1.4). Anything that sits on the card itself (a menu button in its corner) is acrylic too.
- Text guard: mark the content's boxes (data-keep or the equivalent); over them the light falls to (1 - Text guard) of its strength, with a soft edge (smoothstep from 8px inside to 64px outside the box) so the guard never reads as a box of its own. The pixels and the stain take only part of the guard (60% and 40%).
- Corners: draw the card's outline in the shader with the same curve as my UI's corners. If the page uses corner-shape: superellipse(1.25), the corner is |x|^n + |y|^n = r^n with n = 2^1.25 ≈ 2.38; with plain border-radius, a circle. Otherwise the card and the sheet inside it are visibly different shapes.
- Inset evenly: card radius 32 with padding 8, so the sheet's radius is 24 (outer minus padding). A round button in the card's corner sits 8px from both edges with radius 24, concentric with the corner. Labels inside line up with the card's title.

8. Dark and light
- Dark: page #08080d, card base #191823 easing to #13121c at the bottom, the light added as above.
- Light: adding light to white shows nothing, so the light tints instead. Paper is white easing to #f8f8fb; the stain is a faint wash (22% of the hues' midpoint); the layers mix the paper towards their own colour, normalised (tint = light / its brightest channel), by (1 - e^(-peak * 1.8)) * 0.86; the white edge light goes on top at 45%.
- Light pixels: a finer grid (3.5px), a higher cut (level = 0.35 hue + 1.1 bright + 0.8 comets - 0.34, so only the strongest light near the edge), mixing towards the hue colour * 0.85 at 16%.
- Light page #ececf0 with white dots, and a faint, close grey shadow under the card (1.8% darker, 3px down, falling off over 10px). No coloured shadow.
- Remove strokes inside the card on light: the sheet, fields and buttons are told apart by their fills alone (fields rgba(20, 20, 40, 0.045)). On dark, keep hairlines at 8–9% white, or the parts vanish before the card lights.
- The theme crossfades over about 180ms in the shader and 450ms in the CSS.

9. The settings panel
- One row per number: its name, a slider and its value with the unit. A change applies at once. A Reset button beside the title, shown only once a number has changed, puts them all back. While the reader moves a slider or picks a palette, any automatic demo stops and the card stays lit.
- Rows and defaults:
  Intensity 75% (0–100): the light and the dots.
  Hue width 60px (20–120): how far the hue fades in from its front; the stain, comets and bright patches scale with it.
  Dot reach 150px (40–260): how far the dots reach from the card.
  Flow 100% (0–200): how fast the light and the dots move; changing it never jumps, because it scales the clock's rate, not its value.
  Text guard 55% (0–100): how much the light falls over the content.
- Use my slider component if I have one; otherwise a plain range input with a filled track, an upright handle and a number box beside it.
- Once I have chosen, write the values into my code as named constants or tokens, and keep or remove the panel as I said.

10. Keep it cheap
- One full-screen triangle and one fragment shader; the canvas covers only the area of the cards and their dots, at no more than 2x pixel density.
- Draw only while a card is lit or fading; once the light is out, draw one last frame and stop.
- Reduced motion: hold the loop at one moment; the light still comes in on hover, but nothing drifts or runs round the edge.
- Without WebGL: the card keeps a plain surface (#0f0e18 on dark, white on light) with its CSS radius and a faint border, and no light.

11. How to build it, by platform
These are suggestions; check them against my stack and versions.
- Web (as in the demo): one WebGL 2 canvas behind the cards' content, one requestAnimationFrame loop. Measure the card and its content boxes in page pixels on resize and pass them as uniforms; keep all the content in the DOM above the canvas.
- iOS: SwiftUI on iOS 17+, a colorEffect shader on the card's background layer in a TimelineView; or Metal (MTKView). Android: on API 33+, AGSL RuntimeShader as the card's background (RenderEffect); otherwise OpenGL ES 3. Flutter: a FragmentProgram shader in a CustomPainter. React Native: react-native-skia RuntimeEffect.

12. Check
- Hovering lights the card from the edges inward with no X in the corners and no seam anywhere along the edge.
- The two hues hold different stretches of the edge and meet cleanly; the bright patches and comets move faster than the hue; nothing flickers.
- The pixels come in patches that follow the light, solid where it is strong; the dots fade out at the reach.
- Text and controls stay readable over the light; nothing over the light is a bare outline.
- The card and the sheet inside it have the same corner curve and an even gap all round.
- Every slider changes the card at once; Reset restores them; the loop closes without a jump; light and dark, reduced motion and the no-WebGL fallback checked, at 60 fps on a mid-range phone.
