#!/usr/bin/env python3
"""Unified runner for the OMG 1.0 Remote Runtime reliability stress & soak benchmarks.

Run inside `omg-dev` from the worktree root:
  omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/run_all.py --quick
  omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/run_all.py
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import time
from typing import Any

sys.dont_write_bytecode = True

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from bench_churn import run_churn
from bench_concurrency import run_concurrency
from bench_reconnect import run_reconnect
from bench_soak import run_soak


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--quick", action="store_true", help="Run fast smoke parameters (~60-90s total)")
    parser.add_argument(
        "--suite",
        choices=["all", "churn", "reconnect", "concurrency", "soak"],
        default="all",
        help="Which benchmark(s) to execute",
    )
    parser.add_argument("--soak-duration", type=int, default=None, help="Override soak duration in seconds")
    parser.add_argument("--nexd-bin", default=None)
    parser.add_argument("--json-out", type=Path, default=None, help="Write full structured JSON report to this path")
    args = parser.parse_args()

    suites = ["churn", "reconnect", "concurrency", "soak"] if args.suite == "all" else [args.suite]
    summary: dict[str, Any] = {
        "mode": "quick" if args.quick else "full",
        "started_epoch": int(time.time()),
        "suites": {},
    }
    t0 = time.monotonic()
    rc = 0

    for name in suites:
        print(f"\n{'#' * 100}\n# SUITE: {name.upper()} (mode={'quick' if args.quick else 'full'})\n{'#' * 100}\n", flush=True)
        if name == "churn":
            res = run_churn(
                close_pane_cycles=4 if args.quick else 20,
                clean_exit_cycles=4 if args.quick else 12,
                midflight_cycles=2 if args.quick else 4,
                settle_secs=1.5 if args.quick else 2.5,
                nexd_bin=args.nexd_bin,
            )
            if res["verdict"]["true_local_leaks"] or res["verdict"]["remote_close_failed"]:
                rc = 1
        elif name == "reconnect":
            res = run_reconnect(
                cycles=4 if args.quick else 10,
                cut_secs=1.0 if args.quick else 2.0,
                include_blackhole=not args.quick,
                nexd_bin=args.nexd_bin,
            )
            if res["verdict"]["leaks_or_failures"]:
                rc = 1
        elif name == "concurrency":
            res = run_concurrency(
                stream_panes=4 if args.quick else 5,
                probes=8 if args.quick else 20,
                rate_kb_per_pane=512,
                nexd_bin=args.nexd_bin,
            )
        elif name == "soak":
            dur = args.soak_duration if args.soak_duration is not None else (30 if args.quick else 240)
            res = run_soak(
                duration_s=dur,
                sample_interval_s=3.0 if args.quick else 5.0,
                nexd_bin=args.nexd_bin,
            )
            if res["verdict"]["errors"] or not res["verdict"]["persistent_pids_intact"]:
                rc = 1
        else:
            raise ValueError(name)
        summary["suites"][name] = res

    summary["total_elapsed_s"] = round(time.monotonic() - t0, 2)
    if args.json_out:
        args.json_out.write_text(json.dumps(summary, indent=2), encoding="utf-8")
        print(f"\nWrote JSON summary to {args.json_out}")
    print(f"\nALL REQUESTED SUITES FINISHED in {summary['total_elapsed_s']}s (exit={rc})")
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
