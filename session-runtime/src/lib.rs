//! Shared framed transport and authoritative VT primitives.
//! Each session serializes PTY, VT and attachment mutation in its server loop.
use std::{
    collections::VecDeque,
    ffi::c_void,
    io::{self, Read, Write},
    os::unix::net::UnixStream,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, OnceLock,
    },
};
pub const MAX_FRAME: usize = 16 * 1024 * 1024 + 13; // envelope includes one inner frame
pub const MAX_QUEUE: usize = 64 * 1024 * 1024;
pub const MAX_PROCESS_PEER_BUFFER: usize = 256 * 1024 * 1024;
pub const DEFAULT_SCROLLBACK_MAX_BYTES: usize = 4 * 1024 * 1024;
pub const SNAPSHOT: u8 = b'S';
pub const OUTPUT: u8 = b'O';
pub const INPUT: u8 = b'I';
pub const RESIZE: u8 = b'R';
pub const INFO: u8 = b'J';
pub const ACK: u8 = b'A';
pub mod containment;
pub mod launchd;
pub mod supervision;
pub const CLOSE: u8 = b'K';
pub const EXIT: u8 = b'X';
pub const CLAIM: u8 = b'W';
pub const ACKNOWLEDGE: u8 = b'C';
extern crate self as omg_session_runtime;

pub mod activity;
pub mod client;
pub mod gc;
pub mod holder;
pub mod inline;
pub mod omgd;
pub(crate) use omgd::{ensure_host_with, stage_or_resolve_local_helper, tunnel_child};
pub mod mobile;
pub mod omg_cli;
pub mod session_cli;
pub(crate) mod terminal_output;
unsafe extern "C" {
    fn omg_vt_new_with_pixels_scrollback(
        cols: u16,
        rows: u16,
        pixel_width: u16,
        pixel_height: u16,
        scrollback_max_bytes: usize,
        scrollback_max_lines: *const usize,
        reply: Option<extern "C" fn(*mut c_void, *const u8, usize)>,
        context: *mut c_void,
    ) -> *mut c_void;
    fn omg_vt_free(vt: *mut c_void);
    fn omg_vt_context(
        vt: *mut c_void,
        callback: extern "C" fn(*mut c_void, bool, *const u8, usize, *const u8, usize),
        context: *mut c_void,
    ) -> i32;
    fn omg_vt_write(vt: *mut c_void, data: *const u8, len: usize);
    fn omg_vt_resize(vt: *mut c_void, cols: u16, rows: u16) -> i32;
    fn omg_vt_resize_pixels(
        vt: *mut c_void,
        cols: u16,
        rows: u16,
        pixel_width: u16,
        pixel_height: u16,
    ) -> i32;
    #[cfg(test)]
    fn omg_vt_scrollback_limits(
        vt: *mut c_void,
        scrollback_max_bytes: *mut usize,
        has_scrollback_max_lines: *mut bool,
        scrollback_max_lines: *mut usize,
    ) -> i32;
    fn omg_vt_snapshot(vt: *mut c_void, data: *mut *mut u8, len: *mut usize) -> i32;
    fn omg_vt_restore(vt: *mut c_void, data: *const u8, len: usize) -> i32;
    fn omg_vt_text(vt: *mut c_void, data: *mut *mut u8, len: *mut usize) -> i32;
    fn omg_vt_continuation(vt: *mut c_void, data: *mut *mut u8, len: *mut usize) -> i32;
    #[cfg(test)]
    fn omg_vt_screen_only(vt: *mut c_void) -> i32;
    fn omg_vt_in_alt_screen(vt: *mut c_void) -> i32;
    fn omg_vt_in_sync_and_screen(vt: *mut c_void, in_sync: *mut bool, alt_screen: *mut bool)
        -> i32;
    fn omg_vt_ui_modes(
        vt: *mut c_void,
        in_sync: *mut bool,
        alt_screen: *mut bool,
        cursor_visible: *mut bool,
        mouse_active: *mut bool,
    ) -> i32;
    fn omg_vt_build_version(data: *mut *const u8, len: *mut usize) -> i32;
    fn omg_vt_set_identity(
        vt: *mut c_void,
        term_program: *const u8,
        term_program_len: usize,
        version: *const u8,
        version_len: usize,
        terminfo: *const u8,
        terminfo_len: usize,
    ) -> i32;
    fn omg_vt_set_theme(
        vt: *mut c_void,
        has_scheme: bool,
        dark_scheme: i32,
        has_fg: bool,
        fg_rgb: *const u8,
        has_bg: bool,
        bg_rgb: *const u8,
        has_cursor: bool,
        cursor_rgb: *const u8,
    ) -> i32;
    fn omg_vt_dynamic_color(vt: *mut c_void, index: u32, rgb: *mut u8) -> i32;
    fn omg_vt_set_scrollback_limits(
        vt: *mut c_void,
        scrollback_max_bytes: usize,
        scrollback_max_lines: *const usize,
    ) -> i32;
    fn omg_vt_grid_metrics(
        vt: *mut c_void,
        cols: *mut u16,
        rows: *mut u16,
        scrollback_rows: *mut usize,
        alternate: *mut bool,
    ) -> i32;
    fn omg_vt_region_plain(
        vt: *mut c_void,
        history: bool,
        data: *mut *mut u8,
        len: *mut usize,
        row_count: *mut usize,
    ) -> i32;
    fn omg_vt_track_row(
        vt: *mut c_void,
        history: bool,
        row: usize,
        out_ref: *mut *mut c_void,
    ) -> i32;
    fn omg_vt_resolve_tracked_history_row(
        vt: *mut c_void,
        raw_ref: *mut c_void,
        out_history_start_row: *mut usize,
    ) -> i32;
    fn omg_vt_tracked_ref_free(raw_ref: *mut c_void);
    fn omg_vt_paint_with_history(
        vt: *mut c_void,
        history_start_row: usize,
        data: *mut *mut u8,
        len: *mut usize,
        alternate: *mut bool,
    ) -> i32;
    #[allow(dead_code)]
    fn omg_vt_paint(
        vt: *mut c_void,
        data: *mut *mut u8,
        len: *mut usize,
        alternate: *mut bool,
    ) -> i32;
    fn omg_vt_c_free(data: *mut u8);
    fn omg_vt_buffer_free(data: *mut u8, len: usize);
}
pub struct Vt(*mut c_void, Box<activity::State>);

extern "C" fn context_signal(
    context: *mut c_void,
    ended: bool,
    id: *const u8,
    id_len: usize,
    metadata: *const u8,
    metadata_len: usize,
) {
    if id_len > 64 || metadata_len > 4096 {
        return;
    }
    let (Ok(id), Ok(metadata)) = (unsafe {
        (
            std::str::from_utf8(std::slice::from_raw_parts(id, id_len)),
            std::str::from_utf8(std::slice::from_raw_parts(metadata, metadata_len)),
        )
    }) else {
        return;
    };
    unsafe { &mut *context.cast::<activity::State>() }.consume(ended, id, metadata);
}
pub(crate) struct ScrollbackLimits {
    pub max_bytes: usize,
    pub max_lines: Option<usize>,
}

impl Vt {
    pub fn new(cols: u16, rows: u16) -> io::Result<Self> {
        Self::with_reply_pixels(
            cols,
            rows,
            cols.saturating_mul(8),
            rows.saturating_mul(16),
            None,
            std::ptr::null_mut(),
        )
    }
    pub(crate) fn with_reply_pixels(
        cols: u16,
        rows: u16,
        pixel_width: u16,
        pixel_height: u16,
        reply: Option<extern "C" fn(*mut c_void, *const u8, usize)>,
        context: *mut c_void,
    ) -> io::Result<Self> {
        Self::with_reply_pixels_scrollback(
            cols,
            rows,
            pixel_width,
            pixel_height,
            ScrollbackLimits {
                max_bytes: DEFAULT_SCROLLBACK_MAX_BYTES,
                max_lines: None,
            },
            reply,
            context,
        )
    }

    pub(crate) fn with_reply_pixels_scrollback(
        cols: u16,
        rows: u16,
        pixel_width: u16,
        pixel_height: u16,
        scrollback: ScrollbackLimits,
        reply: Option<extern "C" fn(*mut c_void, *const u8, usize)>,
        context: *mut c_void,
    ) -> io::Result<Self> {
        let lines = scrollback.max_lines;
        let lines_ptr = lines
            .as_ref()
            .map_or(std::ptr::null(), |value| value as *const usize);
        let p = unsafe {
            omg_vt_new_with_pixels_scrollback(
                cols,
                rows,
                pixel_width,
                pixel_height,
                scrollback.max_bytes,
                lines_ptr,
                reply,
                context,
            )
        };
        if p.is_null() {
            Err(io::Error::other("VT allocation failed"))
        } else {
            let mut state = Box::new(activity::State::default());
            if let Err(error) = check(unsafe {
                omg_vt_context(
                    p,
                    context_signal,
                    (&mut *state as *mut activity::State).cast(),
                )
            }) {
                unsafe { omg_vt_free(p) };
                return Err(error);
            }
            Ok(Self(p, state))
        }
    }
    pub fn write(&mut self, data: &[u8]) {
        if !self.1.osc133.in_sequence() && !data.contains(&0x1b) {
            unsafe { omg_vt_write(self.0, data.as_ptr(), data.len()) };
            return;
        }
        let mut cursor = 0;
        for (idx, &byte) in data.iter().enumerate() {
            if let Some(event) = self.1.osc133.step(byte) {
                let end = idx + 1;
                unsafe {
                    omg_vt_write(self.0, data[cursor..end].as_ptr(), end - cursor);
                }
                self.1.on_osc133(event);
                cursor = end;
            }
        }
        if cursor < data.len() {
            unsafe {
                omg_vt_write(self.0, data[cursor..].as_ptr(), data.len() - cursor);
            }
        }
    }
    pub fn activity(&self) -> &activity::State {
        &self.1
    }
    pub fn activity_mut(&mut self) -> &mut activity::State {
        &mut self.1
    }
    pub fn resize(&mut self, cols: u16, rows: u16) -> io::Result<()> {
        check(unsafe { omg_vt_resize(self.0, cols, rows) })
    }
    pub fn resize_pixels(
        &mut self,
        cols: u16,
        rows: u16,
        pixel_width: u16,
        pixel_height: u16,
    ) -> io::Result<()> {
        check(unsafe { omg_vt_resize_pixels(self.0, cols, rows, pixel_width, pixel_height) })
    }
    pub fn restore(&mut self, data: &[u8]) -> io::Result<()> {
        check(unsafe { omg_vt_restore(self.0, data.as_ptr(), data.len()) })
    }
    pub fn in_alt_screen(&self) -> bool {
        unsafe { omg_vt_in_alt_screen(self.0) != 0 }
    }
    pub fn in_sync_and_screen(&self) -> io::Result<(bool, bool)> {
        let mut in_sync = false;
        let mut alt_screen = false;
        check(unsafe { omg_vt_in_sync_and_screen(self.0, &mut in_sync, &mut alt_screen) })?;
        Ok((in_sync, alt_screen))
    }
    pub fn in_sync(&self) -> bool {
        self.in_sync_and_screen()
            .map(|(in_sync, _)| in_sync)
            .unwrap_or(false)
    }
    pub fn ui_modes(&self) -> io::Result<(bool, bool, bool, bool)> {
        let mut in_sync = false;
        let mut alt_screen = false;
        let mut cursor_visible = true;
        let mut mouse_active = false;
        check(unsafe {
            omg_vt_ui_modes(
                self.0,
                &mut in_sync,
                &mut alt_screen,
                &mut cursor_visible,
                &mut mouse_active,
            )
        })?;
        Ok((in_sync, alt_screen, cursor_visible, mouse_active))
    }
    pub fn build_version() -> Option<String> {
        let mut ptr = std::ptr::null();
        let mut len = 0;
        let res = unsafe { omg_vt_build_version(&mut ptr, &mut len) };
        if res != 0 || ptr.is_null() || len == 0 {
            return None;
        }
        let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
        std::str::from_utf8(slice).ok().map(str::to_owned)
    }
    pub fn set_identity(
        &mut self,
        term_program: Option<&str>,
        version: Option<&str>,
        terminfo: Option<&str>,
    ) -> io::Result<()> {
        let tp = term_program.filter(|s| !s.is_empty() && s.len() <= 64);
        let ver = version.filter(|s| !s.is_empty() && s.len() <= 64);
        let ti = terminfo.filter(|s| !s.is_empty() && s.len() <= 128);
        let (tp_ptr, tp_len) = tp.map_or((std::ptr::null(), 0), |s| (s.as_ptr(), s.len()));
        let (ver_ptr, ver_len) = ver.map_or((std::ptr::null(), 0), |s| (s.as_ptr(), s.len()));
        let (ti_ptr, ti_len) = ti.map_or((std::ptr::null(), 0), |s| (s.as_ptr(), s.len()));
        check(unsafe {
            omg_vt_set_identity(self.0, tp_ptr, tp_len, ver_ptr, ver_len, ti_ptr, ti_len)
        })
    }
    pub fn set_theme(
        &mut self,
        dark_scheme: Option<bool>,
        fg: Option<[u8; 3]>,
        bg: Option<[u8; 3]>,
        cursor: Option<[u8; 3]>,
    ) -> io::Result<()> {
        let fg_ptr = fg.as_ref().map_or(std::ptr::null(), |c| c.as_ptr());
        let bg_ptr = bg.as_ref().map_or(std::ptr::null(), |c| c.as_ptr());
        let cursor_ptr = cursor.as_ref().map_or(std::ptr::null(), |c| c.as_ptr());
        check(unsafe {
            omg_vt_set_theme(
                self.0,
                dark_scheme.is_some(),
                i32::from(dark_scheme.unwrap_or(true)),
                fg.is_some(),
                fg_ptr,
                bg.is_some(),
                bg_ptr,
                cursor.is_some(),
                cursor_ptr,
            )
        })
    }
    fn bytes(&self, text: bool) -> io::Result<Vec<u8>> {
        let mut p = std::ptr::null_mut();
        let mut len = 0;
        check(unsafe {
            if text {
                omg_vt_text(self.0, &mut p, &mut len)
            } else {
                omg_vt_snapshot(self.0, &mut p, &mut len)
            }
        })?;
        if p.is_null() || len == 0 {
            if !p.is_null() {
                unsafe { omg_vt_buffer_free(p, len) };
            }
            return Ok(Vec::new());
        }
        let bytes = unsafe { std::slice::from_raw_parts(p, len).to_vec() };
        unsafe { omg_vt_buffer_free(p, len) };
        Ok(bytes)
    }
    pub fn snapshot(&self) -> io::Result<Vec<u8>> {
        self.bytes(false)
    }
    pub fn text(&self) -> io::Result<String> {
        Ok(String::from_utf8_lossy(&self.bytes(true)?).into_owned())
    }
    pub(crate) fn set_scrollback_limits(&mut self, scrollback: ScrollbackLimits) -> io::Result<()> {
        let lines = scrollback.max_lines;
        let lines_ptr = lines
            .as_ref()
            .map_or(std::ptr::null(), |value| value as *const usize);
        check(unsafe { omg_vt_set_scrollback_limits(self.0, scrollback.max_bytes, lines_ptr) })
    }
    pub(crate) fn grid_metrics(&self) -> io::Result<(u16, u16, usize, bool)> {
        let mut cols = 0u16;
        let mut rows = 0u16;
        let mut sb = 0usize;
        let mut alt = false;
        check(unsafe { omg_vt_grid_metrics(self.0, &mut cols, &mut rows, &mut sb, &mut alt) })?;
        Ok((cols, rows, sb, alt))
    }
    pub(crate) fn region_lines(&self, history: bool) -> io::Result<Vec<String>> {
        let mut p = std::ptr::null_mut();
        let mut len = 0usize;
        let mut row_count = 0usize;
        check(unsafe { omg_vt_region_plain(self.0, history, &mut p, &mut len, &mut row_count) })?;
        let text = if p.is_null() || len == 0 {
            if !p.is_null() {
                unsafe { omg_vt_buffer_free(p, len) };
            }
            String::new()
        } else {
            let slice = unsafe { std::slice::from_raw_parts(p, len) };
            let owned = String::from_utf8_lossy(slice).into_owned();
            unsafe { omg_vt_buffer_free(p, len) };
            owned
        };
        if row_count == 0 {
            return Ok(Vec::new());
        }
        let mut lines: Vec<String> = if text.is_empty() {
            Vec::new()
        } else {
            text.split('\n').map(str::to_owned).collect()
        };
        lines.truncate(row_count);
        if lines.len() < row_count {
            lines.resize_with(row_count, String::new);
        }
        Ok(lines)
    }
    pub(crate) fn track_row(&self, history: bool, row: usize) -> io::Result<TrackedRow> {
        let mut raw = std::ptr::null_mut();
        check(unsafe { omg_vt_track_row(self.0, history, row, &mut raw) })?;
        Ok(TrackedRow(raw))
    }
    pub(crate) fn paint_with_history(
        &self,
        history_start_row: usize,
    ) -> io::Result<(Vec<u8>, bool)> {
        let mut data = std::ptr::null_mut();
        let mut len = 0usize;
        let mut alternate = false;
        check(unsafe {
            omg_vt_paint_with_history(
                self.0,
                history_start_row,
                &mut data,
                &mut len,
                &mut alternate,
            )
        })?;
        let bytes = if data.is_null() || len == 0 {
            Vec::new()
        } else {
            unsafe { std::slice::from_raw_parts(data, len).to_vec() }
        };
        if !data.is_null() {
            unsafe { omg_vt_c_free(data) };
        }
        Ok((bytes, alternate))
    }

    #[cfg(test)]
    fn scrollback_limits(&self) -> io::Result<(usize, Option<usize>)> {
        let mut bytes = 0;
        let mut has_lines = false;
        let mut lines = 0;
        check(unsafe { omg_vt_scrollback_limits(self.0, &mut bytes, &mut has_lines, &mut lines) })?;
        Ok((bytes, has_lines.then_some(lines)))
    }
    #[cfg(test)]
    fn set_screen_only(&mut self) -> io::Result<()> {
        check(unsafe { omg_vt_screen_only(self.0) })
    }
}
impl Drop for Vt {
    fn drop(&mut self) {
        unsafe { omg_vt_free(self.0) }
    }
}

pub(crate) struct TrackedRow(*mut c_void);

impl TrackedRow {
    pub(crate) fn resolve_history_start_row(&self, vt: &Vt) -> io::Result<usize> {
        let mut start = 0usize;
        check(unsafe { omg_vt_resolve_tracked_history_row(vt.0, self.0, &mut start) })?;
        Ok(start)
    }
}

impl Drop for TrackedRow {
    fn drop(&mut self) {
        unsafe { omg_vt_tracked_ref_free(self.0) };
    }
}

pub fn valid_revision(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

pub fn canonical_snapshot_revision(raw: &str) -> &str {
    match raw.trim() {
        "c9147626cf9b9ba9a27e"
        | "30858d155b39136be649"
        | "78942cc9c20bfea0a90b"
        | "9c4d662347abb5857b04"
        | "28eb8860dee53f323499"
        | "fa3d1581b35d56a5313b"
        | "34029d65b7accbcca31c"
        | "bea238dc09e4f1e07d09" => "59c5cc7b4d1fe408faf5",
        trimmed => trimmed,
    }
}

pub fn current_snapshot_revision() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let text = std::fs::read_to_string(dir.join("snapshot-revision")).ok()?;
    let trimmed = canonical_snapshot_revision(&text);
    valid_revision(trimmed).then(|| trimmed.to_owned())
}

fn is_executable_file(path: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .is_ok_and(|meta| meta.is_file() && (meta.permissions().mode() & 0o111) != 0)
}

pub fn user_login_shell() -> String {
    if let Ok(shell) = std::env::var("SHELL") {
        if !shell.is_empty() && is_executable_file(std::path::Path::new(&shell)) {
            return shell;
        }
    }
    let uid = unsafe { libc::geteuid() };
    let mut pwd = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut result: *mut libc::passwd = std::ptr::null_mut();
    let mut buf = vec![0u8; 4096];
    let status = unsafe {
        libc::getpwuid_r(
            uid,
            pwd.as_mut_ptr(),
            buf.as_mut_ptr().cast(),
            buf.len(),
            &mut result,
        )
    };
    if status == 0 && !result.is_null() {
        let pwd = unsafe { pwd.assume_init() };
        if !pwd.pw_shell.is_null() {
            let shell = unsafe { std::ffi::CStr::from_ptr(pwd.pw_shell) }
                .to_string_lossy()
                .into_owned();
            if !shell.is_empty() && is_executable_file(std::path::Path::new(&shell)) {
                return shell;
            }
        }
    }
    for candidate in ["/bin/zsh", "/bin/bash", "/bin/sh"] {
        if is_executable_file(std::path::Path::new(candidate)) {
            return candidate.to_owned();
        }
    }
    "/bin/sh".to_owned()
}
fn check(code: i32) -> io::Result<()> {
    if code == 0 {
        Ok(())
    } else {
        Err(io::Error::other(format!("VT error {code}")))
    }
}
#[derive(Debug)]
pub struct Frame {
    pub kind: u8,
    pub seq: u64,
    pub data: Vec<u8>,
}
impl Frame {
    pub fn new(kind: u8, seq: u64, data: &[u8]) -> Self {
        Self {
            kind,
            seq,
            data: data.to_vec(),
        }
    }
    pub fn encode(&self) -> Vec<u8> {
        let mut out = vec![self.kind];
        out.extend(self.seq.to_be_bytes());
        out.extend((self.data.len() as u32).to_be_bytes());
        out.extend(&self.data);
        out
    }
    pub fn read(r: &mut impl Read) -> io::Result<Self> {
        let mut h = [0; 13];
        r.read_exact(&mut h)?;
        let len = u32::from_be_bytes(h[9..13].try_into().unwrap()) as usize;
        if len > MAX_FRAME {
            return Err(io::Error::other("frame too large"));
        }
        let mut data = vec![0; len];
        r.read_exact(&mut data)?;
        Ok(Self {
            kind: h[0],
            seq: u64::from_be_bytes(h[1..9].try_into().unwrap()),
            data,
        })
    }
    pub fn send(&self, w: &mut impl Write) -> io::Result<()> {
        w.write_all(&self.encode())
    }
}
pub struct PeerBufferBudget {
    used: AtomicUsize,
    limit: usize,
}

impl PeerBufferBudget {
    pub fn new(limit: usize) -> Self {
        Self {
            used: AtomicUsize::new(0),
            limit,
        }
    }

    fn try_reserve(&self, bytes: usize) -> bool {
        let mut current = self.used.load(Ordering::Relaxed);
        loop {
            let Some(next) = current.checked_add(bytes) else {
                return false;
            };
            if next > self.limit {
                return false;
            }
            match self.used.compare_exchange_weak(
                current,
                next,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => return true,
                Err(observed) => current = observed,
            }
        }
    }

    fn release(&self, bytes: usize) {
        let previous = self.used.fetch_sub(bytes, Ordering::Relaxed);
        debug_assert!(previous >= bytes);
    }

    #[cfg(test)]
    fn used(&self) -> usize {
        self.used.load(Ordering::Relaxed)
    }
}

static PROCESS_PEER_BUFFER_BUDGET: OnceLock<Arc<PeerBufferBudget>> = OnceLock::new();

fn process_peer_buffer_budget() -> Arc<PeerBufferBudget> {
    PROCESS_PEER_BUFFER_BUDGET
        .get_or_init(|| Arc::new(PeerBufferBudget::new(MAX_PROCESS_PEER_BUFFER)))
        .clone()
}

pub(crate) struct Peer {
    pub socket: UnixStream,
    pub incoming: Vec<u8>,
    pub queue: VecDeque<Vec<u8>>,
    pub queued: usize,
    pub offset: usize,
    pub ack: Option<u64>,
    pub dead: bool,
    pub id: u64,
    buffer_budget: Arc<PeerBufferBudget>,
    queued_allocation: usize,
    incoming_allocation: usize,
}
impl Peer {
    pub fn new(socket: UnixStream, id: u64) -> io::Result<Self> {
        Self::new_with_budget(socket, id, process_peer_buffer_budget())
    }

    fn new_with_budget(
        socket: UnixStream,
        id: u64,
        buffer_budget: Arc<PeerBufferBudget>,
    ) -> io::Result<Self> {
        socket.set_nonblocking(true)?;
        Ok(Self {
            socket,
            incoming: vec![],
            queue: VecDeque::new(),
            queued: 0,
            offset: 0,
            ack: None,
            dead: false,
            id,
            buffer_budget,
            queued_allocation: 0,
            incoming_allocation: 0,
        })
    }

    fn reserve_incoming(&mut self, additional: usize) -> io::Result<()> {
        let old_capacity = self.incoming.capacity();
        let new_length = self
            .incoming
            .len()
            .checked_add(additional)
            .ok_or_else(|| io::Error::other("peer input length overflow"))?;
        if new_length <= old_capacity {
            return Ok(());
        }
        let required = new_length - old_capacity;
        if !self.buffer_budget.try_reserve(required) {
            return Err(io::Error::other("process peer buffer budget exceeded"));
        }
        if self.incoming.try_reserve_exact(additional).is_err() {
            self.buffer_budget.release(required);
            return Err(io::Error::other("peer input allocation failed"));
        }
        let new_capacity = self.incoming.capacity();
        let delta = new_capacity - old_capacity;
        if delta > required && !self.buffer_budget.try_reserve(delta - required) {
            let existing = self.incoming_allocation;
            self.incoming = Vec::new();
            self.incoming_allocation = 0;
            self.buffer_budget.release(existing + required);
            return Err(io::Error::other("process peer buffer budget exceeded"));
        }
        if required > delta {
            self.buffer_budget.release(required - delta);
        }
        self.incoming_allocation += delta;
        Ok(())
    }

    pub fn push(&mut self, f: Frame) {
        let b = f.encode();
        let allocation = b.capacity();
        if b.len() + self.queued > MAX_QUEUE || !self.buffer_budget.try_reserve(allocation) {
            self.dead = true;
            return;
        }
        self.queued_allocation += allocation;
        self.queued += b.len();
        self.queue.push_back(b);
    }
    pub fn discard_queued_output(&mut self) {
        if self.offset == 0 {
            self.queue.clear();
            self.buffer_budget.release(self.queued_allocation);
            self.queued_allocation = 0;
            self.queued = 0;
            return;
        }
        let Some(front) = self.queue.pop_front() else {
            self.buffer_budget.release(self.queued_allocation);
            self.queued_allocation = 0;
            self.queued = 0;
            self.offset = 0;
            return;
        };
        let discarded_allocation = self.queue.iter().map(Vec::capacity).sum::<usize>();
        self.queue.clear();
        self.queued_allocation -= discarded_allocation;
        self.buffer_budget.release(discarded_allocation);
        self.queued = front.len().saturating_sub(self.offset);
        self.queue.push_back(front);
    }
    pub fn queued_bytes(&self) -> usize {
        self.queued
    }

    pub fn wants_write(&self) -> bool {
        self.queued > 0
            && !(self.ack.is_some()
                && self
                    .queue
                    .front()
                    .and_then(|frame| frame.first().copied())
                    .is_some_and(|kind| matches!(kind, OUTPUT | RESIZE | EXIT | b'M')))
    }

    pub fn poll_fd(&self) -> libc::pollfd {
        use std::os::fd::AsRawFd;
        let mut events = libc::POLLIN;
        if self.wants_write() {
            events |= libc::POLLOUT;
        }
        libc::pollfd {
            fd: self.socket.as_raw_fd(),
            events,
            revents: 0,
        }
    }

    pub fn flush(&mut self) -> io::Result<()> {
        // Bound work per peer, preserving fairness for PTY draining.
        let mut budget = 4 * 1024 * 1024;
        while let Some(front) = self.queue.front() {
            if budget == 0 {
                break;
            }
            // Snapshot and metadata may leave before ACK; live data waits.
            if self.ack.is_some() && matches!(front[0], OUTPUT | RESIZE | EXIT | b'M') {
                break;
            }
            let end = front.len().min(self.offset + budget);
            match self.socket.write(&front[self.offset..end]) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => {
                    self.offset += n;
                    self.queued -= n;
                    budget -= n;
                    if self.offset == front.len() {
                        let allocation = front.capacity();
                        self.queue.pop_front();
                        self.offset = 0;
                        self.queued_allocation -= allocation;
                        self.buffer_budget.release(allocation);
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
    pub fn read(&mut self) -> io::Result<Vec<Frame>> {
        let mut b = [0; 16384];
        match self.socket.read(&mut b) {
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => {
                self.reserve_incoming(n)?;
                self.incoming.extend(&b[..n]);
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
            Err(e) => return Err(e),
        }
        let mut out = vec![];
        while self.incoming.len() >= 13 {
            let len = u32::from_be_bytes(self.incoming[9..13].try_into().unwrap()) as usize;
            if len > MAX_FRAME {
                return Err(io::Error::other("frame too large"));
            }
            if self.incoming.len() < 13 + len {
                break;
            }
            out.push(Frame::read(&mut &self.incoming[..13 + len])?);
            self.incoming.drain(..13 + len);
        }
        if self.incoming.len() > MAX_FRAME + 12 {
            return Err(io::Error::other("input too large"));
        }
        if self.incoming.is_empty() && self.incoming.capacity() > 16 * 1024 {
            let allocation = self.incoming_allocation;
            self.incoming = Vec::new();
            self.incoming_allocation = 0;
            self.buffer_budget.release(allocation);
        } else if self.incoming.len() <= 16 * 1024 && self.incoming.capacity() > 16 * 1024 {
            let old_capacity = self.incoming.capacity();
            self.incoming.shrink_to_fit();
            let new_capacity = self.incoming.capacity();
            if new_capacity < old_capacity {
                self.incoming_allocation -= old_capacity - new_capacity;
                self.buffer_budget.release(old_capacity - new_capacity);
            }
        }
        Ok(out)
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        let allocation = self.queued_allocation + self.incoming_allocation;
        self.queue.clear();
        self.incoming = Vec::new();
        self.queued_allocation = 0;
        self.incoming_allocation = 0;
        self.buffer_budget.release(allocation);
    }
}

#[derive(Clone)]
#[doc(hidden)]
pub struct WakePipe {
    reader: Arc<UnixStream>,
    writer: Arc<UnixStream>,
}

impl WakePipe {
    pub fn new() -> io::Result<Self> {
        let (reader, writer) = UnixStream::pair()?;
        reader.set_nonblocking(true)?;
        writer.set_nonblocking(true)?;
        Ok(Self {
            reader: Arc::new(reader),
            writer: Arc::new(writer),
        })
    }

    pub fn poll_fd(&self) -> libc::pollfd {
        use std::os::fd::AsRawFd;
        libc::pollfd {
            fd: self.reader.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        }
    }

    pub fn writer_raw_fd(&self) -> std::os::fd::RawFd {
        use std::os::fd::AsRawFd;
        self.writer.as_raw_fd()
    }

    pub fn notify(&self) {
        let _ = (&*self.writer).write(&[1]);
    }

    pub fn drain(&self) {
        let mut buf = [0u8; 64];
        while let Ok(n) = (&*self.reader).read(&mut buf) {
            if n == 0 {
                break;
            }
        }
    }
}

pub(crate) fn deadline_poll_ms(
    now: std::time::Instant,
    deadline: std::time::Instant,
) -> libc::c_int {
    if now >= deadline {
        0
    } else {
        deadline
            .duration_since(now)
            .as_millis()
            .saturating_add(1)
            .min(libc::c_int::MAX as u128) as libc::c_int
    }
}

pub(crate) fn poll_fds(
    descriptors: &mut [libc::pollfd],
    timeout_ms: libc::c_int,
) -> io::Result<()> {
    let result = unsafe {
        libc::poll(
            descriptors.as_mut_ptr(),
            descriptors.len() as libc::nfds_t,
            timeout_ms,
        )
    };
    if result < 0 {
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
    Ok(())
}

pub mod agents;
pub mod deploy;
pub mod handoff;
pub mod host;
pub mod lifecycle;
pub mod location;
pub mod record;
pub mod registry;
pub mod remote_draft;
pub mod server;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn slow_peer_is_bounded_and_snapshot_ack_gates_live_output() {
        let (socket, mut remote) = UnixStream::pair().unwrap();
        remote
            .set_read_timeout(Some(std::time::Duration::from_millis(30)))
            .unwrap();
        let mut peer = Peer::new(socket, 1).unwrap();
        peer.ack = Some(7);
        peer.push(Frame::new(SNAPSHOT, 7, b"snapshot"));
        peer.push(Frame::new(OUTPUT, 8, b"x"));
        peer.flush().unwrap();
        assert_eq!(Frame::read(&mut remote).unwrap().kind, SNAPSHOT);
        assert!(Frame::read(&mut remote).is_err());
        peer.ack = None;
        peer.flush().unwrap();
        assert_eq!(Frame::read(&mut remote).unwrap().data, b"x");
        assert_eq!(peer.queued_bytes(), 0);
        let chunk = vec![0; 65536];
        for _ in 0..2048 {
            peer.push(Frame::new(OUTPUT, 0, &chunk));
            if peer.dead {
                break;
            }
        }
        assert!(peer.dead);
        assert!(peer.queued <= MAX_QUEUE);
    }

    #[test]
    fn canonical_snapshot_revision_maps_all_legacy_prefixes() {
        for legacy in [
            "c9147626cf9b9ba9a27e",
            "30858d155b39136be649",
            "78942cc9c20bfea0a90b",
            "9c4d662347abb5857b04",
            "28eb8860dee53f323499",
            "fa3d1581b35d56a5313b",
            "34029d65b7accbcca31c",
            "bea238dc09e4f1e07d09",
        ] {
            assert_eq!(
                canonical_snapshot_revision(&format!(" {legacy}\n")),
                "59c5cc7b4d1fe408faf5"
            );
        }
        assert_eq!(
            canonical_snapshot_revision("deadbeefdeadbeef0000"),
            "deadbeefdeadbeef0000"
        );
    }

    #[test]
    fn vt_scrollback_limits_keep_default_and_explicit_zero_semantics() {
        let default = Vt::new(80, 24).unwrap();
        assert_eq!(
            default.scrollback_limits().unwrap(),
            (DEFAULT_SCROLLBACK_MAX_BYTES, None)
        );

        let disabled = Vt::with_reply_pixels_scrollback(
            80,
            24,
            640,
            384,
            ScrollbackLimits {
                max_bytes: 0,
                max_lines: Some(0),
            },
            None,
            std::ptr::null_mut(),
        )
        .unwrap();
        assert_eq!(disabled.scrollback_limits().unwrap(), (0, Some(0)));
    }

    #[test]
    fn vt_restore_preserves_scrollback_and_continuation_limits() {
        let mut source = Vt::new(80, 24).unwrap();
        source.write(b"line-before-snapshot\r\n");
        let snapshot = source.snapshot().unwrap();

        let mut custom = Vt::with_reply_pixels_scrollback(
            80,
            24,
            640,
            384,
            ScrollbackLimits {
                max_bytes: 12_345,
                max_lines: Some(42),
            },
            None,
            std::ptr::null_mut(),
        )
        .unwrap();
        custom.restore(&snapshot).unwrap();
        assert_eq!(custom.scrollback_limits().unwrap(), (12_345, Some(42)));
        assert!(custom.text().unwrap().contains("line-before-snapshot"));

        let mut zero = Vt::with_reply_pixels_scrollback(
            80,
            24,
            640,
            384,
            ScrollbackLimits {
                max_bytes: 0,
                max_lines: Some(0),
            },
            None,
            std::ptr::null_mut(),
        )
        .unwrap();
        zero.restore(&snapshot).unwrap();
        assert_eq!(zero.scrollback_limits().unwrap(), (0, Some(0)));

        let mut screen_only = Vt::new(80, 24).unwrap();
        screen_only.set_screen_only().unwrap();
        screen_only.restore(&snapshot).unwrap();
        assert_eq!(screen_only.scrollback_limits().unwrap(), (0, Some(0)));
    }

    #[test]
    fn peer_queue_budget_is_shared_and_released_on_drop() {
        let budget = Arc::new(PeerBufferBudget::new(200));
        let (one, _one_remote) = UnixStream::pair().unwrap();
        let (two, _two_remote) = UnixStream::pair().unwrap();
        let (three, _three_remote) = UnixStream::pair().unwrap();
        let mut one = Peer::new_with_budget(one, 1, budget.clone()).unwrap();
        let mut two = Peer::new_with_budget(two, 2, budget.clone()).unwrap();
        let mut three = Peer::new_with_budget(three, 3, budget.clone()).unwrap();
        let frame = || Frame::new(OUTPUT, 0, &[7; 64]);

        one.push(frame());
        two.push(frame());
        three.push(frame());

        assert!(!one.dead);
        assert!(budget.used() <= 200);
        assert!(one.dead || two.dead || three.dead);
        drop(one);
        drop(two);
        drop(three);
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn partial_front_keeps_its_full_allocation_charged_until_drop() {
        let budget = Arc::new(PeerBufferBudget::new(1024 * 1024));
        let (socket, _remote) = UnixStream::pair().unwrap();
        let mut peer = Peer::new_with_budget(socket, 1, budget.clone()).unwrap();
        peer.push(Frame::new(OUTPUT, 0, &vec![1; 512 * 1024]));
        let charged = budget.used();
        assert!(charged > 512 * 1024);

        peer.flush().unwrap();
        assert!(peer.offset > 0);
        assert_eq!(budget.used(), charged);

        drop(peer);
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn discarding_queued_output_releases_only_unretained_buffers() {
        let budget = Arc::new(PeerBufferBudget::new(1024));
        let (socket, _remote) = UnixStream::pair().unwrap();
        let mut peer = Peer::new_with_budget(socket, 1, budget.clone()).unwrap();
        peer.push(Frame::new(OUTPUT, 0, b"partial front"));
        peer.push(Frame::new(OUTPUT, 1, b"discarded back"));
        let initial = budget.used();
        peer.offset = 2;

        peer.discard_queued_output();

        assert_eq!(peer.queue.len(), 1);
        assert_eq!(peer.offset, 2);
        assert_eq!(peer.queued, peer.queue.front().unwrap().len() - 2);
        assert!(budget.used() < initial);
        assert_eq!(budget.used(), peer.queue.front().unwrap().capacity());
        drop(peer);
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn partial_incoming_frame_is_charged_until_peer_drop() {
        let budget = Arc::new(PeerBufferBudget::new(128 * 1024));
        let (socket, mut remote) = UnixStream::pair().unwrap();
        remote
            .set_write_timeout(Some(std::time::Duration::from_secs(2)))
            .unwrap();
        let mut peer = Peer::new_with_budget(socket, 1, budget.clone()).unwrap();
        let payload_size = 8 * 1024;
        let header = (*b"X")
            .into_iter()
            .chain(0u64.to_be_bytes())
            .chain((payload_size as u32).to_be_bytes())
            .collect::<Vec<_>>();
        remote.write_all(&header).unwrap();
        remote.write_all(&[0; 1024]).unwrap();

        assert!(peer.read().unwrap().is_empty());
        let charged = budget.used();
        assert!(charged > 0);
        drop(peer);
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn consumed_large_frame_releases_incoming_capacity_for_another_peer() {
        let budget = Arc::new(PeerBufferBudget::new(1024 * 1024));
        let (socket, mut remote) = UnixStream::pair().unwrap();
        let mut peer = Peer::new_with_budget(socket, 1, budget.clone()).unwrap();
        let large = Frame::new(b'X', 1, &vec![b'x'; 512 * 1024]).encode();
        peer.reserve_incoming(large.len()).unwrap();
        peer.incoming.extend_from_slice(&large);
        assert!(budget.used() >= 512 * 1024);
        remote.write_all(b"x").unwrap();

        let frames = peer.read().unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].data.len(), 512 * 1024);
        assert!(budget.used() <= 16 * 1024);
        assert!(budget.try_reserve(900 * 1024));
        budget.release(900 * 1024);
        drop(peer);
        assert_eq!(budget.used(), 0);
    }

    #[test]
    fn read_accepts_maximum_frame_followed_by_another_frame() {
        let (socket, mut remote) = UnixStream::pair().unwrap();
        let mut peer = Peer::new(socket, 1).unwrap();
        let large = Frame::new(b'X', 1, &vec![b'x'; MAX_FRAME]).encode();
        let small = Frame::new(b'Y', 2, b"next").encode();
        let split = large.len() - 8;
        peer.reserve_incoming(split).unwrap();
        peer.incoming.extend_from_slice(&large[..split]);
        assert!(peer.read().unwrap().is_empty());
        remote.write_all(&large[split..]).unwrap();
        remote.write_all(&small).unwrap();

        let frames = peer.read().unwrap();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].data.len(), MAX_FRAME);
        assert_eq!(frames[1].data, b"next");
    }

    #[test]
    fn read_rejects_a_frame_above_the_limit_before_reading_its_body() {
        let (socket, mut remote) = UnixStream::pair().unwrap();
        let mut peer = Peer::new(socket, 1).unwrap();
        let header = (*b"X")
            .into_iter()
            .chain(0u64.to_be_bytes())
            .chain(((MAX_FRAME + 1) as u32).to_be_bytes())
            .collect::<Vec<_>>();
        remote.write_all(&header).unwrap();

        assert!(peer.read().is_err());
    }

    #[test]
    fn wake_pipe_and_deadline_poll_wake_immediately_without_busy_spin() {
        let wake = WakePipe::new().unwrap();
        let now = std::time::Instant::now();
        assert_eq!(deadline_poll_ms(now, now), 0);
        assert_eq!(
            deadline_poll_ms(now, now + std::time::Duration::from_nanos(1)),
            1
        );
        assert_eq!(
            deadline_poll_ms(now, now + std::time::Duration::from_millis(25)),
            26
        );

        let notifier = wake.clone();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(10));
            notifier.notify();
        });
        let started = std::time::Instant::now();
        let mut fds = [wake.poll_fd()];
        poll_fds(&mut fds, 5_000).unwrap();
        assert!(started.elapsed() < std::time::Duration::from_millis(500));
        assert_ne!(fds[0].revents & libc::POLLIN, 0);
        wake.drain();
        let mut fds = [wake.poll_fd()];
        poll_fds(&mut fds, 0).unwrap();
        assert_eq!(fds[0].revents & libc::POLLIN, 0);
        handle.join().unwrap();
    }

    #[test]
    fn in_alt_screen_tracks_screen_mode_across_snapshot_restore() {
        let mut primary = Vt::new(80, 24).unwrap();
        assert!(!primary.in_alt_screen());
        primary.write(b"line one\r\nline two\r\n");
        let snap = primary.snapshot().unwrap();
        let mut restored = Vt::new(80, 24).unwrap();
        restored.restore(&snap).unwrap();
        assert!(!restored.in_alt_screen());
        restored.write(b"\r\nSession resurrected\r\n");
        let text = restored.text().unwrap();
        assert!(text.contains("line one"));
        assert!(text.contains("line two"));
        assert!(text.contains("Session resurrected"));

        let mut alt = Vt::new(80, 24).unwrap();
        alt.write(b"before alt\r\n\x1b[?1049hINSIDE_ALT");
        assert!(alt.in_alt_screen());
        let alt_snap = alt.snapshot().unwrap();
        let mut restored_alt = Vt::new(80, 24).unwrap();
        restored_alt.restore(&alt_snap).unwrap();
        assert!(restored_alt.in_alt_screen());
        restored_alt.write(b"\x1b[?1049l");
        assert!(!restored_alt.in_alt_screen());
        assert!(restored_alt.text().unwrap().contains("before alt"));
    }

    #[test]
    fn vt_exposes_ghostty_identity_size_colors_and_sync_modes_across_restore() {
        use std::sync::{Arc, Mutex};
        extern "C" fn capture(ctx: *mut c_void, data: *const u8, len: usize) {
            let buf = unsafe { &*ctx.cast::<Arc<Mutex<Vec<u8>>>>() };
            buf.lock()
                .unwrap()
                .extend_from_slice(unsafe { std::slice::from_raw_parts(data, len) });
        }

        let captured = Arc::new(Mutex::new(Vec::<u8>::new()));
        let ctx = Box::into_raw(Box::new(captured.clone()));
        let mut vt = Vt::with_reply_pixels(120, 36, 1200, 720, Some(capture), ctx.cast()).unwrap();
        vt.set_identity(Some("ghostty"), Some("1.3.2-test"), Some("xterm-ghostty"))
            .unwrap();
        vt.set_theme(
            Some(true),
            Some([0xff, 0xff, 0xff]),
            Some([0x28, 0x2c, 0x34]),
            Some([0xaa, 0xbb, 0xcc]),
        )
        .unwrap();

        vt.write(
            b"\x1b[>q\x1b[c\x1b[>c\x1bP+q544e\x1b\\\x1b[?996n\x1b[14t\x1b[16t\x1b[18t\x1b]10;?\x07\x1b]11;?\x07\x1b]12;?\x07\x1b]7501;?\x07",
        );
        let replies = String::from_utf8_lossy(&captured.lock().unwrap()).into_owned();
        assert!(
            replies.contains("\x1bP>|ghostty 1.3.2-test\x1b\\"),
            "{replies:?}"
        );
        assert!(replies.contains("\x1b[?62;22;52c"), "{replies:?}");
        assert!(replies.contains("\x1b[>1;10;0c"), "{replies:?}");
        assert!(
            replies.contains("1+r544E=787465726D2D67686F73747479\x1b\\"),
            "{replies:?}"
        );
        assert!(replies.contains("\x1b[?997;1n"), "{replies:?}");
        assert!(replies.contains("\x1b[4;720;1200t"), "{replies:?}");
        assert!(replies.contains("\x1b[6;20;10t"), "{replies:?}");
        assert!(replies.contains("\x1b[8;36;120t"), "{replies:?}");
        assert!(
            replies.contains("\x1b]10;rgb:ffff/ffff/ffff\x07"),
            "{replies:?}"
        );
        assert!(
            replies.contains("\x1b]11;rgb:2828/2c2c/3434\x07"),
            "{replies:?}"
        );
        assert!(
            replies.contains("\x1b]12;rgb:aaaa/bbbb/cccc\x07"),
            "{replies:?}"
        );
        assert!(replies.contains("\x1b]7501;?:states="), "{replies:?}");

        vt.write(b"\x1b[?2026h\x1b[?1049h\x1b[?25l\x1b[?1000h");
        assert_eq!(vt.in_sync_and_screen().unwrap(), (true, true));
        assert_eq!(vt.ui_modes().unwrap(), (true, true, false, true));

        let snap = vt.snapshot().unwrap();
        captured.lock().unwrap().clear();
        vt.restore(&snap).unwrap();
        assert_eq!(vt.in_sync_and_screen().unwrap(), (true, true));
        vt.write(b"\x1b[?2026l\x1b[>q\x1b[18t");
        assert!(!vt.in_sync());
        let after = String::from_utf8_lossy(&captured.lock().unwrap()).into_owned();
        assert!(
            after.contains("\x1bP>|ghostty 1.3.2-test\x1b\\"),
            "{after:?}"
        );
        assert!(after.contains("\x1b[8;36;120t"), "{after:?}");
        drop(vt);
        unsafe { drop(Box::from_raw(ctx)) };
    }
}
