# 030 Streaming text

Vibe Design Tips, issue 030. Demo: https://vibedesign.tips/030-streaming-text/

Written in the user's voice: I, me and my mean the user. Where it says to ask first, stop and ask the user before going on.

Improve how streamed AI text appears in my product, from the wait to the last word. Most products show each chunk the moment it lands: the text jerks between bursts and stalls, and new words just pop in. The fix has three dimensions: the pace (text shown from a buffer at a steady rate), the unit (a letter, a word or a phrase at a time) and the transition (one of five effects: Soft edge, Decode, Pixel trail, Blur in, Rise). Diagnose first, and change only what I approve.

Work only on my product, with what it already has. This is a change to my code, not a demo or a redesign:
- Change the shared text and Markdown rendering first, so every place that streams gets it, then the screens that render their own.
- Use my components, colours and conventions. Do not add a dependency or an animation library unless I ask. Do not change the copy, layout or styling of settled text.
- Every value below comes from a working demo and is a default, not a requirement.

0. Start from what exists
- Find every place streamed text is shown and how it gets there: the transport (SSE, WebSocket, a fetch stream, an SDK hook), where chunks are appended, how often the view re-renders, how Markdown and code are drawn, and what shows while waiting.
- Find the framework, the text and Markdown components, the text colour, dark mode and reduced motion.
- Report one row per place: where, how text arrives and is drawn now, what jerks or pops, and the effect and unit you suggest. Match the unit to what the model writes there:
  - code, data, agent steps and tool output: by letter, with Decode or Pixel trail, so the writing shows; never by phrase, as phrases break at , and . which also sit inside numbers, code and URLs (3.14, 1,000, a.b);
  - everyday chat: by word, close to the pace of speech, with Blur in;
  - long writing, summaries, translations: by phrase, each shown once it is all there, with Blur in or Soft edge;
  - titles, short replies, suggested questions: by phrase, with Rise.
  When unsure, Blur in by letter. The faster the model writes, the larger the unit can be, so the screen does not flicker; a slow model reads as moving along better by letter.
- Ask me which rows to change, with which effect and unit, and whether to add the tuning panel (section 7); change only those.

1. The wait
- Replace a generic spinner with a figure where the answer will start, in a square 1.5 times the label's size (about 20px beside a 13px label), with "Thinking" beside it, a brighter band crossing the label every 1.6s. It fades in over 280ms from a scale of 0.9 and out over 200ms when the first chunk arrives; the text starts in the same place. If the first chunk comes within 300ms, skip it.
- The figure: r = cos 3θ on a canvas at 2x or 3x density, in the ink alone. In a 64-unit square: radius 26; the whole curve as a guide, ink at 18%, 2.4 units wide; a point tracing it at 2 rad/s with a trail 1.6 rad long, one line, not a ball with a tail: from tail (s = 0) to head (s = 1), opacity s^1.8 and width 0.4 + 7 x s^0.9 units, round caps.

2. The pace, under every effect
- Append chunks to a buffer as they land; on each animation frame, move text from the buffer to the screen. The rate follows the backlog: target = max(0.4 x speed, backlog / 0.4 s), and rate += (target - rate) x min(1, dt x 5), so a large chunk speeds the text up gently. The text stays about 0.4 s behind what has arrived. Speed defaults to 110 characters a second.
- Show whole units only. Letter: one character. Word: up to the next space; Chinese, Japanese and Korean have no words, so there it is one character, with closing punctuation kept with the character before it. Phrase: units grouped up to and including the next , . ; : ! ? (and their CJK forms); a phrase shows once all of it has arrived, and appears as one.
- When the stream ends, show what is left within about 0.3 s. Draw at most once a frame, never once per chunk.

3. Drawing the units
- Give each unit a birth time when first drawn, keyed by where it (or its phrase) starts in the answer, so a re-render never restarts it. Its style comes from its age; once settled, it is plain text.
- No effect changes the text's size or line breaks once settled. Keep each word on one line (nowrap) while its letters are styled.
- Lengths are for 16px text, with em in brackets; use the em values. Ease-out is cubic-bezier(0, 0, 0.2, 1).
- Soft edge, Decode and Pixel trail are measured in letters from the front (how far the text has got) and drawn by letter; the unit only decides how much appears at once. At the end, the front moves on past the last letter until the effect clears.

4. The five effects
- Soft edge (by letter): a letter's opacity is its distance behind the front, in letters, divided by the edge (18), capped at 1. With u = distance / (2.4 x edge), capped at 1, it is mixed toward oklch(0.62 0.21 h) by 85% x (1 - u^2), where h = 300 + 140 x (0.5 - u): coral at the front through violet to blue, then the text colour. Mix in OKLab.
- Decode (by letter): the last 7 letters behind the front show stand-ins that change every 55ms, chosen by a hash of the letter's position and the tick. Pick stand-ins by width, so none crowds its neighbours: for most letters from "acenorsuvxz0235689=+*", for narrow ones (i j l f t r I 1 ! . , ; : ' " | ( ) [ ] -) from "il1!:;|.", for CJK from a set of common characters. Keep the real letter in place, transparent, and draw the stand-in centred over it. Colour oklch(0.62 0.21 h) with h = 300 + 120 x (0.5 - t), t = distance / 7, at opacity 55% x (0.55 + 0.45t): faint, pink at the front, bluer behind.
- Pixel trail (by letter): the newest 8 letters are coarse pixels, the next 4 (half as many, rounded up) finer, then the real letter. Render the glyph at 1/P size on a small canvas, cut its alpha to solid (above 105 of 255), and draw it back with smoothing off over the real letter, kept in place, transparent. P is 3px (0.19em), then half of it, never under 2 device pixels. Size the canvas by devicePixelRatio times any scale on the view, so blocks land on whole screen pixels (image-rendering: pixelated), and set each glyph's baseline at the font's ascent so it lines up with the letter. Show the whole layer at 45% opacity, lighter than the text. Particles: each letter sheds 2 of its own solid blocks, picked by a hash of its position, which drift back 2 to 5 blocks and up 1 to 3, eased out, over 240ms: a full block, then half, then gone. Solid ink throughout, no translucent copies.
- Blur in (by letter by default): over 400ms the opacity goes 0 to 1, eased out, and a 1.5px (0.09em) blur clears within the first 60% of that time, so the unit is sharp while it is still fading in. Drop the filter as soon as the blur is gone.
- Rise (by phrase by default): as an inline block, it rises 2px (0.13em) into place while its opacity goes 0 to 1 and a 1px (0.06em) blur clears, over 500ms, eased out.

5. Colour, theme and accessibility
- The wait, Pixel trail, Blur in and Rise use my text colour alone (or #141414 on white). On dark, draw the wait and the pixels in the light text colour, and raise Soft edge and Decode to oklch L 0.8, C 0.15.
- Reduced motion: the wait shows the still rose with its label; no blur, movement, pixels or stand-ins, and each unit fades in over 150ms or appears at once.
- Screen readers: aria-busy while streaming, then one polite announcement; the wait reads "Thinking"; canvases and stand-ins are hidden.

6. The rest of a streamed answer
- Markdown in progress: treat an unclosed **bold**, *italic* or `code` run as closed, and hide a half-written marker. Show a code block from its first complete line, a table once its header row is complete.
- Follow new text only while the reader is at the bottom; once they scroll up, leave them there and show Jump to latest.
- Send becomes Stop while the answer is written; copy and retry fade in once it ends.
- One animation-frame loop for the page, stopped once everything has settled.

7. A temporary tuning panel
- If I want it, add a panel in development only, to try the values on my own text: one row per value with a slider, the default marked and the value beside it; the unit as a three-way choice (Letter, Word, Phrase); Replay and Reset. Changing a value replays the answer. Each effect keeps its own values.
- Rows and defaults:
  Soft edge: Edge 18 letters (2-40), Tint 85% (0-100), Colours 140 degrees of hue (0-240), Unit Letter.
  Decode: Tail 7 letters (2-30), Flicker 55ms (20-200), Strength 55% (10-100), Unit Letter.
  Pixel trail: Width 8 letters (1-12), Pixel 3px (1-5), Tone 45% (10-100), Particles 2 each (0-8), Unit Letter.
  Blur in: Duration 400ms (100-1200), Blur 1.5px (0-8), Unit Letter.
  Rise: Duration 500ms (100-1200), Distance 2px (0-10), Unit Phrase.
  Every effect: Speed 110 characters a second (20-300).
- Once I have chosen, write the values into my code as named constants or tokens and remove the panel.

8. How to build it, by platform
These are suggestions; check them against my stack.
- Web (as in the demo): one span per moving unit, styled each frame; Decode's stand-ins as ::after with content: attr(); Pixel trail on one canvas over the text. In React, keep per-frame styling out of state.
- iOS: a SwiftUI TextRenderer (iOS 18+); the wait and pixels in a Canvas in a TimelineView. Android: Compose drawWithContent with a TextLayoutResult; the wait in a Canvas driven by withFrameNanos. Flutter: a CustomPainter. React Native: Reanimated and react-native-skia.

9. Check
- Replay an uneven stream: a steady pace about 0.4 s behind, finished within 0.3 s of the end.
- Look at every effect at the real text size, on a phone and in a scaled view: pixel blocks stay hard-edged, never grey; stand-ins never overlap their neighbours; Blur in is sharp before it is fully opaque.
- By phrase, nothing of a phrase shows until all of it has arrived; in Chinese, Word reveals by character.
- Once settled, no line moves or rewraps, and nothing shown earlier animates again on a re-render.
- 60 fps on a mid-range phone with a long answer; reduced motion and a screen reader checked.
