//! What a terminal's rows paint, read from libghostty's render state.
//!
//! libghostty tracks which rows changed since the last frame; only those
//! rows' paint is rebuilt, and a row whose paint comes out equal is not
//! drawn again. Text is placed by cell, never by the font's advances: runs
//! of ASCII go out as one text from their first cell; every other
//! character is drawn alone, centred on its cells (one or two), so wide
//! characters, fallback fonts and symbols never push the rest of the line
//! off the grid.

use nsh_core::JsonValue;
use nex_core::emu::ghostty_vt::render::{CellIteration, CellIterator, CursorVisualStyle, Dirty, RenderState, RowIterator};
use nex_core::emu::ghostty_vt::screen::{CellContentTag, CellWide};
use nex_core::emu::ghostty_vt::style::{Id as StyleId, PaletteIndex, RgbColor, Style, StyleColor, Underline};
use nex_core::emu::ghostty_vt::Terminal;
use nex_core::emu::Palette;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

impl From<RgbColor> for Rgb {
    fn from(c: RgbColor) -> Self {
        Rgb { r: c.r, g: c.g, b: c.b }
    }
}

impl From<(u8, u8, u8)> for Rgb {
    fn from((r, g, b): (u8, u8, u8)) -> Self {
        Rgb { r, g, b }
    }
}

pub fn hex(s: &str) -> Option<Rgb> {
    let s = s.trim().trim_start_matches('#');
    if s.len() != 6 {
        return None;
    }
    let v = u32::from_str_radix(s, 16).ok()?;
    Some(Rgb { r: (v >> 16) as u8, g: (v >> 8) as u8, b: v as u8 })
}

/// Whether bold text promotes standard ANSI colours (0–7) to their bright
/// counterparts (8–15), or brightens any bold text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum BoldBright {
    #[default]
    Off,
    Ansi,
    Always,
}

/// Colours the view draws with besides the program's.
#[derive(Debug, Clone, PartialEq)]
pub struct Theme {
    pub palette: Palette,
    pub selection_bg: Rgb,
    pub selection_fg: Option<Rgb>,
    pub cursor_text: Rgb,
    pub match_bg: Rgb,
    pub current_match_bg: Rgb,
    pub match_fg: Rgb,
    pub minimum_contrast: f32,
    /// Map non-default text colours to the nearest colour in the theme's palette.
    pub force_palette: bool,
    /// Whether bold text uses bright colours.
    pub bold_is_bright: BoldBright,
    /// How much text fades toward the background, 0–1.
    pub dim: f32,
}

impl Default for Theme {
    fn default() -> Self {
        let palette = Palette::default();
        Theme {
            selection_bg: Rgb { r: 0x26, g: 0x4a, b: 0x78 },
            selection_fg: None,
            cursor_text: palette.background.into(),
            match_bg: Rgb { r: 0x5c, g: 0x4f, b: 0x12 },
            current_match_bg: Rgb { r: 0xf4, g: 0xd7, b: 0x22 },
            match_fg: Rgb { r: 0x14, g: 0x16, b: 0x1a },
            minimum_contrast: 1.0,
            force_palette: false,
            bold_is_bright: BoldBright::Off,
            dim: 0.0,
            palette,
        }
    }
}

impl Theme {
    pub fn fg(&self) -> Rgb {
        self.palette.foreground.into()
    }

    pub fn bg(&self) -> Rgb {
        self.palette.background.into()
    }

    /// From the JSON TSX passes: `{ foreground, background, cursor,
    /// cursorText, selectionBackground, selectionForeground, ansi: [16],
    /// matchBackground, currentMatchBackground, minimumContrast }`.
    pub fn from_json(v: &JsonValue) -> Theme {
        let mut t = Theme::default();
        let get = |k: &str| v.get(k).and_then(|x| x.as_str()).and_then(hex);
        let tuple = |c: Rgb| (c.r, c.g, c.b);
        if let Some(c) = get("foreground") {
            t.palette.foreground = tuple(c);
        }
        if let Some(c) = get("background") {
            t.palette.background = tuple(c);
            t.cursor_text = c;
        }
        if let Some(c) = get("cursor") {
            t.palette.cursor = tuple(c);
        }
        if let Some(c) = get("cursorText") {
            t.cursor_text = c;
        }
        if let Some(c) = get("selectionBackground") {
            t.selection_bg = c;
        }
        t.selection_fg = get("selectionForeground");
        if let Some(c) = get("matchBackground") {
            t.match_bg = c;
        }
        if let Some(c) = get("currentMatchBackground") {
            t.current_match_bg = c;
        }
        if let Some(ansi) = v.get("ansi").and_then(|a| a.as_array()) {
            for (i, c) in ansi.iter().take(16).enumerate() {
                if let Some(c) = c.as_str().and_then(hex) {
                    t.palette.ansi[i] = tuple(c);
                }
            }
        }
        t.minimum_contrast = v.get("minimumContrast").and_then(|b| b.as_f64()).unwrap_or(1.0) as f32;
        t.force_palette = v.get("forceThemePalette").and_then(|b| b.as_bool()).unwrap_or(false);
        t.bold_is_bright = match v.get("boldBrightColors").and_then(|s| s.as_str()) {
            Some("ansi") => BoldBright::Ansi,
            Some("always") => BoldBright::Always,
            Some("off") => BoldBright::Off,
            _ => {
                if v.get("boldIsBright").and_then(|b| b.as_bool()).unwrap_or(false) {
                    BoldBright::Ansi
                } else {
                    BoldBright::Off
                }
            }
        };
        t
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TextRun {
    pub col: u16,
    pub cells: u16,
    pub text: String,
    pub fg: Rgb,
    pub bold: bool,
    pub italic: bool,
    /// Drawn alone, centred on its cells.
    pub centred: bool,
    /// A Private Use Area / Nerd Font icon glyph drawn with uniform aspect-
    /// preserving sizing and vertical centering.
    pub nerd_icon: bool,
    /// Whether a 1-cell Nerd Font icon is immediately followed by a blank cell
    /// with the same background so it may expand cleanly into the trailing
    /// space without overflowing into `col - 1`.
    pub expand_right: bool,
    pub alpha: f32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum UnderlineKind {
    Single,
    Double,
    Curl,
    Dotted,
    Dashed,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Decoration {
    pub col: u16,
    pub cells: u16,
    pub color: Rgb,
    /// `None`: strikethrough. `Some(None)`-like overline is its own kind.
    pub underline: Option<UnderlineKind>,
    pub overline: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BoxGlyph {
    pub col: u16,
    pub c: char,
    pub color: Rgb,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct RowPaint {
    pub cols: u16,
    /// Backgrounds that differ from the terminal's: (col, cells, colour).
    pub bgs: Vec<(u16, u16, Rgb)>,
    pub texts: Vec<TextRun>,
    pub decorations: Vec<Decoration>,
    pub boxes: Vec<BoxGlyph>,
}

impl RowPaint {
    /// Whether both draw the same: all but how wide the screen is, so a
    /// resize leaves the rows it does not wrap anew alone.
    pub fn draws_as(&self, other: &RowPaint) -> bool {
        let RowPaint { cols: _, bgs, texts, decorations, boxes } = self;
        *texts == other.texts && *bgs == other.bgs && *decorations == other.decorations && *boxes == other.boxes
    }
}

/// The cursor as the frame shows it.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct CursorPaint {
    pub visible: bool,
    pub x: u16,
    pub y: u16,
    pub wide: bool,
    /// `block`, `bar`, `underline`, `hollow`.
    pub style: &'static str,
    /// The program set the style (DECSCUSR) rather than the default.
    pub blinking: bool,
    pub ch: Option<String>,
    pub bold: bool,
    pub color: Option<Rgb>,
}

/// Search highlights on screen: (row, first col, last col, current).
pub type Highlights = Vec<(u16, u16, u16, bool)>;

/// Characters drawn as shapes rather than from a font: box drawing, block
/// elements and the Powerline separators (prompts such as Starship put
/// them between coloured segments, so they must fill the cell's full
/// height and width to meet the backgrounds beside them).
pub fn is_box(c: char) -> bool {
    matches!(c as u32, 0x2500..=0x257F | 0x2580..=0x259F) || is_powerline(c)
}

/// The Powerline separators drawn as shapes: the solid and thin arrows
/// (``), the half circles (``) and the solid triangles
/// (``).
pub fn is_powerline(c: char) -> bool {
    matches!(c as u32, 0xE0B0..=0xE0B7 | 0xE0B8 | 0xE0BA | 0xE0BC | 0xE0BE)
}

/// Private Use Area glyphs used by Nerd Fonts (Material Design, Font Awesome,
/// Devicons, Octicons, Codicons, etc.), excluding the Powerline separators
/// drawn as vector geometry by [`is_box`].
pub fn is_nerd_font_symbol(c: char) -> bool {
    !is_powerline(c) && matches!(c as u32, 0xE000..=0xF8FF | 0xF0000..=0xFFFFD | 0x100000..=0x10FFFD)
}

fn blend(a: Rgb, b: Rgb, t: f32) -> Rgb {
    let m = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t).round() as u8;
    Rgb { r: m(a.r, b.r), g: m(a.g, b.g), b: m(a.b, b.b) }
}

fn luminance(c: Rgb) -> f32 {
    let ch = |v: u8| {
        let v = v as f32 / 255.0;
        if v <= 0.03928 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
    };
    0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b)
}

fn contrast(a: Rgb, b: Rgb) -> f32 {
    let (la, lb) = (luminance(a), luminance(b));
    (la.max(lb) + 0.05) / (la.min(lb) + 0.05)
}

/// Nudges `fg` toward black or white until it has `min` contrast on `bg`.
pub fn ensure_contrast(fg: Rgb, bg: Rgb, min: f32) -> Rgb {
    if min <= 1.0 || contrast(fg, bg) >= min {
        return fg;
    }
    let target = if luminance(bg) > 0.5 { Rgb::default() } else { Rgb { r: 255, g: 255, b: 255 } };
    let (mut lo, mut hi) = (0.0f32, 1.0f32);
    for _ in 0..8 {
        let mid = (lo + hi) / 2.0;
        if contrast(blend(fg, target, mid), bg) >= min {
            hi = mid;
        } else {
            lo = mid;
        }
    }
    blend(fg, target, hi)
}

fn push_decoration(list: &mut Vec<Decoration>, d: Decoration) {
    if let Some(last) = list.last_mut()
        && last.color == d.color
        && last.underline == d.underline
        && last.overline == d.overline
        && last.col + last.cells == d.col
    {
        last.cells += d.cells;
        return;
    }
    list.push(d);
}

/// What changed in a frame.
#[derive(Debug, Default)]
pub struct Frame {
    pub cols: u16,
    pub rows: u16,
    /// Rows whose paint was rebuilt.
    pub changed: Vec<(u16, RowPaint)>,
    pub cursor: CursorPaint,
    pub background: Rgb,
}

/// A view's render state: libghostty's, and the iterators it reuses.
pub struct Renderer {
    state: RenderState,
    rows: RowIterator,
    cells: CellIterator,
    /// Highlights drawn last frame, so rows that gain or lose one redraw.
    last_highlights: Highlights,
    /// The current row's highlights, reused from row to row.
    row_highlights: Vec<(u16, u16, bool)>,
}

/// What a row knows before its cells are read.
struct RowCtx<'a> {
    theme: &'a Theme,
    default_fg: Rgb,
    default_bg: Rgb,
    highlights: &'a [(u16, u16, bool)],
    /// The row's selected columns (inclusive), read once per row rather
    /// than asked of every cell.
    selection: Option<(u16, u16)>,
    /// Whether any cell of the row may have a hyperlink (false positives
    /// allowed), so rows without any skip the per-cell question.
    links: bool,
}

/// The last style read in a row, so a run of cells in one style reads it
/// (and resolves its foreground) once. Style ids belong to the row's page,
/// so the cache lives for one row only.
#[derive(Default)]
struct StyleCache {
    id: Option<StyleId>,
    style: Option<Style>,
    fg: Option<Rgb>,
    /// The background of a text cell in this style (outer `None`: not
    /// read yet). Cells without text carry a background of their own.
    bg: Option<Option<Rgb>>,
    /// Immediately preceding 1-cell Nerd Font icon `(col, bg)`, eligible to
    /// expand into `col + 1` when that cell is blank with matching background.
    pending_nerd_icon: Option<(u16, Option<Rgb>)>,
}

impl Renderer {
    pub fn new() -> Self {
        Renderer {
            state: RenderState::new().expect("render state"),
            rows: RowIterator::new().expect("row iterator"),
            cells: CellIterator::new().expect("cell iterator"),
            last_highlights: Vec::new(),
            row_highlights: Vec::new(),
        }
    }

    /// Reads what changed since the last frame (everything with `full`).
    pub fn frame(&mut self, term: &Terminal, theme: &Theme, highlights: &Highlights, full: bool) -> Frame {
        let Ok(snapshot) = self.state.update(term) else {
            return Frame::default();
        };
        let cols = snapshot.cols().unwrap_or(0);
        let rows = snapshot.rows().unwrap_or(0);
        let colors = snapshot.colors().ok();
        let default_fg: Rgb = colors.as_ref().map(|c| c.foreground.into()).unwrap_or(theme.fg());
        let default_bg: Rgb = colors.as_ref().map(|c| c.background.into()).unwrap_or(theme.bg());
        let all = full || matches!(snapshot.dirty(), Ok(Dirty::Full)) || *highlights != self.last_highlights;
        let mut changed = Vec::new();
        let row_hl = &mut self.row_highlights;
        if let Ok(mut row_iter) = self.rows.update(&snapshot) {
            let mut y: u16 = 0;
            while let Some(row) = row_iter.next() {
                let dirty = all || row.dirty().unwrap_or(true);
                if dirty {
                    if changed.capacity() == 0 {
                        changed.reserve(rows as usize);
                    }
                    let mut paint = RowPaint { cols, ..RowPaint::default() };
                    row_hl.clear();
                    row_hl.extend(highlights.iter().filter(|h| h.0 == y).map(|h| (h.1, h.2, h.3)));
                    let ctx = RowCtx {
                        theme,
                        default_fg,
                        default_bg,
                        highlights: row_hl,
                        selection: row.selection().ok().flatten().map(|s| (s.start_x, s.end_x)),
                        links: row.raw_row().and_then(|r| r.has_hyperlink()).unwrap_or(true),
                    };
                    if let Ok(mut cell_iter) = self.cells.update(row) {
                        let mut cache = StyleCache::default();
                        let mut x: u16 = 0;
                        while let Some(cell) = cell_iter.next() {
                            paint_cell(&mut paint, cell, x, &ctx, &mut cache);
                            x += 1;
                        }
                    }
                    for r in &mut paint.texts {
                        if !r.centred {
                            let trimmed = r.text.trim_end_matches(' ').len();
                            let cut = r.text.len() - trimmed;
                            r.text.truncate(trimmed);
                            r.cells -= cut as u16;
                        }
                    }
                    paint.texts.retain(|r| !r.text.is_empty());
                    changed.push((y, paint));
                    let _ = row.set_dirty(false);
                }
                y += 1;
            }
        }
        let cursor = snapshot.cursor().ok();
        let cursor = match cursor {
            Some(c) if c.visible && c.viewport.is_some() => {
                let v = c.viewport.unwrap();
                CursorPaint {
                    visible: true,
                    x: v.x,
                    y: v.y,
                    wide: false,
                    style: match c.visual_style {
                        CursorVisualStyle::Bar => "bar",
                        CursorVisualStyle::Underline => "underline",
                        CursorVisualStyle::BlockHollow => "hollow",
                        _ => "block",
                    },
                    blinking: c.blinking,
                    ch: None,
                    bold: false,
                    color: snapshot.cursor_color().ok().flatten().map(Into::into),
                }
            }
            // A hidden cursor still marks where the program reads input
            // (TUIs hide it and draw their own): the input method follows it.
            Some(c) if c.viewport.is_some() => {
                let v = c.viewport.unwrap();
                CursorPaint { x: v.x, y: v.y, ..CursorPaint::default() }
            }
            _ => CursorPaint::default(),
        };
        let _ = snapshot.clean();
        if self.last_highlights != *highlights {
            self.last_highlights.clone_from(highlights);
        }
        Frame { cols, rows, changed, cursor, background: default_bg }
    }
}

/// Graphemes a cell holds, read into a stack buffer (cells with more
/// codepoints than fit fall back to a heap read).
const GRAPHEME_BUF: usize = 8;

fn paint_cell(paint: &mut RowPaint, cell: &CellIteration<'_>, x: u16, ctx: &RowCtx<'_>, cache: &mut StyleCache) {
    let pending_icon = cache.pending_nerd_icon.take();
    let theme = ctx.theme;
    let raw = cell.raw_cell().ok();
    let wide = raw.and_then(|r| r.wide().ok()).unwrap_or(CellWide::Narrow);
    if matches!(wide, CellWide::SpacerTail | CellWide::SpacerHead) {
        return;
    }
    let cells: u16 = if matches!(wide, CellWide::Wide) { 2 } else { 1 };
    // Style and foreground depend on the style alone: read them when it
    // changes. Without a raw cell (never in practice) read them every time.
    let id = raw.and_then(|r| r.style_id().ok());
    if id.is_none() || cache.id != id {
        cache.id = id;
        cache.style = cell.style().ok();
        cache.fg = cell.fg_color().ok().flatten().map(Into::into);
        cache.bg = None;
    }
    let style = cache.style;
    let mut fg: Rgb = cache.fg.unwrap_or(ctx.default_fg);
    // A text cell's background is its style's; a cell without text may
    // carry one of its own (libghostty's background-only cells).
    let tag = raw.and_then(|r| r.content_tag().ok());
    let text_cell = id.is_some() && matches!(tag, Some(CellContentTag::Codepoint | CellContentTag::CodepointGrapheme));
    let mut bg_opt: Option<Rgb> = match cache.bg {
        Some(bg) if text_cell => bg,
        _ => {
            let bg = cell.bg_color().ok().flatten().map(Into::into);
            if text_cell {
                cache.bg = Some(bg);
            }
            bg
        }
    };
    let (bold, italic, faint, invisible, inverse, strike, overline, underline) = match &style {
        Some(s) => (s.bold, s.italic, s.faint, s.invisible, s.inverse, s.strikethrough, s.overline, s.underline),
        None => (false, false, false, false, false, false, false, Underline::None),
    };
    if bold && theme.bold_is_bright != BoldBright::Off {
        let ansi_idx = style.and_then(|s| match s.fg_color {
            StyleColor::Palette(PaletteIndex(i)) if i < 8 => Some(i as usize),
            _ => None,
        });
        if let Some(i) = ansi_idx {
            fg = theme.palette.ansi[i + 8].into();
        } else if theme.bold_is_bright == BoldBright::Always {
            fg = brighten(fg);
        }
    }
    if theme.force_palette && cache.fg.is_some() {
        fg = nearest_palette_color(fg, &theme.palette);
    }
    if inverse {
        let bg = bg_opt.unwrap_or(ctx.default_bg);
        bg_opt = Some(fg);
        fg = bg;
    }
    let mut alpha = if faint { 0.66 } else { 1.0 };
    if invisible {
        alpha = 0.0;
    }
    let hl = ctx.highlights.iter().find(|(a, b, _)| x >= *a && x <= *b);
    if let Some((_, _, current)) = hl {
        bg_opt = Some(if *current { theme.current_match_bg } else { theme.match_bg });
        fg = theme.match_fg;
        if !*current {
            fg = Rgb { r: 0xf4, g: 0xf4, b: 0xf4 };
        }
        alpha = 1.0;
    } else if ctx.selection.is_some_and(|(a, b)| x >= a && x <= b) {
        bg_opt = Some(theme.selection_bg);
        if let Some(sfg) = theme.selection_fg {
            fg = sfg;
        }
    }
    // A Powerline separator's colour is the background of the segment
    // beside it, which neither contrast nor fading changes: it keeps it.
    let shape_fg = fg;
    if !(theme.minimum_contrast <= 1.0) {
        let bg_eff = bg_opt.unwrap_or(ctx.default_bg);
        fg = ensure_contrast(fg, bg_eff, theme.minimum_contrast);
    }
    // A faded terminal (an inactive pane, a find in progress) dims its text
    // toward the background; find matches stay bright.
    if theme.dim > 0.0 && hl.is_none() {
        fg = blend(fg, bg_opt.unwrap_or(ctx.default_bg), theme.dim);
    }

    if let Some(bg) = bg_opt {
        match paint.bgs.last_mut() {
            Some((c, n, color)) if *color == bg && *c + *n == x => *n += cells,
            _ => paint.bgs.push((x, cells, bg)),
        }
    }

    let link = ctx.links && raw.and_then(|r| r.has_hyperlink().ok()).unwrap_or(false);
    let kind = match underline {
        Underline::Single => Some(UnderlineKind::Single),
        Underline::Double => Some(UnderlineKind::Double),
        Underline::Curly => Some(UnderlineKind::Curl),
        Underline::Dotted => Some(UnderlineKind::Dotted),
        Underline::Dashed => Some(UnderlineKind::Dashed),
        _ if link => Some(UnderlineKind::Dashed),
        _ => None,
    };
    let decorated = kind.is_some() || strike || overline;
    if let Some(k) = kind {
        push_decoration(&mut paint.decorations, Decoration { col: x, cells, color: fg, underline: Some(k), overline: false });
    }
    if strike {
        push_decoration(&mut paint.decorations, Decoration { col: x, cells, color: fg, underline: None, overline: false });
    }
    if overline {
        push_decoration(&mut paint.decorations, Decoration { col: x, cells, color: fg, underline: None, overline: true });
    }

    let expand_prev_icon = |paint: &mut RowPaint| {
        if !decorated
            && let Some((icon_col, icon_bg)) = pending_icon
            && icon_col + 1 == x
            && icon_bg == bg_opt
            && let Some(r) = paint.texts.last_mut()
            && r.nerd_icon
            && r.col == icon_col
        {
            r.expand_right = true;
        }
    };

    let mut buf = ['\0'; GRAPHEME_BUF];
    // One codepoint: read it from the raw cell; a cluster: ask for it.
    let single = match (tag, raw) {
        (Some(CellContentTag::Codepoint), Some(r)) => r.codepoint().ok().and_then(char::from_u32),
        _ => None,
    };
    let len = match single {
        Some('\0') => 0,
        Some(c) => {
            buf[0] = c;
            1
        }
        None => cell.graphemes_len().unwrap_or(0),
    };
    if len == 0 {
        expand_prev_icon(paint);
        return;
    }
    let heap;
    let graphemes: &[char] = if single.is_some() {
        &buf[..1]
    } else if len <= GRAPHEME_BUF {
        if cell.graphemes_buf(&mut buf[..len]).is_err() {
            return;
        }
        &buf[..len]
    } else {
        heap = cell.graphemes().unwrap_or_default();
        &heap
    };
    let Some(&c) = graphemes.first() else {
        expand_prev_icon(paint);
        return;
    };
    if c == ' ' || c == '\0' || alpha == 0.0 {
        expand_prev_icon(paint);
        if c == ' '
            && let Some(r) = paint.texts.last_mut()
            && !r.centred
            && r.fg == fg
            && r.col + r.cells == x
        {
            r.text.push(' ');
            r.cells += 1;
        }
        return;
    }
    if graphemes.len() == 1 && is_box(c) {
        let color = if is_powerline(c) { shape_fg } else { fg };
        paint.boxes.push(BoxGlyph { col: x, c, color });
        return;
    }
    if graphemes.len() == 1 && c.is_ascii() {
        match paint.texts.last_mut() {
            Some(r) if !r.centred && r.fg == fg && r.bold == bold && r.italic == italic && r.alpha == alpha && r.col + r.cells == x => {
                r.text.push(c);
                r.cells += 1;
            }
            _ => {
                let mut text = String::with_capacity(16);
                text.push(c);
                paint.texts.push(TextRun {
                    col: x,
                    cells: 1,
                    text,
                    fg,
                    bold,
                    italic,
                    centred: false,
                    nerd_icon: false,
                    expand_right: false,
                    alpha,
                })
            }
        }
    } else {
        let nerd_icon = graphemes.len() == 1 && cells == 1 && is_nerd_font_symbol(c);
        if nerd_icon {
            cache.pending_nerd_icon = Some((x, bg_opt));
        }
        paint.texts.push(TextRun {
            col: x,
            cells,
            text: graphemes.iter().collect(),
            fg,
            bold,
            italic,
            centred: true,
            nerd_icon,
            expand_right: false,
            alpha,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nex_core::emu::Emulator;

    fn frame(e: &Emulator) -> Frame {
        let mut r = Renderer::new();
        r.frame(e.terminal(), &Theme::default(), &Vec::new(), true)
    }

    #[test]
    fn runs_join_by_style_and_wide_characters_stand_alone() {
        let mut e = Emulator::new(20, 3, 10);
        e.feed("ab \x1b[31mcd\x1b[0m 中e".as_bytes());
        let f = frame(&e);
        let row0 = &f.changed.iter().find(|(y, _)| *y == 0).unwrap().1;
        let texts: Vec<(u16, &str, bool)> = row0.texts.iter().map(|r| (r.col, r.text.as_str(), r.centred)).collect();
        assert_eq!(texts, vec![(0, "ab", false), (3, "cd", false), (6, "中", true), (8, "e", false)]);
        assert_eq!(row0.texts[2].cells, 2);
    }

    #[test]
    fn only_changed_rows_are_rebuilt() {
        let mut e = Emulator::new(20, 5, 10);
        e.feed(b"one\r\ntwo\r\nthree");
        let mut r = Renderer::new();
        let first = r.frame(e.terminal(), &Theme::default(), &Vec::new(), false);
        assert_eq!(first.changed.len(), 5);
        e.feed(b"!");
        let next = r.frame(e.terminal(), &Theme::default(), &Vec::new(), false);
        let rows: Vec<u16> = next.changed.iter().map(|(y, _)| *y).collect();
        assert_eq!(rows, vec![2], "only the row typed on");
    }

    #[test]
    fn inverse_and_backgrounds_make_runs() {
        let mut e = Emulator::new(10, 2, 10);
        e.feed(b"\x1b[44m  \x1b[0m\x1b[7mx\x1b[0m");
        let f = frame(&e);
        let row0 = &f.changed[0].1;
        assert_eq!(row0.bgs.len(), 2);
        assert_eq!((row0.bgs[0].0, row0.bgs[0].1), (0, 2));
        assert_eq!((row0.bgs[1].0, row0.bgs[1].1), (2, 1));
    }

    #[test]
    fn box_drawing_is_geometry_and_cursor_is_reported() {
        let mut e = Emulator::new(10, 2, 10);
        e.feed("┌─┐".as_bytes());
        let f = frame(&e);
        assert!(f.changed[0].1.texts.is_empty());
        assert_eq!(f.changed[0].1.boxes.len(), 3);
        assert!(f.cursor.visible);
        assert_eq!((f.cursor.x, f.cursor.y), (3, 0));
    }

    #[test]
    fn powerline_separators_are_shapes_and_icons_are_text() {
        let mut e = Emulator::new(10, 2, 10);
        // A Starship segment: icon, name, solid arrow, half circle.
        e.feed("\u{F179}a\u{E0B0}\u{E0B4}".as_bytes());
        let f = frame(&e);
        let row0 = &f.changed[0].1;
        let boxes: Vec<(u16, char)> = row0.boxes.iter().map(|b| (b.col, b.c)).collect();
        assert_eq!(boxes, vec![(2, '\u{E0B0}'), (3, '\u{E0B4}')]);
        let texts: Vec<(u16, &str)> = row0.texts.iter().map(|r| (r.col, r.text.as_str())).collect();
        assert_eq!(texts, vec![(0, "\u{F179}"), (1, "a")]);
    }

    #[test]
    fn a_faded_pane_keeps_powerline_separators_in_their_segments_colour() {
        let mut e = Emulator::new(10, 2, 10);
        e.feed("\x1b[31;44mx\x1b[34;49m\u{E0B0}\x1b[0m".as_bytes());
        let mut theme = Theme::default();
        theme.dim = 0.5;
        let mut r = Renderer::new();
        let f = r.frame(e.terminal(), &theme, &Vec::new(), true);
        let row0 = &f.changed[0].1;
        // The separator matches the blue background before it; the text fades.
        assert_eq!(row0.boxes[0].color, row0.bgs[0].2);
        assert_ne!(row0.texts[0].fg, Rgb::from(theme.palette.ansi[1]));
    }

    #[test]
    fn a_hidden_cursor_keeps_its_cell() {
        let mut e = Emulator::new(10, 3, 10);
        e.feed(b"\x1b[?25l\x1b[2;5H");
        let f = frame(&e);
        assert!(!f.cursor.visible);
        assert_eq!((f.cursor.x, f.cursor.y), (4, 1));
    }

    #[test]
    fn contrast_is_raised_when_asked() {
        let out = ensure_contrast(Rgb { r: 40, g: 40, b: 40 }, Rgb { r: 20, g: 20, b: 20 }, 4.5);
        assert!(contrast(out, Rgb { r: 20, g: 20, b: 20 }) >= 4.4);
    }

    #[test]
    fn force_palette_maps_rgb_to_nearest_theme_color() {
        let mut e = Emulator::new(10, 2, 10);
        // Truecolor close to ANSI red (#cc3e28 in default palette).
        e.feed(b"\x1b[38;2;210;50;35mhi\x1b[0m");
        let mut theme = Theme::default();
        theme.force_palette = true;
        let mut r = Renderer::new();
        let f = r.frame(e.terminal(), &theme, &Vec::new(), true);
        let run = &f.changed[0].1.texts[0];
        let allowed: Vec<Rgb> = theme.palette.ansi.iter().map(|&c| Rgb::from(c)).chain(std::iter::once(theme.fg())).collect();
        assert!(allowed.contains(&run.fg), "expected a theme palette colour, got {:?}", run.fg);
    }

    #[test]
    fn nerd_font_icons_expand_only_into_matching_trailing_blank_cell() {
        let mut e = Emulator::new(30, 2, 10);
        // Starship pill: ``, Apple `󰀵`, space, user (same red bg -> expands).
        // Tight `[󰀵]` (followed by `]` -> stays 1 cell).
        // Cross-bg `\x1b[41m󰀵\x1b[44m ` (different bg -> stays 1 cell).
        e.feed("\x1b[31m\u{E0B6}\x1b[30;41m\u{F0035} u\x1b[0m [\u{F0035}] \x1b[41m\u{F0035}\x1b[44m \x1b[0m".as_bytes());
        let f = frame(&e);
        let icons: Vec<(u16, bool, bool)> = f.changed[0]
            .1
            .texts
            .iter()
            .filter(|r| r.text == "\u{F0035}")
            .map(|r| (r.col, r.nerd_icon, r.expand_right))
            .collect();
        assert_eq!(icons, vec![(1, true, true), (6, true, false), (9, true, false)]);
    }

    #[test]
    fn bold_bright_ansi_promotes_standard_ansi_to_bright() {
        let mut e = Emulator::new(10, 2, 10);
        // Bold + ANSI red (31 -> palette 1; bright red is palette 9).
        e.feed(b"\x1b[1;31mhi\x1b[0m");
        let mut theme = Theme::default();
        theme.bold_is_bright = BoldBright::Ansi;
        let mut r = Renderer::new();
        let f = r.frame(e.terminal(), &theme, &Vec::new(), true);
        let run = &f.changed[0].1.texts[0];
        assert_eq!(run.fg, Rgb::from(theme.palette.ansi[9]));
    }
}

/// Maps `c` to the perceptually nearest colour in `palette`'s 16 ANSI colours
/// or foreground.
fn nearest_palette_color(c: Rgb, palette: &Palette) -> Rgb {
    let mut best = Rgb::from(palette.foreground);
    let mut best_dist = color_dist(c, best);
    for &entry in &palette.ansi {
        let cand = Rgb::from(entry);
        let d = color_dist(c, cand);
        if d < best_dist {
            best = cand;
            best_dist = d;
        }
    }
    best
}

/// Redmean-weighted squared RGB distance (fast, perceptually balanced).
fn color_dist(a: Rgb, b: Rgb) -> i64 {
    let rmean = (a.r as i64 + b.r as i64) / 2;
    let dr = a.r as i64 - b.r as i64;
    let dg = a.g as i64 - b.g as i64;
    let db = a.b as i64 - b.b as i64;
    (((512 + rmean) * dr * dr) >> 8) + 4 * dg * dg + (((767 - rmean) * db * db) >> 8)
}

/// Lifts a colour gently toward bright white for "Bold text uses bright colors: Always".
fn brighten(c: Rgb) -> Rgb {
    let lift = |v: u8| ((v as f32 * 1.25).min(255.0).max((v as f32) + 28.0).min(255.0)) as u8;
    Rgb { r: lift(c.r), g: lift(c.g), b: lift(c.b) }
}

/// Frame and draw timings: `cargo test --release -- --ignored --nocapture bench_`.
#[cfg(test)]
mod bench {
    use super::*;
    use crate::draw::{draw, Metrics};
    use nex_core::emu::Emulator;
    use std::hint::black_box;
    use std::time::{Duration, Instant};

    const COLS: u16 = 200;
    const ROWS: u16 = 60;

    /// A deterministic screenful of mixed output: `ls --color`, 256-colour
    /// and truecolor words, CJK, box drawing, plain log lines.
    fn line(seed: &mut u64, out: &mut String) {
        let mut next = || {
            *seed ^= *seed << 13;
            *seed ^= *seed >> 7;
            *seed ^= *seed << 17;
            *seed
        };
        const WORDS: &[&str] = &["src", "target", "Cargo.toml", "README.md", "main.rs", "node_modules", "index.ts", "server", "paint", "terminal"];
        let w = |n: &mut dyn FnMut() -> u64| WORDS[(n() % WORDS.len() as u64) as usize];
        match next() % 6 {
            0 => {
                for _ in 0..12 {
                    let word = w(&mut next);
                    out.push_str(&format!("\x1b[01;34m{word}\x1b[0m  \x1b[01;32mrun.sh\x1b[0m  "));
                }
            }
            1 => {
                for _ in 0..20 {
                    let c = next() % 256;
                    let word = w(&mut next);
                    out.push_str(&format!("\x1b[38;5;{c}m{word} "));
                }
                out.push_str("\x1b[0m");
            }
            2 => {
                for _ in 0..14 {
                    let (r, g, b) = (next() % 256, next() % 256, next() % 256);
                    let word = w(&mut next);
                    out.push_str(&format!("\x1b[1;38;2;{r};{g};{b};48;2;20;30;40m{word}\x1b[0m \x1b[4mlink\x1b[0m "));
                }
            }
            3 => {
                for _ in 0..30 {
                    out.push_str("中文 測試 ");
                }
            }
            4 => {
                out.push_str("┌");
                out.push_str(&"─".repeat(60));
                out.push_str("┐ ▁▂▃▄▅▆▇█ ");
                out.push_str(&"plain text ".repeat(10));
            }
            _ => {
                out.push_str(&format!("[{:>8}] INFO ", next() % 100_000_000));
                for _ in 0..25 {
                    out.push_str(w(&mut next));
                    out.push(' ');
                }
            }
        }
        out.push_str("\r\n");
    }

    fn screenful(seed: &mut u64, lines: usize) -> String {
        let mut s = String::new();
        for _ in 0..lines {
            line(seed, &mut s);
        }
        s
    }

    fn per_iter(iters: u32, mut f: impl FnMut()) -> Duration {
        // Best of 5 batches.
        (0..5)
            .map(|_| {
                let t = Instant::now();
                for _ in 0..iters {
                    f();
                }
                t.elapsed() / iters
            })
            .min()
            .unwrap()
    }

    fn us(d: Duration) -> f64 {
        d.as_secs_f64() * 1e6
    }

    /// The renderer under test, and the reference it replaced.
    trait Frames {
        fn frame(&mut self, term: &nex_core::emu::ghostty_vt::Terminal, theme: &Theme, hl: &Highlights, full: bool) -> Frame;
    }
    impl Frames for Renderer {
        fn frame(&mut self, term: &nex_core::emu::ghostty_vt::Terminal, theme: &Theme, hl: &Highlights, full: bool) -> Frame {
            Renderer::frame(self, term, theme, hl, full)
        }
    }
    impl Frames for super::reference::Reference {
        fn frame(&mut self, term: &nex_core::emu::ghostty_vt::Terminal, theme: &Theme, hl: &Highlights, full: bool) -> Frame {
            super::reference::Reference::frame(self, term, theme, hl, full)
        }
    }

    struct Timings {
        full: Duration,
        with_hl: Duration,
        idle: Duration,
        one: Duration,
        scroll: Duration,
        scroll_feed: Duration,
        scrolled: usize,
    }

    fn run(r: &mut dyn Frames) -> Timings {
        let mut seed = 0x1234_5678u64;
        let mut e = Emulator::new(COLS, ROWS, 10_000);
        e.feed(screenful(&mut seed, 200).as_bytes());
        let theme = Theme::default();
        let hl: Highlights = Vec::new();
        let _ = r.frame(e.terminal(), &theme, &hl, true);
        // Full frame (theme change, resize, first paint).
        let full = per_iter(200, || {
            black_box(r.frame(e.terminal(), &theme, &hl, true));
        });
        // Search highlights on every third row.
        let hls: Highlights = (0..ROWS).step_by(3).map(|y| (y, 4, 12, y == 3)).collect();
        let with_hl = per_iter(200, || {
            black_box(r.frame(e.terminal(), &theme, &hls, true));
        });
        let _ = r.frame(e.terminal(), &theme, &hl, true);
        // Nothing changed: the cost of a frame with no dirty rows.
        let idle = per_iter(2000, || {
            black_box(r.frame(e.terminal(), &theme, &hl, false));
        });
        // One row changed: a character typed at the prompt (feed included).
        let one = per_iter(2000, || {
            e.feed(b"x\x08");
            black_box(r.frame(e.terminal(), &theme, &hl, false));
        });
        // Full scroll: one new line of output, every row moves.
        let lines: Vec<String> = (0..64).map(|_| screenful(&mut seed, 1)).collect();
        let mut i = 0;
        let mut feed_time = Duration::ZERO;
        let scroll = per_iter(200, || {
            let t = Instant::now();
            e.feed(lines[i % lines.len()].as_bytes());
            feed_time += t.elapsed();
            i += 1;
            black_box(r.frame(e.terminal(), &theme, &hl, false));
        });
        let scrolled = {
            e.feed(lines[0].as_bytes());
            r.frame(e.terminal(), &theme, &hl, false).changed.len()
        };
        Timings { full, with_hl, idle, one, scroll, scroll_feed: feed_time / 1000, scrolled }
    }

    #[test]
    #[ignore]
    fn bench_frame_and_draw() {
        // Alternate, so both see the same machine state.
        let mut before = run(&mut super::reference::Reference::new());
        let mut after = run(&mut Renderer::new());
        for _ in 0..2 {
            let b = run(&mut super::reference::Reference::new());
            let a = run(&mut Renderer::new());
            let min = |x: &mut Duration, y: Duration| *x = (*x).min(y);
            for (t, n) in [(&mut before, b), (&mut after, a)] {
                min(&mut t.full, n.full);
                min(&mut t.with_hl, n.with_hl);
                min(&mut t.idle, n.idle);
                min(&mut t.one, n.one);
                min(&mut t.scroll, n.scroll);
                min(&mut t.scroll_feed, n.scroll_feed);
            }
        }

        let mut seed = 0x1234_5678u64;
        let mut e = Emulator::new(COLS, ROWS, 10_000);
        e.feed(screenful(&mut seed, 200).as_bytes());
        let f = Renderer::new().frame(e.terminal(), &Theme::default(), &Vec::new(), true);
        let m = Metrics {
            font: "14px monospace".into(),
            bold: "bold 14px monospace".into(),
            italic: "italic 14px monospace".into(),
            bold_italic: "italic bold 14px monospace".into(),
            cell_w: 8.4,
            advance: 8.4,
            line_h: 18.0,
            baseline: 14.0,
            font_size: 14.0,
            nerd_font_1: String::new(),
            nerd_baseline_1: 14.0,
            nerd_font_2: String::new(),
            nerd_baseline_2: 14.0,
            nerd_center_2: 0.5,
        };
        let mut draw_before = Duration::MAX;
        let mut draw_after = Duration::MAX;
        for _ in 0..3 {
            draw_before = draw_before.min(per_iter(100, || {
                for (_, p) in &f.changed {
                    black_box(crate::draw::reference::draw(p, &m));
                }
            }));
            draw_after = draw_after.min(per_iter(100, || {
                for (_, p) in &f.changed {
                    black_box(draw(p, &m));
                }
            }));
        }
        let ops = |old: bool| -> Vec<usize> {
            f.changed
                .iter()
                .map(|(_, p)| if old { crate::draw::reference::draw(p, &m) } else { draw(p, &m) }.finish().ops.len())
                .collect()
        };
        let (ops_b, ops_a) = (ops(true), ops(false));
        let avg = |v: &[usize]| v.iter().sum::<usize>() as f64 / v.len() as f64;
        let runs: usize = f.changed.iter().map(|(_, p)| p.texts.len()).sum();

        println!("== native render benches: {COLS}x{ROWS}, mixed content (best of 3, per frame) ==");
        println!("{:<40} {:>10} {:>10}", "", "before", "after");
        let row = |name: &str, b: Duration, a: Duration| println!("{name:<40} {:>8.1}us {:>8.1}us", us(b), us(a));
        row("Renderer::frame full", before.full, after.full);
        row("Renderer::frame full + highlights", before.with_hl, after.with_hl);
        row("Renderer::frame nothing changed", before.idle, after.idle);
        row("Renderer::frame one row (incl. feed)", before.one, after.one);
        row("Renderer::frame full scroll (incl. feed)", before.scroll, after.scroll);
        row("  of which feed", before.scroll_feed, after.scroll_feed);
        row(&format!("draw::draw all {} rows", f.changed.len()), draw_before, draw_after);
        println!("rows rebuilt on a scroll: {} / {}", after.scrolled, before.scrolled);
        println!(
            "draw ops per row: avg {:.1} -> {:.1}, max {} -> {}; text runs per row avg {:.1}",
            avg(&ops_b),
            avg(&ops_a),
            ops_b.iter().max().unwrap(),
            ops_a.iter().max().unwrap(),
            runs as f64 / f.changed.len() as f64
        );
    }
}

/// The renderer as it was before the per-row / per-style caching, kept as
/// the reference the optimized one must match exactly.
#[cfg(test)]
mod reference {
    use super::*;

    pub struct Reference {
        state: RenderState,
        rows: RowIterator,
        cells: CellIterator,
        last_highlights: Highlights,
    }

    impl Reference {
        pub fn new() -> Self {
            Reference {
                state: RenderState::new().unwrap(),
                rows: RowIterator::new().unwrap(),
                cells: CellIterator::new().unwrap(),
                last_highlights: Vec::new(),
            }
        }

        pub fn frame(&mut self, term: &Terminal, theme: &Theme, highlights: &Highlights, full: bool) -> Frame {
            let Ok(snapshot) = self.state.update(term) else {
                return Frame::default();
            };
            let cols = snapshot.cols().unwrap_or(0);
            let rows = snapshot.rows().unwrap_or(0);
            let colors = snapshot.colors().ok();
            let default_fg: Rgb = colors.as_ref().map(|c| c.foreground.into()).unwrap_or(theme.fg());
            let default_bg: Rgb = colors.as_ref().map(|c| c.background.into()).unwrap_or(theme.bg());
            let all = full || matches!(snapshot.dirty(), Ok(Dirty::Full)) || *highlights != self.last_highlights;
            let mut changed = Vec::new();
            if let Ok(mut row_iter) = self.rows.update(&snapshot) {
                let mut y: u16 = 0;
                while let Some(row) = row_iter.next() {
                    let dirty = all || row.dirty().unwrap_or(true);
                    if dirty {
                        let mut paint = RowPaint { cols, ..RowPaint::default() };
                        let hl: Vec<(u16, u16, bool)> =
                            highlights.iter().filter(|h| h.0 == y).map(|h| (h.1, h.2, h.3)).collect();
                        if let Ok(mut cell_iter) = self.cells.update(row) {
                            let mut x: u16 = 0;
                            while let Some(cell) = cell_iter.next() {
                                paint_cell(&mut paint, cell, x, theme, default_fg, default_bg, &hl);
                                x += 1;
                            }
                        }
                        for r in &mut paint.texts {
                            if !r.centred {
                                let trimmed = r.text.trim_end_matches(' ').len();
                                let cut = r.text.len() - trimmed;
                                r.text.truncate(trimmed);
                                r.cells -= cut as u16;
                            }
                        }
                        paint.texts.retain(|r| !r.text.is_empty());
                        changed.push((y, paint));
                        let _ = row.set_dirty(false);
                    }
                    y += 1;
                }
            }
            let _ = snapshot.clean();
            self.last_highlights = highlights.clone();
            Frame { cols, rows, changed, cursor: CursorPaint::default(), background: default_bg }
        }
    }

    fn paint_cell(
        paint: &mut RowPaint,
        cell: &CellIteration<'_>,
        x: u16,
        theme: &Theme,
        default_fg: Rgb,
        default_bg: Rgb,
        highlights: &[(u16, u16, bool)],
    ) {
        let raw = cell.raw_cell().ok();
        let wide = raw.and_then(|r| r.wide().ok()).unwrap_or(CellWide::Narrow);
        if matches!(wide, CellWide::SpacerTail | CellWide::SpacerHead) {
            return;
        }
        let cells: u16 = if matches!(wide, CellWide::Wide) { 2 } else { 1 };
        let style = cell.style().ok();
        let mut fg: Rgb = cell.fg_color().ok().flatten().map(Into::into).unwrap_or(default_fg);
        let mut bg_opt: Option<Rgb> = cell.bg_color().ok().flatten().map(Into::into);
        let (bold, italic, faint, invisible, inverse, strike, overline, underline) = match &style {
            Some(s) => (s.bold, s.italic, s.faint, s.invisible, s.inverse, s.strikethrough, s.overline, s.underline),
            None => (false, false, false, false, false, false, false, Underline::None),
        };
        if inverse {
            let bg = bg_opt.unwrap_or(default_bg);
            bg_opt = Some(fg);
            fg = bg;
        }
        let mut alpha = if faint { 0.66 } else { 1.0 };
        if invisible {
            alpha = 0.0;
        }
        let hl = highlights.iter().find(|(a, b, _)| x >= *a && x <= *b);
        if let Some((_, _, current)) = hl {
            bg_opt = Some(if *current { theme.current_match_bg } else { theme.match_bg });
            fg = theme.match_fg;
            if !*current {
                fg = Rgb { r: 0xf4, g: 0xf4, b: 0xf4 };
            }
            alpha = 1.0;
        } else if cell.is_selected().unwrap_or(false) {
            bg_opt = Some(theme.selection_bg);
            if let Some(sfg) = theme.selection_fg {
                fg = sfg;
            }
        }
        let shape_fg = fg;
        let bg_eff = bg_opt.unwrap_or(default_bg);
        fg = ensure_contrast(fg, bg_eff, theme.minimum_contrast);
        if let Some(bg) = bg_opt {
            match paint.bgs.last_mut() {
                Some((c, n, color)) if *color == bg && *c + *n == x => *n += cells,
                _ => paint.bgs.push((x, cells, bg)),
            }
        }
        let link = raw.and_then(|r| r.has_hyperlink().ok()).unwrap_or(false);
        let kind = match underline {
            Underline::Single => Some(UnderlineKind::Single),
            Underline::Double => Some(UnderlineKind::Double),
            Underline::Curly => Some(UnderlineKind::Curl),
            Underline::Dotted => Some(UnderlineKind::Dotted),
            Underline::Dashed => Some(UnderlineKind::Dashed),
            _ if link => Some(UnderlineKind::Dashed),
            _ => None,
        };
        if let Some(k) = kind {
            push_decoration(&mut paint.decorations, Decoration { col: x, cells, color: fg, underline: Some(k), overline: false });
        }
        if strike {
            push_decoration(&mut paint.decorations, Decoration { col: x, cells, color: fg, underline: None, overline: false });
        }
        if overline {
            push_decoration(&mut paint.decorations, Decoration { col: x, cells, color: fg, underline: None, overline: true });
        }
        let graphemes = cell.graphemes().unwrap_or_default();
        let Some(&c) = graphemes.first() else { return };
        if c == ' ' || c == '\0' || alpha == 0.0 {
            if c == ' '
                && let Some(r) = paint.texts.last_mut()
                && !r.centred
                && r.fg == fg
                && r.col + r.cells == x
            {
                r.text.push(' ');
                r.cells += 1;
            }
            return;
        }
        if graphemes.len() == 1 && is_box(c) {
            let color = if is_powerline(c) { shape_fg } else { fg };
            paint.boxes.push(BoxGlyph { col: x, c, color });
            return;
        }
        if graphemes.len() == 1 && c.is_ascii() {
            match paint.texts.last_mut() {
                Some(r) if !r.centred && r.fg == fg && r.bold == bold && r.italic == italic && r.alpha == alpha && r.col + r.cells == x => {
                    r.text.push(c);
                    r.cells += 1;
                }
                _ => paint.texts.push(TextRun {
                    col: x,
                    cells: 1,
                    text: c.to_string(),
                    fg,
                    bold,
                    italic,
                    centred: false,
                    nerd_icon: false,
                    expand_right: false,
                    alpha,
                }),
            }
        } else {
            paint.texts.push(TextRun {
                col: x,
                cells,
                text: graphemes.iter().collect(),
                fg,
                bold,
                italic,
                centred: true,
                nerd_icon: graphemes.len() == 1 && cells == 1 && is_nerd_font_symbol(c),
                expand_right: false,
                alpha,
            });
        }
    }

    /// Every style the renderer distinguishes, wide and combining
    /// characters, hyperlinks, background-only cells (erase with a
    /// colour), selection, highlights, minimum contrast: the optimized
    /// renderer's frames equal the reference's, full and incremental.
    #[test]
    fn optimized_frames_equal_the_reference() {
        use nex_core::emu::ghostty_vt::selection::Selection;
        use nex_core::emu::ghostty_vt::terminal::{Point, PointCoordinate};
        use nex_core::emu::Emulator;
        let make = || {
            let mut e = Emulator::new(60, 16, 100);
            let mut s = String::new();
            for i in 0..40 {
                s.push_str(&format!(
                    "\x1b[0m{i:02} plain  \x1b[1mbold\x1b[0m \x1b[3mit\x1b[23m \x1b[2mfaint\x1b[22m \x1b[8mhid\x1b[28m \x1b[7minv\x1b[27m \
                     \x1b[9mstrike\x1b[29m \x1b[53mover\x1b[55m \x1b[4mu\x1b[4:2md\x1b[4:3mc\x1b[4:4mo\x1b[4:5mx\x1b[24m \
                     \x1b[38;5;{c}m256\x1b[38;2;10;200;{c}mtc\x1b[48;5;{c}mbg\x1b[49m \
                     \x1b]8;;http://x/{i}\x07link\x1b]8;;\x07 中文e\u{301} 👍🏽 ┌─┐▒▄ \x1b[41m\x1b[K\x1b[0m\r\n",
                    c = i * 6
                ));
            }
            s.push_str("\x1b[44m\x1b[2K   tail  \x1b[0m");
            e.feed(s.as_bytes());
            let t = e.terminal();
            let a = t.grid_ref(Point::Viewport(PointCoordinate { x: 5, y: 2 })).unwrap();
            let b = t.grid_ref(Point::Viewport(PointCoordinate { x: 20, y: 6 })).unwrap();
            let sel = Selection::new(a, b, false);
            t.set_selection(Some(&sel)).unwrap();
            e
        };
        let mut themes = vec![Theme::default()];
        let mut t2 = Theme::default();
        t2.minimum_contrast = 4.5;
        t2.selection_fg = Some(Rgb { r: 1, g: 2, b: 3 });
        themes.push(t2);
        let hls: Highlights = vec![(1, 3, 9, false), (4, 0, 2, true), (4, 30, 40, false)];
        for theme in &themes {
            for hl in [&Vec::new(), &hls] {
                // Two terminals fed alike: a render state takes the
                // terminal's dirty marks, so each renderer needs its own.
                let (mut ea, mut eb) = (make(), make());
                let mut a = Renderer::new();
                let mut b = Reference::new();
                let fa = a.frame(ea.terminal(), theme, hl, true);
                let fb = b.frame(eb.terminal(), theme, hl, true);
                assert_eq!(fa.changed.len(), 16);
                assert_eq!(fa.changed, fb.changed);
                // Incremental: a typed character, then scrolling output.
                for step in [&b"\x1b[3;3Hx\x1b[16;1H"[..], "\r\n\x1b[1;31mmore\x1b[0m 中\r\nlines\r\n".as_bytes()] {
                    ea.feed(step);
                    eb.feed(step);
                    let fa = a.frame(ea.terminal(), theme, hl, false);
                    let fb = b.frame(eb.terminal(), theme, hl, false);
                    assert!(!fa.changed.is_empty());
                    assert_eq!(fa.changed, fb.changed);
                }
            }
        }
    }
}
