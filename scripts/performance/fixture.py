"""Deterministic local-only fixtures, independent of any developer checkout."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time

NAMES = 5000
LINES = 6000
TICKS = 1050
INTERVAL = 0.020
BLOCK = ("\033[36m0123456789\033[0m 终端 workspace output | abcdef0123456789\n" * 32).encode()


def build(root):
    for i in range(6):
        (root / f"tab-{i}").mkdir()
    (root / "diff-done").mkdir()
    big = root / "bigdir"
    big.mkdir()
    for i in range(NAMES):
        (big / f"item-{i:05d}").mkdir()
    repo = root / "bigdiff"
    repo.mkdir()
    def git(*args):
        subprocess.run(["git", *args], cwd=repo, check=True)
    git("init", "-qb", "main")
    for tag in ("old", "new"):
        (repo / "lines.txt").write_text("".join(f"bench-{tag}-{i:06d} abcdefghijklmnop\n" for i in range(LINES)))
        if tag == "old":
            git("add", "lines.txt")
            git("-c", "user.name=Tester", "-c", "user.email=test@example.invalid", "commit", "-qm", "baseline")


def run(root, mode):
    if mode == "diff":
        times = []
        for _ in range(5):
            start = time.perf_counter()
            diff = subprocess.check_output(["git", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--", "lines.txt"])
            times.append((time.perf_counter() - start) * 1000)
            assert len(diff.splitlines()) == 2 * LINES + 5
        (root / "cli.json").write_text(json.dumps({"ms": times, "bytes": len(diff)}))
        return
    assert mode in "0123" and len(mode) == 1
    (root / ("ready-" + mode)).touch()
    until = time.monotonic() + 12
    while len(list(root.glob("ready-*"))) != 4:
        if time.monotonic() > until:
            raise SystemExit("missing PTY")
        time.sleep(.02)
    stamp = {"start": time.time() * 1000}
    start = time.monotonic()
    for i in range(TICKS):
        os.write(1, BLOCK)
        time.sleep(max(0, start + INTERVAL * (i + 1) - time.monotonic()))
    stamp.update(end=time.time() * 1000, bytes=TICKS * len(BLOCK))
    (root / ("stream-" + mode + ".json")).write_text(json.dumps(stamp))


if __name__ == "__main__":
    run(Path(os.environ["OMG_BENCH_ROOT"]), sys.argv[1])
