#!/usr/bin/env python3
"""Linux GTK benchmark. Use omg-dev exec python3 scripts/performance/run.py."""
import argparse
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile
import time
from collections import Counter

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "remote-reliability"))
from metrics import _read_proc_cpu_ticks, _read_proc_fds, _read_proc_status, cpu_percent, percentile, CLK_TCK
from fixture import build, NAMES, LINES, TICKS, INTERVAL, BLOCK

SAMPLE = .15
FIELDS = ["epoch_ms", "rss_kib", "fds", "threads", "cpu_ticks", "processes", "zombies",
          "app_rss_kib", "app_fds", "app_threads", "app_cpu_ticks"]


def proc_id(pid):
    try:
        data = Path(f"/proc/{pid}/stat").read_text()
        return int(data[data.rindex(")") + 2:].split()[19])
    except (OSError, ValueError, IndexError):
        return None


class Tree:
    """Follow only descendants of this runner. Retain birth times across reparenting."""
    def __init__(self, pid):
        self.known = {pid: proc_id(pid)}
        self.ticks = {}
        self.names = {}

    def sample(self):
        rss = fds = threads = count = zombies = 0
        app = [0, 0, 0, 0]
        pending = set(self.known)
        visited = set()
        while pending:
            pid = pending.pop()
            born = proc_id(pid)
            if born is None or born != self.known.get(pid, born) or pid in visited:
                continue
            visited.add(pid)
            self.known[pid] = born
            files = Path(f"/proc/{pid}")
            try:
                self.names[pid] = (files / "comm").read_text().strip()
                for child_list in (files / "task").glob("*/children"):
                    try:
                        pending.update(map(int, child_list.read_text().split()))
                    except OSError:
                        pass
            except OSError:
                continue
            memory, _, tasks, _, state = _read_proc_status(pid)
            if state == "?":
                continue
            count += 1
            zombies += int(state == "Z")
            rss += memory
            threads += tasks
            handles = _read_proc_fds(pid)[0]
            fds += handles
            self.ticks[pid] = max(self.ticks.get(pid, 0), _read_proc_cpu_ticks(pid))
            if self.names.get(pid, "").startswith("nsh-app-nex-"):
                app = [memory, handles, tasks, self.ticks[pid]]
        return [round(time.time() * 1000), rss, fds, threads, sum(self.ticks.values()), count, zombies, *app]


def measure(mode, number, out):
    with tempfile.TemporaryDirectory(prefix="omg-perf-") as work:
        root = Path(work)
        build(root)
        shutil.copyfile(HERE / "fixture.py", root / "fixture.py")
        for folder in ("settings", "nex", "codex"):
            (root / folder).mkdir()
        env = dict(os.environ, NEX_HOME=str(root / "nex"), XDG_CONFIG_HOME=str(root / "settings"),
                   NEX_NO_DAEMON="1", SHELL="/usr/bin/zsh", LIBGL_ALWAYS_SOFTWARE="1",
                   GSK_RENDERER="cairo", OMG_BENCH_ROOT=work, CODEX_HOME=str(root / "codex"))
        path = out / f"{number:02d}-{mode}.log"
        command = ["nsh", "test", f"scripts/performance/{mode}.test.tsx", "--target", "linux", "--headless"]
        samples = []
        print("run", number, mode, path, flush=True)
        with path.open("w") as log, subprocess.Popen(command, env=env, stdout=log, stderr=subprocess.STDOUT) as proc:
            tree = Tree(proc.pid)
            while proc.poll() is None:
                samples.append(tree.sample())
                time.sleep(SAMPLE)
        after = []
        done = time.monotonic()
        for offset in (0, .5, 2):
            time.sleep(max(0, done + offset - time.monotonic()))
            after.append(tree.sample())
        text = path.read_text(errors="replace")
        if proc.returncode:
            print(text[-2400:])
            raise RuntimeError("Benchmark failed. No failed run is used as a sample.")
        events = [json.JSONDecoder().raw_decode(line.split("OMG_PERF ", 1)[1])[0]
                  for line in text.splitlines() if "OMG_PERF {" in line]
        streams = [json.loads((root / f"stream-{i}.json").read_text()) for i in range(4)]
        expected = Counter(open=1, baseline=1, newTab=5, switch=12, directory=5, idlePalette=8,
                           outputPalette=12, outputStart=1, outputEnd=1, settled=1)
        if mode == "on":
            expected.update(gitStatus=1, gitDiff=5)
        assert Counter(e["name"] for e in events) == expected, events
        assert all(e["start"] <= e["end"] for e in events)
        assert samples[0][0] <= events[0]["start"] and events[-1]["end"] <= after[0][0]
        for e in events:
            if e["name"] == "outputPalette":
                assert all(s["start"] <= e["start"] and s["end"] >= e["end"] for s in streams), (e, streams)
        assert after[-1][5] == 0, after
        assert any(p[7] > 0 and p[8] > 0 and p[9] > 0 for p in samples)
        return dict(mode=mode, run=number, events=events, streams=streams,
                    cli=json.loads((root / "cli.json").read_text()), samples=samples, after=after,
                    commands=dict(Counter(tree.names.values())), load=list(os.getloadavg()))


def environment():
    def version(*args):
        return subprocess.check_output(args, text=True, stderr=subprocess.STDOUT).splitlines()[0].strip()
    return dict(base=version("git", "rev-parse", "HEAD"), git=version("git", "--version"),
                nsh=version("nsh", "--version"), rust=version("rustc", "--version"), python=platform.python_version(),
                kernel=platform.release(), os=platform.freedesktop_os_release()["PRETTY_NAME"],
                cpu=next(s.split(":", 1)[1].strip() for s in Path("/proc/cpuinfo").read_text().splitlines() if s.startswith("model name")),
                affinity=len(os.sched_getaffinity(0)), ticks=CLK_TCK, sample_ms=SAMPLE * 1000,
                rows=LINES, directories=NAMES, block_bytes=len(BLOCK), interval_s=INTERVAL, blocks=TICKS,
                resolution=[1440, 850], renderer="GTK4 cairo / Xvfb, development host")


def summary(data):
    for mode in ("off", "enabled", "on"):
        runs = [r for r in data["runs"] if r["mode"] == mode]
        if not runs:
            continue
        values = {}
        for run in runs:
            for event in run["events"]:
                if event["name"] not in ("baseline", "settled", "outputStart", "outputEnd"):
                    values.setdefault(event["name"], []).append(event["end"] - event["start"])
            values.setdefault("cliDiff", []).extend(run["cli"]["ms"])
            events = {e["name"]: e["end"] for e in run["events"]}
            live = [p for p in run["samples"] if events["baseline"] <= p[0] <= events["settled"]]
            def near(name, index=-1):
                stamp = [e["end"] for e in run["events"] if e["name"] == name][index]
                return min(run["samples"], key=lambda p: abs(p[0] - stamp))[7] / 1024
            values.setdefault("appGrowthMiB", []).append(near("idlePalette", 0) - near("directory"))
            if mode == "on":
                values.setdefault("firstDiffMiB", []).append(near("gitDiff", 0) - near("gitStatus"))
                values.setdefault("secondDiffMiB", []).append(near("gitDiff", 1) - near("gitDiff", 0))
                values.setdefault("laterDiffsMiB", []).append(near("gitDiff", 4) - near("gitDiff", 1))
            streams = run["streams"]
            loaded = [p for p in live if max(s["start"] for s in streams) <= p[0] <= min(s["end"] for s in streams)]
            assert len(loaded) >= 8 and len(live) > len(loaded)
            for label, points in (("work", live), ("stream", loaded)):
                a, b = points[0], points[-1]
                values.setdefault(label + "CPU", []).append(cpu_percent(a[4], a[0]/1000, b[4], b[0]/1000, data["machine"]["ticks"]))
                assert a[7] and b[7], "GTK app process was not measured"
                values.setdefault(label + "AppCPU", []).append(cpu_percent(a[10], a[0]/1000, b[10], b[0]/1000, data["machine"]["ticks"]))
                for i in (1, 2, 3, 7, 8, 9):
                    values.setdefault(label + "Peak_" + FIELDS[i], []).append(max(p[i] for p in points))
        print(mode, "observations, p50, p95, p99, max")
        for name, nums in values.items():
            print(name, len(nums), *(round(percentile(nums, p), 2) for p in (50, 95, 99, 100)))
        print("after exit (remaining processes at 0, 0.5, 2 s)", [[p[5] for p in r["after"]] for r in runs])


def main():
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--pilot", action="store_true")
    modes.add_argument("--diff-control", action="store_true",
                       help="Keep plugins on in both arms, only vary opening five diffs")
    parser.add_argument("--out", type=Path, default=Path(".nsh/performance"))
    parser.add_argument("--summarize", type=Path)
    args = parser.parse_args()
    if args.summarize:
        summary(json.loads(args.summarize.read_text()))
        return
    if not Path("/.dockerenv").exists() or Path.home() != Path("/home/chengjisheng/omg-dev/home"):
        raise SystemExit("Run via omg-dev exec inside the development container")
    args.out.mkdir(exist_ok=True, parents=True)
    data = dict(machine=environment(), columns=FIELDS, runs=[])
    control = "enabled" if args.diff_control else "off"
    for i, enabled in enumerate("01" if args.pilot else "01101001"):
        data["runs"].append(measure("on" if enabled == "1" else control, i + 1, args.out))
        raw = json.dumps(data, separators=(",", ":"))
        (args.out / "raw.json").write_text(raw.replace("],[", "],\n[").replace("},{", "},\n{") + "\n")
    summary(data)


if __name__ == "__main__":
    main()
