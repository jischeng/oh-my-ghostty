#!/usr/bin/python3
"""Private omgd host for one Cloud test run. See docs/CLOUD_DEVELOPMENT.md.

The staged runtime normally chooses a single per-revision state directory.
Parallel tests would all compete for the same 64 PTYs. Run the real host in a
temporary directory on omg-ssh-test, and route only this job's real SSH
connections there. The application and the installed binaries stay unchanged.
"""
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile

RUNTIME = Path("/home/chengjisheng/omg-dev/runtime/session-runtime")
ROOT = re.compile(r"/tmp/omg-lifecycle-[a-z0-9_]{8}")
TARGET = "omg-ssh-test"

# The SSH control connection owns this host. Closing stdin also releases it
# after a failed test. Do not signal a process found by name or by scanning
# the remote machine. The default login shell matches the Cloud fixture.
HOST = r"""
import json, os, subprocess, sys, tempfile, time
from pathlib import Path

exe = Path.home() / ".local/share/oh-my-ghostty/session-runtime/versions" / sys.argv[1] / "omgd"
with tempfile.TemporaryDirectory(prefix="omg-lifecycle-", dir="/tmp") as root:
    directory = Path(root)
    (directory / "policy.json").write_text(json.dumps({"host_idle_seconds": 3600}))
    if sys.argv[2] == "test-forge":
        os.environ["OMG_FORGE_REMOTE"] = root
        os.environ["PATH"] = root + "/bin:" + os.environ["PATH"]
    proc = subprocess.Popen([str(exe), "host", root, "--", "/bin/bash", "--posix", "-l"],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        for _ in range(200):
            if (directory / "host.sock").is_socket():
                break
            if proc.poll() is not None:
                raise SystemExit("private omgd exited before startup")
            time.sleep(.05)
        else:
            raise SystemExit("private omgd did not create its socket")
        print(root, flush=True)
        sys.stdin.readline()
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
"""


def launch_viewer(args: list[str]) -> None:
    """Use the same injectable transport as crates/nexd/tests/omg_ssh.rs."""
    if args[0] == "connect":
        source = Path(args[2])
        config = json.loads(source.read_text())
        if config["executable"] != "/usr/bin/ssh" or config["auto_install"]:
            raise SystemExit("unexpected SSH configuration")
        # Keep the original config for every other consumer of the handoff.
        config["executable"] = str(Path(sys.argv[0]).with_name("ssh"))
        private = source.with_name("test-connection.json")
        with private.open("x") as f:
            json.dump(config, f)
        args[2] = str(private)
    os.execv(RUNTIME / "omgd", ["omgd", *args])


def launch_ssh(args: list[str]) -> None:
    """Preserve the real SSH options, proxy, authentication and binary."""
    root = os.environ["OMG_TEST_REMOTE_DIR"]
    if not ROOT.fullmatch(root) or "bridge" not in args[-1] or "host.sock" not in args[-1]:
        raise SystemExit("unexpected omgd SSH request")
    command, count = re.subn(r"\$HOME/\.omg/run/[a-zA-Z0-9_$-]+", root, args[-1])
    if not count or ".omg/run/" in command:
        raise SystemExit("unknown omgd state path, refusing to use the shared host")
    args[-1] = command
    os.execv("/usr/bin/ssh", ["ssh", *args])


def run(command: list[str], remote: str) -> int:
    with tempfile.TemporaryDirectory(prefix="omg-cloud-bundle-") as tmp:
        bundle = Path(tmp)
        for path in RUNTIME.iterdir():
            if path.name != "omgd":
                (bundle / path.name).symlink_to(path)
        for name in ("omgd", "ssh"):
            (bundle / name).symlink_to(Path(__file__).resolve())
        # Simulate the unavailable-host case without DNS or external traffic.
        config = bundle / "config"
        config.write_text("Host nonexistent-omg-host-audit.invalid\n    ProxyCommand /usr/bin/false\n"
                          "Host *\n    Include ~/.ssh/config\n")
        config.chmod(0o600)
        env = dict(os.environ, OMG_TEST_RUNTIME_DIR=tmp, OMG_TEST_REMOTE_DIR=remote,
                   OMG_SSH_CONFIG=str(config))
        env.setdefault("RUST_TEST_THREADS", "2")
        return subprocess.call(["./scripts/cloud/omg-dev", *command], env=env)


def main(command: list[str]) -> int:
    if not Path("/.dockerenv").exists() or Path.home() != Path("/home/chengjisheng/omg-dev/home"):
        raise SystemExit("run inside omg-dev-ubuntu24")
    fixture = command[0] if command else ""
    if command == ["test-forge"]:
        command = ["exec", "bash", "scripts/cloud/test-forge.sh", "--ssh"]
    elif command == ["test-recovery"]:
        # Only named fixtures can use the exec path on a private SSH host.
        command = ["exec", "python3", "-B", "scripts/cloud/test-recovery.py"]
    elif command == ["test-file-links"]:
        command = ["exec", "bash", "scripts/cloud/test-file-links.sh"]
    elif not command or command[0] not in {"verify", "test-rust", "test-headless", "test-gui",
                                         "gui-smoke", "ssh-omgd-e2e"}:
        raise SystemExit("expected a verification or test command")
    revision = (RUNTIME / "revision").read_text().strip()
    if not re.fullmatch("[a-f0-9]{20}", revision):
        raise SystemExit("invalid staged runtime revision")
    ssh = ["/usr/bin/ssh", "-oBatchMode=yes", "-oConnectTimeout=5",
           "-oServerAliveInterval=5", "-oServerAliveCountMax=3", TARGET]
    with subprocess.Popen([*ssh, shlex.join(["python3", "-u", "-c", HOST, revision, fixture])],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as control:
        try:
            remote = control.stdout.readline().strip()
            if not ROOT.fullmatch(remote):
                raise SystemExit("private SSH test host could not start")
            print(f"Private omgd on {TARGET} in {remote}", flush=True)
            result = run(command, remote)
        finally:
            control.stdin.close()
            try:
                control.wait(timeout=12)
            except subprocess.TimeoutExpired:
                control.kill()
                control.wait()
                raise
        if control.returncode:
            raise SystemExit("private SSH test host disconnected")
    subprocess.run([*ssh, f"test ! -e {remote}"], check=True)
    return result


if __name__ == "__main__":
    entry = Path(sys.argv[0]).name
    if entry == "omgd":
        launch_viewer(sys.argv[1:])
    if entry == "ssh":
        launch_ssh(sys.argv[1:])
    sys.exit(main(sys.argv[1:]))
