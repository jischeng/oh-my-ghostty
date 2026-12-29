//! Static discovery only. In particular, do not evaluate Match exec via ssh -G,
//! follow arbitrary includes, return HostName/identity data, or contact hosts.
use super::{Config, destination};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs::OpenOptions,
    io::{self, Read},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};

const MAX_BYTES: u64 = 1024 * 1024;
const MAX_HOSTS: usize = 1024;

impl Config {
    /// The app process's view. An already-running external nexd may have
    /// inherited different environment overrides when it started.
    pub fn host_catalog(&self) -> Value {
        let config = self
            .ssh_config
            .clone()
            .or_else(|| dirs::home_dir().map(|h| h.join(".ssh/config")));
        let revision = self.runtime().and_then(|root| runtime_revision(&root)).ok();
        let (aliases, status) = match config.as_deref().map(read_aliases) {
            Some(Ok((names, limited))) => (names, if limited { "limited" } else { "ok" }),
            Some(Err(e)) if e.kind() == io::ErrorKind::NotFound => (vec![], "missing"),
            _ => (vec![], "unreadable"),
        };
        json!({ "aliases": aliases, "status": status, "revision": revision })
    }
}

pub(super) fn runtime_revision(bundle: &Path) -> io::Result<String> {
    let version = std::fs::read_to_string(bundle.join("revision"))?;
    let revision = version.trim();
    if revision.is_empty()
        || revision.len() > 128
        || !revision.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(io::Error::other("invalid OMG runtime revision"));
    }
    Ok(revision.to_owned())
}

fn read_aliases(path: &Path) -> io::Result<(Vec<String>, bool)> {
    if !path.is_absolute() {
        return Err(io::Error::other("expected absolute config path"));
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("expected a regular config file"));
    }
    let mut data = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut data)?;
    let truncated = data.len() as u64 > MAX_BYTES;
    if truncated {
        data.truncate(data.iter().rposition(|b| *b == b'\n').unwrap_or(0));
    }
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    for line in String::from_utf8_lossy(&data).lines() {
        let line = line.trim_start();
        let Some(i) = line.find(|c: char| c == '=' || c.is_ascii_whitespace()) else {
            continue;
        };
        if !line[..i].eq_ignore_ascii_case("Host") {
            continue;
        }
        let rest = line[i..].trim_start();
        let rest = rest.strip_prefix('=').unwrap_or(rest);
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
            if !name.contains('@') && destination(name) && seen.insert(name.to_ascii_lowercase()) {
                if names.len() == MAX_HOSTS {
                    return Ok((names, true));
                }
                names.push(name.to_string());
            }
        }
    }
    Ok((names, truncated))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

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
}
