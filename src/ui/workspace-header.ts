import { context } from "nsh";

/** The host owns the title bar. Content using its top edge must leave room
 * for native window buttons and the shared inspector control. */
export const WorkspaceHeader = context<{
  leading: () => number;
  trailing: () => number;
  draggable: () => boolean;
}>({ leading: () => 0, trailing: () => 0, draggable: () => false });

export function headerRoom(width: () => number) {
  const header = WorkspaceHeader();
  return () => Math.max(0, width() - header.leading() - header.trailing());
}
