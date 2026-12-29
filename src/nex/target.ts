import type { PaneInfo, PaneLocation, Status } from "./types";

/** The execution context exposed to inspectors. Do not key a cache by cwd
 * alone. A session belongs to an omgd PTY, independent of Nex tab ids. */
export interface PaneTarget {
  readonly pane: number;
  readonly location: Exclude<PaneLocation, "Unknown">;
  readonly cwd: string;
  readonly generation: string;
  readonly serverGeneration: number;
}

export interface CommandResult {
  code: number;
  stdout: number[];
  stderr: number[];
}

export function sameLocation(a: PaneLocation, b: PaneLocation) {
  return a === b || (typeof a === "object" && typeof b === "object" &&
    a.Ssh.host === b.Ssh.host && a.Ssh.session === b.Ssh.session);
}

export function resolveTarget(
  last: PaneTarget | null | undefined,
  p: PaneInfo | undefined,
  status: Pick<Status, "state" | "generation">,
): PaneTarget | null {
  if (status.state !== "connected" || !p?.context || p.exited != null || !p.cwd) return null;
  const { location, state, generation } = p.context;
  if (!generation || state !== "Ready" || (location !== "Local" &&
      (typeof location !== "object" || !location?.Ssh?.host || !location.Ssh.session))) return null;
  if (last && last.serverGeneration === status.generation && last.pane === p.id &&
      last.generation === generation && last.cwd === p.cwd && sameLocation(last.location, location)) return last;
  return { pane: p.id, cwd: p.cwd, location, generation, serverGeneration: status.generation };
}

export async function executeTarget(
  target: PaneTarget,
  argv: string[],
  timeoutMs: number,
  current: () => PaneTarget | null,
  request: (op: object) => Promise<unknown>,
): Promise<CommandResult | null> {
  if (current() !== target) return null;
  const { pane, generation } = target;
  try {
    const result = await request({ ExecPane: { pane, generation, argv, timeout_ms: timeoutMs } }) as { Executed: CommandResult };
    return current() === target ? result.Executed : null;
  } catch (error) {
    if (current() !== target) return null;
    throw error;
  }
}
