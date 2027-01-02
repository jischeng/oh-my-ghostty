// Discrete intensity control. NSH owns focus, keyboard increments, dragging
// and the accessible value. The decoration never participates in hit testing.
import { Canvas, computed, lifecycle, linkedSignal, reduceMotion, Shader, shadersAvailable, signal, Text, View } from "nsh";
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
  let x = p.x * 0.048 - t;
  let y = p.y * 0.34 + sin(x * 0.9 + t) + 0.45 * cos(x * 2.5 - t);
  let warp = 1.2 * cos(y * 0.85 + x - t) + 0.65 * sin(2.7 * x + y * 0.63 + t);
  let field = sin(y + warp * 0.75) + 0.81 * cos(x * 1.6 - y * 0.47 + warp) + 0.25 * cos(4.2 * x - y);
  let crest = 1.0 / (1.0 + 74.0 * field * field);
  var blend = smoothstep(0.0, 1.0, uv.x + 0.09 * field);
  var light = 0.68 * uniforms.heat * uniforms.heat * crest + 0.18 * pow(uv.x, 14.0);
  if (uniforms.heat > 0.99) {
    blend = smoothstep(-1.7, 1.4, field * 0.68 + 1.05 - uv.y);
    let grid = (p + vec2f(-t * 6.0, t * 4.0)) / 7.0;
    let seed = fract(sin(dot(floor(grid), vec2f(12.31, 47.12))) * 4375.37);
    let dist = length(fract(grid) - vec2f(0.5));
    let spark = step(0.78, seed) * (1.0 - smoothstep(0.09, 0.22, dist));
    light = light * 0.18 + spark * (0.86 + 0.14 * sin(t * 5.0 + seed * 30.0));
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
  const shaderFailed = signal(false);
  const badgeWidth = signal(0);
  // Changes during a gesture stay local. After release the caller owns
  // the value, including any pending choice and adapter corrections.
  const preview = linkedSignal<number | null>(() => { props.disabled; props.value; return null; });
  const last = () => Math.max(0, props.options.length - 1);
  const index = () => Math.max(0, Math.min(last(), preview() ?? current()));
  const selected = () => props.options[index()] ?? { label: props.value, fraction: 0 };
  const position = () => index() / Math.max(1, last());
  const heat = () => Math.round(position() * (tones.length - 1));
  const start = () => color(tones[heat()][0]);
  const end = () => color(tones[heat()][1]);
  const white = () => color("icon-glyph");

  const disabled = () => props.disabled || last() === 0;
  return (
    <View class="flex-1 min-w-0 h-[26px] rounded-full focus-within:outline-2 focus-within:outline-ring"
      style={{ opacity: disabled() ? .7 : 1 }}>
      <Slider testID={props.testID} class="w-full h-full" trackClass="w-full h-full" indicatorClass="w-full h-full"
        thumbClass="w-1 h-5" accessibilityLabel={props.label + " · " + selected().label}
        min={0} max={last()} step={1} value={index()} disabled={disabled()}
        onChange={e => { if (typeof e.value === "number" && !disabled()) preview.set(e.value); }}
        onChangeEnd={e => {
          preview.set(null);
          if (disabled() || typeof e.value !== "number" || e.value === current()) return;
          const next = props.options[e.value];
          if (next) props.onChange(next.value);
        }} />
      <View class="absolute inset-0 items-center justify-center rounded-full" accessibilityElementsHidden
        style={{ pointerEvents: "none", backgroundColor: translucent(color("foreground"), .06) }}>
        <View class="absolute inset-0 rounded-full border" style={{ borderColor: translucent(color("foreground"), .07) }} />
        <View testID={props.testID + "-fill"} class="absolute left-0 h-full rounded-full min-w-[26px]"
          style={{ width: `${position() * 100}%`, boxShadow: heat() < 3 ? undefined :
            "0 0 " + (heat() === 5 ? 14 : 9) + "px " + translucent(end(), heat() === 5 ? .65 : .42) }}>
          <View class="absolute inset-0 rounded-full overflow-hidden" style={{ backgroundColor: start(),
            backgroundImage: "linear-gradient(110deg, " + start() + ", " + end() + ")" }}>
            {heat() > 0 && shadersAvailable() && !shaderFailed() ? (
              <Shader class="absolute inset-0" source={ripple} frameRate={24}
                paused={disabled() || lifecycle() !== "active" || reduceMotion() || !duration(motion.hover)}
                uniforms={{ heat: heat() / (tones.length - 1), start: start(), end: end() }} onError={() => shaderFailed.set(true)} />
            ) : null}
            <View class="absolute inset-0 rounded-full" style={{ boxShadow: "inset 0 1px 0 " + translucent(white(), .23) }} />
          </View>
        </View>
        {/* Each tick is centered inside the rounded end of that level. */}
        <Canvas class="absolute inset-0" draw={(ctx, { width, height }) => {
          for (let step = 1; step <= last(); step++) {
            const x = step / last() * width - height / 2;
            if (Math.abs(x - width / 2) < badgeWidth() / 2 + 3) continue;
            ctx.fillStyle = step <= index() ? translucent(white(), .55) : color("sidebar-label");
            ctx.beginPath();
            ctx.arc(x, height - 5.5, 1.5, 0, 2 * Math.PI);
            ctx.fill();
          }
        }} />
        <View class="h-[18px] max-w-full px-[7px] gap-1.5 rounded-full flex-row items-center bg-level-label border"
          onLayout={e => badgeWidth.set(e.bounds.size.width)} style={{ borderColor: translucent(white(), .18) }}>
          <MeterRing size={10} ratio={selected().fraction} track="icon-glyph" tone="icon-glyph" />
          <Text testID={props.testID + "-label"} class="font-mono font-normal text-[11.5px] text-icon-glyph line-clamp-1 shrink min-w-0">
            {selected().label}
          </Text>
        </View>
      </View>
    </View>
  );
}
