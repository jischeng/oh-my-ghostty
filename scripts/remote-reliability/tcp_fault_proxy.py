#!/usr/bin/env python3
"""Reusable per-test TCP fault-injecting proxy for isolated OMG SSH reliability tests.

Binds 127.0.0.1:<ephemeral> -> omg-ssh-target:22 (strictly allowlisted targets only)
so fault injection (drop/FIN, RST, blackhole, delay, resume) affects ONLY the test's
own SSH connections without disrupting sibling agents sharing `omg-ssh-target`.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import os
from pathlib import Path
import select
import socket
import struct
import threading
import time
from typing import Optional

ALLOWED_UPSTREAM_HOSTS = frozenset({"omg-ssh-target", "127.0.0.1", "localhost", "::1"})
DEFAULT_SSH_KEY = Path("/home/chengjisheng/omg-dev/ssh-test/id_ed25519")
DEFAULT_KNOWN_HOSTS = Path("/home/chengjisheng/omg-dev/ssh-test/known_hosts")


@dataclass
class ProxyStats:
    mode: str
    delay_ms: int
    total_connections: int
    active_connections: int
    bytes_c2s: int
    bytes_s2c: int
    faults_injected: int


def _send_rst(sock: socket.socket) -> None:
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
    except OSError:
        pass
    try:
        sock.close()
    except OSError:
        pass


def _close_fin(sock: socket.socket) -> None:
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    try:
        sock.close()
    except OSError:
        pass


class TcpFaultProxy:
    """Thread-safe local TCP fault-injecting proxy."""

    VALID_MODES = frozenset({"pass", "drop", "rst", "blackhole"})

    def __init__(
        self,
        upstream_host: str = "omg-ssh-target",
        upstream_port: int = 22,
        bind_host: str = "127.0.0.1",
        bind_port: int = 0,
    ) -> None:
        if upstream_host not in ALLOWED_UPSTREAM_HOSTS:
            raise ValueError(
                f"Refusing non-isolated upstream host {upstream_host!r}; "
                f"allowed: {sorted(ALLOWED_UPSTREAM_HOSTS)}"
            )
        self.upstream_host = upstream_host
        self.upstream_port = upstream_port
        self.bind_host = bind_host
        self._bind_port = bind_port

        self._lock = threading.Lock()
        self._mode = "pass"
        self._delay_ms = 0
        self._stop_event = threading.Event()
        self._wake_r, self._wake_w = os.pipe()
        os.set_blocking(self._wake_r, False)
        os.set_blocking(self._wake_w, False)

        self._listener: Optional[socket.socket] = None
        self._accept_thread: Optional[threading.Thread] = None
        self._active_pairs: set[tuple[socket.socket, Optional[socket.socket]]] = set()
        self._worker_threads: list[threading.Thread] = []

        self._total_connections = 0
        self._bytes_c2s = 0
        self._bytes_s2c = 0
        self._faults_injected = 0
        self.port: int = 0

    def _wake(self) -> None:
        try:
            os.write(self._wake_w, b"x")
        except OSError:
            pass

    def _drain_wake(self) -> None:
        while True:
            try:
                if not os.read(self._wake_r, 64):
                    break
            except OSError:
                break

    def start(self) -> int:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind((self.bind_host, self._bind_port))
        srv.listen(128)
        srv.settimeout(0.2)
        self._listener = srv
        self.port = srv.getsockname()[1]
        self._stop_event.clear()
        self._accept_thread = threading.Thread(
            target=self._accept_loop, name=f"fault-proxy-accept-{self.port}", daemon=True
        )
        self._accept_thread.start()
        return self.port

    def stop(self) -> None:
        self._stop_event.set()
        self._wake()
        if self._listener is not None:
            try:
                self._listener.close()
            except OSError:
                pass
            self._listener = None
        with self._lock:
            pairs = list(self._active_pairs)
            self._active_pairs.clear()
        for c, u in pairs:
            _close_fin(c)
            if u is not None:
                _close_fin(u)
        if self._accept_thread is not None:
            self._accept_thread.join(timeout=2.0)
            self._accept_thread = None
        for t in list(self._worker_threads):
            t.join(timeout=1.0)
        self._worker_threads.clear()
        for fd in (self._wake_r, self._wake_w):
            try:
                os.close(fd)
            except OSError:
                pass

    def __enter__(self) -> "TcpFaultProxy":
        self.start()
        return self

    def __exit__(self, *exc) -> None:
        self.stop()

    def set_mode(self, mode: str, *, delay_ms: int = 0, sever_existing: bool = True) -> None:
        if mode not in self.VALID_MODES:
            raise ValueError(f"Unknown mode {mode!r}; expected one of {sorted(self.VALID_MODES)}")
        if delay_ms < 0:
            raise ValueError("delay_ms must be >= 0")
        pairs_to_close: list[tuple[socket.socket, Optional[socket.socket]]] = []
        with self._lock:
            self._mode = mode
            self._delay_ms = delay_ms
            if mode != "pass":
                self._faults_injected += 1
            if sever_existing and mode in ("drop", "rst"):
                pairs_to_close = list(self._active_pairs)
        for c, u in pairs_to_close:
            if mode == "rst":
                _send_rst(c)
                if u is not None:
                    _send_rst(u)
            else:
                _close_fin(c)
                if u is not None:
                    _close_fin(u)
        self._wake()

    def drop(self) -> None:
        """Close active connections with FIN and drop new connections until resume()."""
        self.set_mode("drop", sever_existing=True)

    def rst(self) -> None:
        """Terminate active connections with TCP RST and RST new connections until resume()."""
        self.set_mode("rst", sever_existing=True)

    def blackhole(self) -> None:
        """Freeze active connections silently without FIN/RST; hold new connections silently."""
        self.set_mode("blackhole", sever_existing=False)

    def set_delay(self, delay_ms: int) -> None:
        """Pass traffic with injected latency (milliseconds per chunk)."""
        self.set_mode("pass", delay_ms=delay_ms, sever_existing=False)

    def resume(self, *, close_blackholed: bool = True) -> None:
        """Resume normal forwarding; optionally close stuck blackholed sockets."""
        pairs_to_close: list[tuple[socket.socket, Optional[socket.socket]]] = []
        with self._lock:
            was_blackhole = self._mode == "blackhole"
            self._mode = "pass"
            self._delay_ms = 0
            if was_blackhole and close_blackholed:
                pairs_to_close = list(self._active_pairs)
        for c, u in pairs_to_close:
            _close_fin(c)
            if u is not None:
                _close_fin(u)
        self._wake()

    def stats(self) -> ProxyStats:
        with self._lock:
            return ProxyStats(
                mode=self._mode,
                delay_ms=self._delay_ms,
                total_connections=self._total_connections,
                active_connections=len(self._active_pairs),
                bytes_c2s=self._bytes_c2s,
                bytes_s2c=self._bytes_s2c,
                faults_injected=self._faults_injected,
            )

    def _accept_loop(self) -> None:
        assert self._listener is not None
        while not self._stop_event.is_set():
            try:
                client, _ = self._listener.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                client.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
            with self._lock:
                self._total_connections += 1
                mode = self._mode
            if mode == "rst":
                _send_rst(client)
                continue
            if mode == "drop":
                _close_fin(client)
                continue
            t = threading.Thread(
                target=self._handle_conn,
                args=(client,),
                name=f"fault-proxy-conn-{self._total_connections}",
                daemon=True,
            )
            with self._lock:
                self._worker_threads = [w for w in self._worker_threads if w.is_alive()]
                self._worker_threads.append(t)
            t.start()

    def _handle_conn(self, client: socket.socket) -> None:
        upstream: Optional[socket.socket] = None
        pair: tuple[socket.socket, Optional[socket.socket]] = (client, None)
        with self._lock:
            self._active_pairs.add(pair)
        try:
            # If currently blackholed on accept, hold socket silently until mode changes or client closes.
            while not self._stop_event.is_set():
                with self._lock:
                    mode = self._mode
                if mode == "blackhole":
                    time.sleep(0.05)
                    # Check if client already closed
                    try:
                        if client.fileno() < 0:
                            return
                        r, _, _ = select.select([client], [], [], 0)
                        if r:
                            peek = client.recv(1, socket.MSG_PEEK)
                            if not peek:
                                return
                    except (OSError, ValueError):
                        return
                    continue
                if mode in ("drop", "rst"):
                    return
                break
            if self._stop_event.is_set():
                return
            upstream = socket.create_connection((self.upstream_host, self.upstream_port), timeout=5.0)
            upstream.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            new_pair = (client, upstream)
            with self._lock:
                self._active_pairs.discard(pair)
                self._active_pairs.add(new_pair)
                pair = new_pair

            peers = {client: upstream, upstream: client}
            while not self._stop_event.is_set():
                with self._lock:
                    mode = self._mode
                    delay_ms = self._delay_ms
                if mode in ("drop", "rst"):
                    return
                if mode == "blackhole":
                    # Do NOT read from either socket so TCP flow control & SSH keepalive stall naturally.
                    time.sleep(0.05)
                    continue
                try:
                    readable, _, _ = select.select([client, upstream, self._wake_r], [], [], 0.05)
                except (OSError, ValueError):
                    return
                if self._wake_r in readable:
                    self._drain_wake()
                for sock in readable:
                    if sock is self._wake_r:
                        continue
                    with self._lock:
                        if self._mode != "pass":
                            break
                    try:
                        data = sock.recv(65536)
                    except OSError:
                        return
                    if not data:
                        return
                    if delay_ms > 0:
                        time.sleep(delay_ms / 1000.0)
                    try:
                        peers[sock].sendall(data)
                    except OSError:
                        return
                    with self._lock:
                        if sock is client:
                            self._bytes_c2s += len(data)
                        else:
                            self._bytes_s2c += len(data)
        except OSError:
            pass
        finally:
            with self._lock:
                self._active_pairs.discard(pair)
                mode = self._mode
            if mode == "rst":
                _send_rst(client)
                if upstream is not None:
                    _send_rst(upstream)
            else:
                _close_fin(client)
                if upstream is not None:
                    _close_fin(upstream)


def _extract_host_pubkey(known_hosts_path: Path = DEFAULT_KNOWN_HOSTS) -> str:
    """Read ssh-ed25519 (or first valid) host public key from omg-dev known_hosts (read-only)."""
    for line in known_hosts_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) >= 3 and parts[1].startswith("ssh-"):
            return f"{parts[1]} {parts[2]}"
    raise RuntimeError(f"No host public key found in {known_hosts_path}")


def write_temp_ssh_config(
    temp_dir: Path,
    *,
    alias: str = "omg-ssh-proxy",
    proxy_port: int,
    user: str = "omgtest",
    identity_file: Path = DEFAULT_SSH_KEY,
    source_known_hosts: Path = DEFAULT_KNOWN_HOSTS,
    server_alive_interval: int = 2,
    server_alive_count_max: int = 2,
    connect_timeout: int = 5,
    extra_direct_alias: Optional[str] = "omg-ssh-direct",
) -> Path:
    """Write an isolated temporary SSH config & pinned known_hosts pointing to the local fault proxy.

    Never reads or modifies host ~/.ssh or shared omg-dev/ssh-test/known_hosts.
    """
    temp_dir.mkdir(parents=True, exist_ok=True)
    pubkey = _extract_host_pubkey(source_known_hosts)
    known_hosts = temp_dir / "known_hosts"
    lines = [f"[127.0.0.1]:{proxy_port} {pubkey}"]
    if extra_direct_alias:
        lines.append(f"omg-ssh-target {pubkey}")
    known_hosts.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.chmod(known_hosts, 0o600)

    cfg = temp_dir / "ssh_config"
    blocks = [
        f"""Host {alias}
    HostName 127.0.0.1
    Port {proxy_port}
    User {user}
    IdentityFile {identity_file}
    IdentitiesOnly yes
    IdentityAgent none
    UserKnownHostsFile {known_hosts}
    GlobalKnownHostsFile /dev/null
    StrictHostKeyChecking yes
    PreferredAuthentications publickey
    ConnectTimeout {connect_timeout}
    ServerAliveInterval {server_alive_interval}
    ServerAliveCountMax {server_alive_count_max}
    ControlMaster no
"""
    ]
    if extra_direct_alias:
        blocks.append(
            f"""Host {extra_direct_alias}
    HostName omg-ssh-target
    Port 22
    User {user}
    IdentityFile {identity_file}
    IdentitiesOnly yes
    IdentityAgent none
    UserKnownHostsFile {known_hosts}
    GlobalKnownHostsFile /dev/null
    StrictHostKeyChecking yes
    PreferredAuthentications publickey
    ConnectTimeout {connect_timeout}
    ServerAliveInterval 5
    ServerAliveCountMax 3
    ControlMaster no
"""
        )
    cfg.write_text("\n".join(blocks), encoding="utf-8")
    os.chmod(cfg, 0o600)
    return cfg


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--upstream-host", default="omg-ssh-target")
    parser.add_argument("--upstream-port", type=int, default=22)
    parser.add_argument("--bind-port", type=int, default=0)
    parser.add_argument(
        "--control-file",
        type=Path,
        help="Optional JSON control file polled every 50ms: {\"mode\": \"pass|drop|rst|blackhole\", \"delay_ms\": 0}",
    )
    parser.add_argument("--port-file", type=Path, help="Optional path to write bound ephemeral port")
    args = parser.parse_args()

    with TcpFaultProxy(
        upstream_host=args.upstream_host,
        upstream_port=args.upstream_port,
        bind_port=args.bind_port,
    ) as proxy:
        if args.port_file:
            args.port_file.write_text(f"{proxy.port}\n", encoding="utf-8")
        print(json.dumps({"listening_port": proxy.port, "upstream": f"{args.upstream_host}:{args.upstream_port}"}), flush=True)
        last_spec = None
        try:
            while True:
                if args.control_file and args.control_file.is_file():
                    try:
                        raw = args.control_file.read_text(encoding="utf-8").strip()
                        if raw and raw != last_spec:
                            spec = json.loads(raw)
                            mode = spec.get("mode", "pass")
                            delay_ms = int(spec.get("delay_ms", 0))
                            if mode == "pass":
                                proxy.resume(close_blackholed=spec.get("close_blackholed", True))
                                if delay_ms > 0:
                                    proxy.set_delay(delay_ms)
                            else:
                                proxy.set_mode(mode, delay_ms=delay_ms)
                            last_spec = raw
                    except (OSError, ValueError, json.JSONDecodeError):
                        pass
                time.sleep(0.05)
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
