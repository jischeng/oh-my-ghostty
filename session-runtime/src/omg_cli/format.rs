//! Formatting helpers (human-readable tables, JSON output, duration parsing).
use std::io::{self, Write};

use serde_json::Value;

use super::protocol::{DoctorResult, Pane, Tab, Window, Workspace};

/// Parse a duration string like `500ms`, `10s`, `1.5s`, `2m`, `1h`, or bare integer seconds (`30` -> 30s).
pub fn parse_duration_ms(raw: &str) -> Result<u64, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("duration cannot be empty".to_owned());
    }
    let (num_str, multiplier_ms): (&str, f64) = if let Some(v) = s.strip_suffix("ms") {
        (v, 1.0)
    } else if let Some(v) = s.strip_suffix('s') {
        (v, 1_000.0)
    } else if let Some(v) = s.strip_suffix('m') {
        (v, 60_000.0)
    } else if let Some(v) = s.strip_suffix('h') {
        (v, 3_600_000.0)
    } else {
        (s, 1_000.0)
    };
    let num: f64 = num_str
        .trim()
        .parse()
        .map_err(|_| format!("invalid duration `{raw}` (expected e.g. 500ms, 10s, 2m)"))?;
    if !num.is_finite() || num < 0.0 {
        return Err(format!("invalid duration `{raw}`: must be non-negative"));
    }
    let ms = (num * multiplier_ms).round();
    if ms > u64::MAX as f64 {
        return Err(format!("duration `{raw}` is too large"));
    }
    Ok(ms as u64)
}

pub fn print_json(value: &Value) -> io::Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, value)
        .map_err(|e| io::Error::other(format!("JSON serialization failed: {e}")))?;
    out.write_all(b"\n")?;
    out.flush()
}

pub fn print_table(headers: &[&str], rows: &[Vec<String>]) -> io::Result<()> {
    let mut widths: Vec<usize> = headers.iter().map(|h| h.len()).collect();
    for row in rows {
        for (i, cell) in row.iter().enumerate() {
            if i < widths.len() {
                widths[i] = widths[i].max(cell.chars().count());
            }
        }
    }
    let mut out = io::stdout().lock();
    for (i, h) in headers.iter().enumerate() {
        if i > 0 {
            out.write_all(b"  ")?;
        }
        if i + 1 < headers.len() {
            write!(out, "{h:<width$}", width = widths[i])?;
        } else {
            write!(out, "{h}")?;
        }
    }
    out.write_all(b"\n")?;
    for row in rows {
        for (i, cell) in row.iter().enumerate() {
            if i > 0 {
                out.write_all(b"  ")?;
            }
            if i + 1 < widths.len() {
                write!(out, "{cell:<width$}", width = widths[i])?;
            } else {
                write!(out, "{cell}")?;
            }
        }
        out.write_all(b"\n")?;
    }
    out.flush()
}

pub fn print_workspaces(workspaces: &[Workspace]) -> io::Result<()> {
    let rows: Vec<Vec<String>> = workspaces
        .iter()
        .map(|w| {
            vec![
                if w.is_active {
                    "*".to_owned()
                } else {
                    " ".to_owned()
                },
                w.id.clone(),
                w.name.clone(),
                w.window_count.to_string(),
                w.tab_count.to_string(),
            ]
        })
        .collect();
    print_table(&[" ", "ID", "NAME", "WINDOWS", "TABS"], &rows)
}

pub fn print_windows(windows: &[Window]) -> io::Result<()> {
    let rows: Vec<Vec<String>> = windows
        .iter()
        .map(|w| {
            let mut flags = Vec::new();
            if w.is_focused {
                flags.push("focused");
            }
            if w.is_fullscreen {
                flags.push("fullscreen");
            }
            if w.is_parked {
                flags.push("parked");
            }
            vec![
                w.id.clone(),
                w.workspace_name
                    .as_deref()
                    .or(w.workspace_id.as_deref())
                    .unwrap_or("-")
                    .to_owned(),
                w.tab_count.to_string(),
                flags.join(","),
                w.title.clone(),
            ]
        })
        .collect();
    print_table(&["ID", "WORKSPACE", "TABS", "FLAGS", "TITLE"], &rows)
}

pub fn print_tabs(tabs: &[Tab]) -> io::Result<()> {
    let rows: Vec<Vec<String>> = tabs
        .iter()
        .map(|t| {
            let mut flags = Vec::new();
            if t.is_focused {
                flags.push("focused");
            } else if t.is_selected {
                flags.push("selected");
            }
            if t.is_parked {
                flags.push("parked");
            }
            vec![
                t.id.clone(),
                t.window_id.as_deref().unwrap_or("-").to_owned(),
                t.workspace_name
                    .as_deref()
                    .or(t.workspace_id.as_deref())
                    .unwrap_or("-")
                    .to_owned(),
                t.pane_count.to_string(),
                flags.join(","),
                t.title.clone(),
            ]
        })
        .collect();
    print_table(
        &["ID", "WINDOW", "WORKSPACE", "PANES", "FLAGS", "TITLE"],
        &rows,
    )
}

pub fn print_panes(panes: &[Pane]) -> io::Result<()> {
    let rows: Vec<Vec<String>> = panes
        .iter()
        .map(|p| {
            let mut flags = Vec::new();
            if p.is_focused {
                flags.push("focused");
            }
            if p.is_zoomed {
                flags.push("zoomed");
            }
            if p.is_readonly {
                flags.push("readonly");
            }
            if p.is_parked {
                flags.push("parked");
            }
            if p.process_exited {
                flags.push("exited");
            }
            let size = match (p.cols, p.rows) {
                (Some(c), Some(r)) => format!("{c}x{r}"),
                _ => "-".to_owned(),
            };
            vec![
                p.id.clone(),
                p.tab_id.clone(),
                p.workspace_name
                    .as_deref()
                    .or(p.workspace_id.as_deref())
                    .unwrap_or("-")
                    .to_owned(),
                size,
                flags.join(","),
                p.cwd.as_deref().unwrap_or("-").to_owned(),
                p.title.clone(),
            ]
        })
        .collect();
    print_table(
        &["ID", "TAB", "WORKSPACE", "SIZE", "FLAGS", "CWD", "TITLE"],
        &rows,
    )
}

pub fn print_doctor(doc: &DoctorResult) -> io::Result<()> {
    let mut out = io::stdout().lock();
    writeln!(
        out,
        "OMG Control Plane: ok (protocol v{})",
        doc.protocol_version
    )?;
    writeln!(out, "  channel:            {}", doc.channel)?;
    writeln!(out, "  app version:        {}", doc.app_version)?;
    writeln!(out, "  ghostty version:    {}", doc.ghostty_version)?;
    writeln!(out, "  build mode:         {}", doc.build_mode)?;
    writeln!(out, "  pid:                {}", doc.pid)?;
    writeln!(out, "  socket:             {}", doc.socket_path)?;
    writeln!(
        out,
        "  objects:            {} workspaces, {} windows, {} tabs, {} panes",
        doc.workspace_count, doc.window_count, doc.tab_count, doc.pane_count
    )?;
    writeln!(out, "  active connections: {}", doc.active_connections)?;
    out.flush()
}
