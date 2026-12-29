#!/usr/bin/env python3
"""Benchmark 2: Multi-Round Disconnect/Reconnect Resource Growth.

Opens 2 remote SSH panes (1 SSH tab + 1 inherited SSH split) through a per-test
local TCP fault proxy and executes N rounds of disconnect/reconnect (mixing FIN drop,
TCP RST, and silent blackhole). Records per-round FD, thread, socket, child process,
and RSS memory trends on both local `nexd` and remote `omgd`.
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
    cleanup_remote_sessions,
    percentile,
    sample_local,
    sample_remote,
)
from nex_client import IsolatedNexd, NexClient
from tcp_fault_proxy import TcpFaultProxy, write_temp_ssh_config


def _get_remote_shell_pid(c: NexClient, pane: int, tag: str) -> str:
    c.clear_output_tail(pane)
    marker = f"PID_{tag}_{int(time.monotonic()*1000)}"
    c.send_input(pane, f"printf '{marker}=%s\\n' $$\r")
    c.wait_output(pane, f"{marker}=", timeout=12.0)
    time.sleep(0.05)
    tail = c.output[pane].tail.decode("utf-8", errors="replace")
    idx = tail.rfind(f"{marker}=")
    if idx < 0:
        raise RuntimeError(f"marker {marker} disappeared from tail")
    rest = tail[idx + len(marker) + 1 :]
    digits = []
    for ch in rest:
        if ch.isdigit():
            digits.append(ch)
        else:
            break
    if not digits:
        raise RuntimeError(f"could not parse remote pid after {marker}= in {rest[:40]!r}")
    return "".join(digits)


def run_reconnect(
    *,
    cycles: int = 10,
    cut_secs: float = 2.0,
    include_blackhole: bool = True,
    nexd_bin: str | None = None,
) -> dict[str, Any]:
    results: dict[str, Any] = {
        "config": {
            "cycles": cycles,
            "cut_secs": cut_secs,
            "include_blackhole": include_blackhole,
        },
        "rounds": [],
        "verdict": {},
    }
    tracked_uuids: set[str] = set()
    known_dirs: set[str] = set()

    print("=== BENCHMARK 2: DISCONNECT/RECONNECT RESOURCE GROWTH ===")
    print(
        f"Plan: {cycles} fault/reconnect rounds across 2 concurrent SSH panes "
        f"(tab + inherited split; silent_blackhole={'yes (1 round, ~45s timeout)' if include_blackhole else 'skipped'})"
    )
    print(
        f"{'Rnd':<4} {'Fault':<10} {'DetMs':>6} {'RecMs':>6} | "
        f"{'nexd RSS':>8} {'Thr':>3} {'FD':>3} {'omgd':>4} {'ssh':>3} {'tmp':>3} {'tcp':>3} {'orph':>4} | "
        f"{'rem RSS':>8} {'Thr':>3} {'FD':>3} {'sshd':>4} | {'PIDs OK'}"
    )
    print("-" * 116)

    with tempfile.TemporaryDirectory(prefix="omg-reconn-") as td:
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
                    with daemon.connect("reconnect-bench") as c:
                        sid, _, _ = c.create_session(name="reconn")
                        _, pane1 = c.new_ssh_tab(sid, "omg-ssh-proxy")
                        c.attach(pane1)
                        p1 = c.wait_pane(
                            pane1,
                            lambda p: p["context"]["state"] == "Ready" and bool(p["cwd"]),
                            timeout=20.0,
                        )
                        uuid1 = p1["context"]["location"]["session"]
                        tracked_uuids.add(uuid1)

                        pane2 = c.split(pane1, direction="Right")
                        c.attach(pane2)
                        p2 = c.wait_pane(
                            pane2,
                            lambda p: p["context"]["state"] == "Ready" and bool(p["cwd"]),
                            timeout=20.0,
                        )
                        uuid2 = p2["context"]["location"]["session"]
                        tracked_uuids.add(uuid2)

                        # Silence echo so markers parse cleanly
                        c.send_input(pane1, "stty -echo\r")
                        c.send_input(pane2, "stty -echo\r")
                        time.sleep(0.25)
                        orig_pid1 = _get_remote_shell_pid(c, pane1, "init1")
                        orig_pid2 = _get_remote_shell_pid(c, pane2, "init2")
                        results["initial_panes"] = {
                            "pane1": {"id": pane1, "uuid": uuid1, "remote_pid": orig_pid1, "cwd": p1["cwd"]},
                            "pane2": {"id": pane2, "uuid": uuid2, "remote_pid": orig_pid2, "cwd": p2["cwd"]},
                        }

                        time.sleep(0.5)
                        loc0 = sample_local(
                            daemon.pid,
                            proxy_port=proxy.port,
                            ssh_config_path=cfg,
                            tracked_uuids=tracked_uuids,
                            known_tmp_dirs=known_dirs,
                        )
                        rem0 = sample_remote(cfg, tracked_uuids)
                        row0 = {
                            "round": 0,
                            "fault": "baseline",
                            "detect_ms": 0.0,
                            "recover_ms": 0.0,
                            "nexd_rss_kb": loc0.nexd_rss_kb,
                            "nexd_threads": loc0.nexd_threads,
                            "nexd_fd_total": loc0.nexd_fd_total,
                            "nexd_fd_types": loc0.nexd_fd_types,
                            "omgd_local": loc0.all_local_omgd_for_run,
                            "ssh_local": loc0.all_local_ssh_for_run,
                            "tmp_dirs": loc0.tmp_omg_nex_dirs_for_run,
                            "tcp_conns": loc0.tcp_conns_to_proxy,
                            "orphans": len(loc0.orphan_pids),
                            "zombies": loc0.zombies,
                            "remote_omgd_rss_kb": rem0.omgd_rss_kb,
                            "remote_omgd_threads": rem0.omgd_threads,
                            "remote_omgd_fds": rem0.omgd_fd_total,
                            "remote_sshd": rem0.sshd_user_procs,
                            "pids_preserved": True,
                            "exec_ok": True,
                        }
                        results["rounds"].append(row0)
                        print(
                            f"{0:<4} {'baseline':<10} {0.0:6.0f} {0.0:6.0f} | "
                            f"{loc0.nexd_rss_kb/1024:6.2f}MB {loc0.nexd_threads:3d} {loc0.nexd_fd_total:3d} "
                            f"{loc0.all_local_omgd_for_run:4d} {loc0.all_local_ssh_for_run:3d} "
                            f"{loc0.tmp_omg_nex_dirs_for_run:3d} {loc0.tcp_conns_to_proxy:3d} {len(loc0.orphan_pids):4d} | "
                            f"{rem0.omgd_rss_kb/1024:6.2f}MB {rem0.omgd_threads:3d} {rem0.omgd_fd_total:3d} {rem0.sshd_user_procs:4d} | "
                            f"OK ({orig_pid1},{orig_pid2})",
                            flush=True,
                        )

                        # Alternate rst/drop for fast rounds; place one real silent blackhole
                        # round in the middle when enabled (omgd hardcodes ServerAliveInterval=15
                        # * ServerAliveCountMax=3 = ~45s, overriding ssh_config).
                        blackhole_round = (cycles // 2) if (include_blackhole and cycles >= 3) else -1
                        prev_gen1 = p1["context"]["generation"]
                        prev_gen2 = p2["context"]["generation"]

                        for r in range(1, cycles + 1):
                            if r == blackhole_round:
                                fault = "blackhole"
                            else:
                                fault = "rst" if r % 2 == 1 else "drop"
                            t_cut = time.monotonic()
                            if fault == "rst":
                                proxy.rst()
                            elif fault == "drop":
                                proxy.drop()
                            else:
                                proxy.blackhole()

                            # Wait until both panes notice disconnect (Reconnecting).
                            # Blackhole needs >45s because omgd prepends -o ServerAliveInterval=15
                            # -o ServerAliveCountMax=3 before -F <ssh_config>.
                            det_timeout = 65.0 if fault == "blackhole" else 20.0
                            c.wait_pane(pane1, lambda p: p["context"]["state"] == "Reconnecting", timeout=det_timeout)
                            c.wait_pane(pane2, lambda p: p["context"]["state"] == "Reconnecting", timeout=det_timeout)
                            detect_ms = (time.monotonic() - t_cut) * 1000.0

                            if fault != "blackhole":
                                time.sleep(cut_secs)
                            else:
                                time.sleep(0.5)

                            t_res = time.monotonic()
                            proxy.resume(close_blackholed=True)
                            p1_new = c.wait_pane(
                                pane1,
                                lambda p: p["context"]["state"] == "Ready"
                                and bool(p["cwd"])
                                and p["context"]["generation"] != prev_gen1,
                                timeout=45.0,
                            )
                            p2_new = c.wait_pane(
                                pane2,
                                lambda p: p["context"]["state"] == "Ready"
                                and bool(p["cwd"])
                                and p["context"]["generation"] != prev_gen2,
                                timeout=45.0,
                            )
                            recover_ms = (time.monotonic() - t_res) * 1000.0
                            prev_gen1 = p1_new["context"]["generation"]
                            prev_gen2 = p2_new["context"]["generation"]

                            # Verify interactive typing + PID preservation + ExecPane
                            pid1 = _get_remote_shell_pid(c, pane1, f"r{r}_1")
                            pid2 = _get_remote_shell_pid(c, pane2, f"r{r}_2")
                            pids_ok = (
                                pid1 == orig_pid1
                                and pid2 == orig_pid2
                                and p1_new["context"]["location"]["session"] == uuid1
                                and p2_new["context"]["location"]["session"] == uuid2
                            )
                            rep1 = c.exec_pane(p1_new, ["/bin/sh", "-c", f"printf R{r}"])
                            rep2 = c.exec_pane(p2_new, ["/bin/sh", "-c", f"printf R{r}"])
                            exec_ok = (
                                rep1.get("type") == "Executed"
                                and rep1.get("code") == 0
                                and rep2.get("type") == "Executed"
                                and rep2.get("code") == 0
                            )

                            # Give sshd/omgd a brief moment to reap old connection
                            time.sleep(0.5)
                            loc = sample_local(
                                daemon.pid,
                                proxy_port=proxy.port,
                                ssh_config_path=cfg,
                                tracked_uuids=tracked_uuids,
                                known_tmp_dirs=known_dirs,
                            )
                            rem = sample_remote(cfg, tracked_uuids)
                            row = {
                                "round": r,
                                "fault": fault,
                                "detect_ms": round(detect_ms, 1),
                                "recover_ms": round(recover_ms, 1),
                                "nexd_rss_kb": loc.nexd_rss_kb,
                                "nexd_threads": loc.nexd_threads,
                                "nexd_fd_total": loc.nexd_fd_total,
                                "nexd_fd_types": loc.nexd_fd_types,
                                "omgd_local": loc.all_local_omgd_for_run,
                                "ssh_local": loc.all_local_ssh_for_run,
                                "tmp_dirs": loc.tmp_omg_nex_dirs_for_run,
                                "tcp_conns": loc.tcp_conns_to_proxy,
                                "orphans": len(loc.orphan_pids),
                                "zombies": loc.zombies,
                                "remote_omgd_rss_kb": rem.omgd_rss_kb,
                                "remote_omgd_threads": rem.omgd_threads,
                                "remote_omgd_fds": rem.omgd_fd_total,
                                "remote_sshd": rem.sshd_user_procs,
                                "pids_preserved": pids_ok,
                                "exec_ok": exec_ok,
                            }
                            results["rounds"].append(row)
                            print(
                                f"{r:<4} {fault:<10} {detect_ms:6.0f} {recover_ms:6.0f} | "
                                f"{loc.nexd_rss_kb/1024:6.2f}MB {loc.nexd_threads:3d} {loc.nexd_fd_total:3d} "
                                f"{loc.all_local_omgd_for_run:4d} {loc.all_local_ssh_for_run:3d} "
                                f"{loc.tmp_omg_nex_dirs_for_run:3d} {loc.tcp_conns_to_proxy:3d} {len(loc.orphan_pids):4d} | "
                                f"{rem.omgd_rss_kb/1024:6.2f}MB {rem.omgd_threads:3d} {rem.omgd_fd_total:3d} {rem.sshd_user_procs:4d} | "
                                f"{'OK' if (pids_ok and exec_ok) else 'FAIL'}",
                                flush=True,
                            )

                        # Cleanly exit both remote shells at end
                        c.send_input(pane1, "exit 0\r")
                        c.send_input(pane2, "exit 0\r")
                        c.wait_pane_removed(pane1, timeout=10.0)
                        c.wait_pane_removed(pane2, timeout=10.0)

                        # Analyze growth trend from round 1 to round N (and round 0 to N)
                        r0 = results["rounds"][0]
                        r1 = results["rounds"][1]
                        rn = results["rounds"][-1]
                        rec_times = [x["recover_ms"] for x in results["rounds"][1:]]
                        det_fast = [x["detect_ms"] for x in results["rounds"][1:] if x["fault"] != "blackhole"]
                        det_bh = [x["detect_ms"] for x in results["rounds"][1:] if x["fault"] == "blackhole"]
                        leaks = []
                        if rn["nexd_fd_total"] > r0["nexd_fd_total"]:
                            leaks.append(f"nexd FD grew {r0['nexd_fd_total']} -> {rn['nexd_fd_total']}")
                        if rn["nexd_threads"] > r0["nexd_threads"]:
                            leaks.append(f"nexd threads grew {r0['nexd_threads']} -> {rn['nexd_threads']}")
                        if rn["omgd_local"] > r0["omgd_local"] or rn["ssh_local"] > r0["ssh_local"]:
                            leaks.append(
                                f"local procs grew omgd:{r0['omgd_local']}->{rn['omgd_local']} "
                                f"ssh:{r0['ssh_local']}->{rn['ssh_local']}"
                            )
                        if rn["orphans"] > 0 or rn["zombies"] > 0:
                            leaks.append(f"orphans={rn['orphans']} zombies={rn['zombies']}")
                        if not all(x["pids_preserved"] and x["exec_ok"] for x in results["rounds"][1:]):
                            leaks.append("PID preservation or ExecPane failed in at least one round")

                        results["verdict"] = {
                            "rounds_completed": cycles,
                            "all_pids_preserved": all(x["pids_preserved"] for x in results["rounds"][1:]),
                            "all_exec_ok": all(x["exec_ok"] for x in results["rounds"][1:]),
                            "detect_ms_rst_drop_p50": round(percentile(det_fast, 50), 1) if det_fast else 0.0,
                            "detect_ms_blackhole_p50": round(percentile(det_bh, 50), 1) if det_bh else 0.0,
                            "recover_ms_p50": round(percentile(rec_times, 50), 1),
                            "recover_ms_p95": round(percentile(rec_times, 95), 1),
                            "recover_ms_max": round(max(rec_times), 1),
                            "nexd_rss_delta_r0_to_rn_kb": rn["nexd_rss_kb"] - r0["nexd_rss_kb"],
                            "nexd_rss_delta_r1_to_rn_kb": rn["nexd_rss_kb"] - r1["nexd_rss_kb"],
                            "nexd_fd_delta_r0_to_rn": rn["nexd_fd_total"] - r0["nexd_fd_total"],
                            "nexd_thread_delta_r0_to_rn": rn["nexd_threads"] - r0["nexd_threads"],
                            "remote_omgd_rss_delta_r0_to_rn_kb": rn["remote_omgd_rss_kb"] - r0["remote_omgd_rss_kb"],
                            "remote_omgd_fd_delta_r0_to_rn": rn["remote_omgd_fds"] - r0["remote_omgd_fds"],
                            "remote_omgd_thread_delta_r0_to_rn": rn["remote_omgd_threads"] - r0["remote_omgd_threads"],
                            "proxy_total_connections": proxy.stats().total_connections,
                            "leaks_or_failures": leaks,
                        }
            finally:
                results["remote_cleanup"] = cleanup_remote_sessions(cfg, tracked_uuids)

    print("\n--- Reconnect Verdict ---")
    print(json.dumps(results["verdict"], indent=2))
    return results


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--quick", action="store_true", help="Fast smoke mode (4 fast rounds, skip 45s blackhole)")
    parser.add_argument("--cycles", type=int, default=None)
    parser.add_argument("--cut-secs", type=float, default=None)
    parser.add_argument("--with-blackhole", action="store_true", help="Force 1 silent-blackhole round (~45s)")
    parser.add_argument("--skip-blackhole", action="store_true", help="Skip 45s silent-blackhole round")
    parser.add_argument("--nexd-bin", default=None)
    parser.add_argument("--json-out", type=Path, default=None)
    args = parser.parse_args()

    cycles = args.cycles if args.cycles is not None else (4 if args.quick else 10)
    cut_secs = args.cut_secs if args.cut_secs is not None else (1.0 if args.quick else 2.0)
    if args.with_blackhole:
        include_bh = True
    elif args.skip_blackhole or args.quick:
        include_bh = False
    else:
        include_bh = True

    res = run_reconnect(
        cycles=cycles,
        cut_secs=cut_secs,
        include_blackhole=include_bh,
        nexd_bin=args.nexd_bin,
    )
    if args.json_out:
        args.json_out.write_text(json.dumps(res, indent=2), encoding="utf-8")
    return 1 if res["verdict"]["leaks_or_failures"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
