#!/usr/bin/env python3
"""End-to-end verification of `nexd omg-ssh` over real OpenSSH to `omg-ssh-target`."""
import os
import pty
import select
import subprocess
import sys
import time


def main() -> int:
    nexd = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("OMG_NEXD_BIN", "")
    host = sys.argv[2] if len(sys.argv) > 2 else os.environ.get("OMG_SSH_TEST_HOST", "omg-ssh-test")
    if not nexd or not os.path.isfile(nexd):
        print(f"ERROR: nexd binary not found: {nexd!r}", file=sys.stderr)
        return 2

    env = os.environ.copy()
    # Prevent Cargo-injected ghostty-vt-sys lib dirs from overriding omgd $ORIGIN/libghostty-vt.so.1.
    env.pop("LD_LIBRARY_PATH", None)
    env.setdefault("OMG_RUNTIME_DIR", "/home/chengjisheng/omg-dev/runtime/session-runtime")
    env["TERM"] = "xterm-256color"

    master, slave = pty.openpty()
    proc = subprocess.Popen(
        [nexd, "omg-ssh", host],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        close_fds=True,
    )
    os.close(slave)

    buf = bytearray()
    t0 = time.time()
    deadline = t0 + 25.0
    sent_cmd = False
    marker = f"OMG_SSH_E2E_{os.getpid()}"

    def drain_once(timeout: float) -> bool:
        r, _, _ = select.select([master], [], [], timeout)
        if not r:
            return False
        try:
            chunk = os.read(master, 8192)
            if chunk:
                buf.extend(chunk)
                return True
        except OSError:
            return False
        return False

    while time.time() < deadline:
        drain_once(0.2)
        text = buf.decode("utf-8", errors="replace")
        if not sent_cmd and (time.time() - t0 > 2.0 or "$" in text or "omgtest@" in text):
            cmd = f"echo {marker}; hostname; whoami; git -C ~/repos/demo-repo rev-parse --abbrev-ref HEAD; exit 0\r"
            os.write(master, cmd.encode("utf-8"))
            sent_cmd = True
        if marker in text and "omg-ssh-target" in text and "omgtest" in text and "main" in text:
            break
        if proc.poll() is not None:
            while drain_once(0.1):
                pass
            break

    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.terminate()
        proc.wait(timeout=5)
    os.close(master)

    text = buf.decode("utf-8", errors="replace")
    elapsed = time.time() - t0
    ok = (
        marker in text
        and "omg-ssh-target" in text
        and "omgtest" in text
        and proc.returncode == 0
    )
    print(f"omgd-ssh-e2e: host={host} ok={ok} exit={proc.returncode} elapsed={elapsed:.2f}s")
    if not ok:
        print("--- captured PTY tail ---", file=sys.stderr)
        print(text[-2000:], file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
