"""One operation on the originating host, supplied to python3 -I -S -c by Nex.

No daemon, network, installed helper, shell interpolation or client-supplied
command. Reconstruct the patch in the same worktree immediately before apply.
"""
import contextlib
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

STALE = "Git state changed. Refresh and review the changes again."
UNKNOWN = "Result unknown. Check Git status and history before acting again."
FLAGS = ["git", "--no-pager", "--no-optional-locks", "--literal-pathspecs",
         "-c", "core.fsmonitor=false", "-c", "color.ui=false", "-c", "core.quotePath=false"]
DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-relative",
        "--unified=3", "--no-color-moved", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"]


class Refused(Exception):
    pass


def require(ok, reason=STALE):
    if not ok:
        raise Refused(reason)


def git(*args, index=None, data=None, codes=(0,)):
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_EDITOR="false",
               LC_ALL="C", LANG="C", LANGUAGE="C")
    if index is not None:
        env["GIT_INDEX_FILE"] = str(index)
    r = subprocess.run(FLAGS + list(args), env=env, input=data or b"",
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if r.returncode not in codes:
        raise Refused(r.stderr.decode("utf-8", "replace").strip()[:400] or "Git refused the operation.")
    return r.stdout


def line(*args):
    return git(*args).decode("utf-8").removesuffix("\n")


def digest(value):
    return hashlib.sha256(value).hexdigest()


def identity(path):
    info = path.stat()
    return info.st_dev, info.st_ino


def file_hash(path, index=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not index and stat.S_ISLNK(info.st_mode):
        return "link:" + digest(os.fsencode(os.readlink(path)))
    require(stat.S_ISREG(info.st_mode), "Only individual files can be staged.")
    h = hashlib.sha256()
    with path.open("rb") as f:
        for part in iter(lambda: f.read(131072), b""):
            h.update(part)
    return str(info.st_mode) + ":" + h.hexdigest()


class Worktree:
    def __init__(self, request):
        self.request = request
        try:
            self.root = Path(line("rev-parse", "--show-toplevel"))
        except Refused as e:
            low = str(e).lower()
            if "not a git repository" in low or "must be run in a work tree" in low:
                raise Refused("This folder is outside a Git repository.")
            raise
        self.directory = Path(line("rev-parse", "--absolute-git-dir"))
        self.index = Path(line("rev-parse", "--path-format=absolute", "--git-path", "index"))
        require(self.root.is_absolute() and self.directory.is_absolute() and self.index.is_absolute())
        os.chdir(self.root)
        self.before = self.fingerprint()
        self.raw = git("status", "--porcelain=v2", "--branch", "-z",
                       "--untracked-files=all", "--ignore-submodules=dirty").decode("utf-8")
        require(self.before == self.fingerprint())
        self.guard = digest(json.dumps([request["binding"], self.before, self.raw]).encode())
        self.initial = self.raw.startswith("# branch.oid (initial)\0")

    def fingerprint(self):
        return [str(self.root), identity(self.root), str(self.directory), identity(self.directory),
                str(self.index), file_hash(self.index, True),
                git("symbolic-ref", "-q", "HEAD", codes=(0, 1)).hex(),
                git("rev-parse", "--verify", "-q", "HEAD", codes=(0, 1)).hex()]

    def check(self):
        require(self.before == self.fingerprint() and identity(Path.cwd()) == identity(self.root))

    def selected(self):
        path = self.request["path"]
        area = self.request["area"]
        require(path and not path.startswith("/") and "\0" not in path and
                all(p not in ("", ".", "..") for p in path.split("/")), "Invalid file path.")
        require(Path(path).parent.resolve() == self.root.joinpath(path).parent)
        # Match an actual status record. A pathspec must never expand a
        # directory, a submodule, or both sides of a rename implicitly.
        records = iter(self.raw.split("\0"))
        for record in records:
            if record.startswith("2 "):
                next(records)
            if area == "untracked" and record == "? " + path:
                return path
            if record.startswith(("1 ", "2 ")):
                fields = record.split(" ", 8 if record[0] == "1" else 9)
                if fields[-1] != path or fields[2] != "N...":
                    continue
                x, y = fields[1]
                if (area == "staged" and x in "AMDT") or (area == "working" and y in "MDT"):
                    return path
        raise Refused("Refresh Git or handle this change in the terminal.")

    def review(self):
        path = self.selected()
        area = self.request["area"]
        mark = None if area == "staged" else file_hash(Path(path))
        if area == "untracked":
            patch = git("diff", "--no-index", *DIFF, "--", "/dev/null", path, codes=(0, 1))
        else:
            patch = git("diff", *DIFF, *(["--cached"] if area == "staged" else []), "--", path)
        if area != "staged":
            require(mark == file_hash(Path(path)))
        self.check()
        proof = digest(json.dumps([self.guard, path, area, mark, digest(patch)]).encode())
        hunks = []
        if area == "working" and b"\nold mode " not in patch and b"\ndeleted file " not in patch:
            parts = re.split(br"(?m)(?=^@@ -[0-9])", patch)
            if b"\n+++ b/" in parts[0] or b'\n+++ "b/' in parts[0]:
                hunks = [parts[0] + part for part in parts[1:]]
        return proof, patch, hunks, mark

    @contextlib.contextmanager
    def locked(self, private):
        lock = Path(str(self.index) + ".lock")
        try:
            handle = lock.open("xb")
        except FileExistsError:
            raise Refused("Git index is busy. Finish other Git operations and refresh.")
        published = False
        try:
            with handle:
                self.check()
                yield
                with private.open("rb") as src:
                    shutil.copyfileobj(src, handle)
                if self.index.exists():
                    os.fchmod(handle.fileno(), self.index.stat().st_mode & 0o777)
                handle.flush()
                os.fsync(handle.fileno())
                os.replace(lock, self.index)
                published = True
        finally:
            if not published:
                lock.unlink(missing_ok=True)

    @staticmethod
    def other_changes(index, path):
        # A literal path can still name a directory/file conflict. Reject
        # implicit changes to a parent, child, or unrelated index entry.
        records = git("diff", "--cached", "--raw", "--no-renames", "--no-abbrev",
                      "--no-ext-diff", "--no-textconv", "-z", index=index).split(b"\0")
        require(records.pop() == b"" and len(records) % 2 == 0)
        return [(meta, name) for meta, name in zip(records[::2], records[1::2])
                if name != os.fsencode(path)]

    def write(self, kind, private):
        if self.index.exists():
            shutil.copyfile(self.index, private)
        self.check()
        if kind in ("commit", "amend"):
            require(not any((self.directory / f).exists() for f in
                            ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer")),
                    "Finish the current Git operation in the terminal.")
            message = self.request["message"]
            require(message.strip() and "\0" not in message and len(message.encode()) <= 8192,
                    "Enter a commit message up to 8 KiB.")
            require(kind != "amend" or not self.initial)
            require(private.exists(), "No changes staged.")
            # Hold the real index lock, but give porcelain its own private
            # index. Git still runs the user's hooks, signing and ref checks.
            with self.locked(private):
                try:
                    git("commit", *(["--amend"] if kind == "amend" else []), "-F", "-",
                        data=message.encode(), index=private)
                except Refused:
                    if self.before != self.fingerprint():
                        raise Refused(UNKNOWN)
                    raise
            return
        require(kind in ("stage", "unstage", "hunk"))
        path = self.selected()
        proof, _, hunks, mark = self.review()
        require(proof == self.request.get("proof"))
        require((kind == "unstage") == (self.request["area"] == "staged"))
        others = self.other_changes(private, path)
        if kind == "stage":
            git("add", "--all", "--", path, index=private)
        elif kind == "unstage":
            if self.initial:
                git("rm", "--cached", "-f", "--", path, index=private)
            else:
                git("restore", "--staged", "--source=HEAD", "--", path, index=private)
        else:
            i = self.request["hunk"]
            require(type(i) is int and 0 <= i < len(hunks))
            git("apply", "--cached", "--whitespace=nowarn", "-", index=private, data=hunks[i])
        require(others == self.other_changes(private, path),
                "This would also change a different index entry. Use the terminal.")
        with self.locked(private):
            if kind != "unstage":
                require(file_hash(Path(path)) == mark)

    def run(self):
        kind = self.request["kind"]
        if kind == "snapshot":
            return {"root": str(self.root), "raw": self.raw, "guard": self.guard}
        require(self.request.get("guard") == self.guard)
        if kind == "review":
            proof, patch, hunks, _ = self.review()
            return {"proof": proof, "patch": patch.decode("utf-8", "replace"), "hunks": len(hunks)}
        if kind == "message":
            require(not self.initial)
            message = line("log", "-1", "--format=%B", "--no-show-signature", "HEAD", "--")
            self.check()
            return {"message": message}
        with tempfile.TemporaryDirectory(prefix="omg-git-", dir=self.index.parent) as temp:
            self.write(kind, Path(temp) / "index")
        return {"applied": True}


def main():
    try:
        # Ambient overrides can point a valid cwd at an unrelated repository.
        for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
                     "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"):
            require(name not in os.environ, "Git environment overrides require the terminal.")
        print(json.dumps(Worktree(json.loads(sys.argv[1])).run()))
    except Refused as e:
        print(json.dumps({"error": str(e)}))


if __name__ == "__main__":
    main()
