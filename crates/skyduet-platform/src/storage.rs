use crate::driver::PlatformError;
use crate::sampler::InstrumentAcousticProfile;
use serde::{Deserialize, Serialize};
use skyduet_core::instruments::{
    default_gm_drum_map, default_gm_drum_map_for_instrument, InstrumentRegistry,
};
use skyduet_core::model::{
    InstrumentArchetype, InstrumentProfile, SkyDuetProject, KEY_NAMES, SUPPORTED_SCHEMA_VERSIONS,
};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB
pub const MAX_PROJECT_TITLE_CHARS: usize = 120;
pub const MAX_ARRANGEMENT_LABEL_CHARS: usize = 60;
pub const MAX_SAFE_ID_CHARS: usize = 128;
pub const INVENTORY_SCHEMA_VERSION: &str = "1.0";
pub const MAX_INBOX_SKYDUET_BYTES: u64 = 16 * 1024 * 1024; // 16 MiB
pub const INBOX_STABLE_MTIME_MS: u64 = 1_000;
pub const MAX_INBOX_TRACKS: usize = 64;
pub const MAX_INBOX_NOTES_PER_TRACK: usize = 100_000;
pub const MAX_INBOX_TOTAL_NOTES: usize = 250_000;
pub const MAX_INBOX_TIME_MS: u64 = 3_600_000;
pub const MAX_INBOX_DURATION_MS: u64 = 600_000;
pub const DEFAULT_SKILL_GUIDE_URL: &str =
    "https://github.com/Chimelight/sky-duet/blob/main/skills/skyduet-arranger/SKILL.md";
static PROJECT_ID_COUNTER: AtomicU64 = AtomicU64::new(1);
static ATOMIC_WRITE_COUNTER: AtomicU64 = AtomicU64::new(1);
static FAILED_FILE_COUNTER: AtomicU64 = AtomicU64::new(1);

struct TempFileCleanup<'a> {
    path: &'a Path,
    active: bool,
}

impl Drop for TempFileCleanup<'_> {
    fn drop(&mut self) {
        if self.active {
            let _ = fs::remove_file(self.path);
        }
    }
}

#[cfg(any(windows, test))]
fn should_retry_windows_replace_error(raw_code: Option<i32>) -> bool {
    // Win32 ERROR_ACCESS_DENIED (5) / ERROR_SHARING_VIOLATION (32):
    // transient locks from Windows Defender / Search Indexer / AV scanners.
    matches!(raw_code, Some(5) | Some(32))
}

#[cfg(windows)]
fn replace_file_atomic(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use std::time::Duration;

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x0000_0001;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x0000_0008;
    const BACKOFF_MS: [u64; 3] = [15, 30, 60];

    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(
            existing_file_name: *const u16,
            new_file_name: *const u16,
            flags: u32,
        ) -> i32;
    }

    let src_wide: Vec<u16> = src
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let dst_wide: Vec<u16> = dst
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let mut attempt = 0usize;
    loop {
        // SAFETY: Both slices are valid NUL-terminated UTF-16 buffers alive for the duration of the call.
        let ok = unsafe {
            MoveFileExW(
                src_wide.as_ptr(),
                dst_wide.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok != 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if let Some(&delay_ms) = BACKOFF_MS.get(attempt) {
            if should_retry_windows_replace_error(err.raw_os_error()) {
                std::thread::sleep(Duration::from_millis(delay_ms));
                attempt += 1;
                continue;
            }
        }
        return Err(err);
    }
}

#[cfg(not(windows))]
fn replace_file_atomic(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::rename(src, dst)
}

fn atomic_parent_dir(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

/// Atomically writes `bytes` to `path` by writing to a unique temporary file in the same
/// directory, syncing it to disk, and replacing `path` atomically.
/// On Windows, uses Win32 `MoveFileExW` with `MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH`.
/// Cleans up the temporary file if any error occurs.
pub fn write_file_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = atomic_parent_dir(path);
    fs::create_dir_all(parent)?;

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("file");

    let pid = std::process::id();
    let mut created = None;
    for _ in 0..128 {
        let seq = ATOMIC_WRITE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".{}.{}.{}.tmp", file_name, pid, seq));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                created = Some((file, candidate));
                break;
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }

    let (mut file, tmp_path) = created.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "failed to allocate unique temporary file for atomic write",
        )
    })?;

    let mut cleanup = TempFileCleanup {
        path: &tmp_path,
        active: true,
    };

    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);

    replace_file_atomic(&tmp_path, path)?;
    cleanup.active = false;
    Ok(())
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Converts a Unix epoch timestamp (milliseconds) to a UTC string `YYYY-MM-DD HH:MM:SS.mmm`
/// without external date/time crate dependencies.
fn format_utc_timestamp(epoch_ms: u64) -> String {
    let total_secs = (epoch_ms / 1000) as i64;
    let millis = epoch_ms % 1000;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil-from-days algorithm (Gregorian calendar)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let day = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let month = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = y + if month <= 2 { 1 } else { 0 };

    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}Z",
        year, month, day, hour, minute, second, millis
    )
}

fn is_windows_reserved_device_name(name: &str) -> bool {
    let base = name
        .trim_end_matches([' ', '.'])
        .split('.')
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    matches!(
        base.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn validate_project_id(raw: &str) -> Result<&str, PlatformError> {
    if raw.is_empty()
        || raw.len() > MAX_SAFE_ID_CHARS
        || is_windows_reserved_device_name(raw)
        || !raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(PlatformError::Storage(format!(
            "invalid project_id '{}': only non-reserved ASCII alphanumeric, '_' and '-' are allowed",
            raw
        )));
    }
    Ok(raw)
}

pub fn validate_song_id(raw: &str) -> Result<&str, PlatformError> {
    if raw.is_empty()
        || raw.len() > MAX_SAFE_ID_CHARS
        || is_windows_reserved_device_name(raw)
        || !raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(PlatformError::Storage(format!(
            "invalid song_id '{}': only non-reserved ASCII alphanumeric, '_' and '-' are allowed",
            raw
        )));
    }
    Ok(raw)
}

fn normalize_optional_label(
    raw: Option<&str>,
    max_chars: usize,
    field_name: &str,
) -> Result<Option<String>, PlatformError> {
    let Some(text) = raw else {
        return Ok(None);
    };
    let normalized: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let char_count = trimmed.chars().count();
    if char_count > max_chars {
        return Err(PlatformError::Storage(format!(
            "{} cannot exceed {} characters (got {})",
            field_name, max_chars, char_count
        )));
    }
    Ok(Some(trimmed.to_string()))
}

/// Validates whether a non-ASCII / non-standard `.skyduet` filename stem found on disk is safe
/// to read and migrate to a canonical ASCII project ID. Rejects path traversal, path separators,
/// control characters, leading/trailing spaces or dots, and Windows reserved device names.
fn is_safe_migratable_project_stem(stem: &str) -> bool {
    if stem.is_empty() {
        return false;
    }
    if stem.starts_with([' ', '\t', '.']) || stem.ends_with([' ', '\t', '.']) {
        return false;
    }
    if stem.contains("..")
        || stem
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':' | '\0'))
    {
        return false;
    }
    if is_windows_reserved_device_name(stem) {
        return false;
    }
    let mut components = Path::new(stem).components();
    matches!(
        (components.next(), components.next()),
        (Some(std::path::Component::Normal(_)), None)
    )
}

fn normalize_project_title(raw: &str) -> Result<String, PlatformError> {
    let normalized: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Err(PlatformError::Storage(
            "project title cannot be empty".to_string(),
        ));
    }
    let char_count = trimmed.chars().count();
    if char_count > MAX_PROJECT_TITLE_CHARS {
        return Err(PlatformError::Storage(format!(
            "project title cannot exceed {} characters (got {})",
            MAX_PROJECT_TITLE_CHARS, char_count
        )));
    }
    Ok(trimmed.to_string())
}

/// Thread-safe structured file logger with automatic 2 MiB log rotation.
pub struct AppLogger {
    log_dir: PathBuf,
    max_bytes: u64,
    lock: Mutex<()>,
}

impl AppLogger {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self::with_max_bytes(data_dir, MAX_LOG_BYTES)
    }

    pub fn with_max_bytes(data_dir: impl Into<PathBuf>, max_bytes: u64) -> Self {
        let log_dir = data_dir.into().join("logs");
        let _ = fs::create_dir_all(&log_dir);
        Self {
            log_dir,
            max_bytes: max_bytes.max(1024),
            lock: Mutex::new(()),
        }
    }

    pub fn log_path(&self) -> PathBuf {
        self.log_dir.join("skyduet.log")
    }

    pub fn old_log_path(&self) -> PathBuf {
        self.log_dir.join("skyduet.log.old")
    }

    pub fn log(&self, level: &str, message: &str) {
        let Ok(_guard) = self.lock.lock() else {
            return;
        };
        let _ = fs::create_dir_all(&self.log_dir);
        let path = self.log_path();

        if let Ok(meta) = fs::metadata(&path) {
            if meta.len() >= self.max_bytes {
                let old_path = self.old_log_path();
                if old_path.exists() {
                    let _ = fs::remove_file(&old_path);
                }
                let _ = fs::rename(&path, &old_path);
            }
        }

        let ts = format_utc_timestamp(now_epoch_ms());
        let sanitized_msg = message.replace(['\r', '\n'], " ");
        let line = format!("[{}] [{}] {}\n", ts, level.to_uppercase(), sanitized_msg);

        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
            let _ = file.write_all(line.as_bytes());
        }
    }

    pub fn info(&self, message: &str) {
        self.log("INFO", message);
    }

    pub fn warn(&self, message: &str) {
        self.log("WARN", message);
    }

    pub fn error(&self, message: &str) {
        self.log("ERROR", message);
    }

    pub fn read_recent_lines(&self, max_lines: usize) -> Vec<String> {
        if max_lines == 0 {
            return Vec::new();
        }
        let Ok(_guard) = self.lock.lock() else {
            return Vec::new();
        };
        let path = self.log_path();
        let Ok(content) = fs::read_to_string(path) else {
            return Vec::new();
        };
        let lines: Vec<String> = content.lines().map(String::from).collect();
        if lines.len() <= max_lines {
            lines
        } else {
            lines[lines.len() - max_lines..].to_vec()
        }
    }
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

/// Return payload for `ProjectStore::rename_song`: updated member `(project_id, project)` pairs
/// plus the refreshed full library index.
pub type SongRenameResult = (Vec<(String, SkyDuetProject)>, Vec<SavedProjectMeta>);

/// Patch payload for updating an arrangement's song grouping (`song_id`) or version label.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArrangementMetaUpdate {
    #[serde(default)]
    pub song_id: Option<String>,
    #[serde(default)]
    pub song_title: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub arrangement_label: Option<Option<String>>,
}

/// Summary metadata for a locally persisted `.skyduet` project (Schema v1.2, zero `playMode`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SavedProjectMeta {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub song_id: String,
    #[serde(default)]
    pub song_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arrangement_label: Option<String>,
    #[serde(default)]
    pub primary_instruments: Vec<String>,
    pub source_type: String,
    pub duration_ms: u64,
    pub track_count: usize,
    pub best_key_name: String,
    pub favorite: bool,
    pub updated_at_ms: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectIndexFile {
    projects: Vec<SavedProjectMeta>,
}

/// Thread-safe local library store persisting `.skyduet` projects and index metadata.
pub struct ProjectStore {
    data_dir: PathBuf,
    projects_dir: PathBuf,
    lock: Mutex<()>,
}

impl ProjectStore {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        let data_dir = data_dir.into();
        let projects_dir = data_dir.join("projects");
        let _ = fs::create_dir_all(&projects_dir);
        Self {
            data_dir,
            projects_dir,
            lock: Mutex::new(()),
        }
    }

    fn allocate_unique_project_id_unlocked(
        &self,
        indexed_ids: &std::collections::HashSet<String>,
    ) -> String {
        loop {
            let seq = PROJECT_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
            let candidate = format!("proj_{}_{}", now_epoch_ms(), seq);
            if !indexed_ids.contains(&candidate) && !self.raw_project_file_path(&candidate).exists()
            {
                return candidate;
            }
        }
    }

    fn index_path(&self) -> PathBuf {
        self.projects_dir.join("index.json")
    }

    fn raw_project_file_path(&self, safe_id: &str) -> PathBuf {
        self.projects_dir.join(format!("{}.skyduet", safe_id))
    }

    /// Returns the canonical absolute path of `projects/<id>.skyduet` if the ID is valid and the file exists.
    pub fn project_file_path(&self, project_id: &str) -> Option<PathBuf> {
        let safe_id = validate_project_id(project_id).ok()?;
        let _guard = self.lock.lock().ok()?;
        let path = self.raw_project_file_path(safe_id);
        if !path.is_file() {
            return None;
        }
        let canonical = fs::canonicalize(&path).unwrap_or(path);
        #[cfg(target_os = "windows")]
        {
            let s = canonical.to_string_lossy();
            if let Some(stripped) = s.strip_prefix(r"\\?\") {
                return Some(PathBuf::from(stripped));
            }
        }
        Some(canonical)
    }

    fn read_index_with_legacy_flag_unlocked(&self) -> (ProjectIndexFile, bool) {
        let Ok(raw) = fs::read_to_string(self.index_path()) else {
            return (ProjectIndexFile::default(), false);
        };
        let had_legacy_play_mode = serde_json::from_str::<serde_json::Value>(&raw)
            .ok()
            .and_then(|v| v.get("projects")?.as_array().cloned())
            .is_some_and(|arr| {
                arr.iter()
                    .any(|item| item.as_object().is_some_and(|o| o.contains_key("playMode")))
            });
        let parsed = serde_json::from_str::<ProjectIndexFile>(&raw).unwrap_or_default();
        (parsed, had_legacy_play_mode)
    }

    fn read_index_unlocked(&self) -> ProjectIndexFile {
        self.read_index_with_legacy_flag_unlocked().0
    }

    fn write_index_unlocked(&self, index: &ProjectIndexFile) -> Result<(), PlatformError> {
        let json = serde_json::to_string_pretty(index)?;
        write_file_atomic(&self.index_path(), json.as_bytes())?;
        Ok(())
    }

    fn resolve_song_id_for_project(safe_id: &str, project: &SkyDuetProject) -> String {
        project
            .meta
            .song_id
            .as_deref()
            .map(str::trim)
            .filter(|s| validate_song_id(s).is_ok())
            .map(String::from)
            .unwrap_or_else(|| safe_id.to_string())
    }

    fn build_saved_meta(
        safe_id: &str,
        project: &SkyDuetProject,
        best_key_name: &str,
        favorite: bool,
        updated_at_ms: u64,
    ) -> SavedProjectMeta {
        let song_id = Self::resolve_song_id_for_project(safe_id, project);
        let song_title = project.meta.effective_song_title().to_string();
        let artist = project
            .meta
            .artist
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let arrangement_label = project
            .meta
            .arrangement_label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        SavedProjectMeta {
            id: safe_id.to_string(),
            title: project.meta.title.clone(),
            song_id,
            song_title,
            artist,
            arrangement_label,
            primary_instruments: project.primary_instruments(),
            source_type: project.meta.source_type.clone(),
            duration_ms: project.meta.duration_ms,
            track_count: project.tracks.len(),
            best_key_name: best_key_name.to_string(),
            favorite,
            updated_at_ms,
        }
    }

    fn sort_metas(list: &mut [SavedProjectMeta]) {
        list.sort_by(|a, b| {
            b.favorite
                .cmp(&a.favorite)
                .then_with(|| b.updated_at_ms.cmp(&a.updated_at_ms))
                .then_with(|| a.id.cmp(&b.id))
        });
    }

    pub fn save_project(
        &self,
        project_id: Option<&str>,
        project: &SkyDuetProject,
        best_key_name: &str,
    ) -> Result<SavedProjectMeta, PlatformError> {
        let safe_id = match project_id {
            Some(id) => validate_project_id(id)?.to_string(),
            None => {
                let seq = PROJECT_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
                format!("proj_{}_{}", now_epoch_ms(), seq)
            }
        };

        let mut project_to_write = project.clone();
        let resolved_song_id = Self::resolve_song_id_for_project(&safe_id, &project_to_write);
        if project_to_write.meta.song_id.as_deref() != Some(resolved_song_id.as_str()) {
            project_to_write.meta.song_id = Some(resolved_song_id.clone());
        }

        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        fs::create_dir_all(&self.projects_dir)?;

        let proj_json = serde_json::to_string_pretty(&project_to_write)?;
        write_file_atomic(&self.raw_project_file_path(&safe_id), proj_json.as_bytes())?;

        let mut index = self.read_index_unlocked();
        let existing_favorite = index
            .projects
            .iter()
            .find(|m| m.id == safe_id)
            .map(|m| m.favorite)
            .unwrap_or_else(|| {
                index
                    .projects
                    .iter()
                    .any(|m| Self::effective_meta_song_id(m) == resolved_song_id && m.favorite)
            });

        let meta = Self::build_saved_meta(
            &safe_id,
            &project_to_write,
            best_key_name,
            existing_favorite,
            now_epoch_ms(),
        );

        if let Some(slot) = index.projects.iter_mut().find(|m| m.id == safe_id) {
            *slot = meta.clone();
        } else {
            index.projects.push(meta.clone());
        }

        Self::sort_metas(&mut index.projects);
        self.write_index_unlocked(&index)?;
        Ok(meta)
    }

    pub fn list_projects(&self) -> Result<Vec<SavedProjectMeta>, PlatformError> {
        let mut pending_warnings: Vec<String> = Vec::new();
        let projects = {
            let _guard = self
                .lock
                .lock()
                .map_err(|e| PlatformError::Storage(e.to_string()))?;
            let (mut index, had_legacy_play_mode) = self.read_index_with_legacy_flag_unlocked();
            let before_len = index.projects.len();
            let mut stale_favorites: std::collections::HashMap<String, bool> =
                std::collections::HashMap::new();
            index.projects.retain(|m| {
                if validate_project_id(&m.id).is_err() {
                    stale_favorites.insert(m.id.clone(), m.favorite);
                    pending_warnings.push(format!(
                        "ProjectStore: index.json 含非规范项目 ID '{}'，已从索引移除并尝试按磁盘文件重新规范化入库",
                        m.id
                    ));
                    return false;
                }
                self.raw_project_file_path(&m.id).is_file()
            });
            let mut dirty = had_legacy_play_mode || index.projects.len() != before_len;

            // Backfill legacy v1.0/v1.1 index entries lacking songId / songTitle / primaryInstruments
            // from their on-disk `.skyduet` files (keeping arrangementLabel=None for legacy singles).
            for entry in &mut index.projects {
                let needs_backfill = had_legacy_play_mode
                    || entry.song_id.trim().is_empty()
                    || entry.song_title.trim().is_empty()
                    || validate_song_id(entry.song_id.trim()).is_err();
                if !needs_backfill {
                    continue;
                }
                let path = self.raw_project_file_path(&entry.id);
                if let Ok(raw) = fs::read_to_string(&path) {
                    if let Ok(project) = serde_json::from_str::<SkyDuetProject>(&raw) {
                        let rebuilt = Self::build_saved_meta(
                            &entry.id,
                            &project,
                            &entry.best_key_name,
                            entry.favorite,
                            entry.updated_at_ms,
                        );
                        *entry = rebuilt;
                        dirty = true;
                        continue;
                    }
                }
                if entry.song_id.trim().is_empty()
                    || validate_song_id(entry.song_id.trim()).is_err()
                {
                    entry.song_id = entry.id.clone();
                }
                if entry.song_title.trim().is_empty() {
                    entry.song_title = entry.title.clone();
                }
                dirty = true;
            }

            // Reconcile orphaned `<id>.skyduet` files (and safely migrate valid non-ASCII
            // `.skyduet` filenames to canonical ASCII IDs while preserving original titles).
            let mut indexed_ids: std::collections::HashSet<String> =
                index.projects.iter().map(|m| m.id.clone()).collect();
            if let Ok(entries) = fs::read_dir(&self.projects_dir) {
                let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
                paths.sort();

                for path in paths {
                    if !path.is_file() {
                        continue;
                    }
                    let is_skyduet = path
                        .extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("skyduet"));
                    if !is_skyduet {
                        continue;
                    }
                    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                        pending_warnings.push(format!(
                            "ProjectStore: 跳过无法解析 UTF-8 文件名的工程文件 '{}'，原文件已保留",
                            path.file_name()
                                .and_then(|n| n.to_str())
                                .unwrap_or("<non-utf8>")
                        ));
                        continue;
                    };

                    if validate_project_id(stem).is_ok() {
                        if indexed_ids.contains(stem) {
                            continue;
                        }
                        let Ok(raw) = fs::read_to_string(&path) else {
                            continue;
                        };
                        let Ok(project) = serde_json::from_str::<SkyDuetProject>(&raw) else {
                            continue;
                        };
                        let updated_at_ms = fs::metadata(&path)
                            .and_then(|m| m.modified())
                            .ok()
                            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                            .map(|d| d.as_millis() as u64)
                            .unwrap_or_else(now_epoch_ms);
                        let key_name = KEY_NAMES
                            .get((project.tuning.target_key as usize) % KEY_NAMES.len())
                            .copied()
                            .unwrap_or("C")
                            .to_string();
                        index.projects.push(Self::build_saved_meta(
                            stem,
                            &project,
                            &key_name,
                            false,
                            updated_at_ms,
                        ));
                        indexed_ids.insert(stem.to_string());
                        dirty = true;
                        continue;
                    }

                    // Non-ASCII or non-canonical filename: enforce strict safety guard first.
                    if !is_safe_migratable_project_stem(stem) {
                        pending_warnings.push(format!(
                            "ProjectStore: 跳过不安全的非规范工程文件名 '{}.skyduet'（含非法路径/控制字符/保留设备名），原文件已保留未删除",
                            stem
                        ));
                        continue;
                    }

                    let raw = match fs::read_to_string(&path) {
                        Ok(content) => content,
                        Err(err) => {
                            pending_warnings.push(format!(
                                "ProjectStore: 读取非 ASCII 工程文件 '{}.skyduet' 失败（{}），原文件已保留未删除",
                                stem, err
                            ));
                            continue;
                        }
                    };
                    let mut project = match serde_json::from_str::<SkyDuetProject>(&raw) {
                        Ok(proj) => proj,
                        Err(err) => {
                            pending_warnings.push(format!(
                                "ProjectStore: 解析非 ASCII 工程文件 '{}.skyduet' 失败（{}），原文件已保留未删除",
                                stem, err
                            ));
                            continue;
                        }
                    };

                    if project.meta.title.trim().is_empty() {
                        project.meta.title = normalize_project_title(stem)
                            .unwrap_or_else(|_| "Untitled".to_string());
                    }

                    let new_id = self.allocate_unique_project_id_unlocked(&indexed_ids);
                    let resolved_song_id = Self::resolve_song_id_for_project(&new_id, &project);
                    if project.meta.song_id.as_deref() != Some(resolved_song_id.as_str()) {
                        project.meta.song_id = Some(resolved_song_id);
                    }
                    let new_path = self.raw_project_file_path(&new_id);
                    let serialized = match serde_json::to_string_pretty(&project) {
                        Ok(json) => json,
                        Err(err) => {
                            pending_warnings.push(format!(
                                "ProjectStore: 序列化非 ASCII 工程 '{}.skyduet' 失败（{}），原文件已保留未删除",
                                stem, err
                            ));
                            continue;
                        }
                    };

                    if let Err(err) = write_file_atomic(&new_path, serialized.as_bytes()) {
                        pending_warnings.push(format!(
                            "ProjectStore: 规范化写入 '{}.skyduet' -> '{}.skyduet' 失败（{}），原文件已保留未删除",
                            stem, new_id, err
                        ));
                        continue;
                    }

                    let updated_at_ms = fs::metadata(&path)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or_else(now_epoch_ms);

                    if let Err(err) = fs::remove_file(&path) {
                        // Roll back new file to avoid duplicate library entries when source cannot be moved.
                        let _ = fs::remove_file(&new_path);
                        pending_warnings.push(format!(
                            "ProjectStore: 迁移移除原非 ASCII 文件 '{}.skyduet' 失败（{}），已回滚并保留原文件",
                            stem, err
                        ));
                        continue;
                    }

                    let key_name = KEY_NAMES
                        .get((project.tuning.target_key as usize) % KEY_NAMES.len())
                        .copied()
                        .unwrap_or("C")
                        .to_string();
                    let restored_favorite = stale_favorites.get(stem).copied().unwrap_or(false);
                    pending_warnings.push(format!(
                        "ProjectStore: 已将非 ASCII 工程文件 '{}.skyduet' 安全规范化迁移为 '{}.skyduet'（保留原始标题 '{}'）",
                        stem, new_id, project.meta.title
                    ));
                    index.projects.push(Self::build_saved_meta(
                        &new_id,
                        &project,
                        &key_name,
                        restored_favorite,
                        updated_at_ms,
                    ));
                    indexed_ids.insert(new_id);
                    dirty = true;
                }
            }

            Self::sort_metas(&mut index.projects);
            if dirty {
                let _ = self.write_index_unlocked(&index);
            }
            index.projects
        };

        if !pending_warnings.is_empty() {
            let logger = AppLogger::new(&self.data_dir);
            for msg in pending_warnings {
                logger.warn(&msg);
            }
        }

        Ok(projects)
    }

    pub fn load_project(&self, project_id: &str) -> Result<SkyDuetProject, PlatformError> {
        let safe_id = validate_project_id(project_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        let path = self.raw_project_file_path(safe_id);
        let raw = fs::read_to_string(&path).map_err(|e| {
            PlatformError::Storage(format!("failed to read project '{}': {}", safe_id, e))
        })?;
        let project = serde_json::from_str::<SkyDuetProject>(&raw)?;
        Ok(project)
    }

    pub fn delete_project(&self, project_id: &str) -> Result<Vec<SavedProjectMeta>, PlatformError> {
        let safe_id = validate_project_id(project_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        let path = self.raw_project_file_path(safe_id);
        if path.exists() {
            fs::remove_file(path)?;
        }
        let mut index = self.read_index_unlocked();
        index.projects.retain(|m| m.id != safe_id);
        Self::sort_metas(&mut index.projects);
        self.write_index_unlocked(&index)?;
        Ok(index.projects)
    }

    fn effective_meta_song_id(meta: &SavedProjectMeta) -> &str {
        let trimmed = meta.song_id.trim();
        if trimmed.is_empty() {
            meta.id.as_str()
        } else {
            trimmed
        }
    }

    pub fn toggle_song_favorite(
        &self,
        song_id: &str,
    ) -> Result<Vec<SavedProjectMeta>, PlatformError> {
        let safe_song_id = validate_song_id(song_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        let mut index = self.read_index_unlocked();
        let any_found = index
            .projects
            .iter()
            .any(|m| Self::effective_meta_song_id(m) == safe_song_id);
        if !any_found {
            return Err(PlatformError::Storage(format!(
                "song '{}' not found",
                safe_song_id
            )));
        }
        let any_favorite = index
            .projects
            .iter()
            .any(|m| Self::effective_meta_song_id(m) == safe_song_id && m.favorite);
        let next_favorite = !any_favorite;
        for entry in &mut index.projects {
            if Self::effective_meta_song_id(entry) == safe_song_id {
                entry.favorite = next_favorite;
                if entry.song_id.trim().is_empty() {
                    entry.song_id = safe_song_id.to_string();
                }
            }
        }
        Self::sort_metas(&mut index.projects);
        self.write_index_unlocked(&index)?;
        Ok(index.projects)
    }

    pub fn toggle_favorite(
        &self,
        project_id: &str,
    ) -> Result<Vec<SavedProjectMeta>, PlatformError> {
        let safe_id = validate_project_id(project_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        let mut index = self.read_index_unlocked();
        let target_song_id = index
            .projects
            .iter()
            .find(|m| m.id == safe_id)
            .map(|m| Self::effective_meta_song_id(m).to_string())
            .ok_or_else(|| PlatformError::Storage(format!("project '{}' not found", safe_id)))?;
        let any_favorite = index
            .projects
            .iter()
            .any(|m| Self::effective_meta_song_id(m) == target_song_id && m.favorite);
        let next_favorite = !any_favorite;
        for entry in &mut index.projects {
            if Self::effective_meta_song_id(entry) == target_song_id {
                entry.favorite = next_favorite;
            }
        }
        Self::sort_metas(&mut index.projects);
        self.write_index_unlocked(&index)?;
        Ok(index.projects)
    }

    pub fn rename_song(
        &self,
        song_id: &str,
        new_song_title: &str,
    ) -> Result<SongRenameResult, PlatformError> {
        let safe_song_id = validate_song_id(song_id)?;
        let normalized_title = normalize_project_title(new_song_title)?;

        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;

        let mut index = self.read_index_unlocked();
        let matching_ids: Vec<String> = index
            .projects
            .iter()
            .filter(|m| Self::effective_meta_song_id(m) == safe_song_id)
            .map(|m| m.id.clone())
            .collect();

        if matching_ids.is_empty() {
            return Err(PlatformError::Storage(format!(
                "song '{}' not found",
                safe_song_id
            )));
        }

        // Phase 1: load and validate all member `.skyduet` files (retaining original raw bytes for rollback).
        let mut prepared: Vec<(String, PathBuf, String, SkyDuetProject, String)> =
            Vec::with_capacity(matching_ids.len());
        for pid in &matching_ids {
            let safe_pid = validate_project_id(pid)?;
            let path = self.raw_project_file_path(safe_pid);
            let raw = fs::read_to_string(&path).map_err(|e| {
                PlatformError::Storage(format!("failed to read project '{}': {}", safe_pid, e))
            })?;
            let mut project = serde_json::from_str::<SkyDuetProject>(&raw)?;
            project.meta.song_id = Some(safe_song_id.to_string());
            project.meta.song_title = Some(normalized_title.clone());
            project.meta.title = normalized_title.clone();
            let proj_json = serde_json::to_string_pretty(&project)?;
            prepared.push((safe_pid.to_string(), path, raw, project, proj_json));
        }

        // Phase 2: atomically write updated `.skyduet` files; best-effort rollback prior writes on error.
        let mut updated_projects = Vec::with_capacity(prepared.len());
        let mut written_backups: Vec<(PathBuf, String)> = Vec::with_capacity(prepared.len());
        for (pid, path, original_raw, project, proj_json) in prepared {
            if let Err(err) = write_file_atomic(&path, proj_json.as_bytes()) {
                for (prev_path, prev_raw) in written_backups.into_iter().rev() {
                    let _ = write_file_atomic(&prev_path, prev_raw.as_bytes());
                }
                return Err(PlatformError::Io(err));
            }
            written_backups.push((path, original_raw));
            updated_projects.push((pid, project));
        }

        let now = now_epoch_ms();
        for slot in &mut index.projects {
            if Self::effective_meta_song_id(slot) == safe_song_id {
                slot.song_id = safe_song_id.to_string();
                slot.song_title = normalized_title.clone();
                slot.title = normalized_title.clone();
                slot.updated_at_ms = now;
            }
        }

        Self::sort_metas(&mut index.projects);
        if let Err(err) = self.write_index_unlocked(&index) {
            for (prev_path, prev_raw) in written_backups.into_iter().rev() {
                let _ = write_file_atomic(&prev_path, prev_raw.as_bytes());
            }
            return Err(err);
        }
        Ok((updated_projects, index.projects))
    }

    pub fn update_arrangement_meta(
        &self,
        project_id: &str,
        update: ArrangementMetaUpdate,
    ) -> Result<(SkyDuetProject, SavedProjectMeta, Vec<SavedProjectMeta>), PlatformError> {
        let safe_id = validate_project_id(project_id)?;
        let validated_target_song_id = match update.song_id.as_deref() {
            Some(raw) => Some(validate_song_id(raw.trim())?.to_string()),
            None => None,
        };
        let normalized_song_title = match update.song_title.as_deref() {
            Some(raw) => Some(normalize_project_title(raw)?),
            None => None,
        };
        let normalized_label_patch = match update.arrangement_label {
            Some(inner) => Some(normalize_optional_label(
                inner.as_deref(),
                MAX_ARRANGEMENT_LABEL_CHARS,
                "arrangementLabel",
            )?),
            None => None,
        };

        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;

        let path = self.raw_project_file_path(safe_id);
        if !path.is_file() {
            return Err(PlatformError::Storage(format!(
                "project '{}' not found",
                safe_id
            )));
        }

        let raw = fs::read_to_string(&path).map_err(|e| {
            PlatformError::Storage(format!("failed to read project '{}': {}", safe_id, e))
        })?;
        let mut project = serde_json::from_str::<SkyDuetProject>(&raw)?;
        let mut index = self.read_index_unlocked();

        let existing_song_id = Self::resolve_song_id_for_project(safe_id, &project);
        let next_song_id = validated_target_song_id
            .clone()
            .unwrap_or_else(|| existing_song_id.clone());

        project.meta.song_id = Some(next_song_id.clone());

        if let Some(explicit_title) = normalized_song_title {
            project.meta.song_title = Some(explicit_title.clone());
            project.meta.title = explicit_title;
        } else if validated_target_song_id.is_some() && next_song_id != existing_song_id {
            // When moving into an existing song group, adopt that song's title so the card stays unified.
            if let Some(target_title) = index
                .projects
                .iter()
                .find(|m| m.id != safe_id && Self::effective_meta_song_id(m) == next_song_id)
                .map(|m| {
                    if m.song_title.trim().is_empty() {
                        m.title.clone()
                    } else {
                        m.song_title.clone()
                    }
                })
            {
                project.meta.song_title = Some(target_title.clone());
                project.meta.title = target_title;
            }
        }

        if let Some(next_label) = normalized_label_patch {
            project.meta.arrangement_label = next_label;
        }

        let proj_json = serde_json::to_string_pretty(&project)?;
        write_file_atomic(&path, proj_json.as_bytes())?;

        let now = now_epoch_ms();
        let key_name = index
            .projects
            .iter()
            .find(|m| m.id == safe_id)
            .map(|m| m.best_key_name.clone())
            .unwrap_or_else(|| {
                KEY_NAMES
                    .get((project.tuning.target_key as usize) % KEY_NAMES.len())
                    .copied()
                    .unwrap_or("C")
                    .to_string()
            });
        let inherited_favorite = index
            .projects
            .iter()
            .find(|m| m.id == safe_id)
            .map(|m| m.favorite)
            .unwrap_or(false)
            || index.projects.iter().any(|m| {
                m.id != safe_id && Self::effective_meta_song_id(m) == next_song_id && m.favorite
            });

        let updated_meta =
            Self::build_saved_meta(safe_id, &project, &key_name, inherited_favorite, now);

        if let Some(slot) = index.projects.iter_mut().find(|m| m.id == safe_id) {
            *slot = updated_meta.clone();
        } else {
            index.projects.push(updated_meta.clone());
        }

        // If this arrangement was starred and moved into another song group, keep song-level favorite consistent.
        if inherited_favorite {
            for slot in &mut index.projects {
                if Self::effective_meta_song_id(slot) == next_song_id {
                    slot.favorite = true;
                }
            }
        }

        Self::sort_metas(&mut index.projects);
        self.write_index_unlocked(&index)?;
        Ok((project, updated_meta, index.projects))
    }

    pub fn rename_project(
        &self,
        project_id: &str,
        new_title: &str,
    ) -> Result<(SkyDuetProject, SavedProjectMeta, Vec<SavedProjectMeta>), PlatformError> {
        let normalized_title = normalize_project_title(new_title)?;
        let safe_id = validate_project_id(project_id)?;

        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;

        let path = self.raw_project_file_path(safe_id);
        if !path.is_file() {
            return Err(PlatformError::Storage(format!(
                "project '{}' not found",
                safe_id
            )));
        }

        let raw = fs::read_to_string(&path).map_err(|e| {
            PlatformError::Storage(format!("failed to read project '{}': {}", safe_id, e))
        })?;
        let mut project = serde_json::from_str::<SkyDuetProject>(&raw)?;
        let resolved_song_id = Self::resolve_song_id_for_project(safe_id, &project);
        let mut index = self.read_index_unlocked();
        let has_siblings = index
            .projects
            .iter()
            .any(|m| m.id != safe_id && Self::effective_meta_song_id(m) == resolved_song_id);

        project.meta.song_id = Some(resolved_song_id.clone());
        project.meta.title = normalized_title.clone();
        if !has_siblings {
            project.meta.song_title = Some(normalized_title.clone());
        }

        let proj_json = serde_json::to_string_pretty(&project)?;
        write_file_atomic(&path, proj_json.as_bytes())?;

        let now = now_epoch_ms();
        let updated_meta = if let Some(slot) = index.projects.iter_mut().find(|m| m.id == safe_id) {
            slot.title = normalized_title.clone();
            if !has_siblings {
                slot.song_title = normalized_title;
            }
            if slot.song_id.trim().is_empty() {
                slot.song_id = resolved_song_id;
            }
            slot.updated_at_ms = now;
            slot.clone()
        } else {
            let key_name = KEY_NAMES
                .get((project.tuning.target_key as usize) % KEY_NAMES.len())
                .copied()
                .unwrap_or("C")
                .to_string();
            let meta = Self::build_saved_meta(safe_id, &project, &key_name, false, now);
            index.projects.push(meta.clone());
            meta
        };

        Self::sort_metas(&mut index.projects);
        self.write_index_unlocked(&index)?;
        Ok((project, updated_meta, index.projects))
    }

    pub fn export_project_json(&self, project: &SkyDuetProject) -> Result<String, PlatformError> {
        Ok(serde_json::to_string_pretty(project)?)
    }

    pub fn inbox_dir(&self) -> PathBuf {
        self.data_dir.join("inbox")
    }

    pub fn ensure_inbox_dir(&self) -> Result<PathBuf, PlatformError> {
        let dir = self.inbox_dir();
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    /// Scans `<data_dir>/inbox/*.skyduet` once (zero daemon threads / zero polling) using the
    /// default 1000ms mtime stability window for half-write protection.
    pub fn scan_inbox(&self) -> Result<InboxScanSummary, PlatformError> {
        self.scan_inbox_with_stability(Duration::from_millis(INBOX_STABLE_MTIME_MS))
    }

    /// Scans `<data_dir>/inbox/*.skyduet` with an explicit mtime stability window:
    /// - Skips `.tmp`, `.part`, hidden dotfiles, and non-`.skyduet` files.
    /// - Enforces the 16 MiB size cap, valid `.skyduet` schema/range rules, and safe ASCII IDs.
    /// - Preserves original Chinese `meta.title` / `songTitle` / `arrangementLabel` and groups by `songId`.
    /// - Never deletes unparseable files: fresh files stay pending; stale corrupted/oversized files
    ///   (`mtime` age >= `stability_window`) are moved to `inbox/failed/` with a `.error.txt` sidecar.
    pub fn scan_inbox_with_stability(
        &self,
        stability_window: Duration,
    ) -> Result<InboxScanSummary, PlatformError> {
        let inbox_dir = self.inbox_dir();
        if !inbox_dir.is_dir() {
            let projects = self.list_projects()?;
            return Ok(InboxScanSummary {
                projects,
                ..Default::default()
            });
        }

        let mut entries: Vec<PathBuf> = match fs::read_dir(&inbox_dir) {
            Ok(rd) => rd.flatten().map(|e| e.path()).collect(),
            Err(err) => {
                let logger = AppLogger::new(&self.data_dir);
                logger.warn(&format!(
                    "ProjectStore::scan_inbox failed to read inbox: {}",
                    err
                ));
                let projects = self.list_projects()?;
                return Ok(InboxScanSummary {
                    projects,
                    ..Default::default()
                });
            }
        };
        entries.sort();

        let mut summary = InboxScanSummary::default();
        let mut logs: Vec<(&'static str, String)> = Vec::new();

        for path in entries {
            if !path.is_file() {
                continue;
            }
            let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if is_ignored_inbox_filename(file_name) {
                continue;
            }
            let is_skyduet = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("skyduet"));
            if !is_skyduet {
                continue;
            }

            let Ok(meta) = fs::metadata(&path) else {
                summary.pending_count += 1;
                continue;
            };
            let stable = is_file_mtime_stable(&meta, stability_window);
            let file_len = meta.len();

            if file_len == 0 {
                if stable {
                    match move_inbox_file_to_failed(&inbox_dir, &path, "empty .skyduet file") {
                        Ok(failed_name) => {
                            summary.failed_count += 1;
                            summary.failed_files.push(failed_name.clone());
                            logs.push((
                                "WARN",
                                format!(
                                    "Inbox: 空文件 '{}' 已移入 inbox/failed/{}",
                                    file_name, failed_name
                                ),
                            ));
                        }
                        Err(err) => {
                            summary.pending_count += 1;
                            logs.push((
                                "WARN",
                                format!(
                                    "Inbox: 移动空文件 '{}' 失败（原文件已保留）: {}",
                                    file_name, err
                                ),
                            ));
                        }
                    }
                } else {
                    summary.pending_count += 1;
                }
                continue;
            }

            if file_len > MAX_INBOX_SKYDUET_BYTES {
                let reason = format!(
                    "file size {} bytes exceeds 16 MiB ({} bytes) inbox limit",
                    file_len, MAX_INBOX_SKYDUET_BYTES
                );
                if stable {
                    match move_inbox_file_to_failed(&inbox_dir, &path, &reason) {
                        Ok(failed_name) => {
                            summary.failed_count += 1;
                            summary.failed_files.push(failed_name.clone());
                            logs.push((
                                "WARN",
                                format!(
                                    "Inbox: 超大文件 '{}' ({} bytes) 已拦截并移入 inbox/failed/{}",
                                    file_name, file_len, failed_name
                                ),
                            ));
                        }
                        Err(err) => {
                            summary.pending_count += 1;
                            logs.push((
                                "WARN",
                                format!(
                                    "Inbox: 移动超大文件 '{}' 失败（原文件已保留）: {}",
                                    file_name, err
                                ),
                            ));
                        }
                    }
                } else {
                    summary.pending_count += 1;
                }
                continue;
            }

            // Bounded read (MAX_INBOX_SKYDUET_BYTES + 1) to protect against TOCTOU file growth.
            let bytes = match read_bounded_bytes(&path, MAX_INBOX_SKYDUET_BYTES) {
                Ok(Some(b)) => b,
                Ok(None) => {
                    let reason = format!(
                        "file grew beyond 16 MiB ({} bytes) inbox limit during read",
                        MAX_INBOX_SKYDUET_BYTES
                    );
                    if stable {
                        match move_inbox_file_to_failed(&inbox_dir, &path, &reason) {
                            Ok(failed_name) => {
                                summary.failed_count += 1;
                                summary.failed_files.push(failed_name);
                            }
                            Err(_) => {
                                summary.pending_count += 1;
                            }
                        }
                    } else {
                        summary.pending_count += 1;
                    }
                    continue;
                }
                Err(_) => {
                    // File may still be exclusively locked by writer; leave untouched for next scan.
                    summary.pending_count += 1;
                    continue;
                }
            };

            let stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Untitled");

            let parsed_project = match parse_and_prepare_inbox_project(&bytes, stem) {
                Ok(project) => project,
                Err(reason) => {
                    if stable {
                        match move_inbox_file_to_failed(&inbox_dir, &path, &reason) {
                            Ok(failed_name) => {
                                summary.failed_count += 1;
                                summary.failed_files.push(failed_name.clone());
                                logs.push((
                                    "WARN",
                                    format!(
                                        "Inbox: 损坏或非法文件 '{}' 已移入 inbox/failed/{}（原因: {}）",
                                        file_name, failed_name, reason
                                    ),
                                ));
                            }
                            Err(err) => {
                                summary.pending_count += 1;
                                logs.push((
                                    "WARN",
                                    format!(
                                        "Inbox: 移动失败文件 '{}' 异常（原文件已保留）: {}",
                                        file_name, err
                                    ),
                                ));
                            }
                        }
                    } else {
                        summary.pending_count += 1;
                    }
                    continue;
                }
            };

            match self.commit_inbox_project(&path, stem, parsed_project) {
                Ok(saved_meta) => {
                    logs.push((
                        "INFO",
                        format!(
                            "Inbox: 成功热入库 '{}' -> id='{}' (songId='{}', title='{}')",
                            file_name, saved_meta.id, saved_meta.song_id, saved_meta.title
                        ),
                    ));
                    summary.imported_count += 1;
                    summary.imported_projects.push(saved_meta);
                }
                Err(err) => {
                    summary.pending_count += 1;
                    logs.push((
                        "WARN",
                        format!(
                            "Inbox: 写入工程 '{}' 到曲库失败（原文件已保留）: {}",
                            file_name, err
                        ),
                    ));
                }
            }
        }

        if !logs.is_empty() {
            let logger = AppLogger::new(&self.data_dir);
            for (level, msg) in logs {
                logger.log(level, &msg);
            }
        }

        summary.projects = self.list_projects()?;
        Ok(summary)
    }

    fn commit_inbox_project(
        &self,
        inbox_path: &Path,
        stem: &str,
        mut project: SkyDuetProject,
    ) -> Result<SavedProjectMeta, PlatformError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        fs::create_dir_all(&self.projects_dir)?;

        let mut index = self.read_index_unlocked();
        let original_index_projects = index.projects.clone();
        let indexed_ids: HashSet<String> = index.projects.iter().map(|m| m.id.clone()).collect();

        let safe_id = if validate_project_id(stem).is_ok()
            && !indexed_ids.contains(stem)
            && !self.raw_project_file_path(stem).exists()
        {
            stem.to_string()
        } else {
            self.allocate_unique_project_id_unlocked(&indexed_ids)
        };

        let resolved_song_id = Self::resolve_song_id_for_project(&safe_id, &project);
        project.meta.song_id = Some(resolved_song_id.clone());

        let proj_path = self.raw_project_file_path(&safe_id);
        let proj_json = serde_json::to_string_pretty(&project)?;
        write_file_atomic(&proj_path, proj_json.as_bytes())?;

        let key_name = KEY_NAMES
            .get((project.tuning.target_key as usize) % KEY_NAMES.len())
            .copied()
            .unwrap_or("C");
        let inherited_favorite = index
            .projects
            .iter()
            .any(|m| Self::effective_meta_song_id(m) == resolved_song_id && m.favorite);

        let saved_meta = Self::build_saved_meta(
            &safe_id,
            &project,
            key_name,
            inherited_favorite,
            now_epoch_ms(),
        );
        index.projects.push(saved_meta.clone());
        Self::sort_metas(&mut index.projects);

        if let Err(err) = self.write_index_unlocked(&index) {
            let _ = fs::remove_file(&proj_path);
            return Err(err);
        }

        if let Err(err) = fs::remove_file(inbox_path) {
            let _ = fs::remove_file(&proj_path);
            let rollback_index = ProjectIndexFile {
                projects: original_index_projects,
            };
            let _ = self.write_index_unlocked(&rollback_index);
            return Err(PlatformError::Io(err));
        }

        Ok(saved_meta)
    }
}

/// Summary returned by a single-shot `inbox/` hot-import scan.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InboxScanSummary {
    pub imported_count: usize,
    pub imported_projects: Vec<SavedProjectMeta>,
    pub failed_count: usize,
    pub failed_files: Vec<String>,
    pub pending_count: usize,
    pub projects: Vec<SavedProjectMeta>,
}

/// Machine-readable instrument entry exported to `<data_dir>/inventory.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InventoryInstrumentEntry {
    pub id: String,
    pub name: String,
    pub name_zh: String,
    pub name_en: String,
    pub archetype: InstrumentArchetype,
    pub key_count: u8,
    pub supports_sustain: bool,
    pub base_octave: u8,
    pub min_midi_c: u8,
    pub max_midi_c: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_pitches_c: Option<Vec<u8>>,
    pub is_custom: bool,
    pub sampled: bool,
    #[serde(default)]
    pub acoustic_profile: Option<InstrumentAcousticProfile>,
}

/// Machine-readable local instrument inventory exported atomically to `<data_dir>/inventory.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstrumentInventory {
    pub schema_version: String,
    pub exported_at_ms: u64,
    pub sampled_count: usize,
    pub instruments: Vec<InventoryInstrumentEntry>,
    pub drum_profiles: BTreeMap<String, DrumInstrumentProfile>,
}

/// Local context paths surfaced in Settings Developer Mode for external arranger workflows.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ArrangerContextPaths {
    pub data_dir: String,
    pub inventory_path: String,
    pub inbox_dir: String,
    pub samples_dir: String,
    pub skill_guide_url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SampleManifestAcousticHeader {
    #[serde(default)]
    acoustic_profile: Option<InstrumentAcousticProfile>,
}

fn read_sample_manifest_status(
    samples_dir: &Path,
    instrument_id: &str,
) -> (bool, Option<InstrumentAcousticProfile>) {
    if validate_instrument_id(instrument_id).is_err() {
        return (false, None);
    }
    let manifest_path = samples_dir.join(instrument_id).join("manifest.json");
    if !manifest_path.is_file() {
        return (false, None);
    }
    let acoustic_profile = fs::read_to_string(&manifest_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<SampleManifestAcousticHeader>(&raw).ok())
        .and_then(|header| header.acoustic_profile);
    (true, acoustic_profile)
}

/// Builds the full local instrument inventory (built-in + custom instruments, sampled status,
/// observational `acousticProfile` from `user_samples/<id>/manifest.json`, and `drumProfiles`)
/// and writes it atomically to `<data_dir>/inventory.json`.
pub fn build_and_write_inventory_atomic(
    data_dir: &Path,
    instruments: &[InstrumentProfile],
    custom_ids: &HashSet<String>,
    drum_profiles: BTreeMap<String, DrumInstrumentProfile>,
) -> Result<InstrumentInventory, PlatformError> {
    let samples_dir = data_dir.join("user_samples");
    let mut entries = Vec::with_capacity(instruments.len());
    let mut sampled_count = 0usize;

    for inst in instruments {
        let (sampled, acoustic_profile) = read_sample_manifest_status(&samples_dir, &inst.id);
        if sampled {
            sampled_count += 1;
        }
        let display_name = if !inst.name_zh.trim().is_empty() {
            inst.name_zh.clone()
        } else {
            inst.name_en.clone()
        };
        entries.push(InventoryInstrumentEntry {
            id: inst.id.clone(),
            name: display_name,
            name_zh: inst.name_zh.clone(),
            name_en: inst.name_en.clone(),
            archetype: inst.archetype,
            key_count: inst.key_count,
            supports_sustain: inst.supports_sustain,
            base_octave: inst.base_octave,
            min_midi_c: inst.min_midi_c,
            max_midi_c: inst.max_midi_c,
            custom_pitches_c: inst.custom_pitches_c.clone(),
            is_custom: custom_ids.contains(&inst.id),
            sampled,
            acoustic_profile,
        });
    }

    let inventory = InstrumentInventory {
        schema_version: INVENTORY_SCHEMA_VERSION.to_string(),
        exported_at_ms: now_epoch_ms(),
        sampled_count,
        instruments: entries,
        drum_profiles,
    };

    let json = serde_json::to_string_pretty(&inventory)?;
    write_file_atomic(&data_dir.join("inventory.json"), json.as_bytes())?;
    Ok(inventory)
}

/// Validates structural and numeric bounds for a parsed `.skyduet` project (used by `inbox/`
/// hot import and disk reload guards).
pub fn validate_skyduet_project(project: &SkyDuetProject) -> Result<(), String> {
    let ver = project.schema_version.trim();
    if ver.is_empty() {
        return Err("missing schemaVersion field".to_string());
    }
    if !SUPPORTED_SCHEMA_VERSIONS.contains(&ver) {
        return Err(format!(
            "unsupported schemaVersion '{}' (supported: 1.0 / 1.1 / 1.2)",
            ver
        ));
    }
    if !project.meta.bpm.is_finite() || !(1.0..=999.0).contains(&project.meta.bpm) {
        return Err(format!(
            "invalid meta.bpm {} (expected finite value in 1.0..=999.0)",
            project.meta.bpm
        ));
    }
    if project.meta.duration_ms > MAX_INBOX_TIME_MS {
        return Err(format!(
            "invalid meta.durationMs {} (exceeds max {})",
            project.meta.duration_ms, MAX_INBOX_TIME_MS
        ));
    }
    if project.tuning.target_key > 11 {
        return Err(format!(
            "invalid tuning.targetKey {} (expected 0..=11)",
            project.tuning.target_key
        ));
    }
    if project.duet_clip.max_limit_ms > MAX_INBOX_TIME_MS {
        return Err(format!(
            "invalid duetClip.maxLimitMs {} (exceeds max {})",
            project.duet_clip.max_limit_ms, MAX_INBOX_TIME_MS
        ));
    }
    if project.duet_clip.lead_buffer_ms > MAX_INBOX_TIME_MS
        || project.duet_clip.tail_buffer_ms > MAX_INBOX_TIME_MS
    {
        return Err(format!(
            "invalid duetClip buffer (lead={}ms, tail={}ms exceeds max {}ms)",
            project.duet_clip.lead_buffer_ms, project.duet_clip.tail_buffer_ms, MAX_INBOX_TIME_MS
        ));
    }
    if project.duet_clip.start_ms > MAX_INBOX_TIME_MS {
        return Err(format!(
            "invalid duetClip.startMs {} (exceeds max {})",
            project.duet_clip.start_ms, MAX_INBOX_TIME_MS
        ));
    }
    if project.duet_clip.end_ms > MAX_INBOX_TIME_MS {
        return Err(format!(
            "invalid duetClip.endMs {} (exceeds max {})",
            project.duet_clip.end_ms, MAX_INBOX_TIME_MS
        ));
    }
    if project.duet_clip.start_ms > project.duet_clip.end_ms {
        return Err(format!(
            "invalid duetClip range: startMs ({}) > endMs ({})",
            project.duet_clip.start_ms, project.duet_clip.end_ms
        ));
    }
    for (slot_name, slot_opt) in [
        ("sharedMemoryClip", project.duet_clip.shared_memory_clip),
        ("harmonyHallClip", project.duet_clip.harmony_hall_clip),
    ] {
        if let Some(slot) = slot_opt {
            if slot.start_ms > slot.end_ms {
                return Err(format!(
                    "invalid duetClip.{}: startMs ({}) > endMs ({})",
                    slot_name, slot.start_ms, slot.end_ms
                ));
            }
            if slot.end_ms > MAX_INBOX_TIME_MS {
                return Err(format!(
                    "invalid duetClip.{}.endMs {} (exceeds max {})",
                    slot_name, slot.end_ms, MAX_INBOX_TIME_MS
                ));
            }
        }
    }
    if project.tracks.is_empty() {
        return Err("project contains zero tracks".to_string());
    }
    if project.tracks.len() > MAX_INBOX_TRACKS {
        return Err(format!(
            "track count {} exceeds limit ({})",
            project.tracks.len(),
            MAX_INBOX_TRACKS
        ));
    }

    let mut total_notes = 0usize;
    for (idx, track) in project.tracks.iter().enumerate() {
        if track.mapping.target_instrument_id.trim().is_empty() {
            return Err(format!("track[{}] has empty targetInstrumentId", idx));
        }
        if !(-6..=6).contains(&track.mapping.octave_shift) {
            return Err(format!(
                "track[{}] octaveShift {} out of range (-6..=6)",
                idx, track.mapping.octave_shift
            ));
        }
        if let Some(ref dmap) = track.mapping.drum_map {
            for (&gm, &pad) in dmap {
                if gm > 127 || pad > 7 {
                    return Err(format!(
                        "track[{}] drumMap entry ({} -> {}) out of range (gm 0..=127, pad 0..=7)",
                        idx, gm, pad
                    ));
                }
            }
        }
        if track.source_notes.len() > MAX_INBOX_NOTES_PER_TRACK {
            return Err(format!(
                "track[{}] note count {} exceeds per-track limit ({})",
                idx,
                track.source_notes.len(),
                MAX_INBOX_NOTES_PER_TRACK
            ));
        }
        total_notes = total_notes.saturating_add(track.source_notes.len());
        if total_notes > MAX_INBOX_TOTAL_NOTES {
            return Err(format!(
                "total note count exceeds limit ({})",
                MAX_INBOX_TOTAL_NOTES
            ));
        }
        for (n_idx, note) in track.source_notes.iter().enumerate() {
            if let Some(m) = note.midi {
                if m > 127 {
                    return Err(format!(
                        "track[{}].sourceNotes[{}] midi {} out of range (0..=127)",
                        idx, n_idx, m
                    ));
                }
            }
            if let Some(g) = note.gm_drum {
                if g > 127 {
                    return Err(format!(
                        "track[{}].sourceNotes[{}] gmDrum {} out of range (0..=127)",
                        idx, n_idx, g
                    ));
                }
            }
            if note.velocity > 127 {
                return Err(format!(
                    "track[{}].sourceNotes[{}] velocity {} out of range (0..=127)",
                    idx, n_idx, note.velocity
                ));
            }
            if note.time_ms > MAX_INBOX_TIME_MS {
                return Err(format!(
                    "track[{}].sourceNotes[{}] timeMs {} exceeds max {}",
                    idx, n_idx, note.time_ms, MAX_INBOX_TIME_MS
                ));
            }
            if note.duration_ms > MAX_INBOX_DURATION_MS {
                return Err(format!(
                    "track[{}].sourceNotes[{}] durationMs {} exceeds max {}",
                    idx, n_idx, note.duration_ms, MAX_INBOX_DURATION_MS
                ));
            }
        }
    }

    Ok(())
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// Normalizes an external `meta.songId` into a safe ASCII song ID.
/// Valid ASCII IDs are preserved verbatim; non-ASCII / space-containing IDs are mapped
/// deterministically to `song_<prefix>_<hash16>` so sibling arrangements still group together.
pub fn normalize_external_song_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if validate_song_id(trimmed).is_ok() {
        return Some(trimmed.to_string());
    }
    let mut ascii_prefix = String::new();
    let mut prev_sep = false;
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() {
            ascii_prefix.push(ch.to_ascii_lowercase());
            prev_sep = false;
        } else if (ch == '_' || ch == '-' || ch.is_whitespace())
            && !ascii_prefix.is_empty()
            && !prev_sep
        {
            ascii_prefix.push('_');
            prev_sep = true;
        }
        if ascii_prefix.len() >= 24 {
            break;
        }
    }
    let cleaned_prefix = ascii_prefix.trim_matches(['_', '-']);
    let hash = fnv1a_64(trimmed.as_bytes());
    let candidate = if cleaned_prefix.is_empty() {
        format!("song_{:016x}", hash)
    } else {
        format!("song_{}_{:016x}", cleaned_prefix, hash)
    };
    Some(candidate)
}

fn is_ignored_inbox_filename(file_name: &str) -> bool {
    if file_name.starts_with('.') {
        return true;
    }
    let lower = file_name.to_ascii_lowercase();
    lower.ends_with(".tmp") || lower.ends_with(".part")
}

fn is_file_mtime_stable(meta: &fs::Metadata, stability_window: Duration) -> bool {
    if stability_window.is_zero() {
        return true;
    }
    let Ok(modified) = meta.modified() else {
        return false;
    };
    match SystemTime::now().duration_since(modified) {
        Ok(age) => age >= stability_window,
        Err(_) => false,
    }
}

fn read_bounded_bytes(path: &Path, max_bytes: u64) -> std::io::Result<Option<Vec<u8>>> {
    let file = fs::File::open(path)?;
    let mut buf = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)?;
    if (buf.len() as u64) > max_bytes {
        return Ok(None);
    }
    Ok(Some(buf))
}

fn parse_and_prepare_inbox_project(bytes: &[u8], stem: &str) -> Result<SkyDuetProject, String> {
    let raw = std::str::from_utf8(bytes).map_err(|e| format!("invalid UTF-8: {}", e))?;
    let mut project = serde_json::from_str::<SkyDuetProject>(raw)
        .map_err(|e| format!("JSON parse error: {}", e))?;
    validate_skyduet_project(&project)?;

    // Preserve original Chinese title/songTitle/arrangementLabel while ensuring safe lengths.
    if project.meta.title.trim().is_empty() {
        project.meta.title =
            normalize_project_title(stem).unwrap_or_else(|_| "Untitled".to_string());
    } else {
        project.meta.title =
            normalize_project_title(&project.meta.title).map_err(|e| e.to_string())?;
    }

    if let Some(ref raw_song_title) = project.meta.song_title {
        project.meta.song_title = normalize_optional_label(
            Some(raw_song_title.as_str()),
            MAX_PROJECT_TITLE_CHARS,
            "songTitle",
        )
        .map_err(|e| e.to_string())?;
    }

    if let Some(ref raw_label) = project.meta.arrangement_label {
        project.meta.arrangement_label = normalize_optional_label(
            Some(raw_label.as_str()),
            MAX_ARRANGEMENT_LABEL_CHARS,
            "arrangementLabel",
        )
        .map_err(|e| e.to_string())?;
    }

    if let Some(ref raw_song_id) = project.meta.song_id {
        project.meta.song_id = normalize_external_song_id(raw_song_id);
    }

    Ok(project)
}

fn move_inbox_file_to_failed(
    inbox_dir: &Path,
    src: &Path,
    reason: &str,
) -> std::io::Result<String> {
    let failed_dir = inbox_dir.join("failed");
    fs::create_dir_all(&failed_dir)?;

    let orig_name = src
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("corrupted.skyduet");

    let mut dst_name = orig_name.to_string();
    let mut dst_path = failed_dir.join(&dst_name);
    if dst_path.exists() {
        let stem = Path::new(orig_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("corrupted");
        let ext = Path::new(orig_name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("skyduet");
        let seq = FAILED_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        dst_name = format!("{}_{}_{}.{}", stem, now_epoch_ms(), seq, ext);
        dst_path = failed_dir.join(&dst_name);
    }

    fs::rename(src, &dst_path)?;

    let err_path = failed_dir.join(format!("{}.error.txt", dst_name));
    let err_content = format!(
        "Timestamp: {}\nFile: {}\nError: {}\n",
        format_utc_timestamp(now_epoch_ms()),
        orig_name,
        reason
    );
    let _ = write_file_atomic(&err_path, err_content.as_bytes());
    Ok(dst_name)
}

/// Independent 8-key percussion pad labels and GM drum mapping profile per drum instrument.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DrumInstrumentProfile {
    pub instrument_id: String,
    pub pad_labels: [String; 8],
    pub gm_drum_map: BTreeMap<u8, u8>,
}

pub fn default_drum_pad_labels() -> [String; 8] {
    [
        "底鼓",
        "军鼓",
        "鼓边/拍手",
        "低通鼓",
        "闭镲",
        "开镲/吊镲",
        "中通鼓",
        "高通鼓",
    ]
    .map(String::from)
}

pub fn default_drum_pad_labels_for_instrument(instrument_id: &str) -> [String; 8] {
    match canonicalize_drum_id(instrument_id) {
        "drum_standard" => [
            "底鼓",
            "中通鼓",
            "高通鼓",
            "军鼓/边击",
            "高音敲击",
            "闭踩镲",
            "开镲/碎镲",
            "铃声重镲",
        ]
        .map(String::from),
        _ => default_drum_pad_labels(),
    }
}

pub fn default_drum_profile(instrument_id: &str) -> DrumInstrumentProfile {
    let canonical = canonicalize_drum_id(instrument_id);
    DrumInstrumentProfile {
        instrument_id: instrument_id.to_string(),
        pad_labels: default_drum_pad_labels_for_instrument(canonical),
        gm_drum_map: default_gm_drum_map_for_instrument(canonical),
    }
}

fn legacy_generic_drum_profile(instrument_id: &str) -> DrumInstrumentProfile {
    DrumInstrumentProfile {
        instrument_id: instrument_id.to_string(),
        pad_labels: default_drum_pad_labels(),
        gm_drum_map: default_gm_drum_map(),
    }
}

fn canonicalize_drum_id(id: &str) -> &str {
    let trimmed = id.trim();
    InstrumentRegistry::legacy_alias(trimmed).unwrap_or(trimmed)
}

/// Thread-safe store for per-drum 8-key mapping profiles (`data_dir/drum_profiles.json`).
pub struct DrumProfileStore {
    file_path: PathBuf,
    lock: Mutex<()>,
}

impl DrumProfileStore {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        let dir = data_dir.into();
        let _ = fs::create_dir_all(&dir);
        Self {
            file_path: dir.join("drum_profiles.json"),
            lock: Mutex::new(()),
        }
    }

    fn seeded_defaults() -> BTreeMap<String, DrumInstrumentProfile> {
        let mut map = BTreeMap::new();
        for id in ["drum_prophecy", "drum_standard", "drum_fortune", "cymbals"] {
            map.insert(id.to_string(), default_drum_profile(id));
        }
        map
    }

    fn read_map_unlocked(&self) -> BTreeMap<String, DrumInstrumentProfile> {
        let mut map = Self::seeded_defaults();
        if let Ok(raw) = fs::read_to_string(&self.file_path) {
            if let Ok(saved) = serde_json::from_str::<BTreeMap<String, DrumInstrumentProfile>>(&raw)
            {
                let mut canonical_from_disk: BTreeMap<String, DrumInstrumentProfile> =
                    BTreeMap::new();
                let mut legacy_entries: Vec<(String, DrumInstrumentProfile)> = Vec::new();

                for (k, mut v) in saved {
                    let trimmed_k = k.trim();
                    let canonical = canonicalize_drum_id(trimmed_k).to_string();
                    if canonical.is_empty() {
                        continue;
                    }
                    v.instrument_id = canonical.clone();
                    // Treat any non-exact key (legacy alias OR whitespace-padded key like
                    // `"drum_fortune "`) as a fallback entry so it can never shadow the exact
                    // canonical key in BTreeMap iteration order.
                    if canonical != k {
                        legacy_entries.push((canonical, v));
                    } else {
                        // Smoothly upgrade an untouched old generic `drum_standard` profile saved
                        // before calibration, while preserving any user-customized mapping (NG-6).
                        if canonical == "drum_standard"
                            && v == legacy_generic_drum_profile("drum_standard")
                        {
                            continue;
                        }
                        canonical_from_disk.insert(canonical.clone(), v.clone());
                        map.insert(canonical, v);
                    }
                }

                for (canonical, legacy_profile) in legacy_entries {
                    let default_for_canonical = default_drum_profile(&canonical);
                    let canonical_is_customized = canonical_from_disk
                        .get(&canonical)
                        .is_some_and(|existing| *existing != default_for_canonical);
                    if !canonical_is_customized
                        && (!canonical_from_disk.contains_key(&canonical)
                            || legacy_profile != default_for_canonical)
                    {
                        map.insert(canonical, legacy_profile);
                    }
                }
            }
        }
        map
    }

    pub fn load_profiles(&self) -> Result<BTreeMap<String, DrumInstrumentProfile>, PlatformError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        Ok(self.read_map_unlocked())
    }

    pub fn save_profile(
        &self,
        mut profile: DrumInstrumentProfile,
    ) -> Result<BTreeMap<String, DrumInstrumentProfile>, PlatformError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        let canonical_id = canonicalize_drum_id(&profile.instrument_id).to_string();
        if canonical_id.is_empty() {
            return Err(PlatformError::Storage(
                "drum profile instrumentId cannot be empty".to_string(),
            ));
        }
        profile.instrument_id = canonical_id.clone();
        // Clamp all mapped key indices to 0..=7
        for pad in profile.gm_drum_map.values_mut() {
            *pad = (*pad).min(7);
        }

        let mut map = self.read_map_unlocked();
        map.insert(canonical_id, profile);

        let json = serde_json::to_string_pretty(&map)?;
        write_file_atomic(&self.file_path, json.as_bytes())?;
        Ok(map)
    }
}

fn default_true() -> bool {
    true
}

/// User-defined quiet recording / key calibration spot in Sky realms.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CustomRealmSpot {
    #[serde(default)]
    pub id: String,
    pub key_index: u8,
    pub key_name: String,
    pub location: String,
    pub quietness: String,
    pub tip: String,
    #[serde(default = "default_true")]
    pub is_custom: bool,
}

/// Thread-safe store for custom Sky realm spots (`data_dir/realm_spots.json`).
pub struct RealmSpotStore {
    file_path: PathBuf,
    lock: Mutex<()>,
}

impl RealmSpotStore {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        let dir = data_dir.into();
        let _ = fs::create_dir_all(&dir);
        Self {
            file_path: dir.join("realm_spots.json"),
            lock: Mutex::new(()),
        }
    }

    pub fn load_spots(&self) -> Result<Vec<CustomRealmSpot>, PlatformError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        if !self.file_path.exists() {
            return Ok(Vec::new());
        }
        let raw = fs::read_to_string(&self.file_path)?;
        let spots = serde_json::from_str::<Vec<CustomRealmSpot>>(&raw)?;
        Ok(spots)
    }

    pub fn save_spots(
        &self,
        mut spots: Vec<CustomRealmSpot>,
    ) -> Result<Vec<CustomRealmSpot>, PlatformError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        let base_ts = now_epoch_ms();
        for (idx, spot) in spots.iter_mut().enumerate() {
            spot.key_index %= 12;
            spot.is_custom = true;
            if spot.id.trim().is_empty() {
                spot.id = format!("spot_{}_{}", base_ts, idx);
            }
        }
        let json = serde_json::to_string_pretty(&spots)?;
        write_file_atomic(&self.file_path, json.as_bytes())?;
        Ok(spots)
    }
}

pub const MAX_ICON_BYTES: usize = 2 * 1024 * 1024;
const ALLOWED_ICON_EXTS: [&str; 5] = ["png", "webp", "jpg", "jpeg", "svg"];

fn validate_instrument_id(instrument_id: &str) -> Result<&str, String> {
    if instrument_id.is_empty()
        || !instrument_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(format!(
            "非法的乐器标识 '{}': 仅允许字母、数字、下划线和连字符",
            instrument_id
        ));
    }
    Ok(instrument_id)
}

fn normalize_icon_ext(ext: &str) -> Result<(String, &'static str), String> {
    let cleaned = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    let mime = match cleaned.as_str() {
        "png" => "image/png",
        "webp" => "image/webp",
        "jpg" | "jpeg" => "image/jpeg",
        "svg" => "image/svg+xml",
        _ => {
            return Err(format!(
                "不支持的图标格式 '{}': 仅支持 png、webp、jpg、jpeg、svg",
                ext
            ));
        }
    };
    Ok((cleaned, mime))
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn read_icon_bytes_with_retry(path: &std::path::Path) -> std::io::Result<Vec<u8>> {
    use std::io::Read;

    const MAX_RETRIES: usize = 3;
    const RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(25);
    let max_read = (MAX_ICON_BYTES + 1) as u64;

    let mut attempt = 0usize;
    loop {
        let res = (|| -> std::io::Result<Vec<u8>> {
            let file = fs::File::open(path)?;
            let mut buf = Vec::new();
            file.take(max_read).read_to_end(&mut buf)?;
            Ok(buf)
        })();
        match res {
            Ok(bytes) => return Ok(bytes),
            Err(_) if attempt < MAX_RETRIES => {
                attempt += 1;
                std::thread::sleep(RETRY_DELAY);
            }
            Err(err) => return Err(err),
        }
    }
}

/// Validated icon file loaded from a user-selected local path (never exposes full path to frontend).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedIconFile {
    pub file_name: String,
    pub ext: String,
    pub mime: &'static str,
    pub bytes: Vec<u8>,
    pub data_url: String,
}

/// Thread-safe local store for user-uploaded custom instrument icons (`data_dir/instrument_icons/`).
pub struct InstrumentIconStore {
    icons_dir: PathBuf,
    lock: Mutex<()>,
}

impl InstrumentIconStore {
    pub fn validate_id(instrument_id: &str) -> Result<&str, String> {
        validate_instrument_id(instrument_id)
    }

    pub fn read_validated_icon_file(path: &std::path::Path) -> Result<ValidatedIconFile, String> {
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.trim().is_empty())
            .ok_or_else(|| "无法识别所选图标文件名".to_string())?
            .to_string();
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .filter(|e| !e.trim().is_empty())
            .ok_or_else(|| format!("图标文件名 '{}' 缺少有效扩展名", file_name))?;
        let (norm_ext, mime) = normalize_icon_ext(ext)?;
        let meta = fs::metadata(path).map_err(|e| format!("读取图标文件信息失败: {}", e))?;
        if !meta.is_file() {
            return Err("所选图标路径不是有效文件".to_string());
        }
        if meta.len() == 0 {
            return Err("图标文件内容为空".to_string());
        }
        if meta.len() > MAX_ICON_BYTES as u64 {
            return Err(format!(
                "图标文件超出 2 MB 限制（当前 {} 字节）",
                meta.len()
            ));
        }
        let bytes =
            read_icon_bytes_with_retry(path).map_err(|e| format!("读取图标文件失败: {}", e))?;
        if bytes.is_empty() {
            return Err("图标文件内容为空".to_string());
        }
        if bytes.len() > MAX_ICON_BYTES {
            return Err(format!(
                "图标文件超出 2 MB 限制（当前 {} 字节）",
                bytes.len()
            ));
        }
        let data_url = format!("data:{};base64,{}", mime, encode_base64(&bytes));
        Ok(ValidatedIconFile {
            file_name,
            ext: norm_ext,
            mime,
            bytes,
            data_url,
        })
    }

    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        let icons_dir = data_dir.into().join("instrument_icons");
        let _ = fs::create_dir_all(&icons_dir);
        Self {
            icons_dir,
            lock: Mutex::new(()),
        }
    }

    pub fn icons_dir(&self) -> &PathBuf {
        &self.icons_dir
    }

    fn remove_existing_variants_unlocked(
        &self,
        instrument_id: &str,
        keep_ext: Option<&str>,
    ) -> Result<(), String> {
        for ext in ALLOWED_ICON_EXTS {
            if keep_ext == Some(ext) {
                continue;
            }
            let candidate = self.icons_dir.join(format!("{}.{}", instrument_id, ext));
            if candidate.exists() {
                fs::remove_file(&candidate).map_err(|e| {
                    format!("删除旧自定义图标失败 ({}): {}", candidate.display(), e)
                })?;
            }
        }
        Ok(())
    }

    pub fn save_icon(
        &self,
        instrument_id: &str,
        ext: &str,
        bytes: &[u8],
    ) -> Result<String, String> {
        let id = validate_instrument_id(instrument_id)?;
        let (norm_ext, mime) = normalize_icon_ext(ext)?;
        if bytes.is_empty() {
            return Err("图标文件内容为空".to_string());
        }
        if bytes.len() > MAX_ICON_BYTES {
            return Err(format!(
                "图标文件超出 2 MB 限制（当前 {} 字节）",
                bytes.len()
            ));
        }

        let _guard = self.lock.lock().map_err(|e| e.to_string())?;
        fs::create_dir_all(&self.icons_dir)
            .map_err(|e| format!("创建自定义图标目录失败: {}", e))?;

        let target = self.icons_dir.join(format!("{}.{}", id, norm_ext));
        write_file_atomic(&target, bytes).map_err(|e| format!("保存自定义图标失败: {}", e))?;
        self.remove_existing_variants_unlocked(id, Some(norm_ext.as_str()))?;

        Ok(format!("data:{};base64,{}", mime, encode_base64(bytes)))
    }

    pub fn remove_icon(&self, instrument_id: &str) -> Result<(), String> {
        let id = validate_instrument_id(instrument_id)?;
        let _guard = self.lock.lock().map_err(|e| e.to_string())?;
        if !self.icons_dir.exists() {
            return Ok(());
        }
        self.remove_existing_variants_unlocked(id, None)
    }

    pub fn list_icon_data_urls(&self) -> Result<BTreeMap<String, String>, String> {
        let _guard = self.lock.lock().map_err(|e| e.to_string())?;
        let mut result = BTreeMap::new();
        if !self.icons_dir.exists() {
            return Ok(result);
        }

        let entries =
            fs::read_dir(&self.icons_dir).map_err(|e| format!("读取自定义图标目录失败: {}", e))?;
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
                continue;
            };
            if validate_instrument_id(stem).is_err() {
                continue;
            }
            let Ok((_, mime)) = normalize_icon_ext(ext) else {
                continue;
            };
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if meta.len() == 0 || meta.len() > MAX_ICON_BYTES as u64 {
                continue;
            }
            let Ok(bytes) = read_icon_bytes_with_retry(&path) else {
                continue;
            };
            if bytes.is_empty() || bytes.len() > MAX_ICON_BYTES {
                continue;
            }
            result.insert(
                stem.to_string(),
                format!("data:{};base64,{}", mime, encode_base64(&bytes)),
            );
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use skyduet_core::model::{
        AccidentalPolicy, DuetClip, ProjectMeta, SkyDuetProject, TuningConfig, SCHEMA_VERSION,
    };

    fn unique_tmp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("skyduet_storage_test_{}_{}", name, now_epoch_ms()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn make_sample_project(title: &str) -> SkyDuetProject {
        SkyDuetProject {
            schema_version: SCHEMA_VERSION.to_string(),
            meta: ProjectMeta {
                title: title.to_string(),
                source_type: "midi".to_string(),
                bpm: 120.0,
                duration_ms: 42_000,
                song_id: None,
                song_title: None,
                artist: None,
                arrangement_label: None,
            },
            tuning: TuningConfig {
                target_key: 5,
                accidental_policy: AccidentalPolicy::NearestDiatonic,
            },
            duet_clip: DuetClip::default_for_duration(42_000),
            tracks: Vec::new(),
        }
    }

    #[test]
    fn test_app_logger_writes_reads_and_rotates() {
        let dir = unique_tmp_dir("logger");
        let logger = AppLogger::with_max_bytes(&dir, 1024);

        for i in 0..30 {
            logger.info(&format!(
                "structured log entry #{:02} padding-payload-0123456789abcdef",
                i
            ));
        }

        assert!(logger.log_path().exists());
        assert!(
            logger.old_log_path().exists(),
            "log should have rotated to skyduet.log.old"
        );

        let recent = logger.read_recent_lines(5);
        assert_eq!(recent.len(), 5);
        assert!(recent.last().unwrap().contains("[INFO]"));
        assert!(recent.last().unwrap().contains("#29"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_project_store_crud_favorites_and_export() {
        let dir = unique_tmp_dir("projects");
        let store = ProjectStore::new(&dir);

        let p1 = make_sample_project("Song Alpha");
        let p2 = make_sample_project("Song Beta");

        let m1 = store.save_project(Some("song_a"), &p1, "F").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let m2 = store.save_project(Some("song_b"), &p2, "C").unwrap();

        let listed = store.list_projects().unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, m2.id); // newer first
        assert_eq!(listed[1].id, m1.id);

        // Favorite older project -> must sort to top
        let fav_list = store.toggle_favorite("song_a").unwrap();
        assert_eq!(fav_list[0].id, "song_a");
        assert!(fav_list[0].favorite);

        // Saving updated song_a preserves favorite flag
        let m1_updated = store.save_project(Some("song_a"), &p1, "G").unwrap();
        assert!(m1_updated.favorite);
        assert_eq!(m1_updated.best_key_name, "G");

        let loaded = store.load_project("song_a").unwrap();
        assert_eq!(loaded.meta.title, "Song Alpha");

        let exported = store.export_project_json(&loaded).unwrap();
        assert!(exported.contains("\"Song Alpha\""));

        let after_del = store.delete_project("song_a").unwrap();
        assert_eq!(after_del.len(), 1);
        assert_eq!(after_del[0].id, "song_b");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_project_store_project_file_path_validation_and_lookup() {
        let dir = unique_tmp_dir("project_path");
        let store = ProjectStore::new(&dir);

        assert!(store.project_file_path("nonexistent").is_none());
        assert!(store.project_file_path("").is_none());
        assert!(store.project_file_path("///...!!!").is_none());

        let p1 = make_sample_project("Path Test Song");
        store.save_project(Some("path_song_1"), &p1, "C").unwrap();

        let resolved = store
            .project_file_path("path_song_1")
            .expect("saved project file path should resolve");
        assert!(resolved.is_absolute());
        assert!(resolved.is_file());
        assert_eq!(
            resolved.file_name().and_then(|n| n.to_str()),
            Some("path_song_1.skyduet")
        );

        // Strict project_id validation rejects traversal instead of silently stripping '../'
        assert!(store.project_file_path("../path_song_1").is_none());
        assert!(store.project_file_path("..\\path_song_1").is_none());
        assert!(store.project_file_path("dir/path_song_1").is_none());
        assert!(store.project_file_path("path_song_1\0").is_none());

        store.delete_project("path_song_1").unwrap();
        assert!(store.project_file_path("path_song_1").is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_project_store_strict_project_id_validation_across_all_methods() {
        let dir = unique_tmp_dir("project_id_strict");
        let store = ProjectStore::new(&dir);

        let p1 = make_sample_project("Legit Song");
        let saved = store.save_project(Some("legit_song-01"), &p1, "C").unwrap();
        assert_eq!(saved.id, "legit_song-01");

        let invalid_ids = [
            "",
            "   ",
            "../legit_song-01",
            "..\\legit_song-01",
            "sub/legit_song-01",
            "sub\\legit_song-01",
            "legit_song-01\0",
            "..",
            ".",
            "song.skyduet",
            "song name",
        ];

        for bad in invalid_ids {
            assert!(
                store.save_project(Some(bad), &p1, "C").is_err(),
                "save_project must reject invalid project_id {:?}",
                bad
            );
            assert!(
                store.load_project(bad).is_err(),
                "load_project must reject invalid project_id {:?}",
                bad
            );
            assert!(
                store.delete_project(bad).is_err(),
                "delete_project must reject invalid project_id {:?}",
                bad
            );
            assert!(
                store.toggle_favorite(bad).is_err(),
                "toggle_favorite must reject invalid project_id {:?}",
                bad
            );
            assert!(
                store.rename_project(bad, "Renamed").is_err(),
                "rename_project must reject invalid project_id {:?}",
                bad
            );
            assert!(
                store.project_file_path(bad).is_none(),
                "project_file_path must return None for invalid project_id {:?}",
                bad
            );
        }

        // Legitimate project must remain completely intact after all rejected attempts
        assert_eq!(
            store.load_project("legit_song-01").unwrap().meta.title,
            "Legit Song"
        );
        assert_eq!(store.list_projects().unwrap().len(), 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_write_file_atomic_creates_overwrites_and_leaves_no_stray_temp_files() {
        let dir = unique_tmp_dir("atomic_write");
        let target = dir.join("nested").join("config.json");

        // 1. Create with automatic parent dir creation
        write_file_atomic(&target, br#"{"v":1}"#).expect("initial atomic write");
        assert_eq!(fs::read_to_string(&target).unwrap(), r#"{"v":1}"#);

        // 2. Overwrite existing file cleanly
        write_file_atomic(&target, br#"{"v":2,"ok":true}"#).expect("overwrite atomic write");
        assert_eq!(fs::read_to_string(&target).unwrap(), r#"{"v":2,"ok":true}"#);

        // 3. Error case: target is a directory -> must fail AND clean up temp file
        let blocked = dir.join("nested").join("blocked_dir");
        fs::create_dir_all(&blocked).unwrap();
        assert!(write_file_atomic(&blocked, b"should fail").is_err());

        // Verify zero stray `.tmp` files remain in parent directory
        let tmp_files: Vec<_> = fs::read_dir(dir.join("nested"))
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("tmp"))
            .collect();
        assert!(
            tmp_files.is_empty(),
            "no stray .tmp files should remain, found {:?}",
            tmp_files
        );

        // 4. Bare filename & relative path parent resolution + actual relative-path write
        assert_eq!(
            atomic_parent_dir(Path::new("settings.json")),
            Path::new(".")
        );
        assert_eq!(
            atomic_parent_dir(Path::new("sub/settings.json")),
            Path::new("sub")
        );
        if let Ok(cwd) = std::env::current_dir() {
            let prefix_of = |p: &Path| {
                p.components().next().and_then(|c| match c {
                    std::path::Component::Prefix(pref) => Some(pref.as_os_str().to_os_string()),
                    _ => None,
                })
            };
            // On Windows CI, cwd (e.g. D:\a\...) and temp_dir (C:\Users\...) may reside on
            // different drives where a relative `..` path cannot cross drive letters.
            if prefix_of(&cwd) == prefix_of(&target) {
                let depth = cwd
                    .components()
                    .filter(|c| matches!(c, std::path::Component::Normal(_)))
                    .count();
                let mut rel_target = PathBuf::new();
                for _ in 0..depth {
                    rel_target.push("..");
                }
                for comp in target.components() {
                    if let std::path::Component::Normal(part) = comp {
                        rel_target.push(part);
                    }
                }
                if !rel_target.is_absolute() {
                    write_file_atomic(&rel_target, br#"{"v":3,"rel":true}"#)
                        .expect("relative path atomic write");
                    assert_eq!(
                        fs::read_to_string(&target).unwrap(),
                        r#"{"v":3,"rel":true}"#
                    );
                }
            }
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_project_store_rename_persists_across_restart_and_preserves_tracks_and_favorite() {
        use skyduet_core::model::{
            MappingMode, SourceKind, SourceNote, Track, TrackMapping, TrackRole,
        };

        let dir = unique_tmp_dir("project_rename_persist");
        let store = ProjectStore::new(&dir);

        let mut p1 = make_sample_project("Original Song Title");
        p1.tracks.push(Track {
            id: "track_1".to_string(),
            name: "Main Piano".to_string(),
            source_kind: SourceKind::Pitched,
            role: TrackRole::Melody,
            record_order: 1,
            is_anchor_track: true,
            muted: false,
            mapping: TrackMapping {
                mode: MappingMode::Melody15Key,
                target_instrument_id: "piano_standard".to_string(),
                octave_shift: 0,
                lock_octave_shift: false,
                drum_simplify_level: None,
                drum_map: None,
                melody_to_drum_strategy: None,
            },
            source_notes: vec![
                SourceNote {
                    time_ms: 100,
                    duration_ms: 400,
                    midi: Some(60),
                    gm_drum: None,
                    velocity: 96,
                },
                SourceNote {
                    time_ms: 600,
                    duration_ms: 350,
                    midi: Some(64),
                    gm_drum: None,
                    velocity: 100,
                },
            ],
        });

        let saved_meta = store.save_project(Some("song_rename_1"), &p1, "F").unwrap();
        store.toggle_favorite(&saved_meta.id).unwrap();

        let (renamed_proj, updated_meta, listed) = store
            .rename_project("song_rename_1", "  光遇合奏\n星光版\t  ")
            .expect("rename should succeed");

        assert_eq!(renamed_proj.meta.title, "光遇合奏 星光版");
        assert_eq!(updated_meta.id, "song_rename_1");
        assert_eq!(updated_meta.title, "光遇合奏 星光版");
        assert!(updated_meta.favorite, "favorite flag must be preserved");
        assert_eq!(updated_meta.best_key_name, "F");
        assert_eq!(renamed_proj.tracks, p1.tracks);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].title, "光遇合奏 星光版");
        assert!(listed[0].favorite);

        // Restart survival: open a brand-new ProjectStore pointing to the same data_dir
        let restarted_store = ProjectStore::new(&dir);
        let reloaded_list = restarted_store.list_projects().unwrap();
        assert_eq!(reloaded_list.len(), 1);
        assert_eq!(reloaded_list[0].id, "song_rename_1");
        assert_eq!(reloaded_list[0].title, "光遇合奏 星光版");
        assert!(reloaded_list[0].favorite);

        let reloaded_proj = restarted_store.load_project("song_rename_1").unwrap();
        assert_eq!(reloaded_proj.meta.title, "光遇合奏 星光版");
        assert_eq!(reloaded_proj.tracks, p1.tracks);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_project_store_rename_validation_and_security_guards() {
        let dir = unique_tmp_dir("project_rename_guards");
        let store = ProjectStore::new(&dir);

        let p1 = make_sample_project("Protected Title");
        store.save_project(Some("song_guard"), &p1, "C").unwrap();

        // Empty and whitespace/control-only titles must be rejected
        assert!(store.rename_project("song_guard", "").is_err());
        assert!(store.rename_project("song_guard", "   \t\r\n  ").is_err());

        // Overlong title (> MAX_PROJECT_TITLE_CHARS) must be rejected; exact limit accepted
        let too_long = "乐".repeat(MAX_PROJECT_TITLE_CHARS + 1);
        assert!(store.rename_project("song_guard", &too_long).is_err());

        let exact_limit = "乐".repeat(MAX_PROJECT_TITLE_CHARS);
        let (renamed_exact, meta_exact, _) = store
            .rename_project("song_guard", &exact_limit)
            .expect("exact MAX_PROJECT_TITLE_CHARS Unicode title should succeed");
        assert_eq!(renamed_exact.meta.title, exact_limit);
        assert_eq!(meta_exact.title, exact_limit);

        // Path-traversal and invalid project_id must be rejected without modifying song_guard
        assert!(store.rename_project("../song_guard", "Hacked").is_err());
        assert!(store.rename_project("..\\song_guard", "Hacked").is_err());
        assert!(store.rename_project("dir/song_guard", "Hacked").is_err());
        assert!(store.rename_project("", "Hacked").is_err());
        assert!(store.rename_project("///...!!!", "Hacked").is_err());

        // Non-existent project_id must be rejected
        assert!(store
            .rename_project("nonexistent_id", "Valid Name")
            .is_err());

        // Verify disk state remained at exact_limit and was not touched by failed attempts
        let after = store.load_project("song_guard").unwrap();
        assert_eq!(after.meta.title, exact_limit);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_project_store_rename_rebuilds_missing_index_entry() {
        let dir = unique_tmp_dir("project_rename_rebuild_index");
        let store = ProjectStore::new(&dir);

        let p1 = make_sample_project("Orphan Song");
        store.save_project(Some("orphan_1"), &p1, "F").unwrap();
        // Simulate missing index.json on disk
        let _ = fs::remove_file(store.index_path());

        let (proj, meta, list) = store
            .rename_project("orphan_1", "Recovered Title")
            .expect("rename should rebuild missing index entry");
        assert_eq!(proj.meta.title, "Recovered Title");
        assert_eq!(meta.id, "orphan_1");
        assert_eq!(meta.title, "Recovered Title");
        assert_eq!(meta.best_key_name, "F");
        assert!(!meta.favorite);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "Recovered Title");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_drum_profile_store_defaults_and_persistence() {
        let dir = unique_tmp_dir("drums");
        let store = DrumProfileStore::new(&dir);

        let initial = store.load_profiles().unwrap();
        assert!(initial.contains_key("drum_prophecy"));
        assert!(initial.contains_key("drum_standard"));
        assert!(initial.contains_key("drum_fortune"));
        assert!(initial.contains_key("cymbals"));
        assert!(
            !initial.contains_key("drum_large"),
            "legacy alias drum_large must not be seeded as a separate profile"
        );

        let mut custom = initial.get("drum_prophecy").unwrap().clone();
        custom.pad_labels[0] = "超重底鼓".to_string();
        custom.gm_drum_map.insert(36, 2);

        let updated = store.save_profile(custom).unwrap();
        assert_eq!(updated["drum_prophecy"].pad_labels[0], "超重底鼓");
        assert_eq!(updated["drum_prophecy"].gm_drum_map.get(&36), Some(&2));

        // Reload fresh instance from disk
        let store2 = DrumProfileStore::new(&dir);
        let reloaded = store2.load_profiles().unwrap();
        assert_eq!(reloaded["drum_prophecy"].pad_labels[0], "超重底鼓");
        assert!(!reloaded.contains_key("drum_large"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_drum_profile_store_migrates_legacy_drum_large_to_drum_fortune() {
        // Case 1: Legacy disk JSON has default drum_fortune + customized drum_large ->
        // must preserve user's custom drum_large mapping under drum_fortune!
        let dir1 = unique_tmp_dir("drums_migrate_legacy_custom");
        fs::create_dir_all(&dir1).unwrap();
        let mut legacy_custom = default_drum_profile("drum_large");
        legacy_custom.pad_labels[0] = "旧版大鼓自定义".to_string();
        legacy_custom.gm_drum_map.insert(36, 5);
        let mut legacy_disk = BTreeMap::new();
        legacy_disk.insert(
            "drum_fortune".to_string(),
            default_drum_profile("drum_fortune"),
        );
        legacy_disk.insert("drum_large".to_string(), legacy_custom.clone());
        fs::write(
            dir1.join("drum_profiles.json"),
            serde_json::to_string_pretty(&legacy_disk).unwrap(),
        )
        .unwrap();

        let store1 = DrumProfileStore::new(&dir1);
        let loaded1 = store1.load_profiles().unwrap();
        assert!(!loaded1.contains_key("drum_large"));
        assert_eq!(loaded1["drum_fortune"].instrument_id, "drum_fortune");
        assert_eq!(loaded1["drum_fortune"].pad_labels[0], "旧版大鼓自定义");
        assert_eq!(loaded1["drum_fortune"].gm_drum_map.get(&36), Some(&5));

        // Saving via legacy alias `drum_large` normalizes to `drum_fortune` and never persists `drum_large`
        let mut save_via_alias = default_drum_profile("drum_large");
        save_via_alias.pad_labels[1] = "幸运军鼓".to_string();
        let after_save = store1.save_profile(save_via_alias).unwrap();
        assert!(!after_save.contains_key("drum_large"));
        assert_eq!(after_save["drum_fortune"].pad_labels[1], "幸运军鼓");
        let raw_on_disk = fs::read_to_string(dir1.join("drum_profiles.json")).unwrap();
        assert!(
            !raw_on_disk.contains("drum_large"),
            "drum_profiles.json must not persist stale drum_large key"
        );

        // Case 2: Both drum_fortune (customized) and drum_large (customized) exist ->
        // canonical drum_fortune wins and stale drum_large is dropped
        let dir2 = unique_tmp_dir("drums_migrate_canonical_wins");
        fs::create_dir_all(&dir2).unwrap();
        let mut fortune_custom = default_drum_profile("drum_fortune");
        fortune_custom.pad_labels[0] = "新版幸运鼓".to_string();
        let mut disk2 = BTreeMap::new();
        disk2.insert("drum_fortune".to_string(), fortune_custom);
        disk2.insert("drum_large".to_string(), legacy_custom);
        fs::write(
            dir2.join("drum_profiles.json"),
            serde_json::to_string_pretty(&disk2).unwrap(),
        )
        .unwrap();

        let store2 = DrumProfileStore::new(&dir2);
        let loaded2 = store2.load_profiles().unwrap();
        assert!(!loaded2.contains_key("drum_large"));
        assert_eq!(loaded2["drum_fortune"].pad_labels[0], "新版幸运鼓");

        let _ = fs::remove_dir_all(&dir1);
        let _ = fs::remove_dir_all(&dir2);
    }

    #[test]
    fn test_realm_spot_store_roundtrip() {
        let dir = unique_tmp_dir("spots");
        let store = RealmSpotStore::new(&dir);

        assert!(store.load_spots().unwrap().is_empty());

        let spots = vec![CustomRealmSpot {
            id: String::new(),
            key_index: 5,
            key_name: "F".to_string(),
            location: "晨岛神庙秘密小角落".to_string(),
            quietness: "高".to_string(),
            tip: "实测零路人".to_string(),
            is_custom: true,
        }];

        let saved = store.save_spots(spots).unwrap();
        assert_eq!(saved.len(), 1);
        assert!(!saved[0].id.is_empty());

        let reloaded = store.load_spots().unwrap();
        assert_eq!(reloaded.len(), 1);
        assert_eq!(reloaded[0].location, "晨岛神庙秘密小角落");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_encode_base64_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
        assert_eq!(encode_base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn test_instrument_icon_store_crud_overwrite_and_security_guards() {
        let dir = unique_tmp_dir("instrument_icons");
        let store = InstrumentIconStore::new(&dir);

        assert!(store.list_icon_data_urls().unwrap().is_empty());

        // 1. Save PNG icon
        let png_bytes = b"\x89PNG\r\n\x1a\nfake-png-payload";
        let url_png = store
            .save_icon("piano_standard", "PNG", png_bytes)
            .expect("save png icon");
        assert!(url_png.starts_with("data:image/png;base64,"));
        assert!(store.icons_dir().join("piano_standard.png").is_file());

        // 2. Overwrite same instrument with WebP -> old .png must be cleaned up
        let webp_bytes = b"RIFF\x10\x00\x00\x00WEBPfake-webp";
        let url_webp = store
            .save_icon("piano_standard", ".webp", webp_bytes)
            .expect("overwrite with webp");
        assert!(url_webp.starts_with("data:image/webp;base64,"));
        assert!(!store.icons_dir().join("piano_standard.png").exists());
        assert!(store.icons_dir().join("piano_standard.webp").is_file());

        // 3. Save SVG icon for another custom instrument & plant ignored junk files
        let svg_bytes = b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>";
        let url_svg = store
            .save_icon("custom_harp-01", "svg", svg_bytes)
            .expect("save svg icon");
        assert!(url_svg.starts_with("data:image/svg+xml;base64,"));
        fs::write(store.icons_dir().join("ignored.txt"), b"hello").unwrap();
        fs::write(
            store.icons_dir().join("too_big.png"),
            vec![0u8; MAX_ICON_BYTES + 1],
        )
        .unwrap();

        let listed = store.list_icon_data_urls().unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed.get("piano_standard"), Some(&url_webp));
        assert_eq!(listed.get("custom_harp-01"), Some(&url_svg));
        assert!(!listed.contains_key("ignored"));
        assert!(!listed.contains_key("too_big"));

        // 4. Remove icon restores default
        store.remove_icon("piano_standard").unwrap();
        assert!(!store.icons_dir().join("piano_standard.webp").exists());
        let listed_after_remove = store.list_icon_data_urls().unwrap();
        assert_eq!(listed_after_remove.len(), 1);
        assert!(listed_after_remove.contains_key("custom_harp-01"));

        // 5. Security & validation rejections: oversized, empty, bad ext, path traversal
        assert!(store
            .save_icon("piano_standard", "png", &vec![1u8; MAX_ICON_BYTES + 1])
            .is_err());
        assert!(store.save_icon("piano_standard", "png", &[]).is_err());
        assert!(store.save_icon("piano_standard", "exe", b"MZ123").is_err());
        assert!(store.save_icon("piano_standard", "gif", b"GIF89a").is_err());
        assert!(store.save_icon("../evil", "png", png_bytes).is_err());
        assert!(store.save_icon("a/b", "png", png_bytes).is_err());
        assert!(store.save_icon("a\\b", "png", png_bytes).is_err());
        assert!(store.save_icon("foo.bar", "png", png_bytes).is_err());
        assert!(store.save_icon("", "png", png_bytes).is_err());
        assert!(store.remove_icon("../evil").is_err());

        // 6. read_validated_icon_file validates extension, non-empty, <= 2 MB, and returns data_url without exposing path
        let valid_png_path = dir.join("picked_bell.PNG");
        fs::write(&valid_png_path, png_bytes).unwrap();
        let validated = InstrumentIconStore::read_validated_icon_file(&valid_png_path)
            .expect("valid PNG file must pass validation");
        assert_eq!(validated.file_name, "picked_bell.PNG");
        assert_eq!(validated.ext, "png");
        assert_eq!(validated.mime, "image/png");
        assert_eq!(validated.bytes, png_bytes);
        assert!(validated.data_url.starts_with("data:image/png;base64,"));

        let empty_png_path = dir.join("empty.png");
        fs::write(&empty_png_path, b"").unwrap();
        assert!(InstrumentIconStore::read_validated_icon_file(&empty_png_path).is_err());

        let big_png_path = dir.join("oversize.png");
        fs::write(&big_png_path, vec![7u8; MAX_ICON_BYTES + 1]).unwrap();
        assert!(InstrumentIconStore::read_validated_icon_file(&big_png_path).is_err());

        let bad_ext_path = dir.join("bad.gif");
        fs::write(&bad_ext_path, b"GIF89a").unwrap();
        assert!(InstrumentIconStore::read_validated_icon_file(&bad_ext_path).is_err());

        assert!(InstrumentIconStore::validate_id("piano_standard").is_ok());
        assert!(InstrumentIconStore::validate_id("../evil").is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_should_retry_windows_replace_error_matches_access_denied_and_sharing_violation_only() {
        assert!(should_retry_windows_replace_error(Some(5))); // ERROR_ACCESS_DENIED
        assert!(should_retry_windows_replace_error(Some(32))); // ERROR_SHARING_VIOLATION
        assert!(!should_retry_windows_replace_error(Some(2))); // ERROR_FILE_NOT_FOUND
        assert!(!should_retry_windows_replace_error(Some(3))); // ERROR_PATH_NOT_FOUND
        assert!(!should_retry_windows_replace_error(Some(183))); // ERROR_ALREADY_EXISTS
        assert!(!should_retry_windows_replace_error(None));
    }

    #[test]
    fn test_drum_profile_store_whitespace_padded_key_cannot_shadow_exact_canonical_key() {
        let dir = unique_tmp_dir("drums_padded_key_no_shadow");
        fs::create_dir_all(&dir).unwrap();

        let mut canonical_custom = default_drum_profile("drum_fortune");
        canonical_custom.pad_labels[0] = "规范幸运鼓".to_string();
        let mut padded_stale = default_drum_profile("drum_fortune");
        padded_stale.pad_labels[0] = "尾部空格旧快照".to_string();

        let mut disk = BTreeMap::new();
        disk.insert("drum_fortune".to_string(), canonical_custom);
        disk.insert("drum_fortune ".to_string(), padded_stale);
        fs::write(
            dir.join("drum_profiles.json"),
            serde_json::to_string_pretty(&disk).unwrap(),
        )
        .unwrap();

        let store = DrumProfileStore::new(&dir);
        let loaded = store.load_profiles().unwrap();
        assert_eq!(loaded["drum_fortune"].pad_labels[0], "规范幸运鼓");
        assert!(!loaded.contains_key("drum_fortune "));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_project_store_list_reconciles_orphaned_skyduet_and_stale_index_entries() {
        let dir = unique_tmp_dir("projects_reconcile");
        let store = ProjectStore::new(&dir);

        let p1 = make_sample_project("Orphan Alpha");
        let p2 = make_sample_project("Orphan Beta");
        store.save_project(Some("proj_alpha"), &p1, "F").unwrap();
        store.save_project(Some("proj_beta"), &p2, "C").unwrap();

        // 1. Delete index.json (simulating index write failure or crash after .skyduet write)
        fs::remove_file(store.index_path()).unwrap();
        let recovered = store.list_projects().unwrap();
        let ids: Vec<&str> = recovered.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(recovered.len(), 2);
        assert!(ids.contains(&"proj_alpha"));
        assert!(ids.contains(&"proj_beta"));
        assert!(
            store.index_path().is_file(),
            "list_projects must persist reconciled index.json"
        );

        // 2. Delete proj_alpha.skyduet behind index's back -> list_projects prunes stale entry
        fs::remove_file(store.raw_project_file_path("proj_alpha")).unwrap();
        let after_prune = store.list_projects().unwrap();
        assert_eq!(after_prune.len(), 1);
        assert_eq!(after_prune[0].id, "proj_beta");
        let persisted_index = fs::read_to_string(store.index_path()).unwrap();
        assert!(!persisted_index.contains("proj_alpha"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_validate_project_id_and_migratable_stem_reject_reserved_and_unsafe_names() {
        for reserved in [
            "CON", "PRN", "AUX", "NUL", "con", "nul", "COM1", "COM9", "com4", "LPT1", "LPT9",
            "lpt3",
        ] {
            assert!(
                validate_project_id(reserved).is_err(),
                "validate_project_id must reject Windows reserved device name {:?}",
                reserved
            );
            assert!(
                !is_safe_migratable_project_stem(reserved),
                "is_safe_migratable_project_stem must reject Windows reserved device name {:?}",
                reserved
            );
        }

        for unsafe_stem in [
            "",
            " ",
            ".",
            "..",
            "../escape",
            "..\\escape",
            "a/b",
            "a\\b",
            "a:b",
            ".hidden",
            "trailing.",
            "trailing ",
            " leading",
            "bad..name",
            "ctrl\x07char",
            "line\nbreak",
            "null\0byte",
            "CON.backup",
            "NUL ",
        ] {
            assert!(
                !is_safe_migratable_project_stem(unsafe_stem),
                "expected unsafe stem {:?} to be rejected",
                unsafe_stem
            );
        }

        for valid_non_ascii in [
            "徐佳莹 - 软糖",
            "光遇_星光合奏",
            "My Song (V2)",
            "夜に駆ける",
        ] {
            assert!(
                is_safe_migratable_project_stem(valid_non_ascii),
                "expected legitimate non-ASCII stem {:?} to be allowed for safe migration",
                valid_non_ascii
            );
        }
    }

    #[test]
    fn test_project_store_list_migrates_chinese_filename_preserves_title_and_logs_warn() {
        let dir = unique_tmp_dir("projects_non_ascii_migrate");
        let store = ProjectStore::new(&dir);

        let chinese_project = make_sample_project("徐佳莹 - 软糖（一唱一和版）");
        let legacy_stem = "徐佳莹 - 软糖";
        let legacy_path = dir
            .join("projects")
            .join(format!("{}.skyduet", legacy_stem));
        fs::write(
            &legacy_path,
            serde_json::to_string_pretty(&chinese_project).unwrap(),
        )
        .unwrap();

        // Also seed a stale index.json entry with the Chinese ID and favorite=true
        let stale_index = ProjectIndexFile {
            projects: vec![SavedProjectMeta {
                id: legacy_stem.to_string(),
                title: chinese_project.meta.title.clone(),
                song_id: String::new(),
                song_title: String::new(),
                artist: None,
                arrangement_label: None,
                primary_instruments: Vec::new(),
                source_type: "midi".to_string(),
                duration_ms: 42_000,
                track_count: 0,
                best_key_name: "F".to_string(),
                favorite: true,
                updated_at_ms: 1_700_000_000_000,
            }],
        };
        fs::write(
            store.index_path(),
            serde_json::to_string_pretty(&stale_index).unwrap(),
        )
        .unwrap();

        let listed = store.list_projects().expect("list_projects succeeds");
        assert_eq!(listed.len(), 1, "Chinese .skyduet must not silently vanish");
        let migrated = &listed[0];
        assert!(
            validate_project_id(&migrated.id).is_ok(),
            "migrated project ID '{}' must be strict safe ASCII",
            migrated.id
        );
        assert_eq!(
            migrated.title, "徐佳莹 - 软糖（一唱一和版）",
            "original Chinese meta.title must be preserved verbatim"
        );
        assert!(
            migrated.favorite,
            "favorite flag from stale non-ASCII index entry should be preserved"
        );
        assert!(
            !legacy_path.exists(),
            "original non-ASCII file should be cleanly migrated away to prevent duplicates"
        );
        assert!(
            store.raw_project_file_path(&migrated.id).is_file(),
            "canonical ASCII .skyduet file must exist on disk"
        );

        let loaded = store
            .load_project(&migrated.id)
            .expect("migrated project must load cleanly");
        assert_eq!(loaded.meta.title, "徐佳莹 - 软糖（一唱一和版）");

        // Second list_projects call must be idempotent (no duplicate entries)
        let listed_again = store.list_projects().unwrap();
        assert_eq!(listed_again.len(), 1);
        assert_eq!(listed_again[0].id, migrated.id);

        // Structured WARN log must be written to skyduet.log
        let logger = AppLogger::new(&dir);
        let log_lines = logger.read_recent_lines(20);
        assert!(
            log_lines
                .iter()
                .any(|l| l.contains("[WARN]") && l.contains(legacy_stem)),
            "expected WARN log for non-ASCII project migration, got {:?}",
            log_lines
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_project_store_list_preserves_corrupt_non_ascii_and_unsafe_files_with_warn() {
        let dir = unique_tmp_dir("projects_non_ascii_corrupt_preserve");
        let store = ProjectStore::new(&dir);

        let corrupt_path = dir.join("projects").join("损坏的中文谱.skyduet");
        let unsafe_path = dir.join("projects").join(".hidden_unsafe.skyduet");
        let dotdot_path = dir.join("projects").join("bad..name.skyduet");
        fs::write(&corrupt_path, "{ not valid json").unwrap();
        fs::write(
            &unsafe_path,
            serde_json::to_string_pretty(&make_sample_project("Hidden")).unwrap(),
        )
        .unwrap();
        fs::write(
            &dotdot_path,
            serde_json::to_string_pretty(&make_sample_project("DotDot")).unwrap(),
        )
        .unwrap();

        let listed = store.list_projects().expect("list_projects succeeds");
        assert!(
            listed.is_empty(),
            "corrupt and unsafe filenames must not be imported"
        );
        assert!(
            corrupt_path.is_file(),
            "corrupt non-ASCII file must be preserved untouched on disk, never silently deleted"
        );
        assert!(
            unsafe_path.is_file(),
            "unsafe hidden file must be preserved untouched on disk"
        );
        assert!(
            dotdot_path.is_file(),
            "unsafe double-dot file must be preserved untouched on disk"
        );

        let logger = AppLogger::new(&dir);
        let log_lines = logger.read_recent_lines(20);
        assert!(
            log_lines
                .iter()
                .any(|l| l.contains("[WARN]") && l.contains("损坏的中文谱")),
            "expected WARN log for corrupt non-ASCII file, got {:?}",
            log_lines
        );
        assert!(
            log_lines
                .iter()
                .any(|l| l.contains("[WARN]") && l.contains("bad..name")),
            "expected WARN log for unsafe filename, got {:?}",
            log_lines
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_drum_profile_store_calibrates_drum_standard_and_preserves_customizations() {
        // 1. Fresh store seeds calibrated drum_standard while keeping drum_fortune unchanged
        let dir1 = unique_tmp_dir("drum_standard_calibrated");
        let store1 = DrumProfileStore::new(&dir1);
        let seeded = store1.load_profiles().unwrap();
        assert_eq!(seeded["drum_standard"].gm_drum_map.get(&36), Some(&0));
        assert_eq!(seeded["drum_standard"].gm_drum_map.get(&38), Some(&3));
        assert_eq!(seeded["drum_standard"].gm_drum_map.get(&42), Some(&5));
        assert_eq!(seeded["drum_standard"].gm_drum_map.get(&49), Some(&7));
        assert_eq!(seeded["drum_standard"].pad_labels[3], "军鼓/边击");
        assert_eq!(seeded["drum_fortune"].gm_drum_map, default_gm_drum_map());

        // 2. Untouched old generic drum_standard on disk upgrades to calibrated map,
        //    while user-customized drum_standard is preserved untouched (NG-6)
        let mut old_disk = BTreeMap::new();
        old_disk.insert(
            "drum_standard".to_string(),
            legacy_generic_drum_profile("drum_standard"),
        );
        fs::write(
            dir1.join("drum_profiles.json"),
            serde_json::to_string_pretty(&old_disk).unwrap(),
        )
        .unwrap();
        let upgraded = store1.load_profiles().unwrap();
        assert_eq!(upgraded["drum_standard"].gm_drum_map.get(&38), Some(&3));

        let mut custom_std = default_drum_profile("drum_standard");
        custom_std.gm_drum_map.insert(38, 6);
        custom_std.pad_labels[6] = "自定义军鼓".to_string();
        store1.save_profile(custom_std).unwrap();
        let reloaded = DrumProfileStore::new(&dir1).load_profiles().unwrap();
        assert_eq!(reloaded["drum_standard"].gm_drum_map.get(&38), Some(&6));
        assert_eq!(reloaded["drum_standard"].pad_labels[6], "自定义军鼓");

        let _ = fs::remove_dir_all(&dir1);
    }

    #[test]
    fn test_legacy_v1_1_index_and_skyduet_migration_persists_across_restart_issue_77() {
        use skyduet_core::model::ClipSceneMode;

        let dir = unique_tmp_dir("legacy_v1_1_song_migration");
        let store = ProjectStore::new(&dir);

        // Seed legacy v1.1 solo & duet `.skyduet` files (with legacy playMode, no sceneMode/songId)
        let legacy_solo_json = r#"{
            "schemaVersion": "1.1",
            "meta": { "title": "旧版独奏曲", "sourceType": "sky_json", "bpm": 110.0, "durationMs": 150000 },
            "playMode": "solo",
            "tuning": { "targetKey": 0, "accidentalPolicy": "nearest_diatonic" },
            "duetClip": { "maxLimitMs": 60000, "leadBufferMs": 2000, "tailBufferMs": 3000, "startMs": 0, "endMs": 55000 },
            "tracks": [
                {
                    "id": "t1", "name": "Melody", "sourceKind": "pitched", "role": "melody",
                    "recordOrder": 1, "isAnchorTrack": true, "muted": false,
                    "mapping": { "mode": "melody_15key", "targetInstrumentId": "violin_triumph", "octaveShift": 0 },
                    "sourceNotes": []
                }
            ]
        }"#;
        let legacy_duet_json = r#"{
            "schemaVersion": "1.1",
            "meta": { "title": "旧版合奏曲", "sourceType": "midi", "bpm": 120.0, "durationMs": 180000 },
            "playMode": "duet",
            "tuning": { "targetKey": 5, "accidentalPolicy": "nearest_diatonic" },
            "duetClip": { "maxLimitMs": 60000, "leadBufferMs": 2000, "tailBufferMs": 3000, "startMs": 24000, "endMs": 79000 },
            "tracks": [
                {
                    "id": "t1", "name": "Lead", "sourceKind": "pitched", "role": "melody",
                    "recordOrder": 1, "isAnchorTrack": true, "muted": false,
                    "mapping": { "mode": "melody_15key", "targetInstrumentId": "piano_standard", "octaveShift": 0 },
                    "sourceNotes": []
                },
                {
                    "id": "t2", "name": "MutedTrack", "sourceKind": "pitched", "role": "harmony",
                    "recordOrder": 2, "isAnchorTrack": false, "muted": true,
                    "mapping": { "mode": "melody_15key", "targetInstrumentId": "horn", "octaveShift": 0 },
                    "sourceNotes": []
                },
                {
                    "id": "t3", "name": "Bass", "sourceKind": "pitched", "role": "bass",
                    "recordOrder": 3, "isAnchorTrack": false, "muted": false,
                    "mapping": { "mode": "melody_15key", "targetInstrumentId": "cello", "octaveShift": 0 },
                    "sourceNotes": []
                }
            ]
        }"#;
        fs::write(store.raw_project_file_path("legacy_solo"), legacy_solo_json).unwrap();
        fs::write(store.raw_project_file_path("legacy_duet"), legacy_duet_json).unwrap();

        // Seed legacy v1.1 index.json containing playMode and lacking songId/songTitle/primaryInstruments
        let legacy_index_json = r#"{
            "projects": [
                {
                    "id": "legacy_solo",
                    "title": "旧版独奏曲",
                    "sourceType": "sky_json",
                    "durationMs": 150000,
                    "trackCount": 1,
                    "playMode": "solo",
                    "bestKeyName": "C",
                    "favorite": true,
                    "updatedAtMs": 1700000001000
                },
                {
                    "id": "legacy_duet",
                    "title": "旧版合奏曲",
                    "sourceType": "midi",
                    "durationMs": 180000,
                    "trackCount": 3,
                    "playMode": "duet",
                    "bestKeyName": "F",
                    "favorite": false,
                    "updatedAtMs": 1700000002000
                }
            ]
        }"#;
        fs::write(store.index_path(), legacy_index_json).unwrap();

        // First read migrates & persists clean v1.2 index.json
        let listed = store.list_projects().expect("legacy index list succeeds");
        assert_eq!(listed.len(), 2);
        let solo_meta = listed.iter().find(|m| m.id == "legacy_solo").unwrap();
        assert_eq!(solo_meta.song_id, "legacy_solo");
        assert_eq!(solo_meta.song_title, "旧版独奏曲");
        assert_eq!(solo_meta.arrangement_label, None);
        assert_eq!(solo_meta.primary_instruments, vec!["violin_triumph"]);
        assert!(solo_meta.favorite);

        let duet_meta = listed.iter().find(|m| m.id == "legacy_duet").unwrap();
        assert_eq!(duet_meta.song_id, "legacy_duet");
        assert_eq!(duet_meta.song_title, "旧版合奏曲");
        assert_eq!(duet_meta.arrangement_label, None);
        assert_eq!(
            duet_meta.primary_instruments,
            vec!["piano_standard", "cello"]
        );

        // Persisted index.json must have zero playMode and survive a full restart
        let persisted_index_raw = fs::read_to_string(store.index_path()).unwrap();
        assert!(
            !persisted_index_raw.contains("playMode"),
            "Migrated index.json must not contain legacy playMode: {}",
            persisted_index_raw
        );
        let restarted = ProjectStore::new(&dir).list_projects().unwrap();
        assert_eq!(restarted, listed);

        // Edge read-time migration on `.skyduet` files preserves solo -> FullSong & duet -> Custom (60s)
        let loaded_solo = store.load_project("legacy_solo").unwrap();
        assert_eq!(loaded_solo.effective_scene_mode(), ClipSceneMode::FullSong);
        let loaded_duet = store.load_project("legacy_duet").unwrap();
        assert_eq!(loaded_duet.effective_scene_mode(), ClipSceneMode::Custom);
        assert_eq!(loaded_duet.duet_clip.max_limit_ms, 60_000);
        assert_eq!(loaded_duet.duet_clip.start_ms, 24_000);
        assert_eq!(loaded_duet.duet_clip.end_ms, 79_000);

        // Saving emits pure v1.2 `.skyduet` with zero playMode
        store
            .save_project(Some("legacy_duet"), &loaded_duet, "F")
            .unwrap();
        let saved_raw = fs::read_to_string(store.raw_project_file_path("legacy_duet")).unwrap();
        assert!(!saved_raw.contains("playMode"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_song_aggregation_grouping_rename_favorite_and_single_delete_issue_77() {
        let dir = unique_tmp_dir("song_aggregation_lifecycle");
        let store = ProjectStore::new(&dir);

        let p1 = make_sample_project("起风了（合奏）");
        let p2 = make_sample_project("起风了（独奏）");
        let m1 = store.save_project(Some("arr_duet"), &p1, "F").unwrap();
        let m2 = store.save_project(Some("arr_solo"), &p2, "C").unwrap();
        assert_eq!(m1.song_id, "arr_duet");
        assert_eq!(m2.song_id, "arr_solo");

        // Invalid song_id (path traversal & Windows reserved name) must be rejected
        assert!(store
            .update_arrangement_meta(
                "arr_solo",
                ArrangementMetaUpdate {
                    song_id: Some("../escape".to_string()),
                    ..Default::default()
                }
            )
            .is_err());
        assert!(store
            .update_arrangement_meta(
                "arr_solo",
                ArrangementMetaUpdate {
                    song_id: Some("CON".to_string()),
                    ..Default::default()
                }
            )
            .is_err());

        // Group arr_solo into arr_duet's song and give both explicit arrangement labels
        let (_, meta_duet_labeled, _) = store
            .update_arrangement_meta(
                "arr_duet",
                ArrangementMetaUpdate {
                    arrangement_label: Some(Some("3人留影 120s".to_string())),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(
            meta_duet_labeled.arrangement_label.as_deref(),
            Some("3人留影 120s")
        );

        let (proj_solo_grouped, meta_solo_grouped, all_after_group) = store
            .update_arrangement_meta(
                "arr_solo",
                ArrangementMetaUpdate {
                    song_id: Some("arr_duet".to_string()),
                    arrangement_label: Some(Some("独奏完整版".to_string())),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(meta_solo_grouped.song_id, "arr_duet");
        assert_eq!(meta_solo_grouped.song_title, "起风了（合奏）");
        assert_eq!(
            meta_solo_grouped.arrangement_label.as_deref(),
            Some("独奏完整版")
        );
        assert_eq!(proj_solo_grouped.meta.song_id.as_deref(), Some("arr_duet"));
        assert!(all_after_group.iter().all(|m| m.song_id == "arr_duet"));

        // Song-level rename updates BOTH arrangements on disk and in index, preserving labels
        let (renamed_projs, after_rename) = store.rename_song("arr_duet", "起风了").unwrap();
        assert_eq!(renamed_projs.len(), 2);
        assert!(after_rename
            .iter()
            .all(|m| m.song_title == "起风了" && m.title == "起风了"));
        assert_eq!(
            store
                .load_project("arr_duet")
                .unwrap()
                .meta
                .arrangement_label
                .as_deref(),
            Some("3人留影 120s")
        );
        assert_eq!(
            store
                .load_project("arr_solo")
                .unwrap()
                .meta
                .arrangement_label
                .as_deref(),
            Some("独奏完整版")
        );

        // Song-level favorite toggles ALL arrangements together
        let starred = store.toggle_song_favorite("arr_duet").unwrap();
        assert!(starred.iter().all(|m| m.favorite));
        let unstarred = store.toggle_song_favorite("arr_duet").unwrap();
        assert!(unstarred.iter().all(|m| !m.favorite));

        // Clearing arrangement_label via Some(Some("  ")) resets to None cleanly
        let (_, cleared_meta, _) = store
            .update_arrangement_meta(
                "arr_solo",
                ArrangementMetaUpdate {
                    arrangement_label: Some(Some("   ".to_string())),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(cleared_meta.arrangement_label, None);

        // Grouping a starred arrangement into an unstarred song propagates favorite=true to all siblings
        let p3 = make_sample_project("星光独奏");
        store.save_project(Some("arr_starred"), &p3, "G").unwrap();
        store.toggle_song_favorite("arr_starred").unwrap();
        let (_, _, after_star_merge) = store
            .update_arrangement_meta(
                "arr_starred",
                ArrangementMetaUpdate {
                    song_id: Some("arr_duet".to_string()),
                    arrangement_label: Some(Some("星光版".to_string())),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(after_star_merge.len(), 3);
        assert!(
            after_star_merge
                .iter()
                .all(|m| m.song_id == "arr_duet" && m.favorite),
            "Merging a starred arrangement into an unstarred song must propagate favorite=true to all siblings"
        );
        // Clean up arr_starred before single-delete checks
        store.delete_project("arr_starred").unwrap();

        // Deleting a single arrangement leaves its sibling intact; deleting last removes song
        let after_del_one = store.delete_project("arr_solo").unwrap();
        assert_eq!(after_del_one.len(), 1);
        assert_eq!(after_del_one[0].id, "arr_duet");
        let after_del_last = store.delete_project("arr_duet").unwrap();
        assert!(after_del_last.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    fn make_valid_inbox_project(
        title: &str,
        song_id: Option<&str>,
        song_title: Option<&str>,
        arrangement_label: Option<&str>,
    ) -> SkyDuetProject {
        use skyduet_core::model::{
            ClipSceneMode, MappingMode, SourceKind, SourceNote, Track, TrackMapping, TrackRole,
        };
        SkyDuetProject {
            schema_version: SCHEMA_VERSION.to_string(),
            meta: ProjectMeta {
                title: title.to_string(),
                source_type: "midi".to_string(),
                bpm: 96.0,
                duration_ms: 12_000,
                song_id: song_id.map(String::from),
                song_title: song_title.map(String::from),
                artist: Some("Sky".to_string()),
                arrangement_label: arrangement_label.map(String::from),
            },
            tuning: TuningConfig {
                target_key: 8,
                accidental_policy: AccidentalPolicy::NearestDiatonic,
            },
            duet_clip: DuetClip {
                scene_mode: Some(ClipSceneMode::SharedMemory),
                ..DuetClip::default_for_duration(12_000)
            },
            tracks: vec![Track {
                id: "track_piano".to_string(),
                name: "钢琴主旋律".to_string(),
                source_kind: SourceKind::Pitched,
                role: TrackRole::Melody,
                record_order: 1,
                is_anchor_track: true,
                muted: false,
                mapping: TrackMapping {
                    mode: MappingMode::Melody15Key,
                    target_instrument_id: "piano_standard".to_string(),
                    octave_shift: 0,
                    lock_octave_shift: true,
                    drum_simplify_level: None,
                    drum_map: None,
                    melody_to_drum_strategy: None,
                },
                source_notes: vec![
                    SourceNote {
                        time_ms: 200,
                        duration_ms: 600,
                        midi: Some(68),
                        gm_drum: None,
                        velocity: 100,
                    },
                    SourceNote {
                        time_ms: 900,
                        duration_ms: 500,
                        midi: Some(72),
                        gm_drum: None,
                        velocity: 100,
                    },
                ],
            }],
        }
    }

    #[test]
    fn test_issue_79_inventory_atomic_export_includes_custom_acoustics_and_drums() {
        let dir = unique_tmp_dir("issue79_inventory");
        fs::create_dir_all(&dir).unwrap();

        let mut reg = InstrumentRegistry::load_embedded().unwrap();
        let custom_profile = InstrumentProfile {
            id: "custom_starlight_bell".to_string(),
            name_zh: "星光风铃".to_string(),
            name_en: "Starlight Bell".to_string(),
            archetype: InstrumentArchetype::Pitched8Key,
            key_count: 8,
            base_octave: 4,
            min_midi_c: 60,
            max_midi_c: 72,
            custom_pitches_c: Some(vec![60, 62, 64, 65, 67, 69, 71, 72]),
            supports_sustain: false,
            recommended_roles: vec!["melody".to_string()],
            synth_timbre: "bell".to_string(),
            verified_on_steam: false,
            icon_asset: None,
        };
        reg.register_custom(custom_profile);

        // Seed sampled manifest with acousticProfile for piano_standard
        let piano_dir = dir.join("user_samples/piano_standard");
        fs::create_dir_all(&piano_dir).unwrap();
        fs::write(
            piano_dir.join("manifest.json"),
            serde_json::json!({
                "instrumentId": "piano_standard",
                "keyCount": 15,
                "acousticProfile": {
                    "referencePeakDb": -11.4,
                    "keys": [
                        {
                            "keyIndex": 0,
                            "rawPeakDb": -11.4,
                            "attackMs": 12.0,
                            "decay20dbMs": 680.0,
                            "sustainMidDipDb": -2.5
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();

        // Seed sampled manifest WITHOUT acousticProfile (or malformed) for violin_triumph -> must not error
        let violin_dir = dir.join("user_samples/violin_triumph");
        fs::create_dir_all(&violin_dir).unwrap();
        fs::write(violin_dir.join("manifest.json"), "{ invalid json").unwrap();

        let drum_store = DrumProfileStore::new(&dir);
        let drum_profiles = drum_store.load_profiles().unwrap();
        let all_instruments: Vec<InstrumentProfile> = reg.list().into_iter().cloned().collect();
        let custom_ids: HashSet<String> =
            reg.list_custom_only().into_iter().map(|p| p.id).collect();

        let inv =
            build_and_write_inventory_atomic(&dir, &all_instruments, &custom_ids, drum_profiles)
                .unwrap();

        assert_eq!(inv.schema_version, INVENTORY_SCHEMA_VERSION);
        assert_eq!(inv.sampled_count, 2);
        assert!(inv.drum_profiles.contains_key("drum_standard"));
        assert_eq!(
            inv.drum_profiles["drum_standard"].gm_drum_map.get(&38),
            Some(&3)
        );

        let piano = inv
            .instruments
            .iter()
            .find(|i| i.id == "piano_standard")
            .unwrap();
        assert!(piano.sampled);
        assert!(!piano.is_custom);
        let ac = piano.acoustic_profile.as_ref().unwrap();
        assert!((ac.reference_peak_db - (-11.4)).abs() < 0.01);
        assert_eq!(ac.keys.len(), 1);
        assert_eq!(ac.keys[0].attack_ms, Some(12.0));
        assert_eq!(ac.keys[0].decay_20db_ms, Some(680.0));
        assert_eq!(ac.keys[0].sustain_mid_dip_db, Some(-2.5));

        let violin = inv
            .instruments
            .iter()
            .find(|i| i.id == "violin_triumph")
            .unwrap();
        assert!(violin.sampled);
        assert!(violin.acoustic_profile.is_none());

        let custom = inv
            .instruments
            .iter()
            .find(|i| i.id == "custom_starlight_bell")
            .unwrap();
        assert!(custom.is_custom);
        assert!(!custom.sampled);
        assert_eq!(
            custom.custom_pitches_c.as_deref(),
            Some(&[60, 62, 64, 65, 67, 69, 71, 72][..])
        );
        assert!(custom.acoustic_profile.is_none());

        // Verify inventory.json was written atomically with explicit null acousticProfile when missing
        let raw_json = fs::read_to_string(dir.join("inventory.json")).unwrap();
        let val: serde_json::Value = serde_json::from_str(&raw_json).unwrap();
        let custom_val = val["instruments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == "custom_starlight_bell")
            .unwrap();
        assert!(custom_val.get("acousticProfile").is_some());
        assert!(custom_val["acousticProfile"].is_null());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_issue_79_inbox_hot_import_grouping_non_ascii_and_half_write_protection() {
        let dir = unique_tmp_dir("issue79_inbox");
        let store = ProjectStore::new(&dir);
        let inbox = store.ensure_inbox_dir().unwrap();

        // 1. Two valid arrangements (one ASCII filename, one Chinese filename) sharing the same songId
        let p1 = make_valid_inbox_project(
            "软糖",
            Some("song_ruantang"),
            Some("软糖"),
            Some("动态合奏版"),
        );
        let p2 = make_valid_inbox_project(
            "软糖 (音乐厅)",
            Some("song_ruantang"),
            Some("软糖"),
            Some("音乐厅 60s"),
        );
        write_file_atomic(
            &inbox.join("ruantang_duet.skyduet"),
            serde_json::to_string_pretty(&p1).unwrap().as_bytes(),
        )
        .unwrap();
        write_file_atomic(
            &inbox.join("软糖_音乐厅版.skyduet"),
            serde_json::to_string_pretty(&p2).unwrap().as_bytes(),
        )
        .unwrap();

        // 2. Temp files (.tmp, .part, dotfile) must be ignored and untouched
        fs::write(inbox.join("writing.skyduet.tmp"), b"{partial").unwrap();
        fs::write(inbox.join("stream.skyduet.part"), b"{partial").unwrap();
        fs::write(inbox.join(".hidden.skyduet"), b"{partial").unwrap();

        // 3. Fresh broken JSON (simulating external half-write) must NOT be deleted or moved yet
        let half_path = inbox.join("half_written.skyduet");
        fs::write(&half_path, b"{\"schemaVersion\":\"1.2\",\"meta\":").unwrap();

        // Run with default 1000ms stability window
        let res1 = store.scan_inbox().unwrap();
        assert_eq!(res1.imported_count, 2);
        assert_eq!(res1.failed_count, 0);
        assert_eq!(res1.pending_count, 1);
        assert_eq!(res1.projects.len(), 2);

        // Both valid inbox files were removed after atomic commit
        assert!(!inbox.join("ruantang_duet.skyduet").exists());
        assert!(!inbox.join("软糖_音乐厅版.skyduet").exists());

        // Temp files and fresh half-written file are still intact in inbox/
        assert!(inbox.join("writing.skyduet.tmp").is_file());
        assert!(inbox.join("stream.skyduet.part").is_file());
        assert!(inbox.join(".hidden.skyduet").is_file());
        assert!(half_path.is_file());
        assert!(!inbox.join("failed").exists());

        // Both imported projects share song_id == "song_ruantang" and preserve Chinese titles/labels
        assert!(res1.projects.iter().all(|m| m.song_id == "song_ruantang"));
        assert!(res1.projects.iter().all(|m| m.song_title == "软糖"));
        assert!(res1
            .projects
            .iter()
            .all(|m| validate_project_id(&m.id).is_ok()));
        let labels: HashSet<Option<&str>> = res1
            .projects
            .iter()
            .map(|m| m.arrangement_label.as_deref())
            .collect();
        assert!(labels.contains(&Some("动态合奏版")));
        assert!(labels.contains(&Some("音乐厅 60s")));

        // 4. Stale corrupted file (stability_window = 0ms) moves to inbox/failed/ with .error.txt
        let res2 = store.scan_inbox_with_stability(Duration::ZERO).unwrap();
        assert_eq!(res2.imported_count, 0);
        assert_eq!(res2.failed_count, 1);
        assert_eq!(res2.failed_files, vec!["half_written.skyduet".to_string()]);
        assert!(!half_path.exists());
        assert!(inbox.join("failed/half_written.skyduet").is_file());
        let err_txt =
            fs::read_to_string(inbox.join("failed/half_written.skyduet.error.txt")).unwrap();
        assert!(err_txt.contains("JSON parse error"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_issue_79_inbox_rejects_oversize_and_out_of_range_and_normalizes_chinese_song_id() {
        let dir = unique_tmp_dir("issue79_inbox_guards");
        let store = ProjectStore::new(&dir);
        let inbox = store.ensure_inbox_dir().unwrap();

        // 1. Oversize file (> 16 MiB) must be intercepted and quarantined when stable
        let big_path = inbox.join("too_big.skyduet");
        {
            let f = fs::File::create(&big_path).unwrap();
            f.set_len(MAX_INBOX_SKYDUET_BYTES + 1024).unwrap();
        }

        // 2. Out-of-range BPM / MIDI file must be rejected
        let mut bad_bpm = make_valid_inbox_project("Bad BPM", None, None, None);
        bad_bpm.meta.bpm = 0.0;
        write_file_atomic(
            &inbox.join("bad_bpm.skyduet"),
            serde_json::to_string(&bad_bpm).unwrap().as_bytes(),
        )
        .unwrap();

        // 3. Two files with identical Chinese songId normalize deterministically to same ASCII songId
        let cn1 =
            make_valid_inbox_project("晴天", Some("周杰伦 晴天"), Some("晴天"), Some("钢琴独奏"));
        let cn2 =
            make_valid_inbox_project("晴天", Some("周杰伦 晴天"), Some("晴天"), Some("合奏版"));
        write_file_atomic(
            &inbox.join("晴天_独奏.skyduet"),
            serde_json::to_string(&cn1).unwrap().as_bytes(),
        )
        .unwrap();
        write_file_atomic(
            &inbox.join("晴天_合奏.skyduet"),
            serde_json::to_string(&cn2).unwrap().as_bytes(),
        )
        .unwrap();

        let res = store.scan_inbox_with_stability(Duration::ZERO).unwrap();
        assert_eq!(res.imported_count, 2);
        assert_eq!(res.failed_count, 2);
        assert!(inbox.join("failed/too_big.skyduet").is_file());
        assert!(inbox.join("failed/too_big.skyduet.error.txt").is_file());
        assert!(inbox.join("failed/bad_bpm.skyduet").is_file());
        assert!(inbox.join("failed/bad_bpm.skyduet.error.txt").is_file());

        // Both Chinese-songId files grouped under the exact same valid ASCII songId
        assert_eq!(res.projects.len(), 2);
        assert_eq!(res.projects[0].song_id, res.projects[1].song_id);
        assert!(validate_song_id(&res.projects[0].song_id).is_ok());
        assert_eq!(res.projects[0].song_title, "晴天");

        // 4. Distinct Chinese songIds stay distinct (never collapse)
        let other_song_id = normalize_external_song_id("林俊杰 江南").unwrap();
        assert_ne!(res.projects[0].song_id, other_song_id);

        // 5. Additional validation guards: midi > 127, velocity > 127, octaveShift out of range,
        // drumMap pad > 7, unsupported schemaVersion, empty tracks, inverted dual scene slot
        let mut bad_midi = make_valid_inbox_project("Bad Midi", None, None, None);
        bad_midi.tracks[0].source_notes[0].midi = Some(128);
        assert!(validate_skyduet_project(&bad_midi).is_err());

        let mut bad_vel = make_valid_inbox_project("Bad Vel", None, None, None);
        bad_vel.tracks[0].source_notes[0].velocity = 200;
        assert!(validate_skyduet_project(&bad_vel).is_err());

        let mut bad_oct = make_valid_inbox_project("Bad Oct", None, None, None);
        bad_oct.tracks[0].mapping.octave_shift = 9;
        assert!(validate_skyduet_project(&bad_oct).is_err());

        let mut bad_drum = make_valid_inbox_project("Bad Drum", None, None, None);
        bad_drum.tracks[0].mapping.drum_map = Some(BTreeMap::from([(36u8, 8u8)]));
        assert!(validate_skyduet_project(&bad_drum).is_err());

        let mut bad_ver = make_valid_inbox_project("Bad Ver", None, None, None);
        bad_ver.schema_version = "9.9".to_string();
        assert!(validate_skyduet_project(&bad_ver).is_err());

        let mut empty_tracks = make_valid_inbox_project("Empty Tracks", None, None, None);
        empty_tracks.tracks.clear();
        assert!(validate_skyduet_project(&empty_tracks).is_err());

        let mut bad_slot = make_valid_inbox_project("Bad Slot", None, None, None);
        bad_slot.duet_clip.harmony_hall_clip = Some(skyduet_core::model::ClipRange {
            start_ms: 50_000,
            end_ms: 20_000,
        });
        assert!(validate_skyduet_project(&bad_slot).is_err());

        // 6. inbox/failed/ collision renaming preserves earlier failed file
        fs::write(inbox.join("bad_bpm.skyduet"), b"{ second corrupt").unwrap();
        let res_collision = store.scan_inbox_with_stability(Duration::ZERO).unwrap();
        assert_eq!(res_collision.failed_count, 1);
        assert_ne!(res_collision.failed_files[0], "bad_bpm.skyduet");
        assert!(inbox.join("failed/bad_bpm.skyduet").is_file());
        assert!(inbox
            .join("failed")
            .join(&res_collision.failed_files[0])
            .is_file());
        assert!(inbox
            .join("failed")
            .join(format!("{}.error.txt", res_collision.failed_files[0]))
            .is_file());

        // 7. Inbox ASCII filename colliding with an existing project ID allocates unique ID without overwriting
        let existing = make_valid_inbox_project("Original User Edit", Some("song_dup"), None, None);
        store
            .save_project(Some("dup_stem"), &existing, "Ab")
            .unwrap();
        let incoming = make_valid_inbox_project("Incoming Version", Some("song_dup"), None, None);
        write_file_atomic(
            &inbox.join("dup_stem.skyduet"),
            serde_json::to_string(&incoming).unwrap().as_bytes(),
        )
        .unwrap();
        let res_dup = store.scan_inbox_with_stability(Duration::ZERO).unwrap();
        assert_eq!(res_dup.imported_count, 1);
        assert_ne!(res_dup.imported_projects[0].id, "dup_stem");
        assert_eq!(
            store.load_project("dup_stem").unwrap().meta.title,
            "Original User Edit"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_issue_112_validate_skyduet_project_rejects_oversized_duration_and_inverted_zero_end() {
        // 1. Oversized meta.durationMs (e.g. u64::MAX or MAX_INBOX_TIME_MS + 1) must be rejected
        let mut huge_duration = make_valid_inbox_project("Huge Duration", None, None, None);
        huge_duration.meta.duration_ms = MAX_INBOX_TIME_MS + 1;
        let err = validate_skyduet_project(&huge_duration)
            .expect_err("meta.durationMs exceeding MAX_INBOX_TIME_MS must be rejected");
        assert!(err.contains("meta.durationMs"), "unexpected error: {}", err);

        huge_duration.meta.duration_ms = u64::MAX;
        assert!(validate_skyduet_project(&huge_duration).is_err());

        // 2. Oversized duetClip.startMs must be rejected even when endMs == 0
        let mut huge_start = make_valid_inbox_project("Huge Start", None, None, None);
        huge_start.duet_clip.start_ms = MAX_INBOX_TIME_MS + 1;
        huge_start.duet_clip.end_ms = 0;
        let err = validate_skyduet_project(&huge_start)
            .expect_err("duetClip.startMs exceeding MAX_INBOX_TIME_MS must be rejected");
        assert!(
            err.contains("duetClip.startMs"),
            "unexpected error: {}",
            err
        );

        // 3. endMs == 0 && startMs > 0 (within MAX_INBOX_TIME_MS) must be rejected
        let mut inverted_zero_end = make_valid_inbox_project("Inverted Zero End", None, None, None);
        inverted_zero_end.duet_clip.start_ms = 12_000;
        inverted_zero_end.duet_clip.end_ms = 0;
        let err = validate_skyduet_project(&inverted_zero_end)
            .expect_err("endMs == 0 with startMs > 0 must be rejected");
        assert!(err.contains("duetClip range"), "unexpected error: {}", err);

        // 4. Valid boundary cases remain accepted: (0, 0) uninitialized clip and exact MAX_INBOX_TIME_MS
        let mut zero_clip = make_valid_inbox_project("Zero Clip", None, None, None);
        zero_clip.duet_clip.start_ms = 0;
        zero_clip.duet_clip.end_ms = 0;
        assert!(validate_skyduet_project(&zero_clip).is_ok());

        let mut max_valid = make_valid_inbox_project("Max Valid", None, None, None);
        max_valid.meta.duration_ms = MAX_INBOX_TIME_MS;
        max_valid.duet_clip.start_ms = 0;
        max_valid.duet_clip.end_ms = MAX_INBOX_TIME_MS;
        assert!(validate_skyduet_project(&max_valid).is_ok());
    }
}
