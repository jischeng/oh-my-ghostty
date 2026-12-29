// Directory completion for the existing palette. Use an omgd exec stream,
// never type a probe into a shell or resolve remote paths on this machine.
import { listDir, runPaneCommand } from "./actions";
import type { PaneTarget } from "./target";
import type { DirEntry } from "./types";

export interface DirectoryChoices {
  path: string;
  entries: Pick<DirEntry, "name" | "is_dir">[];
}

// Fixed script, one positional path. No eval, ls parsing, or extra software
// on the remote. NUL separates records even for a name containing a newline.
const scan = `set -e
case "$1" in
  '~') path=$HOME ;;
  '~/'*) path=$HOME/\${1#??} ;;
  /*) path=$1 ;;
  *) path=./$1 ;;
esac
CDPATH='' cd -P "$path"
printf '%s\\000' "$PWD"
for entry in ./* ./.[!.]* ./..?*; do
  if [ -d "$entry" ]; then kind=d
  elif [ -e "$entry" ] || [ -L "$entry" ]; then kind=f
  else continue
  fi
  printf '%s%s\\000' "$kind" "\${entry#./}"
done`;

export function parseChoices(bytes: number[]): DirectoryChoices | null {
  const records = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes)).split("\0");
  const path = records.shift();
  if (!path?.startsWith("/") || /[\x00-\x1f\x7f]/.test(path) || records.pop() !== "") return null;
  const entries = [];
  for (const record of records) {
    const name = record.slice(1);
    // Selecting a result inserts text into a PTY. Never insert control keys.
    if (!/^[df]/.test(record) || !name || name === "." || name === ".." || /[\/\x00-\x1f\x7f]/.test(name)) continue;
    entries.push({ name, is_dir: record[0] === "d" });
  }
  return { path, entries };
}

export async function directoryChoices(target: PaneTarget, path: string): Promise<DirectoryChoices | null> {
  if (target.location === "Local") return listDir(target.pane, path);
  const result = await runPaneCommand(target, ["/bin/sh", "-c", scan, "omg-list", path], 5000);
  return result?.code === 0 ? parseChoices(result.stdout) : null;
}
