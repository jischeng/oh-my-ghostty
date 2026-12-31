// Discrete intensity control. NSH owns focus, keyboard increments, dragging
// and the accessible value. The decoration never participates in hit testing.
import { computed, effect, linkedSignal, reduceMotion, Shader, shadersAvailable, Text, View } from "nsh";
import { Slider } from "nsh/base";
import { translucent } from "./glass";
import { MeterRing } from "./marks";
import { color, duration, motion } from "./tokens";

const tones = [
  ["sidebar-label", "sidebar-label"],
  ["level-cool", "level-cool-end"],
  ["level-ocean", "level-ocean-end"],
  ["level-dusk", "level-dusk-end"],
  ["level-bloom", "level-bloom-end"],
  ["level-ember", "level-ember-end"],
] as const;

// A slowly moving contour over a gradient. Points keep the ripples and
// sparks the same size in a short split as in the full-width picker.
const ripple = `
struct Uniforms { heat: f32, start: vec4f, end: vec4f }
fn shade(uv: vec2f) -> vec4f {
  let p = uv * nsh.size;
  let t = nsh.time * 0.65;
  let x = p.x * 0.046 - t;
  let y = p.y * 0.29 + 0.72 * sin(x + t) + 0.32 * cos(x * 2.4 + t);
  let field = sin(y + sin(x * 1.6 + y * 0.42) + t) + 0.6 * cos(x * 1.2 - y * 0.8) + 0.24 * sin(3.6*x + 1.8*y);
  let crest = 1.0 / (1.0 + 90.0 * field * field);
  var blend = smoothstep(0.0, 1.0, uv.x + 0.07 * field);
  var light = (0.04 + uniforms.heat * 0.35) * crest + 0.18 * pow(uv.x, 14.0);
  if (uniforms.heat > 0.99) {
    blend = smoothstep(-1.55, 1.2, field + 0.55 - 0.9 * uv.y);
    let grid = (p + vec2f(-t * 6.0, t * 4.0)) / 8.0;
    let seed = fract(sin(dot(floor(grid), vec2f(12.31, 47.12))) * 4375.37);
    let dist = length(fract(grid) - vec2f(0.5));
    light += step(0.74, seed) * (1.0 - smoothstep(0.07, 0.19, dist)) * (0.8 + 0.2 * sin(t * 5.0 + seed * 30.0));
  }
  let dye = mix(uniforms.start.rgb, uniforms.end.rgb, blend);
  return vec4f(mix(dye, vec3f(1.0), min(light, 1.0)), 1.0);
}`;

export function LevelSlider(props: {
  testID: string;
  label: string;
  value: string;
  options: readonly { value: string; label: string; fraction: number }[];
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const current = computed(() => props.options.findIndex(o => o.value === props.value));
  let pending: number | undefined;
  const preview = linkedSignal(() => props.disabled && pending != null ? pending : current());
  const last = () => props.options.length - 1;
  const index = () => Math.max(0, Math.min(last(), preview()));
  const selected = () => props.options[index()];
  const position = () => index() / Math.max(1, last());
  const heat = () => Math.round(position() * (tones.length - 1));
  const start = () => color(tones[heat()][0]);
  const end = () => color(tones[heat()][1]);
  const white = () => color("icon-glyph");

  // Keep a drag local until release. A refused update must restore the
  // committed choice even if its index did not change.
  effect(() => { if (!props.disabled) pending = undefined; });
  return (
    <View class="flex-1 min-w-0 h-[26px] rounded-full focus-within:outline-2 focus-within:outline-ring">
      <Slider testID={props.testID} class="w-full h-full" trackClass="w-full h-full" indicatorClass="w-full h-full"
        thumbClass="w-1 h-full" accessibilityLabel={props.label + " · " + selected().label}
        min={0} max={last()} step={1} value={index()} disabled={props.disabled}
        onChange={e => { if (typeof e.value === "number" && !props.disabled) preview.set(e.value); }}
        onChangeEnd={e => {
          if (props.disabled || typeof e.value !== "number" || e.value === current()) return;
          const next = props.options[e.value];
          if (next) {
            pending = e.value;
            props.onChange(next.value);
          }
        }} />
      <View class="absolute inset-0 items-center justify-center rounded-full" accessibilityElementsHidden
        style={{ pointerEvents: "none", backgroundColor: translucent(color("foreground"), .06),
          boxShadow: "inset 0 0 0 1px " + translucent(color("foreground"), .07) }}>
        <View testID={props.testID + "-fill"} class="absolute left-0 h-full rounded-full min-w-[26px]"
          style={{ width: `${position() * 100}%`, boxShadow: heat() < 3 ? undefined :
            "0 0 " + (heat() === 5 ? 14 : 9) + "px " + translucent(end(), heat() === 5 ? .65 : .42) }}>
          <View class="absolute inset-0 rounded-full overflow-hidden" style={{ backgroundColor: start(),
            backgroundImage: "linear-gradient(110deg, " + start() + ", " + end() + ")" }}>
            {heat() > 0 && shadersAvailable() ? (
              <Shader class="absolute inset-0" source={ripple} frameRate={24}
                paused={reduceMotion() || !duration(motion.hover)} uniforms={{ heat: heat() / 5, start: start(), end: end() }} />
            ) : null}
            <View class="absolute inset-0 rounded-full" style={{ boxShadow: "inset 0 1px 0 " + translucent(white(), .23) }} />
          </View>
        </View>
        <Each of={props.options.slice(1)} key={o => o.value}>
          {(_, i) => (
            <View class="absolute bottom-1 w-[3px] h-[3px] rounded-full" style={{ left: `${(i() + 1) / last() * 100}%`,
              marginLeft: -14.5, backgroundColor: i() < index() ? translucent(white(), .62) : color("sidebar-label") }} />
          )}
        </Each>
        <View class="h-[18px] max-w-full px-2 gap-1.5 rounded-full flex-row items-center bg-level-label"
          style={{ boxShadow: "inset 0 0 0 1px " + translucent(white(), .18) }}>
          <MeterRing size={10} ratio={selected().fraction} track="icon-glyph" tone="icon-glyph" />
          <Text testID={props.testID + "-label"} class="font-mono text-[11.5px] text-icon-glyph line-clamp-1 shrink min-w-0">
            {selected().label}
          </Text>
        </View>
      </View>
    </View>
  );
}
