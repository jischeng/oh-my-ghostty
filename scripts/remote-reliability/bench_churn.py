#!/usr/bin/env python3
"""Benchmark 1: Repeated Remote Pane Churn & Resource Release.

Exercises repeated remote SSH pane creation and closure against isolated `omg-ssh-target`
through a per-test local TCP fault proxy. Explicitly distinguishes:
  - Remote `omgd` sessions still running after the termination grace period
  - True resource leaks (orphaned processes, unclosed FDs/sockets, growing `/tmp/omg-nex-*`,
    thread leaks, leaked `ExecPane` slots/children)
"""
from __future__ import annotations

import argparse
from dataclasses import asdict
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
    sample_local,
    sample_remote,
)
from nex_client import IsolatedNexd, NexClient
from tcp_fault_proxy import TcpFaultProxy, write_temp_ssh_config


def _snap_summary(loc, rem) -> dict[str, Any]:
    return {
        "local": {
            "nexd_rss_kb": loc.nexd_rss_kb,
            "nexd_threads": loc.nexd_threads,
            "nexd_fd_total": loc.nexd_fd_total,
            "nexd_fd_types": loc.nexd_fd_types,
            "descendants": loc.descendants_by_comm,
            "zombies": loc.zombies,
            "omgd_for_run": loc.all_local_omgd_for_run,
            "ssh_for_run": loc.all_local_ssh_for_run,
            "tmp_omg_nex_dirs": loc.tmp_omg_nex_dirs_for_run,
            "tcp_conns_to_proxy": loc.tcp_conns_to_proxy,
            "orphans": loc.orphan_pids,
        },
        "remote": {
            "omgd_pid": rem.omgd_pid,
            "omgd_rss_kb": rem.omgd_rss_kb,
            "omgd_threads": rem.omgd_threads,
            "omgd_fd_total": rem.omgd_fd_total,
            "sshd_user_procs": rem.sshd_user_procs,
            "total_remote_shells": rem.total_remote_shells,
            "total_session_records": rem.total_session_records,
            "our_tracked_uuids": rem.our_tracked_uuids,
            "our_active_sessions": rem.our_active_sessions,
            "our_ended_sessions": rem.our_ended_sessions,
            "our_live_shell_pids": rem.our_live_shell_pids,
        },
    }


def _fmt_row(label: str, loc, rem) -> str:
    return (
        f"{label:<26} | "
        f"{loc.nexd_rss_kb/1024:6.2f}MB {loc.nexd_threads:3d}T {loc.nexd_fd_total:3d}FD "
        f"omgd={loc.all_local_omgd_for_run} ssh={loc.all_local_ssh_for_run} "
        f"tmp={loc.tmp_omg_nex_dirs_for_run} orph={len(loc.orphan_pids)} z={loc.zombies} | "
        f"{rem.omgd_rss_kb/1024:6.2f}MB {rem.omgd_threads:3d}T {rem.omgd_fd_total:3d}FD "
        f"our_act={rem.our_active_sessions:2d} our_end={rem.our_ended_sessions:2d} sshd={rem.sshd_user_procs:2d}"
    )


def run_churn(
    *,
    close_pane_cycles: int = 20,
    clean_exit_cycles: int = 12,
    midflight_cycles: int = 4,
    settle_secs: float = 2.5,
    nexd_bin: str | None = None,
) -> dict[str, Any]:
    results: dict[str, Any] = {
        "config": {
            "close_pane_cycles": close_pane_cycles,
            "clean_exit_cycles": clean_exit_cycles,
            "midflight_cycles": midflight_cycles,
            "total_cycles": close_pane_cycles + clean_exit_cycles + midflight_cycles,
            "settle_secs": settle_secs,
        },
        "checkpoints": {},
        "phase_a_close_pane_series": [],
        "phase_b_clean_exit_series": [],
        "phase_c_midflight": [],
        "verdict": {},
    }

    all_uuids: set[str] = set()
    phase_a_uuids: set[str] = set()
    phase_b_uuids: set[str] = set()
    phase_c_uuids: set[str] = set()
    known_dirs: set[str] = set()

    print("=== BENCHMARK 1: REPEATED REMOTE PANE CHURN & RESOURCE RELEASE ===")
    print(
        f"Plan: Phase A (ClosePane)={close_pane_cycles}, "
        f"Phase B (Clean shell exit)={clean_exit_cycles}, "
        f"Phase C (Mid-flight close)={midflight_cycles} "
        f"(total={close_pane_cycles + clean_exit_cycles + midflight_cycles})"
    )
    print(
        f"{'Checkpoint':<26} | {'Local nexd (RSS / Thr / FD / procs / tmp / orph / Z)':<57} | "
        f"{'Remote omgd (RSS / Thr / FD / our_act / our_end / sshd)'}"
    )
    print("-" * 145)

    with tempfile.TemporaryDirectory(prefix="omg-churn-") as td:
        td_path = Path(td)
        with TcpFaultProxy() as proxy:
            cfg = write_temp_ssh_config(
                td_path,
                proxy_port=proxy.port,
                server_alive_interval=2,
                server_alive_count_max=2,
                connect_timeout=6,
            )
            try:
                with IsolatedNexd(cfg, nexd_bin=nexd_bin, temp_root=td_path / "nexd") as daemon:
                    with daemon.connect("churn-bench") as c:
                        sid, _, _ = c.create_session(name="churn-base")
                        time.sleep(0.3)

                        def record(name: str):
                            loc = sample_local(
                                daemon.pid,
                                proxy_port=proxy.port,
                                ssh_config_path=cfg,
                                tracked_uuids=all_uuids,
                                known_tmp_dirs=known_dirs,
                            )
                            rem = sample_remote(cfg, all_uuids)
                            results["checkpoints"][name] = _snap_summary(loc, rem)
                            print(_fmt_row(name, loc, rem), flush=True)
                            return loc, rem

                        base_loc, base_rem = record("00_baseline")

                        def wait_for_release(uuids: set[str]) -> None:
                            # The host acknowledges an explicit close before it
                            # reaps the process. Do not count its 5s grace as a
                            # leak or let fixture cleanup mask surviving PTYs.
                            deadline = time.monotonic() + 15.0
                            while uuids and time.monotonic() < deadline:
                                if not sample_remote(cfg, uuids).our_active_sessions:
                                    return
                                time.sleep(0.25)

                        # --- Phase A: UI ClosePane cycles ---
                        a_t0 = time.monotonic()
                        for i in range(1, close_pane_cycles + 1):
                            _, rpane = c.new_ssh_tab(sid, "omg-ssh-proxy")
                            c.attach(rpane)
                            pinfo = c.wait_pane(
                                rpane,
                                lambda p: p["context"]["state"] == "Ready" and bool(p["cwd"]),
                                timeout=20.0,
                            )
                            uuid = pinfo["context"]["location"]["session"]
                            all_uuids.add(uuid)
                            phase_a_uuids.add(uuid)
                            # Confirm live remote command execution
                            rep = c.exec_pane(pinfo, ["/bin/sh", "-c", "printf OK"])
                            if rep.get("type") != "Executed" or rep.get("code") != 0:
                                raise RuntimeError(f"Phase A cycle {i} exec failed: {rep}")
                            # Sample mid-flight on cycle 1 and midpoint
                            if i == 1:
                                record("01_phaseA_cyc1_open")
                            c.close_pane(rpane)
                            c.wait_pane_removed(rpane, timeout=10.0)
                            # Short pause to let immediate teardown settle
                            time.sleep(0.15)
                            loc_i = sample_local(
                                daemon.pid,
                                proxy_port=proxy.port,
                                ssh_config_path=cfg,
                                tracked_uuids=all_uuids,
                                known_tmp_dirs=known_dirs,
                            )
                            entry: dict[str, Any] = {
                                "cycle": i,
                                "uuid": uuid,
                                "nexd_rss_kb": loc_i.nexd_rss_kb,
                                "nexd_threads": loc_i.nexd_threads,
                                "nexd_fd_total": loc_i.nexd_fd_total,
                                "omgd_local": loc_i.all_local_omgd_for_run,
                                "ssh_local": loc_i.all_local_ssh_for_run,
                                "tmp_dirs": loc_i.tmp_omg_nex_dirs_for_run,
                                "orphans": len(loc_i.orphan_pids),
                                "zombies": loc_i.zombies,
                            }
                            if i % max(1, close_pane_cycles // 4) == 0 or i == close_pane_cycles:
                                rem_i = sample_remote(cfg, all_uuids)
                                entry["remote_omgd_rss_kb"] = rem_i.omgd_rss_kb
                                entry["remote_omgd_threads"] = rem_i.omgd_threads
                                entry["remote_omgd_fds"] = rem_i.omgd_fd_total
                                entry["our_active_remote"] = rem_i.our_active_sessions
                                print(_fmt_row(f"02_phaseA_after_cyc{i:02d}", loc_i, rem_i), flush=True)
                            results["phase_a_close_pane_series"].append(entry)

                        results["phase_a_elapsed_s"] = round(time.monotonic() - a_t0, 2)
                        time.sleep(settle_secs)
                        wait_for_release(phase_a_uuids)
                        after_a_loc, after_a_rem = record("03_phaseA_settled")

                        # Explicitly clean up Phase A's retained remote sessions so we measure remote recovery!
                        a_cleanup = cleanup_remote_sessions(cfg, phase_a_uuids)
                        results["phase_a_remote_cleanup"] = a_cleanup
                        time.sleep(1.0)
                        after_a_clean_loc, after_a_clean_rem = record("04_phaseA_post_cleanup")

                        # --- Phase B: Clean shell exit cycles ---
                        b_t0 = time.monotonic()
                        for i in range(1, clean_exit_cycles + 1):
                            _, rpane = c.new_ssh_tab(sid, "omg-ssh-proxy")
                            c.attach(rpane)
                            pinfo = c.wait_pane(
                                rpane,
                                lambda p: p["context"]["state"] == "Ready" and bool(p["cwd"]),
                                timeout=20.0,
                            )
                            uuid = pinfo["context"]["location"]["session"]
                            all_uuids.add(uuid)
                            phase_b_uuids.add(uuid)
                            c.send_input(rpane, "exit 0\r")
                            c.wait_pane_removed(rpane, timeout=15.0)
                            time.sleep(0.15)
                            loc_i = sample_local(
                                daemon.pid,
                                proxy_port=proxy.port,
                                ssh_config_path=cfg,
                                tracked_uuids=all_uuids,
                                known_tmp_dirs=known_dirs,
                            )
                            entry = {
                                "cycle": i,
                                "uuid": uuid,
                                "nexd_rss_kb": loc_i.nexd_rss_kb,
                                "nexd_threads": loc_i.nexd_threads,
                                "nexd_fd_total": loc_i.nexd_fd_total,
                                "omgd_local": loc_i.all_local_omgd_for_run,
                                "ssh_local": loc_i.all_local_ssh_for_run,
                                "tmp_dirs": loc_i.tmp_omg_nex_dirs_for_run,
                                "orphans": len(loc_i.orphan_pids),
                                "zombies": loc_i.zombies,
                            }
                            if i % max(1, clean_exit_cycles // 2) == 0 or i == clean_exit_cycles:
                                rem_i = sample_remote(cfg, all_uuids)
                                entry["remote_omgd_rss_kb"] = rem_i.omgd_rss_kb
                                entry["remote_omgd_threads"] = rem_i.omgd_threads
                                entry["remote_omgd_fds"] = rem_i.omgd_fd_total
                                entry["our_active_remote"] = rem_i.our_active_sessions
                                print(_fmt_row(f"05_phaseB_after_cyc{i:02d}", loc_i, rem_i), flush=True)
                            results["phase_b_clean_exit_series"].append(entry)

                        results["phase_b_elapsed_s"] = round(time.monotonic() - b_t0, 2)
                        time.sleep(settle_secs)
                        after_b_loc, after_b_rem = record("06_phaseB_settled")

                        # --- Phase C: Mid-flight ClosePane (during Connecting blackhole & during in-flight ExecPane) ---
                        for i in range(1, midflight_cycles + 1):
                            if i % 2 == 1:
                                # Close while stuck Connecting under TCP blackhole
                                proxy.blackhole()
                                _, rpane = c.new_ssh_tab(sid, "omg-ssh-proxy")
                                time.sleep(0.35)
                                p = c.get_pane(rpane)
                                uuid = p["context"]["location"]["session"] if p else ""
                                if uuid:
                                    all_uuids.add(uuid)
                                    phase_c_uuids.add(uuid)
                                c.close_pane(rpane)
                                c.wait_pane_removed(rpane, timeout=10.0)
                                proxy.resume()
                                kind = "close_during_connect_blackhole"
                            else:
                                # Close while a slow ExecPane is actively running on remote host
                                _, rpane = c.new_ssh_tab(sid, "omg-ssh-proxy")
                                pinfo = c.wait_pane(
                                    rpane,
                                    lambda p: p["context"]["state"] == "Ready" and bool(p["cwd"]),
                                    timeout=20.0,
                                )
                                uuid = pinfo["context"]["location"]["session"]
                                all_uuids.add(uuid)
                                phase_c_uuids.add(uuid)
                                req_id = c.request_async(
                                    "ExecPane",
                                    pane=rpane,
                                    generation=pinfo["context"]["generation"],
                                    argv=["/bin/sh", "-c", "sleep 20"],
                                    timeout_ms=25000,
                                )
                                time.sleep(0.35)
                                c.close_pane(rpane)
                                c.wait_pane_removed(rpane, timeout=10.0)
                                rep = c.wait_reply(req_id, timeout=10.0)
                                kind = f"close_during_exec({rep.get('type')})"
                            time.sleep(0.4)
                            loc_c = sample_local(
                                daemon.pid,
                                proxy_port=proxy.port,
                                ssh_config_path=cfg,
                                tracked_uuids=all_uuids,
                                known_tmp_dirs=known_dirs,
                            )
                            results["phase_c_midflight"].append(
                                {
                                    "cycle": i,
                                    "kind": kind,
                                    "nexd_threads": loc_c.nexd_threads,
                                    "nexd_fd_total": loc_c.nexd_fd_total,
                                    "omgd_local": loc_c.all_local_omgd_for_run,
                                    "ssh_local": loc_c.all_local_ssh_for_run,
                                    "tmp_dirs": loc_c.tmp_omg_nex_dirs_for_run,
                                    "orphans": loc_c.orphan_pids,
                                }
                            )

                        time.sleep(settle_secs)
                        wait_for_release(phase_c_uuids)
                        final_loc, final_rem = record("07_final_pre_cleanup")

                        # Summary & explicit retained-session vs true-leak analysis
                        local_fd_delta = final_loc.nexd_fd_total - base_loc.nexd_fd_total
                        local_thr_delta = final_loc.nexd_threads - base_loc.nexd_threads
                        local_rss_delta_kb = final_loc.nexd_rss_kb - base_loc.nexd_rss_kb
                        true_local_leaks = []
                        if local_fd_delta > 0:
                            true_local_leaks.append(f"nexd FD leak: +{local_fd_delta}")
                        if local_thr_delta > 0:
                            true_local_leaks.append(f"nexd thread leak: +{local_thr_delta}")
                        if final_loc.all_local_omgd_for_run > 0 or final_loc.all_local_ssh_for_run > 0:
                            true_local_leaks.append(
                                f"orphaned local processes: omgd={final_loc.all_local_omgd_for_run}, ssh={final_loc.all_local_ssh_for_run}"
                            )
                        if final_loc.tmp_omg_nex_dirs_for_run > 0:
                            true_local_leaks.append(f"leaked /tmp/omg-nex-* dirs: {final_loc.tmp_omg_nex_dirs_for_run}")
                        if final_loc.zombies > 0:
                            true_local_leaks.append(f"zombie children: {final_loc.zombies}")
                        if final_loc.tcp_conns_to_proxy > 0:
                            true_local_leaks.append(f"dangling proxy TCP conns: {final_loc.tcp_conns_to_proxy}")

                        results["verdict"] = {
                            "local_nexd_fd_delta": local_fd_delta,
                            "local_nexd_thread_delta": local_thr_delta,
                            "local_nexd_rss_delta_kb": local_rss_delta_kb,
                            "local_orphans": len(final_loc.orphan_pids),
                            "local_tmp_dirs_left": final_loc.tmp_omg_nex_dirs_for_run,
                            "true_local_leaks": true_local_leaks,
                            "remote_close_failed": (
                                after_a_rem.our_ended_sessions != len(phase_a_uuids)
                                or final_rem.our_active_sessions > 0
                            ),
                            "phase_a_retained_remote_sessions": after_a_rem.our_active_sessions,
                            "phase_a_remote_omgd_fd_delta_before_cleanup": after_a_rem.omgd_fd_total - base_rem.omgd_fd_total,
                            "phase_a_remote_omgd_thread_delta_before_cleanup": after_a_rem.omgd_threads - base_rem.omgd_threads,
                            "phase_a_remote_omgd_rss_delta_kb_before_cleanup": after_a_rem.omgd_rss_kb - base_rem.omgd_rss_kb,
                            "phase_a_remote_omgd_fd_delta_after_cleanup": after_a_clean_rem.omgd_fd_total - base_rem.omgd_fd_total,
                            "phase_a_remote_omgd_thread_delta_after_cleanup": after_a_clean_rem.omgd_threads - base_rem.omgd_threads,
                            "phase_a_remote_omgd_rss_delta_kb_after_cleanup": after_a_clean_rem.omgd_rss_kb - base_rem.omgd_rss_kb,
                            "phase_b_clean_exit_retained_remote_sessions": after_b_rem.our_active_sessions,
                            "phase_b_remote_omgd_fd_delta": after_b_rem.omgd_fd_total - after_a_clean_rem.omgd_fd_total,
                            "phase_b_remote_omgd_thread_delta": after_b_rem.omgd_threads - after_a_clean_rem.omgd_threads,
                        }
            finally:
                # Always clean up ONLY our remaining tracked remote sessions on exit
                rem_clean = cleanup_remote_sessions(cfg, all_uuids)
                results["final_remote_cleanup"] = rem_clean

    print("\n--- Churn Verdict ---")
    print(json.dumps(results["verdict"], indent=2))
    return results


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--quick", action="store_true", help="Fast smoke mode (10 total cycles)")
    parser.add_argument("--close-pane-cycles", type=int, default=None)
    parser.add_argument("--clean-exit-cycles", type=int, default=None)
    parser.add_argument("--midflight-cycles", type=int, default=None)
    parser.add_argument("--nexd-bin", default=None)
    parser.add_argument("--json-out", type=Path, default=None)
    args = parser.parse_args()

    close_n = args.close_pane_cycles if args.close_pane_cycles is not None else (4 if args.quick else 20)
    exit_n = args.clean_exit_cycles if args.clean_exit_cycles is not None else (4 if args.quick else 12)
    mid_n = args.midflight_cycles if args.midflight_cycles is not None else (2 if args.quick else 4)

    res = run_churn(
        close_pane_cycles=close_n,
        clean_exit_cycles=exit_n,
        midflight_cycles=mid_n,
        settle_secs=1.5 if args.quick else 2.5,
        nexd_bin=args.nexd_bin,
    )
    if args.json_out:
        args.json_out.write_text(json.dumps(res, indent=2), encoding="utf-8")
    return 1 if res["verdict"]["true_local_leaks"] or res["verdict"]["remote_close_failed"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
