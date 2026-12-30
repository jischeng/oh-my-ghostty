//! `NexTerminal`: one pane's terminal, drawn from this client's libghostty
//! terminal.
//!
//! Each screen row is a canvas bound to that row's paint. On each display
//! frame with new output, libghostty's render state says which rows changed;
//! only their paint is rebuilt, and a canvas whose paint is unchanged is not
//! drawn again. The cursor, an input method's composition and the scrollbar
//! are views over the rows, so a blinking cursor never redraws text, nor
//! does one gliding to its next cell: its place is an animated value.
//!
//! Keys: text and input-method composition come through a hidden input on
//! the cursor's cell; keys without text are bound while the terminal has the
//! keyboard and encoded by libghostty (legacy or the Kitty keyboard
//! protocol, as the program asked). The mouse selects through libghostty's
//! selection gestures (word on a double press, line on a triple, a rectangle
//! with Alt), extends with Shift, reports to programs that track the mouse
//! (Shift overrides), scrolls the scrollback (or sends arrows on the
//! alternate screen) and opens links: with a click, or with Ctrl (Cmd)
//! held where the program takes the mouse.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::{Duration, Instant};

use nsh_base::input;
use nsh_core::JsonValue;
use nsh_core::canvas::{CanvasTextAlign, CanvasTextBaseline};
use nsh_core::keymap::Modifiers;
use nsh_core::prelude::*;
use nex_core::emu::ghostty_vt::key::{self as gkey, Mods};
use nex_core::emu::ghostty_vt::mouse;
use nex_core::emu::ghostty_vt::screen::RowSemanticPrompt;
use nex_core::emu::ghostty_vt::search::{Scroll as SearchScroll, Search};
use nex_core::emu::ghostty_vt::selection::FormatOptions;
use nex_core::emu::ghostty_vt::selection::gesture::{DragEvent, Gesture, Geometry as GestureGeometry, PressEvent as GPress, ReleaseEvent};
use nex_core::emu::ghostty_vt::terminal::{Mode, Point as GPoint, PointCoordinate, PointSpace, ScrollViewport};
use nex_core::emu::ghostty_vt::{focus, paste};
use nex_core::proto::PaneId;

use crate::draw::{self, Metrics};
use crate::files;
use crate::keys::{self, Binding, MouseGeometry};
use crate::paint::{Highlights, Theme};
use crate::store::{PaneTerm, RowSlot, invalidate, store};

mod paths;

/// The props of [`NexTerminal`].
#[derive(Clone, PartialEq, Props)]
pub struct NexTerminalProps {
    /// The pane (terminal) to show, by the server's id.
    pub pane: Prop<f64>,
    /// The font family, a CSS list (default the platform's monospaced).
    pub font_family: Prop<Option<SharedString>>,
    /// The font size in points (default 12).
    #[prop(default = 12.0)]
    pub font_size: Prop<f64>,
    /// Line height as a multiple of the font size (default 1.2).
    #[prop(default = 1.2)]
    pub line_height: Prop<f64>,
    /// Extra points between characters (default 0).
    #[prop(default = 0.0)]
    pub letter_spacing: Prop<f64>,
    /// Points of padding left and right of the cells (default 10).
    #[prop(default = 10.0)]
    pub padding_x: Prop<f64>,
    /// Points of padding above and below the cells (default 6).
    #[prop(default = 6.0)]
    pub padding_y: Prop<f64>,
    /// The terminal's colours: `{ foreground, background, cursor,
    /// cursorText, selectionBackground, selectionForeground, ansi,
    /// matchBackground, currentMatchBackground, minimumContrast }`.
    pub theme: Prop<JsonValue>,
    /// `block`, `bar` or `underline` (default block), unless the program
    /// asks for another.
    pub cursor_shape: Prop<Option<SharedString>>,
    /// The cursor blinks while the terminal has the keyboard.
    #[prop(default = true)]
    pub cursor_blink: Prop<bool>,
    /// Blink interval in milliseconds (default 600; 0 disables blinking).
    #[prop(default = 600.0)]
    pub cursor_blink_ms: Prop<f64>,
    /// Bar width, underline height and hollow outline thickness, in points (1–6, default 2).
    #[prop(default = 2.0)]
    pub cursor_thickness: Prop<f64>,
    /// Draw the cursor with rounded corners (default off).
    #[prop(default = false)]
    pub cursor_rounded: Prop<bool>,
    /// Ignore program DECSCUSR requests to change cursor shape (default off).
    #[prop(default = false)]
    pub force_cursor_style: Prop<bool>,
    /// How macOS Option behaves on printable keys: `"auto"` (Alt on U.S.
    /// layouts, special keys elsewhere), `"alt"` or `"special"`.
    pub option_as_alt: Prop<Option<SharedString>>,
    /// Smooth sub-line vertical offset when scrolling scrollback with a
    /// trackpad or wheel (default on).
    #[prop(default = true)]
    pub smooth_scrolling: Prop<bool>,
    /// How long the cursor takes to glide to a new cell, in milliseconds
    /// (a spring's response); 0 (the default): it jumps. With less motion
    /// asked of the system it jumps too.
    #[prop(default = 0.0)]
    pub cursor_glide: Prop<f64>,
    /// This is the focused pane of its tab: it shows a solid cursor.
    #[prop(default = true)]
    pub active: Prop<bool>,
    /// How much the terminal fades into its background, 0–1 (inactive
    /// panes, a find in progress).
    #[prop(default = 0.0)]
    pub dim: Prop<f64>,
    /// How opaque the terminal's own background is, 0–1 (default 1). Below
    /// 1 what is behind the view (a window's glass) shows through the cells
    /// that keep the default background; coloured cells stay opaque.
    #[prop(default = 1.0)]
    pub background_opacity: Prop<f64>,
    /// Highlights every match of this text (ASCII letters match either case).
    pub search: Prop<Option<SharedString>>,
    /// Kept for compatibility: libghostty matches the text as written.
    #[prop(default = false)]
    pub search_regex: Prop<bool>,
    /// Report the selection as soon as it ends (`onCopy`).
    #[prop(default = false)]
    pub copy_on_select: Prop<bool>,
    /// The modifier that drags the pane instead of selecting ("super",
    /// "alt", "ctrl", "ctrl+shift": Omarchy's Super-drag); none: presses
    /// select.
    pub pane_drag_modifier: Prop<Option<SharedString>>,
    /// Send focus in/out reports to programs that ask (default on).
    #[prop(default = true)]
    pub report_focus: Prop<bool>,
    /// Whether a press on a link reports it (`onOpenLink`; default on).
    #[prop(default = true)]
    pub open_links: Prop<bool>,
    /// What screen readers call it.
    pub accessibility_label: Prop<Option<SharedString>>,
}

/// The events of a [`NexTerminal`].
#[derive(Debug, Clone, PartialEq, Event)]
pub enum NexTerminalEvent {
    /// A press in the terminal: the app focuses its pane.
    Press,
    /// The terminal got or lost the keyboard.
    #[args(focused)]
    FocusChange(bool),
    /// A secondary press, at this point in the terminal.
    #[args(x, y)]
    ContextMenu(f64, f64),
    /// What a search found: how many matches, and which is current (-1).
    #[args(count, current)]
    SearchResults(f64, f64),
    /// Whether text is selected.
    #[args(selected)]
    SelectionChange(bool),
    /// A selection ended: its text (the app copies it when it wants to).
    #[args(text)]
    Copy(SharedString),
    /// A link was opened (a click, or Ctrl/Cmd-press): its target.
    #[args(url)]
    OpenLink(SharedString),
    /// A file reference belongs to the pane and attachment under the press.
    #[args(path, line, pane, generation, server)]
    OpenFile(SharedString, f64, f64, SharedString, f64),
    /// The terminal's size in cells, as laid out here.
    #[args(cols, rows)]
    Resize(f64, f64),
    /// How many rows the view is scrolled back from the bottom.
    #[args(offset)]
    Scrolled(f64),
    /// The pointer came over the terminal, or left it: its pane is hovered
    /// (the pointer over this native view is its own, not its parent's).
    #[args(hovered)]
    Hover(bool),
    /// A press with the pane-drag modifier drags the pane: `phase` is
    /// "start", "move" or "end", at a point of the page.
    #[args(phase, x, y)]
    PaneDrag(SharedString, f64, f64),
    /// Files are dragged over the terminal (`over`), or no longer.
    #[args(over)]
    FileDrag(bool),
}

/// The methods of a [`NexTerminal`]'s ref.
pub struct NexTerminalApi {
    t: View_,
}

#[methods]
impl NexTerminalApi {
    /// Takes the keyboard focus.
    pub fn focus(&self) {
        self.t.sink.focus();
    }

    /// The selected text ("" when nothing is selected).
    pub fn selection(&self) -> String {
        self.t.selection_text()
    }

    /// Whether anything is selected.
    pub fn has_selection(&self) -> bool {
        let t = self.t.term();
        let emu = t.emu.borrow();
        emu.terminal().selection().ok().flatten().is_some()
    }

    /// Whether the program takes the mouse (Claude Code's full-screen view):
    /// a drag then selects in the program, not here.
    pub fn tracks_mouse(&self) -> bool {
        self.t.tracking()
    }

    /// Selects everything, scrollback included.
    pub fn select_all(&self) {
        let t = self.t.term();
        {
            let emu = t.emu.borrow();
            let term = emu.terminal();
            if let Ok(Some(sel)) = term.select_all() {
                let _ = term.set_selection(Some(&sel));
            }
        }
        self.t.selection_changed();
    }

    /// Forgets the selection.
    pub fn clear_selection(&self) {
        self.t.clear_selection();
    }

    /// Sends `text` as a paste (bracketed when the program asks, with
    /// control characters that could end the bracket made harmless).
    pub fn paste(&self, text: String) {
        self.t.paste(&text);
    }

    /// Pastes the paths of the files at `uris` (`file:` URLs), as a drop of
    /// them does.
    pub fn paste_files(&self, uris: Vec<String>) {
        self.t.paste(&files::text_of(&uris));
    }

    /// Sends `text` to the program as typed.
    pub fn send_text(&self, text: String) {
        self.t.send(text.as_bytes());
    }

    /// Moves to the next match of the search (`backwards` for the previous).
    pub fn find_next(&self, backwards: bool) {
        self.t.step_match(backwards);
    }

    /// Scrolls by `lines` (negative: up into the scrollback).
    pub fn scroll_lines(&self, lines: f64) {
        self.t.scroll(ScrollViewport::Delta(lines as isize));
    }

    /// Scrolls a page up (`up`) or down.
    pub fn scroll_page(&self, up: bool) {
        let rows = self.t.term().emu.borrow().rows() as isize;
        self.t.scroll(ScrollViewport::Delta(if up { -(rows - 1) } else { rows - 1 }));
    }

    /// Back to the bottom.
    pub fn scroll_to_bottom(&self) {
        self.t.scroll(ScrollViewport::Bottom);
    }

    /// Up to the top of the scrollback.
    pub fn scroll_to_top(&self) {
        self.t.scroll(ScrollViewport::Top);
    }

    /// Scrolls to the previous (`up`) or next shell prompt, by the prompt
    /// marks the shell wrote (OSC 133), without sending input.
    pub fn scroll_to_prompt(&self, up: bool) {
        self.t.jump_prompt(up);
    }

    /// The text of the scrollback and screen.
    pub fn text(&self) -> String {
        self.t.term().emu.borrow().text()
    }

    /// The visible screen's text, one string per row.
    pub fn screen(&self) -> Vec<String> {
        self.t.term().emu.borrow().screen_text()
    }
}

#[derive(Clone, Copy, PartialEq)]
enum DragKind {
    Select,
    Report(mouse::Button),
    /// The pane itself, dragged with its modifier held.
    Pane,
    /// The terminal scrollbar thumb, dragged vertically.
    Scrollbar { grab_offset: f32, thumb_h: f32 },
}

const SCROLLBAR_HIT_WIDTH: f32 = 14.0;
const SCROLLBAR_MIN_THUMB_PX: f32 = 24.0;
const SCROLLBAR_TRACK_INSET_Y: f32 = 4.0;

/// Scrollbar thumb `(top_px, height_px)` inside a terminal view of height `view_h`.
fn scrollbar_thumb(offset: usize, history: usize, rows: usize, view_h: f32) -> Option<(f32, f32)> {
    if history == 0 || view_h <= SCROLLBAR_TRACK_INSET_Y * 2.0 + 1.0 {
        return None;
    }
    let track_h = view_h - SCROLLBAR_TRACK_INSET_Y * 2.0;
    let total = (history + rows.max(1)) as f32;
    let thumb_h = ((rows.max(1) as f32 / total) * track_h)
        .max(SCROLLBAR_MIN_THUMB_PX.min(track_h))
        .min(track_h);
    let travel = (track_h - thumb_h).max(0.0);
    let progress = (history.saturating_sub(offset.min(history))) as f32 / history as f32;
    let top = SCROLLBAR_TRACK_INSET_Y + progress * travel;
    Some((top, thumb_h))
}

/// Target scrollback top row (`0` = top of history, `history` = live bottom) for
/// a dragged thumb whose top edge is at `thumb_top_px`.
fn scrollbar_row_for_top(thumb_top_px: f32, thumb_h: f32, history: usize, view_h: f32) -> usize {
    if history == 0 {
        return 0;
    }
    let track_h = (view_h - SCROLLBAR_TRACK_INSET_Y * 2.0).max(1.0);
    let travel = (track_h - thumb_h).max(0.0);
    if travel <= 0.0 {
        return history;
    }
    let progress = ((thumb_top_px - SCROLLBAR_TRACK_INSET_Y) / travel).clamp(0.0, 1.0);
    (progress * history as f32).round() as usize
}

thread_local! {
    /// The terminal under the pointer, told when the modifiers change.
    static HOVERED: RefCell<Option<Rc<dyn Fn(&Modifiers)>>> = RefCell::new(None);
}

fn hovered_modifiers_changed(mods: &Modifiers) {
    if let Some(f) = HOVERED.with(|c| c.borrow().clone()) {
        f(mods);
    }
}

#[derive(Clone, PartialEq, Eq)]
enum Link {
    Url(String),
    File { path: String, line: u32, pane: PaneId, generation: String, server: u32 },
}

/// The view's state.
#[derive(Clone)]
struct View_ {
    pane: Rc<Cell<PaneId>>,
    termref: Rc<RefCell<Option<Rc<PaneTerm>>>>,
    cx: Scope<NexTerminalEvent>,
    sink: ElementRef,
    focused: Signal<bool>,
    /// The open hand over a pane its modifier would drag, the closed hand
    /// while one is dragged (it's the pane that moves, not text to select);
    /// else the text cursor.
    pane_cursor: Signal<Cursor>,
    /// The pointer is over this terminal.
    hovered: Rc<Cell<bool>>,
    composition: Signal<Option<String>>,
    metrics: Memo<Metrics>,
    pad: Memo<(f32, f32)>,
    size: Rc<Cell<(f32, f32)>>,
    view_h: Signal<f32>,
    scrollbar_hover: Signal<bool>,
    scrollbar_dragging: Signal<bool>,
    blink_on: Signal<bool>,
    drag: Rc<Cell<Option<DragKind>>>,
    sink_sent: Rc<RefCell<String>>,
    /// The hidden input's text as last reported, sent or not.
    sink_latest: Rc<RefCell<String>>,
    composing: Rc<Cell<bool>>,
    wheel_acc: Rc<Cell<f32>>,
    scroll_sub_y: Signal<f32>,
    smooth_scrolling: Memo<bool>,
    last_cell: Rc<Cell<(u16, u16)>>,
    report_focus: Memo<bool>,
    pane_drag_modifier: Memo<Option<SharedString>>,
    open_links: Memo<bool>,
    /// The link under the press, opened if it ends as a click.
    pressed_link: Rc<RefCell<Option<Link>>>,
    key_encoder: Rc<RefCell<gkey::Encoder>>,
    mouse_encoder: Rc<RefCell<mouse::Encoder>>,
    gesture: Rc<RefCell<Gesture>>,
    search: Rc<RefCell<Option<Search>>>,
    epoch: Instant,
}

fn mods_of(m: &Modifiers) -> Mods {
    let mut out = Mods::empty();
    if m.shift {
        out |= Mods::SHIFT;
    }
    if m.alt {
        out |= Mods::ALT;
    }
    if m.ctrl {
        out |= Mods::CTRL;
    }
    if m.cmd {
        out |= Mods::SUPER;
    }
    out
}

fn viewport(col: u16, row: u16) -> GPoint {
    GPoint::Viewport(PointCoordinate { x: col, y: row as u32 })
}

impl View_ {
    fn term(&self) -> Rc<PaneTerm> {
        let id = self.pane.get();
        if let Some(t) = self.termref.borrow().as_ref()
            && t.id == id
        {
            return t.clone();
        }
        let t = store().term(id);
        *self.termref.borrow_mut() = Some(t.clone());
        t
    }

    fn send(&self, data: &[u8]) {
        let t = self.term();
        // Typing ends a scrollback view.
        if t.emu.borrow().display_offset() != 0 || self.scroll_sub_y.get_untracked() != 0.0 {
            t.emu.borrow_mut().scroll(ScrollViewport::Bottom);
            self.wheel_acc.set(0.0);
            self.scroll_sub_y.set(0.0);
            invalidate(t.id, false);
            self.cx.emit(NexTerminalEvent::Scrolled(0.0));
        }
        self.blink_on.set(true);
        store().input(t.id, data.to_vec());
    }

    fn send_key(&self, b: &Binding) {
        let bytes = {
            let t = self.term();
            let emu = t.emu.borrow();
            keys::encode(&mut self.key_encoder.borrow_mut(), emu.terminal(), b)
        };
        if !bytes.is_empty() {
            self.send(&bytes);
        }
    }

    /// Pastes the paths of files copied in a file manager, else the text;
    /// with neither (an image), sends Ctrl+V instead, as
    /// Windows Terminal does, so a program that pastes images itself (Claude
    /// Code, for one) reads the clipboard on its own.
    fn paste_or_key(&self, text: &str, uris: &[String]) {
        let files = files::text_of(uris);
        if !files.is_empty() {
            // The text beside them is only their names.
            self.paste(&files);
        } else if text.is_empty() {
            self.send(&[0x16]);
        } else {
            self.paste(text);
        }
    }

    /// Files, or a page's image or link, dropped here: their paths go in as
    /// a paste, with a space for what follows.
    fn dropped(&self, e: &FileDropEvent) {
        self.cx.emit(NexTerminalEvent::FileDrag(false));
        let mut uris = e.uris.clone();
        match files::keep(&e.files) {
            Ok(kept) => uris.extend(kept),
            Err(err) => log::warn!("could not keep a dropped file: {err}"),
        }
        let mut words = vec![files::text_of(&uris)];
        words.extend(e.links.iter().cloned());
        words.retain(|w| !w.is_empty());
        if words.is_empty() {
            return;
        }
        self.sink.focus();
        self.cx.emit(NexTerminalEvent::Press);
        self.paste(&format!("{} ", words.join(" ")));
    }

    fn paste(&self, text: &str) {
        let t = self.term();
        let bracketed = t.emu.borrow().mode(Mode::BRACKETED_PASTE);
        let mut data = text.replace("\r\n", "\r").replace('\n', "\r").into_bytes();
        let mut buf = vec![0u8; data.len() * 2 + 32];
        match paste::encode(&mut data, bracketed, &mut buf) {
            Ok(n) => self.send(&buf[..n]),
            Err(_) => self.send(text.as_bytes()),
        }
    }

    fn scroll(&self, scroll: ScrollViewport) {
        let reset_sub = !matches!(scroll, ScrollViewport::Delta(_));
        let t = self.term();
        let offset = {
            let mut emu = t.emu.borrow_mut();
            emu.scroll(scroll);
            emu.display_offset()
        };
        if reset_sub || offset == 0 {
            self.wheel_acc.set(0.0);
            self.scroll_sub_y.set(0.0);
        }
        invalidate(t.id, false);
        self.cx.emit(NexTerminalEvent::Scrolled(offset as f64));
    }

    fn selection_text(&self) -> String {
        let t = self.term();
        let emu = t.emu.borrow();
        emu.terminal()
            .format_selection_alloc(FormatOptions::new())
            .ok()
            .flatten()
            .map(|b| String::from_utf8_lossy(&b).trim_end_matches('\n').to_owned())
            .unwrap_or_default()
    }

    fn clear_selection(&self) {
        let _ = self.term().emu.borrow().terminal().set_selection(None);
        self.selection_changed();
    }

    fn selection_changed(&self) {
        let t = self.term();
        let has = t.emu.borrow().terminal().selection().ok().flatten().is_some();
        invalidate(t.id, true);
        self.cx.emit(NexTerminalEvent::SelectionChange(has));
    }

    /// The viewport cell under `pos` (view points), clamped to the screen.
    fn cell_at(&self, pos: Point<Points>) -> (u16, u16) {
        let m = self.metrics.get_untracked();
        let (px_, py_) = self.pad.get_untracked();
        let t = self.term();
        let emu = t.emu.borrow();
        let (cols, rows) = (emu.cols(), emu.rows());
        let x = (pos.x.0 - px_).max(0.0);
        let y = (pos.y.0 - py_ - self.scroll_sub_y.get_untracked()).max(0.0);
        let col = ((x / m.cell_w) as u16).min(cols.saturating_sub(1));
        let row = ((y / m.line_h) as u16).min(rows.saturating_sub(1));
        (col, row)
    }

    /// In device pixels, the unit the cell size is given to programs in.
    fn geometry(&self) -> MouseGeometry {
        let m = self.metrics.get_untracked();
        let (px_, py_) = self.pad.get_untracked();
        let (w, h) = self.size.get();
        let r = pixel_ratio();
        MouseGeometry { width: w * r, height: h * r, cell_w: m.cell_w * r, cell_h: m.line_h * r, pad_x: px_ * r, pad_y: py_ * r }
    }

    /// The surface the selection gesture measures drags against.
    fn gesture_geometry(&self) -> GestureGeometry {
        let m = self.metrics.get_untracked();
        let (px_, _) = self.pad.get_untracked();
        let (_, h) = self.size.get();
        let cols = self.term().emu.borrow().cols() as u32;
        GestureGeometry {
            columns: cols.max(1),
            cell_width: keys::whole_cell(m.cell_w) as u32,
            padding_left: px_ as u32,
            screen_height: (h as u32).max(1),
        }
    }

    /// Where `pos` is for the selection gesture, in `gesture_geometry`'s cells.
    fn gesture_position(&self, pos: Point<Points>) -> (f64, f64) {
        let (px_, _) = self.pad.get_untracked();
        (keys::in_whole_cells(pos.x.0, px_, self.metrics.get_untracked().cell_w) as f64, pos.y.0 as f64)
    }

    fn tracking(&self) -> bool {
        self.term().emu.borrow().terminal().is_mouse_tracking().unwrap_or(false)
    }

    fn report(&self, action: mouse::Action, button: Option<mouse::Button>, mods: &Modifiers, pos: Point<Points>) {
        let t = self.term();
        let bytes = {
            let emu = t.emu.borrow();
            keys::mouse_report(
                &mut self.mouse_encoder.borrow_mut(),
                emu.terminal(),
                self.geometry(),
                action,
                button,
                mods_of(mods),
                pos.x.0 * pixel_ratio(),
                pos.y.0 * pixel_ratio(),
            )
        };
        if let Some(b) = bytes {
            store().input(t.id, b);
        }
    }

    /// Whether `mods` are the pane-drag modifier the app set.
    fn pane_drag_held(&self, mods: &nsh_core::keymap::Modifiers) -> bool {
        match self.pane_drag_modifier.get_untracked().as_deref() {
            Some("super") => mods.cmd,
            Some("alt") => mods.alt && !mods.ctrl,
            Some("ctrl") => mods.ctrl && !mods.alt,
            Some("ctrl+shift") => mods.ctrl && mods.shift,
            _ => false,
        }
    }

    /// The modifier went down or up with the pointer still: the hovered
    /// pane's cursor follows (open hand while it is held), without waiting
    /// for the mouse to move.
    fn modifiers_changed(&self, mods: &Modifiers) {
        if !self.hovered.get() || self.drag.get().is_some() {
            return;
        }
        let now = self.pane_cursor.get_untracked();
        if self.pane_drag_held(mods) {
            if now != Cursor::Grab {
                self.pane_cursor.set(Cursor::Grab);
            }
        } else if now == Cursor::Grab {
            self.pane_cursor.set(Cursor::Text);
        }
    }

    fn emit_pane_drag(&self, phase: &str, at: Point<Points>) {
        self.cx.emit(NexTerminalEvent::PaneDrag(SharedString::from(phase.to_owned()), at.x.0 as f64, at.y.0 as f64));
    }

    fn in_scrollbar_track(&self, pos: Point<Points>) -> bool {
        let (w, _) = self.size.get();
        w > 0.0 && pos.x.0 >= w - SCROLLBAR_HIT_WIDTH
    }

    fn scrollbar_state(&self) -> Option<(usize, usize, usize, f32)> {
        let t = self.term();
        if t.emu.borrow().alt_screen() {
            return None;
        }
        let (offset, history, rows) = t.scroll.get_untracked();
        let h = self.size.get().1;
        if history == 0 || h <= 0.0 {
            return None;
        }
        Some((offset, history, rows, h))
    }

    fn drag_scrollbar_to(&self, thumb_top_px: f32, thumb_h: f32) {
        let Some((offset, history, _, h)) = self.scrollbar_state() else {
            return;
        };
        let row = scrollbar_row_for_top(thumb_top_px, thumb_h, history, h);
        let target_offset = history.saturating_sub(row);
        if target_offset != offset || self.scroll_sub_y.get_untracked() != 0.0 {
            self.scroll(if row >= history { ScrollViewport::Bottom } else { ScrollViewport::Row(row) });
        }
    }

    fn press_down(&self, e: &PressEvent) {
        self.sink.focus();
        self.cx.emit(NexTerminalEvent::Press);
        if self.in_scrollbar_track(e.position)
            && let Some((offset, history, rows, h)) = self.scrollbar_state()
            && let Some((top, thumb_h)) = scrollbar_thumb(offset, history, rows, h)
        {
            let y = e.position.y.0;
            let grab_offset = if y >= top && y <= top + thumb_h {
                y - top
            } else {
                let centered = thumb_h * 0.5;
                self.drag_scrollbar_to(y - centered, thumb_h);
                centered
            };
            self.drag.set(Some(DragKind::Scrollbar { grab_offset, thumb_h }));
            self.scrollbar_hover.set(true);
            self.scrollbar_dragging.set(true);
            self.pane_cursor.set(Cursor::Default);
            return;
        }
        let mods = e.modifiers;
        let (col, row) = self.cell_at(e.position);
        // Ctrl/Cmd-press opens a link, also where the program has the mouse.
        self.pressed_link.take();
        if e.clicks <= 1 && self.open_links.get_untracked() {
            let link = self.link_at(col, row);
            if mods.ctrl || mods.cmd {
                if let Some(url) = link {
                    self.open_link(url);
                    return;
                }
            } else if !mods.shift && !mods.alt {
                // A click does too, once let go without selecting.
                *self.pressed_link.borrow_mut() = link;
            }
        }
        // The pane-drag modifier held: the pane moves, nothing is selected.
        // Before the program's mouse: with the mouse tracked (Claude Code's
        // full-screen view), the press would go to it and the pane stay put.
        // (With Alt or Ctrl as the modifier, that click no longer reaches
        // the program while there is more than one pane.)
        if self.pane_drag_held(&mods) {
            self.drag.set(Some(DragKind::Pane));
            self.pane_cursor.set(Cursor::Grabbing);
            self.emit_pane_drag("start", e.page_position);
            return;
        }
        if self.tracking() && !mods.shift {
            // The program has the click, which ends Nex's own selection too
            // (Select All, a Shift-drag): nothing else would.
            if self.term().emu.borrow().terminal().selection().ok().flatten().is_some() {
                self.clear_selection();
            }
            self.drag.set(Some(DragKind::Report(mouse::Button::Left)));
            self.last_cell.set(self.cell_at(e.position));
            self.report(mouse::Action::Press, Some(mouse::Button::Left), &mods, e.position);
            return;
        }
        let (gx, gy) = self.gesture_position(e.position);
        let t = self.term();
        {
            let emu = t.emu.borrow();
            let term = emu.terminal();
            let Ok(grid) = term.grid_ref(viewport(col, row)) else { return };
            if mods.shift && e.clicks <= 1 && term.selection().ok().flatten().is_some() {
                // Extend the selection to here.
                if let Ok(mut drag) = DragEvent::new() {
                    let _ = drag.set_position(gx, gy);
                    if let Ok(Some(sel)) = drag.apply(&mut self.gesture.borrow_mut(), term, grid, self.gesture_geometry()) {
                        let _ = term.set_selection(Some(&sel));
                    }
                }
            } else if let Ok(mut press) = GPress::new() {
                let _ = press.set_position(gx, gy);
                let _ = press.set_time(self.epoch.elapsed());
                let _ = press.set_repeat_interval(Duration::from_millis(500));
                let _ = press.set_repeat_distance(6.0);
                match press.apply(&mut self.gesture.borrow_mut(), term, grid) {
                    Ok(Some(sel)) => {
                        let _ = term.set_selection(Some(&sel));
                    }
                    _ => {
                        let _ = term.set_selection(None);
                    }
                }
            }
        }
        self.drag.set(Some(DragKind::Select));
        self.selection_changed();
    }

    fn mouse_move(&self, e: &MouseEvent) {
        if let Some(DragKind::Pane) = self.drag.get() {
            self.emit_pane_drag("move", e.page_position);
            return;
        }
        if let Some(DragKind::Scrollbar { grab_offset, thumb_h }) = self.drag.get() {
            self.drag_scrollbar_to(e.position.y.0 - grab_offset, thumb_h);
            if self.pane_cursor.get_untracked() != Cursor::Default {
                self.pane_cursor.set(Cursor::Default);
            }
            return;
        }
        // The modifier held over the terminal: the pane can be grabbed.
        let grab = e.pressed_button.is_none() && self.pane_drag_held(&e.modifiers);
        let over_sb = e.pressed_button.is_none() && self.scrollbar_state().is_some() && self.in_scrollbar_track(e.position);
        if self.scrollbar_hover.get_untracked() != over_sb {
            self.scrollbar_hover.set(over_sb);
        }
        let (col, row) = self.cell_at(e.position);
        let held = e.modifiers.ctrl || e.modifiers.cmd;
        let want = if over_sb {
            Cursor::Default
        } else if grab {
            Cursor::Grab
        } else if e.pressed_button.is_none() && self.open_links.get_untracked() && (held || !self.tracking()) && self.link_at(col, row).is_some() {
            Cursor::Pointer
        } else {
            Cursor::Text
        };
        if self.pane_cursor.get_untracked() != want {
            self.pane_cursor.set(want);
        }
        match self.drag.get() {
            Some(DragKind::Select) if e.pressed_button.is_some() => {
                let t = self.term();
                // Dragging past the top or bottom scrolls.
                let (_, py_) = self.pad.get_untracked();
                let m = self.metrics.get_untracked();
                let rows = t.emu.borrow().rows() as f32;
                let y = e.position.y.0 - py_;
                if y < 0.0 {
                    t.emu.borrow_mut().scroll(ScrollViewport::Delta(-1));
                } else if y > rows * m.line_h {
                    t.emu.borrow_mut().scroll(ScrollViewport::Delta(1));
                }
                let (gx, gy) = self.gesture_position(e.position);
                {
                    let emu = t.emu.borrow();
                    let term = emu.terminal();
                    if let (Ok(grid), Ok(mut drag)) = (term.grid_ref(viewport(col, row)), DragEvent::new()) {
                        let _ = drag.set_position(gx, gy);
                        let _ = drag.set_rectangle(e.modifiers.alt);
                        if let Ok(Some(sel)) = drag.apply(&mut self.gesture.borrow_mut(), term, grid, self.gesture_geometry()) {
                            let _ = term.set_selection(Some(&sel));
                        }
                    }
                }
                invalidate(t.id, true);
            }
            Some(DragKind::Report(button)) => {
                if self.last_cell.get() != (col, row) {
                    self.last_cell.set((col, row));
                    self.report(mouse::Action::Motion, Some(button), &e.modifiers, e.position);
                }
            }
            _ => {
                if self.tracking() && self.last_cell.get() != (col, row) {
                    self.last_cell.set((col, row));
                    self.report(mouse::Action::Motion, None, &e.modifiers, e.position);
                }
            }
        }
    }

    fn mouse_up(&self, e: &MouseEvent) {
        if let Some(DragKind::Pane) = self.drag.get() {
            self.drag.set(None);
            self.pane_cursor.set(if self.pane_drag_held(&e.modifiers) { Cursor::Grab } else { Cursor::Text });
            self.emit_pane_drag("end", e.page_position);
            return;
        }
        if let Some(DragKind::Scrollbar { .. }) = self.drag.get() {
            self.drag.set(None);
            self.scrollbar_dragging.set(false);
            let over_sb = self.scrollbar_state().is_some() && self.in_scrollbar_track(e.position);
            self.scrollbar_hover.set(over_sb);
            self.pane_cursor.set(if over_sb {
                Cursor::Default
            } else if self.pane_drag_held(&e.modifiers) {
                Cursor::Grab
            } else {
                Cursor::Text
            });
            return;
        }
        match self.drag.take() {
            Some(DragKind::Report(button)) => {
                self.report(mouse::Action::Release, Some(button), &e.modifiers, e.position);
            }
            Some(DragKind::Select) => {
                let (col, row) = self.cell_at(e.position);
                let t = self.term();
                {
                    let emu = t.emu.borrow();
                    let term = emu.terminal();
                    if let Ok(mut release) = ReleaseEvent::new() {
                        let _ = release.apply(&mut self.gesture.borrow_mut(), term, term.grid_ref(viewport(col, row)).ok());
                    }
                }
                self.selection_changed();
                let text = self.selection_text();
                let pressed = self.pressed_link.take();
                if !text.is_empty() {
                    self.cx.emit(NexTerminalEvent::Copy(text.into()));
                } else if let Some(url) = pressed
                    && self.link_at(col, row).as_ref() == Some(&url)
                {
                    self.open_link(url);
                }
            }
            // Ended above.
            Some(DragKind::Pane | DragKind::Scrollbar { .. }) | None => {}
        }
    }

    fn wheel(&self, e: &WheelEvent) {
        let m = self.metrics.get_untracked();
        // NSH's wheel `y` is positive toward the end (down), as the DOM's;
        // below, positive is toward the top (wheel up, button four).
        let lines = -match e.delta {
            WheelDelta::Lines(p) => p.y * 3.0,
            WheelDelta::Points(p) => p.y.0 / m.line_h,
        };
        let acc = self.wheel_acc.get() + lines;
        let t = self.term();
        let (alt, alt_scroll) = {
            let emu = t.emu.borrow();
            (emu.alt_screen(), emu.mode(Mode::ALT_SCROLL))
        };
        let tracking = self.tracking() && !e.modifiers.shift;
        if !tracking && !(alt && alt_scroll && !e.modifiers.shift) {
            self.scroll_by(acc, alt);
            return;
        }
        let whole = acc.trunc();
        self.wheel_acc.set(acc - whole);
        let n = whole as i32;
        if tracking {
            self.scroll_sub_y.set(0.0);
            if n == 0 {
                return;
            }
            // Positive y scrolls toward the top: wheel up is button four.
            let button = if n > 0 { mouse::Button::Four } else { mouse::Button::Five };
            for _ in 0..n.unsigned_abs().min(10) {
                self.report(mouse::Action::Press, Some(button), &e.modifiers, e.position);
            }
            return;
        }
        // The alternate screen has no scrollback: the wheel is the arrows.
        self.scroll_sub_y.set(0.0);
        if n == 0 {
            return;
        }
        let b = Binding {
            key: if n > 0 { gkey::Key::ArrowUp } else { gkey::Key::ArrowDown },
            mods: Mods::empty(),
            codepoint: None,
        };
        for _ in 0..n.unsigned_abs().min(20) {
            self.send_key(&b);
        }
    }

    /// Scrolls by `lines` (positive: toward older lines), whole rows through
    /// the emulator and what is left by shifting the rows. The nearest whole
    /// row is taken, so the shift stays within half a row and the picture
    /// moves by exactly what the wheel did.
    fn scroll_by(&self, lines: f32, alt: bool) {
        let smooth = !alt && self.smooth_scrolling.get_untracked();
        let whole = if smooth { lines.round() } else { lines.trunc() };
        let t = self.term();
        let (offset, history) = {
            let mut emu = t.emu.borrow_mut();
            if whole != 0.0 {
                emu.scroll(ScrollViewport::Delta(-(whole as isize)));
            }
            (emu.display_offset(), emu.history())
        };
        let mut rest = lines - whole;
        if history == 0 || (offset == 0 && rest < 0.0) || (offset >= history && rest > 0.0) {
            rest = 0.0;
        }
        self.wheel_acc.set(rest);
        self.scroll_sub_y.set(if smooth { rest * self.metrics.with_untracked(|m| m.line_h) } else { 0.0 });
        // Both reach the screen with the next frame, together.
        invalidate(t.id, false);
        if whole != 0.0 {
            self.cx.emit(NexTerminalEvent::Scrolled(offset as f64));
        }
    }

    fn open_link(&self, link: Link) {
        match link {
            Link::Url(url) => self.cx.emit(NexTerminalEvent::OpenLink(url.into())),
            Link::File { path, line, pane, generation, server } => {
                self.cx.emit(NexTerminalEvent::OpenFile(
                    path.into(), line as f64, pane as f64, generation.into(), server as f64,
                ));
            }
        }
    }

    fn file_link(&self, path: String, line: u32) -> Option<Link> {
        use nex_core::proto::{ConnectionState, PaneLocation};
        let s = store();
        let status = s.status.get_untracked();
        let model = s.raw.borrow();
        let p = model.pane(self.pane.get())?;
        if status.state != "connected" || p.context.state != ConnectionState::Ready
            || p.context.location == PaneLocation::Unknown || p.exited.is_some()
            || p.context.generation.is_empty() || p.cwd.is_empty()
        {
            return None;
        }
        Some(Link::File { path, line, pane: p.id, generation: p.context.generation.clone(), server: status.generation })
    }

    fn uri_link(&self, url: String) -> Option<Link> {
        // file: must never escape to the OS URL handler on disconnect.
        if url.trim_start().get(..5).is_some_and(|s| s.eq_ignore_ascii_case("file:")) {
            self.file_link(url, 0)
        } else {
            Some(Link::Url(url))
        }
    }

    fn link_at(&self, col: u16, row: u16) -> Option<Link> {
        let t = self.term();
        {
            let emu = t.emu.borrow();
            if let Ok(grid) = emu.terminal().grid_ref(viewport(col, row)) {
                let mut buf = vec![0u8; 4096];
                if let Ok(n) = grid.hyperlink_uri(&mut buf)
                    && n > 0
                {
                    if n > buf.len() { return None; }
                    return self.uri_link(std::str::from_utf8(&buf[..n]).ok()?.to_owned());
                }
            }
        }
        // A URL in the text around the point: the row's, with the rows it
        // wraps from and to.
        let wraps = |y: u16| t.emu.borrow().terminal().grid_ref(viewport(0, y)).and_then(|g| g.row()).and_then(|r| r.is_wrapped()).unwrap_or(false);
        let rows = t.emu.borrow().rows();
        let mut first = row;
        while first > 0 && wraps(first - 1) {
            first -= 1;
        }
        let mut last = row;
        while last + 1 < rows && wraps(last) {
            last += 1;
        }
        let mut text = String::new();
        let mut at = None;
        let cols = t.cols.get_untracked();
        for y in first..=last {
            let paint = t.row(y as usize);
            let hit = paths::append_row(&mut text, &paint.texts, cols, (y == row).then_some(col));
            if hit.is_some() { at = hit; }
        }
        let at = at?;
        if let Some(url) = find_url(&text, at) {
            return self.uri_link(url);
        }
        let (path, line) = paths::find(&text, at)?;
        self.file_link(path, line)
    }

    /// Recomputes the search's matches and the highlights on screen.
    fn refresh_search(&self, query: &str, new_query: bool) {
        let t = self.term();
        let mut highlights: Highlights = Vec::new();
        let (count, current) = {
            let emu = t.emu.borrow();
            let term = emu.terminal();
            let mut slot = self.search.borrow_mut();
            if query.is_empty() {
                *slot = None;
                (0usize, -1i64)
            } else {
                if slot.is_none() {
                    *slot = Search::new(term).ok();
                }
                let Some(search) = slot.as_mut() else { return };
                if new_query {
                    let _ = search.set_needle(term, Some(query));
                    let _ = search.set_select_scroll(Some(SearchScroll::IfNeeded));
                }
                let _ = search.run(term);
                let count = search.total_matches().unwrap_or(0);
                if new_query && count > 0 {
                    // Finds start at the match nearest the bottom.
                    let _ = search.select_prev(term);
                }
                let selected = search.selected_match(term).ok().flatten();
                let sel_start =
                    selected.as_ref().and_then(|s| term.point_from_grid_ref(&s.start(), PointSpace::Viewport).ok().flatten());
                for m in search.viewport_matches(term).unwrap_or_default() {
                    let (Ok(Some(a)), Ok(Some(b))) = (
                        term.point_from_grid_ref(&m.start(), PointSpace::Viewport),
                        term.point_from_grid_ref(&m.end(), PointSpace::Viewport),
                    ) else {
                        continue;
                    };
                    let current = sel_start.is_some_and(|s| s.x == a.x && s.y == a.y);
                    // A match across rows highlights each row's part.
                    for y in a.y..=b.y {
                        let x0 = if y == a.y { a.x } else { 0 };
                        let x1 = if y == b.y { b.x } else { u16::MAX };
                        highlights.push((y as u16, x0, x1, current));
                    }
                }
                (count, search.selected_index().ok().flatten().map(|i| i as i64).unwrap_or(-1))
            }
        };
        *t.highlights.borrow_mut() = highlights;
        invalidate(t.id, false);
        self.cx.emit(NexTerminalEvent::SearchResults(count as f64, current as f64));
    }

    fn step_match(&self, backwards: bool) {
        let t = self.term();
        let needle = {
            let emu = t.emu.borrow();
            let term = emu.terminal();
            let mut slot = self.search.borrow_mut();
            let Some(search) = slot.as_mut() else { return };
            let _ = if backwards { search.select_prev(term) } else { search.select_next(term) };
            search.needle().ok().flatten().map(str::to_owned).unwrap_or_default()
        };
        self.refresh_search(&needle, false);
        let offset = t.emu.borrow().display_offset();
        self.cx.emit(NexTerminalEvent::Scrolled(offset as f64));
    }

    fn jump_prompt(&self, up: bool) {
        let t = self.term();
        let target = {
            let emu = t.emu.borrow();
            let term = emu.terminal();
            let Ok(sb) = term.scrollbar() else { return };
            let total = sb.total as u32;
            let top = sb.offset as u32;
            let is_prompt = |y: u32| {
                term.grid_ref(GPoint::Screen(PointCoordinate { x: 0, y }))
                    .and_then(|g| g.row())
                    .and_then(|r| r.semantic_prompt())
                    .is_ok_and(|p| matches!(p, RowSemanticPrompt::Prompt))
            };
            let mut found = None;
            if up {
                let mut y = top;
                while y > 0 {
                    y -= 1;
                    if is_prompt(y) {
                        found = Some(y);
                        break;
                    }
                }
            } else {
                let mut y = top + 1;
                while y < total {
                    if is_prompt(y) {
                        found = Some(y);
                        break;
                    }
                    y += 1;
                }
            }
            found
        };
        match target {
            Some(y) => self.scroll(ScrollViewport::Row(y as usize)),
            None if !up => self.scroll(ScrollViewport::Bottom),
            None => {}
        }
    }

    fn sink_changed(&self, text: &str) {
        *self.sink_latest.borrow_mut() = text.to_owned();
        // While composing, the text is the input method's until it ends.
        if self.composing.get() {
            return;
        }
        let typed = {
            let mut sent = self.sink_sent.borrow_mut();
            let typed = if text.starts_with(sent.as_str()) {
                text[sent.len()..].to_owned()
            } else if sent.starts_with(text) {
                // Deleted at the end (a software keyboard's Backspace).
                "\x7f".repeat(sent[text.len()..].chars().count())
            } else {
                let shared: usize =
                    sent.chars().zip(text.chars()).take_while(|(a, b)| a == b).map(|(a, _)| a.len_utf8()).sum();
                text[shared..].to_owned()
            };
            *sent = text.to_owned();
            typed
        };
        if !typed.is_empty() {
            self.send(typed.as_bytes());
        }
        // Keep the hidden input short.
        if text.len() > 256 {
            self.sink_sent.borrow_mut().clear();
            self.sink.set_selection(0, text.encode_utf16().count() as u32);
            self.sink.insert_text("");
        }
    }

    fn sink_composed(&self, c: &Composition) {
        let ended = self.composing.get() && !c.composing;
        self.composing.set(c.composing);
        self.composition.set(c.composing.then(|| c.text.clone()));
        // The commit's change comes before the composition's end, while it
        // is still composing, so it was held: send it now. Without this, a
        // commit the input method makes as it is switched off (the letters
        // typed so far) stayed in the hidden input and went out with the
        // next commit. A cancelled composition changes no text: nothing goes.
        if ended {
            let text = self.sink_latest.borrow().clone();
            self.sink_changed(&text);
        }
    }
}

/// Chinese or Japanese text and its punctuation, which follows a URL with
/// no space between.
fn is_cjk(c: char) -> bool {
    matches!(c, '\u{3000}'..='\u{9fff}' | '\u{ff00}'..='\u{ffef}')
}

/// A URL in `text` covering byte `at`.
fn find_url(text: &str, at: usize) -> Option<String> {
    const SCHEMES: [&str; 5] = ["https://", "http://", "ftp://", "mailto:", "file://"];
    let mut best = None;
    for scheme in SCHEMES {
        let mut from = 0;
        while let Some(i) = text[from..].find(scheme) {
            let start = from + i;
            let end = text[start..]
                .find(|c: char| c.is_whitespace() || "<>\"'`|“”‘’".contains(c) || (scheme != "file://" && is_cjk(c)))
                .map(|e| start + e)
                .unwrap_or(text.len());
            let mut url = &text[start..end];
            while url.ends_with(['.', ',', ';', ':', ')', ']', '}', '!', '?']) {
                if url.ends_with(')') && url.matches('(').count() >= url.matches(')').count() {
                    break;
                }
                url = &url[..url.len() - 1];
            }
            if at >= start && at < start + url.len() && url.len() > scheme.len() {
                best = Some(url.to_owned());
            }
            from = end.max(start + 1);
            if from >= text.len() {
                break;
            }
        }
    }
    best
}

/// `list` resolved for the canvas's CSS font string: the first family that
/// is installed and monospaced leads, as the cell metrics are measured in
/// it, and the other named families follow, for the canvas to draw the
/// characters it lacks (CJK, symbols, emoji) from them, glyph by glyph. A
/// missing family measures as the system's proportional font, whose `i`
/// and `M` differ in width, so the probe tells both kinds apart.
fn css_family(list: &str) -> String {
    thread_local! {
        static CHOSEN: RefCell<std::collections::HashMap<String, String>> = RefCell::new(Default::default());
    }
    if let Some(hit) = CHOSEN.with_borrow(|m| m.get(list).cloned()) {
        return hit;
    }
    let monospaced = |f: &str| {
        let font = format!("12px {}", quote_family(f));
        let narrow = text_metrics(&font, "iiiiiiiiii").width.0;
        let wide = text_metrics(&font, "MMMMMMMMMM").width.0;
        narrow > 0.0 && (narrow - wide).abs() < 0.5
    };
    let alias = |f: &str| -> Option<&'static str> {
        #[cfg(target_os = "macos")]
        if f.eq_ignore_ascii_case("SF Mono") {
            // macOS hides SF Mono behind `.SF NS Mono` (resolved via
            // `NSFont.monospacedSystemFont`, which NSH maps from `monospace`),
            // so asking CoreText for "SF Mono" by name fails unless Xcode's
            // copy was installed manually.
            return Some("monospace");
        }
        let _ = f;
        None
    };
    let fallback = if cfg!(windows) { "Consolas" } else if cfg!(target_os = "macos") { "monospace" } else { "monospace" };
    let chosen = family_list_with_alias(list, monospaced, alias, fallback);
    CHOSEN.with_borrow_mut(|m| m.insert(list.to_owned(), chosen.clone()));
    chosen
}

/// A family name as CSS writes it: quoted when it has a space.
fn quote_family(f: &str) -> String {
    if f.contains(' ') { format!("\"{f}\"") } else { f.to_owned() }
}

/// The CSS family list [`css_family`] gives for `list`: its first named
/// family that is `monospaced` (else `fallback`), then the other named
/// families in their order, deduplicated, generic keywords dropped. The
/// ones before the chosen family stay too: a proportional fallback font
/// (PingFang SC) comes before the defaults in the list and is wanted for
/// the glyphs the chosen family lacks; a missing one is passed over.
#[cfg_attr(not(test), allow(dead_code))]
fn family_list(list: &str, monospaced: impl FnMut(&str) -> bool, fallback: &str) -> String {
    family_list_with_alias(list, monospaced, |_| None, fallback)
}

fn family_list_with_alias(
    list: &str,
    mut monospaced: impl FnMut(&str) -> bool,
    alias: impl Fn(&str) -> Option<&'static str>,
    fallback: &str,
) -> String {
    const GENERIC: [&str; 5] = ["monospace", "ui-monospace", "system-ui", "sans-serif", "serif"];
    let named: Vec<&str> = list
        .split(',')
        .map(|f| f.trim().trim_matches('"').trim_matches('\'').trim())
        .filter(|f| !f.is_empty() && !GENERIC.iter().any(|g| f.eq_ignore_ascii_case(g)))
        .collect();
    let mut resolved_from: Option<&str> = None;
    let first = named
        .iter()
        .copied()
        .find_map(|f| {
            if monospaced(f) {
                Some(f)
            } else if let Some(mapped) = alias(f)
                && monospaced(mapped)
            {
                resolved_from = Some(f);
                Some(mapped)
            } else {
                None
            }
        })
        .unwrap_or(fallback);
    let mut seen = vec![first.to_lowercase()];
    if let Some(orig) = resolved_from {
        seen.push(orig.to_lowercase());
    }
    let mut out = vec![quote_family(first)];
    for f in named {
        if !seen.contains(&f.to_lowercase()) {
            seen.push(f.to_lowercase());
            out.push(quote_family(f));
        }
    }
    out.join(", ")
}

/// Family list used when drawing Nerd Font / PUA icons.
///
/// On macOS, `monospace` resolves to `.AppleSystemUIFontMonospaced` (SF Mono),
/// which reserves BMP PUA (`U+E000..=U+F8FF`) and causes CoreText to substitute
/// `.LastResort` instead of following the cascade list into `Symbols Nerd Font
/// Mono`. Dropping a leading `monospace` lets CoreText cascade directly into
/// user fallbacks and the bundled Nerd Font symbols while preserving user-chosen
/// patched Nerd Fonts when they lead.
fn nerd_icon_family(css_family: &str) -> String {
    let parts: Vec<&str> = css_family.split(',').map(str::trim).filter(|s| !s.is_empty()).collect();
    let leading_generic = parts
        .first()
        .is_some_and(|f| f.eq_ignore_ascii_case("monospace") || f.eq_ignore_ascii_case("ui-monospace"));
    if leading_generic && parts.len() > 1 {
        parts[1..].join(", ")
    } else {
        css_family.to_owned()
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct NerdIconSizing {
    size_1: f32,
    baseline_1: f32,
    size_2: f32,
    baseline_2: f32,
    center_2: f32,
}

fn snap_half(v: f32) -> f32 {
    (v * 2.0).round() / 2.0
}

/// Uniform, aspect-preserving sizing and vertical centering for Nerd Font PUA
/// icons. Square-em symbol fonts such as `Symbols Nerd Font Mono` have an
/// advance ~1.6x wider than a monospace cell; scaling uniformly by point size
/// keeps icons crisp and undistorted while allowing icons followed by a blank
/// cell to breathe across `[col, col + 2)` without bleeding left into `col - 1`.
fn nerd_icon_sizing(
    size: f32,
    cell_w: f32,
    line_h: f32,
    baseline: f32,
    probe_w: f32,
    probe_asc: f32,
    probe_desc: f32,
) -> NerdIconSizing {
    let probe_h = (probe_asc + probe_desc).max(1.0);
    if probe_w <= cell_w * 1.05 {
        return NerdIconSizing { size_1: size, baseline_1: baseline, size_2: size, baseline_2: baseline, center_2: 0.5 };
    }
    let scale_1 = (cell_w / probe_w).min((line_h * 0.85) / probe_h).clamp(0.45, 1.0);
    let size_1 = snap_half((size * scale_1).clamp(4.0, size));
    let r1 = size_1 / size;
    let baseline_1 = snap_half((line_h - probe_h * r1) / 2.0 + probe_asc * r1);

    let scale_2 = ((cell_w * 1.40) / probe_w).min((line_h * 0.72) / probe_h).clamp(scale_1, 1.0);
    let size_2 = snap_half((size * scale_2).clamp(size_1, size));
    let r2 = size_2 / size;
    let baseline_2 = snap_half((line_h - probe_h * r2) / 2.0 + probe_asc * r2);
    let scaled_w2 = probe_w * r2;
    let center_2 = ((scaled_w2 / (2.0 * cell_w)) + 0.02).clamp(0.5, 0.95);

    NerdIconSizing { size_1, baseline_1, size_2, baseline_2, center_2 }
}

/// A cell's width in points: the font's advance plus the character
/// spacing, on whole device pixels, so each column starts on one and a
/// character is drawn alike in every column.
fn cell_width(advance: f32, spacing: f32, ratio: f32) -> f32 {
    let ratio = ratio.max(f32::MIN_POSITIVE);
    ((advance + spacing).max(1.0) * ratio).round().max(1.0) / ratio
}

fn default_family() -> &'static str {
    if cfg!(windows) {
        "Cascadia Mono, Cascadia Code, Consolas, monospace"
    } else if cfg!(target_os = "macos") {
        "SF Mono, Menlo, monospace"
    } else {
        "JetBrains Mono, DejaVu Sans Mono, monospace"
    }
}

/// A terminal pane drawn from the Rex server's terminal `pane` with
/// libghostty: rows of cells in the theme's colours, a cursor, selection,
/// search highlights, links and the keyboard and mouse a terminal takes.
#[component(methods = NexTerminalApi)]
pub fn NexTerminal(props: NexTerminalProps, cx: Scope<NexTerminalEvent>) -> impl IntoElement {
    let metrics = computed(move || {
        let family = props
            .font_family
            .get()
            .map(|f| f.to_string())
            .filter(|f| !f.trim().is_empty())
            .unwrap_or_else(|| default_family().to_owned());
        let family = css_family(&family);
        let size = props.font_size.get().clamp(6.0, 72.0) as f32;
        let font = format!("{size}px {family}");
        let tm = text_metrics(&font, "0000000000");
        let advance = tm.width.0 / 10.0;
        let cell_w = cell_width(advance, props.letter_spacing.get() as f32, pixel_ratio());
        let line_h = (size * props.line_height.get().clamp(0.8, 3.0) as f32).round().max(1.0);
        let (ascent, descent) = (tm.ascent.0, tm.descent.0);
        let baseline = ((line_h - (ascent + descent)) / 2.0 + ascent).round();
        let icon_family = nerd_icon_family(&family);
        let icon_probe_font = format!("{size}px {icon_family}");
        // U+F43A (nf-oct-clock) is a 1:1 square icon present in Nerd Fonts.
        let icon_tm = text_metrics(&icon_probe_font, "\u{F43A}");
        let icon = nerd_icon_sizing(size, cell_w, line_h, baseline, icon_tm.width.0, icon_tm.ascent.0, icon_tm.descent.0);
        Metrics {
            // Bold is semibold (600): a monospace's 700 fills its counters at
            // terminal sizes, more so with the grayscale antialiasing a
            // canvas gets, and bold text then reads as a smudge.
            bold: format!("600 {font}"),
            italic: format!("italic {font}"),
            bold_italic: format!("italic 600 {font}"),
            font,
            cell_w,
            advance,
            line_h,
            baseline,
            font_size: size,
            nerd_font_1: format!("{}px {icon_family}", icon.size_1),
            nerd_baseline_1: icon.baseline_1,
            nerd_font_2: format!("{}px {icon_family}", icon.size_2),
            nerd_baseline_2: icon.baseline_2,
            nerd_center_2: icon.center_2,
        }
    });
    let pad = computed(move || (props.padding_x.get().max(0.0) as f32, props.padding_y.get().max(0.0) as f32));
    let theme = computed(move || {
        let mut t = Theme::from_json(&props.theme.get());
        t.dim = props.dim.get().clamp(0.0, 0.9) as f32;
        Rc::new(t)
    });
    let report_focus = computed(move || props.report_focus.get());
    let pane_drag_modifier = computed(move || props.pane_drag_modifier.get());
    let open_links = computed(move || props.open_links.get());
    let smooth_scrolling = computed(move || props.smooth_scrolling.get());

    let v = View_ {
        pane: Rc::new(Cell::new(props.pane.get_untracked() as PaneId)),
        termref: Rc::new(RefCell::new(None)),
        cx,
        sink: element_ref(),
        focused: signal(false),
        pane_cursor: signal(Cursor::Text),
        hovered: Rc::new(Cell::new(false)),
        composition: signal(None),
        metrics,
        pad,
        size: Rc::new(Cell::new((0.0, 0.0))),
        view_h: signal(0.0),
        scrollbar_hover: signal(false),
        scrollbar_dragging: signal(false),
        blink_on: signal(true),
        drag: Rc::new(Cell::new(None)),
        sink_sent: Rc::new(RefCell::new(String::new())),
        sink_latest: Rc::new(RefCell::new(String::new())),
        composing: Rc::new(Cell::new(false)),
        wheel_acc: Rc::new(Cell::new(0.0)),
        scroll_sub_y: signal(0.0),
        smooth_scrolling,
        last_cell: Rc::new(Cell::new((u16::MAX, u16::MAX))),
        report_focus,
        pane_drag_modifier,
        open_links,
        pressed_link: Rc::new(RefCell::new(None)),
        key_encoder: Rc::new(RefCell::new(gkey::Encoder::new().expect("key encoder"))),
        mouse_encoder: Rc::new(RefCell::new(mouse::Encoder::new().expect("mouse encoder"))),
        gesture: Rc::new(RefCell::new(Gesture::new().expect("selection gesture"))),
        search: Rc::new(RefCell::new(None)),
        epoch: Instant::now(),
    };
    cx.methods(NexTerminalApi { t: v.clone() });

    // The pane prop may change (a view reused for another pane).
    let term_sig = {
        let v = v.clone();
        computed(move || {
            let id = props.pane.get() as PaneId;
            v.pane.set(id);
            store().term(id).id
        })
    };
    let term = {
        let v = v.clone();
        move || {
            term_sig.get();
            v.term()
        }
    };

    // The theme reaches the emulator (colour queries, palette resolution).
    {
        let term = term.clone();
        effect(move || {
            let th = theme.get();
            let t = term();
            t.set_theme(th);
            invalidate(t.id, true);
        });
    }

    // Terminal keys while the hidden input has the keyboard.
    {
        let v = v.clone();
        effect(move || {
            let option_mode = props.option_as_alt.get();
            if !v.focused.get() {
                return;
            }
            let option_as_alt = match option_mode.as_deref() {
                Some("alt") => true,
                Some("special") => false,
                _ => keys::macos_us_keyboard_layout(),
            };
            let opts = KeyOptions { when: nsh_core::keymap::When::Always, repeat: true, for_focus: true, ..Default::default() };
            for (stroke, binding) in keys::bindings(apple_keys(), option_as_alt) {
                let Ok(parsed) = nsh_core::keymap::Keystroke::parse_with(&stroke, apple_keys()) else { continue };
                if parsed.reserved(os()).is_some() {
                    continue;
                }
                let v = v.clone();
                on_key_with(&stroke, opts, move |_| v.send_key(&binding));
            }
            let up = v.clone();
            on_key_with("shift+pageup", opts, move |_| {
                let rows = up.term().emu.borrow().rows() as isize;
                up.scroll(ScrollViewport::Delta(-(rows - 1)));
            });
            let down = v.clone();
            on_key_with("shift+pagedown", opts, move |_| {
                let rows = down.term().emu.borrow().rows() as isize;
                down.scroll(ScrollViewport::Delta(rows - 1));
            });
        });
    }

    // Focus reports.
    {
        let v = v.clone();
        let last: Rc<Cell<Option<bool>>> = Rc::new(Cell::new(None));
        effect(move || {
            let f = v.focused.get();
            if last.get() == Some(f) {
                return;
            }
            let first = last.get().is_none();
            last.set(Some(f));
            if first {
                return;
            }
            v.cx.emit(NexTerminalEvent::FocusChange(f));
            let t = v.term();
            if t.emu.borrow().mode(Mode::FOCUS_EVENT) && v.report_focus.get_untracked() {
                let mut buf = [0u8; 8];
                let ev = if f { focus::Event::Gained } else { focus::Event::Lost };
                if let Ok(n) = ev.encode(&mut buf) {
                    store().input(t.id, buf[..n].to_vec());
                }
            }
        });
    }

    // Cursor blink: solid while typing, toggling at the configured speed while focused.
    {
        let v = v.clone();
        effect(move || {
            let ms = props.cursor_blink_ms.get();
            let blinking = v.focused.get() && props.cursor_blink.get() && ms > 0.0 && props.active.get();
            v.blink_on.set(true);
            if !blinking {
                return;
            }
            let period = Duration::from_millis((ms as u64).max(100));
            let v = v.clone();
            spawn(async move {
                loop {
                    timer(period).await;
                    v.blink_on.update(|b| *b = !*b);
                }
            });
        });
    }

    // Search: libghostty's, fed as output arrives (at most four times a
    // second), its matches on screen highlighted.
    {
        let v = v.clone();
        let term = term.clone();
        let last_query: Rc<RefCell<Option<String>>> = Rc::new(RefCell::new(None));
        let last_run = Rc::new(Cell::new(None::<Instant>));
        effect(move || {
            let q = props.search.get().map(|s| s.to_string()).unwrap_or_default();
            let t = term();
            t.rev.get();
            let changed = last_query.borrow().as_deref() != Some(q.as_str());
            if !changed {
                if q.is_empty() {
                    return;
                }
                if last_run.get().is_some_and(|at| at.elapsed() < Duration::from_millis(250)) {
                    return;
                }
            }
            *last_query.borrow_mut() = Some(q.clone());
            last_run.set(Some(Instant::now()));
            untracked(|| v.refresh_search(&q, changed));
        });
    }

    // Sizes: the cells the layout fits, asked of the server once they hold
    // for a moment (a drag of a split's edge lays out every frame).
    let pending_size: Rc<Cell<Option<(u16, u16, (u16, u16))>>> = Rc::new(Cell::new(None));
    let size_timer: Rc<Cell<Option<Spawned<()>>>> = Rc::new(Cell::new(None));
    // The cells a size fits, with the font and padding as they are now.
    let fit: Rc<dyn Fn(f32, f32)> = {
        let v = v.clone();
        let term = term.clone();
        Rc::new(move |w: f32, h: f32| {
            let m = v.metrics.get_untracked();
            let (px_, py_) = v.pad.get_untracked();
            // Minimizing on Windows reports collapsed (0x0) bounds; skip resizing
            // so the clamped minimum (2x1) is not sent to the PTY.
            #[cfg(windows)]
            if w <= 2.0 * px_ || h <= 2.0 * py_ {
                pending_size.set(None);
                if let Some(timer) = size_timer.take() {
                    timer.cancel();
                }
                return;
            }
            let cols = (((w - 2.0 * px_) / m.cell_w).floor() as i32).clamp(2, 1000) as u16;
            let rows = (((h - 2.0 * py_) / m.line_h).floor() as i32).clamp(1, 500) as u16;
            // In device pixels, as mouse reports are, so programs map them to cells.
            let r = pixel_ratio();
            let cell = (keys::whole_cell(m.cell_w * r) as u16, keys::whole_cell(m.line_h * r) as u16);
            let first = pending_size.get().is_none() && term().requested.get() == (0, 0);
            let before = pending_size.replace(Some((cols, rows, cell)));
            if before == Some((cols, rows, cell)) && term().requested.get() == (cols, rows) && term().requested_cell.get() == cell {
                return;
            }
            if before.map(|(c, r, _)| (c, r)) != Some((cols, rows)) || term().requested.get() != (cols, rows) {
                v.cx.emit(NexTerminalEvent::Resize(cols as f64, rows as f64));
            }
            let apply = {
                let pending = pending_size.clone();
                let term = term.clone();
                move || {
                    if let Some((c, r, cell)) = pending.get() {
                        store().request_size(&term(), c, r, cell);
                    }
                }
            };
            if first {
                apply();
            } else {
                // Another size before it fires starts the wait over.
                if let Some(timer) = size_timer.replace(Some(set_timeout(RESIZE_HOLD, apply))) {
                    timer.cancel();
                }
            }
        })
    };
    let on_layout = {
        let v = v.clone();
        let fit = fit.clone();
        move |b: &Bounds<Points>| {
            v.size.set((b.size.width.0, b.size.height.0));
            if (v.view_h.get_untracked() - b.size.height.0).abs() > 0.5 {
                v.view_h.set(b.size.height.0);
            }
            fit(b.size.width.0, b.size.height.0);
        }
    };
    // A new font size, family or padding fits a different number of cells in
    // the same bounds, and lays nothing out again: ask for them here. So does
    // a screen with another pixel ratio, for the cell size in pixels.
    {
        let v = v.clone();
        effect(move || {
            v.metrics.with(|_| ());
            v.pad.get();
            pixel_ratio();
            let (w, h) = v.size.get();
            if w > 0.0 && h > 0.0 {
                untracked(|| fit(w, h));
            }
        });
    }

    // How far the rows are shifted between two whole rows, on whole device
    // pixels. Read as a frame is made, so it goes with the rows it was
    // worked out for.
    let shift = {
        let term = term.clone();
        let sub = v.scroll_sub_y;
        computed(move || {
            let ratio = pixel_ratio();
            term().rev.get();
            (sub.get_untracked() * ratio).round() / ratio
        })
    };

    // The rows: a canvas each, on a strip that moves as the terminal
    // scrolls (`rows.rs`). Moving the strip lays out and draws nothing.
    let rows_view = {
        let cols = {
            let term = term.clone();
            computed(move || term().cols.get())
        };
        let strip = {
            let term = term.clone();
            move || DefiniteLength::from(px(shift.get() - term().top.get() as f32 * metrics.with(|m| m.line_h)))
        };
        let term = term.clone();
        view()
            .absolute()
            .inset_0()
            .translate_y(strip)
            .child(each(move || term().slots.get(), |s| s.id, move |s, _| row_view(s.get_untracked(), metrics, cols)))
    };

    // The cursor, with the character under it for a block cursor.
    let glide = cursor_glide(&v, props.clone(), term.clone());
    let place = {
        let term = term.clone();
        computed(move || {
            let t = term();
            let c = t.cursor.get();
            if !c.visible {
                return None;
            }
            let row = t.cursor_row.get();
            let mut ch = None;
            let mut wide = false;
            let mut bold = false;
            for r in &row.texts {
                if r.centred && r.col == c.x {
                    ch = Some(r.text.clone());
                    wide = r.cells == 2;
                    bold = r.bold;
                } else if !r.centred && c.x >= r.col && c.x < r.col + r.cells {
                    ch = r.text.chars().nth((c.x - r.col) as usize).map(|x| x.to_string());
                    bold = r.bold;
                }
            }
            Some((c, ch.filter(|s| !s.trim().is_empty()), wide, bold))
        })
    };
    let cursor_view = {
        let m = v.metrics;
        let pad = v.pad;
        let focused = v.focused;
        let blink = v.blink_on;
        let composition = v.composition;
        when(
            move || place.with(Option::is_some) && composition.with(Option::is_none),
            move || {
                // The program's DECSCUSR shape wins over the setting unless Force style is on.
                let shape = move || {
                    if props.force_cursor_style.get() {
                        return match props.cursor_shape.get().as_deref() {
                            Some("bar") => "bar",
                            Some("underline") => "underline",
                            _ => "block",
                        };
                    }
                    match (place.with(|p| p.as_ref().map(|p| p.0.style)), props.cursor_shape.get().as_deref()) {
                        (Some("bar"), _) | (Some("block"), Some("bar")) => "bar",
                        (Some("underline"), _) | (Some("block"), Some("underline")) => "underline",
                        (Some("hollow"), _) => "hollow",
                        _ => "block",
                    }
                };
                let has_focus = move || focused.get() && props.active.get();
                let width = move || m.get().cell_w * if place.with(|p| p.as_ref().is_some_and(|p| p.2)) { 2.0 } else { 1.0 };
                let body = canvas(move || {
                    let Some((c, ..)) = place.get() else { return Painter::new() };
                    let (w, h) = (width(), m.get().line_h);
                    if has_focus() && !blink.get() {
                        return Painter::new();
                    }
                    let color = draw::hsla(c.color.unwrap_or_else(|| theme.get().palette.cursor.into()), 1.0);
                    let thickness = (props.cursor_thickness.get() as f32).clamp(1.0, 6.0);
                    let rounded = props.cursor_rounded.get();
                    let block_r = if rounded { (w.min(h) * 0.25).min(3.0) } else { 0.0 };
                    let bar_r = if rounded { thickness * 0.5 } else { 0.0 };
                    let outline = |p: Painter| {
                        let lw = thickness.min(2.0);
                        let inset = lw * 0.5;
                        let rect = Bounds::new(point(px(inset), px(inset)), size(px((w - lw).max(1.0)), px((h - lw).max(1.0))));
                        if block_r > 0.0 {
                            p.stroke_color(color).line_width(px(lw)).begin_path().round_rect(rect, px(block_r)).stroke()
                        } else {
                            p.stroke_color(color).line_width(px(lw)).stroke_rect(rect)
                        }
                    };
                    let fill_box = |p: Painter, x: f32, y: f32, bw: f32, bh: f32, r: f32| {
                        if r > 0.0 {
                            p.fill_color(color)
                                .begin_path()
                                .round_rect(Bounds::new(point(px(x), px(y)), size(px(bw), px(bh))), px(r))
                                .fill()
                        } else {
                            p.fill_color(color).fill_rect(px(x), px(y), px(bw), px(bh))
                        }
                    };
                    let p = Painter::new();
                    if !has_focus() {
                        return outline(p);
                    }
                    match shape() {
                        "bar" => fill_box(p, 0.0, 0.0, thickness.min(w), h, bar_r),
                        "underline" => fill_box(p, 0.0, (h - thickness).max(0.0), w, thickness.min(h), bar_r),
                        "hollow" => outline(p),
                        _ => fill_box(p, 0.0, 0.0, w, h, block_r),
                    }
                })
                .absolute()
                .inset_0();
                // The character stays on its own cell while a block glides
                // over it, clipped to the block.
                let character = canvas(move || {
                    let Some((_, Some(ch), _, bold)) = place.get() else { return Painter::new() };
                    if !has_focus() || !blink.get() || shape() != "block" {
                        return Painter::new();
                    }
                    let m = m.get();
                    let is_nerd = ch.chars().count() == 1 && ch.chars().next().is_some_and(crate::paint::is_nerd_font_symbol);
                    let (font, y) = if is_nerd && !m.nerd_font_1.is_empty() {
                        (&m.nerd_font_1[..], m.nerd_baseline_1)
                    } else {
                        (m.font_for(bold, false), m.baseline)
                    };
                    Painter::new()
                        .font(font)
                        .text_baseline(CanvasTextBaseline::Alphabetic)
                        .text_align(CanvasTextAlign::Center)
                        .fill_color(draw::hsla(theme.get().cursor_text, 1.0))
                        .fill_text(&ch, px(width() / 2.0), px(y))
                })
                .absolute()
                .inset_0()
                .bind_translate_x(&glide.to_x.sub(&glide.x))
                .bind_translate_y(&glide.to_y.sub(&glide.y));
                view()
                    .absolute()
                    .left_0()
                    .top_0()
                    .w(move || Length::from(px(width())))
                    .h(move || Length::from(px(m.get().line_h)))
                    .overflow_hidden()
                    .bind_translate_x(&glide.x)
                    .bind_translate_y(&glide.y)
                    .pointer_events(PointerEvents::None)
                    .child(body)
                    .child(character)
            },
        )
    };

    // The cursor's cell, for the hidden input and the composition.
    let at = {
        let term = term.clone();
        computed(move || {
            let c = term().cursor.get();
            (c.x, c.y)
        })
    };

    // The input method's composition, at the cursor.
    let composition_view = {
        let m = v.metrics;
        let pad = v.pad;
        let composition = v.composition;
        when(
            move || composition.with(|c| c.as_ref().is_some_and(|t| !t.is_empty())),
            move || {
                view()
                    .absolute()
                    .left(move || Length::from(px(pad.get().0 + at.get().0 as f32 * m.get().cell_w)))
                    .top(move || Length::from(px(pad.get().1 + at.get().1 as f32 * m.get().line_h)))
                    .h(move || Length::from(px(m.get().line_h)))
                    .justify_center()
                    .bg(move || draw::hsla(theme.get().bg(), 1.0))
                    .pointer_events(PointerEvents::None)
                    .child(
                        text(move || SharedString::from(composition.get().unwrap_or_default()))
                            .underline()
                            .font_family(move || {
                                SharedString::from(m.get().font.split_once(' ').map(|(_, f)| f.to_owned()).unwrap_or_default())
                            })
                            .text_size(move || Length::from(px(m.get().font_size)))
                            .text_color(move || draw::hsla(theme.get().fg(), 1.0)),
                    )
            },
        )
    };

    // The scrollbar: visible while scrolled back, hovered near the right edge,
    // or being dragged. Mouse events are handled by the terminal container so
    // drags keep tracking smoothly even when the pointer leaves the strip.
    let scrollbar = {
        let term = term.clone();
        let view_h = v.view_h;
        let sb_hover = v.scrollbar_hover;
        let sb_drag = v.scrollbar_dragging;
        let geom = computed(move || {
            let t = term();
            if t.emu.borrow().alt_screen() {
                return None;
            }
            let (offset, history, rows) = t.scroll.get();
            if history == 0 || (offset == 0 && !sb_hover.get() && !sb_drag.get()) {
                return None;
            }
            scrollbar_thumb(offset, history, rows, view_h.get())
        });
        when(
            move || geom.get().is_some(),
            move || {
                view()
                    .absolute()
                    .right(move || Length::from(px(if sb_hover.get() || sb_drag.get() { 2.0 } else { 3.0 })))
                    .w(move || Length::from(px(if sb_hover.get() || sb_drag.get() { 7.0 } else { 5.0 })))
                    .rounded_full()
                    .top(move || Length::from(px(geom.get().map(|g| g.0).unwrap_or(0.0))))
                    .h(move || Length::from(px(geom.get().map(|g| g.1).unwrap_or(0.0))))
                    .bg(move || {
                        let a = if sb_drag.get() {
                            0.65
                        } else if sb_hover.get() {
                            0.5
                        } else {
                            0.35
                        };
                        draw::hsla(theme.get().fg(), a)
                    })
                    .pointer_events(PointerEvents::None)
            },
        )
    };

    // The hidden input: text, pastes and input methods.
    let sink = {
        let (change, compose, paste_v, focus_v, blur) = (v.clone(), v.clone(), v.clone(), v.clone(), v.clone());
        let m = v.metrics;
        let pad = v.pad;
        input()
            .element_ref(&v.sink)
            .absolute()
            .left(move || Length::from(px(pad.get().0 + at.get().0 as f32 * m.get().cell_w)))
            .top(move || Length::from(px(pad.get().1 + at.get().1 as f32 * m.get().line_h)))
            .w(px(1.0))
            .h(move || Length::from(px(m.get().line_h)))
            .pointer_events(PointerEvents::None)
            .p_0()
            .border(px(0.0))
            .bg(AdaptiveColor::TRANSPARENT)
            .text_color(AdaptiveColor::TRANSPARENT)
            .opacity(0.02)
            .caret(false)
            .auto_correct(false)
            .auto_capitalize(AutoCapitalize::None)
            .paste_behavior(PasteBehavior::Report)
            .submit_behavior(SubmitBehavior::Submit)
            .value(String::new())
            .label(move || props.accessibility_label.get().unwrap_or_else(|| "Terminal".into()))
            .on_change(move |text: &str| change.sink_changed(text))
            .on_composition_change(move |c: &Composition| compose.sink_composed(c))
            .on_paste(move |p: &PasteEvent| paste_v.paste_or_key(&p.text, &p.uris))
            .on_focus(move || focus_v.focused.set(true))
            .on_blur(move || blur.focused.set(false))
    };

    let (down, mv, up, wh, ctx) = (v.clone(), v.clone(), v.clone(), v.clone(), v.clone());
    let hover_cx = v.cx.clone();
    let drop_v = v.clone();
    view()
        .overflow_hidden()
        .cursor({
            let c = v.pane_cursor;
            move || c.get()
        })
        .focusable(false)
        .bg(move || draw::hsla(theme.get().bg(), props.background_opacity.get().clamp(0.0, 1.0) as f32))
        .on_layout(on_layout)
        .on_press_down(move |e: &PressEvent| down.press_down(e))
        .on_mouse_move(move |e: &MouseEvent| mv.mouse_move(e))
        .on_mouse_enter({
            let cx = hover_cx.clone();
            let v = v.clone();
            move |_: &MouseEvent| {
                v.hovered.set(true);
                let h = v.clone();
                HOVERED.with(|c| *c.borrow_mut() = Some(Rc::new(move |m: &Modifiers| h.modifiers_changed(m))));
                cx.emit(NexTerminalEvent::Hover(true))
            }
        })
        .on_mouse_leave({
            let cx = hover_cx.clone();
            let v = v.clone();
            move |_: &MouseEvent| {
                if !matches!(v.drag.get(), Some(DragKind::Scrollbar { .. })) {
                    v.scrollbar_hover.set(false);
                }
                v.hovered.set(false);
                if v.pane_cursor.get_untracked() == Cursor::Grab {
                    v.pane_cursor.set(Cursor::Text);
                }
                cx.emit(NexTerminalEvent::Hover(false))
            }
        })
        .on_mouse_up(move |e: &MouseEvent| up.mouse_up(e))
        // Keys reach the focused pane's terminal; the pane under the pointer
        // may be another one.
        .on_key_down(|e: &KeyEvent| hovered_modifiers_changed(&e.modifiers))
        .on_key_up(|e: &KeyEvent| hovered_modifiers_changed(&e.modifiers))
        .on_wheel(move |e: &WheelEvent| wh.wheel(e))
        .on_file_drag_enter({
            let cx = hover_cx.clone();
            move |_: &FileDragEvent| cx.emit(NexTerminalEvent::FileDrag(true))
        })
        .on_file_drag_leave({
            let cx = hover_cx.clone();
            move || cx.emit(NexTerminalEvent::FileDrag(false))
        })
        .on_file_drop(move |e: &FileDropEvent| drop_v.dropped(e))
        .on_context_menu(move |e: &ContextMenuEvent| {
            ctx.cx.emit(NexTerminalEvent::ContextMenu(e.position.x.0 as f64, e.position.y.0 as f64))
        })
        .child(
            view()
                .absolute()
                .left(move || Length::from(px(v.pad.get().0)))
                .top(move || Length::from(px(v.pad.get().1)))
                .right(move || Length::from(px(v.pad.get().0)))
                .bottom(move || Length::from(px(v.pad.get().1)))
                .overflow_hidden()
                .pointer_events(PointerEvents::None)
                .child(rows_view),
        )
        .child(composition_view)
        .child(
            // With the rows, while they are between two.
            view()
                .absolute()
                .inset_0()
                .translate_y(move || DefiniteLength::from(px(shift.get())))
                .pointer_events(PointerEvents::None)
                .child(cursor_view),
        )
        .child(sink)
        .child(scrollbar)
}

/// How long a size holds before the terminal takes it: every size wraps the
/// scrollback anew, draws every row and has the program draw its screen.
const RESIZE_HOLD: Duration = Duration::from_millis(60);

/// Where the cursor is drawn (`x`, `y`: they move on the UI thread) and
/// where it is going, in points from the terminal's corner.
#[derive(Clone, Copy)]
struct Glide {
    x: AnimatedValue,
    y: AnimatedValue,
    to_x: AnimatedValue,
    to_y: AnimatedValue,
}

/// A cursor hidden no longer than this was hidden for a redraw (programs
/// hide it, draw, and show it again): it glides on from where it was.
const REDRAW: Duration = Duration::from_millis(100);

/// The cursor's cell, and what its place on screen is worked out from.
#[derive(Debug, Clone, Copy, PartialEq)]
struct CursorCell {
    pane: PaneId,
    col: u16,
    row: u16,
    /// A cell's width and height, and the padding before the first.
    grid: (f32, f32, f32, f32),
}

impl CursorCell {
    /// Its corner, on whole device pixels: a resting cursor has sharp edges.
    fn corner(&self, ratio: f32) -> (f32, f32) {
        let (w, h, left, top) = self.grid;
        let snap = |v: f32| (v * ratio).round() / ratio;
        (snap(left + self.col as f32 * w), snap(top + self.row as f32 * h))
    }

    /// Whether a cursor last seen at `from` and hidden for `hidden` since
    /// glides here: the program moved it. Another pane's cursor, other metrics,
    /// one long hidden or a new shell's (not `used` yet) is simply there.
    fn glides_from(&self, from: Option<&CursorCell>, hidden: Duration, used: bool) -> bool {
        used && from.is_some_and(|f| f.pane == self.pane && f.grid == self.grid) && hidden <= REDRAW
    }
}

/// Follows the cursor of `term`: springs to each cell it moves to, keeping
/// its speed when the next move comes before it arrives.
fn cursor_glide(v: &View_, props: NexTerminalProps, term: impl Fn() -> Rc<PaneTerm> + Clone + 'static) -> Glide {
    let glide = Glide { x: animated_value(0.0), y: animated_value(0.0), to_x: animated_value(0.0), to_y: animated_value(0.0) };
    let (metrics, pad, focused) = (v.metrics, v.pad, v.focused);
    let shown = term.clone();
    let cell = computed(move || {
        let t = shown();
        t.cursor.with(|c| {
            c.visible.then(|| {
                let (cell_w, line_h) = metrics.with(|m| (m.cell_w, m.line_h));
                let (left, top) = pad.get();
                CursorCell { pane: t.id, col: c.x, row: c.y, grid: (cell_w, line_h, left, top) }
            })
        })
    });
    let last: Cell<Option<CursorCell>> = Cell::new(None);
    let hidden_at: Cell<Option<Instant>> = Cell::new(None);
    effect(move || {
        let ratio = pixel_ratio();
        let Some(to) = cell.get() else {
            hidden_at.set(Some(Instant::now()));
            return;
        };
        let hidden = hidden_at.take().map_or(Duration::ZERO, |at| at.elapsed());
        let from = last.replace(Some(to));
        let (x, y) = to.corner(ratio);
        glide.to_x.set(x);
        glide.to_y.set(y);
        let ms = untracked(|| {
            // Only the cursor with the keyboard: output elsewhere is not
            // worth a frame.
            let moves = focused.get() && props.active.get() && !reduce_motion();
            if moves { props.cursor_glide.get() as f32 } else { 0.0 }
        });
        if ms > 0.0 && to.glides_from(from.as_ref(), hidden, untracked(|| term().used.get())) {
            let spring = Spring::new(ms);
            glide.x.spring(x, spring);
            glide.y.spring(y, spring);
        } else {
            glide.x.set(x);
            glide.y.set(y);
        }
    });
    glide
}

fn row_view(slot: RowSlot, m: Memo<Metrics>, cols: Memo<u16>) -> impl IntoElement {
    canvas(move || draw::draw(&slot.paint.get(), &m.get()))
        .absolute()
        .left_0()
        .top(move || Length::from(px(slot.at.get() as f32 * m.with(|m| m.line_h))))
        .w(move || Length::from(px(canvas_cols(cols.get()) as f32 * m.with(|m| m.cell_w) + 1.0)))
        .h(move || Length::from(px(m.with(|m| m.line_h))))
        .pointer_events(PointerEvents::None)
}

/// How many cells wide the rows' canvases are: in steps, as a canvas that
/// changes size is drawn again and a pane's edge is dragged cell by cell.
fn canvas_cols(cols: u16) -> u16 {
    cols.next_multiple_of(32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use nex_core::emu::Emulator;

    #[test]
    fn family_list_leads_with_the_first_monospaced_family() {
        let mono = |f: &str| ["Menlo", "SF Mono", "Meslo LG S"].contains(&f);
        // The font, fallbacks then defaults: the fallbacks follow the font.
        assert_eq!(
            family_list("SF Mono, PingFang SC, Apple Color Emoji, Meslo LG S, Menlo", mono, "Menlo"),
            r#""SF Mono", "PingFang SC", "Apple Color Emoji", "Meslo LG S", Menlo"#
        );
        // No font set: the proportional fallbacks before the first
        // monospaced default still come ahead of the other defaults.
        assert_eq!(
            family_list("PingFang SC, Apple Color Emoji, Meslo LG S, Menlo", mono, "Menlo"),
            r#""Meslo LG S", "PingFang SC", "Apple Color Emoji", Menlo"#
        );
        // Generic keywords and repeats are dropped.
        assert_eq!(
            family_list(r#"Missing Mono, "Menlo", monospace, pingfang sc, Menlo, PingFang SC"#, mono, "Menlo"),
            r#"Menlo, "Missing Mono", "pingfang sc""#
        );
        // Nothing monospaced: the platform's family leads.
        assert_eq!(family_list("Helvetica, PingFang SC, sans-serif", mono, "Menlo"), r#"Menlo, Helvetica, "PingFang SC""#);
        assert_eq!(family_list("", mono, "monospace"), "monospace");
    }

    #[test]
    fn sf_mono_aliases_to_system_monospace_and_nerd_icons_bypass_system_pua_trap() {
        let mono = |f: &str| ["monospace", "Menlo", "Meslo LG S"].contains(&f);
        let alias = |f: &str| f.eq_ignore_ascii_case("SF Mono").then_some("monospace");
        let resolved = family_list_with_alias(
            "SF Mono, Meslo LG S, SF Mono, Menlo, Symbols Nerd Font Mono",
            mono,
            alias,
            "monospace",
        );
        assert_eq!(resolved, r#"monospace, "Meslo LG S", Menlo, "Symbols Nerd Font Mono""#);
        // Leading `monospace` is stripped for Nerd Font icons so macOS's
        // `.AppleSystemUIFontMonospaced` never intercepts BMP PUA into `.LastResort`.
        assert_eq!(nerd_icon_family(&resolved), r#""Meslo LG S", Menlo, "Symbols Nerd Font Mono""#);
        // User-selected patched Nerd Font keeps leading for icons too.
        let custom = r#""MesloLGS Nerd Font", "Meslo LG S", Menlo, "Symbols Nerd Font Mono""#;
        assert_eq!(nerd_icon_family(custom), custom);
    }

    #[test]
    fn nerd_icon_sizing_scales_square_symbol_fonts_uniformly_and_preserves_patched_fonts() {
        use nsh_core::canvas::CanvasFont;
        // Symbols Nerd Font Mono at 13pt: 13x13 square em in an 8x16 cell.
        let s = nerd_icon_sizing(13.0, 8.0, 16.0, 13.0, 13.0, 10.4, 2.6);
        assert_eq!(s.size_1, 8.0);
        assert_eq!(s.size_2, 11.0);
        assert!(s.center_2 >= 0.65 && s.center_2 <= 0.78, "unexpected center_2: {}", s.center_2);
        assert!(s.baseline_2 < 13.0 && s.baseline_2 > 10.0, "unexpected baseline_2: {}", s.baseline_2);
        assert!(CanvasFont::parse(&format!("{}px \"Symbols Nerd Font Mono\"", s.size_1)).is_some());
        assert!(CanvasFont::parse(&format!("{}px \"Symbols Nerd Font Mono\"", s.size_2)).is_some());

        // Patched Nerd Font Mono already fits within 1 cell (7.83 <= 8.0 * 1.05): keep native metrics.
        let patched = nerd_icon_sizing(13.0, 8.0, 16.0, 13.0, 7.83, 12.7, 3.7);
        assert_eq!(patched.size_1, 13.0);
        assert_eq!(patched.size_2, 13.0);
        assert_eq!(patched.baseline_1, 13.0);
        assert_eq!(patched.baseline_2, 13.0);
        assert_eq!(patched.center_2, 0.5);
    }

    /// A drag past a word's last letter, far along a row of cells that are
    /// not whole points wide, takes that letter in.
    #[test]
    fn a_drag_takes_in_the_letter_it_passed() {
        let mut emu = Emulator::new(120, 5, 10);
        let line = format!("{}https://a.b/70", "x".repeat(80));
        emu.feed(line.as_bytes());
        let term = emu.terminal();
        let last = line.len() as u16 - 1;
        for (cell, pad) in [(7.8f32, 12.0f32), (8.4, 12.0), (7.22, 0.0), (6.5, 7.5)] {
            let geometry = GestureGeometry { columns: 120, cell_width: keys::whole_cell(cell) as u32, padding_left: pad as u32, screen_height: 100 };
            let at = |col: f32| keys::in_whole_cells(pad + col * cell, pad, cell) as f64;
            // Just into the blank cell after it, and most of the way over it.
            for to in [last as f32 + 1.05, last as f32 + 0.9] {
                let mut gesture = Gesture::new().unwrap();
                let mut press = GPress::new().unwrap();
                press.set_position(at(80.1), 5.0).unwrap();
                press.apply(&mut gesture, term, term.grid_ref(viewport(80, 0)).unwrap()).unwrap();
                let mut drag = DragEvent::new().unwrap();
                drag.set_position(at(to), 5.0).unwrap();
                let sel = drag.apply(&mut gesture, term, term.grid_ref(viewport(to as u16, 0)).unwrap(), geometry).unwrap();
                term.set_selection(sel.as_ref()).unwrap();
                let text = term.format_selection_alloc(FormatOptions::new());
                assert_eq!(text.ok().flatten().map(|t| String::from_utf8_lossy(&t).into_owned()).as_deref(), Some("https://a.b/70"), "{cell} {to}");
            }
        }
    }

    #[test]
    fn the_cursor_glides_only_where_the_program_moved_it() {
        let at = CursorCell { pane: 1, col: 3, row: 2, grid: (7.8, 17.0, 10.0, 6.0) };
        let next = CursorCell { col: 4, ..at };
        assert!(next.glides_from(Some(&at), Duration::ZERO, true));
        // Hidden while the program redrew, then shown elsewhere.
        assert!(next.glides_from(Some(&at), Duration::from_millis(16), true));
        assert!(!next.glides_from(Some(&at), Duration::from_secs(2), true));
        // First seen, another pane's, or another font size.
        assert!(!next.glides_from(None, Duration::ZERO, true));
        assert!(!CursorCell { pane: 2, ..next }.glides_from(Some(&at), Duration::ZERO, true));
        assert!(!CursorCell { grid: (9.0, 20.0, 10.0, 6.0), ..next }.glides_from(Some(&at), Duration::ZERO, true));
        // A new shell drew its prompt: nothing was typed yet.
        assert!(!next.glides_from(Some(&at), Duration::ZERO, false));
    }

    #[test]
    fn cells_are_whole_device_pixels() {
        // Cascadia Mono's advance at 16 points.
        assert_eq!(cell_width(9.375, 0.0, 2.0), 9.5);
        assert_eq!(cell_width(9.375, 0.0, 1.0), 9.0);
        assert_eq!(cell_width(9.375, 0.5, 2.0), 10.0);
        assert_eq!(cell_width(8.0, 0.0, 2.0), 8.0);
        assert_eq!(cell_width(0.2, 0.0, 2.0), 1.0);
    }

    #[test]
    fn a_resting_cursor_is_on_whole_pixels() {
        let at = CursorCell { pane: 1, col: 3, row: 2, grid: (7.8, 17.0, 10.0, 6.0) };
        assert_eq!(at.corner(2.0), (33.5, 40.0));
        assert_eq!(at.corner(1.0), (33.0, 40.0));
    }

    #[test]
    fn urls_under_the_pointer() {
        let line = "see https://example.com/a?b=1). and http://x.io";
        assert_eq!(find_url(line, 10).as_deref(), Some("https://example.com/a?b=1"));
        assert_eq!(find_url(line, 40).as_deref(), Some("http://x.io"));
        assert_eq!(find_url(line, 1), None);
        assert_eq!(find_url("(https://a.b/c_(d))", 3).as_deref(), Some("https://a.b/c_(d)"));
        assert_eq!(find_url("见：https://a.b/pull/69。接着", "见：https".len()).as_deref(), Some("https://a.b/pull/69"));
    }

    #[test]
    fn scrollbar_thumb_and_drag_round_trip() {
        // No history or tiny view produces no thumb.
        assert_eq!(scrollbar_thumb(0, 0, 24, 500.0), None);
        assert_eq!(scrollbar_thumb(10, 100, 24, 5.0), None);

        let (history, rows, view_h) = (2000usize, 40usize, 600.0f32);
        // Scrolled to top: thumb sits at top inset, never smaller than min height.
        let (top_at_start, thumb_h) = scrollbar_thumb(history, history, rows, view_h).unwrap();
        assert!((top_at_start - SCROLLBAR_TRACK_INSET_Y).abs() < 0.01);
        assert!(thumb_h >= SCROLLBAR_MIN_THUMB_PX);
        assert_eq!(scrollbar_row_for_top(top_at_start, thumb_h, history, view_h), 0);

        // Live bottom: thumb stays inside the bottom inset and maps back to `history`.
        let (top_at_end, _) = scrollbar_thumb(0, history, rows, view_h).unwrap();
        assert!((top_at_end + thumb_h - (view_h - SCROLLBAR_TRACK_INSET_Y)).abs() < 0.01);
        assert_eq!(scrollbar_row_for_top(top_at_end, thumb_h, history, view_h), history);

        // Midpoint round-trips cleanly.
        let (mid_top, _) = scrollbar_thumb(history / 2, history, rows, view_h).unwrap();
        assert_eq!(scrollbar_row_for_top(mid_top, thumb_h, history, view_h), history / 2);

        // Clamping beyond track ends lands at 0 and history.
        assert_eq!(scrollbar_row_for_top(-100.0, thumb_h, history, view_h), 0);
        assert_eq!(scrollbar_row_for_top(view_h + 100.0, thumb_h, history, view_h), history);
    }
}
