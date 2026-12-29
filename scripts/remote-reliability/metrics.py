#!/usr/bin/env python3
"""Local (/proc) and remote (omg-ssh-target) resource telemetry and targeted cleanup."""
from __future__ import annotations

from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import subprocess
import time
from typing import Any, Iterable, Optional

CLK_TCK = os.sysconf("SC_CLK_TCK")


@dataclass
class LocalSnapshot:
    ts: float
    nexd_pid: int
    nexd_rss_kb: int
    nexd_vsize_kb: int
    nexd_threads: int
    nexd_cpu_ticks: int
    nexd_fd_total: int
    nexd_fd_types: dict[str, int]
    descendants_total: int
    descendants_by_comm: dict[str, int]
    zombies: int
    all_local_omgd_for_run: int
    all_local_ssh_for_run: int
    tmp_omg_nex_dirs_for_run: int
    tcp_conns_to_proxy: int
    # Extra diagnostic list of leftover/orphan pids tied to our ssh_config or session UUIDs
    orphan_pids: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class RemoteSnapshot:
    ts: float
    omgd_pid: Optional[int]
    omgd_rss_kb: int
    omgd_threads: int
    omgd_fd_total: int
    omgd_cpu_ticks: int
    remote_clk_tck: int
    sshd_user_procs: int
    total_remote_shells: int
    total_session_records: int
    our_tracked_uuids: int
    our_active_sessions: int
    our_ended_sessions: int
    our_missing_sessions: int
    our_live_shell_pids: list[int]
    host_sock: Optional[str]


def _read_text(path: Path) -> Optional[str]:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def _read_proc_status(pid: int) -> tuple[int, int, int, int, str]:
    """Return (rss_kb, vsize_kb, threads, ppid, state)."""
    txt = _read_text(Path(f"/proc/{pid}/status"))
    if not txt:
        return 0, 0, 0, 0, "?"
    rss = vsize = threads = ppid = 0
    state = "?"
    for line in txt.splitlines():
        if line.startswith("VmRSS:"):
            rss = int(line.split()[1])
        elif line.startswith("VmSize:"):
            vsize = int(line.split()[1])
        elif line.startswith("Threads:"):
            threads = int(line.split()[1])
        elif line.startswith("PPid:"):
            ppid = int(line.split()[1])
        elif line.startswith("State:"):
            state = line.split()[1]
    return rss, vsize, threads, ppid, state


def _read_proc_cpu_ticks(pid: int) -> int:
    txt = _read_text(Path(f"/proc/{pid}/stat"))
    if not txt:
        return 0
    rparen = txt.rfind(")")
    if rparen < 0:
        return 0
    fields = txt[rparen + 2 :].split()
    if len(fields) < 13:
        return 0
    # utime=fields[11], stime=fields[12]
    return int(fields[11]) + int(fields[12])


def _read_proc_fds(pid: int) -> tuple[int, dict[str, int]]:
    fd_dir = Path(f"/proc/{pid}/fd")
    counts: dict[str, int] = {}
    total = 0
    try:
        entries = list(fd_dir.iterdir())
    except OSError:
        return 0, counts
    for entry in entries:
        total += 1
        try:
            target = os.readlink(entry)
        except OSError:
            target = "unreadable"
        if target.startswith("socket:"):
            kind = "socket"
        elif target.startswith("pipe:"):
            kind = "pipe"
        elif target.startswith("anon_inode:"):
            kind = "anon_inode"
        elif "/ptmx" in target or target.startswith("/dev/pts/"):
            kind = "pty"
        elif target.startswith("/dev/"):
            kind = "dev"
        else:
            kind = "file"
        counts[kind] = counts.get(kind, 0) + 1
    return total, counts


def _list_all_procs() -> dict[int, tuple[int, str, str, str]]:
    """Return {pid: (ppid, state, comm, cmdline)} for all readable /proc PIDs."""
    procs: dict[int, tuple[int, str, str, str]] = {}
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        stat = _read_text(entry / "stat")
        if not stat:
            continue
        lparen = stat.find("(")
        rparen = stat.rfind(")")
        if lparen < 0 or rparen < 0:
            continue
        comm = stat[lparen + 1 : rparen]
        rest = stat[rparen + 2 :].split()
        if len(rest) < 2:
            continue
        state = rest[0]
        ppid = int(rest[1])
        try:
            raw_cmd = (entry / "cmdline").read_bytes()
            cmdline = raw_cmd.replace(b"\x00", b" ").decode("utf-8", errors="replace").strip()
        except OSError:
            cmdline = ""
        procs[pid] = (ppid, state, comm, cmdline)
    return procs


def _count_tcp_conns_to_port(port: int) -> int:
    """Count ESTABLISHED/SYN/CLOSE_WAIT/TIME_WAIT TCP sockets involving 127.0.0.1:<port>."""
    txt = _read_text(Path("/proc/net/tcp"))
    if not txt:
        return 0
    hex_port = f"{port:04X}"
    count = 0
    for line in txt.splitlines()[1:]:
        parts = line.split()
        if len(parts) < 4:
            continue
        local_addr, rem_addr, st = parts[1], parts[2], parts[3]
        # Skip LISTEN (0A) and TIME_WAIT (06) — focus on live/half-open connections.
        if st in ("0A", "06"):
            continue
        if local_addr.endswith(f":{hex_port}") or rem_addr.endswith(f":{hex_port}"):
            count += 1
    return count


def _count_tmp_omg_dirs_for_uuids(uuids: set[str], known_dirs: set[str]) -> int:
    """Count existing /tmp/omg-nex-* directories belonging to our tracked session UUIDs."""
    conn_ids = {f"omg-ssh-inline-{u.replace('-', '')}" for u in uuids}
    found = 0
    tmp = Path("/tmp")
    for p in tmp.glob("omg-nex-*"):
        if not p.is_dir():
            continue
        if str(p) in known_dirs:
            found += 1
            continue
        active = p / "active.json"
        txt = _read_text(active)
        if not txt:
            continue
        try:
            obj = json.loads(txt)
            if obj.get("connectionID") in conn_ids:
                known_dirs.add(str(p))
                found += 1
        except json.JSONDecodeError:
            pass
    return found


def sample_local(
    nexd_pid: int,
    *,
    proxy_port: int,
    ssh_config_path: Path,
    tracked_uuids: set[str],
    known_tmp_dirs: Optional[set[str]] = None,
) -> LocalSnapshot:
    ts = time.monotonic()
    rss, vsize, threads, _, _ = _read_proc_status(nexd_pid)
    cpu_ticks = _read_proc_cpu_ticks(nexd_pid)
    fd_total, fd_types = _read_proc_fds(nexd_pid)
    procs = _list_all_procs()

    # Build descendant set of nexd_pid
    children_map: dict[int, list[int]] = {}
    for pid, (ppid, _, _, _) in procs.items():
        children_map.setdefault(ppid, []).append(pid)

    descendants: set[int] = set()
    stack = list(children_map.get(nexd_pid, []))
    while stack:
        cur = stack.pop()
        if cur not in descendants:
            descendants.add(cur)
            stack.extend(children_map.get(cur, []))

    by_comm: dict[str, int] = {}
    zombies = 0
    for pid in descendants:
        _, st, comm, _ = procs[pid]
        by_comm[comm] = by_comm.get(comm, 0) + 1
        if st == "Z":
            zombies += 1

    # Also detect any ORPHANED omgd / ssh processes tied to OUR ssh_config or OUR tmp dirs
    # (e.g., reparented to PID 1 after nexd killed `omgd handoff`!).
    if known_tmp_dirs is None:
        known_tmp_dirs = set()
    tmp_dir_count = _count_tmp_omg_dirs_for_uuids(tracked_uuids, known_tmp_dirs)

    ssh_cfg_str = str(ssh_config_path)
    our_omgd = 0
    our_ssh = 0
    orphans: list[dict[str, Any]] = []
    for pid, (ppid, st, comm, cmdline) in procs.items():
        if pid == nexd_pid or st == "Z":
            continue
        is_desc = pid in descendants
        # Check whether process references our ssh_config or one of our known omg-nex-* dirs
        tied_by_cmd = (ssh_cfg_str in cmdline) or any(d in cmdline for d in known_tmp_dirs)
        if not is_desc and not tied_by_cmd:
            # Also check /proc/<pid>/environ for OMG_SSH_HANDOFF_DIRECTORY if comm == omgd
            if comm == "omgd" and known_tmp_dirs:
                try:
                    env_raw = Path(f"/proc/{pid}/environ").read_bytes().decode("utf-8", errors="replace")
                    tied_by_cmd = any(d in env_raw for d in known_tmp_dirs)
                except OSError:
                    pass
        if is_desc or tied_by_cmd:
            if comm == "omgd":
                our_omgd += 1
            elif comm == "ssh":
                our_ssh += 1
            if not is_desc and tied_by_cmd:
                orphans.append({"pid": pid, "ppid": ppid, "comm": comm, "cmdline": cmdline[:160]})

    # Remember any omg-nex-* dirs currently referenced by descendant omgd processes
    for pid in descendants:
        _, _, comm, cmdline = procs[pid]
        if comm == "omgd":
            for tok in cmdline.split():
                if tok.startswith("/tmp/omg-nex-"):
                    d = "/".join(tok.split("/")[:3])
                    known_tmp_dirs.add(d)
            try:
                env_raw = Path(f"/proc/{pid}/environ").read_bytes().decode("utf-8", errors="replace")
                for item in env_raw.split("\x00"):
                    if item.startswith("OMG_SSH_HANDOFF_DIRECTORY="):
                        known_tmp_dirs.add(item.split("=", 1)[1])
            except OSError:
                pass

    # Re-evaluate tmp_dir_count after harvesting active handoff dirs
    tmp_dir_count = _count_tmp_omg_dirs_for_uuids(tracked_uuids, known_tmp_dirs)
    tcp_conns = _count_tcp_conns_to_port(proxy_port)

    return LocalSnapshot(
        ts=ts,
        nexd_pid=nexd_pid,
        nexd_rss_kb=rss,
        nexd_vsize_kb=vsize,
        nexd_threads=threads,
        nexd_cpu_ticks=cpu_ticks,
        nexd_fd_total=fd_total,
        nexd_fd_types=fd_types,
        descendants_total=len(descendants),
        descendants_by_comm=by_comm,
        zombies=zombies,
        all_local_omgd_for_run=our_omgd,
        all_local_ssh_for_run=our_ssh,
        tmp_omg_nex_dirs_for_run=tmp_dir_count,
        tcp_conns_to_proxy=tcp_conns,
        orphan_pids=orphans,
    )


_REMOTE_PROBE_PY = r"""
import glob, json, os, pathlib, sys

uuids = set(sys.argv[1:])
home = pathlib.Path.home()
run_dirs = sorted(glob.glob(str(home / ".omg/run/*")))
host_meta = None
host_sock = None
run_dir = None
for d in run_dirs:
    mp = pathlib.Path(d) / "host.meta"
    sp = pathlib.Path(d) / "host.sock"
    if mp.is_file():
        try:
            meta = json.loads(mp.read_text())
            pid = meta.get("pid")
            if pid and pathlib.Path(f"/proc/{pid}").is_dir():
                host_meta = meta
                host_sock = str(sp) if sp.exists() else None
                run_dir = pathlib.Path(d)
                break
        except Exception:
            pass

omgd_pid = host_meta["pid"] if host_meta else None
rss = threads = fds = cpu = 0
if omgd_pid:
    try:
        for line in pathlib.Path(f"/proc/{omgd_pid}/status").read_text().splitlines():
            if line.startswith("VmRSS:"):
                rss = int(line.split()[1])
            elif line.startswith("Threads:"):
                threads = int(line.split()[1])
    except Exception:
        pass
    try:
        fds = len(os.listdir(f"/proc/{omgd_pid}/fd"))
    except Exception:
        pass
    try:
        st = pathlib.Path(f"/proc/{omgd_pid}/stat").read_text()
        fields = st[st.rfind(")") + 2:].split()
        cpu = int(fields[11]) + int(fields[12])
    except Exception:
        pass

sshd_user = 0
total_shells = 0
for entry in pathlib.Path("/proc").iterdir():
    if not entry.name.isdigit():
        continue
    try:
        st = (entry / "stat").read_text()
        lp, rp = st.find("("), st.rfind(")")
        comm = st[lp + 1:rp]
        ppid = int(st[rp + 2:].split()[1])
        if comm == "sshd" and int(entry.name) != 1:
            sshd_user += 1
        if omgd_pid and ppid == omgd_pid:
            total_shells += 1
    except Exception:
        pass

total_records = 0
our_active = 0
our_ended = 0
our_missing = 0
our_live_pids = []
sess_dir = (run_dir / "sessions") if run_dir else None
if sess_dir and sess_dir.is_dir():
    all_json = list(sess_dir.glob("*.json"))
    total_records = len(all_json)
    for u in uuids:
        p = sess_dir / f"{u}.json"
        if not p.is_file():
            our_missing += 1
            continue
        try:
            rec = json.loads(p.read_text())
            pid = rec.get("pid")
            ended = rec.get("ended")
            if ended is None and pid and pathlib.Path(f"/proc/{pid}").is_dir():
                our_active += 1
                our_live_pids.append(int(pid))
            else:
                our_ended += 1
        except Exception:
            our_missing += 1
else:
    our_missing = len(uuids)

print(json.dumps({
    "omgd_pid": omgd_pid,
    "omgd_rss_kb": rss,
    "omgd_threads": threads,
    "omgd_fd_total": fds,
    "omgd_cpu_ticks": cpu,
    "clk_tck": os.sysconf("SC_CLK_TCK"),
    "sshd_user_procs": sshd_user,
    "total_remote_shells": total_shells,
    "total_session_records": total_records,
    "our_active": our_active,
    "our_ended": our_ended,
    "our_missing": our_missing,
    "our_live_pids": sorted(our_live_pids),
    "host_sock": host_sock,
}))
"""


def sample_remote(
    ssh_config_path: Path,
    tracked_uuids: Iterable[str],
    *,
    direct_alias: str = "omg-ssh-direct",
    timeout: float = 10.0,
) -> RemoteSnapshot:
    uuids = sorted(set(tracked_uuids))
    ts = time.monotonic()
    cmd = [
        "/usr/bin/ssh",
        "-F",
        str(ssh_config_path),
        "-o",
        "BatchMode=yes",
        direct_alias,
        "python3",
        "-",
        *uuids,
    ]
    out = subprocess.check_output(cmd, input=_REMOTE_PROBE_PY.encode("utf-8"), timeout=timeout)
    data = json.loads(out.decode("utf-8"))
    return RemoteSnapshot(
        ts=ts,
        omgd_pid=data["omgd_pid"],
        omgd_rss_kb=data["omgd_rss_kb"],
        omgd_threads=data["omgd_threads"],
        omgd_fd_total=data["omgd_fd_total"],
        omgd_cpu_ticks=data["omgd_cpu_ticks"],
        remote_clk_tck=data["clk_tck"],
        sshd_user_procs=data["sshd_user_procs"],
        total_remote_shells=data["total_remote_shells"],
        total_session_records=data["total_session_records"],
        our_tracked_uuids=len(uuids),
        our_active_sessions=data["our_active"],
        our_ended_sessions=data["our_ended"],
        our_missing_sessions=data["our_missing"],
        our_live_shell_pids=data["our_live_pids"],
        host_sock=data["host_sock"],
    )


_REMOTE_CLEANUP_PY = r"""
import glob, json, os, pathlib, signal, sys, time

uuids = sorted(set(sys.argv[1:]))
if not uuids:
    print(json.dumps({"closed": 0, "already_ended": 0, "errors": []}))
    sys.exit(0)

home = pathlib.Path.home()
run_dir = None
host_meta = None
for d in sorted(glob.glob(str(home / ".omg/run/*"))):
    mp = pathlib.Path(d) / "host.meta"
    if mp.is_file():
        try:
            meta = json.loads(mp.read_text())
            pid = meta.get("pid")
            if pid and pathlib.Path(f"/proc/{pid}").is_dir():
                run_dir = pathlib.Path(d)
                host_meta = meta
                break
        except Exception:
            pass

if not run_dir or not host_meta:
    print(json.dumps({"closed": 0, "already_ended": 0, "errors": ["no running remote omgd host"]}))
    sys.exit(0)

omgd_pid = int(host_meta["pid"])
sess_dir = run_dir / "sessions"

def is_omgd_child(pid: int) -> bool:
    try:
        st = pathlib.Path(f"/proc/{pid}/stat").read_text()
        rp = st.rfind(")")
        ppid = int(st[rp + 2:].split()[1])
        return ppid == omgd_pid
    except Exception:
        return False

targets = []
already_ended = 0
for u in uuids:
    p = sess_dir / f"{u}.json"
    if not p.is_file():
        continue
    try:
        rec = json.loads(p.read_text())
    except Exception:
        continue
    if rec.get("ended") is not None:
        already_ended += 1
        continue
    pid = rec.get("pid")
    if isinstance(pid, int) and pid > 1 and is_omgd_child(pid):
        targets.append((u, pid))

closed = 0
errors = []
for u, pid in targets:
    try:
        os.kill(pid, signal.SIGHUP)
    except ProcessLookupError:
        pass
    except Exception as e:
        errors.append(f"{u}({pid}) SIGHUP: {e}")

if targets:
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        remaining = [(u, pid) for u, pid in targets if is_omgd_child(pid)]
        if not remaining:
            break
        time.sleep(0.05)
    for u, pid in remaining:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        except Exception as e:
            errors.append(f"{u}({pid}) SIGTERM: {e}")
    if remaining:
        time.sleep(0.4)
        for u, pid in remaining:
            if is_omgd_child(pid):
                try:
                    os.kill(pid, signal.SIGKILL)
                except Exception as e:
                    errors.append(f"{u}({pid}) SIGKILL: {e}")

# Wait briefly for omgd host to reap and update session json
time.sleep(0.25)
for u, pid in targets:
    if not is_omgd_child(pid):
        closed += 1
    else:
        errors.append(f"{u}({pid}) still alive after SIGKILL")

print(json.dumps({"closed": closed, "already_ended": already_ended, "errors": errors}))
"""


def cleanup_remote_sessions(
    ssh_config_path: Path,
    tracked_uuids: Iterable[str],
    *,
    direct_alias: str = "omg-ssh-direct",
    timeout: float = 20.0,
) -> dict[str, Any]:
    """Close ONLY active remote omgd sessions whose UUIDs were created by this test run."""
    uuids = sorted(set(tracked_uuids))
    if not uuids:
        return {"closed": 0, "errors": []}
    cmd = [
        "/usr/bin/ssh",
        "-F",
        str(ssh_config_path),
        "-o",
        "BatchMode=yes",
        direct_alias,
        "python3",
        "-",
        *uuids,
    ]
    out = subprocess.check_output(cmd, input=_REMOTE_CLEANUP_PY.encode("utf-8"), timeout=timeout)
    return json.loads(out.decode("utf-8"))


def cpu_percent(prev_ticks: int, prev_ts: float, cur_ticks: int, cur_ts: float, clk_tck: int = CLK_TCK) -> float:
    dt = cur_ts - prev_ts
    if dt <= 0 or cur_ticks < prev_ticks:
        return 0.0
    return ((cur_ticks - prev_ticks) / clk_tck) / dt * 100.0


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    idx = (len(s) - 1) * (p / 100.0)
    lo = int(idx)
    hi = min(lo + 1, len(s) - 1)
    frac = idx - lo
    return s[lo] * (1.0 - frac) + s[hi] * frac
