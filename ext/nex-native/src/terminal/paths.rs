//! Hit testing only. No filesystem probes: the pane might be remote.
use crate::paint::TextRun;

/// Map both halves of a wide glyph to one UTF-8 offset. The paint model
/// already knows the cell widths, including combining sequences.
pub(super) fn append_row(
    text: &mut String,
    runs: &[TextRun],
    cols: u16,
    pointer: Option<u16>,
) -> Option<usize> {
    let mut col = 0;
    let mut offset = None;
    for run in runs {
        if run.col < col {
            continue;
        }
        if let Some(x) = pointer
            && x >= col
            && x < run.col
        {
            offset = Some(text.len() + (x - col) as usize);
        }
        text.extend(std::iter::repeat_n(' ', (run.col - col) as usize));
        col = run.col.saturating_add(run.cells);
        if let Some(x) = pointer
            && x >= run.col
            && x < col
        {
            let inside = if run.centred {
                0
            } else {
                run.text
                    .char_indices()
                    .nth((x - run.col) as usize)
                    .map_or(0, |(i, _)| i)
            };
            offset = Some(text.len() + inside);
        }
        text.push_str(&run.text);
    }
    if let Some(x) = pointer
        && x >= col
        && x < cols
    {
        offset = Some(text.len() + (x - col) as usize);
    }
    text.extend(std::iter::repeat_n(' ', cols.saturating_sub(col) as usize));
    offset
}

fn number(s: &str) -> Option<u32> {
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u32>()
        .ok()
        .filter(|n| *n > 0 && *n <= i32::MAX as u32)
}

fn parse(candidate: &str) -> Option<(String, u32)> {
    let mut path = candidate.trim_end_matches(['.', ',', ';', ':', '，', '。']);
    let mut line = 0;
    if let Some((base, suffix)) = path.rsplit_once("#L") {
        line = number(suffix)?;
        path = base;
    } else if let Some((base, suffix)) = path.rsplit_once(':') {
        line = number(suffix)?;
        path = base;
        if let Some((base, first)) = path.rsplit_once(':') {
            line = number(first)?;
            path = base;
        }
    }
    if path.len() > 4096
        || path.contains(':')
        || path.ends_with('/')
        || path.starts_with("//")
        || path.starts_with('-')
        || path.contains(".../")
        || path.contains("…/")
        || path.starts_with('$')
        || path.chars().any(char::is_control)
    {
        return None;
    }
    let name = path.rsplit('/').next()?;
    if matches!(name, "" | "." | "..") {
        return None;
    }
    let filename = name
        .rsplit_once('.')
        .is_some_and(|(_, ext)| ext.chars().any(char::is_alphabetic) && !ext.contains(' '));
    if !path.contains('/')
        && !filename
        && !matches!(name, "Makefile" | "Dockerfile" | "LICENSE" | "README")
    {
        return None;
    }
    Some((path.replace("\\ ", " "), line))
}

fn boundary(c: char) -> bool {
    c.is_whitespace() || "<>\"'|\u{60}()[]{}=，。；".contains(c)
}

pub(super) fn find(text: &str, at: usize) -> Option<(String, u32)> {
    if at >= text.len() || !text.is_char_boundary(at) {
        return None;
    }
    // A source location can be inside or outside the quotes.
    for quote in ['"', '\'', '\u{60}'] {
        let mut quotes = text.match_indices(quote);
        while let (Some((start, _)), Some((end, _))) = (quotes.next(), quotes.next()) {
            let tail = &text[end + 1..];
            let suffix = tail
                .split(|c: char| !c.is_ascii_digit() && c != ':' && c != '#' && c != 'L')
                .next()?;
            if start < at && at < end + 1 + suffix.len() {
                return parse(&format!("{}{}", &text[start + 1..end], suffix));
            }
        }
    }
    // An absolute or explicitly relative path printed on its own line.
    let full = text.trim();
    let first = full.split_ascii_whitespace().next()?;
    let bare_directory = first.contains('/') && !first.rsplit('/').next()?.contains('.');
    if bare_directory || full.starts_with('/') || full.starts_with("./") || full.starts_with("../")
    {
        let start = text.len() - text.trim_start().len();
        if at >= start
            && at < start + full.len()
            && full.contains(' ')
            && !full.contains(['|', '<', '>', '"', '\''])
            && !full.contains(" /")
            && !full.contains(" ./")
            && let Some(file) = parse(full)
            && (file.1 > 0
                || file
                    .0
                    .rsplit_once('.')
                    .is_some_and(|(_, ext)| !ext.contains(' ')))
        {
            return Some(file);
        }
    }
    let mut start = 0;
    let mut escaped = false;
    for (i, c) in text.char_indices() {
        if boundary(c) && !(escaped && c == ' ') {
            if i > at {
                return parse(&text[start..i]);
            }
            if i == at {
                return None;
            }
            start = i + c.len_utf8();
        }
        escaped = c == '\\' && !escaped;
    }
    parse(&text[start..])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pointer_offsets_keep_wide_and_combining_columns() {
        let run = |col, cells, text: &str, centred| TextRun {
            col,
            cells,
            text: text.into(),
            centred,
            nerd_icon: false,
            expand_right: false,
            fg: (0, 0, 0).into(),
            bold: false,
            italic: false,
            alpha: 1.0,
        };
        let runs = [
            run(0, 2, "字", true),
            run(2, 1, "e\u{301}", true),
            run(3, 3, ".ts", false),
        ];
        for (col, offset) in [0, 0, 3, 6, 7, 8, 9].into_iter().enumerate() {
            let mut text = String::from("src/");
            let at = append_row(&mut text, &runs, 7, Some(col as u16)).unwrap();
            assert_eq!(text, "src/字e\u{301}.ts ");
            assert_eq!(at, offset + 4);
            if col < 6 {
                assert_eq!(find(&text, at).unwrap().0, text.trim());
            }
        }
    }

    #[test]
    fn paths_under_the_pointer() {
        for (line, token, expected, n) in [
            ("at (src/main.rs:42:7)", "main", "src/main.rs", 42),
            ("trace: ../测试/库.ts:18: error", "测", "../测试/库.ts", 18),
            ("see \"目录/a b.ts\":37:2 and more", "37", "目录/a b.ts", 37),
            ("'./a file.txt:4'", "file", "./a file.txt", 4),
            ("first.txt src/a\\ b.rs#L3", "b.rs", "src/a b.rs", 3),
            (
                "  /tmp/有 空格/测试.py:17  ",
                "空",
                "/tmp/有 空格/测试.py",
                17,
            ),
            ("src/目录/有 空格.rs:9", "空", "src/目录/有 空格.rs", 9),
            ("open Cargo.toml.", "toml", "Cargo.toml", 0),
            ("x ./Makefile y", "Make", "./Makefile", 0),
        ] {
            assert_eq!(
                find(line, line.find(token).unwrap()),
                Some((expected.to_string(), n)),
                "{line}"
            );
        }
        for line in [
            "plain",
            "12.34",
            "foo.ts:0",
            "foo.rs:9999999999999",
            "/",
            "../",
            "…/bad",
            "http://x.com/a.ts",
            "mailto:foo@dev.test",
            "$HOME/file",
        ] {
            assert_eq!(find(line, 0), None, "{line}");
        }
        assert_eq!(find("a.rs   b.rs", 5), None);
    }
}
