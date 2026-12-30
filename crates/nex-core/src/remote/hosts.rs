//! Static discovery only. In particular, do not evaluate Match exec via ssh -G,
//! return identity/auth material, or contact hosts. Resolves static `Include`
//! directives with strict cycle, depth, file-count, and byte limits.
use super::{Config, destination};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, OpenOptions},
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf},
};

const MAX_BYTES: u64 = 1024 * 1024;
const MAX_HOSTS: usize = 1024;
const MAX_INCLUDE_DEPTH: usize = 16;
const MAX_FILES: usize = 64;
const MAX_GLOB_MATCHES: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
struct HostEntry {
    alias: String,
    host_name: Option<String>,
    source: Option<String>,
}

impl Config {
    /// The app process's view. An already-running external nexd may have
    /// inherited different environment overrides when it started.
    pub fn host_catalog(&self) -> Value {
        let home = dirs::home_dir();
        let config = self
            .ssh_config
            .clone()
            .or_else(|| home.as_ref().map(|h| h.join(".ssh/config")));
        let version = self
            .runtime()
            .and_then(|root| std::fs::read_to_string(root.join("revision")))
            .ok();
        let revision = version
            .as_deref()
            .map(str::trim)
            .filter(|value| valid_revision(value));
        let (entries, status) = match config
            .as_deref()
            .map(|path| read_host_entries_with_home(path, home.as_deref()))
        {
            Some(Ok((entries, limited))) => (entries, if limited { "limited" } else { "ok" }),
            Some(Err(e)) if e.kind() == io::ErrorKind::NotFound => (vec![], "missing"),
            _ => (vec![], "unreadable"),
        };
        let aliases: Vec<&str> = entries.iter().map(|entry| entry.alias.as_str()).collect();
        let entry_values: Vec<Value> = entries
            .iter()
            .map(|entry| {
                json!({
                    "alias": entry.alias,
                    "hostName": entry.host_name,
                    "source": entry.source,
                })
            })
            .collect();
        json!({
            "aliases": aliases,
            "entries": entry_values,
            "status": status,
            "revision": revision,
        })
    }
}

pub(super) fn valid_revision(revision: &str) -> bool {
    !revision.is_empty() && revision.len() <= 128 && revision.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
fn read_aliases(path: &Path) -> io::Result<(Vec<String>, bool)> {
    let (entries, limited) = read_host_entries_with_home(path, dirs::home_dir().as_deref())?;
    Ok((entries.into_iter().map(|e| e.alias).collect(), limited))
}

fn read_host_entries_with_home(
    path: &Path,
    home_dir: Option<&Path>,
) -> io::Result<(Vec<HostEntry>, bool)> {
    if !path.is_absolute() {
        return Err(io::Error::other("expected absolute config path"));
    }
    let base_dir = path.parent().unwrap_or_else(|| Path::new("/")).to_path_buf();
    let mut parser = ConfigParser {
        base_dir,
        home_dir: home_dir.map(Path::to_path_buf),
        entries: Vec::new(),
        seen_index: HashMap::new(),
        visited_files: HashSet::new(),
        bytes_read: 0,
        files_read: 0,
        limited: false,
    };
    parser.parse_file(path, 0, true)?;
    Ok((parser.entries, parser.limited))
}

struct ConfigParser {
    base_dir: PathBuf,
    home_dir: Option<PathBuf>,
    entries: Vec<HostEntry>,
    seen_index: HashMap<String, usize>,
    visited_files: HashSet<(u64, u64)>,
    bytes_read: u64,
    files_read: usize,
    limited: bool,
}

impl ConfigParser {
    fn parse_file(&mut self, path: &Path, depth: usize, is_root: bool) -> io::Result<()> {
        if !path.is_absolute() {
            return if is_root {
                Err(io::Error::other("expected absolute config path"))
            } else {
                Ok(())
            };
        }
        if depth > MAX_INCLUDE_DEPTH {
            self.limited = true;
            return Ok(());
        }
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
            .open(path)
        {
            Ok(file) => file,
            Err(err) => return if is_root { Err(err) } else { Ok(()) },
        };
        let meta = match file.metadata() {
            Ok(meta) => meta,
            Err(err) => return if is_root { Err(err) } else { Ok(()) },
        };
        if !meta.is_file() {
            return if is_root {
                Err(io::Error::other("expected a regular config file"))
            } else {
                Ok(())
            };
        }
        // Track (dev, ino) so direct cycles, mutual cycles, symlinks, and duplicate includes terminate safely.
        if !self.visited_files.insert((meta.dev(), meta.ino())) {
            return Ok(());
        }
        if self.files_read >= MAX_FILES {
            self.limited = true;
            return Ok(());
        }
        self.files_read += 1;

        let remaining = MAX_BYTES.saturating_sub(self.bytes_read);
        if remaining == 0 {
            self.limited = true;
            return Ok(());
        }
        let mut data = Vec::new();
        if let Err(err) = file.take(remaining + 1).read_to_end(&mut data) {
            return if is_root { Err(err) } else { Ok(()) };
        }
        if data.len() as u64 > remaining {
            self.limited = true;
            data.truncate(data.iter().rposition(|b| *b == b'\n').unwrap_or(0));
        }
        self.bytes_read = self.bytes_read.saturating_add(data.len() as u64);

        let source_label = if is_root {
            None
        } else {
            Some(self.format_source(path))
        };

        let mut current_block: Vec<usize> = Vec::new();
        for line in String::from_utf8_lossy(&data).lines() {
            let line = line.trim_start();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let Some(i) = line.find(|c: char| c == '=' || c.is_ascii_whitespace()) else {
                continue;
            };
            let key = &line[..i];
            let rest = line[i..].trim_start();
            let rest = rest.strip_prefix('=').unwrap_or(rest).trim_start();

            if key.eq_ignore_ascii_case("Include") {
                for pattern in parse_include_patterns(rest) {
                    for target in expand_include_pattern(
                        &pattern,
                        &self.base_dir,
                        self.home_dir.as_deref(),
                    ) {
                        let _ = self.parse_file(&target, depth + 1, false);
                        if self.entries.len() >= MAX_HOSTS {
                            return Ok(());
                        }
                    }
                }
                continue;
            }

            if key.eq_ignore_ascii_case("Match") {
                current_block.clear();
                continue;
            }

            if key.eq_ignore_ascii_case("Host") {
                current_block.clear();
                // Skip ambiguous quoted/escaped patterns instead of guessing at
                // fragments within them. A literal alias may itself be quoted.
                for word in rest.split_ascii_whitespace() {
                    if word.starts_with('#') || word.contains('\\') {
                        break;
                    }
                    let name = if let Some(quoted) = word.strip_prefix('"') {
                        let Some(name) = quoted.strip_suffix('"') else {
                            break;
                        };
                        name
                    } else if word.contains('"') || word.contains('\'') {
                        break;
                    } else {
                        word
                    };
                    if !name.contains('@') && destination(name) {
                        let lower = name.to_ascii_lowercase();
                        if let Some(&idx) = self.seen_index.get(&lower) {
                            if !current_block.contains(&idx) {
                                current_block.push(idx);
                            }
                        } else {
                            if self.entries.len() == MAX_HOSTS {
                                self.limited = true;
                                return Ok(());
                            }
                            let idx = self.entries.len();
                            self.seen_index.insert(lower, idx);
                            self.entries.push(HostEntry {
                                alias: name.to_string(),
                                host_name: None,
                                source: source_label.clone(),
                            });
                            current_block.push(idx);
                        }
                    }
                }
                continue;
            }

            if key.eq_ignore_ascii_case("HostName") && !current_block.is_empty() {
                if let Some(hn) = parse_hostname_value(rest) {
                    for &idx in &current_block {
                        let entry = &mut self.entries[idx];
                        if entry.host_name.is_none() && !entry.alias.eq_ignore_ascii_case(hn) {
                            entry.host_name = Some(hn.to_string());
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn format_source(&self, path: &Path) -> String {
        if let Ok(rel) = path.strip_prefix(&self.base_dir) {
            return rel.to_string_lossy().into_owned();
        }
        if let Some(home) = &self.home_dir {
            if let Ok(rel) = path.strip_prefix(home) {
                return format!("~/{}", rel.to_string_lossy());
            }
        }
        path.file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string_lossy().into_owned())
    }
}

/// Tokenize an `Include` directive argument list, supporting double-quoted paths
/// and stopping at unquoted `#` comments.
fn parse_include_patterns(rest: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = rest.chars().peekable();
    while let Some(&ch) = chars.peek() {
        if ch.is_ascii_whitespace() {
            chars.next();
            continue;
        }
        if ch == '#' {
            break;
        }
        if ch == '"' {
            chars.next();
            let mut token = String::new();
            let mut closed = false;
            for c in chars.by_ref() {
                if c == '"' {
                    closed = true;
                    break;
                }
                token.push(c);
            }
            if closed && !token.is_empty() {
                out.push(token);
            } else {
                break;
            }
        } else {
            let mut token = String::new();
            while let Some(&c) = chars.peek() {
                if c.is_ascii_whitespace() || c == '#' {
                    break;
                }
                token.push(c);
                chars.next();
            }
            if !token.is_empty() {
                out.push(token);
            }
        }
    }
    out
}

fn parse_hostname_value(rest: &str) -> Option<&str> {
    let word = rest.split_ascii_whitespace().next()?;
    if word.starts_with('#') {
        return None;
    }
    let value = if let Some(quoted) = word.strip_prefix('"') {
        quoted.strip_suffix('"')?
    } else if word.contains('"') || word.contains('\'') {
        return None;
    } else {
        word
    };
    if value.is_empty()
        || value.len() > 255
        || value.contains('%')
        || value.bytes().any(|b| b < 0x21 || b == 0x7f)
    {
        return None;
    }
    Some(value)
}

fn has_glob_meta(s: &str) -> bool {
    s.bytes().any(|b| matches!(b, b'*' | b'?' | b'['))
}

/// Resolve an OpenSSH `Include` pattern (relative to `base_dir`, `~/...` against
/// `home_dir`, or absolute) and expand `*`, `?`, and `[...]` path globs in
/// lexicographic order.
fn expand_include_pattern(pattern: &str, base_dir: &Path, home_dir: Option<&Path>) -> Vec<PathBuf> {
    let resolved = if let Some(tail) = pattern.strip_prefix("~/") {
        let Some(home) = home_dir else {
            return Vec::new();
        };
        home.join(tail)
    } else if pattern == "~" {
        return Vec::new();
    } else {
        let candidate = Path::new(pattern);
        if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            base_dir.join(candidate)
        }
    };

    if !has_glob_meta(&resolved.to_string_lossy()) {
        return vec![resolved];
    }

    let mut current = vec![PathBuf::new()];
    for comp in resolved.components() {
        match comp {
            Component::RootDir | Component::CurDir | Component::ParentDir | Component::Prefix(_) => {
                for p in &mut current {
                    p.push(comp.as_os_str());
                }
            }
            Component::Normal(segment) => {
                let seg_str = segment.to_string_lossy();
                if !has_glob_meta(&seg_str) {
                    for p in &mut current {
                        p.push(segment);
                    }
                    continue;
                }
                let match_leading_dot = seg_str.starts_with('.');
                let mut next = Vec::new();
                for dir in &current {
                    let Ok(entries) = fs::read_dir(dir) else {
                        continue;
                    };
                    let mut matched = Vec::new();
                    for entry in entries.flatten() {
                        let name_os = entry.file_name();
                        let Some(name) = name_os.to_str() else {
                            continue;
                        };
                        if name.starts_with('.') && !match_leading_dot {
                            continue;
                        }
                        if glob_match(&seg_str, name) {
                            matched.push(name.to_string());
                        }
                    }
                    matched.sort();
                    for name in matched {
                        if next.len() >= MAX_GLOB_MATCHES {
                            break;
                        }
                        next.push(dir.join(name));
                    }
                    if next.len() >= MAX_GLOB_MATCHES {
                        break;
                    }
                }
                current = next;
                if current.is_empty() {
                    break;
                }
            }
        }
    }
    current
}

#[derive(Debug)]
enum GlobToken {
    AnySeq,
    AnyChar,
    Literal(char),
    Class {
        negated: bool,
        ranges: Vec<(char, char)>,
    },
}

impl GlobToken {
    fn matches(&self, ch: char) -> bool {
        match self {
            GlobToken::AnySeq => true,
            GlobToken::AnyChar => true,
            GlobToken::Literal(c) => *c == ch,
            GlobToken::Class { negated, ranges } => {
                let inside = ranges.iter().any(|&(lo, hi)| ch >= lo && ch <= hi);
                if *negated { !inside } else { inside }
            }
        }
    }
}

fn compile_glob(pattern: &str) -> Vec<GlobToken> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut tokens = Vec::with_capacity(chars.len());
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                if !matches!(tokens.last(), Some(GlobToken::AnySeq)) {
                    tokens.push(GlobToken::AnySeq);
                }
                i += 1;
            }
            '?' => {
                tokens.push(GlobToken::AnyChar);
                i += 1;
            }
            '[' => {
                let mut j = i + 1;
                let negated = if j < chars.len() && (chars[j] == '!' || chars[j] == '^') {
                    j += 1;
                    true
                } else {
                    false
                };
                let mut ranges = Vec::new();
                let mut closed = false;
                let start = j;
                while j < chars.len() {
                    if chars[j] == ']' && j > start {
                        closed = true;
                        j += 1;
                        break;
                    }
                    if j + 2 < chars.len() && chars[j + 1] == '-' && chars[j + 2] != ']' {
                        let (lo, hi) = if chars[j] <= chars[j + 2] {
                            (chars[j], chars[j + 2])
                        } else {
                            (chars[j + 2], chars[j])
                        };
                        ranges.push((lo, hi));
                        j += 3;
                    } else {
                        ranges.push((chars[j], chars[j]));
                        j += 1;
                    }
                }
                if closed {
                    tokens.push(GlobToken::Class { negated, ranges });
                    i = j;
                } else {
                    tokens.push(GlobToken::Literal('['));
                    i += 1;
                }
            }
            c => {
                tokens.push(GlobToken::Literal(c));
                i += 1;
            }
        }
    }
    tokens
}

/// Linear-space O(P * T) glob matcher supporting `*`, `?`, and `[a-z]`/`[!a-z]`.
fn glob_match(pattern: &str, text: &str) -> bool {
    let tokens = compile_glob(pattern);
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut dp = vec![false; n + 1];
    dp[0] = true;
    for tok in &tokens {
        match tok {
            GlobToken::AnySeq => {
                for j in 1..=n {
                    dp[j] = dp[j] || dp[j - 1];
                }
            }
            _ => {
                for j in (1..=n).rev() {
                    dp[j] = dp[j - 1] && tok.matches(chars[j - 1]);
                }
                dp[0] = false;
            }
        }
    }
    dp[n]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;

    #[test]
    fn explicit_names_only_no_commands_or_writes() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("config");
        let marker = temp.path().join("ran");
        let conf = Config {
            ssh_config: Some(path.clone()),
            bundle: Some(temp.path().into()),
        };
        assert_eq!(conf.host_catalog()["status"], "missing");
        let text = format!(
            r#"
# Host commented
 Host = Build b-2 !bad *.x x? [range] -F user@host # note
   HostName private.internal
Host=build "quoted" a_b a.b
hOSt * BUILD localhost
Include nonexistent
Match exec "touch {}"
  ProxyCommand touch {}
Host "not an alias" ignore
Host
"#,
            marker.display(),
            marker.display()
        );
        fs::write(&path, &text).unwrap();
        fs::write(temp.path().join("omgd"), "").unwrap();
        fs::write(temp.path().join("revision"), "123abc\n").unwrap();
        let report = conf.host_catalog();
        assert_eq!(
            report["aliases"],
            json!(["Build", "b-2", "quoted", "a_b", "a.b", "localhost"])
        );
        assert_eq!(report["revision"], "123abc");
        assert!(!marker.exists());
        assert_eq!(fs::read_to_string(path).unwrap(), text);
        fs::write(temp.path().join("revision"), "invalid!").unwrap();
        assert!(conf.host_catalog()["revision"].is_null());
    }

    #[test]
    fn bounded_and_regular_files_only() {
        let temp = tempfile::tempdir().unwrap();
        assert!(read_aliases(temp.path()).is_err());
        assert!(read_aliases(Path::new("config")).is_err());
        let path = temp.path().join("config");
        fs::write(
            &path,
            format!("Host ok\nHost {}", "b".repeat(MAX_BYTES as usize)),
        )
        .unwrap();
        assert_eq!(read_aliases(&path).unwrap(), (vec!["ok".into()], true));
        fs::write(
            &path,
            (0..MAX_HOSTS + 1)
                .map(|i| format!("Host h{i}\n"))
                .collect::<String>(),
        )
        .unwrap();
        let (names, limited) = read_aliases(&path).unwrap();
        assert!(limited);
        assert_eq!(names.len(), MAX_HOSTS);
    }

    #[test]
    fn include_relative_tilde_and_glob_resolution() {
        let temp = tempfile::tempdir().unwrap();
        let fake_home = temp.path().join("home");
        let ssh_dir = fake_home.join(".ssh");
        let conf_d = ssh_dir.join("conf.d");
        let colima_dir = fake_home.join(".colima");
        fs::create_dir_all(&conf_d).unwrap();
        fs::create_dir_all(&colima_dir).unwrap();

        fs::write(
            colima_dir.join("ssh_config"),
            "Host colima\n  HostName 127.0.0.1\n",
        )
        .unwrap();
        fs::write(
            conf_d.join("01-work.conf"),
            "Host gpu-1 !excluded *.wild\n  HostName 10.0.1.10\n",
        )
        .unwrap();
        fs::write(
            conf_d.join("02-lab.conf"),
            "Host lab-a gpu-1\n  HostName 10.0.2.20\n",
        )
        .unwrap();
        // Dotfiles must not be matched by `*`, and non-.conf files must not match `*.conf`.
        fs::write(conf_d.join(".hidden.conf"), "Host secret-dot\n").unwrap();
        fs::write(conf_d.join("readme.txt"), "Host ignored-txt\n").unwrap();
        // Subdirectory inside conf.d matched by glob should be skipped silently (not a regular file).
        fs::create_dir_all(conf_d.join("subdir.conf")).unwrap();

        let main_config = ssh_dir.join("config");
        fs::write(
            &main_config,
            r#"
Include ~/.colima/ssh_config
Include missing/*.conf
Include conf.d/*.conf # trailing comment
Host cloud
  HostName 10.244.118.213
Host *
  HostName should-not-attach
"#,
        )
        .unwrap();

        let (entries, limited) =
            read_host_entries_with_home(&main_config, Some(&fake_home)).unwrap();
        assert!(!limited);
        let aliases: Vec<&str> = entries.iter().map(|e| e.alias.as_str()).collect();
        assert_eq!(aliases, vec!["colima", "gpu-1", "lab-a", "cloud"]);
        assert_eq!(
            entries[0],
            HostEntry {
                alias: "colima".into(),
                host_name: Some("127.0.0.1".into()),
                source: Some("~/.colima/ssh_config".into()),
            }
        );
        // First-match-wins for gpu-1's HostName across included files.
        assert_eq!(
            entries[1],
            HostEntry {
                alias: "gpu-1".into(),
                host_name: Some("10.0.1.10".into()),
                source: Some("conf.d/01-work.conf".into()),
            }
        );
        assert_eq!(
            entries[2],
            HostEntry {
                alias: "lab-a".into(),
                host_name: Some("10.0.2.20".into()),
                source: Some("conf.d/02-lab.conf".into()),
            }
        );
        assert_eq!(
            entries[3],
            HostEntry {
                alias: "cloud".into(),
                host_name: Some("10.244.118.213".into()),
                source: None,
            }
        );
    }

    #[test]
    fn include_cycle_and_symlink_guards() {
        let temp = tempfile::tempdir().unwrap();
        let main = temp.path().join("config");
        let a = temp.path().join("a.conf");
        let b = temp.path().join("b.conf");
        let link_to_main = temp.path().join("loop.conf");
        symlink(&main, &link_to_main).unwrap();

        fs::write(&main, "Include config\nInclude a.conf\nInclude loop.conf\nHost root-box\n")
            .unwrap();
        fs::write(&a, "Host alpha\nInclude b.conf\n").unwrap();
        fs::write(&b, "Host beta\nInclude a.conf\nInclude config\n").unwrap();

        let (entries, limited) = read_host_entries_with_home(&main, None).unwrap();
        assert!(!limited);
        let aliases: Vec<&str> = entries.iter().map(|e| e.alias.as_str()).collect();
        assert_eq!(aliases, vec!["alpha", "beta", "root-box"]);
    }

    #[test]
    fn glob_matcher_handles_wildcards_and_classes() {
        assert!(glob_match("*.conf", "work.conf"));
        assert!(!glob_match("*.conf", "work.txt"));
        assert!(glob_match("0?-*.conf", "01-work.conf"));
        assert!(!glob_match("0?-*.conf", "012-work.conf"));
        assert!(glob_match("[a-c]*.conf", "beta.conf"));
        assert!(!glob_match("[a-c]*.conf", "delta.conf"));
        assert!(glob_match("[!a-c]*.conf", "delta.conf"));
        assert!(!glob_match("[!a-c]*.conf", "beta.conf"));
        // Pathological backtracking input finishes instantly.
        assert!(!glob_match("a*a*a*a*a*a*a*b", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
    }
}
