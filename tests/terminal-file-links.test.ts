import { expect, test } from "nsh/test";
import { belongsTo, fileLocation, type FileHit } from "../src/workspace/fileLinks";
import { resolveTarget, type PaneTarget } from "../src/nex/target";
import type { PaneInfo } from "../src/nex/types";

const target: PaneTarget = {
  pane: 9, serverGeneration: 1, generation: "a3", cwd: "/tmp/same",
  location: { Ssh: { host: "dev@build", session: "remote-1" } },
};
const hit: FileHit = { pane: 9, generation: "a3", server: 1, path: "src/中文 file.ts", line: 42 };

test("relative paths preserve the clicked pane directory and exactly one-based lines", () => {
  expect(fileLocation(hit, target)).toEqual({ path: "/tmp/same/src/中文 file.ts", line: 42, uri: false });
  expect(fileLocation({ ...hit, path: "../x", line: 0 }, target)?.path).toBe("/tmp/same/../x");
  expect(fileLocation({ ...hit, path: "/tmp/absolute.rs", line: 0 }, target)?.line).toBe(undefined);
  expect(fileLocation({ ...hit, path: "~/notes.md" }, target)).toBe(null);
  expect(fileLocation({ ...hit, path: "~/notes.md" }, target, "/home/dev")?.path).toBe("/home/dev/notes.md");
  expect(fileLocation({ ...hit, path: "literal/$(touch x);.ts" }, target)?.path).toBe("/tmp/same/literal/$(touch x);.ts");
});

test("missing, switched, offline or reused pane identities never produce a file target", () => {
  expect(belongsTo(hit, null)).toBe(false);
  for (const other of [{ pane: 10 }, { serverGeneration: 2 }, { generation: "a4" }, { generation: "" }]) {
    expect(fileLocation(hit, { ...target, ...other })).toBe(null);
  }
  const source = { id: 9, cwd: "/tmp/same", exited: null, context: { generation: "a3", state: "Ready", location: target.location } } as PaneInfo;
  const status = { state: "connected", generation: 1 } as const;
  expect(belongsTo(hit, resolveTarget(null, source, status))).toBe(true);
  expect(belongsTo(hit, resolveTarget(null, source, { ...status, state: "disconnected" }))).toBe(false);
  for (const context of [{ ...source.context, location: "Unknown" }, { ...source.context, state: "Reconnecting" }] as const) {
    expect(belongsTo(hit, resolveTarget(null, { ...source, context }, status))).toBe(false);
  }
});

test("file URLs cannot redirect a remote click to the desktop or a different host", () => {
  const path = "file:///tmp/a%20b.ts#L9";
  expect(fileLocation({ ...hit, path }, target)).toEqual({ path: "/tmp/a b.ts", line: 9, uri: true });
  expect(fileLocation({ ...hit, path: "file://build/tmp/x" }, target)?.path).toBe("/tmp/x");
  expect(fileLocation({ ...hit, path: "file://build/tmp/x" }, { ...target, location: "Local" })).toBe(null);
  for (const path of ["file://other/tmp/x", "file:///tmp/bad%00", "file:///tmp/%xx", "file:///tmp/a#L0", "//server/file", "https://example.org/x", "/tmp/x\nbad"]) {
    expect(fileLocation({ ...hit, path }, target)).toBe(null);
  }
});
