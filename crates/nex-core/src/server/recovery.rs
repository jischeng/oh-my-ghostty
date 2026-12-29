//! Checkpoints for managed SSH panes. A checkpoint contains routing identity
//! and tab geometry only. The authoritative PTY, screen, current directory
//! and foreground job stay on omgd; the relay and its secrets are disposable.
use super::*;
use crate::remote::{Viewer, destination};
use parking_lot::Condvar;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};

const FILE: &str = "ssh-workspace.json";
const MAX_BYTES: u64 = 1 << 20;
const MAX_PANES: usize = 128;
const MAX_ID: u64 = (1 << 52) - 1;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Remote {
    id: PaneId,
    host: String,
    uuid: String,
    name: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Workspace {
    version: u8,
    sessions: Vec<SessionInfo>,
    panes: Vec<Remote>,
}

fn valid_uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            14 => b == b'4',
            19 => matches!(b, b'8' | b'9' | b'a' | b'b'),
            _ => b.is_ascii_hexdigit() && !b.is_ascii_uppercase(),
        })
}

fn valid_layout(layout: &Layout, depth: usize) -> bool {
    match layout {
        Layout::Pane(_) => true,
        Layout::Split { children, .. } => {
            depth < 24
                && (2..=MAX_PANES).contains(&children.len())
                && children.iter().all(|(weight, child)| {
                    *weight > 0.0 && weight.is_finite() && valid_layout(child, depth + 1)
                })
                && (children.iter().map(|p| p.0).sum::<f32>() - 1.0).abs() < 0.001
        }
    }
}

impl Workspace {
    fn empty() -> Self {
        Self {
            version: 1,
            sessions: vec![],
            panes: vec![],
        }
    }

    // Validate the entire graph before starting even one viewer. Neither
    // an alias nor a numeric pane id alone is sufficient to resume a PTY.
    fn validate(&self) -> io::Result<u64> {
        let invalid = || io::Error::new(io::ErrorKind::InvalidData, "invalid SSH workspace");
        if self.version != 1 || self.panes.len() > MAX_PANES || self.sessions.len() > MAX_PANES {
            return Err(invalid());
        }
        let mut ids = BTreeSet::new();
        let mut refs = BTreeSet::new();
        let mut uuids = BTreeSet::new();
        let valid_label = |name: &str| name.len() <= 4096 && !name.contains('\0');
        for p in &self.panes {
            if !ids.insert(p.id)
                || !refs.insert(p.id)
                || !uuids.insert(&p.uuid)
                || !destination(&p.host)
                || !valid_uuid(&p.uuid)
                || !p.name.as_deref().is_none_or(valid_label)
            {
                return Err(invalid());
            }
        }
        for s in &self.sessions {
            if !ids.insert(s.id)
                || !valid_label(&s.name)
                || (s.tabs.is_empty() && (s.active_tab != 0 || s.hidden.is_empty()))
                || (!s.tabs.is_empty() && !s.tabs.iter().any(|t| t.id == s.active_tab))
                || !s.hidden.iter().all(|id| refs.remove(id))
            {
                return Err(invalid());
            }
            for t in &s.tabs {
                if !ids.insert(t.id)
                    || !t.name.as_deref().is_none_or(valid_label)
                    || !valid_layout(&t.layout, 0)
                    || !t.holds(t.focused)
                    || t.zoomed.is_some_and(|id| !t.layout.contains(id))
                    || !t.floats.iter().all(|f| {
                        f.bounds.iter().all(|v| v.is_finite() && v.abs() <= 2.0)
                            && f.bounds[2] > 0.
                            && f.bounds[3] > 0.
                    })
                    || !t.panes().iter().all(|id| refs.remove(id))
                {
                    return Err(invalid());
                }
            }
        }
        let max = ids.last().copied().unwrap_or_default();
        if !refs.is_empty() || ids.contains(&0) || max > MAX_ID {
            return Err(invalid());
        }
        Ok(max)
    }

    fn read(path: &Path) -> io::Result<Self> {
        let file = match File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
        {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Self::empty()),
            Err(e) => return Err(e),
        };
        let meta = file.metadata()?;
        if !meta.is_file()
            || meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o077 != 0
            || meta.nlink() != 1
            || meta.len() > MAX_BYTES
        {
            return Err(io::Error::other("unsafe SSH workspace"));
        }
        let mut bytes = Vec::new();
        file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(io::Error::other("oversized SSH workspace"));
        }
        let snapshot: Self = serde_json::from_slice(&bytes)?;
        snapshot.validate()?;
        Ok(snapshot)
    }

    fn write(&self, dir: &Path) -> io::Result<()> {
        self.validate()?;
        let bytes = serde_json::to_vec(self)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(io::Error::other("oversized SSH workspace"));
        }
        let mut temp = tempfile::NamedTempFile::new_in(dir)?;
        temp.write_all(&bytes)?;
        temp.as_file().sync_all()?;
        temp.persist(dir.join(FILE)).map_err(|e| e.error)?;
        // Some macOS volumes reject fsync on a directory. The file was
        // already synced and renamed; don't quarantine a successful commit.
        if let Err(e) = File::open(dir).and_then(|d| d.sync_all()) {
            log::warn!("could not sync SSH workspace directory: {e}");
        }
        Ok(())
    }

    fn capture(sessions: &[Session], panes: &HashMap<PaneId, Pane>, deferred: &Self) -> Self {
        let mut out = deferred.clone();
        let mut keep = BTreeSet::new();
        for p in panes.values().filter(|p| p.recoverable) {
            if let PaneLocation::Ssh { host, session } = &p.info.context.location {
                keep.insert(p.info.id);
                out.panes.push(Remote {
                    id: p.info.id,
                    host: host.clone(),
                    uuid: session.clone(),
                    name: p.info.name.clone(),
                });
            }
        }
        if keep.is_empty() {
            return out;
        }
        out.panes.sort_by_key(|p| p.id);
        for s in sessions {
            let mut session = SessionInfo {
                id: s.id,
                name: s.name.clone(),
                auto_name: s.auto_name,
                tabs: s.tabs.clone(),
                active_tab: s.active_tab,
                created_at: s.created_at,
                last_active_at: s.last_active_at,
                hidden: s.hidden.clone(),
            };
            if project(&mut session, &keep) {
                out.sessions.push(session);
            }
        }
        out
    }
}

// Preserve the relative shares of surviving siblings. A local split is
// removed, never recreated with a remote path as a local working directory.
fn retain_tiled(layout: &mut Layout, keep: &BTreeSet<PaneId>) -> bool {
    match layout {
        Layout::Pane(id) => keep.contains(id),
        Layout::Split { children, .. } => {
            children.retain_mut(|(_, child)| retain_tiled(child, keep));
            !children.is_empty()
        }
    }
}

fn project(s: &mut SessionInfo, keep: &BTreeSet<PaneId>) -> bool {
    s.hidden.retain(|id| keep.contains(id));
    s.tabs.retain_mut(|t| {
        t.floats.retain(|f| keep.contains(&f.pane));
        if retain_tiled(&mut t.layout, keep) {
            layout::normalize(&mut t.layout);
        } else if let Some(top) = t.floats.pop() {
            t.layout = Layout::Pane(top.pane);
        } else {
            return false;
        }
        if !t.holds(t.focused) {
            t.focused = t.layout.panes()[0];
        }
        t.zoomed = t.zoomed.filter(|id| t.layout.contains(*id));
        true
    });
    if !s.tabs.iter().any(|t| t.id == s.active_tab) {
        s.active_tab = s.tabs.first().map_or(0, |t| t.id);
    }
    !s.tabs.is_empty() || !s.hidden.is_empty()
}

// One disk writer, at most one pending snapshot. The state lock never
// covers serialization, sync or rename. Resize bursts can be coalesced.
#[derive(Default)]
struct Pending {
    sequence: u64,
    written: u64,
    failed: bool,
    next: Option<Arc<Workspace>>,
    shutdown: bool,
}

type Queue = Arc<(Mutex<Pending>, Condvar)>;

pub(super) struct Store {
    pub dirty: bool,
    current: Arc<Workspace>,
    deferred: Workspace,
    queue: Queue,
    writer: Option<thread::JoinHandle<()>>,
}

impl Store {
    pub(super) fn open(home: &Path) -> io::Result<Option<(Self, Workspace)>> {
        let dir = home.join("recovery");
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)?;
        let meta = fs::symlink_metadata(&dir)?;
        if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
            log::warn!("ignoring unsafe SSH recovery directory");
            return Ok(None);
        }
        let lock = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(dir.join("writer.lock"))?;
        lock.try_lock().map_err(|_| {
            io::Error::new(
                io::ErrorKind::AlreadyExists,
                "another server owns SSH recovery",
            )
        })?;
        let snapshot = match Workspace::read(&dir.join(FILE)) {
            Ok(s) => s,
            Err(e) => {
                // Preserve unknown schemas and corrupt or untrusted files.
                log::warn!("SSH recovery disabled: {e}");
                return Ok(None);
            }
        };
        let queue = Queue::default();
        let pending = queue.clone();
        let writer = thread::Builder::new()
            .name("omg-recovery".into())
            .spawn(move || {
                let _lock = lock;
                loop {
                    let (workspace, seq) = {
                        let mut guard = pending.0.lock();
                        while guard.next.is_none() && !guard.shutdown {
                            pending.1.wait(&mut guard);
                        }
                        let Some(workspace) = guard.next.take() else {
                            break;
                        };
                        (workspace, guard.sequence)
                    };
                    let result = workspace.write(&dir);
                    if let Err(e) = &result {
                        log::warn!("cannot save SSH workspace: {e}");
                        // A checkpoint that still names a closed PTY must not
                        // be consumed on the next startup. Keep it for diagnosis.
                        let _ = fs::rename(dir.join(FILE), dir.join("ssh-workspace.previous"));
                    }
                    let mut guard = pending.0.lock();
                    guard.failed = result.is_err();
                    guard.written = seq;
                    pending.1.notify_all();
                }
            })?;
        Ok(Some((
            Self {
                dirty: false,
                current: Arc::new(snapshot.clone()),
                deferred: Workspace::empty(),
                queue,
                writer: Some(writer),
            },
            snapshot,
        )))
    }

    fn submit(&mut self, workspace: Workspace) {
        self.dirty = false;
        let mut pending = self.queue.0.lock();
        if !pending.failed && *self.current == workspace {
            return;
        }
        self.current = Arc::new(workspace);
        pending.sequence += 1;
        pending.next = Some(self.current.clone());
        self.queue.1.notify_all();
    }

    pub(super) fn barrier(&self) -> impl FnOnce() + use<> {
        let queue = self.queue.clone();
        let sequence = queue.0.lock().sequence;
        move || {
            let mut pending = queue.0.lock();
            let deadline = Instant::now() + Duration::from_secs(5);
            while pending.written < sequence {
                if queue.1.wait_until(&mut pending, deadline).timed_out() {
                    log::warn!("timed out waiting for SSH recovery checkpoint");
                    break;
                }
            }
        }
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        self.queue.0.lock().shutdown = true;
        self.queue.1.notify_all();
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
        }
    }
}

impl State {
    pub(super) fn checkpoint(&mut self) {
        let Some(store) = &mut self.recovery else {
            return;
        };
        // Observe the same private state as the outgoing model. Transient
        // loss retains confirmed routes; ended PTYs leave the manifest.
        for p in self.panes.values_mut().filter(|p| p.viewer.is_some()) {
            let confirmed = match p.info.context.state {
                ConnectionState::Ready => true,
                ConnectionState::SessionGone => false,
                _ => continue,
            };
            if p.recoverable != confirmed {
                p.recoverable = confirmed;
                store.dirty = true;
            }
        }
        if !store.dirty {
            return;
        }
        let workspace = Workspace::capture(&self.sessions, &self.panes, &store.deferred);
        store.submit(workspace);
    }

    pub(super) fn restore_ssh(&mut self, mut store: Store, saved: Workspace) {
        self.next_id = self
            .next_id
            .max(saved.validate().expect("validated workspace"));
        let mut available = BTreeSet::new();
        let mut missing = BTreeSet::new();
        for p in saved.panes {
            let cwd = home_dir();
            let launched = Viewer::attach(
                &self.config.remote,
                p.host.clone(),
                p.uuid.clone(),
                Path::new(&cwd),
            )
            .map_err(|e| e.to_string())
            .and_then(|viewer| self.launch_pty(p.id, cwd, None, Some(viewer)));
            match launched {
                Ok(id) => {
                    self.panes.get_mut(&id).unwrap().info.name = p.name;
                    available.insert(id);
                }
                Err(e) => {
                    if let Some(mut pane) = self.panes.remove(&p.id) {
                        pane.stop();
                    }
                    log::warn!("SSH viewer {} deferred: {e}", p.id);
                    missing.insert(p.id);
                    store.deferred.panes.push(p);
                }
            }
        }
        for mut s in saved.sessions {
            if !missing.is_empty() {
                let mut later = s.clone();
                if project(&mut later, &missing) {
                    // A partial local spawn failure must not orphan its PTY,
                    // nor claim ids used by the healthy part of the layout.
                    if s.tabs
                        .iter()
                        .flat_map(TabInfo::panes)
                        .chain(s.hidden.iter().copied())
                        .any(|id| available.contains(&id))
                    {
                        later.id = self.id();
                        for t in &mut later.tabs {
                            let next = self.id();
                            if later.active_tab == t.id {
                                later.active_tab = next;
                            }
                            t.id = next;
                        }
                    }
                    store.deferred.sessions.push(later);
                }
            }
            if project(&mut s, &available) {
                self.sessions.push(Session {
                    id: s.id,
                    name: s.name,
                    auto_name: s.auto_name,
                    tabs: s.tabs,
                    active_tab: s.active_tab,
                    created_at: s.created_at,
                    last_active_at: s.last_active_at,
                    hidden: s.hidden,
                });
            }
        }
        self.recovery = Some(store);
    }

    pub(super) fn has_deferred_ssh(&self) -> bool {
        self.recovery
            .as_ref()
            .is_some_and(|store| !store.deferred.panes.is_empty())
    }
}

#[cfg(test)]
mod tests;
