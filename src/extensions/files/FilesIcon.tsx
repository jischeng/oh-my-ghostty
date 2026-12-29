// Renders a Files Inspector Lucide glyph tinted strictly with a Nex theme token.

import { View } from "nsh";
import { Icon as NshIcon } from "nsh-icon";
import type { IconTone } from "../../ui";
import { filesGlyphs, type FilesGlyphName } from "./icons";

function strokeFor(size: number): number {
  if (size <= 12) return 2.25;
  if (size <= 15) return 2;
  return 1.75;
}

function iconToneClass(tone: IconTone | undefined): string {
  return `text-${tone ?? "foreground"}`;
}

export function FilesIcon(props: {
  name: FilesGlyphName;
  size?: number;
  tone?: IconTone;
  opacity?: number;
  label?: string;
  strokeWidth?: number;
}) {
  const size = () => props.size ?? 14;
  return (
    <View
      class="items-center justify-center shrink-0"
      style={{
        width: size(),
        height: size(),
        opacity: props.opacity ?? 1,
        flexShrink: 0,
      }}
      accessibilityElementsHidden={!props.label}
    >
      <NshIcon
        icon={filesGlyphs[props.name]}
        size={size()}
        strokeWidth={props.strokeWidth ?? strokeFor(size())}
        label={props.label}
        class={iconToneClass(props.tone)}
      />
    </View>
  );
}
