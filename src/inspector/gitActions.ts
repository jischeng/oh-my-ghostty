import { Nex } from "nex-native";
import { focusedPaneTarget } from "../nex/client";
import type { PaneTarget } from "../nex/target";
import { showToast } from "../state/toasts";
import { unknownResult, type Operate, type Response } from "../extensions/git/actions";

/** Reads can be abandoned. A dispatched write must still report its outcome,
 * even if the panel was closed or another pane has since taken focus. */
export function gitOperations(target: PaneTarget): Operate {
  return async (operation) => {
    if (focusedPaneTarget() !== target) return { error: "Pane changed. Refresh Git." };
    const write = !["snapshot", "review", "message"].includes(operation.kind);
    let result: Response;
    try {
      result = await Nex.gitAction(target, operation) as Response;
    } catch (e) {
      if (!write) throw e;
      result = { unknown: true };
    }
    // The list itself shows a successful index update. A bottom-right
    // notice would intercept the next file or hunk action.
    if (write && (!result.applied || focusedPaneTarget() !== target)) {
      const host = target.location === "Local" ? "Local" : target.location.Ssh.host;
      const success = result.applied === true;
      showToast({
        kind: success ? "success" : "error",
        title: host + " · Git " + operation.kind + (success ? " completed" : " not confirmed"),
        body: success ? target.cwd : result.error || unknownResult,
      }, success ? 3000 : 10000);
    }
    return result;
  };
}
