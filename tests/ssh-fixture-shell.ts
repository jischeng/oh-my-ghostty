// Closing a test's tab detaches its omgd shell, which consumes a slot on
// the shared SSH fixture for up to 72 hours. End only our own idle test
// shell and let its exit reach the server before disposing the client.
import { Nex } from "nex-native";
import type { PaneTarget } from "../src/nex/target";
import { sshTarget, type PaneInfo, type Status } from "../src/nex/types";

export async function exitFixtureShell(
  original: PaneTarget | null,
  read: (id: number) => PaneInfo | undefined,
  connection: Status | null,
) {
  if (!original || original.location === "Local" || original.location.Ssh.host !== "omg-ssh-test" ||
      connection?.state !== "connected" || connection.generation !== original.serverGeneration) return;
  const pane = read(original.pane);
  const target = sshTarget(pane);
  if (!pane || pane.exited != null || pane.context.state !== "Ready" || pane.password_input !== false ||
      target?.host !== original.location.Ssh.host || target.session !== original.location.Ssh.session) return;
  Nex.sendText(original.pane, "exit 0\r");
  const deadline = Date.now() + 5000;
  while (read(original.pane)) {
    if (Date.now() >= deadline) throw new Error("The test's SSH shell did not exit");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
