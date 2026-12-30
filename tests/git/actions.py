"""Disposable real-Git tests. With --ssh, run the same suite on omg-ssh-test."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

PROGRAM = Path(__file__).resolve().parents[2].joinpath("ext/nex-native/src/git_action.py").read_text() if __file__ != "<stdin>" else os.environ["OMG_GIT_SOURCE"]
SPECIAL = "目录/- :(glob)*[x] ' \" $\n.txt"


class Actions(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="omg-write-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.git("init", "-qb", "main")
        self.git("config", "user.name", "Git test")
        self.git("config", "user.email", "git@example.invalid")
        self.path = self.root / SPECIAL
        self.path.parent.mkdir()
        self.path.write_text("initial\n")
        self.binding = {"location": "Local", "pane": 12, "generation": "g1", "serverGeneration": 1}

    def git(self, *args):
        return subprocess.check_output(["git", "--literal-pathspecs", *args], cwd=self.root)

    def call(self, kind, **kwargs):
        command = json.dumps({"binding": self.binding, "kind": kind, **kwargs})
        return json.loads(subprocess.check_output(["python3", "-I", "-S", "-c", PROGRAM, command], cwd=self.root))

    def guard(self):
        return self.call("snapshot")["guard"]

    def review(self, area, path=SPECIAL):
        spec = dict(guard=self.guard(), path=path, area=area)
        result = self.call("review", **spec)
        self.assertIn("proof", result)
        return dict(spec, proof=result["proof"])

    def apply(self, kind, **kwargs):
        self.assertEqual(self.call(kind, **kwargs), {"applied": True})

    def initial(self):
        self.git("add", "--", SPECIAL)
        self.git("commit", "-qm", "initial")

    def test_initial_and_literal_paths(self):
        for name in ["-x", ":(glob)*", "目录/other", "文件 $()"]:
            (self.root / name).write_text(name)
        self.apply("stage", **self.review("untracked"))
        self.assertEqual(self.git("ls-files", "-z"), SPECIAL.encode() + b"\0")
        self.apply("unstage", **self.review("staged"))
        self.assertEqual(self.git("ls-files", "-z"), b"")
        self.assertTrue(self.path.exists())
        self.apply("stage", **self.review("untracked", ":(glob)*"))
        self.apply("stage", **self.review("untracked", "-x"))
        self.apply("commit", guard=self.guard(), message="- 首次提交\n\nbody $HOME")
        self.assertEqual(self.git("ls-files", "-z"), b"-x\0:(glob)*\0")
        self.assertEqual(self.git("log", "-1", "--format=%s").decode(), "- 首次提交\n")

    def test_two_hunks_amend_and_partial(self):
        data = ["line %s\n" % i for i in range(40)]
        self.path.write_text("".join(data))
        self.initial()
        first = self.git("rev-parse", "HEAD")
        data[1] = "one\n"
        data[36] = "two\n"
        self.path.write_text("".join(data))
        args = self.review("working")
        preview = self.call("review", **args)
        self.assertEqual(preview["hunks"], 2)
        self.assertIn("error", self.call("hunk", hunk=2, **args))
        self.apply("hunk", hunk=1, **args)
        self.assertIn("error", self.call("hunk", hunk=1, **args))
        self.assertIn(b"+two", self.git("diff", "--cached"))
        self.assertNotIn(b"+one", self.git("diff", "--cached"))
        self.assertIn(b"+one", self.git("diff"))
        self.apply("unstage", **self.review("staged"))
        self.assertFalse(self.git("diff", "--cached"))
        self.apply("hunk", hunk=0, **self.review("working"))
        self.apply("commit", guard=self.guard(), message="partial\n\nbody")
        self.assertIn(b"+two", self.git("diff"))
        self.assertEqual(self.call("message", guard=self.guard())["message"].strip(), "partial\n\nbody")
        self.apply("amend", guard=self.guard(), message="reword")
        self.assertEqual(self.git("rev-parse", "HEAD^"), first)
        self.assertEqual(self.git("log", "-1", "--format=%s"), b"reword\n")
        self.assertIn(b"+two", self.git("diff"))

    def test_reload_refuses_foreign_or_stale_state(self):
        self.initial()
        self.path.write_text("modified\n")
        args = self.review("working")
        for changed in [dict(pane=13), dict(generation="g2"), dict(serverGeneration=2),
                        dict(location={"Ssh": {"host": "omg-ssh-test", "session": "abc"}})]:
            self.assertIn("error", self.call("stage", **args, binding=dict(self.binding, **changed)))
        self.path.write_text("other\n")
        self.assertIn("error", self.call("stage", **args))
        args = self.review("working")
        self.git("commit", "-q", "--allow-empty", "-m", "advance")
        self.assertIn("error", self.call("stage", **args))
        args = self.review("working")
        self.git("switch", "-qc", "other")
        self.assertIn("error", self.call("stage", **args))
        args = self.review("working")
        blob = self.git("rev-parse", "HEAD:" + SPECIAL).decode().strip()
        self.git("update-index", "--cacheinfo", "100755", blob, SPECIAL)
        self.assertIn("error", self.call("stage", **args))
        self.assertNotIn(b"other", self.git("diff", "--cached"))
        args = self.review("working")
        with tempfile.TemporaryDirectory() as second:
            orig = self.root
            shutil.copytree(orig, second, dirs_exist_ok=True)
            self.root = Path(second)
            self.assertIn("error", self.call("stage", **args))
            self.root = orig

    def test_delete_busy_conflict_and_hooks(self):
        self.initial()
        self.path.unlink()
        args = self.review("working")
        lock = self.root / ".git/index.lock"
        lock.write_text("other")
        self.assertIn("busy", self.call("stage", **args)["error"])
        self.assertEqual(lock.read_text(), "other")
        lock.unlink()
        self.apply("stage", **args)
        self.assertFalse(self.git("ls-files"))
        hook = self.root / ".git/hooks/pre-commit"
        hook.write_text("#!/bin/sh\necho 'policy rejected' >&2\nexit 1\n")
        hook.chmod(0o755)
        old = self.guard()
        self.assertIn("policy rejected", self.call("commit", guard=old, message="x")["error"])
        self.assertEqual(self.guard(), old)
        self.assertFalse(lock.exists())
        self.apply("unstage", **self.review("staged"))
        self.assertTrue(self.git("ls-files"))
        self.assertFalse(self.path.exists())

    def test_single_file_does_not_remove_a_parent_entry(self):
        parent = self.root / "old-file"
        parent.write_text("parent")
        self.git("add", "old-file")
        self.initial()
        parent.unlink()
        parent.mkdir()
        (parent / "other").write_text("child")
        before = self.git("ls-files", "--stage", "-z")
        spec = self.review("untracked", "old-file/other")
        self.assertIn("error", self.call("stage", **spec))
        self.assertEqual(before, self.git("ls-files", "--stage", "-z"))

    def test_modified_index_is_never_committed_by_old_confirmation(self):
        self.initial()
        self.path.write_text("staged")
        self.git("add", "--", SPECIAL)
        guard = self.guard()
        self.path.write_text("other new work")
        self.git("add", "--", SPECIAL)
        self.assertIn("error", self.call("commit", guard=guard, message="not reviewed"))
        self.assertIn("error", self.call("amend", guard=guard, message="not reviewed"))
        self.assertEqual(self.git("rev-list", "--count", "HEAD").strip(), b"1")
        self.assertIn(b"other new work", self.git("diff", "--cached"))

    def test_path_and_proof_are_mandatory(self):
        spec = self.review("untracked")
        for bad in ("../outside", "/tmp", ".", "目录", SPECIAL + "\0"):
            self.assertIn("error", self.call("stage", **dict(spec, path=bad)))
        self.assertIn("error", self.call("stage", **dict(spec, proof="bad")))
        self.assertIn("error", self.call("unstage", **spec))
        self.assertIn("error", self.call("amend", guard=self.guard(), message="oops"))
        self.assertFalse(self.git("ls-files"))


if __name__ == "__main__":
    if sys.argv[1:] == ["--ssh"]:
        if not Path("/.dockerenv").exists() or os.environ.get("HOME") != "/home/chengjisheng/omg-dev/home":
            raise SystemExit("Run via omg-dev exec")
        prelude = "import os\nos.environ['OMG_GIT_SOURCE'] = " + repr(PROGRAM) + "\n"
        subprocess.run(["ssh", "-o", "BatchMode=yes", "omg-ssh-test", "python3 -I -S -"],
                       input=prelude + Path(__file__).read_text(), text=True, check=True)
    else:
        unittest.main(verbosity=2)
