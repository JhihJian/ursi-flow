use anyhow::{bail, Result};
use std::path::PathBuf;

use crate::uri::is_valid_device;

/// Runtime configuration resolved from environment variables.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TargetMode {
    LocalDb { db_path: PathBuf },
    RemoteApi { api_url: String, device: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliConfig {
    pub mode: TargetMode,
    pub queue_path: PathBuf,
    pub home_dir: Option<String>,
}

impl CliConfig {
    /// Load configuration from process environment variables.
    pub fn from_env() -> Result<Self> {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    /// Load configuration using a custom environment lookup (useful for tests).
    pub fn from_lookup<F>(lookup: F) -> Result<Self>
    where
        F: Fn(&str) -> Option<String>,
    {
        let home_dir = lookup("HOME")
            .or_else(|| lookup("USERPROFILE"))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let data_dir = lookup("URSI_DATA_DIR")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let base = home_dir.as_deref().unwrap_or(".");
                PathBuf::from(base).join(".ursi")
            });

        let todo_dir = data_dir.join("todo");

        let queue_path = lookup("TODO_QUEUE_PATH")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| todo_dir.join("cli-queue.json"));

        let api_url = lookup("TODO_API_URL")
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty());

        let mode = if let Some(api_url) = api_url {
            let device = lookup("TODO_DEVICE")
                .or_else(|| lookup("TODO_DEVICE_NAME"))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let Some(device) = device else {
                bail!("TODO_DEVICE must be set when TODO_API_URL is configured");
            };
            if !is_valid_device(&device) {
                bail!(
                    "Invalid TODO_DEVICE '{}': must match [A-Za-z0-9][A-Za-z0-9._-]*",
                    device
                );
            }
            TargetMode::RemoteApi { api_url, device }
        } else {
            let db_path = lookup("TODO_DB_PATH")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| todo_dir.join("todo.db"));
            TargetMode::LocalDb { db_path }
        };

        Ok(Self {
            mode,
            queue_path,
            home_dir,
        })
    }

    /// Return whether the CLI has a ready configuration (valid remote target or existing local DB).
    pub fn is_configured(&self) -> bool {
        match &self.mode {
            TargetMode::RemoteApi { .. } => true,
            TargetMode::LocalDb { db_path } => db_path.exists(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn make_lookup(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |key: &str| map.get(key).cloned()
    }

    #[test]
    fn defaults_to_local_db_under_home_ursi() {
        let cfg = CliConfig::from_lookup(make_lookup(&[("HOME", "/Users/alice")])).unwrap();
        assert_eq!(
            cfg.mode,
            TargetMode::LocalDb {
                db_path: PathBuf::from("/Users/alice/.ursi/todo/todo.db")
            }
        );
        assert_eq!(
            cfg.queue_path,
            PathBuf::from("/Users/alice/.ursi/todo/cli-queue.json")
        );
    }

    #[test]
    fn custom_db_path_and_ursi_data_dir() {
        let cfg = CliConfig::from_lookup(make_lookup(&[
            ("URSI_DATA_DIR", "/var/ursi"),
            ("TODO_DB_PATH", "/tmp/custom.db"),
        ]))
        .unwrap();
        assert_eq!(
            cfg.mode,
            TargetMode::LocalDb {
                db_path: PathBuf::from("/tmp/custom.db")
            }
        );
        assert_eq!(
            cfg.queue_path,
            PathBuf::from("/var/ursi/todo/cli-queue.json")
        );
    }

    #[test]
    fn remote_mode_requires_valid_device() {
        let err = CliConfig::from_lookup(make_lookup(&[("TODO_API_URL", "http://127.0.0.1:8090")]))
            .unwrap_err();
        assert!(err.to_string().contains("TODO_DEVICE"));

        let err = CliConfig::from_lookup(make_lookup(&[
            ("TODO_API_URL", "http://127.0.0.1:8090"),
            ("TODO_DEVICE", "user@host"),
        ]))
        .unwrap_err();
        assert!(err.to_string().contains("Invalid TODO_DEVICE"));

        let cfg = CliConfig::from_lookup(make_lookup(&[
            ("TODO_API_URL", "http://127.0.0.1:8090/"),
            ("TODO_DEVICE", "nm105"),
        ]))
        .unwrap();
        assert_eq!(
            cfg.mode,
            TargetMode::RemoteApi {
                api_url: "http://127.0.0.1:8090".to_string(),
                device: "nm105".to_string()
            }
        );
    }
}
