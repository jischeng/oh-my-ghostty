// The server's model as the native module hands it over (serde's JSON of
// `nex_core::proto`): sessions own tabs, a tab owns a split layout of
// panes. The server owns all of it; the app only draws it and asks for
// changes.

export type Axis = "Horizontal" | "Vertical";

export type Layout = { Pane: number } | { Split: { axis: Axis; children: [number, Layout][] } };

export type Activity = "Idle" | "Working" | "Blocked" | "Error" | "Done";

export type PaneLocation = "Local" | "Unknown" | { Ssh: { host: string; session: string } };
export type ConnectionState = "Connecting" | "Ready" | "Reconnecting" | "Attention" | "SessionGone" | "Disconnected" | "Unknown";

export interface PaneContext {
  location: PaneLocation;
  state: ConnectionState;
  /** Opaque server identity for this location, directory and attachment. */
  generation: string;
}

export interface PaneInfo {
  context: PaneContext;
  id: number;
  name: string | null;
  title: string;
  cwd: string;
  program: string;
  pid: number | null;
  cols: number;
  rows: number;
  exited: number | null;
  activity: Activity;
  activity_message: string | null;
  progress: number | null;
  bell: boolean;
  owner: number | null;
  last_output_ms: number;
  at_prompt: boolean;
  /** Protocol 10. Unknown is never proof of safe input. */
  password_input?: boolean | null;
  /** OS-derived local foreground process group, absent over SSH. */
  foreground_pid?: number | null;
  /** OSC 7501 explicit title only. Display data, never trusted identity. */
  program_status?: { app: string; title: string } | null;
}

export function sshTarget(p: PaneInfo | undefined) {
  const location = p?.context.location;
  return typeof location === "object" ? location.Ssh : null;
}

/** A remote path must never become a local spawn directory. */
export function localDirectory(p: PaneInfo | undefined) {
  return p?.context.location === "Local" && p.context.state === "Ready" ? p.cwd || null : null;
}

export interface TabInfo {
  id: number;
  name: string | null;
  layout: Layout;
  focused: number;
  zoomed: number | null;
  muted: boolean;
  /** Panes floating above the split layout, bottom to top. */
  floats: Float[];
}

/** A pane floating above a tab's split layout (Rex's floating layer). */
export interface Float {
  pane: number;
  /** x, y, width and height as fractions of the tab's area. */
  bounds: [number, number, number, number];
  minimized: boolean;
}

export interface SessionInfo {
  id: number;
  name: string;
  auto_name?: boolean;
  tabs: TabInfo[];
  active_tab: number;
  created_at: number;
  last_active_at: number;
  /** Panes in none of its tabs that keep running (Rex's detached blocks). */
  hidden: number[];
}

export interface Model {
  version: number;
  sessions: SessionInfo[];
  panes: PaneInfo[];
}

export interface ServerInfo {
  version: string;
  protocol: number;
  pid: number;
  host_name: string;
  os: string;
  started_at: number;
  address: string;
  default_shell: string;
  clients: number;
}

export interface Status {
  state: "idle" | "connecting" | "connected" | "disconnected";
  message: string | null;
  origin: "running" | "spawned" | "embedded" | null;
  address: string | null;
  clientId: number | null;
  server: ServerInfo | null;
  generation: number;
}

export type SplitDirection = "Right" | "Left" | "Down" | "Up" | "Auto";
export type Direction = "Left" | "Right" | "Up" | "Down";

export interface DirEntry {
  name: string;
  is_dir: boolean;
  size: number;
}

export interface DirListing {
  path: string;
  entries: DirEntry[];
}

export type PaneEvent =
  | { type: "bell"; pane: number }
  | { type: "notify"; pane: number; title: string | null; body: string }
  | { type: "activity"; pane: number; activity: string; message: string | null }
  | { type: "clipboard"; pane: number; text: string }
  | { type: "exited"; pane: number; code: number }
  | { type: "commandFinished"; pane: number; code: number | null; millis: number };

export function layoutPanes(layout: Layout): number[] {
  if ("Pane" in layout) return [layout.Pane];
  return layout.Split.children.flatMap(([, child]) => layoutPanes(child));
}

/** Every pane of a tab: the tiled ones, then the floating ones. */
export function tabPanes(tab: TabInfo): number[] {
  return [...layoutPanes(tab.layout), ...(tab.floats ?? []).map((f) => f.pane)];
}

export const emptyModel: Model = { version: 0, sessions: [], panes: [] };
