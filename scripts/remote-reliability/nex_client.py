#!/usr/bin/env python3
"""Pure-Python Nex Protocol 10/9 client and isolated `nexd` launcher.

Speaks the exact postcard binary wire protocol defined in `crates/nex-core/src/proto.rs`
(PROTOCOL_VERSION = 10, with automatic Protocol 9 fallback) directly over loopback TCP
to an isolated `nexd` instance.
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import struct
import subprocess
import tempfile
import threading
import time
from typing import Any, Callable, Optional

PROTOCOL_VERSION = 10
LEGACY_PROTOCOL_9 = 9
DEFAULT_RUNTIME_DIR = Path("/home/chengjisheng/omg-dev/runtime/session-runtime")

AXIS_NAMES = ("Horizontal", "Vertical")
SPLIT_DIRECTIONS = {"Right": 0, "Left": 1, "Down": 2, "Up": 3, "Auto": 4}
DIRECTIONS = {"Left": 0, "Right": 1, "Up": 2, "Down": 3}
ACTIVITY_NAMES = ("Idle", "Working", "Blocked", "Error", "Done")
INPUT_RESULTS = (
    "Sent",
    "PasswordInput",
    "AgentNotForeground",
    "TargetMismatch",
    "UnsafePayload",
    "DeliveryFailed",
)
CONNECTION_STATES = (
    "Connecting",
    "Ready",
    "Reconnecting",
    "Attention",
    "SessionGone",
    "Disconnected",
    "Unknown",
)


# --- Postcard primitives ---

class PostcardWriter:
    def __init__(self) -> None:
        self.buf = bytearray()

    def write_uvarint(self, v: int) -> None:
        if v < 0:
            raise ValueError(f"negative varint: {v}")
        while True:
            b = v & 0x7F
            v >>= 7
            if v == 0:
                self.buf.append(b)
                break
            self.buf.append(b | 0x80)

    def write_ivarint32(self, v: int) -> None:
        uv = ((v << 1) ^ (v >> 31)) & 0xFFFFFFFF
        self.write_uvarint(uv)

    def write_bool(self, v: bool) -> None:
        self.buf.append(1 if v else 0)

    def write_f32(self, v: float) -> None:
        self.buf.extend(struct.pack("<f", v))

    def write_bytes(self, data: bytes) -> None:
        self.write_uvarint(len(data))
        self.buf.extend(data)

    def write_str(self, s: str) -> None:
        raw = s.encode("utf-8")
        self.write_uvarint(len(raw))
        self.buf.extend(raw)

    def write_option(self, val: Any, fn: Callable[[Any], None]) -> None:
        if val is None:
            self.buf.append(0)
        else:
            self.buf.append(1)
            fn(val)

    def write_vec(self, items: list[Any], fn: Callable[[Any], None]) -> None:
        self.write_uvarint(len(items))
        for item in items:
            fn(item)


class PostcardReader:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0

    def read_u8(self) -> int:
        v = self.data[self.pos]
        self.pos += 1
        return v

    def read_bool(self) -> bool:
        return self.read_u8() != 0

    def read_uvarint(self) -> int:
        result = 0
        shift = 0
        while True:
            b = self.data[self.pos]
            self.pos += 1
            result |= (b & 0x7F) << shift
            if (b & 0x80) == 0:
                return result
            shift += 7

    def read_ivarint32(self) -> int:
        uv = self.read_uvarint()
        return (uv >> 1) ^ -(uv & 1)

    def read_f32(self) -> float:
        (v,) = struct.unpack_from("<f", self.data, self.pos)
        self.pos += 4
        return v

    def read_bytes(self) -> bytes:
        n = self.read_uvarint()
        out = self.data[self.pos : self.pos + n]
        self.pos += n
        return out

    def read_str(self) -> str:
        return self.read_bytes().decode("utf-8", errors="replace")

    def read_option(self, fn: Callable[[], Any]) -> Any:
        tag = self.read_u8()
        if tag == 0:
            return None
        if tag == 1:
            return fn()
        raise ValueError(f"invalid Option tag: {tag}")

    def read_vec(self, fn: Callable[[], Any]) -> list[Any]:
        n = self.read_uvarint()
        return [fn() for _ in range(n)]


# --- Protocol 9/10 decoders ---

def _read_layout(r: PostcardReader) -> dict[str, Any]:
    tag = r.read_uvarint()
    if tag == 0:
        return {"type": "Pane", "pane": r.read_uvarint()}
    if tag == 1:
        axis = AXIS_NAMES[r.read_uvarint()]
        children = r.read_vec(lambda: (r.read_f32(), _read_layout(r)))
        return {"type": "Split", "axis": axis, "children": children}
    raise ValueError(f"unknown Layout variant {tag}")


def _read_float(r: PostcardReader) -> dict[str, Any]:
    pane = r.read_uvarint()
    bounds = [r.read_f32() for _ in range(4)]
    minimized = r.read_bool()
    return {"pane": pane, "bounds": bounds, "minimized": minimized}


def _read_tab(r: PostcardReader) -> dict[str, Any]:
    return {
        "id": r.read_uvarint(),
        "name": r.read_option(r.read_str),
        "layout": _read_layout(r),
        "focused": r.read_uvarint(),
        "zoomed": r.read_option(r.read_uvarint),
        "muted": r.read_bool(),
        "floats": r.read_vec(lambda: _read_float(r)),
    }


def _read_session(r: PostcardReader, protocol: int = PROTOCOL_VERSION) -> dict[str, Any]:
    out = {
        "id": r.read_uvarint(),
        "name": r.read_str(),
        "tabs": r.read_vec(lambda: _read_tab(r)),
        "active_tab": r.read_uvarint(),
        "created_at": r.read_uvarint(),
        "last_active_at": r.read_uvarint(),
        "hidden": r.read_vec(r.read_uvarint),
    }
    if protocol >= 10:
        out["auto_name"] = r.read_bool()
    return out


def _read_pane_location(r: PostcardReader) -> dict[str, Any]:
    tag = r.read_uvarint()
    if tag == 0:
        return {"type": "Local"}
    if tag == 1:
        return {"type": "Ssh", "host": r.read_str(), "session": r.read_str()}
    if tag == 2:
        return {"type": "Unknown"}
    raise ValueError(f"unknown PaneLocation variant {tag}")


def _read_pane_context(r: PostcardReader) -> dict[str, Any]:
    return {
        "location": _read_pane_location(r),
        "state": CONNECTION_STATES[r.read_uvarint()],
        "generation": r.read_str(),
    }


def _read_pane_info(r: PostcardReader, protocol: int = PROTOCOL_VERSION) -> dict[str, Any]:
    out = {
        "id": r.read_uvarint(),
        "name": r.read_option(r.read_str),
        "title": r.read_str(),
        "cwd": r.read_str(),
        "program": r.read_str(),
        "pid": r.read_option(r.read_uvarint),
        "cols": r.read_uvarint(),
        "rows": r.read_uvarint(),
        "exited": r.read_option(r.read_ivarint32),
        "activity": ACTIVITY_NAMES[r.read_uvarint()],
        "activity_message": r.read_option(r.read_str),
        "progress": r.read_option(r.read_u8),
        "bell": r.read_bool(),
        "owner": r.read_option(r.read_uvarint),
        "last_output_ms": r.read_uvarint(),
        "at_prompt": r.read_bool(),
        "context": _read_pane_context(r),
    }
    if protocol >= 10:
        out["password_input"] = r.read_option(r.read_bool)
        out["foreground_pid"] = r.read_option(r.read_uvarint)
        out["program_status"] = r.read_option(lambda: {"app": r.read_str(), "title": r.read_str()})
    return out


def _read_model(r: PostcardReader, protocol: int = PROTOCOL_VERSION) -> dict[str, Any]:
    return {
        "version": r.read_uvarint(),
        "sessions": r.read_vec(lambda: _read_session(r, protocol)),
        "panes": r.read_vec(lambda: _read_pane_info(r, protocol)),
    }


def _read_server_info(r: PostcardReader) -> dict[str, Any]:
    return {
        "version": r.read_str(),
        "protocol": r.read_uvarint(),
        "pid": r.read_uvarint(),
        "host_name": r.read_str(),
        "os": r.read_str(),
        "started_at": r.read_uvarint(),
        "address": r.read_str(),
        "default_shell": r.read_str(),
        "clients": r.read_uvarint(),
    }


def _read_dir_listing(r: PostcardReader) -> dict[str, Any]:
    return {
        "path": r.read_str(),
        "entries": r.read_vec(
            lambda: {"name": r.read_str(), "is_dir": r.read_bool(), "size": r.read_uvarint()}
        ),
    }


def _read_reply(r: PostcardReader) -> dict[str, Any]:
    tag = r.read_uvarint()
    if tag == 0:
        return {"type": "Ok"}
    if tag == 1:
        return {"type": "Error", "error": r.read_str()}
    if tag == 2:
        return {
            "type": "Session",
            "session": r.read_uvarint(),
            "tab": r.read_uvarint(),
            "pane": r.read_uvarint(),
        }
    if tag == 3:
        return {"type": "Tab", "tab": r.read_uvarint(), "pane": r.read_uvarint()}
    if tag == 4:
        return {"type": "Pane", "pane": r.read_uvarint()}
    if tag == 5:
        return {"type": "ServerInfo", "info": _read_server_info(r)}
    if tag == 6:
        return {"type": "Dir", "listing": _read_dir_listing(r)}
    if tag == 7:
        return {
            "type": "Executed",
            "code": r.read_ivarint32(),
            "stdout": r.read_bytes(),
            "stderr": r.read_bytes(),
        }
    if tag == 8:
        return {"type": "PaneInput", "result": INPUT_RESULTS[r.read_uvarint()]}
    raise ValueError(f"unknown Reply variant {tag}")


def _read_pane_event(r: PostcardReader) -> dict[str, Any]:
    tag = r.read_uvarint()
    if tag == 0:
        return {"type": "Bell"}
    if tag == 1:
        return {"type": "Notify", "title": r.read_option(r.read_str), "body": r.read_str()}
    if tag == 2:
        return {
            "type": "Activity",
            "activity": ACTIVITY_NAMES[r.read_uvarint()],
            "message": r.read_option(r.read_str),
        }
    if tag == 3:
        return {"type": "Clipboard", "text": r.read_str()}
    if tag == 4:
        return {"type": "Exited", "code": r.read_ivarint32()}
    if tag == 5:
        return {
            "type": "CommandFinished",
            "code": r.read_option(r.read_ivarint32),
            "millis": r.read_uvarint(),
        }
    raise ValueError(f"unknown PaneEvent variant {tag}")


def decode_server_msg(payload: bytes, protocol: int = PROTOCOL_VERSION) -> dict[str, Any]:
    r = PostcardReader(payload)
    tag = r.read_uvarint()
    if tag == 0:
        return {"type": "Welcome", "client": r.read_uvarint(), "info": _read_server_info(r)}
    if tag == 1:
        return {"type": "Rejected", "reason": r.read_str()}
    if tag == 2:
        return {"type": "Reply", "id": r.read_uvarint(), "reply": _read_reply(r)}
    if tag == 3:
        return {"type": "Model", "model": _read_model(r, protocol)}
    if tag == 4:
        return {
            "type": "Snapshot",
            "pane": r.read_uvarint(),
            "cols": r.read_uvarint(),
            "rows": r.read_uvarint(),
            "data": r.read_bytes(),
        }
    if tag == 5:
        return {"type": "Output", "pane": r.read_uvarint(), "data": r.read_bytes()}
    if tag == 6:
        return {
            "type": "Resized",
            "pane": r.read_uvarint(),
            "cols": r.read_uvarint(),
            "rows": r.read_uvarint(),
        }
    if tag == 7:
        return {"type": "Event", "pane": r.read_uvarint(), "event": _read_pane_event(r)}
    if tag == 8:
        return {"type": "Pong", "nonce": r.read_uvarint()}
    raise ValueError(f"unknown ServerMsg variant {tag}")


# --- Protocol 9/10 encoders ---

def _write_request(w: PostcardWriter, op: str, kwargs: dict[str, Any]) -> None:
    if op == "ServerInfo":
        w.write_uvarint(0)
    elif op == "CreateSession":
        w.write_uvarint(2)
        w.write_option(kwargs.get("name"), w.write_str)
        w.write_option(kwargs.get("cwd"), w.write_str)
        w.write_option(kwargs.get("command"), lambda v: w.write_vec(v, w.write_str))
    elif op == "CloseSession":
        w.write_uvarint(4)
        w.write_uvarint(kwargs["session"])
    elif op == "NewTab":
        w.write_uvarint(5)
        w.write_uvarint(kwargs["session"])
        w.write_option(kwargs.get("cwd"), w.write_str)
        w.write_option(kwargs.get("after"), w.write_uvarint)
        w.write_option(kwargs.get("command"), lambda v: w.write_vec(v, w.write_str))
    elif op == "CloseTab":
        w.write_uvarint(6)
        w.write_uvarint(kwargs["tab"])
    elif op == "Split":
        w.write_uvarint(11)
        w.write_uvarint(kwargs["pane"])
        w.write_uvarint(SPLIT_DIRECTIONS[kwargs.get("direction", "Right")])
        w.write_option(kwargs.get("share"), w.write_f32)
        w.write_option(kwargs.get("cwd"), w.write_str)
    elif op == "ClosePane":
        w.write_uvarint(12)
        w.write_uvarint(kwargs["pane"])
    elif op == "FocusPane":
        w.write_uvarint(13)
        w.write_uvarint(kwargs["pane"])
    elif op == "StopServer":
        w.write_uvarint(27)
    elif op == "NewSshTab":
        w.write_uvarint(35)
        w.write_uvarint(kwargs["session"])
        w.write_option(kwargs.get("after"), w.write_uvarint)
        w.write_str(kwargs["host"])
    elif op == "SplitLocal":
        w.write_uvarint(36)
        w.write_uvarint(kwargs["pane"])
        w.write_uvarint(SPLIT_DIRECTIONS[kwargs.get("direction", "Right")])
        w.write_option(kwargs.get("share"), w.write_f32)
    elif op == "ExecPane":
        w.write_uvarint(37)
        w.write_uvarint(kwargs["pane"])
        w.write_str(kwargs["generation"])
        w.write_vec(kwargs["argv"], w.write_str)
        w.write_uvarint(kwargs.get("timeout_ms", 5000))
    elif op == "RetrySsh":
        w.write_uvarint(38)
        w.write_uvarint(kwargs["pane"])
        w.write_str(kwargs["generation"])
    elif op == "SubmitPaneInput":
        w.write_uvarint(39)
        w.write_uvarint(kwargs["pane"])
        w.write_uvarint(kwargs["client"])
        w.write_str(kwargs["generation"])
        w.write_option(kwargs.get("foreground_pid"), w.write_uvarint)
        w.write_option(kwargs.get("auto_agent"), w.write_str)
        w.write_str(kwargs["text"])
    else:
        raise ValueError(f"Unsupported Request op: {op}")


def _frame(payload: bytes) -> bytes:
    return struct.pack("<I", len(payload)) + payload


def _recv_exact(sock: socket.socket, n: int) -> Optional[bytes]:
    chunks = bytearray()
    while len(chunks) < n:
        try:
            part = sock.recv(n - len(chunks))
        except OSError:
            return None
        if not part:
            return None
        chunks.extend(part)
    return bytes(chunks)


@dataclass
class OutputStats:
    bytes_received: int = 0
    frames_received: int = 0
    snapshots_received: int = 0
    tail: bytearray = field(default_factory=bytearray)


class NexClient:
    """Thread-safe Protocol 10/9 client with bounded output capture and condition-based waits."""

    def __init__(
        self,
        address: str,
        token: str,
        client_name: str = "soak-bench",
        *,
        max_tail_bytes: int = 256 * 1024,
        protocol: Optional[int] = None,
    ) -> None:
        host, port_s = address.rsplit(":", 1)
        self._send_lock = threading.Lock()
        self._cond = threading.Condition()
        self._next_id = 1
        self._closed = False
        self.read_error: Optional[str] = None
        self._max_tail = max_tail_bytes

        self.model: Optional[dict[str, Any]] = None
        self.replies: dict[int, dict[str, Any]] = {}
        self.pongs: dict[int, float] = {}
        self.exited: dict[int, int] = {}
        self.output: dict[int, OutputStats] = {}
        self.output_callbacks: dict[int, Callable[[bytes, float], None]] = {}
        self.state_history: dict[int, deque[tuple[float, str, str]]] = {}

        candidates = [protocol] if protocol is not None else [PROTOCOL_VERSION, LEGACY_PROTOCOL_9]
        last_reject = ""
        self._sock = None  # type: ignore[assignment]
        self.protocol = PROTOCOL_VERSION
        for proto in candidates:
            sock = socket.create_connection((host, int(port_s)), timeout=5.0)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            w = PostcardWriter()
            w.write_uvarint(0)  # ClientMsg::Hello
            w.write_uvarint(proto)
            w.write_str(token)
            w.write_str(client_name)
            sock.sendall(_frame(bytes(w.buf)))

            hdr = _recv_exact(sock, 4)
            if hdr is None:
                sock.close()
                raise RuntimeError("nexd closed connection during Hello")
            (length,) = struct.unpack("<I", hdr)
            body = _recv_exact(sock, length)
            if body is None:
                sock.close()
                raise RuntimeError("truncated Welcome frame")
            msg = decode_server_msg(body, proto)
            if msg["type"] == "Rejected":
                sock.close()
                last_reject = msg["reason"]
                if last_reject.startswith("Protocol ") and proto != candidates[-1]:
                    continue
                raise RuntimeError(f"nexd rejected client: {last_reject}")
            if msg["type"] != "Welcome":
                sock.close()
                raise RuntimeError(f"expected Welcome, got {msg['type']}")
            self._sock = sock
            self.protocol = proto
            self.client_id: int = msg["client"]
            self.server_info: dict[str, Any] = msg["info"]
            break
        else:
            raise RuntimeError(f"nexd rejected client: {last_reject}")

        # Handshake complete; reader thread blocks waiting for server frames without spurious 5s timeouts.
        self._sock.settimeout(None)

        self._reader = threading.Thread(
            target=self._read_loop, name=f"nex-client-in-{self.client_id}", daemon=True
        )
        self._reader.start()

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()
        try:
            self._sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self._sock.close()
        except OSError:
            pass
        self._reader.join(timeout=2.0)

    def __enter__(self) -> "NexClient":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def _send_raw(self, payload: bytes) -> None:
        with self._send_lock:
            self._sock.sendall(_frame(payload))

    def _read_loop(self) -> None:
        try:
            while True:
                hdr = _recv_exact(self._sock, 4)
                if hdr is None:
                    break
                (length,) = struct.unpack("<I", hdr)
                body = _recv_exact(self._sock, length)
                if body is None:
                    break
                now = time.monotonic()
                msg = decode_server_msg(body, self.protocol)
                mtype = msg["type"]
                cb = None
                cb_data = b""
                with self._cond:
                    if mtype == "Model":
                        self.model = msg["model"]
                        for p in self.model["panes"]:
                            pid = p["id"]
                            st = p["context"]["state"]
                            gen = p["context"]["generation"]
                            hist = self.state_history.setdefault(pid, deque(maxlen=64))
                            if not hist or hist[-1][1] != st or hist[-1][2] != gen:
                                hist.append((now, st, gen))
                    elif mtype == "Reply":
                        self.replies[msg["id"]] = msg["reply"]
                    elif mtype == "Pong":
                        self.pongs[msg["nonce"]] = now
                    elif mtype in ("Output", "Snapshot"):
                        pid = msg["pane"]
                        data = msg["data"]
                        os_obj = self.output.setdefault(pid, OutputStats())
                        os_obj.bytes_received += len(data)
                        if mtype == "Snapshot":
                            os_obj.snapshots_received += 1
                        else:
                            os_obj.frames_received += 1
                        os_obj.tail.extend(data)
                        if len(os_obj.tail) > self._max_tail:
                            del os_obj.tail[: len(os_obj.tail) - self._max_tail]
                        cb = self.output_callbacks.get(pid)
                        cb_data = data
                    elif mtype == "Event":
                        ev = msg["event"]
                        if ev["type"] == "Exited":
                            self.exited[msg["pane"]] = ev["code"]
                    self._cond.notify_all()
                if cb is not None:
                    cb(cb_data, now)
        except Exception as exc:
            self.read_error = f"{type(exc).__name__}: {exc}"
        finally:
            with self._cond:
                self._closed = True
                self._cond.notify_all()

    def request_async(self, op: str, **kwargs: Any) -> int:
        with self._cond:
            req_id = self._next_id
            self._next_id += 1
        w = PostcardWriter()
        w.write_uvarint(1)  # ClientMsg::Request
        w.write_uvarint(req_id)
        _write_request(w, op, kwargs)
        self._send_raw(bytes(w.buf))
        return req_id

    def wait_reply(self, req_id: int, timeout: float = 15.0) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        with self._cond:
            while req_id not in self.replies:
                if self._closed:
                    raise RuntimeError(f"connection closed while waiting for reply {req_id}")
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise TimeoutError(f"timed out waiting for reply {req_id}")
                self._cond.wait(timeout=rem)
            return self.replies.pop(req_id)

    def request(self, op: str, timeout: float = 15.0, **kwargs: Any) -> dict[str, Any]:
        req_id = self.request_async(op, **kwargs)
        return self.wait_reply(req_id, timeout=timeout)

    def attach(self, pane: int) -> None:
        w = PostcardWriter()
        w.write_uvarint(2)
        w.write_uvarint(pane)
        self._send_raw(bytes(w.buf))

    def detach(self, pane: int) -> None:
        w = PostcardWriter()
        w.write_uvarint(3)
        w.write_uvarint(pane)
        self._send_raw(bytes(w.buf))

    def send_input(self, pane: int, data: bytes | str) -> None:
        if isinstance(data, str):
            data = data.encode("utf-8")
        w = PostcardWriter()
        w.write_uvarint(4)
        w.write_uvarint(pane)
        w.write_bytes(data)
        self._send_raw(bytes(w.buf))

    def resize(self, pane: int, cols: int, rows: int) -> None:
        w = PostcardWriter()
        w.write_uvarint(5)
        w.write_uvarint(pane)
        w.write_uvarint(cols)
        w.write_uvarint(rows)
        self._send_raw(bytes(w.buf))

    def ping(self, nonce: int, timeout: float = 5.0) -> float:
        t0 = time.monotonic()
        w = PostcardWriter()
        w.write_uvarint(6)
        w.write_uvarint(nonce)
        self._send_raw(bytes(w.buf))
        deadline = t0 + timeout
        with self._cond:
            while nonce not in self.pongs:
                if self._closed:
                    raise RuntimeError("connection closed during ping")
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise TimeoutError("ping timeout")
                self._cond.wait(timeout=rem)
            t1 = self.pongs.pop(nonce)
        return (t1 - t0) * 1000.0

    def get_pane(self, pane: int) -> Optional[dict[str, Any]]:
        with self._cond:
            if not self.model:
                return None
            for p in self.model["panes"]:
                if p["id"] == pane:
                    return p
            return None

    def wait_pane(
        self,
        pane: int,
        predicate: Callable[[dict[str, Any]], bool],
        *,
        timeout: float = 20.0,
        fail_on_exit: bool = True,
    ) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        with self._cond:
            while True:
                if fail_on_exit and pane in self.exited:
                    raise RuntimeError(f"pane {pane} exited with code {self.exited[pane]}")
                if self.model:
                    for p in self.model["panes"]:
                        if p["id"] == pane and predicate(p):
                            return p
                if self._closed:
                    raise RuntimeError(
                        f"connection closed while waiting for pane {pane} (read_error={self.read_error!r})"
                    )
                rem = deadline - time.monotonic()
                if rem <= 0:
                    cur = None
                    if self.model:
                        for p in self.model["panes"]:
                            if p["id"] == pane:
                                cur = p
                    raise TimeoutError(f"timed out waiting for pane {pane} condition; last={cur}")
                self._cond.wait(timeout=rem)

    def wait_pane_removed(self, pane: int, timeout: float = 10.0) -> None:
        deadline = time.monotonic() + timeout
        with self._cond:
            while True:
                if self.model and not any(p["id"] == pane for p in self.model["panes"]):
                    return
                if self._closed:
                    return
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise TimeoutError(f"pane {pane} still present in model after {timeout}s")
                self._cond.wait(timeout=rem)

    def clear_output_tail(self, pane: int) -> None:
        with self._cond:
            os_obj = self.output.get(pane)
            if os_obj:
                os_obj.tail.clear()

    def wait_output(self, pane: int, marker: bytes | str, timeout: float = 15.0) -> float:
        """Wait until `marker` appears in `pane`'s output tail; returns monotonic arrival time."""
        if isinstance(marker, str):
            marker = marker.encode("utf-8")
        deadline = time.monotonic() + timeout
        with self._cond:
            while True:
                os_obj = self.output.get(pane)
                if os_obj and marker in os_obj.tail:
                    return time.monotonic()
                if pane in self.exited:
                    tail = bytes(os_obj.tail[-300:]) if os_obj else b""
                    raise RuntimeError(
                        f"pane {pane} exited ({self.exited[pane]}) before marker {marker!r}; tail={tail!r}"
                    )
                if self._closed:
                    raise RuntimeError("connection closed while waiting for output")
                rem = deadline - time.monotonic()
                if rem <= 0:
                    tail = bytes(os_obj.tail[-300:]) if os_obj else b""
                    raise TimeoutError(
                        f"timed out waiting for {marker!r} on pane {pane}; tail={tail!r}"
                    )
                self._cond.wait(timeout=rem)

    # High-level helpers
    def create_session(
        self,
        *,
        name: Optional[str] = None,
        cwd: Optional[str] = None,
        command: Optional[list[str]] = None,
    ) -> tuple[int, int, int]:
        rep = self.request("CreateSession", name=name, cwd=cwd, command=command)
        if rep["type"] != "Session":
            raise RuntimeError(f"CreateSession failed: {rep}")
        return rep["session"], rep["tab"], rep["pane"]

    def new_ssh_tab(self, session: int, host: str, after: Optional[int] = None) -> tuple[int, int]:
        rep = self.request("NewSshTab", session=session, after=after, host=host)
        if rep["type"] != "Tab":
            raise RuntimeError(f"NewSshTab failed: {rep}")
        return rep["tab"], rep["pane"]

    def split(self, pane: int, direction: str = "Right", cwd: Optional[str] = None) -> int:
        rep = self.request("Split", pane=pane, direction=direction, cwd=cwd)
        if rep["type"] != "Pane":
            raise RuntimeError(f"Split failed: {rep}")
        return rep["pane"]

    def split_local(self, pane: int, direction: str = "Down") -> int:
        rep = self.request("SplitLocal", pane=pane, direction=direction)
        if rep["type"] != "Pane":
            raise RuntimeError(f"SplitLocal failed: {rep}")
        return rep["pane"]

    def close_pane(self, pane: int) -> None:
        rep = self.request("ClosePane", pane=pane)
        if rep["type"] != "Ok":
            raise RuntimeError(f"ClosePane({pane}) failed: {rep}")

    def close_tab(self, tab: int) -> None:
        rep = self.request("CloseTab", tab=tab)
        if rep["type"] != "Ok":
            raise RuntimeError(f"CloseTab({tab}) failed: {rep}")

    def exec_pane(
        self,
        pane_info: dict[str, Any],
        argv: list[str],
        *,
        timeout_ms: int = 8000,
    ) -> dict[str, Any]:
        return self.request(
            "ExecPane",
            timeout=max(10.0, timeout_ms / 1000.0 + 4.0),
            pane=pane_info["id"],
            generation=pane_info["context"]["generation"],
            argv=argv,
            timeout_ms=timeout_ms,
        )


def resolve_nexd_bin(explicit: Optional[str] = None) -> Path:
    if explicit:
        p = Path(explicit)
        if p.is_file():
            return p
        raise FileNotFoundError(f"nexd binary not found: {explicit}")
    env_bin = os.environ.get("OMG_NEXD_BIN") or os.environ.get("NEX_SERVER_BIN")
    if env_bin and Path(env_bin).is_file():
        return Path(env_bin)
    target_dir = os.environ.get("CARGO_TARGET_DIR")
    if target_dir:
        for profile in ("debug", "release"):
            cand = Path(target_dir) / profile / "nexd"
            if cand.is_file():
                return cand
    # Resolve via worktree name under /home/chengjisheng/omg-dev/targets/<slot>
    repo_root = Path(__file__).resolve().parents[2]
    wt_name = repo_root.name
    for profile in ("debug", "release"):
        cand = Path("/home/chengjisheng/omg-dev/targets") / wt_name / profile / "nexd"
        if cand.is_file():
            return cand
    raise FileNotFoundError(
        "nexd binary not found; build it first with: omg-dev exec cargo build --manifest-path crates/nexd/Cargo.toml"
    )


class IsolatedNexd:
    """Starts an isolated `nexd` with fresh NEX_HOME/XDG_CONFIG_HOME and custom OMG_SSH_CONFIG."""

    def __init__(
        self,
        ssh_config: Path,
        *,
        nexd_bin: Optional[str] = None,
        runtime_dir: Path = DEFAULT_RUNTIME_DIR,
        shell: str = "/bin/sh",
        temp_root: Optional[Path] = None,
    ) -> None:
        self.nexd_bin = resolve_nexd_bin(nexd_bin)
        self.ssh_config = ssh_config.resolve()
        self.runtime_dir = runtime_dir.resolve()
        self.shell = shell
        self._owns_root = temp_root is None
        self.root = temp_root if temp_root is not None else Path(tempfile.mkdtemp(prefix="omg-bench-"))
        self.nex_home = self.root / "nex"
        self.xdg_config = self.root / "config"
        self.nex_home.mkdir(parents=True, exist_ok=True)
        self.xdg_config.mkdir(parents=True, exist_ok=True)

        self.proc: Optional[subprocess.Popen[bytes]] = None
        self.address: str = ""
        self.token: str = ""
        self.pid: int = 0
        self.stderr_log = self.root / "nexd.stderr.log"
        self._stderr_file = None

    def start(self) -> "IsolatedNexd":
        env = os.environ.copy()
        # Prevent Cargo-injected ghostty-vt-sys libs from overriding omgd's $ORIGIN/libghostty-vt.so.1.
        env.pop("LD_LIBRARY_PATH", None)
        env["NEX_HOME"] = str(self.nex_home)
        env["XDG_CONFIG_HOME"] = str(self.xdg_config)
        env["NEX_REX_LISTEN"] = "none"
        env["OMG_SSH_CONFIG"] = str(self.ssh_config)
        env["OMG_RUNTIME_DIR"] = str(self.runtime_dir)
        env["TERM"] = "xterm-256color"

        self._stderr_file = open(self.stderr_log, "wb")
        self.proc = subprocess.Popen(
            [str(self.nexd_bin), "--no-session", "--shell", self.shell],
            env=env,
            cwd=str(self.root),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=self._stderr_file,
            start_new_session=True,
        )
        self.pid = self.proc.pid
        ep_path = self.nex_home / "server.json"
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                err = self.stderr_log.read_text(encoding="utf-8", errors="replace")
                raise RuntimeError(f"nexd exited early ({self.proc.returncode}): {err}")
            if ep_path.is_file():
                try:
                    ep = json.loads(ep_path.read_text(encoding="utf-8"))
                    self.address = ep["address"]
                    self.token = ep["token"]
                    return self
                except (OSError, json.JSONDecodeError, KeyError):
                    pass
            time.sleep(0.03)
        raise TimeoutError(f"nexd did not write {ep_path} within 10s")

    def connect(self, client_name: str = "soak-bench", **kwargs: Any) -> NexClient:
        return NexClient(self.address, self.token, client_name=client_name, **kwargs)

    def stop(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            try:
                with self.connect("stopper") as c:
                    c.request("StopServer", timeout=3.0)
            except Exception:
                pass
            try:
                self.proc.wait(timeout=4.0)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(os.getpgid(self.proc.pid), signal.SIGTERM)
                except OSError:
                    self.proc.terminate()
                try:
                    self.proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(os.getpgid(self.proc.pid), signal.SIGKILL)
                    except OSError:
                        self.proc.kill()
                    self.proc.wait(timeout=2.0)
        if self._stderr_file is not None:
            try:
                self._stderr_file.close()
            except OSError:
                pass
            self._stderr_file = None
        if self._owns_root:
            shutil.rmtree(self.root, ignore_errors=True)

    def __enter__(self) -> "IsolatedNexd":
        return self.start()

    def __exit__(self, *exc) -> None:
        self.stop()
