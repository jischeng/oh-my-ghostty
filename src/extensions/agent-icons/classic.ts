// Template glyphs from OMG 0.x. See README.md for provenance and aliases.
import type { AgentIconTheme } from "../../state/agentIcons";
import amp from "./classic/amp.svg";
import antigravity from "./classic/antigravity.svg";
import claude from "./classic/claude.svg";
import cline from "./classic/cline.svg";
import codex from "./classic/openai.svg";
import copilot from "./classic/copilot.svg";
import crush from "./classic/crush.svg";
import cursor from "./classic/cursor.svg";
import devin from "./classic/devin.svg";
import droid from "./classic/droid.svg";
import grok from "./classic/grok.svg";
import hermes from "./classic/hermes.svg";
import kimi from "./classic/kimi.svg";
import omp from "./classic/omp.svg";
import opencode from "./classic/opencode.svg";
import pi from "./classic/pi.svg";
import qoder from "./classic/qoder.svg";
import qwen from "./classic/qwen.svg";
import reasonix from "./classic/reasonix.svg";
import trae from "./classic/trae.svg";

export const classicAgentIcons: AgentIconTheme = {
  id: "omg-classic",
  label: "OMG Classic",
  marks: {
    amp, antigravity, claude, cline, codex, copilot, crush, cursor, devin, droid,
    grok, hermes, kimi, omp, opencode, pi, qoder, qodercn: qoder, qwen, reasonix, trae,
  },
};
