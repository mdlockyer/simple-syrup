//! Private `0600` per-provider API key storage for model providers.
//!
//! Keys are stored under `<app_data_dir>/provider-keys/<provider_id>` and are accessible
//! only from the `main` webview (enforced by `browser::ensure_main_webview`).

use std::path::{Path, PathBuf};

const KEYS_DIR_NAME: &str = "provider-keys";
const LEGACY_API_KEY_FILE_NAME: &str = "api-key";
const LEGACY_MIGRATION_PROVIDER_ID: &str = "deepseek";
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

/// One-time silent migration from the legacy single-provider `<app_data_dir>/api-key` file into
/// `<app_data_dir>/provider-keys/deepseek`. Preserves any newer `provider-keys/deepseek` file if
/// both exist and removes the legacy file so the migration never repeats.
pub fn migrate_legacy_api_key(app_data_dir: &Path) -> Result<(), String> {
    let legacy_path = app_data_dir.join(LEGACY_API_KEY_FILE_NAME);
    let raw = match std::fs::read_to_string(&legacy_path) {
        Ok(contents) => contents,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(format!("read legacy api-key: {err}")),
    };
    let trimmed = raw.trim();
    if !trimmed.is_empty() {
        let dest = key_file_path(app_data_dir, LEGACY_MIGRATION_PROVIDER_ID)?;
        let already_present = match std::fs::read_to_string(&dest) {
            Ok(existing) => !existing.trim().is_empty(),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
            Err(err) => return Err(format!("check provider key before migration: {err}")),
        };
        if !already_present {
            write_provider_key(app_data_dir, LEGACY_MIGRATION_PROVIDER_ID, Some(trimmed))?;
        }
    }
    match std::fs::remove_file(&legacy_path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("remove legacy api-key: {err}")),
    }
}

pub fn read_provider_key(app_data_dir: &Path, provider_id: &str) -> Result<Option<String>, String> {
    if provider_id.trim() == LEGACY_MIGRATION_PROVIDER_ID {
        migrate_legacy_api_key(app_data_dir)?;
    }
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
    migrate_legacy_api_key(app_data_dir)?;
    let dir = app_data_dir.join(KEYS_DIR_NAME);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("list provider-keys dir: {err}")),
    };
    let mut ids = Vec::new();
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str()
            && sanitize_provider_id(name).is_ok()
        {
            ids.push(name.to_string());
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
        let dir =
            std::env::temp_dir().join(format!("simple-syrup-provider-keys-{}", std::process::id()));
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

    #[test]
    fn migrates_legacy_api_key_into_deepseek_provider_key_and_deletes_legacy_file() {
        let dir = std::env::temp_dir().join(format!(
            "simple-syrup-legacy-migrate-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let legacy = dir.join(LEGACY_API_KEY_FILE_NAME);
        std::fs::write(&legacy, "  sk-legacy-deepseek  \n").unwrap();

        let ids = list_provider_key_ids(&dir).unwrap();
        assert_eq!(ids, vec!["deepseek".to_string()]);
        assert_eq!(
            read_provider_key(&dir, "deepseek").unwrap(),
            Some("sk-legacy-deepseek".to_string())
        );
        assert!(!legacy.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(key_file_path(&dir, "deepseek").unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preserves_existing_deepseek_provider_key_when_legacy_file_also_exists() {
        let dir = std::env::temp_dir().join(format!(
            "simple-syrup-legacy-precedence-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        write_provider_key(&dir, "deepseek", Some("sk-newer-key")).unwrap();
        let legacy = dir.join(LEGACY_API_KEY_FILE_NAME);
        std::fs::write(&legacy, "sk-older-key").unwrap();

        migrate_legacy_api_key(&dir).unwrap();
        assert_eq!(
            read_provider_key(&dir, "deepseek").unwrap(),
            Some("sk-newer-key".to_string())
        );
        assert!(!legacy.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleans_up_empty_legacy_api_key_without_creating_provider_file() {
        let dir =
            std::env::temp_dir().join(format!("simple-syrup-legacy-empty-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let legacy = dir.join(LEGACY_API_KEY_FILE_NAME);
        std::fs::write(&legacy, "   \n").unwrap();

        assert_eq!(list_provider_key_ids(&dir).unwrap(), Vec::<String>::new());
        assert!(!legacy.exists());
        assert_eq!(read_provider_key(&dir, "deepseek").unwrap(), None);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
