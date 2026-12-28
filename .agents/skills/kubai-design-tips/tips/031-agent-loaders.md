# 031 Agent loaders

Vibe Design Tips, issue 031. Demo: https://vibedesign.tips/031-agent-loaders/

Written in the user's voice: I, me and my mean the user. Where it says to ask first, stop and ask the user before going on.

Give my product's AI agent one loader that shows what it is doing. Most agent screens use one spinner for everything, or a different icon for each step, so the reader cannot tell thinking from working from waiting for them. The method: a closed curve drawn whole and faint, with a head running along it; each state changes the curve's parameters, its speed and its spin; a change of state morphs one curve into the next, and Done and Error write a tick or a cross. Diagnose first, and change only what I approve.

Work only on my product, with what it already has. This is a change to my code, not a demo or a redesign:
- Build the loader once, as a shared component, then use it everywhere the agent shows progress.
- Keep how my agent's turn is laid out and how its answer streams. Section 5 is a set of suggestions to report, not to apply.
- Use my components, colours and conventions. Do not add a dependency or an animation library unless I ask. Do not change the copy or the flow of the agent's turn beyond what I approve.
- Every value below comes from a working demo and is a default, not a requirement.

0. Start from what exists
- Find every place the agent shows progress: spinners, "Thinking…" labels, step and tool-call lists, approval prompts, status bars, queued or rate-limited states, and what shows when it finishes or fails.
- Find which states the agent actually reports (stream events, tool-call start and end, approval requests, errors), the framework, the icon and colour tokens, dark mode and reduced motion.
- Report one row per place: where, what shows now, which of the five states it is (section 1), and what is missing or unclear.
- Suggest one family for the whole product (section 4) and say why: Rose for most products; Circle if it must stay plain; a line family for a technical tool; Moon for a solid, quiet mark; Three bodies, Precession or Lorenz for a product about science or data.
- Compare my agent's turn with the suggestions in section 5 and list where it differs, with what each change would bring.
- Ask me which places to change, which family, which suggestions from section 5 to take, and whether to add the tuning panel (section 7), which is only for tuning the motion; change only those.

1. The five states
- Thinking: the model is reasoning before it acts. The family's calm shape at a walking pace.
- Working: tools are running, files are read or written, tests run. A busier shape, faster, often turning.
- Waiting: the agent needs me (approval, an answer, a choice) or is queued. The simplest shape, slow, the guide dimmer.
- Done: the loader fades and a tick is written in its place.
- Error: the same with a cross, which gives one short shake.
- Map my events to these, so the same state always looks the same. A step that fails shows Error, then the agent goes back to Thinking; it is not the end of the turn.

2. Drawing a loader
- A canvas at 2x or 3x density, in a 64-unit square; the drawing stays within radius 26 of the centre (line families reach about 28 with their stroke), so every family sits the same size and nothing is clipped.
- The whole curve as a guide: 2.8 units wide at 16% ink. The head moves at a steady speed by arc length: resample the curve to 240 points evenly spaced along its length.
- The trail, one line drawn as short segments with round caps, from tail (s = 0) to head (s = 1): tone 16% + 84% x s^1.6, width 2.8 + 2.4 x s^1.1 units, so it grows out of the guide into a 5.2-unit head.
- Tones are opaque mixes of the background and the ink, not alpha, so overlapping round ends never darken into beads. Mix them for each surface the loader sits on.
- Per state, speed in units a second, spin in radians a second, trail as a share of the curve, guide strength:
  Thinking 60, 0, 28%, 100%. Working 96, 0.9, 22%, 100%. Waiting 26, 0, 42%, 60%.
  Speed, spin and guide follow a change at rate min(1, dt x 7) a frame (x 16 into Error, x 4 into Done), so the head never jumps.

3. Changing state
- Morph: resample both curves to the same 240 points by arc length and blend them point by point over 520ms, ease-out cubic. Any curve turns into any other this way; never swap one picture for another.
- Done and Error: the loader stops and fades out over 240ms; from 140ms the mark is written stroke by stroke over 420ms, 4.8 units wide, in full ink. Tick: (17, 33) to (27, 43) to (47, 22). Cross: (21, 21) to (43, 43), then (43, 21) to (21, 43). Once written, the cross shakes sideways by 1.6 x sin(2π x 7t) x e^(-7t) units.
- Leaving Done or Error, the mark fades over 160ms and the loader returns over 240ms.

4. The twelve families
In the 64-unit square, centre (32, 32). Shapes are given as Thinking / Working / Waiting.
- Rose, r = 26 cos kθ: k 3 / 5 / 2 (3, 5 and 4 petals).
- Lemniscate of Bernoulli, half-width 25.5: the figure eight / the same, turning / a circle of radius 23.
- Spirograph, a hypotrochoid scaled to radius 26: (R, r, d) = (5, 3, 5) / (7, 4, 6) / (3, 1, 1.2): 5, 7 and 3 lobes.
- Knot, x = s(sin t + 2 sin pt), y = s(cos t - 2 cos pt): p 2, s 8.6 (a trefoil) / p 3, s 8.4 (4 lobes) / a circle.
- Superellipse, |x|^n + |y|^n = 1: n 4 at radius 22 (a rounded square) / n 2/3 at 26 (an astroid) / n 2 at 23 (a circle).
- Ripple, r = 22 + a sin nθ: n 6, a 4 / n 9, a 4.5 / n 3, a 3.
- Circle, radius 23: speed only.
- Moon: only the lit part a terminator cuts from a sphere, over the faint ring of its limb (radius 24); the fill reaches the ring's outer edge. Thinking cycles the phases at 0.5 a second; Working at 0.95 while the light's direction turns at 2.4 rad/s; Waiting breathes between a crescent and a half (phase 0.27 ± 0.1 at 1.7 rad/s). Done and Error hold it; without spin the terminator settles upright.
- Three bodies: three heads a third of a lap apart, trails 8%, on a figure eight 25.5 x 14 (the lemniscate of Gerono) / the eight turning at 1.3 rad/s / the Lagrange ring, a circle of radius 23. Without spin the eight eases back to flat.
- Precession: a Kepler orbit (solve Kepler's equation, so the head is fast near the sun and slow far out), semi-major axis 24.5, centred, with a sun of radius 3 on its focus; trail 12%. Eccentricity 0.45 / 0.58 / 0.25; the orbit turns 0.42 / 1.6 / 0 radians a lap.
- Lorenz: σ 10, β 8/3, ρ 28 (the butterfly) / 99.96 (a looping knot) / 160 (a single loop), easing between them; integrate live, step 0.0045, 230 steps a second at rate 1; start on the attractor at (-6, -8, 25) with 1000 steps run first; draw x against z, fitted to the frame from the last 1000 points; the guide is the last 260, the trail the last 44.
- Harmonograph: two damped pendulums a hair out of tune, x = 14k(sin 2u + 0.8 sin(3u + 1.6)), y = 14k(sin 3.006u + 0.8 sin(2.003u + 3.1)), k = e^(-0.022t), u = t/2; the guide is the last 9 of t, the trail the last 2.6; it winds in, fades and starts again every 110.
- The families on their own clock (Moon, Three bodies, Precession, Lorenz, Harmonograph) run at rate 1 / 1.8 / 0.45, and 0 in Done and Error.

5. Suggestions for the agent's turn
Apply these only where I agree; otherwise put the loader into the turn as it is.
- One live status at the foot of the turn carries the only loader: the loader on the content's left edge, then what the agent is doing now ("Searching the code for …") and the seconds of this step, in tabular figures. While Thinking or Working, a soft brighter band crosses the label every 2.2s.
- Each step, once over, is printed above the status as a plain line in the text column, with no icon: what it did and how long it took, the same figure the status showed; a failure in red; an edit with its lines added and removed (+2 −1) in muted green and red. Show the total only at the end ("Worked for 13s").
- The printed line opens its own height over 300ms, pushing the status down, and the status follows any change of place smoothly (y += (target - y) x (1 - e^(-18 dt))), so nothing ever overlaps or jumps.
- Tools that run side by side share the status ("Running 2 tools"); each step's time counts from when it began.
- Waiting for approval: the status reads "Waiting for approval", and a card rises above the composer (16px, 320ms), the composer's width, with the plan or decision in plain words, not a code snippet: what is wrong, the steps, then Reject and Approve. It leaves over 220ms once answered.
- While the agent works, Send becomes Stop and the field's placeholder becomes "Add to the queue".

6. Colour, theme and accessibility
- The ink alone, no colour per state, except the red of an error label. On dark, the light ink on the dark surface, with the tones mixed for that surface.
- Size: the loader's square about 1.5 times the label's size (30px beside 20px text); its marks sit a little inside the square, so align the square to the text edge and nudge it 1px down to the middle of the lowercase letters.
- Reduced motion: hold the shape still with the head at rest; change states without morphing; show the tick and cross without writing or shaking.
- Screen readers: the status is role="status" with aria-live="polite" and reads the state's label; canvases are hidden.

7. A temporary tuning panel
- Only if I ask for it: a panel in development only, to tune the motion on my own UI. It shows the loader large and at its real size beside a label, a five-way state switch (Thinking, Working, Waiting, Done, Error), the family as a choice, Replay and Reset. One row per value, with a slider, the default marked and the value beside it; a change applies at once.
- Rows and defaults:
  Per state (Thinking / Working / Waiting): Speed 60 / 96 / 26 units a second (10-200), Spin 0 / 0.9 / 0 rad/s (0-3), Trail 28 / 22 / 42% of the curve (5-80), Guide 100 / 100 / 60% (20-100).
  Line: Guide width 2.8 units (1-5), Guide tone 16% (5-40), Head width 5.2 units (2-8), Fade curve 1.6 (0.5-4), Width curve 1.1 (0.5-3).
  Changes: Morph 520ms (100-1500), Fade out 240ms (50-800), Write 420ms (100-1200), Mark width 4.8 units (2-8), Shake 1.6 units (0-4).
  The family's own parameter per state, where it has one: Rose petals k, Ripple waves n, Superellipse n, Lorenz ρ.
- Once I have chosen, write the values into my code as named constants or tokens and remove the panel.

8. How to build it, by platform
These are suggestions; check them against my stack.
- Web (as in the demo): one canvas per loader, all drawn from one animation-frame loop, at devicePixelRatio times any scale on the view, at least 2x; stop loaders that are off screen or settled.
- iOS: a SwiftUI Canvas in a TimelineView. Android: Compose Canvas driven by withFrameNanos. Flutter: a CustomPainter with a Ticker. React Native: react-native-skia.

9. Check
- Step through every state and every change between them: each change is one continuous morph, the head never jumps, nothing is clipped at the edge.
- Done and Error: the loader is gone before the mark is written; the cross shakes once.
- If section 5 was taken, in a real turn: the status's figure matches the line printed after it, printed lines never overlap the status, the approval card names a plan, not code.
- 60 fps with several loaders on a mid-range phone; dark mode, reduced motion and a screen reader checked.
