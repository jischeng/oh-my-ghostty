"""Run via omg-dev exec python3 -B scripts/cloud/test-recovery.py.

Only the two nexd processes owned by this test are restarted. No shared
container, runtime, SSH connection or developer session is stopped.
"""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "remote-reliability"))
from metrics import cleanup_remote_sessions
from nex_client import IsolatedNexd


def main():
    if not Path("/.dockerenv").exists() or Path.home() != Path("/home/chengjisheng/omg-dev/home"):
        raise RuntimeError("requires omg-dev-ubuntu24")
    (Path(".nsh") / "recovery").mkdir(exist_ok=True)
    cfg = Path(os.environ.get("OMG_SSH_CONFIG", Path.home() / ".ssh/config"))
    runtime = Path(os.environ["OMG_RUNTIME_DIR"])
    with tempfile.TemporaryDirectory(prefix="omg-recovery-") as td:
        root = Path(td)
        os.environ.update(
            NEX_HOME=str(root / "nex"), XDG_CONFIG_HOME=str(root / "config"),
            NEX_NO_DAEMON="1", NEX_REX_LISTEN="none", SHELL="/usr/bin/zsh",
            LIBGL_ALWAYS_SOFTWARE="1", GSK_RENDERER="cairo", OMG_RECOVERY_TEST=td,
        )
        ids = set()
        daemon = IsolatedNexd(cfg, temp_root=root, runtime_dir=runtime)
        try:
            daemon.start()
            with daemon.connect("recovery-test") as c:
                sid, _, _ = c.create_session(name="Recovery test")
                _, pane = c.new_ssh_tab(sid, "omg-ssh-test")
                c.attach(pane)
                before = c.wait_pane(pane, lambda p: p["context"]["state"] == "Ready", timeout=20)
                route = before["context"]["location"]
                ids.add(route["session"])
                c.send_input(pane, "cd ~/repos/demo-repo && export OLD_SHELL=$$\r")
                c.wait_pane(pane, lambda p: p["cwd"].endswith("/repos/demo-repo"), timeout=10)
            with subprocess.Popen(["nsh", "test", "scripts/cloud/recovery.test.tsx",
                                   "--target", "linux", "--headless"]) as ui:
                restarted = False
                while ui.poll() is None:
                    if not restarted and (root / "restart").exists():
                        old_pid = daemon.pid
                        daemon.stop()
                        daemon.start()
                        print("Test daemon restart:", old_pid, "->", daemon.pid, flush=True)
                        assert old_pid != daemon.pid
                        restarted = True
                        with daemon.connect("verify-recovery") as c:
                            restored = c.wait_pane(pane, lambda p: p["context"]["state"] == "Ready", timeout=20)
                            assert restored["context"]["location"] == route
                            assert restored["context"]["generation"] != before["context"]["generation"]
                    time.sleep(0.1)
                if not restarted or ui.returncode:
                    raise RuntimeError("GTK recovery test failed")
        finally:
            daemon.stop()
            # The isolated-ssh launcher owns its temporary host and all of
            # that host's PTYs. Never look up those ids on the shared host.
            if not os.environ.get("OMG_TEST_REMOTE_DIR"):
                outcome = cleanup_remote_sessions(cfg, ids, direct_alias="omg-ssh-test")
                print("Test SSH cleanup:", outcome)
                assert not outcome["errors"]


if __name__ == "__main__":
    main()
