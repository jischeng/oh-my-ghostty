#!/usr/bin/env python3
"""Benchmark 3: Multi-Pane Concurrent Output Responsiveness.

Runs 4-6 concurrent remote SSH panes streaming heavy output while measuring interactive
command round-trip latency (p50/p95/max) and ExecPane latency on:
  - Another interactive remote SSH pane
  - A local pane on the same `nexd`

Measures BOTH:
  1. Shared-client (single NexClient subscribed to all streaming + probe panes, matching
     the real OMG desktop app where one TCP connection carries all panes' frames)
  2. Dedicated-client (a second NexClient subscribed ONLY to the probe panes, isolating
     server-side `nexd`/remote `omgd` contention from single-client FIFO head-of-line queueing)
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import tempfile
import time
from typing import Any

sys.dont_write_bytecode = True

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from metrics import (
    CLK_TCK,
    cleanup_remote_sessions,
    cpu_percent,
    percentile,
    sample_local,
    sample_remote,
)
from nex_client import IsolatedNexd, NexClient
from tcp_fault_proxy import TcpFaultProxy, write_temp_ssh_config


def _stats_ms(samples: list[float]) -> dict[str, float]:
    if not samples:
        return {"count": 0, "min": 0.0, "p50": 0.0, "p95": 0.0, "max": 0.0, "mean": 0.0}
    return {
        "count": len(samples),
        "min": round(min(samples), 2),
        "p50": round(percentile(samples, 50), 2),
        "p95": round(percentile(samples, 95), 2),
        "max": round(max(samples), 2),
        "mean": round(sum(samples) / len(samples), 2),
    }


def _probe_pty_rtt(c: NexClient, pane: int, tag: str, timeout: float = 10.0) -> float:
    marker = f"RTT_{tag}_{time.monotonic_ns()}"
    c.clear_output_tail(pane)
    t0 = time.monotonic()
    c.send_input(pane, f"printf '{marker}\\n'\r")
    t1 = c.wait_output(pane, marker, timeout=timeout)
    return (t1 - t0) * 1000.0


def _probe_exec_rtt(c: NexClient, pinfo: dict[str, Any], tag: str) -> float:
    t0 = time.monotonic()
    rep = c.exec_pane(pinfo, ["/bin/sh", "-c", f"printf {tag}"], timeout_ms=10000)
    t1 = time.monotonic()
    if rep.get("type") != "Executed" or rep.get("code") != 0:
        raise RuntimeError(f"ExecPane probe failed: {rep}")
    return (t1 - t0) * 1000.0


def _run_probe_suite(
    c: NexClient,
    remote_pane: int,
    remote_info: dict[str, Any],
    local_pane: int,
    n_probes: int,
    label: str,
    pause_s: float = 0.08,
) -> dict[str, Any]:
    rem_pty: list[float] = []
    loc_pty: list[float] = []
    rem_exec: list[float] = []
    pings: list[float] = []
    for i in range(n_probes):
        pings.append(c.ping(1000 + i, timeout=10.0))
        loc_pty.append(_probe_pty_rtt(c, local_pane, f"{label}_loc_{i}", timeout=15.0))
        rem_pty.append(_probe_pty_rtt(c, remote_pane, f"{label}_rem_{i}", timeout=15.0))
        if i % 2 == 0:
            rem_exec.append(_probe_exec_rtt(c, remote_info, f"{label}_{i}"))
        time.sleep(pause_s)
    return {
        "ping_ms": _stats_ms(pings),
        "local_pty_rtt_ms": _stats_ms(loc_pty),
        "remote_pty_rtt_ms": _stats_ms(rem_pty),
        "remote_exec_rtt_ms": _stats_ms(rem_exec),
    }


import base64


def _stream_cmd(duration_s: float, line_kb_per_sec: int) -> str:
    """Remote Python generator emitting ANSI-colored log lines at a target KB/s for duration_s."""
    py_src = f"""
import sys, time
end = time.monotonic() + {duration_s:.2f}
line = ("\\x1b[32m[STREAM]\\x1b[0m " + "X" * 220 + "\\n") * 8
b = line.encode("ascii")
rate = {line_kb_per_sec * 1024}
n = 0
t0 = time.monotonic()
w = sys.stdout.buffer.write
fl = sys.stdout.buffer.flush
while time.monotonic() < end:
    w(b)
    fl()
    n += len(b)
    if rate > 0:
        dt = time.monotonic() - t0
        tgt = n / rate
        if tgt > dt + 0.002:
            time.sleep(tgt - dt)
sys.stdout.buffer.write(b"STREAM_DONE\\n")
sys.stdout.buffer.flush()
""".strip()
    b64 = base64.b64encode(py_src.encode("utf-8")).decode("ascii")
    return f"python3 -c \"import base64; exec(base64.b64decode('{b64}'))\""


def run_concurrency(
    *,
    stream_panes: int = 5,
    probes: int = 20,
    rate_kb_per_pane: int = 512,
    nexd_bin: str | None = None,
) -> dict[str, Any]:
    results: dict[str, Any] = {
        "config": {
            "stream_panes": stream_panes,
            "probes": probes,
            "rate_kb_per_pane": rate_kb_per_pane,
        },
        "scenarios": {},
        "verdict": {},
    }
    tracked_uuids: set[str] = set()
    known_dirs: set[str] = set()

    print("=== BENCHMARK 3: MULTI-PANE CONCURRENT OUTPUT RESPONSIVENESS ===")
    print(
        f"Plan: {stream_panes} concurrent streaming SSH panes (~{rate_kb_per_pane} KB/s each) "
        f"+ 1 probe SSH pane + 1 local pane ({probes} probes per scenario)"
    )

    with tempfile.TemporaryDirectory(prefix="omg-conc-") as td:
        td_path = Path(td)
        with TcpFaultProxy() as proxy:
            cfg = write_temp_ssh_config(td_path, proxy_port=proxy.port)
            try:
                with IsolatedNexd(cfg, nexd_bin=nexd_bin, temp_root=td_path / "nexd") as daemon:
                    with daemon.connect("shared-client", max_tail_bytes=64 * 1024) as shared, \
                         daemon.connect("dedicated-client", max_tail_bytes=64 * 1024) as dedicated:
                        sid, _, local_pane = shared.create_session(name="conc")
                        shared.attach(local_pane)
                        dedicated.attach(local_pane)
                        shared.send_input(local_pane, "stty -echo\r")
                        time.sleep(0.2)

                        # Interactive probe remote pane
                        _, probe_remote = shared.new_ssh_tab(sid, "omg-ssh-proxy")
                        shared.attach(probe_remote)
                        dedicated.attach(probe_remote)
                        probe_info = shared.wait_pane(
                            probe_remote,
                            lambda p: p["context"]["state"] == "Ready" and bool(p["cwd"]),
                            timeout=20.0,
                        )
                        tracked_uuids.add(probe_info["context"]["location"]["session"])
                        shared.send_input(probe_remote, "stty -echo\r")
                        time.sleep(0.2)

                        # Streaming remote panes (attached ONLY to shared client, like real app)
                        streams: list[int] = []
                        for idx in range(stream_panes):
                            _, sp = shared.new_ssh_tab(sid, "omg-ssh-proxy")
                            shared.attach(sp)
                            sp_info = shared.wait_pane(
                                sp,
                                lambda p: p["context"]["state"] == "Ready" and bool(p["cwd"]),
                                timeout=20.0,
                            )
                            tracked_uuids.add(sp_info["context"]["location"]["session"])
                            streams.append(sp)

                        # 1) Baseline (idle)
                        print("\n[1/5] Measuring idle baseline...", flush=True)
                        base_stats = _run_probe_suite(shared, probe_remote, probe_info, local_pane, probes, "idle")
                        results["scenarios"]["01_idle_baseline"] = base_stats

                        # Helper to launch streamers and measure
                        def measure_under_load(name: str, client: NexClient, rate_kbs: int, dur_s: float):
                            bytes_before = sum(shared.output[sp].bytes_received for sp in streams if sp in shared.output)
                            frames_before = sum(shared.output[sp].frames_received for sp in streams if sp in shared.output)
                            loc0 = sample_local(
                                daemon.pid,
                                proxy_port=proxy.port,
                                ssh_config_path=cfg,
                                tracked_uuids=tracked_uuids,
                                known_tmp_dirs=known_dirs,
                            )
                            rem0 = sample_remote(cfg, tracked_uuids)
                            t0 = time.monotonic()

                            cmd = _stream_cmd(dur_s, rate_kbs)
                            for sp in streams:
                                shared.send_input(sp, cmd + "\r")
                            time.sleep(0.4)  # Let streams ramp up

                            probe_res = _run_probe_suite(client, probe_remote, probe_info, local_pane, probes, name, pause_s=0.05)

                            t1 = time.monotonic()
                            loc1 = sample_local(
                                daemon.pid,
                                proxy_port=proxy.port,
                                ssh_config_path=cfg,
                                tracked_uuids=tracked_uuids,
                                known_tmp_dirs=known_dirs,
                            )
                            rem1 = sample_remote(cfg, tracked_uuids)
                            bytes_after = sum(shared.output[sp].bytes_received for sp in streams if sp in shared.output)
                            frames_after = sum(shared.output[sp].frames_received for sp in streams if sp in shared.output)
                            elapsed = max(0.01, t1 - t0)
                            mb_total = (bytes_after - bytes_before) / (1024 * 1024)

                            # Wait for streams to finish cleanly before next scenario
                            rem_wait = dur_s - (time.monotonic() - t0) + 1.5
                            if rem_wait > 0:
                                time.sleep(rem_wait)
                            # Drain any remaining queued output briefly
                            time.sleep(0.8)
                            if mb_total < 0.05:
                                raise RuntimeError(
                                    f"Scenario {name} produced almost no stream traffic ({mb_total:.4f} MB); generator failed!"
                                )

                            entry = {
                                **probe_res,
                                "stream_rate_kb_per_pane": rate_kbs,
                                "stream_elapsed_s": round(elapsed, 2),
                                "stream_total_mb": round(mb_total, 2),
                                "stream_mb_per_sec": round(mb_total / elapsed, 2),
                                "stream_frames": frames_after - frames_before,
                                "nexd_cpu_pct": round(cpu_percent(loc0.nexd_cpu_ticks, loc0.ts, loc1.nexd_cpu_ticks, loc1.ts, CLK_TCK), 1),
                                "nexd_rss_mb": round(loc1.nexd_rss_kb / 1024, 2),
                                "remote_omgd_cpu_pct": round(cpu_percent(rem0.omgd_cpu_ticks, rem0.ts, rem1.omgd_cpu_ticks, rem1.ts, rem1.remote_clk_tck), 1),
                                "remote_omgd_rss_mb": round(rem1.omgd_rss_kb / 1024, 2),
                            }
                            results["scenarios"][name] = entry
                            return entry

                        # 2) Moderate/Heavy Controlled Load (~512 KB/s per pane = ~2.5 MB/s aggregate) - Shared Client
                        est_dur = max(6.0, probes * 0.25 + 3.0)
                        print(f"[2/5] Measuring SHARED-client under {stream_panes}x {rate_kb_per_pane} KB/s load...", flush=True)
                        s_shared = measure_under_load("02_heavy_shared_client", shared, rate_kb_per_pane, est_dur)

                        # 3) Same Load - Dedicated Client (isolates server-side vs single-client HOL queueing)
                        print(f"[3/5] Measuring DEDICATED-client under {stream_panes}x {rate_kb_per_pane} KB/s load...", flush=True)
                        s_ded = measure_under_load("03_heavy_dedicated_client", dedicated, rate_kb_per_pane, est_dur)

                        # 4) Unthrottled Flood Burst - Shared Client (worst-case `yes`/build spam)
                        flood_dur = min(10.0, est_dur)
                        print(f"[4/5] Measuring SHARED-client under {stream_panes}x UNTHROTTLED flood...", flush=True)
                        s_flood = measure_under_load("04_unthrottled_flood_shared", shared, 0, flood_dur)

                        # 5) Unthrottled Flood Burst - Dedicated Client (isolates client HOL queue vs server/remote CPU)
                        print(f"[5/5] Measuring DEDICATED-client under {stream_panes}x UNTHROTTLED flood...", flush=True)
                        s_flood_ded = measure_under_load("05_unthrottled_flood_ded", dedicated, 0, flood_dur)

                        # Clean exit all remote panes
                        for p in [probe_remote, *streams]:
                            shared.send_input(p, "\x03\rexit 0\r")
                        time.sleep(0.5)

                        # Print formatted summary table
                        print("\n" + "=" * 124)
                        print(
                            f"{'Scenario':<28} | {'Thrpt':>7} | {'Rem PTY p50/p95/max (ms)':>25} | "
                            f"{'Loc PTY p50/p95/max (ms)':>25} | {'Exec p50/max':>13} | {'nexd/omgd CPU%'}"
                        )
                        print("-" * 124)
                        for k, v in results["scenarios"].items():
                            tp = f"{v.get('stream_mb_per_sec', 0.0):5.2f}M" if "stream_mb_per_sec" in v else "  idle"
                            rp = v["remote_pty_rtt_ms"]
                            lp = v["local_pty_rtt_ms"]
                            ep = v["remote_exec_rtt_ms"]
                            cpu = (
                                f"{v.get('nexd_cpu_pct', 0.0):5.1f}% / {v.get('remote_omgd_cpu_pct', 0.0):5.1f}%"
                                if "nexd_cpu_pct" in v
                                else "   -   /   -   "
                            )
                            print(
                                f"{k:<28} | {tp:>7} | "
                                f"{rp['p50']:7.1f}/{rp['p95']:7.1f}/{rp['max']:8.1f} | "
                                f"{lp['p50']:7.1f}/{lp['p95']:7.1f}/{lp['max']:8.1f} | "
                                f"{ep['p50']:6.1f}/{ep['max']:6.1f} | {cpu}"
                            )

                        results["verdict"] = {
                            "idle_remote_pty_p50_ms": base_stats["remote_pty_rtt_ms"]["p50"],
                            "heavy_shared_remote_pty_p50_ms": s_shared["remote_pty_rtt_ms"]["p50"],
                            "heavy_shared_remote_pty_p95_ms": s_shared["remote_pty_rtt_ms"]["p95"],
                            "heavy_shared_remote_pty_max_ms": s_shared["remote_pty_rtt_ms"]["max"],
                            "heavy_dedicated_remote_pty_p50_ms": s_ded["remote_pty_rtt_ms"]["p50"],
                            "heavy_dedicated_remote_pty_p95_ms": s_ded["remote_pty_rtt_ms"]["p95"],
                            "heavy_shared_local_pty_p95_ms": s_shared["local_pty_rtt_ms"]["p95"],
                            "flood_shared_remote_pty_p50_ms": s_flood["remote_pty_rtt_ms"]["p50"],
                            "flood_shared_remote_pty_p95_ms": s_flood["remote_pty_rtt_ms"]["p95"],
                            "flood_shared_remote_pty_max_ms": s_flood["remote_pty_rtt_ms"]["max"],
                            "flood_shared_local_pty_p95_ms": s_flood["local_pty_rtt_ms"]["p95"],
                            "flood_shared_local_pty_max_ms": s_flood["local_pty_rtt_ms"]["max"],
                            "flood_dedicated_remote_pty_p50_ms": s_flood_ded["remote_pty_rtt_ms"]["p50"],
                            "flood_dedicated_remote_pty_p95_ms": s_flood_ded["remote_pty_rtt_ms"]["p95"],
                            "flood_dedicated_remote_pty_max_ms": s_flood_ded["remote_pty_rtt_ms"]["max"],
                            "flood_dedicated_local_pty_p95_ms": s_flood_ded["local_pty_rtt_ms"]["p95"],
                            "flood_mb_per_sec": s_flood["stream_mb_per_sec"],
                            "flood_nexd_cpu_pct": s_flood["nexd_cpu_pct"],
                            "flood_remote_omgd_cpu_pct": s_flood["remote_omgd_cpu_pct"],
                        }
            finally:
                results["remote_cleanup"] = cleanup_remote_sessions(cfg, tracked_uuids)

    print("\n--- Concurrency Verdict ---")
    print(json.dumps(results["verdict"], indent=2))
    return results


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--quick", action="store_true", help="Fast smoke mode (4 stream panes, 8 probes)")
    parser.add_argument("--stream-panes", type=int, default=None)
    parser.add_argument("--probes", type=int, default=None)
    parser.add_argument("--rate-kb", type=int, default=512)
    parser.add_argument("--nexd-bin", default=None)
    parser.add_argument("--json-out", type=Path, default=None)
    args = parser.parse_args()

    sp = args.stream_panes if args.stream_panes is not None else (4 if args.quick else 5)
    pr = args.probes if args.probes is not None else (8 if args.quick else 20)

    res = run_concurrency(
        stream_panes=sp,
        probes=pr,
        rate_kb_per_pane=args.rate_kb,
        nexd_bin=args.nexd_bin,
    )
    if args.json_out:
        args.json_out.write_text(json.dumps(res, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
