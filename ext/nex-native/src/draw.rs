//! Drawing a row's paint on a canvas: background runs, text placed by
//! cell, decorations, and box drawing and block elements as shapes so they
//! join across cells and rows at any font and line height.

use nsh_core::canvas::{CanvasFont, CanvasOp, CanvasTextAlign, CanvasTextBaseline};
use nsh_core::prelude::*;

use crate::paint::{RowPaint, Rgb, UnderlineKind};

pub fn hsla(c: Rgb, alpha: f32) -> Hsla {
    let rgba: Rgba = nsh_core::color::rgb(((c.r as u32) << 16) | ((c.g as u32) << 8) | c.b as u32);
    let mut h: Hsla = rgba.into();
    h.a *= alpha;
    h
}

/// Font metrics a row is drawn with.
#[derive(Debug, Clone, PartialEq)]
pub struct Metrics {
    pub font: String,
    pub bold: String,
    pub italic: String,
    pub bold_italic: String,
    pub cell_w: f32,
    /// The font's own advance per character; `cell_w` differs from it by
    /// the character spacing setting and by rounding to whole device pixels.
    pub advance: f32,
    pub line_h: f32,
    /// The baseline, from the row's top.
    pub baseline: f32,
    pub font_size: f32,
    /// Uniformly scaled font for 1-cell Nerd Font / PUA icons (empty falls back to `font_for`).
    pub nerd_font_1: String,
    /// Vertically centred baseline for `nerd_font_1`, from the row's top.
    pub nerd_baseline_1: f32,
    /// Uniformly scaled font for 2-cell-expanded Nerd Font icons (followed by a blank cell).
    pub nerd_font_2: String,
    /// Vertically centred baseline for `nerd_font_2`, from the row's top.
    pub nerd_baseline_2: f32,
    /// Horizontal centre offset (in cells from `r.col`) for an expanded icon.
    pub nerd_center_2: f32,
}

impl Metrics {
    pub fn font_for(&self, bold: bool, italic: bool) -> &str {
        match (bold, italic) {
            (false, false) => &self.font,
            (true, false) => &self.bold,
            (false, true) => &self.italic,
            (true, true) => &self.bold_italic,
        }
    }
}

/// A painter that skips fill styles equal to the current one, and sets
/// fonts from parsed ones. What it draws is what the plain painter draws.
struct Pen {
    p: Painter,
    fill: Option<Hsla>,
}

impl Pen {
    fn with(&mut self, f: impl FnOnce(Painter) -> Painter) {
        self.p = f(std::mem::take(&mut self.p));
    }

    fn fill(&mut self, color: Hsla) {
        if self.fill != Some(color) {
            self.fill = Some(color);
            self.with(|p| p.fill_color(color));
        }
    }

    fn rect(&mut self, x: f32, y: f32, w: f32, h: f32) {
        self.with(|p| p.fill_rect(px(x), px(y), px(w), px(h)));
    }

    /// `Painter::font`, with the CSS shorthand parsed once per thread.
    fn font(&mut self, font: &str) {
        thread_local! {
            static FONTS: std::cell::RefCell<Vec<(String, Option<CanvasFont>)>> = const { std::cell::RefCell::new(Vec::new()) };
        }
        let parsed = FONTS.with(|cache| {
            let mut cache = cache.borrow_mut();
            if let Some((_, f)) = cache.iter().find(|(k, _)| k == font) {
                return f.clone();
            }
            let f = CanvasFont::parse(font);
            if cache.len() >= 16 {
                cache.remove(0);
            }
            cache.push((font.to_owned(), f.clone()));
            f
        });
        if let Some(f) = parsed {
            self.with(|p| p.op(CanvasOp::Font(f)));
        }
    }
}

/// Marks that join the character before them instead of taking a cell:
/// combining diacritics, joiners and variation selectors.
fn zero_width(c: char) -> bool {
    matches!(c as u32,
        0x0300..=0x036F | 0x0483..=0x0489 | 0x0591..=0x05BD | 0x0610..=0x061A | 0x064B..=0x065F
        | 0x1AB0..=0x1AFF | 0x1DC0..=0x1DFF | 0x200B..=0x200F | 0x20D0..=0x20FF
        | 0xFE00..=0xFE0F | 0xFE20..=0xFE2F | 0xE0100..=0xE01EF)
}

/// `text` split into one string per cell (a character and the marks that
/// join it), or `None` when that does not give `cells` of them.
fn cell_clusters(text: &str, cells: u16) -> Option<Vec<String>> {
    let mut out: Vec<String> = Vec::with_capacity(cells as usize);
    for c in text.chars() {
        match out.last_mut() {
            Some(last) if zero_width(c) => last.push(c),
            _ => out.push(c.to_string()),
        }
    }
    (out.len() == cells as usize).then_some(out)
}

/// Draws `paint` with `m`.
pub fn draw(paint: &RowPaint, m: &Metrics) -> Painter {
    let mut pen = Pen { p: Painter::new(), fill: None };
    let (cw, lh) = (m.cell_w, m.line_h);
    // The last colour converted: runs and cells repeat colours.
    let mut last: Option<(Rgb, f32, Hsla)> = None;
    let mut color = |c: Rgb, a: f32| match last {
        Some((lc, la, h)) if lc == c && la == a => h,
        _ => {
            let h = hsla(c, a);
            last = Some((c, a, h));
            h
        }
    };
    for (col, n, c) in &paint.bgs {
        // Snap to whole points so neighbouring cells meet without seams.
        let x0 = (*col as f32 * cw).floor();
        let x1 = ((*col + *n) as f32 * cw).ceil();
        pen.fill(color(*c, 1.0));
        pen.rect(x0, 0.0, x1 - x0, lh);
    }
    let thin = (m.font_size / 12.0).max(1.0).round();
    // Powerline separators are segment background caps/arrows (e.g. Starship's
    // `` right beside `󰀵`): draw them before text so they never slice off an
    // adjacent icon or italic overhang.
    for b in &paint.boxes {
        if crate::paint::is_powerline(b.c) {
            let c = color(b.color, 1.0);
            draw_box(&mut pen, b.c, b.col as f32 * cw, cw, lh, c, thin);
        }
    }
    pen.with(|p| p.text_baseline(CanvasTextBaseline::Alphabetic));
    let mut current_font = "";
    let mut current_align = None;
    for r in &paint.texts {
        let (font, y, x) = if r.nerd_icon {
            if r.expand_right && !m.nerd_font_2.is_empty() {
                (&m.nerd_font_2[..], m.nerd_baseline_2, r.col as f32 * cw + m.nerd_center_2 * cw)
            } else if !m.nerd_font_1.is_empty() {
                (&m.nerd_font_1[..], m.nerd_baseline_1, r.col as f32 * cw + r.cells as f32 * cw / 2.0)
            } else {
                (m.font_for(r.bold, r.italic), m.baseline, r.col as f32 * cw + r.cells as f32 * cw / 2.0)
            }
        } else {
            let x = if r.centred { r.col as f32 * cw + r.cells as f32 * cw / 2.0 } else { r.col as f32 * cw };
            (m.font_for(r.bold, r.italic), m.baseline, x)
        };
        if font != current_font {
            pen.font(font);
            current_font = font;
        }
        let align = if r.centred { CanvasTextAlign::Center } else { CanvasTextAlign::Left };
        if current_align != Some(align) {
            pen.with(|p| p.text_align(align));
            current_align = Some(align);
        }
        pen.fill(color(r.fg, r.alpha));
        // With character spacing, or cells rounded to whole device pixels,
        // the grid is wider or narrower than the font's own advance, so a
        // run drawn whole would drift off its cells: each character goes to
        // its own cell instead.
        if !r.centred && (cw - m.advance).abs() > 0.01 {
            if let Some(clusters) = cell_clusters(&r.text, r.cells) {
                for (i, c) in clusters.iter().enumerate() {
                    let cx = (r.col as usize + i) as f32 * cw;
                    pen.with(|p| p.fill_text(c, px(cx), px(y)));
                }
                continue;
            }
        }
        pen.with(|p| p.fill_text(&r.text, px(x), px(y)));
    }
    for d in &paint.decorations {
        let x = d.col as f32 * cw;
        let w = d.cells as f32 * cw;
        let dc = color(d.color, 1.0);
        pen.fill(dc);
        match d.underline {
            None if d.overline => pen.rect(x, 1.0, w, thin),
            None => {
                let y = (m.baseline - m.font_size * 0.3).round();
                pen.rect(x, y, w, thin);
            }
            Some(kind) => {
                let y = (m.baseline + (lh - m.baseline) * 0.45).round().min(lh - thin);
                match kind {
                    UnderlineKind::Single => pen.rect(x, y, w, thin),
                    UnderlineKind::Double => {
                        pen.rect(x, y - thin, w, thin);
                        pen.rect(x, y + thin, w, thin);
                    }
                    UnderlineKind::Dotted => {
                        let mut xx = x;
                        while xx < x + w {
                            pen.rect(xx, y, thin, thin);
                            xx += thin * 2.0;
                        }
                    }
                    UnderlineKind::Dashed => {
                        let dash = (cw * 0.5).max(2.0);
                        let mut xx = x;
                        while xx < x + w {
                            pen.rect(xx, y, dash.min(x + w - xx), thin);
                            xx += dash * 2.0;
                        }
                    }
                    UnderlineKind::Curl => {
                        let amp = thin * 1.2;
                        let period = cw.max(4.0);
                        pen.with(|p| {
                            let mut path = p.begin_path().move_to(px(x), px(y));
                            let mut xx = x;
                            let mut up = true;
                            while xx < x + w {
                                let next = (xx + period / 2.0).min(x + w);
                                let cy = if up { y - amp * 2.0 } else { y + amp * 2.0 };
                                path = path.quadratic_curve_to(point(px((xx + next) / 2.0), px(cy)), point(px(next), px(y)));
                                xx = next;
                                up = !up;
                            }
                            path.stroke_color(dc).line_width(px(thin)).stroke()
                        });
                    }
                }
            }
        }
    }
    for b in &paint.boxes {
        if !crate::paint::is_powerline(b.c) {
            let c = color(b.color, 1.0);
            draw_box(&mut pen, b.c, b.col as f32 * cw, cw, lh, c, thin);
        }
    }
    pen.p
}

/// Line weights of a box-drawing character's four arms: up, right, down,
/// left. 1 light, 2 heavy, 3 double.
fn arms(c: char) -> Option<[u8; 4]> {
    Some(match c {
        '─' => [0, 1, 0, 1],
        '━' => [0, 2, 0, 2],
        '│' => [1, 0, 1, 0],
        '┃' => [2, 0, 2, 0],
        '┌' => [0, 1, 1, 0],
        '┍' => [0, 2, 1, 0],
        '┎' => [0, 1, 2, 0],
        '┏' => [0, 2, 2, 0],
        '┐' => [0, 0, 1, 1],
        '┑' => [0, 0, 1, 2],
        '┒' => [0, 0, 2, 1],
        '┓' => [0, 0, 2, 2],
        '└' => [1, 1, 0, 0],
        '┕' => [1, 2, 0, 0],
        '┖' => [2, 1, 0, 0],
        '┗' => [2, 2, 0, 0],
        '┘' => [1, 0, 0, 1],
        '┙' => [1, 0, 0, 2],
        '┚' => [2, 0, 0, 1],
        '┛' => [2, 0, 0, 2],
        '├' => [1, 1, 1, 0],
        '┝' => [1, 2, 1, 0],
        '┠' => [2, 1, 2, 0],
        '┣' => [2, 2, 2, 0],
        '┤' => [1, 0, 1, 1],
        '┥' => [1, 0, 1, 2],
        '┨' => [2, 0, 2, 1],
        '┫' => [2, 0, 2, 2],
        '┬' => [0, 1, 1, 1],
        '┯' => [0, 2, 1, 2],
        '┰' => [0, 1, 2, 1],
        '┳' => [0, 2, 2, 2],
        '┴' => [1, 1, 0, 1],
        '┷' => [1, 2, 0, 2],
        '┸' => [2, 1, 0, 1],
        '┻' => [2, 2, 0, 2],
        '┼' => [1, 1, 1, 1],
        '┿' => [1, 2, 1, 2],
        '╂' => [2, 1, 2, 1],
        '╋' => [2, 2, 2, 2],
        '╴' => [0, 0, 0, 1],
        '╵' => [1, 0, 0, 0],
        '╶' => [0, 1, 0, 0],
        '╷' => [0, 0, 1, 0],
        '╸' => [0, 0, 0, 2],
        '╹' => [2, 0, 0, 0],
        '╺' => [0, 2, 0, 0],
        '╻' => [0, 0, 2, 0],
        '╼' => [0, 2, 0, 1],
        '╽' => [1, 0, 2, 0],
        '╾' => [0, 1, 0, 2],
        '╿' => [2, 0, 1, 0],
        '═' => [0, 3, 0, 3],
        '║' => [3, 0, 3, 0],
        '╔' => [0, 3, 3, 0],
        '╗' => [0, 0, 3, 3],
        '╚' => [3, 3, 0, 0],
        '╝' => [3, 0, 0, 3],
        '╠' => [3, 3, 3, 0],
        '╣' => [3, 0, 3, 3],
        '╦' => [0, 3, 3, 3],
        '╩' => [3, 3, 0, 3],
        '╬' => [3, 3, 3, 3],
        '╒' => [0, 3, 1, 0],
        '╓' => [0, 1, 3, 0],
        '╕' => [0, 0, 1, 3],
        '╖' => [0, 0, 3, 1],
        '╘' => [1, 3, 0, 0],
        '╙' => [3, 1, 0, 0],
        '╛' => [1, 0, 0, 3],
        '╜' => [3, 0, 0, 1],
        '╞' => [1, 3, 1, 0],
        '╟' => [3, 1, 3, 0],
        '╡' => [1, 0, 1, 3],
        '╢' => [3, 0, 3, 1],
        '╤' => [0, 3, 1, 3],
        '╥' => [0, 1, 3, 1],
        '╧' => [1, 3, 0, 3],
        '╨' => [3, 1, 0, 1],
        '╪' => [1, 3, 1, 3],
        '╫' => [3, 1, 3, 1],
        _ => return None,
    })
}

fn draw_box(pen: &mut Pen, c: char, x: f32, cw: f32, lh: f32, color: Hsla, thin: f32) {
    pen.fill(color);
    let r = |pen: &mut Pen, x0: f32, y0: f32, w: f32, h: f32| pen.rect(x0, y0, w.max(0.0), h.max(0.0));
    // Block elements.
    let full = |pen: &mut Pen, fx0: f32, fy0: f32, fx1: f32, fy1: f32| {
        let x0 = (x + cw * fx0).floor();
        let x1 = (x + cw * fx1).ceil();
        let y0 = (lh * fy0).floor();
        let y1 = (lh * fy1).ceil();
        pen.rect(x0, y0, x1 - x0, y1 - y0)
    };
    if crate::paint::is_powerline(c) {
        return draw_powerline(pen, c, x, cw, lh, color, thin);
    }
    match c {
        '▀' => return full(pen, 0.0, 0.0, 1.0, 0.5),
        '▁' => return full(pen, 0.0, 7.0 / 8.0, 1.0, 1.0),
        '▂' => return full(pen, 0.0, 6.0 / 8.0, 1.0, 1.0),
        '▃' => return full(pen, 0.0, 5.0 / 8.0, 1.0, 1.0),
        '▄' => return full(pen, 0.0, 0.5, 1.0, 1.0),
        '▅' => return full(pen, 0.0, 3.0 / 8.0, 1.0, 1.0),
        '▆' => return full(pen, 0.0, 2.0 / 8.0, 1.0, 1.0),
        '▇' => return full(pen, 0.0, 1.0 / 8.0, 1.0, 1.0),
        '█' => return full(pen, 0.0, 0.0, 1.0, 1.0),
        '▉' => return full(pen, 0.0, 0.0, 7.0 / 8.0, 1.0),
        '▊' => return full(pen, 0.0, 0.0, 6.0 / 8.0, 1.0),
        '▋' => return full(pen, 0.0, 0.0, 5.0 / 8.0, 1.0),
        '▌' => return full(pen, 0.0, 0.0, 0.5, 1.0),
        '▍' => return full(pen, 0.0, 0.0, 3.0 / 8.0, 1.0),
        '▎' => return full(pen, 0.0, 0.0, 2.0 / 8.0, 1.0),
        '▏' => return full(pen, 0.0, 0.0, 1.0 / 8.0, 1.0),
        '▐' => return full(pen, 0.5, 0.0, 1.0, 1.0),
        '▔' => return full(pen, 0.0, 0.0, 1.0, 1.0 / 8.0),
        '▕' => return full(pen, 7.0 / 8.0, 0.0, 1.0, 1.0),
        '░' | '▒' | '▓' => {
            let a = match c {
                '░' => 0.25,
                '▒' => 0.5,
                _ => 0.75,
            };
            let mut faded = color;
            faded.a *= a;
            pen.fill(faded);
            return pen.rect(x, 0.0, cw, lh);
        }
        '▖' | '▗' | '▘' | '▙' | '▚' | '▛' | '▜' | '▝' | '▞' | '▟' => {
            // Quadrants: upper-left, upper-right, lower-left, lower-right.
            let q: [bool; 4] = match c {
                '▖' => [false, false, true, false],
                '▗' => [false, false, false, true],
                '▘' => [true, false, false, false],
                '▙' => [true, false, true, true],
                '▚' => [true, false, false, true],
                '▛' => [true, true, true, false],
                '▜' => [true, true, false, true],
                '▝' => [false, true, false, false],
                '▞' => [false, true, true, false],
                _ => [false, true, true, true],
            };
            for (i, on) in q.iter().enumerate() {
                if *on {
                    let (fx, fy) = ((i % 2) as f32 * 0.5, (i / 2) as f32 * 0.5);
                    full(pen, fx, fy, fx + 0.5, fy + 0.5);
                }
            }
            return;
        }
        _ => {}
    }
    // Rounded corners: two arms meeting in an arc.
    if matches!(c, '╭' | '╮' | '╯' | '╰') {
        let cx = (x + cw / 2.0).floor() + thin / 2.0;
        let cy = (lh / 2.0).floor() + thin / 2.0;
        let rad = (cw / 2.0).min(lh / 2.0);
        let (ex, ey) = match c {
            '╭' => (x + cw, lh),
            '╮' => (x, lh),
            '╯' => (x, 0.0),
            _ => (x + cw, 0.0),
        };
        // From the vertical edge to the centre, around, to the horizontal edge.
        let sx = if ex > cx { 1.0 } else { -1.0 };
        let sy = if ey > cy { 1.0 } else { -1.0 };
        return pen.with(|p| {
            p.begin_path()
                .move_to(px(cx), px(ey))
                .line_to(px(cx), px(cy + sy * rad))
                .quadratic_curve_to(point(px(cx), px(cy)), point(px(cx + sx * rad), px(cy)))
                .line_to(px(ex), px(cy))
                .stroke_color(color)
                .line_width(px(thin))
                .stroke()
        });
    }
    let Some([up, right, down, left]) = arms(c) else {
        // Dashed and diagonal lines: the font's glyph.
        let mut s = [0u8; 4];
        let s = c.encode_utf8(&mut s);
        return pen.with(|p| p.text_align(CanvasTextAlign::Center).fill_text(s, px(x + cw / 2.0), px(lh * 0.75)));
    };
    let heavy = thin * 2.0;
    let w = |k: u8| if k == 2 { heavy } else { thin };
    let cx = (x + cw / 2.0).floor();
    let cy = (lh / 2.0).floor();
    let gap = thin * 2.0; // between the strokes of a double line
    // Horizontal arms.
    for (k, from, to) in [(left, x, cx + w(up.max(down)).max(thin)), (right, cx, x + cw)] {
        if k == 0 {
            continue;
        }
        if k == 3 {
            r(pen, from, cy - gap / 2.0 - thin / 2.0, to - from, thin);
            r(pen, from, cy + gap / 2.0 - thin / 2.0 + thin / 2.0, to - from, thin);
        } else {
            let t = w(k);
            r(pen, from, cy - (t / 2.0).floor(), to - from, t);
        }
    }
    for (k, from, to) in [(up, 0.0, cy + w(left.max(right)).max(thin)), (down, cy, lh)] {
        if k == 0 {
            continue;
        }
        if k == 3 {
            r(pen, cx - gap / 2.0 - thin / 2.0, from, thin, to - from);
            r(pen, cx + gap / 2.0, from, thin, to - from);
        } else {
            let t = w(k);
            r(pen, cx - (t / 2.0).floor(), from, t, to - from);
        }
    }
}

/// A Powerline separator filling its cell: from the left edge to the
/// right one and from the row's top to its bottom, so it meets the
/// segments' backgrounds on both sides without a seam.
fn draw_powerline(pen: &mut Pen, c: char, x: f32, cw: f32, lh: f32, color: Hsla, thin: f32) {
    // Snapped as the backgrounds are, so the edges meet them exactly.
    let (l, r, mid) = (x.floor(), (x + cw).ceil(), lh / 2.0);
    let cw = r - l;
    // A half circle is drawn as a half ellipse: two quarter curves.
    let k = 0.5523;
    pen.with(|p| {
        let p = p.begin_path();
        match c {
            // Solid arrows.
            '\u{E0B0}' => p.move_to(px(l), px(0.0)).line_to(px(r), px(mid)).line_to(px(l), px(lh)).close_path().fill_color(color).fill(),
            '\u{E0B2}' => p.move_to(px(r), px(0.0)).line_to(px(l), px(mid)).line_to(px(r), px(lh)).close_path().fill_color(color).fill(),
            // Thin arrows.
            '\u{E0B1}' => p.move_to(px(l), px(0.0)).line_to(px(r - thin / 2.0), px(mid)).line_to(px(l), px(lh)).stroke_color(color).line_width(px(thin)).stroke(),
            '\u{E0B3}' => p.move_to(px(r), px(0.0)).line_to(px(l + thin / 2.0), px(mid)).line_to(px(r), px(lh)).stroke_color(color).line_width(px(thin)).stroke(),
            // Half circles, solid and outlined.
            '\u{E0B4}' | '\u{E0B5}' => {
                let p = p
                    .move_to(px(l), px(0.0))
                    .bezier_curve_to(point(px(l + cw * k), px(0.0)), point(px(r), px(mid - mid * k)), point(px(r), px(mid)))
                    .bezier_curve_to(point(px(r), px(mid + mid * k)), point(px(l + cw * k), px(lh)), point(px(l), px(lh)));
                if c == '\u{E0B4}' { p.close_path().fill_color(color).fill() } else { p.stroke_color(color).line_width(px(thin)).stroke() }
            }
            '\u{E0B6}' | '\u{E0B7}' => {
                let p = p
                    .move_to(px(r), px(0.0))
                    .bezier_curve_to(point(px(r - cw * k), px(0.0)), point(px(l), px(mid - mid * k)), point(px(l), px(mid)))
                    .bezier_curve_to(point(px(l), px(mid + mid * k)), point(px(r - cw * k), px(lh)), point(px(r), px(lh)));
                if c == '\u{E0B6}' { p.close_path().fill_color(color).fill() } else { p.stroke_color(color).line_width(px(thin)).stroke() }
            }
            // Solid triangles, named by the corner they fill.
            '\u{E0B8}' => p.move_to(px(l), px(0.0)).line_to(px(r), px(lh)).line_to(px(l), px(lh)).close_path().fill_color(color).fill(),
            '\u{E0BA}' => p.move_to(px(r), px(0.0)).line_to(px(r), px(lh)).line_to(px(l), px(lh)).close_path().fill_color(color).fill(),
            '\u{E0BC}' => p.move_to(px(l), px(0.0)).line_to(px(r), px(0.0)).line_to(px(l), px(lh)).close_path().fill_color(color).fill(),
            _ => p.move_to(px(l), px(0.0)).line_to(px(r), px(0.0)).line_to(px(r), px(lh)).close_path().fill_color(color).fill(),
        }
    });
    // The path set its own fill: the pen's cached one is stale.
    pen.fill = None;
}

#[cfg(test)]
#[path = "draw_reference.rs"]
pub(crate) mod reference;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paint::{BoxGlyph, Decoration, TextRun};

    /// Replays a drawing's state changes and lists what it paints, each
    /// with the fill, font and alignment it is painted with: two drawings
    /// that list alike paint alike.
    fn painted(p: Painter) -> Vec<String> {
        let mut fill = String::new();
        let mut font = String::new();
        let mut align = String::new();
        let mut out = Vec::new();
        for op in p.finish().ops {
            match op {
                CanvasOp::FillStyle(paint) => fill = format!("{paint:?}"),
                CanvasOp::Font(f) => font = format!("{f:?}"),
                CanvasOp::TextAlign(a) => align = format!("{a:?}"),
                CanvasOp::FillRect(_) => out.push(format!("{op:?} fill={fill}")),
                CanvasOp::FillText { .. } => out.push(format!("{op:?} fill={fill} font={font} align={align}")),
                other => out.push(format!("{other:?}")),
            }
        }
        out
    }

    fn metrics() -> Metrics {
        Metrics {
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
        }
    }

    #[test]
    fn draws_what_the_reference_draws() {
        let red = Rgb { r: 200, g: 10, b: 10 };
        let blue = Rgb { r: 10, g: 10, b: 200 };
        let run = |col, text: &str, fg, bold, italic, centred, alpha| TextRun {
            col,
            cells: if centred { 2 } else { text.len() as u16 },
            text: text.into(),
            fg,
            bold,
            italic,
            centred,
            nerd_icon: false,
            expand_right: false,
            alpha,
        };
        let mut paint = RowPaint {
            cols: 120,
            bgs: vec![(0, 3, red), (3, 2, red), (8, 4, blue)],
            texts: vec![
                run(0, "abc", red, false, false, false, 1.0),
                run(4, "def", red, false, false, false, 1.0),
                run(8, "bold", blue, true, false, false, 1.0),
                run(13, "中", blue, true, false, true, 1.0),
                run(16, "it", blue, false, true, false, 0.66),
                run(19, "bi", red, true, true, false, 1.0),
            ],
            decorations: [
                Some(UnderlineKind::Single),
                Some(UnderlineKind::Double),
                Some(UnderlineKind::Curl),
                Some(UnderlineKind::Dotted),
                Some(UnderlineKind::Dashed),
                None,
            ]
            .into_iter()
            .enumerate()
            .map(|(i, u)| Decoration { col: i as u16 * 3, cells: 3, color: if i % 2 == 0 { red } else { blue }, underline: u, overline: false })
            .chain([Decoration { col: 30, cells: 2, color: blue, underline: None, overline: true }])
            .collect(),
            boxes: Vec::new(),
        };
        let glyphs: Vec<char> = (0x2500u32..=0x259F).filter_map(char::from_u32).collect();
        paint.boxes = glyphs
            .iter()
            .enumerate()
            .map(|(i, &c)| BoxGlyph { col: 40 + (i % 80) as u16, c, color: if i % 7 < 4 { red } else { blue } })
            .collect();
        let m = metrics();
        let new = painted(draw(&paint, &m));
        let old = painted(reference::draw(&paint, &m));
        assert_eq!(new, old);
        // Fewer operations for the same picture.
        assert!(draw(&paint, &m).finish().ops.len() < reference::draw(&paint, &m).finish().ops.len());
    }

    #[test]
    fn character_spacing_puts_each_character_on_its_cell() {
        use nsh_core::canvas::Num;
        let fg = Rgb { r: 200, g: 200, b: 200 };
        let paint = RowPaint {
            cols: 20,
            bgs: Vec::new(),
            texts: vec![TextRun {
                col: 2,
                cells: 3,
                text: "ae\u{301}b".into(),
                fg,
                bold: false,
                italic: false,
                centred: false,
                nerd_icon: false,
                expand_right: false,
                alpha: 1.0,
            }],
            decorations: Vec::new(),
            boxes: Vec::new(),
        };
        let texts = |m: &Metrics| -> Vec<(String, f32)> {
            draw(&paint, m)
                .finish()
                .ops
                .into_iter()
                .filter_map(|op| match op {
                    CanvasOp::FillText { text, x: Num::Const(x), .. } => Some((text.to_string(), x)),
                    _ => None,
                })
                .collect()
        };
        // At the font's own advance the run is drawn whole.
        assert_eq!(texts(&metrics()), vec![("ae\u{301}b".to_string(), 2.0 * 8.4)]);
        // Wider cells: one draw per cell, the accent kept with its letter.
        let wide = Metrics { cell_w: 9.0, ..metrics() };
        assert_eq!(texts(&wide), vec![("a".to_string(), 18.0), ("e\u{301}".to_string(), 27.0), ("b".to_string(), 36.0)]);
        // A run whose characters do not match its cells stays whole.
        assert_eq!(cell_clusters("abc", 2), None);
    }

    #[test]
    fn powerline_caps_draw_before_adjacent_nerd_font_icons_and_icons_use_scaled_fonts() {
        use nsh_core::canvas::Num;
        let pink = Rgb { r: 243, g: 139, b: 168 };
        let crust = Rgb { r: 17, g: 17, b: 27 };
        let paint = RowPaint {
            cols: 20,
            bgs: vec![(1, 5, pink)],
            texts: vec![
                TextRun {
                    col: 1,
                    cells: 1,
                    text: "\u{F0035}".into(),
                    fg: crust,
                    bold: false,
                    italic: false,
                    centred: true,
                    nerd_icon: true,
                    expand_right: true,
                    alpha: 1.0,
                },
                TextRun {
                    col: 7,
                    cells: 1,
                    text: "\u{F0035}".into(),
                    fg: crust,
                    bold: false,
                    italic: false,
                    centred: true,
                    nerd_icon: true,
                    expand_right: false,
                    alpha: 1.0,
                },
            ],
            decorations: Vec::new(),
            boxes: vec![BoxGlyph { col: 0, c: '\u{E0B6}', color: pink }],
        };
        let m = Metrics {
            cell_w: 8.0,
            advance: 8.0,
            line_h: 16.0,
            baseline: 13.0,
            font_size: 13.0,
            nerd_font_1: "8px \"Symbols Nerd Font Mono\"".into(),
            nerd_baseline_1: 10.5,
            nerd_font_2: "11px \"Symbols Nerd Font Mono\"".into(),
            nerd_baseline_2: 11.5,
            nerd_center_2: 0.7,
            ..metrics()
        };
        let ops = draw(&paint, &m).finish().ops;
        let powerline_idx = ops.iter().position(|op| matches!(op, CanvasOp::Fill(..))).expect("powerline fill");
        let first_text_idx = ops.iter().position(|op| matches!(op, CanvasOp::FillText { .. })).expect("icon text");
        assert!(powerline_idx < first_text_idx, "powerline cap must paint before icon text");

        let mut last_font_size = 0.0f32;
        let mut icon_draws = Vec::new();
        for op in ops {
            match op {
                CanvasOp::Font(f) => last_font_size = f.size.0,
                CanvasOp::FillText { x: Num::Const(x), y: Num::Const(y), .. } => icon_draws.push((last_font_size, x, y)),
                _ => {}
            }
        }
        assert_eq!(icon_draws, vec![(11.0, 8.0 + 0.7 * 8.0, 11.5), (8.0, 7.0 * 8.0 + 4.0, 10.5)]);
    }
}
