//! One-time migration from the OpenUsage app identifier to QuotaQuack.
//!
//! The rebrand changed the Tauri `identifier` from `com.mesomya.openusage` to
//! `com.quack79.quotaquack`. Tauri derives the app data directory from the
//! identifier (`%APPDATA%\<identifier>` on Windows), so without this step an
//! existing user would start with default settings, an empty usage cache and
//! no plugin data.
//!
//! On first launch the legacy directory is copied (never moved or deleted)
//! into the new one, then a marker file is written so the copy never runs
//! again. Files that already exist in the new directory are left untouched.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// The identifier OpenUsage for Windows shipped with.
pub const LEGACY_IDENTIFIER: &str = "com.mesomya.openusage";
/// Written into the new app data directory once migration has been decided.
pub const MARKER_FILE_NAME: &str = ".migrated-from-openusage";
/// The settings store file (tauri-plugin-store, relative to app data).
const SETTINGS_FILE_NAME: &str = "settings.json";

#[derive(Debug, PartialEq, Eq)]
pub enum MigrationOutcome {
    /// The marker exists: a previous launch already handled migration.
    AlreadyDone,
    /// No OpenUsage data directory exists next to the new one.
    NothingToMigrate,
    /// The new directory already had its own settings, so nothing was copied.
    SkippedExistingSettings,
    /// The legacy data was copied; `files` is the number of files copied.
    Migrated { from: PathBuf, files: usize },
}

/// The legacy data directory that sits next to `new_dir`
/// (both live under the same roaming AppData folder).
pub fn legacy_dir_for(new_dir: &Path) -> Option<PathBuf> {
    new_dir.parent().map(|parent| parent.join(LEGACY_IDENTIFIER))
}

/// Copies OpenUsage's app data into `new_dir` once. Safe to call on every launch.
pub fn migrate_app_data(new_dir: &Path) -> io::Result<MigrationOutcome> {
    let marker = new_dir.join(MARKER_FILE_NAME);
    if marker.exists() {
        return Ok(MigrationOutcome::AlreadyDone);
    }

    let Some(legacy_dir) = legacy_dir_for(new_dir).filter(|dir| dir.is_dir()) else {
        return Ok(MigrationOutcome::NothingToMigrate);
    };

    fs::create_dir_all(new_dir)?;

    let outcome = if new_dir.join(SETTINGS_FILE_NAME).exists() {
        MigrationOutcome::SkippedExistingSettings
    } else {
        let files = copy_dir_missing_only(&legacy_dir, new_dir)?;
        MigrationOutcome::Migrated {
            from: legacy_dir.clone(),
            files,
        }
    };

    fs::write(
        &marker,
        format!(
            "Settings and data were checked for migration from {}.\n\
             The OpenUsage folder was left in place; it is safe to delete once QuotaQuack works.\n",
            legacy_dir.display()
        ),
    )?;
    Ok(outcome)
}

/// Recursively copies `src` into `dst`, skipping any file that already exists
/// in `dst`. Returns the number of files copied.
fn copy_dir_missing_only(src: &Path, dst: &Path) -> io::Result<usize> {
    fs::create_dir_all(dst)?;
    let mut copied = 0;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let target = dst.join(entry.file_name());
        if file_type.is_dir() {
            copied += copy_dir_missing_only(&entry.path(), &target)?;
        } else if file_type.is_file() && !target.exists() {
            fs::copy(entry.path(), &target)?;
            copied += 1;
        }
    }
    Ok(copied)
}

/// Windows: after migrating, hand "start on login" over to QuotaQuack by
/// removing OpenUsage's own `HKCU\...\Run` value, so the old app does not
/// also start at sign-in. Only the value named `OpenUsage` whose command
/// points at an OpenUsage executable is removed. QuotaQuack's own value is
/// created by the autostart reconcile step in `lib.rs`.
#[cfg(target_os = "windows")]
pub fn remove_legacy_autostart_entry() {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    const LEGACY_VALUE: &str = "OpenUsage";

    let query = Command::new("reg")
        .args(["query", RUN_KEY, "/v", LEGACY_VALUE])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    let Ok(query) = query else {
        return;
    };
    let stdout = String::from_utf8_lossy(&query.stdout).to_lowercase();
    if !query.status.success() || !stdout.contains("openusage") || !stdout.contains(".exe") {
        return;
    }

    match Command::new("reg")
        .args(["delete", RUN_KEY, "/v", LEGACY_VALUE, "/f"])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
    {
        Ok(status) if status.success() => {
            log::info!("migration: removed legacy OpenUsage start-on-login entry")
        }
        Ok(status) => log::warn!("migration: removing legacy autostart entry exited with {}", status),
        Err(e) => log::warn!("migration: removing legacy autostart entry failed: {}", e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("quotaquack-migration-{}-{}", label, nanos));
        fs::create_dir_all(&root).expect("create temp root");
        root
    }

    fn write(path: &Path, contents: &str) {
        fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        fs::write(path, contents).expect("write");
    }

    #[test]
    fn copies_legacy_data_and_writes_marker() {
        let root = temp_root("copy");
        let legacy = root.join(LEGACY_IDENTIFIER);
        write(&legacy.join("settings.json"), r#"{"startOnLogin":true}"#);
        write(&legacy.join("plugins_data").join("codex").join("state.json"), "{}");
        let new_dir = root.join("com.quack79.quotaquack");

        let outcome = migrate_app_data(&new_dir).expect("migrate");

        assert_eq!(
            outcome,
            MigrationOutcome::Migrated {
                from: legacy.clone(),
                files: 2
            }
        );
        assert_eq!(
            fs::read_to_string(new_dir.join("settings.json")).unwrap(),
            r#"{"startOnLogin":true}"#
        );
        assert!(new_dir.join("plugins_data/codex/state.json").exists());
        assert!(new_dir.join(MARKER_FILE_NAME).exists());
        // The legacy folder is never removed.
        assert!(legacy.join("settings.json").exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn runs_only_once() {
        let root = temp_root("once");
        write(&root.join(LEGACY_IDENTIFIER).join("settings.json"), "{}");
        let new_dir = root.join("com.quack79.quotaquack");

        assert!(matches!(
            migrate_app_data(&new_dir).unwrap(),
            MigrationOutcome::Migrated { .. }
        ));
        // A later change in the new settings must not be overwritten.
        fs::write(new_dir.join("settings.json"), r#"{"changed":true}"#).unwrap();
        assert_eq!(migrate_app_data(&new_dir).unwrap(), MigrationOutcome::AlreadyDone);
        assert_eq!(
            fs::read_to_string(new_dir.join("settings.json")).unwrap(),
            r#"{"changed":true}"#
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn keeps_existing_new_settings() {
        let root = temp_root("existing");
        write(&root.join(LEGACY_IDENTIFIER).join("settings.json"), r#"{"old":true}"#);
        let new_dir = root.join("com.quack79.quotaquack");
        write(&new_dir.join("settings.json"), r#"{"new":true}"#);

        assert_eq!(
            migrate_app_data(&new_dir).unwrap(),
            MigrationOutcome::SkippedExistingSettings
        );
        assert_eq!(
            fs::read_to_string(new_dir.join("settings.json")).unwrap(),
            r#"{"new":true}"#
        );
        assert!(new_dir.join(MARKER_FILE_NAME).exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn nothing_to_migrate_without_legacy_dir() {
        let root = temp_root("none");
        let new_dir = root.join("com.quack79.quotaquack");

        assert_eq!(
            migrate_app_data(&new_dir).unwrap(),
            MigrationOutcome::NothingToMigrate
        );
        assert!(!new_dir.join(MARKER_FILE_NAME).exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn copy_skips_files_already_present() {
        let root = temp_root("partial");
        let legacy = root.join(LEGACY_IDENTIFIER);
        write(&legacy.join("usage-api-cache.json"), "old-cache");
        write(&legacy.join("settings.json"), "{}");
        let new_dir = root.join("com.quack79.quotaquack");
        write(&new_dir.join("usage-api-cache.json"), "new-cache");

        let outcome = migrate_app_data(&new_dir).unwrap();

        assert!(matches!(outcome, MigrationOutcome::Migrated { files: 1, .. }));
        assert_eq!(
            fs::read_to_string(new_dir.join("usage-api-cache.json")).unwrap(),
            "new-cache"
        );
        let _ = fs::remove_dir_all(root);
    }
}
