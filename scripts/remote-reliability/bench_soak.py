#!/usr/bin/env python3
"""Benchmark 4: Sustained Multi-Minute Soak Run.

Runs continuous mixed remote/local activity over several minutes (default 240s; 30s in
--quick mode) with:
  - 2 persistent remote SSH panes + 1 persistent local pane
  - Periodic interactive RTT probes & ExecPane health checks
  - Periodic remote output bursts (VT scrollback churn)
  - Periodic short-lived remote pane churn (alternating clean exit vs ClosePane)
  - Periodic fault-proxy disconnect/reconnects (verifying original remote PIDs survive)
  - Explicit quiet idle windows (measuring true idle CPU% & RSS/FD settling)

Samples CPU%, RSS MB, FDs, threads, child/orphan counts of `nexd` and remote `omgd`
over time and prints full time-series and stability verdict.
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


def _linear_slope(xs: list[float], ys: list[float]) -> float:
    """Return least-squares slope dy/dx (e.g., KB per minute)."""
    n = len(xs)
    if n < 2:
        return 0.0
    mx = sum(xs) / n
    my = sum(ys) / n
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    den = sum((x - mx) ** 2 for x in xs)
    return (num / den) if den > 0 else 0.0


def _get_pid(c: NexClient, pane: int, tag: str) -> str:
    marker = f"SOAKPID_{tag}_{time.monotonic_ns()}"
    c.clear_output_tail(pane)
    c.send_input(pane, f"printf '{marker}=%s\\n' $$\r")
    c.wait_output(pane, f"{marker}=", timeout=12.0)
    time.sleep(0.04)
    tail = c.output[pane].tail.decode("utf-8", errors="replace")
    idx = tail.rfind(f"{marker}=")
    rest = tail[idx + len(marker) + 1 :]
    digits = "".join(ch for ch in rest[:16] if ch.isdigit())
    if not digits:
        raise RuntimeError(f"failed to read pid from {rest[:40]!r}")
    return digits


def _probe_rtt(c: NexClient, pane: int, tag: str) -> float:
    marker = f"SRTT_{tag}_{time.monotonic_ns()}"
    c.clear_output_tail(pane)
    t0 = time.monotonic()
    c.send_input(pane, f"printf '{marker}\\n'\r")
    t1 = c.wait_output(pane, marker, timeout=12.0)
    return (t1 - t0) * 1000.0


def run_soak(
    *,
    duration_s: int = 240,
    sample_interval_s: float = 5.0,
    nexd_bin: str | None = None,
) -> dict[str, Any]:
    results: dict[str, Any] = {
        "config": {"duration_s": duration_s, "sample_interval_s": sample_interval_s},
        "timeseries": [],
        "events": [],
        "verdict": {},
    }
    tracked_uuids: set[str] = set()
    known_dirs: set[str] = set()

    # Schedule idle windows proportionally to total duration
    idle1_start = duration_s * 0.44
    idle1_end = duration_s * 0.54
    idle2_start = duration_s * 0.86
    idle2_end = float(duration_s)

    churn_interval = max(10.0, duration_s / 7.0)
    reconn_interval = max(16.0, duration_s / 4.2)
    burst_interval = max(9.0, duration_s / 8.5)

    print("=== BENCHMARK 4: SUSTAINED MULTI-MINUTE SOAK RUN ===")
    print(
        f"Plan: duration={duration_s}s, sample={sample_interval_s}s, "
        f"idle windows=[{idle1_start:.0f}-{idle1_end:.0f}s, {idle2_start:.0f}-{idle2_end:.0f}s]"
    )
    print(
        f"{'t(s)':>5} {'Phase':<11} | "
        f"{'nexd CPU':>8} {'RSS':>7} {'FD':>3} {'Thr':>3} {'omgd':>4} {'ssh':>3} {'tmp':>3} | "
        f"{'rem CPU':>7} {'RSS':>7} {'FD':>3} {'Thr':>3} {'act':>3} | "
        f"{'RemRTT':>7} {'LocRTT':>7}"
    )
    print("-" * 124)

    with tempfile.TemporaryDirectory(prefix="omg-soak-") as td:
        td_path = Path(td)
        with TcpFaultProxy() as proxy:
            cfg = write_temp_ssh_config(
                td_path,
                proxy_port=proxy.port,
                server_alive_interval=2,
                server_alive_count_max=2,
                connect_timeout=5,
            )
            try:
                with IsolatedNexd(cfg, nexd_bin=nexd_bin, temp_root=td_path / "nexd") as daemon:
                    with daemon.connect("soak-client", max_tail_bytes=128 * 1024) as c:
                        sid, _, local_pane = c.create_session(name="soak")
                        c.attach(local_pane)
                        c.send_input(local_pane, "stty -echo\r")

                        _, r1 = c.new_ssh_tab(sid, "omg-ssh-proxy")
                        c.attach(r1)
                        p1 = c.wait_pane(
                            r1,
                            lambda p: p["context"]["state"] == "Ready" and bool(p["cwd"]),
                            timeout=20.0,
                        )
                        u1 = p1["context"]["location"]["session"]
                        tracked_uuids.add(u1)

                        r2 = c.split(r1, direction="Right")
                        c.attach(r2)
                        p2 = c.wait_pane(
                            r2,
                            lambda p: p["context"]["state"] == "Ready" and bool(p["cwd"]),
                            timeout=20.0,
                        )
                        u2 = p2["context"]["location"]["session"]
                        tracked_uuids.add(u2)

                        c.send_input(r1, "stty -echo\r")
                        c.send_input(r2, "stty -echo\r")
                        time.sleep(0.25)
                        orig_pid1 = _get_pid(c, r1, "r1")
                        orig_pid2 = _get_pid(c, r2, "r2")

                        t_start = time.monotonic()
                        prev_loc = sample_local(
                            daemon.pid,
                            proxy_port=proxy.port,
                            ssh_config_path=cfg,
                            tracked_uuids=tracked_uuids,
                            known_tmp_dirs=known_dirs,
                        )
                        prev_rem = sample_remote(cfg, tracked_uuids)

                        next_churn = min(6.0, churn_interval * 0.5)
                        next_reconn = min(10.0, reconn_interval * 0.55)
                        next_burst = min(4.0, burst_interval * 0.4)
                        churn_count = 0
                        churn_closepane = 0
                        churn_cleanexit = 0
                        reconn_count = 0
                        reconn_pid_ok = 0
                        burst_count = 0
                        exec_ok_count = 0
                        exec_fail_count = 0
                        errors: list[str] = []

                        next_sample = t_start + sample_interval_s

                        while True:
                            now = time.monotonic()
                            elapsed = now - t_start
                            if elapsed >= duration_s:
                                break

                            in_idle = (idle1_start <= elapsed <= idle1_end) or (idle2_start <= elapsed <= idle2_end)
                            phase = "idle" if in_idle else "active"
                            rem_rtt = 0.0
                            loc_rtt = 0.0

                            if not in_idle:
                                # 1) Fault-proxy disconnect/reconnect event
                                if elapsed >= next_reconn and (idle1_start - elapsed > 4 or elapsed > idle1_end) and (idle2_start - elapsed > 5):
                                    phase = "reconnect"
                                    reconn_count += 1
                                    fault_mode = "drop" if reconn_count % 2 == 0 else "rst"
                                    p1_cur = c.get_pane(r1)
                                    p2_cur = c.get_pane(r2)
                                    g1 = p1_cur["context"]["generation"] if p1_cur else ""
                                    g2 = p2_cur["context"]["generation"] if p2_cur else ""
                                    t_f0 = time.monotonic()
                                    if fault_mode == "rst":
                                        proxy.rst()
                                    else:
                                        proxy.drop()
                                    try:
                                        c.wait_pane(r1, lambda p: p["context"]["state"] == "Reconnecting", timeout=20.0)
                                        c.wait_pane(r2, lambda p: p["context"]["state"] == "Reconnecting", timeout=20.0)
                                        time.sleep(1.5)
                                        proxy.resume(close_blackholed=True)
                                        p1_rec = c.wait_pane(
                                            r1,
                                            lambda p: p["context"]["state"] == "Ready"
                                            and bool(p["cwd"])
                                            and p["context"]["generation"] != g1,
                                            timeout=25.0,
                                        )
                                        p2_rec = c.wait_pane(
                                            r2,
                                            lambda p: p["context"]["state"] == "Ready"
                                            and bool(p["cwd"])
                                            and p["context"]["generation"] != g2,
                                            timeout=25.0,
                                        )
                                        pid1_now = _get_pid(c, r1, f"rc{reconn_count}_1")
                                        pid2_now = _get_pid(c, r2, f"rc{reconn_count}_2")
                                        ok = (pid1_now == orig_pid1 and pid2_now == orig_pid2)
                                        if ok:
                                            reconn_pid_ok += 1
                                        else:
                                            errors.append(f"t={elapsed:.1f}s reconnect PID mismatch: ({pid1_now},{pid2_now}) != ({orig_pid1},{orig_pid2})")
                                        results["events"].append({
                                            "t_s": round(elapsed, 1),
                                            "event": f"reconnect_{fault_mode}",
                                            "elapsed_ms": round((time.monotonic() - t_f0) * 1000, 1),
                                            "pids_preserved": ok,
                                        })
                                    except Exception as e:
                                        proxy.resume(close_blackholed=True)
                                        errors.append(f"t={elapsed:.1f}s reconnect error: {e}")
                                    next_reconn = elapsed + reconn_interval

                                # 2) Short-lived remote pane churn
                                elif elapsed >= next_churn:
                                    phase = "churn"
                                    churn_count += 1
                                    try:
                                        _, tmp_p = c.new_ssh_tab(sid, "omg-ssh-proxy")
                                        c.attach(tmp_p)
                                        tp_info = c.wait_pane(
                                            tmp_p,
                                            lambda p: p["context"]["state"] == "Ready" and bool(p["cwd"]),
                                            timeout=20.0,
                                        )
                                        tu = tp_info["context"]["location"]["session"]
                                        tracked_uuids.add(tu)
                                        rep = c.exec_pane(tp_info, ["/bin/sh", "-c", "printf OK"])
                                        if rep.get("type") != "Executed" or rep.get("code") != 0:
                                            errors.append(f"t={elapsed:.1f}s churn exec failed: {rep}")
                                        if churn_count % 2 == 1:
                                            # Clean exit
                                            c.send_input(tmp_p, "exit 0\r")
                                            c.wait_pane_removed(tmp_p, timeout=12.0)
                                            churn_cleanexit += 1
                                            cmode = "clean_exit"
                                        else:
                                            # UI ClosePane
                                            c.close_pane(tmp_p)
                                            c.wait_pane_removed(tmp_p, timeout=12.0)
                                            churn_closepane += 1
                                            cmode = "close_pane"
                                        results["events"].append({
                                            "t_s": round(elapsed, 1),
                                            "event": f"churn_{cmode}",
                                            "uuid": tu,
                                        })
                                    except Exception as e:
                                        errors.append(f"t={elapsed:.1f}s churn error: {e}")
                                    next_churn = elapsed + churn_interval

                                # 3) Output burst on R2 (exercises VT scrollback & streaming)
                                elif elapsed >= next_burst:
                                    phase = "burst"
                                    burst_count += 1
                                    try:
                                        c.send_input(
                                            r2,
                                            "python3 -c \"import sys; s=('\\033[36m[BURST]\\033[0m '+'B'*120+'\\n')*1600; sys.stdout.write(s); sys.stdout.flush(); print('BURST_END')\"\r",
                                        )
                                        c.wait_output(r2, "BURST_END", timeout=12.0)
                                    except Exception as e:
                                        errors.append(f"t={elapsed:.1f}s burst error: {e}")
                                    next_burst = elapsed + burst_interval

                                # Routine interactive + ExecPane health probes
                                try:
                                    rem_rtt = _probe_rtt(c, r1, f"t{int(elapsed)}")
                                    loc_rtt = _probe_rtt(c, local_pane, f"l{int(elapsed)}")
                                    p2_now = c.get_pane(r2)
                                    if p2_now and p2_now["context"]["state"] == "Ready":
                                        er = c.exec_pane(p2_now, ["/bin/sh", "-c", "printf H"])
                                        if er.get("type") == "Executed" and er.get("code") == 0:
                                            exec_ok_count += 1
                                        else:
                                            exec_fail_count += 1
                                            errors.append(f"t={elapsed:.1f}s exec failed: {er}")
                                except Exception as e:
                                    errors.append(f"t={elapsed:.1f}s probe error: {e}")

                            # Wait until next sample point
                            sleep_s = next_sample - time.monotonic()
                            if sleep_s > 0:
                                time.sleep(sleep_s)
                            next_sample = max(next_sample + sample_interval_s, time.monotonic())

                            loc = sample_local(
                                daemon.pid,
                                proxy_port=proxy.port,
                                ssh_config_path=cfg,
                                tracked_uuids=tracked_uuids,
                                known_tmp_dirs=known_dirs,
                            )
                            rem = sample_remote(cfg, tracked_uuids)
                            nexd_cpu = cpu_percent(prev_loc.nexd_cpu_ticks, prev_loc.ts, loc.nexd_cpu_ticks, loc.ts, CLK_TCK)
                            rem_cpu = cpu_percent(prev_rem.omgd_cpu_ticks, prev_rem.ts, rem.omgd_cpu_ticks, rem.ts, rem.remote_clk_tck)
                            prev_loc = loc
                            prev_rem = rem

                            t_now = time.monotonic() - t_start
                            pt = {
                                "t_s": round(t_now, 1),
                                "phase": phase,
                                "nexd_cpu_pct": round(nexd_cpu, 2),
                                "nexd_rss_kb": loc.nexd_rss_kb,
                                "nexd_fd_total": loc.nexd_fd_total,
                                "nexd_threads": loc.nexd_threads,
                                "local_omgd": loc.all_local_omgd_for_run,
                                "local_ssh": loc.all_local_ssh_for_run,
                                "local_tmp_dirs": loc.tmp_omg_nex_dirs_for_run,
                                "local_orphans": len(loc.orphan_pids),
                                "local_zombies": loc.zombies,
                                "rem_omgd_cpu_pct": round(rem_cpu, 2),
                                "rem_omgd_rss_kb": rem.omgd_rss_kb,
                                "rem_omgd_fd_total": rem.omgd_fd_total,
                                "rem_omgd_threads": rem.omgd_threads,
                                "our_active_remote_shells": rem.our_active_sessions,
                                "rem_rtt_ms": round(rem_rtt, 1),
                                "loc_rtt_ms": round(loc_rtt, 1),
                            }
                            results["timeseries"].append(pt)
                            print(
                                f"{t_now:5.1f} {phase:<11} | "
                                f"{nexd_cpu:7.2f}% {loc.nexd_rss_kb/1024:5.2f}MB {loc.nexd_fd_total:3d} {loc.nexd_threads:3d} "
                                f"{loc.all_local_omgd_for_run:4d} {loc.all_local_ssh_for_run:3d} {loc.tmp_omg_nex_dirs_for_run:3d} | "
                                f"{rem_cpu:6.2f}% {rem.omgd_rss_kb/1024:5.2f}MB {rem.omgd_fd_total:3d} {rem.omgd_threads:3d} "
                                f"{rem.our_active_sessions:3d} | "
                                f"{rem_rtt:6.1f}ms {loc_rtt:6.1f}ms",
                                flush=True,
                            )

                        # Final PID check on persistent panes
                        final_pid1 = _get_pid(c, r1, "final1")
                        final_pid2 = _get_pid(c, r2, "final2")
                        persistent_pids_intact = (final_pid1 == orig_pid1 and final_pid2 == orig_pid2)

                        # Clean exit persistent panes
                        c.send_input(r1, "exit 0\r")
                        c.send_input(r2, "exit 0\r")
                        c.wait_pane_removed(r1, timeout=10.0)
                        c.wait_pane_removed(r2, timeout=10.0)

                        # Compute time-series summary
                        ts = results["timeseries"]
                        mins = [p["t_s"] / 60.0 for p in ts]
                        nexd_rss = [p["nexd_rss_kb"] for p in ts]
                        rem_rss = [p["rem_omgd_rss_kb"] for p in ts]
                        idle_pts = [p for p in ts if p["phase"] == "idle"]
                        active_pts = [p for p in ts if p["phase"] != "idle"]
                        rem_rtts = [p["rem_rtt_ms"] for p in ts if p["rem_rtt_ms"] > 0]
                        loc_rtts = [p["loc_rtt_ms"] for p in ts if p["loc_rtt_ms"] > 0]

                        results["verdict"] = {
                            "samples": len(ts),
                            "duration_actual_s": ts[-1]["t_s"] if ts else 0.0,
                            "persistent_pids_intact": persistent_pids_intact,
                            "churn_total": churn_count,
                            "churn_clean_exit": churn_cleanexit,
                            "churn_close_pane": churn_closepane,
                            "reconnects_total": reconn_count,
                            "reconnects_pid_ok": reconn_pid_ok,
                            "bursts_total": burst_count,
                            "exec_ok": exec_ok_count,
                            "exec_fail": exec_fail_count,
                            "nexd_rss_start_mb": round(nexd_rss[0] / 1024, 2) if nexd_rss else 0.0,
                            "nexd_rss_end_mb": round(nexd_rss[-1] / 1024, 2) if nexd_rss else 0.0,
                            "nexd_rss_peak_mb": round(max(nexd_rss) / 1024, 2) if nexd_rss else 0.0,
                            "nexd_rss_slope_kb_per_min": round(_linear_slope(mins, [float(v) for v in nexd_rss]), 1),
                            "nexd_fd_start": ts[0]["nexd_fd_total"] if ts else 0,
                            "nexd_fd_end": ts[-1]["nexd_fd_total"] if ts else 0,
                            "nexd_fd_max": max((p["nexd_fd_total"] for p in ts), default=0),
                            "nexd_threads_start": ts[0]["nexd_threads"] if ts else 0,
                            "nexd_threads_end": ts[-1]["nexd_threads"] if ts else 0,
                            "nexd_idle_cpu_mean_pct": round(sum(p["nexd_cpu_pct"] for p in idle_pts) / len(idle_pts), 2) if idle_pts else 0.0,
                            "nexd_active_cpu_mean_pct": round(sum(p["nexd_cpu_pct"] for p in active_pts) / len(active_pts), 2) if active_pts else 0.0,
                            "rem_omgd_rss_start_mb": round(rem_rss[0] / 1024, 2) if rem_rss else 0.0,
                            "rem_omgd_rss_end_mb": round(rem_rss[-1] / 1024, 2) if rem_rss else 0.0,
                            "rem_omgd_rss_peak_mb": round(max(rem_rss) / 1024, 2) if rem_rss else 0.0,
                            "rem_omgd_rss_slope_kb_per_min": round(_linear_slope(mins, [float(v) for v in rem_rss]), 1),
                            "rem_omgd_fd_start": ts[0]["rem_omgd_fd_total"] if ts else 0,
                            "rem_omgd_fd_end": ts[-1]["rem_omgd_fd_total"] if ts else 0,
                            "rem_omgd_threads_start": ts[0]["rem_omgd_threads"] if ts else 0,
                            "rem_omgd_threads_end": ts[-1]["rem_omgd_threads"] if ts else 0,
                            "rem_omgd_idle_cpu_mean_pct": round(sum(p["rem_omgd_cpu_pct"] for p in idle_pts) / len(idle_pts), 2) if idle_pts else 0.0,
                            "our_active_remote_shells_end": ts[-1]["our_active_remote_shells"] if ts else 0,
                            "expected_retained_remote_shells_end": 2 + churn_closepane,
                            "rem_rtt_p50_ms": round(percentile(rem_rtts, 50), 1),
                            "rem_rtt_p95_ms": round(percentile(rem_rtts, 95), 1),
                            "rem_rtt_max_ms": round(max(rem_rtts), 1) if rem_rtts else 0.0,
                            "loc_rtt_p50_ms": round(percentile(loc_rtts, 50), 1),
                            "loc_rtt_p95_ms": round(percentile(loc_rtts, 95), 1),
                            "max_local_orphans": max((p["local_orphans"] for p in ts), default=0),
                            "max_local_zombies": max((p["local_zombies"] for p in ts), default=0),
                            "errors": errors,
                        }
            finally:
                results["remote_cleanup"] = cleanup_remote_sessions(cfg, tracked_uuids)

    print("\n--- Soak Verdict ---")
    print(json.dumps(results["verdict"], indent=2))
    return results


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--quick", action="store_true", help="Fast smoke mode (30s soak, 3s sampling)")
    parser.add_argument("--duration", type=int, default=None, help="Soak duration in seconds (default 240)")
    parser.add_argument("--sample-interval", type=float, default=None, help="Sampling interval in seconds")
    parser.add_argument("--nexd-bin", default=None)
    parser.add_argument("--json-out", type=Path, default=None)
    args = parser.parse_args()

    dur = args.duration if args.duration is not None else (30 if args.quick else 240)
    interval = args.sample_interval if args.sample_interval is not None else (3.0 if args.quick else 5.0)

    res = run_soak(duration_s=dur, sample_interval_s=interval, nexd_bin=args.nexd_bin)
    if args.json_out:
        args.json_out.write_text(json.dumps(res, indent=2), encoding="utf-8")
    return 1 if (res["verdict"]["errors"] or not res["verdict"]["persistent_pids_intact"]) else 0


if __name__ == "__main__":
    raise SystemExit(main())
