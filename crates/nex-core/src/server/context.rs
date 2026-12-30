//! Pane routing and SSH attachment lifetime. Only server-created viewers can
//! represent a remote target. Ordinary ssh programs remain usable as terminals.
use super::submission::CheckedInput;
use super::*;
use std::sync::atomic::AtomicU64;

enum Packet {
    Raw(Vec<u8>),
    Checked(Box<CheckedInput>),
}

/// All writers (keyboard, paste, Rex, terminal replies) share this gate.
/// Even epochs are offline. Never drain an old queue into a new attachment.
#[derive(Clone)]
pub(super) struct PaneInput {
    tx: Sender<(u64, Packet)>,
    pending: Arc<AtomicBool>,
    epoch: Arc<AtomicU64>,
    restored_ready: Option<Arc<AtomicBool>>,
}

impl PaneInput {
    pub(super) fn start(
        id: PaneId, mut writer: Box<dyn Write + Send>, restored_ready: Option<Arc<AtomicBool>>,
    ) -> Result<Self, String> {
        let (tx, rx) = channel::<(u64, Packet)>();
        let epoch = Arc::new(AtomicU64::new(if restored_ready.is_some() { 2 } else { 1 }));
        let ready = restored_ready.clone();
        let active = epoch.clone();
        let pending = Arc::new(AtomicBool::new(false));
        let busy = pending.clone();
        thread::Builder::new()
            .name(format!("pane-{id}-in"))
            .spawn(move || {
                while let Ok((generation, packet)) = rx.recv() {
                    let current = || generation == active.load(Ordering::Acquire)
                        && ready.as_ref().is_none_or(|r| r.load(Ordering::Acquire));
                    match packet {
                        Packet::Raw(data) => {
                            for part in data.chunks(4096) {
                                if !current() {
                                    break;
                                }
                                if writer.write_all(part).is_err() {
                                    // Invalidate queued submissions before replying to them.
                                    active.store(0, Ordering::Release);
                                    break;
                                }
                            }
                            let _ = writer.flush();
                        }
                        Packet::Checked(job) => {
                            let result = job.write(writer.as_mut(), current);
                            busy.store(false, Ordering::Release);
                            job.reply(result);
                        }
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Self { tx, epoch, pending, restored_ready })
    }

    pub(super) fn epoch(&self) -> u64 {
        // The viewer normally permits typing at authentication and
        // Enter-to-recreate prompts. Automatic restores must reject both,
        // including Rex writes, terminal replies and already queued input.
        if self.restored_ready.as_ref().is_some_and(|r| !r.load(Ordering::Acquire)) {
            return 0;
        }
        self.epoch.load(Ordering::Acquire)
    }

    pub(super) fn send(&self, data: Vec<u8>) -> bool {
        self.send_at(self.epoch(), data)
    }

    pub(super) fn send_at(&self, epoch: u64, data: Vec<u8>) -> bool {
        epoch & 1 != 0 && epoch == self.epoch() && self.tx.send((epoch, Packet::Raw(data))).is_ok()
    }

    pub(super) fn submit(&self, job: CheckedInput) -> bool {
        let epoch = self.epoch();
        if epoch & 1 == 0 || self.pending.swap(true, Ordering::AcqRel) {
            return false;
        }
        if self
            .tx
            .send((epoch, Packet::Checked(Box::new(job))))
            .is_err()
        {
            self.pending.store(false, Ordering::Release);
            return false;
        }
        true
    }

    #[cfg(unix)]
    pub(super) fn transition(&self, enabled: bool) {
        // Epoch zero denotes a permanently failed PTY writer.
        let _ = self
            .epoch
            .try_update(Ordering::AcqRel, Ordering::Acquire, |old| {
                (old != 0).then(|| (old + 2) & !1 | u64::from(enabled))
            });
    }
}

// OS evidence also works for shells with OSC 7 disabled. Prefer the local
// PTY leader to an arbitrary foreground subprocess (e.g. a compiler).
#[cfg(target_os = "macos")]
fn process_cwd(pid: u32) -> Option<String> {
    use std::mem::{MaybeUninit, size_of};
    let mut info = MaybeUninit::<libc::proc_vnodepathinfo>::zeroed();
    let size = size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
    // SAFETY: proc_pidinfo writes into the buffer of exactly this ABI type.
    // Read the fixed-size array only after a complete response.
    let info = unsafe {
        let count = libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDVNODEPATHINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        );
        if count != size {
            return None;
        }
        info.assume_init()
    };
    let path = info.pvi_cdir.vip_path.as_flattened();
    let end = path.iter().position(|&b| b == 0)?;
    let path = String::from_utf8(path[..end].iter().map(|&c| c as u8).collect()).ok()?;
    path.starts_with('/').then_some(path)
}

#[cfg(target_os = "linux")]
fn process_cwd(pid: u32) -> Option<String> {
    let path = std::fs::read_link(format!("/proc/{pid}/cwd")).ok()?;
    path.into_os_string().into_string().ok()
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn process_cwd(_pid: u32) -> Option<String> {
    None
}

fn unmanaged(program: &str) -> bool {
    matches!(
        program.trim_start_matches('-'),
        "ssh" | "ssh.exe" | "mosh" | "mosh-client" | "omgd" | "sftp"
    )
}

fn unmanaged_launch(program: &str, command: &[String]) -> bool {
    unmanaged(program) || (program == "nexd" && command.get(1).is_some_and(|s| s == "omg-ssh"))
}

pub(super) fn initial(program: &str, command: &[String]) -> PaneContext {
    if unmanaged_launch(program, command) {
        return PaneContext::unknown();
    }
    PaneContext {
        location: PaneLocation::Local,
        state: ConnectionState::Ready,
        generation: random_token(),
    }
}

/// Use the same OS path as subsequent foreground polls from the first
/// frame. A launch path such as /tmp on macOS can be a symlink, and
/// resolving it later would invalidate a still-current pane target.
pub(super) fn initial_cwd(context: &PaneContext, pid: Option<u32>, requested: &str) -> String {
    if !context.is_local() {
        return String::new();
    }
    pid.and_then(process_cwd).unwrap_or_else(|| requested.to_owned())
}

/// The local PTY master exposes its slave's termios. Shell line editors
/// also disable echo, but do so in noncanonical mode.
pub(super) fn local_input(
    master: &(dyn MasterPty + Send),
    context: &PaneContext,
) -> (Option<bool>, Option<u32>) {
    #[cfg(unix)]
    if context.is_local() && context.state == ConnectionState::Ready {
        let password = master.get_termios().map(|t| {
            let flags = t.local_flags.bits();
            flags & libc::ICANON != 0 && flags & libc::ECHO == 0
        });
        let pid = master
            .process_group_leader()
            .and_then(|pid| u32::try_from(pid).ok())
            .filter(|pid| *pid > 0);
        return (password, pid);
    }
    #[cfg(not(unix))]
    let _ = (master, context);
    (None, None)
}

impl Pane {
    pub(super) fn refresh_input(&mut self) -> bool {
        if matches!(self.info.context.location, PaneLocation::Ssh { .. }) {
            return false;
        }
        let (password, pid) = local_input(self.master.as_ref(), &self.info.context);
        let changed = (self.info.password_input, self.info.foreground_pid) != (password, pid);
        self.info.password_input = password;
        self.info.foreground_pid = pid;
        changed
    }

    /// Foreground inspection may revoke local access, never authorize SSH.
    pub(super) fn observe_program(&mut self, program: &str) -> bool {
        if matches!(self.info.context.location, PaneLocation::Ssh { .. })
            || self.info.exited.is_some()
        {
            return false;
        }
        let unknown = unmanaged(program) || unmanaged_launch(&self.start_program, &self.command);
        if unknown && self.info.context.is_local() {
            self.info.context = PaneContext::unknown();
            self.info.cwd.clear();
            return true;
        }
        let restored = !unknown && self.info.context.location == PaneLocation::Unknown;
        if restored {
            self.info.context = initial(&self.start_program, &self.command);
            self.info.cwd = self.start_cwd.clone();
        }
        if !unknown
            && let Some(cwd) = self.info.pid.and_then(process_cwd)
            && self.info.cwd != cwd
        {
            self.info.cwd = cwd;
            self.info.context.generation = random_token();
            return true;
        }
        restored
    }

    pub(super) fn local_directory(&mut self, uri: &str) -> bool {
        if matches!(self.info.context.location, PaneLocation::Ssh { .. }) {
            return false;
        }
        let current =
            foreground_program(self.master.as_ref()).unwrap_or_else(|| self.start_program.clone());
        let changed = self.observe_program(&current);
        // On hosts with kernel cwd reporting, a forged OSC can at most
        // trigger a refresh. A remote terminal can never set a local path.
        if !cfg!(any(target_os = "macos", target_os = "linux"))
            && self.info.context.is_local()
            && let Some(cwd) = crate::osc::parse_cwd(uri)
            && !cwd.contains('\0')
            && !cwd.is_empty()
            && self.info.cwd != cwd
        {
            self.info.cwd = cwd;
            self.info.context.generation = random_token();
            return true;
        }
        changed
    }

    /// Fail closed between a transport change and the next model update.
    /// For SSH return the echo guard from this exact attachment record.
    pub(super) fn check_target(&self) -> Result<Option<bool>, String> {
        if self.info.exited.is_some()
            || self.info.context.state != ConnectionState::Ready
            || self.info.cwd.is_empty()
        {
            return Err("Pane is not connected or its directory is unknown".into());
        }
        match &self.info.context.location {
            PaneLocation::Local => {
                if self
                    .info
                    .pid
                    .and_then(process_cwd)
                    .is_some_and(|cwd| cwd != self.info.cwd)
                {
                    return Err("Local working directory changed".into());
                }
                if foreground_program(self.master.as_ref()).is_some_and(|name| unmanaged(&name)) {
                    return Err("Unmanaged SSH pane".into());
                }
            }
            #[cfg(unix)]
            PaneLocation::Ssh { .. } => {
                let view = self.viewer.as_ref().ok_or("No SSH viewer")?.view();
                if view.state != ConnectionState::Ready
                    || view.attachment != self.attachment
                    || view.cwd != self.info.cwd
                {
                    return Err("SSH attachment or directory changed".into());
                }
                return Ok(view.password_input);
            }
            _ => return Err("Unknown pane location".into()),
        }
        Ok(None)
    }
}

impl State {
    pub(super) fn spawn_split(
        &mut self,
        anchor: PaneId,
        cwd: Option<String>,
        command: Option<Vec<String>>,
    ) -> Result<PaneId, String> {
        let source = self.panes.get_mut(&anchor).ok_or("no such pane")?;
        if !matches!(source.info.context.location, PaneLocation::Ssh { .. })
            && let Some(current) = foreground_program(source.master.as_ref())
        {
            self.dirty |= source.observe_program(&current);
        }
        source.check_target()?;
        let dir = cwd.unwrap_or_else(|| source.info.cwd.clone());
        match source.info.context.location.clone() {
            PaneLocation::Local => self.spawn_pane(Some(dir), command),
            PaneLocation::Ssh { host, .. } => {
                if command.is_some() {
                    return Err("Cannot start a local program in an inherited SSH split".into());
                }
                self.launch(None, None, Some((host, Some(dir))))
            }
            PaneLocation::Unknown => Err("Cannot inherit an unknown pane location".into()),
        }
    }
}

/// The SSH waiter owns the child, its relay directory and its close channel.
/// A close may arrive while a control record is being read or before the
/// handoff completes. Only a positive close request may end the remote PTY.
#[cfg(unix)]
pub(super) fn watch_viewer(
    weak: &std::sync::Weak<Mutex<State>>,
    id: PaneId,
    viewer: &crate::remote::Viewer,
    local: &Path,
    child: &mut dyn portable_pty::Child,
    stop: Receiver<Stop>,
) {
    use std::sync::mpsc::RecvTimeoutError;
    let pid = child.process_id();
    let stopped = || {
        !matches!(child.try_wait(), Ok(None))
            || weak
                .upgrade()
                .is_none_or(|st| !st.lock().panes.contains_key(&id))
    };
    let handoff = pid
        .ok_or_else(|| io::Error::other("missing omgd process ID"))
        .and_then(|pid| viewer.accept(pid, local, stopped));
    if let Err(e) = handoff {
        log::warn!("OMG handoff for pane {id}: {e}");
    } else {
        let mut connected_once = false;
        let mut stamp = None;
        loop {
            if !matches!(child.try_wait(), Ok(None)) {
                return;
            }
            // Read records outside State. A removed pane can still have a
            // close pending, so never infer a detach from a missing model.
            if let Some(view) = viewer.poll(&mut stamp)
                && let Some(state) = weak.upgrade()
            {
                let mut st = state.lock();
                let st = &mut *st;
                if let Some(p) = st.panes.get_mut(&id) {
                    let state = match view.state {
                        // Only the user's explicit retry of an attention
                        // prompt hands the tty back to OpenSSH for auth.
                        ConnectionState::Connecting
                            if connected_once
                                && p.info.context.state != ConnectionState::Attention
                                && p.info.context.state != ConnectionState::Connecting =>
                        {
                            ConnectionState::Reconnecting
                        }
                        state => state,
                    };
                    connected_once |= state == ConnectionState::Ready;
                    if p.attachment != view.attachment || p.info.context.state != state {
                        // Before the first snapshot, OpenSSH may own the cooked
                        // TTY for authentication. After a loss discard input.
                        p.input.transition(matches!(
                            state,
                            ConnectionState::Ready
                                | ConnectionState::Connecting
                                | ConnectionState::SessionGone
                        ));
                    }
                    if p.attachment != view.attachment
                        || p.info.context.state != state
                        || p.info.cwd != view.cwd
                    {
                        p.attachment = view.attachment;
                        p.info.context.state = state;
                        p.info.context.generation = random_token();
                        p.info.cwd = view.cwd;
                        st.dirty = true;
                    }
                    if p.info.password_input != view.password_input {
                        p.info.password_input = view.password_input;
                        st.dirty = true;
                    }
                }
            }
            match stop.recv_timeout(Duration::from_millis(80)) {
                Err(RecvTimeoutError::Timeout) => continue,
                Ok(Stop::Close) => {
                    // Allow a previously attached relay one full backoff window.
                    // Never start a new connection or replay input on its behalf.
                    let timeout = Duration::from_secs(if connected_once { 45 } else { 2 });
                    let stopping = || weak.upgrade().is_none_or(|st| st.lock().stopping);
                    if let Err(e) = viewer.request_close(timeout, stopping) {
                        log::warn!("Could not confirm remote close for pane {id}: {e}");
                    }
                    break;
                }
                Ok(Stop::Detach) | Err(RecvTimeoutError::Disconnected) => break,
            }
        }
    }
    // The helper can exit by itself as soon as the relay acknowledges.
    // Do not signal a PID after it has been reaped.
    if matches!(child.try_wait(), Ok(None)) {
        let _ = child.kill();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn queued_pastes_and_late_replies_never_cross_attachments() {
        let (tx, rx) = channel();
        let input = PaneInput {
            restored_ready: None,
            tx,
            epoch: Arc::new(AtomicU64::new(1)),
            pending: Arc::new(AtomicBool::new(false)),
        };
        let first = input.epoch();
        assert!(input.send(vec![1]));
        input.transition(false);
        assert!(!input.send(vec![2]));
        input.transition(true);
        assert!(!input.send_at(first, vec![3]));
        assert!(input.send(vec![4]));
        let delivered: Vec<_> = rx
            .try_iter()
            .filter(|(generation, _)| *generation == input.epoch())
            .flat_map(|(_, packet)| match packet {
                Packet::Raw(data) => data,
                _ => unreachable!(),
            })
            .collect();
        assert_eq!(delivered, vec![4]);
    }
}
