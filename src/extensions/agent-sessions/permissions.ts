import type { AgentPermissionMode } from "../../state/settings";
import { isMode, type Config, type Permission } from "./model";

export const permissionLabels: Record<AgentPermissionMode, string> = {
  sandbox: "Sandbox", ask: "Ask", auto: "Auto", yolo: "YOLO",
};

/** A policy covers ACP requests only. It cannot confine the adapter process.
 * No automatic path may persist approval or choose between ambiguous scopes. */
export type Decision = { ask: Permission } | { answer: string | undefined; denied: boolean };

export function decidePermission(mode: AgentPermissionMode, request: Permission): Decision {
  const { tool, options } = request;
  const read = (tool.kind === "read" || tool.kind === "search") && tool.edits.length === 0;
  const once = options.filter(o => o.kind === "allow_once");
  if (mode === "sandbox") {
    if (!read || !once.length) {
      return { answer: options.find(o => o.kind === "reject_once")?.id, denied: true };
    }
    return { ask: { ...request, options: options.filter(o => o.kind.endsWith("_once")) } };
  }
  if (once.length === 1 && (mode === "yolo" || (mode === "auto" && read))) {
    return { answer: once[0].id, denied: false };
  }
  return { ask: request };
}

/** Only use explicit machine IDs for read-only modes. Agent names, translated
 * descriptions, and modes like "plan" do not establish a permission boundary. */
export function readOnlyChoice(config: Config) {
  if (!isMode(config) && !["sandbox", "sandbox_mode"].includes(config.id)) return;
  return config.options.find(o => /^(read-only|read_only|readonly)$/.test(o.value));
}
