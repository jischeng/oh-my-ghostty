#!/usr/bin/env python3
"""Run the Nex integration test through a real, disposable loopback OpenSSH server.

No existing SSH config, keys, known_hosts, omgd state, port or user session is
used. A TCP proxy drops the encrypted connections without killing the remote PTYs.
"""
import argparse
from contextlib import contextmanager
import getpass
import os
from pathlib import Path
import select
import shutil
import socket
import socketserver
import subprocess
import tempfile
import threading
import time

ROOT = Path(__file__).resolve().parents[1]


@contextmanager
def service(argv, **kwargs):
    child = subprocess.Popen(argv, **kwargs)
    try:
        yield child
    finally:
        child.terminate()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def wait_until(child, ready, timeout=8):
    until = time.monotonic() + timeout
    while child.poll() is None and time.monotonic() < until:
        if ready():
            return
        time.sleep(.03)
    raise RuntimeError(f"service failed to start: {child.args[0]}")


@contextmanager
def network(home, port):
    class Connection(socketserver.BaseRequestHandler):
        def handle(self):
            def offline():
                return (home / "cut").exists() and not (home / "resume").exists()

            if offline():
                return
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=3) as upstream:
                    peers = {self.request: upstream, upstream: self.request}
                    while not offline():
                        readable, _, _ = select.select(list(peers), [], [], .025)
                        for peer in readable:
                            data = peer.recv(65536)
                            if not data:
                                return
                            peers[peer].sendall(data)
            except (OSError, TimeoutError):
                return

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Connection) as server:
        server.daemon_threads = True
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield server.server_address[1]
        finally:
            server.shutdown()
            worker.join()


def setup_sshd(keys, home, port, proxy_port, user):
    for key in ("server", "client"):
        subprocess.run(["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", keys / key], check=True)
    (home / "fixture_known_hosts").write_text(f"[127.0.0.1]:{proxy_port} " + (keys / "server.pub").read_text())
    (keys / "sshd_config").write_text(f"""Port {port}
ListenAddress 127.0.0.1
HostKey {keys}/server
PidFile {keys}/sshd.pid
AuthorizedKeysFile {keys}/client.pub
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
AllowUsers {getpass.getuser()}
DisableForwarding yes
PermitTTY no
UsePAM no
ForceCommand {home}/remote
""")
    # The server always starts in a throwaway home. Invoke the unchanged
    # production SSH bootstrap, including its revision check and omgd bridge.
    launcher = home / "remote"
    launcher.write_text(f'''#!/bin/sh
export HOME={home} SHELL=/bin/sh
cd "$HOME" || exit 1
exec /bin/sh -c "$SSH_ORIGINAL_COMMAND"
''')
    launcher.chmod(0o700)
    (keys / "config").write_text(f"""Host nex-test
    HostName 127.0.0.1
    Port {proxy_port}
    User {user}
    IdentityFile {keys}/client
    IdentitiesOnly yes
    IdentityAgent none
    UserKnownHostsFile {home}/fixture_known_hosts
    GlobalKnownHostsFile /dev/null
    StrictHostKeyChecking yes
    PreferredAuthentications publickey
    ConnectTimeout 3
    ControlMaster no
""")


@contextmanager
def linux_target(image, bundle, keys, home, port, revision, x86_sysroot):
    """Use an ephemeral Debian instance. Only the binaries and test host
    keys are copied into it, never the client private key or the Mac's home."""
    payload = keys / "payload"
    arch = "linux-x86_64" if x86_sysroot else "linux-aarch64"
    shutil.copytree(bundle / arch, payload)
    shutil.copyfile(keys / "server", payload / "server")
    shutil.copyfile(keys / "client.pub", payload / "authorized_keys")
    (payload / "sshd_config").write_text("""Port 2222
HostKey /etc/ssh/nex_host
PidFile /run/nex-test.pid
AuthorizedKeysFile /etc/ssh/nex_authorized_keys
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowUsers nexssh
PermitTTY no
DisableForwarding yes
""")
    script = r'''set -eu
if test -d /nex-x86-sysroot; then
  cp -a /nex-x86-sysroot/lib/x86_64-linux-gnu /lib/
  mkdir -p /lib64
  ln -s /lib/x86_64-linux-gnu/ld-linux-x86-64.so.2 /lib64/ld-linux-x86-64.so.2
fi
home=$1
version=$home/.local/share/oh-my-ghostty/session-runtime/versions/$2
state=$home/.omg/run/test
useradd -d "$home" -s /bin/sh -p '*' nexssh
mkdir -p /run/sshd "$version" "$state"
install -m600 /payload/server /etc/ssh/nex_host
install -m644 /payload/authorized_keys /etc/ssh/nex_authorized_keys
cp /payload/omgd /payload/libghostty-vt.so.1 /payload/snapshot-revision "$version/"
printf '%s\n' "$2" > "$version/revision"
cp "$version/revision" "$version/verified"
echo test > "$version/remote-state-dir"
echo '{}' > "$state/policy.json"
chmod 700 "$home" "$state"
chown -R nexssh "$home"
cd "$home"
uname -srm
runuser -u nexssh -- env NEX_TEST_SIDE=remote "$version/omgd" host-remote "$state" -- /bin/sh -i &
i=0
while ! test -S "$state/host.sock"; do
  i=$((i+1))
  test "$i" -lt 100 || exit 1
  sleep .1
done
exec /usr/sbin/sshd -D -e -f /payload/sshd_config
'''
    name = "omg-ssh-" + home.name
    # Apple container assigns a private address to the guest. The proxy
    # connects via a loopback-only port, with the same host key pinning.
    args = ["container", "run", "--rm", "--name", name, "--progress", "none",
            "--publish", f"127.0.0.1:{port}:2222",
            "--mount", f"type=bind,source={payload},target=/payload,readonly",
            "--entrypoint", "/bin/sh", image, "-c", script, "test", str(home.resolve()), revision]
    if x86_sysroot:
        args[2:2] = ["--rosetta", "--mount", f"type=bind,source={x86_sysroot.resolve()},target=/nex-x86-sysroot,readonly"]
    with service(args) as child:
        def listening():
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=.3) as conn:
                    return conn.recv(128).startswith(b"SSH-")
            except OSError:
                return False
        try:
            wait_until(child, listening, timeout=60)
            yield
        finally:
            if child.poll() is None:
                subprocess.run(["container", "stop", "-t", "2", name], timeout=15, check=True)


@contextmanager
def mac_target(bundle, keys, home, revision):
    version = home / ".local/share/oh-my-ghostty/session-runtime/versions" / revision
    version.mkdir(parents=True)
    for path in bundle.iterdir():
        if path.is_file() and (path.name in ("omgd", "revision", "snapshot-revision") or path.name.startswith("libghostty-vt.")):
            shutil.copy2(path, version / path.name)
    (version / "verified").write_text(revision + "\n")
    (version / "remote-state-dir").write_text("test\n")
    state = home / ".omg/run/test"
    state.mkdir(parents=True, mode=0o700)
    (state / "policy.json").write_text("{}")
    host_env = dict(HOME=str(home), PATH="/usr/bin:/bin:/usr/sbin:/sbin", SHELL="/bin/sh",
                    USER=getpass.getuser(), NEX_TEST_SIDE="remote", LANG="en_US.UTF-8")
    with service(["/usr/sbin/sshd", "-D", "-e", "-f", keys / "sshd_config"]) as sshd, \
         service([version / "omgd", "host-remote", state, "--", "/bin/sh", "-i"], cwd=home, env=host_env) as host:
        wait_until(sshd, (keys / "sshd.pid").is_file)
        wait_until(host, (state / "host.sock").is_socket)
        yield


def exercise(bundle, keys, home, ui_server, appkit, linux_image, x86_sysroot, git_inspector):
    revision = (bundle / "revision").read_text().strip()
    if not revision or any(c not in "0123456789abcdef" for c in revision):
        raise ValueError("invalid bundle revision")
    with socket.socket() as lease:
        lease.bind(("127.0.0.1", 0))
        port = lease.getsockname()[1]
    with network(home, port) as proxy_port:
        setup_sshd(keys, home, port, proxy_port, "nexssh" if linux_image else getpass.getuser())
        target = (linux_target(linux_image, bundle, keys, home, port, revision, x86_sysroot) if linux_image else
                  mac_target(bundle, keys, home, revision))
        with target:
            cfg = str(keys / "config")
            remote_home = subprocess.check_output(["/usr/bin/ssh", "-F", cfg, "nex-test", 'printf %s "$HOME"'], timeout=10)
            assert Path(os.fsdecode(remote_home)).resolve() == home.resolve()
            env = dict(os.environ, OMG_TEST_HOME=str(home.resolve()), OMG_SSH_CONFIG=cfg,
                       OMG_RUNTIME_DIR=str(bundle), NEX_TEST_SIDE="local", NEX_HOME=str(home / "nex"),
                       OMG_TEST_GIT="0" if linux_image else "1",
                       NEX_REX_LISTEN="none", XDG_CONFIG_HOME=str(home / "config"))
            if ui_server:
                run_ui(ui_server.resolve(), env, home, bundle, appkit, git_inspector)
                return
            subprocess.run(["cargo", "test", "--locked", "--manifest-path", "crates/nexd/Cargo.toml",
                            "--test", "omg_real_ssh", "--", "--ignored", "--exact",
                            "real_ssh_split_exec_and_recover", "--nocapture"],
                           cwd=ROOT, env=env, timeout=240, check=True)


def run_ui(server, env, home, bundle, appkit, git_inspector):
    env.update(NEX_NO_DAEMON="1", NEX_SERVER_BIN=str(server))
    # A packaged server has to discover its sibling resources on its own.
    if (server.parent.parent / "Resources/session-runtime").resolve() == bundle:
        env.pop("OMG_RUNTIME_DIR")
    with service([server, "--shell", "/bin/sh"], env=env, cwd=home) as daemon:
        wait_until(daemon, (home / "nex/server.json").is_file)
        try:
            # Keep this host-specific case out of automatic nsh test discovery.
            target = ["--target", "macos"] if appkit else []
            with tempfile.TemporaryDirectory(dir=ROOT / "tests", prefix="nex-ssh-") as temp:
                test = Path(temp) / "remote.test.tsx"
                suite = "tests/git/remote.tsx" if git_inspector else "tests/ssh/remote.tsx"
                shutil.copyfile(ROOT / suite, test)
                subprocess.run(["nsh", "test", test, *target], check=True, cwd=ROOT, env=env, timeout=600)
        finally:
            subprocess.run([server, "--stop"], cwd=home, env=env, timeout=10, check=True)
            daemon.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--x86-sysroot", type=Path, help="exercise x86_64 omgd via Rosetta using a Debian amd64 libc6/libgcc-s1 sysroot")
    parser.add_argument("--linux-image", help="Apple container ARM64 Debian image with openssh-server, runuser and useradd")
    parser.add_argument("--ui-server", type=Path, help="run the NSH palette test against this nexd instead")
    parser.add_argument("--appkit", action="store_true", help="use a real NSH macOS development window")
    parser.add_argument("--git-inspector", action="store_true", help="exercise Git over the macOS loopback SSH fixture")
    args = parser.parse_args()
    if args.git_inspector and (not args.ui_server or args.linux_image):
        parser.error("--git-inspector requires --ui-server and the macOS loopback host")
    if args.x86_sysroot and not args.linux_image:
        parser.error("--x86-sysroot requires --linux-image")
    if args.appkit and not args.ui_server:
        parser.error("--appkit requires --ui-server")
    if os.geteuid() == 0:
        raise SystemExit("Run as an unprivileged user, never as root.")
    # StrictModes requires an authorized_keys path below the user's private
    # home. The runtime uses a short path for sockaddr_un.
    with tempfile.TemporaryDirectory(dir=Path.home(), prefix=".nex-ssh-") as keys, \
         tempfile.TemporaryDirectory(dir="/tmp", prefix="nxt-") as home:
        exercise(args.bundle.resolve(), Path(keys), Path(home), args.ui_server, args.appkit, args.linux_image, args.x86_sysroot, args.git_inspector)


if __name__ == "__main__":
    main()
