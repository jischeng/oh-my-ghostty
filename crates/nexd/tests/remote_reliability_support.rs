//! Shared test infrastructure for OMG 1.0 remote runtime reliability audits.
//!
//! Strictly isolated:
//! - Binds a per-test local TCP fault-injecting proxy (`127.0.0.1:0` -> `omg-ssh-target:22`)
//!   so disconnects/blackholes/timeouts affect ONLY the current test's own connections.
//! - Uses temporary `NEX_HOME`, `XDG_CONFIG_HOME`, SSH config, and `known_hosts`.
//! - Tracks only its own remote session UUIDs / remote temp dirs / remote PIDs for cleanup,
//!   never touching sibling sessions, host `~/.ssh`, host `~/.omg`, or `omg-dev ssh-cut`.
#![cfg(unix)]
#![allow(dead_code)]

use nex_core::{
    client::{ClientEvent, Connection},
    emu::Emulator,
    proto::{
        ClientMsg, ConnectionState, Model, PaneEvent, PaneId, PaneInfo, PaneLocation, Reply,
        Request, ServerMsg, SplitDirection,
    },
    remote::Config as RemoteConfig,
    server::{self, ServerConfig, ServerHandle},
};
use serde_json::Value;
use std::{
    collections::HashSet,
    env, fs,
    io::{self, Read, Write},
    net::{Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering},
        mpsc::{Receiver, channel},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tempfile::TempDir;

pub const DEFAULT_RUNTIME_DIR: &str = "/home/chengjisheng/omg-dev/runtime/session-runtime";
pub const DEFAULT_SSH_KEY: &str = "/home/chengjisheng/omg-dev/ssh-test/id_ed25519";
pub const DEFAULT_KNOWN_HOSTS: &str = "/home/chengjisheng/omg-dev/ssh-test/known_hosts";
pub const UPSTREAM_HOST: &str = "omg-ssh-target";
pub const UPSTREAM_PORT: u16 = 22;
pub const SSH_USER: &str = "omgtest";

pub const MODE_PASS: u8 = 0;
pub const MODE_DROP_AND_REFUSE: u8 = 1;
pub const MODE_BLACKHOLE_BEFORE_BANNER: u8 = 2;
pub const MODE_BLACKHOLE_MID_SESSION: u8 = 3;

pub fn runtime_dir() -> PathBuf {
    env::var_os("OMG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.join("omgd").is_file())
        .unwrap_or_else(|| PathBuf::from(DEFAULT_RUNTIME_DIR))
}

pub fn runtime_revision() -> String {
    fs::read_to_string(runtime_dir().join("revision"))
        .expect("read staged omgd revision")
        .trim()
        .to_owned()
}

pub fn unique_suffix() -> String {
    static SEQ: AtomicUsize = AtomicUsize::new(1);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}-{}-{}", std::process::id(), nanos % 1_000_000_000, n)
}

pub fn ssh_target_available() -> bool {
    let key = Path::new(DEFAULT_SSH_KEY);
    let kh = Path::new(DEFAULT_KNOWN_HOSTS);
    let rt = runtime_dir();
    if !key.is_file() || !kh.is_file() || !rt.join("omgd").is_file() {
        return false;
    }
    let Ok(mut addrs) = (UPSTREAM_HOST, UPSTREAM_PORT).to_socket_addrs() else {
        return false;
    };
    let Some(addr) = addrs.next() else {
        return false;
    };
    TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_ok()
}

pub fn require_ssh_target() {
    assert!(
        ssh_target_available(),
        "isolated SSH target {UPSTREAM_HOST}:{UPSTREAM_PORT}, key {DEFAULT_SSH_KEY}, or runtime {} unavailable; run inside omg-dev container",
        runtime_dir().display()
    );
}

pub fn resolve_upstream() -> SocketAddr {
    (UPSTREAM_HOST, UPSTREAM_PORT)
        .to_socket_addrs()
        .expect("resolve omg-ssh-target:22")
        .next()
        .expect("at least one address for omg-ssh-target:22")
}

pub fn upstream_host_key_entry() -> String {
    let raw = fs::read_to_string(DEFAULT_KNOWN_HOSTS).expect("read ssh-test known_hosts");
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let _host = parts.next();
        if let (Some(key_type), Some(key_data)) = (parts.next(), parts.next()) {
            return format!("{key_type} {key_data}");
        }
    }
    panic!("no host key entry found in {DEFAULT_KNOWN_HOSTS}");
}

/// Per-test programmable TCP fault-injecting proxy (`127.0.0.1:<ephemeral>` -> `omg-ssh-target:22`).
/// Drops/blackholes ONLY this test's SSH connections without affecting any sibling test or agent.
pub struct FaultProxy {
    port: u16,
    mode: Arc<AtomicU8>,
    stop: Arc<AtomicBool>,
    accepted: Arc<AtomicUsize>,
    active_streams: Arc<Mutex<Vec<TcpStream>>>,
    accept_thread: Option<thread::JoinHandle<()>>,
}

impl FaultProxy {
    pub fn start(initial_mode: u8) -> Self {
        let upstream = resolve_upstream();
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind FaultProxy");
        let port = listener.local_addr().unwrap().port();
        listener
            .set_nonblocking(true)
            .expect("nonblocking FaultProxy listener");

        let mode = Arc::new(AtomicU8::new(initial_mode));
        let stop = Arc::new(AtomicBool::new(false));
        let accepted = Arc::new(AtomicUsize::new(0));
        let active_streams = Arc::new(Mutex::new(Vec::<TcpStream>::new()));

        let t_mode = mode.clone();
        let t_stop = stop.clone();
        let t_accepted = accepted.clone();
        let t_streams = active_streams.clone();

        let accept_thread = thread::Builder::new()
            .name(format!("fault-proxy-{port}"))
            .spawn(move || {
                while !t_stop.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((client, _)) => {
                            t_accepted.fetch_add(1, Ordering::Relaxed);
                            let m = t_mode.load(Ordering::Acquire);
                            if m == MODE_DROP_AND_REFUSE {
                                let _ = client.shutdown(Shutdown::Both);
                                drop(client);
                                continue;
                            }
                            let c_mode = t_mode.clone();
                            let c_stop = t_stop.clone();
                            let c_streams = t_streams.clone();
                            let _ = thread::Builder::new()
                                .name(format!("fault-proxy-conn-{port}"))
                                .spawn(move || {
                                    handle_proxy_conn(client, upstream, c_mode, c_stop, c_streams);
                                });
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(10));
                        }
                        Err(_) => break,
                    }
                }
            })
            .expect("spawn FaultProxy thread");

        Self {
            port,
            mode,
            stop,
            accepted,
            active_streams,
            accept_thread: Some(accept_thread),
        }
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn accepted_count(&self) -> usize {
        self.accepted.load(Ordering::Relaxed)
    }

    pub fn set_mode(&self, new_mode: u8) {
        self.mode.store(new_mode, Ordering::Release);
        if new_mode == MODE_DROP_AND_REFUSE {
            self.kill_active_connections();
        }
    }

    pub fn drop_and_refuse(&self) {
        self.set_mode(MODE_DROP_AND_REFUSE);
    }

    pub fn resume_pass(&self) {
        self.set_mode(MODE_PASS);
    }

    pub fn blackhole_mid_session(&self) {
        self.set_mode(MODE_BLACKHOLE_MID_SESSION);
    }

    pub fn blackhole_before_banner(&self) {
        self.set_mode(MODE_BLACKHOLE_BEFORE_BANNER);
        self.kill_active_connections();
    }

    pub fn kill_active_connections(&self) {
        let streams: Vec<TcpStream> = {
            let mut guard = self.active_streams.lock().unwrap();
            std::mem::take(&mut *guard)
        };
        for s in streams {
            let _ = s.shutdown(Shutdown::Both);
        }
    }
}

impl Drop for FaultProxy {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.mode.store(MODE_DROP_AND_REFUSE, Ordering::Release);
        self.kill_active_connections();
        if let Some(handle) = self.accept_thread.take() {
            let _ = handle.join();
        }
    }
}

fn handle_proxy_conn(
    client: TcpStream,
    upstream_addr: SocketAddr,
    mode: Arc<AtomicU8>,
    stop: Arc<AtomicBool>,
    active_streams: Arc<Mutex<Vec<TcpStream>>>,
) {
    let _ = client.set_nodelay(true);
    let _ = client.set_nonblocking(false);
    if let Ok(dup) = client.try_clone() {
        active_streams.lock().unwrap().push(dup);
    }

    let initial = mode.load(Ordering::Acquire);
    if initial == MODE_BLACKHOLE_BEFORE_BANNER {
        // Hold the accepted TCP socket open without sending any SSH banner bytes.
        while !stop.load(Ordering::Acquire) && mode.load(Ordering::Acquire) == MODE_BLACKHOLE_BEFORE_BANNER {
            thread::sleep(Duration::from_millis(20));
        }
        let _ = client.shutdown(Shutdown::Both);
        return;
    }
    if initial == MODE_BLACKHOLE_MID_SESSION {
        while !stop.load(Ordering::Acquire) && mode.load(Ordering::Acquire) == MODE_BLACKHOLE_MID_SESSION {
            thread::sleep(Duration::from_millis(20));
        }
        if stop.load(Ordering::Acquire) || mode.load(Ordering::Acquire) != MODE_PASS {
            let _ = client.shutdown(Shutdown::Both);
            return;
        }
    }
    if initial == MODE_DROP_AND_REFUSE {
        let _ = client.shutdown(Shutdown::Both);
        return;
    }

    let Ok(upstream) = TcpStream::connect_timeout(&upstream_addr, Duration::from_secs(3)) else {
        let _ = client.shutdown(Shutdown::Both);
        return;
    };
    let _ = upstream.set_nodelay(true);
    if let Ok(dup) = upstream.try_clone() {
        active_streams.lock().unwrap().push(dup);
    }

    let Ok(c_read) = client.try_clone() else {
        let _ = client.shutdown(Shutdown::Both);
        let _ = upstream.shutdown(Shutdown::Both);
        return;
    };
    let Ok(u_write) = upstream.try_clone() else {
        let _ = client.shutdown(Shutdown::Both);
        let _ = upstream.shutdown(Shutdown::Both);
        return;
    };

    let m1 = mode.clone();
    let s1 = stop.clone();
    let t1 = thread::spawn(move || pump(c_read, u_write, m1, s1));
    pump(upstream, client, mode, stop);
    let _ = t1.join();
}

fn pump(mut src: TcpStream, mut dst: TcpStream, mode: Arc<AtomicU8>, stop: Arc<AtomicBool>) {
    let _ = src.set_read_timeout(Some(Duration::from_millis(40)));
    let _ = dst.set_write_timeout(Some(Duration::from_secs(2)));
    let mut buf = [0u8; 32 * 1024];
    while !stop.load(Ordering::Acquire) {
        let m = mode.load(Ordering::Acquire);
        if m == MODE_DROP_AND_REFUSE || m == MODE_BLACKHOLE_BEFORE_BANNER {
            break;
        }
        if m == MODE_BLACKHOLE_MID_SESSION {
            // Silently hold sockets open without reading/forwarding bytes.
            thread::sleep(Duration::from_millis(25));
            continue;
        }
        match src.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if mode.load(Ordering::Acquire) == MODE_DROP_AND_REFUSE {
                    break;
                }
                if dst.write_all(&buf[..n]).is_err() {
                    break;
                }
            }
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock
                    || e.kind() == io::ErrorKind::TimedOut
                    || e.kind() == io::ErrorKind::Interrupted =>
            {
                continue;
            }
            Err(_) => break,
        }
    }
    let _ = src.shutdown(Shutdown::Both);
    let _ = dst.shutdown(Shutdown::Both);
}

/// Per-test isolated SSH config and pinned `known_hosts` inside a temporary directory.
pub struct SshFixture {
    pub dir: TempDir,
    pub known_hosts: PathBuf,
    pub config: PathBuf,
    pub proxy_port: u16,
    valid_host_key: String,
}

impl SshFixture {
    pub fn new(alias: &str, proxy_port: u16) -> Self {
        Self::new_with_extra(alias, proxy_port, Path::new(DEFAULT_SSH_KEY), &[
            "ConnectTimeout 3",
            "ServerAliveInterval 2",
            "ServerAliveCountMax 2",
        ])
    }

    pub fn new_with_extra(
        alias: &str,
        proxy_port: u16,
        identity_file: &Path,
        extra_options: &[&str],
    ) -> Self {
        let dir = tempfile::Builder::new()
            .prefix("omg-rel-ssh-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in("/tmp")
            .expect("create temp ssh dir");
        let known_hosts = dir.path().join("known_hosts");
        let config = dir.path().join("config");
        let valid_host_key = upstream_host_key_entry();

        let me = Self {
            dir,
            known_hosts,
            config,
            proxy_port,
            valid_host_key,
        };
        me.restore_valid_known_hosts();
        me.write_config(alias, identity_file, extra_options);
        me
    }

    pub fn write_config(&self, alias: &str, identity_file: &Path, extra_options: &[&str]) {
        let mut content = format!(
            "Host {alias}\n\
             \tHostName 127.0.0.1\n\
             \tPort {port}\n\
             \tUser {SSH_USER}\n\
             \tIdentityFile {key}\n\
             \tIdentitiesOnly yes\n\
             \tIdentityAgent none\n\
             \tStrictHostKeyChecking yes\n\
             \tUserKnownHostsFile {kh}\n\
             \tGlobalKnownHostsFile /dev/null\n\
             \tPreferredAuthentications publickey\n\
             \tPasswordAuthentication no\n\
             \tKbdInteractiveAuthentication no\n\
             \tControlMaster no\n",
            port = self.proxy_port,
            key = identity_file.display(),
            kh = self.known_hosts.display(),
        );
        for opt in extra_options {
            content.push('\t');
            content.push_str(opt);
            content.push('\n');
        }
        fs::write(&self.config, content).expect("write temp ssh config");
        fs::set_permissions(&self.config, fs::Permissions::from_mode(0o600)).unwrap();
    }

    pub fn restore_valid_known_hosts(&self) {
        let line = format!("[127.0.0.1]:{} {}\n", self.proxy_port, self.valid_host_key);
        fs::write(&self.known_hosts, line).expect("write valid temp known_hosts");
        fs::set_permissions(&self.known_hosts, fs::Permissions::from_mode(0o600)).unwrap();
    }

    pub fn write_empty_known_hosts(&self) {
        fs::write(&self.known_hosts, "").expect("write empty temp known_hosts");
        fs::set_permissions(&self.known_hosts, fs::Permissions::from_mode(0o600)).unwrap();
    }

    pub fn write_mismatched_known_hosts(&self) {
        let dummy = self.dir.path().join(format!("dummy_host_{}", unique_suffix()));
        let status = Command::new("/usr/bin/ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-f"])
            .arg(&dummy)
            .status()
            .expect("run ssh-keygen for dummy host key");
        assert!(status.success(), "ssh-keygen failed");
        let pub_text = fs::read_to_string(dummy.with_extension("pub")).unwrap();
        let mut parts = pub_text.split_whitespace();
        let kt = parts.next().unwrap();
        let kd = parts.next().unwrap();
        let line = format!("[127.0.0.1]:{} {kt} {kd}\n", self.proxy_port);
        fs::write(&self.known_hosts, line).expect("write mismatched temp known_hosts");
        fs::set_permissions(&self.known_hosts, fs::Permissions::from_mode(0o600)).unwrap();
    }

    pub fn generate_unauthorized_key(&self) -> PathBuf {
        let key = self.dir.path().join(format!("unauth_{}", unique_suffix()));
        let status = Command::new("/usr/bin/ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-f"])
            .arg(&key)
            .status()
            .expect("run ssh-keygen for unauthorized key");
        assert!(status.success(), "ssh-keygen failed");
        fs::set_permissions(&key, fs::Permissions::from_mode(0o600)).unwrap();
        key
    }
}

/// Out-of-band direct SSH control channel to `omg-ssh-target` (bypasses per-test FaultProxy)
/// for inspecting ONLY our test's sessions/PIDs and cleaning up ONLY our own resources on Drop.
pub struct RemoteCleanup {
    sessions: Mutex<Vec<String>>,
    remote_dirs: Mutex<Vec<String>>,
    remote_pids: Mutex<Vec<u32>>,
}

impl RemoteCleanup {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(Vec::new()),
            remote_dirs: Mutex::new(Vec::new()),
            remote_pids: Mutex::new(Vec::new()),
        }
    }

    pub fn track_session(&self, uuid: impl Into<String>) {
        let uuid = uuid.into();
        let mut guard = self.sessions.lock().unwrap();
        if !guard.contains(&uuid) {
            guard.push(uuid);
        }
    }

    pub fn track_pane(&self, info: &PaneInfo) -> String {
        match &info.context.location {
            PaneLocation::Ssh { session, .. } => {
                self.track_session(session.clone());
                session.clone()
            }
            other => panic!("expected Ssh location, got {other:?}"),
        }
    }

    pub fn track_remote_dir(&self, path: impl Into<String>) {
        let path = path.into();
        assert!(
            path.starts_with("/tmp/omg-rel-"),
            "refusing to track non-temp remote dir: {path}"
        );
        self.remote_dirs.lock().unwrap().push(path);
    }

    pub fn track_remote_pid(&self, pid: u32) {
        self.remote_pids.lock().unwrap().push(pid);
    }

    /// `omgd close-local` needs the *local* relay socket that only nexd's private
    /// viewer directory holds (it fails with UnexpectedEof against the remote
    /// `host.sock`). So the out-of-band cleanup resolves each tracked UUID to
    /// its remote shell PID via `omgd list-local` and signals exactly that PID.
    /// Sessions of other agents are never matched because only our UUIDs are tracked.
    pub fn cleanup_now(&self) {
        let sessions: Vec<String> = std::mem::take(&mut *self.sessions.lock().unwrap());
        let dirs: Vec<String> = std::mem::take(&mut *self.remote_dirs.lock().unwrap());
        let mut pids: Vec<u32> = std::mem::take(&mut *self.remote_pids.lock().unwrap());

        if sessions.is_empty() && dirs.is_empty() && pids.is_empty() {
            return;
        }
        if !sessions.is_empty() {
            for entry in try_remote_list_sessions().unwrap_or_default() {
                let ours = entry["id"].as_str().is_some_and(|id| sessions.iter().any(|s| s == id));
                if ours
                    && entry["ended"].is_null()
                    && let Some(pid) = entry["pid"].as_u64()
                {
                    pids.push(pid as u32);
                }
            }
        }
        let mut script = String::new();
        if !pids.is_empty() {
            let list: Vec<String> = pids.iter().map(u32::to_string).collect();
            let list = list.join(" ");
            script.push_str(&format!(
                "for p in {list}; do kill -HUP $p >/dev/null 2>&1; done; sleep 0.3; for p in {list}; do kill -9 $p >/dev/null 2>&1; done\n"
            ));
        }
        for dir in &dirs {
            if dir.starts_with("/tmp/omg-rel-") && !dir.contains('\'') && !dir.contains("..") {
                script.push_str(&format!("rm -rf '{dir}' >/dev/null 2>&1 || true\n"));
            }
        }
        let _ = direct_remote_ssh(&script);
    }
}

impl Drop for RemoteCleanup {
    fn drop(&mut self) {
        self.cleanup_now();
    }
}

pub fn direct_remote_ssh(command: &str) -> Result<String, String> {
    let output = Command::new("/usr/bin/ssh")
        .args([
            "-n",
            "-T",
            "-F",
            "/dev/null",
            "-o",
            "BatchMode=yes",
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "IdentityAgent=none",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            &format!("UserKnownHostsFile={DEFAULT_KNOWN_HOSTS}"),
            "-o",
            "GlobalKnownHostsFile=/dev/null",
            "-o",
            "ConnectTimeout=5",
            "-i",
            DEFAULT_SSH_KEY,
            "-l",
            SSH_USER,
            UPSTREAM_HOST,
            command,
        ])
        .env_remove("LD_LIBRARY_PATH")
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("spawn direct ssh: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "direct ssh exited {:?}: stderr={}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub fn try_remote_list_sessions() -> Result<Vec<Value>, String> {
    let rev = runtime_revision();
    let socket = if let Ok(root) = env::var("OMG_TEST_REMOTE_DIR") {
        let suffix = root.strip_prefix("/tmp/omg-lifecycle-")
            .filter(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'))
            .ok_or("invalid isolated test directory")?;
        format!("/tmp/omg-lifecycle-{suffix}/host.sock")
    } else {
        "$(ls \"$HOME\"/.omg/run/*/host.sock 2>/dev/null | head -n 1)".to_owned()
    };
    let script = format!(
        "SOCK={socket}; \
         if [ -z \"$SOCK\" ]; then echo '[]'; exit 0; fi; \
         \"$HOME/.local/share/oh-my-ghostty/session-runtime/versions/{rev}/omgd\" list-local \"$SOCK\""
    );
    let out = direct_remote_ssh(&script)?;
    serde_json::from_str(out.trim()).map_err(|e| format!("parse list-local JSON ({e}): {out}"))
}

pub fn remote_list_sessions() -> Vec<Value> {
    try_remote_list_sessions().expect("list remote omgd sessions")
}

pub fn remote_session_record(uuid: &str) -> Option<Value> {
    remote_list_sessions()
        .into_iter()
        .find(|entry| entry["id"].as_str() == Some(uuid))
}

/// An accepted close can remain pending during the remote host's five
/// second termination grace period. A missing record is not proof of exit.
pub fn assert_remote_closed(uuid: &str) {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let rec = remote_session_record(uuid).expect("remote session record");
        if rec["ended"] == "explicit_close" && rec["pid"].is_null() {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "remote {uuid} still present: ended={} pid={}", rec["ended"], rec["pid"]
        );
        thread::sleep(Duration::from_millis(200));
    }
}

pub fn remote_pid_alive(pid: u32) -> bool {
    direct_remote_ssh(&format!("kill -0 {pid} 2>/dev/null && echo ALIVE || echo DEAD"))
        .map(|s| s.trim() == "ALIVE")
        .unwrap_or(false)
}

pub fn remote_kill_pid(pid: u32) {
    let _ = direct_remote_ssh(&format!("kill -9 {pid} 2>/dev/null || true"));
}

pub fn local_pid_alive(pid: u32) -> bool {
    Path::new(&format!("/proc/{pid}")).exists()
}

/// Wrapper around `ServerHandle` ensuring clean shutdown on Drop.
pub struct TestServer(pub ServerHandle);

impl Drop for TestServer {
    fn drop(&mut self) {
        self.0.shutdown();
    }
}

pub fn start_test_server(ssh_config: Option<PathBuf>) -> TestServer {
    start_test_server_with_bundle(Some(runtime_dir()), ssh_config)
}

pub fn start_test_server_with_bundle(
    bundle: Option<PathBuf>,
    ssh_config: Option<PathBuf>,
) -> TestServer {
    let config = ServerConfig {
        initial_session: false,
        publish_endpoint: false,
        shell: Some(vec!["/bin/sh".into()]),
        remote: RemoteConfig { bundle, ssh_config },
        ..Default::default()
    };
    TestServer(server::start(config).expect("start in-process nex server"))
}

pub struct ChildDaemon {
    pub child: Child,
    pub nex_home: PathBuf,
    pub xdg_config: PathBuf,
}

impl ChildDaemon {
    pub fn spawn(nex_home: PathBuf, xdg_config: PathBuf, ssh_config: &Path) -> Self {
        Self::spawn_bin(Path::new(env!("CARGO_BIN_EXE_nexd")), nex_home, xdg_config, ssh_config)
    }

    pub fn spawn_bin(bin: &Path, nex_home: PathBuf, xdg_config: PathBuf, ssh_config: &Path) -> Self {
        fs::create_dir_all(&nex_home).unwrap();
        fs::create_dir_all(&xdg_config).unwrap();
        let child = Command::new(bin)
            .args(["--no-session", "--shell", "/bin/sh"])
            .env("NEX_HOME", &nex_home)
            .env("XDG_CONFIG_HOME", &xdg_config)
            .env("NEX_REX_LISTEN", "none")
            .env("OMG_RUNTIME_DIR", runtime_dir())
            .env("OMG_SSH_CONFIG", ssh_config)
            .env_remove("LD_LIBRARY_PATH")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn nexd subprocess");
        let me = Self {
            child,
            nex_home,
            xdg_config,
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        let ep_file = me.nex_home.join("server.json");
        while !ep_file.is_file() {
            assert!(Instant::now() < deadline, "timed out waiting for nexd server.json");
            thread::sleep(Duration::from_millis(25));
        }
        me
    }

    pub fn endpoint(&self) -> (String, String, u32) {
        let raw = fs::read_to_string(self.nex_home.join("server.json")).expect("read server.json");
        let v: Value = serde_json::from_str(&raw).expect("parse server.json");
        (
            v["address"].as_str().unwrap().to_owned(),
            v["token"].as_str().unwrap().to_owned(),
            v["pid"].as_u64().unwrap() as u32,
        )
    }

    pub fn stop_gracefully(mut self) {
        if let Ok(raw) = fs::read_to_string(self.nex_home.join("server.json"))
            && let Ok(v) = serde_json::from_str::<Value>(&raw)
            && let (Some(addr), Some(tok)) = (v["address"].as_str(), v["token"].as_str())
            && let Ok(conn) = Connection::connect(addr, tok, "stopper", |_| {})
        {
            conn.request(Request::StopServer);
        }
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(30));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for ChildDaemon {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

pub fn connect_client(server: &TestServer) -> (Connection, Receiver<ServerMsg>) {
    connect_addr(server.0.address(), server.0.token())
}

pub fn connect_addr(address: &str, token: &str) -> (Connection, Receiver<ServerMsg>) {
    let (tx, rx) = channel();
    let conn = Connection::connect(address, token, "reliability-test", move |ev| {
        if let ClientEvent::Message(msg) = ev {
            let _ = tx.send(msg);
        }
    })
    .expect("connect to nex server");
    (conn, rx)
}

pub fn receive_timeout<T>(
    rx: &Receiver<ServerMsg>,
    timeout: Duration,
    label: &str,
    mut select: impl FnMut(ServerMsg) -> Option<T>,
) -> T {
    let deadline = Instant::now() + timeout;
    loop {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            panic!("timed out after {timeout:?} waiting for {label}");
        }
        let msg = rx
            .recv_timeout(rem)
            .unwrap_or_else(|e| panic!("channel error ({e}) waiting for {label}"));
        if let Some(val) = select(msg) {
            return val;
        }
    }
}

pub fn try_receive_timeout<T>(
    rx: &Receiver<ServerMsg>,
    timeout: Duration,
    mut select: impl FnMut(ServerMsg) -> Option<T>,
) -> Option<T> {
    let deadline = Instant::now() + timeout;
    loop {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            return None;
        }
        let Ok(msg) = rx.recv_timeout(rem) else {
            return None;
        };
        if let Some(val) = select(msg) {
            return Some(val);
        }
    }
}

pub fn request_reply(client: &Connection, rx: &Receiver<ServerMsg>, op: Request) -> Reply {
    let wanted = client.request(op);
    receive_timeout(rx, Duration::from_secs(20), "request reply", |m| match m {
        ServerMsg::Reply { id, reply } if id == wanted => Some(reply),
        _ => None,
    })
}

pub fn wait_model_where(
    rx: &Receiver<ServerMsg>,
    timeout: Duration,
    label: &str,
    mut pred: impl FnMut(&Model) -> bool,
) -> Model {
    receive_timeout(rx, timeout, label, |m| match m {
        ServerMsg::Model(model) if pred(&model) => Some(model),
        _ => None,
    })
}

pub fn wait_pane_state(
    rx: &Receiver<ServerMsg>,
    pane: PaneId,
    state: ConnectionState,
    timeout: Duration,
) -> PaneInfo {
    receive_timeout(
        rx,
        timeout,
        &format!("pane {pane} state {state:?}"),
        |m| match m {
            ServerMsg::Model(model) => {
                let p = model.pane(pane)?;
                if p.context.state == state
                    && (state != ConnectionState::Ready || !p.cwd.is_empty())
                {
                    Some(p.clone())
                } else {
                    None
                }
            }
            ServerMsg::Event {
                pane: id,
                event: PaneEvent::Exited { code },
            } if id == pane => panic!("pane {pane} exited ({code}) while waiting for {state:?}"),
            _ => None,
        },
    )
}

pub fn wait_pane_ready_cwd(
    rx: &Receiver<ServerMsg>,
    pane: PaneId,
    cwd: &str,
    timeout: Duration,
) -> PaneInfo {
    receive_timeout(
        rx,
        timeout,
        &format!("pane {pane} Ready cwd={cwd:?}"),
        |m| match m {
            ServerMsg::Model(model) => {
                let p = model.pane(pane)?;
                if p.context.state == ConnectionState::Ready && p.cwd == cwd {
                    Some(p.clone())
                } else {
                    None
                }
            }
            ServerMsg::Event {
                pane: id,
                event: PaneEvent::Exited { code },
            } if id == pane => {
                panic!("pane {pane} exited ({code}) while waiting for Ready cwd={cwd:?}")
            }
            _ => None,
        },
    )
}

pub fn send_line(client: &Connection, pane: PaneId, line: &str) {
    client.send(ClientMsg::Input {
        pane,
        data: format!("{line}\r").into_bytes(),
    });
}

pub fn exec_req(p: &PaneInfo, args: &[&str], timeout_ms: u32) -> Request {
    Request::ExecPane {
        pane: p.id,
        generation: p.context.generation.clone(),
        argv: args.iter().map(|s| (*s).to_owned()).collect(),
        timeout_ms,
    }
}

pub fn exec_stdout(
    client: &Connection,
    rx: &Receiver<ServerMsg>,
    p: &PaneInfo,
    args: &[&str],
) -> String {
    let reply = request_reply(client, rx, exec_req(p, args, 8000));
    match reply {
        Reply::Executed {
            code: 0,
            stdout,
            stderr,
        } => {
            assert!(
                stderr.is_empty(),
                "unexpected stderr for {args:?}: {}",
                String::from_utf8_lossy(&stderr)
            );
            String::from_utf8(stdout).unwrap().trim_end().to_owned()
        }
        other => panic!("ExecPane {args:?} failed: {other:?}"),
    }
}

pub fn split_req(pane: PaneId, direction: SplitDirection) -> Request {
    Request::Split {
        pane,
        direction,
        share: None,
        cwd: None,
    }
}

/// Watches pane snapshot + live output until `marker` appears on screen or scrollback.
pub fn watch_pane_text(
    rx: &Receiver<ServerMsg>,
    pane: PaneId,
    marker: &str,
    timeout: Duration,
) -> String {
    let mut screen = Emulator::new(80, 24, 2000);
    receive_timeout(rx, timeout, &format!("pane {pane} marker {marker:?}"), |m| {
        match m {
            ServerMsg::Snapshot { pane: p, data, .. } if p == pane => {
                screen = Emulator::from_snapshot(&data, 2000).unwrap();
            }
            ServerMsg::Output { pane: p, data } if p == pane => {
                screen.feed(&data);
            }
            ServerMsg::Event {
                pane: p,
                event: PaneEvent::Exited { code },
            } if p == pane => {
                panic!(
                    "pane {pane} exited ({code}) before seeing {marker:?}; screen={:?}",
                    screen.text()
                );
            }
            _ => {}
        }
        let text = screen.text();
        text.contains(marker).then_some(text)
    })
}

/// Fetches current full snapshot + scrollback text by attaching a fresh client briefly.
pub fn fetch_snapshot_text(address: &str, token: &str, pane: PaneId) -> String {
    let (conn, rx) = connect_addr(address, token);
    conn.send(ClientMsg::Attach { pane });
    receive_timeout(&rx, Duration::from_secs(10), "pane snapshot", |m| match m {
        ServerMsg::Snapshot { pane: p, data, .. } if p == pane => {
            let emu = Emulator::from_snapshot(&data, 10_000).unwrap();
            Some(emu.text())
        }
        _ => None,
    })
}

/// Reads a marker file on the pane's host via `ExecPane` until non-empty.
pub fn wait_marker_file(
    client: &Connection,
    rx: &Receiver<ServerMsg>,
    p: &PaneInfo,
    path: &str,
    timeout: Duration,
) -> String {
    let deadline = Instant::now() + timeout;
    loop {
        if let Reply::Executed {
            code: 0, stdout, ..
        } = request_reply(client, rx, exec_req(p, &["/bin/cat", path], 5000))
        {
            let text = String::from_utf8_lossy(&stdout).trim().to_owned();
            if !text.is_empty() {
                return text;
            }
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for marker file {path}"
        );
        thread::sleep(Duration::from_millis(50));
    }
}

/// Collects distinct generations observed for a pane from a stream of messages until predicate matches.
pub fn collect_generations(
    rx: &Receiver<ServerMsg>,
    pane: PaneId,
    seen: &mut HashSet<String>,
    timeout: Duration,
    mut done: impl FnMut(&PaneInfo) -> bool,
) -> PaneInfo {
    receive_timeout(rx, timeout, "pane generation transition", |m| match m {
        ServerMsg::Model(model) => {
            let p = model.pane(pane)?;
            if !p.context.generation.is_empty() {
                seen.insert(p.context.generation.clone());
            }
            done(p).then(|| p.clone())
        }
        _ => None,
    })
}
