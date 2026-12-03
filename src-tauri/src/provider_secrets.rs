//! Private `0600` per-provider API key storage for opt-in BYOK model providers.
//!
//! Keys are stored under `<app_data_dir>/provider-keys/<provider_id>` and are accessible
//! only from the `main` webview (enforced by `browser::ensure_main_webview`).

use std::path::{Path, PathBuf};

const KEYS_DIR_NAME: &str = "provider-keys";
const MAX_PROVIDER_ID_LEN: usize = 64;

/// Validates a provider identifier so it can never traverse outside `provider-keys/`.
pub fn sanitize_provider_id(id: &str) -> Result<&str, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_PROVIDER_ID_LEN {
        return Err(format!("Invalid provider id length: {id:?}"));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    {
        return Err(format!("Invalid provider id characters: {id:?}"));
    }
    Ok(trimmed)
}

pub fn key_file_path(app_data_dir: &Path, provider_id: &str) -> Result<PathBuf, String> {
    let clean = sanitize_provider_id(provider_id)?;
    Ok(app_data_dir.join(KEYS_DIR_NAME).join(clean))
}

pub fn read_provider_key(app_data_dir: &Path, provider_id: &str) -> Result<Option<String>, String> {
    let path = key_file_path(app_data_dir, provider_id)?;
    match std::fs::read_to_string(&path) {
        Ok(raw) => {
            let trimmed = raw.trim().to_string();
            Ok((!trimmed.is_empty()).then_some(trimmed))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("read provider key: {err}")),
    }
}

pub fn write_provider_key(
    app_data_dir: &Path,
    provider_id: &str,
    key: Option<&str>,
) -> Result<(), String> {
    let path = key_file_path(app_data_dir, provider_id)?;
    let cleaned = key.map(str::trim).filter(|v| !v.is_empty());
    let Some(value) = cleaned else {
        return match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("remove provider key: {err}")),
        };
    };

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create provider-keys dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }

    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| format!("open provider key file: {e}"))?;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("chmod provider key file: {e}"))?;
        file.write_all(value.as_bytes())
            .map_err(|e| format!("write provider key file: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("sync provider key file: {e}"))?;
        Ok(())
    }

    #[cfg(not(unix))]
    {
        std::fs::write(&path, value.as_bytes()).map_err(|e| format!("write provider key file: {e}"))
    }
}

pub fn list_provider_key_ids(app_data_dir: &Path) -> Result<Vec<String>, String> {
    let dir = app_data_dir.join(KEYS_DIR_NAME);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("list provider-keys dir: {err}")),
    };
    let mut ids = Vec::new();
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str() {
            if sanitize_provider_id(name).is_ok() {
                ids.push(name.to_string());
            }
        }
    }
    ids.sort();
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_and_invalid_provider_ids() {
        assert!(sanitize_provider_id("").is_err());
        assert!(sanitize_provider_id("../etc").is_err());
        assert!(sanitize_provider_id("OpenAI").is_err());
        assert!(sanitize_provider_id("a/b").is_err());
        assert!(sanitize_provider_id("anthropic").is_ok());
        assert!(sanitize_provider_id("custom_1-local").is_ok());
    }

    #[test]
    fn round_trips_and_deletes_provider_keys_with_0600_mode() {
        let dir = std::env::temp_dir().join(format!("simple-syrup-provider-keys-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(read_provider_key(&dir, "anthropic").unwrap(), None);
        assert_eq!(list_provider_key_ids(&dir).unwrap(), Vec::<String>::new());

        write_provider_key(&dir, "anthropic", Some("  sk-ant-123  ")).unwrap();
        write_provider_key(&dir, "openai", Some("sk-proj-456")).unwrap();

        assert_eq!(
            read_provider_key(&dir, "anthropic").unwrap(),
            Some("sk-ant-123".to_string())
        );
        assert_eq!(
            list_provider_key_ids(&dir).unwrap(),
            vec!["anthropic".to_string(), "openai".to_string()]
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(key_file_path(&dir, "anthropic").unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        write_provider_key(&dir, "anthropic", None).unwrap();
        assert_eq!(read_provider_key(&dir, "anthropic").unwrap(), None);
        assert_eq!(
            list_provider_key_ids(&dir).unwrap(),
            vec!["openai".to_string()]
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
