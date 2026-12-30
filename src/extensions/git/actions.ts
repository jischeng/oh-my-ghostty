import { parsePatch, parseStatus, type Change, type Repository } from "./repository";

type PathInput = { path: string; area: Change["area"] };
export type Write =
  | { kind: "stage" | "unstage" }
  | { kind: "hunk"; hunk: number }
  | { kind: "commit" | "amend"; message: string };

export type GitOperation =
  | { kind: "snapshot" }
  | ({ kind: "review"; guard: string } & PathInput)
  | { kind: "message"; guard: string }
  | ({ kind: "commit" | "amend"; guard: string; message: string })
  | ({ kind: "stage" | "unstage" | "hunk"; guard: string; proof: string; hunk?: number } & PathInput);

export interface Response {
  root?: string;
  raw?: string;
  guard?: string;
  patch?: string;
  proof?: string;
  hunks?: number;
  message?: string;
  error?: string;
  applied?: boolean;
  unknown?: boolean;
}

export type Operate = (op: GitOperation) => Promise<Response>;
export type CheckedRepository = Repository & { guard?: string };
export const unknownResult = "Result unknown. Check Git status and history before acting again.";

export function snapshot(result: Response): CheckedRepository {
  if (result.error) throw new Error(result.error);
  if (!result.root || !result.raw || !result.guard) throw new Error("Invalid Git snapshot");
  return { ...parseStatus(result.root, result.raw), guard: result.guard };
}

export function reviewable(change: Change) {
  return !change.from && !change.directory && change.area !== "conflict";
}

export function reviewed(result: Response) {
  if (result.error) throw new Error(result.error);
  if (!result.proof || result.patch == null) throw new Error("Incomplete Git review");
  const patch = parsePatch(result.patch);
  const ranges = patch.filter((row) => row.kind === "hunk").map((line) => line.text.split("@@")[1]!.trim());
  const hunks = ranges.length === result.hunks ? ranges : [];
  return { patch, review: { proof: result.proof, hunks } };
}

export function writeRequest(
  repo: CheckedRepository, item: Change | undefined, review: { proof: string; hunks: string[] } | undefined, write: Write,
): GitOperation | null {
  const guard = repo.guard;
  if (!guard) return null;
  if ("message" in write) {
    if (item || !write.message.trim() || repo.changes.some((c) => c.area === "conflict")) return null;
    if (write.kind === "amend" ? repo.oid === "(initial)" : !repo.changes.some((c) => c.area === "staged")) return null;
    return { ...write, guard };
  }
  if (!item || !repo.changes.includes(item) || !review || !reviewable(item)) return null;
  if ((write.kind === "unstage") !== (item.area === "staged")) return null;
  if (write.kind === "hunk" && (item.area !== "working" || !Number.isInteger(write.hunk) || !review.hunks[write.hunk])) return null;
  return { ...write, guard, proof: review.proof, area: item.area, path: item.path };
}
