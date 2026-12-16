use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use serde_json::Value;

pub const MAX_STATE_BYTES: usize = 1024 * 1024; // 1 MiB

#[derive(Debug)]
pub struct StateStore {
    file_path: Option<PathBuf>,
    data: BTreeMap<String, Value>,
}

impl StateStore {
    pub fn open(state_dir: Option<&Path>, instance: &str) -> Result<Self, String> {
        let Some(dir) = state_dir else {
            return Ok(Self {
                file_path: None,
                data: BTreeMap::new(),
            });
        };

        fs::create_dir_all(dir)
            .map_err(|e| format!("failed to create state dir {}: {e}", dir.display()))?;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));

        let safe_name = sanitize_instance_name(instance);
        let file_path = dir.join(format!("{safe_name}.json"));

        let data = if file_path.exists() {
            let bytes = fs::read(&file_path)
                .map_err(|e| format!("failed to read state file {}: {e}", file_path.display()))?;
            if bytes.len() > MAX_STATE_BYTES {
                return Err(format!(
                    "state file {} exceeds {} byte limit ({} bytes)",
                    file_path.display(),
                    MAX_STATE_BYTES,
                    bytes.len()
                ));
            }
            if bytes.is_empty() {
                BTreeMap::new()
            } else {
                serde_json::from_slice::<BTreeMap<String, Value>>(&bytes).map_err(|e| {
                    format!("failed to parse state file {}: {e}", file_path.display())
                })?
            }
        } else {
            BTreeMap::new()
        };

        Ok(Self {
            file_path: Some(file_path),
            data,
        })
    }

    pub fn in_memory() -> Self {
        Self {
            file_path: None,
            data: BTreeMap::new(),
        }
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        self.data.get(key)
    }

    pub fn set(&mut self, key: String, value: Value) -> Result<(), String> {
        let prev = self.data.insert(key.clone(), value);
        let serialized = match serde_json::to_vec(&self.data) {
            Ok(bytes) => bytes,
            Err(err) => {
                restore_entry(&mut self.data, &key, prev);
                return Err(format!("failed to serialize state: {err}"));
            }
        };

        if serialized.len() > MAX_STATE_BYTES {
            restore_entry(&mut self.data, &key, prev);
            return Err(format!(
                "state store exceeds {} byte limit ({} bytes)",
                MAX_STATE_BYTES,
                serialized.len()
            ));
        }

        if let Some(path) = &self.file_path {
            if let Err(err) = write_atomic_0600(path, &serialized) {
                restore_entry(&mut self.data, &key, prev);
                return Err(err);
            }
        }
        Ok(())
    }

    pub fn delete(&mut self, key: &str) -> Result<bool, String> {
        let Some(prev) = self.data.remove(key) else {
            return Ok(false);
        };
        let serialized = match serde_json::to_vec(&self.data) {
            Ok(bytes) => bytes,
            Err(err) => {
                self.data.insert(key.to_owned(), prev);
                return Err(format!("failed to serialize state: {err}"));
            }
        };
        if let Some(path) = &self.file_path {
            if let Err(err) = write_atomic_0600(path, &serialized) {
                self.data.insert(key.to_owned(), prev);
                return Err(err);
            }
        }
        Ok(true)
    }

    pub fn keys(&self) -> Vec<String> {
        self.data.keys().cloned().collect()
    }
}

fn restore_entry(map: &mut BTreeMap<String, Value>, key: &str, prev: Option<Value>) {
    match prev {
        Some(v) => {
            map.insert(key.to_owned(), v);
        }
        None => {
            map.remove(key);
        }
    }
}

fn sanitize_instance_name(instance: &str) -> String {
    instance
        .chars()
        .map(|c| match c {
            'a'..='z' | 'A'..='Z' | '0'..='9' | '-' | '_' | '.' => c,
            _ => '_',
        })
        .collect()
}

fn write_atomic_0600(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("state file {} has no parent directory", path.display()))?;
    let tmp_name = format!(
        ".{}.tmp.{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("state"),
        std::process::id()
    );
    let tmp_path = parent.join(tmp_name);

    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp_path)
        .map_err(|e| {
            format!(
                "failed to create temp state file {}: {e}",
                tmp_path.display()
            )
        })?;
    fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("failed to chmod state file {}: {e}", tmp_path.display()))?;
    file.write_all(bytes)
        .map_err(|e| format!("failed to write state file {}: {e}", tmp_path.display()))?;
    file.sync_all()
        .map_err(|e| format!("failed to sync state file {}: {e}", tmp_path.display()))?;
    drop(file);

    fs::rename(&tmp_path, path)
        .map_err(|e| format!("failed to commit state file {}: {e}", path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn state_persistence_permissions_and_cap() {
        let dir = std::env::temp_dir().join(format!("omg-lua-state-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        let mut store = StateStore::open(Some(&dir), "user").unwrap();
        store.set("theme".to_owned(), json!("dark")).unwrap();
        store.set("count".to_owned(), json!(42)).unwrap();
        assert_eq!(store.keys(), vec!["count", "theme"]);

        let file_path = dir.join("user.json");
        let mode = fs::metadata(&file_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        // Reload from disk
        let mut reloaded = StateStore::open(Some(&dir), "user").unwrap();
        assert_eq!(reloaded.get("theme"), Some(&json!("dark")));
        assert_eq!(reloaded.get("count"), Some(&json!(42)));

        // Exceed 1 MiB cap -> rejected without corrupting state
        let huge = "x".repeat(MAX_STATE_BYTES + 128);
        let err = reloaded.set("huge".to_owned(), json!(huge)).unwrap_err();
        assert!(err.contains("exceeds"));
        assert!(reloaded.get("huge").is_none());
        assert_eq!(reloaded.get("theme"), Some(&json!("dark")));

        assert!(reloaded.delete("count").unwrap());
        assert!(!reloaded.delete("count").unwrap());
        assert_eq!(reloaded.keys(), vec!["theme"]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn plugin_state_is_isolated_with_sanitized_filename_and_0600_mode() {
        let dir =
            std::env::temp_dir().join(format!("omg-lua-plugin-state-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        let mut user_store = StateStore::open(Some(&dir), "user").unwrap();
        user_store
            .set("secret".to_owned(), json!("user-only"))
            .unwrap();

        let mut plugin_a = StateStore::open(Some(&dir), "plugin:com.example/ports").unwrap();
        plugin_a.set("port".to_owned(), json!(8080)).unwrap();

        let plugin_file = dir.join("plugin_com.example_ports.json");
        assert!(plugin_file.exists(), "expected {}", plugin_file.display());
        let mode = fs::metadata(&plugin_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        // Plugin store does not see user store keys
        assert!(plugin_a.get("secret").is_none());
        assert_eq!(plugin_a.get("port"), Some(&json!(8080)));

        // Reopen plugin store and verify persistence
        let plugin_a_reloaded = StateStore::open(Some(&dir), "plugin:com.example/ports").unwrap();
        assert_eq!(plugin_a_reloaded.get("port"), Some(&json!(8080)));

        let _ = fs::remove_dir_all(&dir);
    }
}
