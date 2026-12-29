import { expect, test } from "nsh/test";
import type { GitOperation, Response } from "../src/extensions/git/actions";
import { gitModel, type GitState } from "../src/extensions/git/model";

const oid = "a".repeat(40);
const raw = "# branch.oid " + oid + "\0# branch.head main\0" +
  "1 MM N... 100644 100644 100644 " + oid + " " + oid + " 文件.txt\0";
const patch = "@@ -1 +1 @@\n-old\n+new\n@@ -20 +20 @@\n-other\n+change\n";

function setup() {
  let state: GitState = {};
  const calls: GitOperation[] = [];
  let finish!: (response: Response) => void;
  const controller = gitModel({
    host: "omg-ssh-test", remote: true, cwd: "/same",
    run: () => { throw new Error("unexpected secondary command"); },
    operate: async (op) => {
      calls.push(op);
      if (op.kind === "snapshot") return { guard: "guard-" + calls.length, raw, root: "/same" };
      if (op.kind === "review") return { proof: "proof", patch, hunks: 2 };
      return new Promise<Response>((ok) => { finish = ok; });
    },
  }, (next) => { state = next; });
  return { controller, state: () => state, calls, finish: (r: Response) => finish(r) };
}

test("a refreshed or abandoned review cannot be submitted to a reselected pane", async () => {
  const { controller, state, calls } = setup();
  await controller.refresh();
  await controller.select(state().repo!.changes[1]!);
  const old = state();
  await controller.refresh();
  await controller.write(old, { kind: "stage" });
  await controller.select(state().repo!.changes[0]!);
  await controller.write(state(), { kind: "stage" });
  await controller.write(state(), { kind: "hunk", hunk: 0 });
  await controller.write(state(), { kind: "commit", message: "wrong view" });
  controller.close();
  await controller.write(state(), { kind: "unstage" });
  expect(calls.map((op) => op.kind)).toEqual(["snapshot", "review", "snapshot", "review"]);
});

test("a write submits once with the exact path, index guard and hunk proof, even if the response is lost", async () => {
  const { controller, state, calls, finish } = setup();
  await controller.refresh();
  await controller.select(state().repo!.changes[1]!);
  const original = state();
  expect(original.review?.hunks).toEqual(["-1 +1", "-20 +20"]);
  await controller.write(original, { kind: "hunk", hunk: 2 });
  const inFlight = controller.write(original, { kind: "hunk", hunk: 1 });
  await controller.write(original, { kind: "hunk", hunk: 1 });
  await controller.refresh();
  controller.back();
  expect(calls.length).toBe(3);
  expect(calls[2]).toEqual({ kind: "hunk", hunk: 1, guard: "guard-1", proof: "proof", area: "working", path: "文件.txt" });
  finish({ unknown: true });
  await inFlight;
  expect(state().error).toContain("Result unknown");
  await controller.write(original, { kind: "stage" });
  expect(calls.length).toBe(3);
});

test("closing a pane with a dispatched commit never reruns or publishes it to the replacement", async () => {
  const { controller, state, calls, finish } = setup();
  await controller.refresh();
  await controller.write(state(), { kind: "commit", message: "  " });
  const pending = controller.write(state(), { kind: "commit", message: "once" });
  controller.close();
  const replacement = setup();
  await replacement.controller.refresh();
  finish({ applied: true });
  await pending;
  expect(calls.map((c) => c.kind)).toEqual(["snapshot", "commit"]);
  expect(replacement.calls.map((c) => c.kind)).toEqual(["snapshot"]);
});

test("confirmed writes reload, an explicit refusal disarms the old guard", async () => {
  const { controller, state, calls, finish } = setup();
  await controller.refresh();
  const old = state();
  const update = controller.write(old, { kind: "amend", message: "body" });
  finish({ applied: true });
  await update;
  expect(state().repo?.guard).toBe("guard-3");
  await controller.write(old, { kind: "commit", message: "old" });
  const second = controller.write(state(), { kind: "commit", message: "new" });
  finish({ error: "stale" });
  await second;
  expect(state().error).toBe("stale");
  expect(state().repo).toBe(undefined);
  expect(calls.map((c) => c.kind)).toEqual(["snapshot", "amend", "snapshot", "commit"]);
});

test("a host may decorate a published snapshot without arming an old callback", async () => {
  const { controller, state, calls, finish } = setup();
  await controller.refresh();
  await controller.select(state().repo!.changes[1]!);
  const decorated = { ...state(), owner: "inspector" };
  const pending = controller.write(decorated, { kind: "stage" });
  expect(calls.map((c) => c.kind)).toEqual(["snapshot", "review", "stage"]);
  finish({ applied: true });
  await pending;
  await controller.select(state().repo!.changes[1]!);
  await controller.write(decorated, { kind: "stage" });
  expect(calls.filter((c) => c.kind === "stage").length).toBe(1);
});
