//! One terminal's emulation, on libghostty-vt (Ghostty's terminal engine).
//!
//! The server keeps one per pane (the state snapshots are made from and
//! queries are answered by); a client keeps one per terminal it shows,
//! rebuilt from the server's snapshot and fed the same output after it.
//! libghostty's handles are not `Send`: an [`Emulator`] lives on the thread
//! that made it (each server pane has an emulator thread; the app's live on
//! its engine thread).

pub use ghostty_vt;

use ghostty_vt::fmt::{Format, Formatter, FormatterOptions};
use ghostty_vt::style::{Palette as GhosttyPalette, RgbColor};
use ghostty_vt::terminal::{Event, Mode, Options, ProgressState, ScrollViewport};
use ghostty_vt::{Terminal, snapshot};

/// How terminal content is formatted for a reader.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextFormat {
    Text,
    Html,
    Vt,
}

/// What the emulator raised while taking output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EmuEvent {
    /// Bytes for the program: answers to its queries.
    Reply(Vec<u8>),
    Title(String),
    /// The shell's directory (OSC 7, a `file://` URI, or a path).
    Pwd(String),
    Bell,
    /// OSC 52 copy.
    Clipboard(String),
    /// OSC 9 / OSC 777.
    Notify { title: String, body: String },
    /// OSC 9;4: `None` removes the progress.
    Progress(Option<u8>),
}

/// Default colours: the 16 ANSI colours and foreground, background and
/// cursor. Programs' colour queries are answered from them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Palette {
    pub ansi: [(u8, u8, u8); 16],
    pub foreground: (u8, u8, u8),
    pub background: (u8, u8, u8),
    pub cursor: (u8, u8, u8),
}

impl Default for Palette {
    fn default() -> Self {
        let h = |v: u32| ((v >> 16) as u8, (v >> 8) as u8, v as u8);
        // Rex's Merino Dark.
        Palette {
            ansi: [
                h(0x3f454f),
                h(0xff5657),
                h(0x00be19),
                h(0xd68c00),
                h(0x3499ff),
                h(0xb276ff),
                h(0x00c6d3),
                h(0xa7b1bc),
                h(0x6b7380),
                h(0xff7b7c),
                h(0x3ddc4f),
                h(0xf2a92a),
                h(0x62b2ff),
                h(0xc89bff),
                h(0x3cdde8),
                h(0xe1eaf1),
            ],
            foreground: h(0xe1eaf1),
            background: h(0x0f1217),
            cursor: h(0x006fff),
        }
    }
}

fn rgb((r, g, b): (u8, u8, u8)) -> RgbColor {
    RgbColor { r, g, b }
}

/// The xterm 256-colour palette with `p`'s 16.
pub fn full_palette(p: &Palette) -> [(u8, u8, u8); 256] {
    let mut out = [(0u8, 0u8, 0u8); 256];
    out[..16].copy_from_slice(&p.ansi);
    for i in 16..232 {
        let n = (i - 16) as u8;
        let level = |v: u8| if v == 0 { 0 } else { 55 + v * 40 };
        out[i] = (level(n / 36), level((n / 6) % 6), level(n % 6));
    }
    for i in 232..256 {
        let v = 8 + (i as u8 - 232) * 10;
        out[i] = (v, v, v);
    }
    out
}

/// Bytes allowed per scrollback line: generous (about 10 bytes a cell at
/// 200 columns) so the exact line limit, not the byte budget, decides; the
/// byte budget only bounds memory.
const BYTES_PER_LINE: usize = 2048;

/// The cell size, in pixels, until a client gives its own.
pub const DEFAULT_CELL: (u16, u16) = (8, 16);

pub struct Emulator {
    term: Terminal,
    events: Vec<EmuEvent>,
    palette: Palette,
    cell: (u16, u16),
}

impl std::fmt::Debug for Emulator {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Emulator").field("cols", &self.cols()).field("rows", &self.rows()).finish()
    }
}

impl Emulator {
    /// A terminal of `cols` × `rows` keeping about `scrollback` lines.
    pub fn new(cols: u16, rows: u16, scrollback: usize) -> Self {
        let term = Terminal::new(Options {
            cols: cols.max(1),
            rows: rows.max(1),
            max_scrollback: scrollback.saturating_mul(BYTES_PER_LINE),
        })
        .expect("libghostty-vt terminal");
        let mut e = Emulator { term, events: Vec::new(), palette: Palette::default(), cell: DEFAULT_CELL };
        let _ = e.term.set_scrollback_max_lines(Some(scrollback + scrollback / 8 + 256));
        e.configure();
        e
    }

    /// Rebuilds a terminal from a server snapshot ([`Self::snapshot`]).
    pub fn from_snapshot(bytes: &[u8], scrollback: usize) -> Result<Self, String> {
        let mut term = snapshot::Decoder::from_slice(bytes).decode().map_err(|e| format!("snapshot: {e:?}"))?;
        let _ = term.set_scrollback_max_bytes(Some(scrollback.saturating_mul(BYTES_PER_LINE)));
        let _ = term.set_scrollback_max_lines(Some(scrollback + scrollback / 8 + 256));
        let mut e = Emulator { term, events: Vec::new(), palette: Palette::default(), cell: DEFAULT_CELL };
        e.configure();
        Ok(e)
    }

    fn configure(&mut self) {
        let _ = self.term.set_title_report(false);
        let _ = self.term.set_terminfo_name(Some("xterm-256color"));
        self.term.set_xtversion(Some(format!(
            "{} {}", crate::server::TERM_PROGRAM, crate::server::TERM_PROGRAM_VERSION
        )));
        self.term.set_clipboard_write_policy(ghostty_vt::terminal::ClipboardWritePolicy::Allow);
        self.term.set_size_reports(true);
        // Size queries go unanswered until the terminal is given a cell size.
        let _ = self.term.resize(self.cols(), self.rows(), self.cell.0.into(), self.cell.1.into());
        let _ = self.term.set_continuation_max_bytes(64 * 1024);
        self.apply_palette();
    }

    fn apply_palette(&mut self) {
        let p = &self.palette;
        let full = full_palette(p);
        let pal = GhosttyPalette(full.map(rgb));
        let _ = self.term.set_default_color_palette(Some(pal));
        let _ = self.term.set_default_fg_color(Some(rgb(p.foreground)));
        let _ = self.term.set_default_bg_color(Some(rgb(p.background)));
        let _ = self.term.set_default_cursor_color(Some(rgb(p.cursor)));
    }

    /// Sets the default colours (what OSC 4/10/11 queries answer and
    /// unstyled cells resolve to).
    pub fn set_palette(&mut self, palette: Palette) {
        if self.palette != palette {
            self.palette = palette;
            self.apply_palette();
        }
    }

    pub fn palette(&self) -> &Palette {
        &self.palette
    }

    /// Takes output of the program.
    pub fn feed(&mut self, bytes: &[u8]) {
        self.term.vt_write(bytes);
        for ev in self.term.events() {
            let e = match ev {
                Event::PtyWrite(b) => EmuEvent::Reply(b),
                Event::Bell => EmuEvent::Bell,
                Event::TitleChanged(t) => EmuEvent::Title(t),
                Event::PwdChanged(p) => EmuEvent::Pwd(p),
                Event::ClipboardWrite(c) => {
                    let text = c.contents.iter().find(|x| x.mime.starts_with("text")).or(c.contents.first());
                    EmuEvent::Clipboard(text.map(|x| String::from_utf8_lossy(&x.data).into_owned()).unwrap_or_default())
                }
                Event::DesktopNotification { title, body } => EmuEvent::Notify { title, body },
                Event::ProgressReport { state, progress } => {
                    EmuEvent::Progress(if matches!(state, ProgressState::Remove) { None } else { Some(progress.unwrap_or(0)) })
                }
                Event::RenderHold(_) => continue,
            };
            self.events.push(e);
        }
    }

    pub fn take_events(&mut self) -> Vec<EmuEvent> {
        std::mem::take(&mut self.events)
    }

    pub fn resize(&mut self, cols: u16, rows: u16) {
        let (cols, rows) = (cols.max(1), rows.max(1));
        if self.cols() == cols && self.rows() == rows {
            return;
        }
        let _ = self.term.resize(cols, rows, self.cell.0.into(), self.cell.1.into());
    }

    /// The size of a cell in pixels, as the client draws it: what size
    /// queries (CSI 14/16 t) answer, and what Kitty images are placed with.
    pub fn set_cell_size(&mut self, width: u16, height: u16) {
        let cell = (width.max(1), height.max(1));
        if self.cell == cell {
            return;
        }
        self.cell = cell;
        let _ = self.term.resize(self.cols(), self.rows(), cell.0.into(), cell.1.into());
    }

    pub fn cols(&self) -> u16 {
        self.term.cols().unwrap_or(80)
    }

    pub fn rows(&self) -> u16 {
        self.term.rows().unwrap_or(24)
    }

    pub fn terminal(&self) -> &Terminal {
        &self.term
    }

    pub fn terminal_mut(&mut self) -> &mut Terminal {
        &mut self.term
    }

    pub fn mode(&self, mode: Mode) -> bool {
        self.term.mode(mode).unwrap_or(false)
    }

    /// The alternate screen of full-screen programs is active.
    pub fn alt_screen(&self) -> bool {
        matches!(self.term.active_screen(), Ok(ghostty_vt::screen::Screen::Alternate))
    }

    /// The cursor sits at a shell prompt (OSC 133 marks).
    pub fn at_prompt(&self) -> bool {
        self.term.is_cursor_at_prompt().unwrap_or(false)
    }

    pub fn title(&self) -> String {
        self.term.title().map(str::to_owned).unwrap_or_default()
    }

    /// Lines of scrollback above the screen.
    pub fn history(&self) -> usize {
        self.term.scrollback_rows().unwrap_or(0)
    }

    /// Rows the viewport is scrolled back from the bottom.
    pub fn display_offset(&self) -> usize {
        match self.term.scrollbar() {
            Ok(s) => (s.total.saturating_sub(s.offset + s.len)) as usize,
            Err(_) => 0,
        }
    }

    pub fn scroll(&mut self, scroll: ScrollViewport) {
        self.term.scroll_viewport(scroll);
    }

    /// Clears the scrollback (and the screen with `screen`).
    pub fn clear(&mut self, screen: bool) {
        if screen {
            self.feed(b"\x1b[H\x1b[2J");
        }
        self.feed(b"\x1b[3J");
    }

    /// Everything as plain text: scrollback and screen, soft wraps joined,
    /// trailing blanks trimmed.
    pub fn text(&self) -> String {
        self.format(TextFormat::Text)
    }

    /// Everything in the requested format. Plain text joins soft wraps and
    /// trims trailing blanks; HTML and VT keep the screen geometry.
    pub fn format(&self, format: TextFormat) -> String {
        let (format, unwrap, trim) = match format {
            TextFormat::Text => (Format::Plain, true, true),
            TextFormat::Html => (Format::Html, false, false),
            TextFormat::Vt => (Format::Vt, false, false),
        };
        Formatter::new(&self.term, FormatterOptions::new().with_format(format).with_unwrap(unwrap).with_trim(trim))
            .and_then(|mut f| f.format_alloc())
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default()
    }

    /// The text of the screen's rows (the viewport), trailing blanks trimmed.
    pub fn screen_text(&self) -> Vec<String> {
        let all = self.text();
        let lines: Vec<&str> = all.split('\n').collect();
        let rows = self.rows() as usize;
        let start = lines.len().saturating_sub(rows);
        let mut out: Vec<String> = lines[start..].iter().map(|l| l.trim_end().to_owned()).collect();
        out.resize(rows.min(out.len().max(rows)), String::new());
        out
    }

    /// The whole terminal (both screens, scrollback, cursor, modes, colours,
    /// even a half-parsed sequence) as libghostty's snapshot, which
    /// [`Self::from_snapshot`] rebuilds exactly.
    pub fn snapshot(&self) -> Vec<u8> {
        snapshot::encode(&self.term).map(|b| b.to_vec()).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn feeds_and_reads_text() {
        let mut e = Emulator::new(20, 4, 100);
        e.feed(b"hello\r\nworld\x1b[31m red\x1b[0m");
        let t = e.text();
        assert!(t.starts_with("hello\nworld red"), "{t:?}");
    }

    #[test]
    fn formats_html_and_vt() {
        let mut e = Emulator::new(20, 4, 100);
        e.feed(b"\x1b[31mred\x1b[0m");
        let html = e.format(TextFormat::Html);
        assert!(html.contains("red") && html.contains("<"), "{html:?}");
        let vt = e.format(TextFormat::Vt);
        assert!(vt.contains("red") && vt.contains('\x1b'), "{vt:?}");
    }

    #[test]
    fn answers_device_queries() {
        let mut e = Emulator::new(20, 4, 100);
        e.feed(b"\x1b[6n");
        assert_eq!(e.take_events(), vec![EmuEvent::Reply(b"\x1b[1;1R".to_vec())]);
    }

    #[test]
    fn new_and_restored_terminals_identify_as_omg() {
        let term = Emulator::new(80, 24, 100);
        let restored = Emulator::from_snapshot(&term.snapshot(), 100).unwrap();
        let expected = format!("\x1bP>|OMG {}\x1b\\", crate::server::TERM_PROGRAM_VERSION);
        for mut emulator in [term, restored] {
            emulator.feed(b"\x1b[>0q");
            assert_eq!(emulator.take_events(), [EmuEvent::Reply(expected.as_bytes().to_vec())]);
        }
    }

    #[test]
    fn titles_directories_notifications_progress() {
        let mut e = Emulator::new(20, 4, 100);
        e.feed(b"\x1b]2;my title\x07\x1b]7;file://host/tmp/x\x07\x1b]9;Built\x07\x1b]9;4;1;40\x07\x07");
        let ev = e.take_events();
        assert!(ev.contains(&EmuEvent::Title("my title".into())), "{ev:?}");
        assert!(ev.iter().any(|x| matches!(x, EmuEvent::Pwd(p) if p.contains("/tmp/x"))), "{ev:?}");
        assert!(ev.iter().any(|x| matches!(x, EmuEvent::Notify { body, .. } if body == "Built")), "{ev:?}");
        assert!(ev.contains(&EmuEvent::Progress(Some(40))), "{ev:?}");
        assert!(ev.contains(&EmuEvent::Bell), "{ev:?}");
    }

    #[test]
    fn scrollback_counts_lines() {
        let mut e = Emulator::new(10, 2, 100);
        e.feed(b"a\r\nb\r\nc\r\nd");
        assert_eq!(e.history(), 2);
        assert_eq!(e.text().trim_end(), "a\nb\nc\nd");
    }

    #[test]
    fn snapshots_round_trip_both_screens() {
        let mut a = Emulator::new(30, 5, 1000);
        for i in 0..40 {
            a.feed(format!("line {i} 中文\r\n").as_bytes());
        }
        a.feed(b"$ vim\r\n\x1b[?1049h\x1b[2J\x1b[Hfull screen\x1b[?2004h\x1b[3;4H");
        let snap = a.snapshot();
        let mut b = Emulator::from_snapshot(&snap, 1000).unwrap();
        assert!(b.alt_screen());
        assert!(b.mode(Mode::BRACKETED_PASTE));
        assert_eq!(b.terminal().cursor_x().unwrap(), 3);
        // Leaving the alternate screen shows the primary one, scrollback and all.
        b.feed(b"\x1b[?1049l");
        a.feed(b"\x1b[?1049l");
        assert_eq!(a.text(), b.text());
        assert!(b.text().contains("line 0 中文"));
    }

    #[test]
    fn size_queries_answer_the_cell_size() {
        let mut e = Emulator::new(80, 24, 100);
        e.resize(100, 30);
        e.set_cell_size(7, 15);
        e.feed(b"\x1b[16t\x1b[14t");
        let replies: Vec<u8> = e
            .take_events()
            .into_iter()
            .filter_map(|ev| if let EmuEvent::Reply(b) = ev { Some(b) } else { None })
            .flatten()
            .collect();
        assert_eq!(String::from_utf8_lossy(&replies), "\x1b[6;15;7t\x1b[4;450;700t");
    }

    #[test]
    fn a_new_terminal_answers_the_default_cell_size() {
        let mut e = Emulator::new(80, 24, 100);
        e.set_cell_size(8, 16);
        e.resize(80, 24);
        e.feed(b"\x1b[16t");
        assert_eq!(e.take_events(), vec![EmuEvent::Reply(b"\x1b[6;16;8t".to_vec())]);
    }

    #[test]
    fn resize_reflows() {
        let mut e = Emulator::new(10, 3, 100);
        e.feed(b"0123456789abcdef");
        e.resize(20, 3);
        assert!(e.text().starts_with("0123456789abcdef"));
        assert_eq!(e.cols(), 20);
    }
}

#[cfg(test)]
mod scrollback_tests {
    use super::*;

    #[test]
    fn keeps_the_lines_asked_for_at_any_width() {
        for cols in [80u16, 200] {
            let mut e = Emulator::new(cols, 10, 3000);
            let line = format!("{}\r\n", "x".repeat(cols as usize - 1));
            for _ in 0..5000 {
                e.feed(line.as_bytes());
            }
            let kept = e.history();
            assert!((3000..=3700).contains(&kept), "{cols} columns kept {kept} lines");
        }
    }
}
