//! Installing plugins and what Nex remembers about them: a plugin is a
//! folder in `~/.config/omg-nex-dev/plugins/`, downloaded from its GitHub
//! repository, and `~/.config/omg-nex-dev/plugins.json` says which ones Nex loads
//! and with what options, so nobody has to write init.lua.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value as Json};

/// A plugin archive unpacks to no more than this: plugins are a few Lua
/// files, and a broken or hostile archive must not fill the disk.
const MAX_UNPACKED: u64 = 64 * 1024 * 1024;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Entry {
    pub enabled: bool,
    /// What `setup` is called with.
    pub options: Map<String, Json>,
    /// `owner/repo`, for a plugin Nex downloaded.
    pub repository: Option<String>,
    /// The commit it was downloaded at.
    pub commit: Option<String>,
}

pub type Manifest = BTreeMap<String, Entry>;

fn manifest_path(dir: &Path) -> PathBuf {
    dir.join("plugins.json")
}

/// The plugins Nex manages; none when there is no plugins.json.
pub fn read(dir: &Path) -> Result<Manifest, String> {
    match std::fs::read(manifest_path(dir)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| format!("plugins.json could not be read: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Manifest::new()),
        Err(e) => Err(format!("plugins.json could not be read: {e}")),
    }
}

/// Written beside and renamed over, so a crash never leaves half a file.
fn write(dir: &Path, manifest: &Manifest) -> Result<(), String> {
    let text = serde_json::to_string_pretty(manifest).map_err(|e| e.to_string())?;
    let tmp = dir.join("plugins.json.tmp");
    std::fs::create_dir_all(dir)
        .and_then(|()| std::fs::write(&tmp, text + "\n"))
        .and_then(|()| std::fs::rename(&tmp, manifest_path(dir)))
        .map_err(|e| format!("plugins.json could not be saved: {e}"))
}

/// An id names a folder and a Lua module: nothing that could leave plugins/.
fn check_id(id: &str) -> Result<(), String> {
    let ok = !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if ok { Ok(()) } else { Err(format!("“{id}” is not a plugin's name")) }
}

/// What `install` puts in place.
pub struct Package<'a> {
    pub id: &'a str,
    /// `owner/repo`.
    pub repository: &'a str,
    /// The Lua file that is the plugin when the repository has no init.lua.
    pub entry: Option<&'a str>,
    /// The repository as GitHub's .tar.gz.
    pub archive: &'a [u8],
}

/// Unpacks a plugin into plugins/ and turns it on. An update replaces the
/// folder and keeps the options and whether it is on. Nothing changes
/// unless the whole archive is good.
pub fn install(dir: &Path, package: &Package) -> Result<(), String> {
    check_id(package.id)?;
    let mut manifest = read(dir)?;
    let plugins = dir.join("plugins");
    let target = plugins.join(package.id);
    if target.exists() && manifest.get(package.id).is_none_or(|e| e.repository.is_none()) {
        // Someone's own folder (a git clone, their edits): not ours to replace.
        return Err(format!("{} already exists", target.display()));
    }
    // Dotted names: the loader skips them.
    let staged = plugins.join(format!(".{}.new", package.id));
    let old = plugins.join(format!(".{}.old", package.id));
    let _ = std::fs::remove_dir_all(&staged);
    let _ = std::fs::remove_dir_all(&old);
    std::fs::create_dir_all(&staged).map_err(|e| format!("could not write to {}: {e}", plugins.display()))?;

    let placed = unpack(package.archive, &staged).and_then(|commit| {
        entry_file(&staged, package.entry)?;
        own_programs(&staged, &target)?;
        if target.exists() {
            std::fs::rename(&target, &old).map_err(|e| e.to_string())?;
        }
        if let Err(e) = std::fs::rename(&staged, &target) {
            let _ = std::fs::rename(&old, &target);
            return Err(e.to_string());
        }
        Ok(commit)
    });
    let _ = std::fs::remove_dir_all(&staged);
    let commit = placed?;
    let _ = std::fs::remove_dir_all(&old);

    let entry = manifest.entry(package.id.to_owned()).or_insert_with(|| Entry { enabled: true, ..Entry::default() });
    entry.repository = Some(package.repository.to_owned());
    entry.commit = commit;
    write(dir, &manifest)
}

/// Makes sure the folder has the init.lua that `require` looks for.
fn entry_file(folder: &Path, entry: Option<&str>) -> Result<(), String> {
    let init = folder.join("init.lua");
    if init.is_file() {
        return Ok(());
    }
    let file = entry.map(|e| folder.join(e)).filter(|f| f.is_file()).ok_or("the download has no plugin in it")?;
    std::fs::rename(file, init).map_err(|e| e.to_string())
}

/// A plugin that brings programs of its own in `bin/` names that folder
/// `@BINDIR@`, which its install script fills in (rex-worktree): Nex fills
/// it in with the folder the plugin will be in, and lets them run.
fn own_programs(staged: &Path, target: &Path) -> Result<(), String> {
    let init = staged.join("init.lua");
    let Ok(code) = std::fs::read_to_string(&init) else {
        return Ok(());
    };
    if !code.contains("@BINDIR@") {
        return Ok(());
    }
    let bin = target.join("bin");
    std::fs::write(&init, code.replace("@BINDIR@", &bin.to_string_lossy().replace('\\', "/"))).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    for file in std::fs::read_dir(staged.join("bin")).into_iter().flatten().flatten() {
        use std::os::unix::fs::PermissionsExt;
        if file.path().is_file() {
            let _ = std::fs::set_permissions(file.path(), std::fs::Permissions::from_mode(0o755));
        }
    }
    Ok(())
}

/// Unpacks GitHub's archive without its top folder, and returns the commit
/// it names. Only plain files and folders: a link could point anywhere.
fn unpack(archive: &[u8], into: &Path) -> Result<Option<String>, String> {
    let bad = |e: std::io::Error| format!("the download could not be unpacked: {e}");
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(archive).take(MAX_UNPACKED));
    let mut commit = None;
    for file in tar.entries().map_err(bad)? {
        let mut file = file.map_err(bad)?;
        let kind = file.header().entry_type();
        if kind.is_pax_global_extensions() {
            let mut text = String::new();
            file.read_to_string(&mut text).map_err(bad)?;
            commit = text.split_once("comment=").map(|(_, c)| c.trim().to_owned());
            continue;
        }
        if !kind.is_file() && !kind.is_dir() {
            continue;
        }
        let path = file.path().map_err(bad)?.into_owned();
        let inner: PathBuf = path.components().skip(1).collect();
        if inner.as_os_str().is_empty() {
            continue;
        }
        if !inner.components().all(|c| matches!(c, Component::Normal(_))) {
            return Err("the download has a file outside its folder".into());
        }
        let to = into.join(inner);
        if kind.is_dir() {
            std::fs::create_dir_all(&to).map_err(bad)?;
        } else {
            if let Some(parent) = to.parent() {
                std::fs::create_dir_all(parent).map_err(bad)?;
            }
            file.unpack(&to).map_err(bad)?;
        }
    }
    Ok(commit)
}

/// Deletes a plugin Nex downloaded, and its options.
pub fn remove(dir: &Path, id: &str) -> Result<(), String> {
    check_id(id)?;
    let mut manifest = read(dir)?;
    if manifest.get(id).is_none_or(|e| e.repository.is_none()) {
        return Err(format!("{id} was not installed by Nex"));
    }
    match std::fs::remove_dir_all(dir.join("plugins").join(id)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("{id} could not be deleted: {e}")),
        _ => {}
    }
    manifest.remove(id);
    write(dir, &manifest)
}

/// Turns a plugin on or off. One that was put in plugins/ by hand is
/// Nex's to load from then on.
pub fn set_enabled(dir: &Path, id: &str, enabled: bool) -> Result<(), String> {
    check_id(id)?;
    let mut manifest = read(dir)?;
    manifest.entry(id.to_owned()).or_default().enabled = enabled;
    write(dir, &manifest)
}

pub fn set_options(dir: &Path, id: &str, options: Map<String, Json>) -> Result<(), String> {
    check_id(id)?;
    let mut manifest = read(dir)?;
    manifest.entry(id.to_owned()).or_default().options = options;
    write(dir, &manifest)
}

/// The commit `HEAD` is at, from git's own ref listing (GitHub's API
/// allows few calls without an account).
pub fn head_commit(refs: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(refs);
    let at = text.find(" HEAD")?;
    let sha = text.get(at.checked_sub(40)?..at)?;
    sha.chars().all(|c| c.is_ascii_hexdigit()).then(|| sha.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Dir {
        fn new(name: &str) -> Self {
            let d = std::env::temp_dir().join(format!("nex-plugins-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&d);
            Dir(d)
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// An archive as GitHub makes them: the commit, then one top folder.
    fn archive(commit: &str, files: &[(&str, &str)]) -> Vec<u8> {
        let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        let mut add = |kind: tar::EntryType, path: &str, body: &str| {
            let mut h = tar::Header::new_ustar();
            h.set_entry_type(kind);
            h.set_mode(0o644);
            h.set_size(body.len() as u64);
            // Straight into the header: set_path refuses "..", the test's point.
            h.as_old_mut().name[..path.len()].copy_from_slice(path.as_bytes());
            h.set_cksum();
            tar.append(&h, body.as_bytes()).unwrap();
        };
        add(tar::EntryType::XGlobalHeader, "pax_global_header", &format!("52 comment={commit}\n"));
        for (path, body) in files {
            add(tar::EntryType::Regular, &format!("repo-HEAD/{path}"), body);
        }
        tar.into_inner().unwrap().finish().unwrap()
    }

    fn package<'a>(archive: &'a [u8], entry: Option<&'a str>) -> Package<'a> {
        Package { id: "demo", repository: "me/demo", entry, archive }
    }

    #[test]
    fn fills_in_the_plugins_own_bin_folder() {
        let d = Dir::new("bindir");
        let files = [("lua/init.lua", "local BINDIR = \"@BINDIR@\""), ("bin/rex-wt", "#!/bin/sh")];
        install(&d.0, &package(&archive("aaa", &files), Some("lua/init.lua"))).unwrap();
        let folder = d.0.join("plugins/demo");
        let code = std::fs::read_to_string(folder.join("init.lua")).unwrap();
        assert_eq!(code, format!("local BINDIR = \"{}\"", folder.join("bin").to_string_lossy().replace('\\', "/")));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(folder.join("bin/rex-wt")).unwrap().permissions().mode() & 0o111, 0o111);
        }
    }

    #[test]
    fn installs_updates_and_removes() {
        let d = Dir::new("install");
        install(&d.0, &package(&archive("aaa", &[("init.lua", "return 1"), ("old.lua", "")]), None)).unwrap();
        let e = &read(&d.0).unwrap()["demo"];
        assert!(e.enabled);
        assert_eq!(e.commit.as_deref(), Some("aaa"));

        // An update keeps what the person chose, and drops files that went.
        set_enabled(&d.0, "demo", false).unwrap();
        set_options(&d.0, "demo", serde_json::from_str(r#"{"site":"x"}"#).unwrap()).unwrap();
        install(&d.0, &package(&archive("bbb", &[("init.lua", "return 2")]), None)).unwrap();
        let e = &read(&d.0).unwrap()["demo"];
        assert!(!e.enabled);
        assert_eq!(e.options["site"], "x");
        assert_eq!(e.commit.as_deref(), Some("bbb"));
        let folder = d.0.join("plugins/demo");
        assert_eq!(std::fs::read_to_string(folder.join("init.lua")).unwrap(), "return 2");
        assert!(!folder.join("old.lua").exists());

        remove(&d.0, "demo").unwrap();
        assert!(!folder.exists());
        assert!(read(&d.0).unwrap().is_empty());
    }

    #[test]
    fn a_single_file_plugin_becomes_init_lua() {
        let d = Dir::new("entry");
        install(&d.0, &package(&archive("a", &[("demo.lua", "return 1")]), Some("demo.lua"))).unwrap();
        assert!(d.0.join("plugins/demo/init.lua").is_file());
    }

    #[test]
    fn a_bad_download_changes_nothing() {
        let d = Dir::new("bad");
        install(&d.0, &package(&archive("a", &[("init.lua", "good")]), None)).unwrap();
        for bad in [archive("b", &[("README.md", "")]), archive("b", &[("../../evil.lua", "x")]), b"<html>".to_vec()] {
            assert!(install(&d.0, &package(&bad, None)).is_err());
        }
        assert_eq!(std::fs::read_to_string(d.0.join("plugins/demo/init.lua")).unwrap(), "good");
        assert_eq!(read(&d.0).unwrap()["demo"].commit.as_deref(), Some("a"));
        assert!(!d.0.join("evil.lua").exists());
    }

    #[test]
    fn leaves_a_folder_put_there_by_hand() {
        let d = Dir::new("own");
        std::fs::create_dir_all(d.0.join("plugins/demo")).unwrap();
        std::fs::write(d.0.join("plugins/demo/init.lua"), "mine").unwrap();
        set_enabled(&d.0, "demo", true).unwrap();
        assert!(install(&d.0, &package(&archive("a", &[("init.lua", "theirs")]), None)).is_err());
        assert!(remove(&d.0, "demo").is_err());
        assert_eq!(std::fs::read_to_string(d.0.join("plugins/demo/init.lua")).unwrap(), "mine");
    }

    #[test]
    fn ids_stay_in_the_plugins_folder() {
        let d = Dir::new("ids");
        for id in ["", "..", "a/b", "a.b"] {
            assert!(set_enabled(&d.0, id, true).is_err(), "{id}");
        }
    }

    #[test]
    fn reads_head_from_the_ref_listing() {
        let sha = "138c686aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let refs = format!("001e# service=git-upload-pack\n0000015a{sha} HEAD\0multi_ack\n003f{sha} refs/heads/main\n0000");
        assert_eq!(head_commit(refs.as_bytes()).as_deref(), Some(sha));
        assert_eq!(head_commit(b"<html>Not Found HEAD"), None);
    }
}
