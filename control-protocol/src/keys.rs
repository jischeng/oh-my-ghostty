//! Canonical key-notation parser, validator, and normalizer (Design Section 10.5).
//!
//! Shared by `omg-lua`, `omg` CLI, and contract-tested against
//! `control-protocol/schema/fixtures/keys.json` alongside the macOS Swift host.

use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

/// Canonical modifier keys, ordered `cmd`, `ctrl`, `alt`, `shift`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyModifier {
    Cmd,
    Ctrl,
    Alt,
    Shift,
}

impl KeyModifier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cmd => "cmd",
            Self::Ctrl => "ctrl",
            Self::Alt => "alt",
            Self::Shift => "shift",
        }
    }

    pub fn parse_token(token: &str) -> Option<Self> {
        match token.to_ascii_lowercase().as_str() {
            "cmd" | "super" | "command" => Some(Self::Cmd),
            "ctrl" | "control" => Some(Self::Ctrl),
            "alt" | "opt" | "option" => Some(Self::Alt),
            "shift" => Some(Self::Shift),
            _ => None,
        }
    }
}

impl fmt::Display for KeyModifier {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Logical (layout-dependent) or physical (`code:<W3C code>`) key identifier.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum KeyCode {
    Logical(String),
    Physical(String),
}

impl KeyCode {
    pub fn kind_str(&self) -> &'static str {
        match self {
            Self::Logical(_) => "logical",
            Self::Physical(_) => "physical",
        }
    }

    pub fn value_str(&self) -> &str {
        match self {
            Self::Logical(v) | Self::Physical(v) => v,
        }
    }

    pub fn canonical(&self) -> String {
        match self {
            Self::Logical(v) => v.clone(),
            Self::Physical(v) => format!("code:{v}"),
        }
    }
}

impl fmt::Display for KeyCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Logical(v) => f.write_str(v),
            Self::Physical(v) => write!(f, "code:{v}"),
        }
    }
}

/// A single key chord: zero or more canonical modifiers plus a logical or physical key.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct KeyChord {
    #[serde(default)]
    pub modifiers: Vec<KeyModifier>,
    pub key: KeyCode,
}

impl KeyChord {
    pub fn parse(raw: &str) -> Result<Self, KeyParseError> {
        if raw.is_empty() || raw.trim().is_empty() {
            return Err(KeyParseError::Empty);
        }
        if raw.chars().any(char::is_whitespace) {
            return Err(KeyParseError::InvalidWhitespace);
        }

        // Special-case literal `+` key: "+" or "<mods>++"
        let (mod_tokens, key_token): (Vec<&str>, &str) = if raw == "+" {
            (Vec::new(), "+")
        } else if let Some(prefix) = raw.strip_suffix("++") {
            if prefix.is_empty() {
                return Err(KeyParseError::EmptyToken);
            }
            let mods: Vec<&str> = prefix.split('+').collect();
            if mods.iter().any(|t| t.is_empty()) {
                return Err(KeyParseError::EmptyToken);
            }
            (mods, "+")
        } else {
            let parts: Vec<&str> = raw.split('+').collect();
            if parts.iter().any(|t| t.is_empty()) {
                return Err(KeyParseError::EmptyToken);
            }
            let (key_part, mod_parts) = parts.split_last().ok_or(KeyParseError::Empty)?;
            (mod_parts.to_vec(), *key_part)
        };

        let mut modifiers = Vec::with_capacity(mod_tokens.len());
        for tok in mod_tokens {
            let m = KeyModifier::parse_token(tok)
                .ok_or_else(|| KeyParseError::UnknownModifier(tok.to_owned()))?;
            if modifiers.contains(&m) {
                return Err(KeyParseError::DuplicateModifier(m));
            }
            modifiers.push(m);
        }
        modifiers.sort();

        // A bare modifier name in the key position (e.g. `cmd` or `cmd+shift`) is missing a key.
        if KeyModifier::parse_token(key_token).is_some() {
            return Err(KeyParseError::MissingKey);
        }

        let key = parse_key_code(key_token)?;
        Ok(Self { modifiers, key })
    }

    pub fn canonical(&self) -> String {
        if self.modifiers.is_empty() {
            return self.key.canonical();
        }
        let mut out = String::new();
        for m in &self.modifiers {
            out.push_str(m.as_str());
            out.push('+');
        }
        out.push_str(&self.key.canonical());
        out
    }
}

impl fmt::Display for KeyChord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.canonical())
    }
}

/// Classification of a parsed keybinding specification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyBindingKind {
    Single,
    Sequence,
    Mode,
}

impl KeyBindingKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Single => "single",
            Self::Sequence => "sequence",
            Self::Mode => "mode",
        }
    }
}

/// Parsed keybinding specification: single chord, `>` chord sequence, or `mode/key`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct KeyBindingSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    pub chords: Vec<KeyChord>,
}

impl KeyBindingSpec {
    pub fn parse(raw: &str) -> Result<Self, KeyParseError> {
        if raw.is_empty() || raw.trim().is_empty() {
            return Err(KeyParseError::Empty);
        }
        if raw.chars().any(char::is_whitespace) {
            return Err(KeyParseError::InvalidWhitespace);
        }

        let (mode, chord_expr) = if raw == "/" {
            (None, raw)
        } else if let Some((left, right)) = raw.split_once('/') {
            if left.is_empty() {
                return Err(KeyParseError::InvalidMode(String::new()));
            }
            if !left.contains('+') && !left.contains('>') {
                if !is_valid_mode_name(left) {
                    return Err(KeyParseError::InvalidMode(left.to_owned()));
                }
                if right.is_empty() {
                    return Err(KeyParseError::MissingKey);
                }
                (Some(left.to_owned()), right)
            } else {
                // `/` is the key inside a chord/sequence such as `cmd+/` or `ctrl+b>/`
                (None, raw)
            }
        } else {
            (None, raw)
        };

        let mut chords = Vec::new();
        for segment in chord_expr.split('>') {
            if segment.is_empty() {
                return Err(KeyParseError::EmptyChord);
            }
            chords.push(KeyChord::parse(segment)?);
        }
        if chords.is_empty() {
            return Err(KeyParseError::Empty);
        }

        Ok(Self { mode, chords })
    }

    pub fn kind(&self) -> KeyBindingKind {
        if self.mode.is_some() {
            KeyBindingKind::Mode
        } else if self.chords.len() > 1 {
            KeyBindingKind::Sequence
        } else {
            KeyBindingKind::Single
        }
    }

    pub fn canonical(&self) -> String {
        let seq = self
            .chords
            .iter()
            .map(KeyChord::canonical)
            .collect::<Vec<_>>()
            .join(">");
        match &self.mode {
            Some(mode) => format!("{mode}/{seq}"),
            None => seq,
        }
    }

    /// Returns `true` when `self` and `other` share the same mode, are not identical,
    /// and one chord sequence is a strict prefix of the other (e.g. `ctrl+b` vs `ctrl+b>c`).
    pub fn conflicts_as_prefix_with(&self, other: &Self) -> bool {
        if self.mode != other.mode || self.chords == other.chords {
            return false;
        }
        let min_len = self.chords.len().min(other.chords.len());
        min_len > 0 && self.chords[..min_len] == other.chords[..min_len]
    }
}

impl fmt::Display for KeyBindingSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.canonical())
    }
}

impl FromStr for KeyBindingSpec {
    type Err = KeyParseError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

/// Context guard for a keybinding (`opts.when`, Design Section 10.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyWhen {
    Terminal,
    Editor,
    Layer,
    Any,
    #[default]
    TerminalOrLayer,
}

impl KeyWhen {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Terminal => "terminal",
            Self::Editor => "editor",
            Self::Layer => "layer",
            Self::Any => "any",
            Self::TerminalOrLayer => "terminal_or_layer",
        }
    }
}

impl FromStr for KeyWhen {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "terminal" => Ok(Self::Terminal),
            "editor" => Ok(Self::Editor),
            "layer" => Ok(Self::Layer),
            "any" => Ok(Self::Any),
            "terminal_or_layer" => Ok(Self::TerminalOrLayer),
            _ => Err(format!(
                "invalid `when` context `{s}` (expected terminal, editor, layer, any, or terminal_or_layer)"
            )),
        }
    }
}

impl fmt::Display for KeyWhen {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Validate a mode name (`^[a-z][a-z0-9_-]*$`).
pub fn is_valid_mode_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !first.is_ascii_lowercase() {
        return false;
    }
    bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

fn parse_key_code(token: &str) -> Result<KeyCode, KeyParseError> {
    if token.len() >= 5 && token[..5].eq_ignore_ascii_case("code:") {
        let code = &token[5..];
        let mut chars = code.chars();
        let Some(first) = chars.next() else {
            return Err(KeyParseError::InvalidPhysicalCode(code.to_owned()));
        };
        if !first.is_ascii_alphabetic() || !chars.all(|c| c.is_ascii_alphanumeric()) {
            return Err(KeyParseError::InvalidPhysicalCode(code.to_owned()));
        }
        return Ok(KeyCode::Physical(code.to_owned()));
    }

    let lower = token.to_ascii_lowercase();
    if let Some(special) = normalize_special_key(&lower) {
        return Ok(KeyCode::Logical(special.to_owned()));
    }

    // Single printable ASCII non-whitespace character
    let mut chars = token.chars();
    if let (Some(ch), None) = (chars.next(), chars.next()) {
        if ch.is_ascii_graphic() && ch != '>' {
            let canonical_ch = ch.to_ascii_lowercase();
            return Ok(KeyCode::Logical(canonical_ch.to_string()));
        }
    }

    Err(KeyParseError::UnknownKey(token.to_owned()))
}

fn normalize_special_key(lower: &str) -> Option<&'static str> {
    match lower {
        "esc" | "escape" => Some("esc"),
        "tab" => Some("tab"),
        "enter" | "return" => Some("enter"),
        "space" => Some("space"),
        "backspace" | "bs" => Some("backspace"),
        "delete" | "del" => Some("delete"),
        "up" => Some("up"),
        "down" => Some("down"),
        "left" => Some("left"),
        "right" => Some("right"),
        "home" => Some("home"),
        "end" => Some("end"),
        "pageup" | "page_up" => Some("pageup"),
        "pagedown" | "page_down" => Some("pagedown"),
        "f1" => Some("f1"),
        "f2" => Some("f2"),
        "f3" => Some("f3"),
        "f4" => Some("f4"),
        "f5" => Some("f5"),
        "f6" => Some("f6"),
        "f7" => Some("f7"),
        "f8" => Some("f8"),
        "f9" => Some("f9"),
        "f10" => Some("f10"),
        "f11" => Some("f11"),
        "f12" => Some("f12"),
        "f13" => Some("f13"),
        "f14" => Some("f14"),
        "f15" => Some("f15"),
        "f16" => Some("f16"),
        "f17" => Some("f17"),
        "f18" => Some("f18"),
        "f19" => Some("f19"),
        "f20" => Some("f20"),
        _ => None,
    }
}

/// Errors produced when parsing a key chord or keybinding specification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyParseError {
    Empty,
    InvalidWhitespace,
    EmptyToken,
    EmptyChord,
    InvalidMode(String),
    UnknownModifier(String),
    DuplicateModifier(KeyModifier),
    MissingKey,
    InvalidPhysicalCode(String),
    UnknownKey(String),
}

impl KeyParseError {
    pub fn error_kind(&self) -> &'static str {
        match self {
            Self::Empty => "empty",
            Self::InvalidWhitespace => "invalid_whitespace",
            Self::EmptyToken => "empty_token",
            Self::EmptyChord => "empty_chord",
            Self::InvalidMode(_) => "invalid_mode",
            Self::UnknownModifier(_) => "unknown_modifier",
            Self::DuplicateModifier(_) => "duplicate_modifier",
            Self::MissingKey => "missing_key",
            Self::InvalidPhysicalCode(_) => "invalid_physical_code",
            Self::UnknownKey(_) => "unknown_key",
        }
    }
}

impl fmt::Display for KeyParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str("key notation cannot be empty"),
            Self::InvalidWhitespace => f.write_str("key notation cannot contain whitespace"),
            Self::EmptyToken => f.write_str("empty modifier or key token in chord"),
            Self::EmptyChord => f.write_str("empty chord in key sequence"),
            Self::InvalidMode(m) => write!(f, "invalid mode name `{m}`"),
            Self::UnknownModifier(m) => write!(f, "unknown modifier `{m}`"),
            Self::DuplicateModifier(m) => write!(f, "duplicate modifier `{m}`"),
            Self::MissingKey => f.write_str("missing key in chord"),
            Self::InvalidPhysicalCode(c) => write!(f, "invalid physical key code `{c}`"),
            Self::UnknownKey(k) => write!(f, "unknown key `{k}`"),
        }
    }
}

impl std::error::Error for KeyParseError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefix_conflict_detection() {
        let single = KeyBindingSpec::parse("ctrl+b").unwrap();
        let seq = KeyBindingSpec::parse("ctrl+b>c").unwrap();
        let other = KeyBindingSpec::parse("ctrl+b>d").unwrap();
        let mode_single = KeyBindingSpec::parse("resize/ctrl+b").unwrap();

        assert!(single.conflicts_as_prefix_with(&seq));
        assert!(seq.conflicts_as_prefix_with(&single));
        assert!(!seq.conflicts_as_prefix_with(&other));
        assert!(!single.conflicts_as_prefix_with(&single));
        assert!(!single.conflicts_as_prefix_with(&mode_single));
    }

    #[test]
    fn plus_and_slash_keys_parse() {
        let plus = KeyBindingSpec::parse("+").unwrap();
        assert_eq!(plus.canonical(), "+");
        let cmd_plus = KeyBindingSpec::parse("cmd++").unwrap();
        assert_eq!(cmd_plus.canonical(), "cmd++");
        let slash = KeyBindingSpec::parse("/").unwrap();
        assert_eq!(slash.canonical(), "/");
        let cmd_slash = KeyBindingSpec::parse("cmd+/").unwrap();
        assert_eq!(cmd_slash.canonical(), "cmd+/");
        let mode_slash = KeyBindingSpec::parse("resize//").unwrap();
        assert_eq!(mode_slash.mode.as_deref(), Some("resize"));
        assert_eq!(mode_slash.canonical(), "resize//");
    }
}
