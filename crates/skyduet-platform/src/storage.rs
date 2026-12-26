use crate::driver::PlatformError;
use serde::{Deserialize, Serialize};
use skyduet_core::instruments::default_gm_drum_map;
use skyduet_core::model::{PlayMode, SkyDuetProject, KEY_NAMES};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB
pub const MAX_PROJECT_TITLE_CHARS: usize = 120;
static PROJECT_ID_COUNTER: AtomicU64 = AtomicU64::new(1);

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

fn sanitize_id(raw: &str) -> Result<String, PlatformError> {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    if cleaned.is_empty() {
        return Err(PlatformError::Storage(
            "project_id contains no valid filename characters".to_string(),
        ));
    }
    Ok(cleaned)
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

/// Summary metadata for a locally persisted `.skyduet` project.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SavedProjectMeta {
    pub id: String,
    pub title: String,
    pub source_type: String,
    pub duration_ms: u64,
    pub track_count: usize,
    pub play_mode: PlayMode,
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
    projects_dir: PathBuf,
    lock: Mutex<()>,
}

impl ProjectStore {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        let projects_dir = data_dir.into().join("projects");
        let _ = fs::create_dir_all(&projects_dir);
        Self {
            projects_dir,
            lock: Mutex::new(()),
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
        let _guard = self.lock.lock().ok()?;
        let safe_id = sanitize_id(project_id).ok()?;
        let path = self.raw_project_file_path(&safe_id);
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

    fn read_index_unlocked(&self) -> ProjectIndexFile {
        fs::read_to_string(self.index_path())
            .ok()
            .and_then(|raw| serde_json::from_str::<ProjectIndexFile>(&raw).ok())
            .unwrap_or_default()
    }

    fn write_index_unlocked(&self, index: &ProjectIndexFile) -> Result<(), PlatformError> {
        fs::create_dir_all(&self.projects_dir)?;
        let json = serde_json::to_string_pretty(index)?;
        fs::write(self.index_path(), json)?;
        Ok(())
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
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        fs::create_dir_all(&self.projects_dir)?;

        let safe_id = match project_id {
            Some(id) if !id.trim().is_empty() => sanitize_id(id)?,
            _ => {
                let seq = PROJECT_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
                format!("proj_{}_{}", now_epoch_ms(), seq)
            }
        };

        let proj_json = serde_json::to_string_pretty(project)?;
        fs::write(self.raw_project_file_path(&safe_id), proj_json)?;

        let mut index = self.read_index_unlocked();
        let existing_favorite = index
            .projects
            .iter()
            .find(|m| m.id == safe_id)
            .map(|m| m.favorite)
            .unwrap_or(false);

        let meta = SavedProjectMeta {
            id: safe_id.clone(),
            title: project.meta.title.clone(),
            source_type: project.meta.source_type.clone(),
            duration_ms: project.meta.duration_ms,
            track_count: project.tracks.len(),
            play_mode: project.play_mode,
            best_key_name: best_key_name.to_string(),
            favorite: existing_favorite,
            updated_at_ms: now_epoch_ms(),
        };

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
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        let mut index = self.read_index_unlocked();
        index
            .projects
            .retain(|m| self.raw_project_file_path(&m.id).exists());
        Self::sort_metas(&mut index.projects);
        Ok(index.projects)
    }

    pub fn load_project(&self, project_id: &str) -> Result<SkyDuetProject, PlatformError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        let safe_id = sanitize_id(project_id)?;
        let path = self.raw_project_file_path(&safe_id);
        let raw = fs::read_to_string(&path).map_err(|e| {
            PlatformError::Storage(format!("failed to read project '{}': {}", safe_id, e))
        })?;
        let project = serde_json::from_str::<SkyDuetProject>(&raw)?;
        Ok(project)
    }

    pub fn delete_project(&self, project_id: &str) -> Result<Vec<SavedProjectMeta>, PlatformError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        let safe_id = sanitize_id(project_id)?;
        let path = self.raw_project_file_path(&safe_id);
        if path.exists() {
            fs::remove_file(path)?;
        }
        let mut index = self.read_index_unlocked();
        index.projects.retain(|m| m.id != safe_id);
        Self::sort_metas(&mut index.projects);
        self.write_index_unlocked(&index)?;
        Ok(index.projects)
    }

    pub fn toggle_favorite(
        &self,
        project_id: &str,
    ) -> Result<Vec<SavedProjectMeta>, PlatformError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;
        let safe_id = sanitize_id(project_id)?;
        let mut index = self.read_index_unlocked();
        let entry = index
            .projects
            .iter_mut()
            .find(|m| m.id == safe_id)
            .ok_or_else(|| PlatformError::Storage(format!("project '{}' not found", safe_id)))?;
        entry.favorite = !entry.favorite;
        Self::sort_metas(&mut index.projects);
        self.write_index_unlocked(&index)?;
        Ok(index.projects)
    }

    pub fn rename_project(
        &self,
        project_id: &str,
        new_title: &str,
    ) -> Result<(SkyDuetProject, SavedProjectMeta, Vec<SavedProjectMeta>), PlatformError> {
        let normalized_title = normalize_project_title(new_title)?;
        let safe_id = sanitize_id(project_id)?;
        if safe_id != project_id {
            return Err(PlatformError::Storage(format!(
                "invalid project_id '{}': only ASCII alphanumeric, '_' and '-' are allowed",
                project_id
            )));
        }

        let _guard = self
            .lock
            .lock()
            .map_err(|e| PlatformError::Storage(e.to_string()))?;

        let path = self.raw_project_file_path(&safe_id);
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
        project.meta.title = normalized_title.clone();

        let proj_json = serde_json::to_string_pretty(&project)?;
        fs::write(&path, proj_json)?;

        let mut index = self.read_index_unlocked();
        let now = now_epoch_ms();
        let updated_meta = if let Some(slot) = index.projects.iter_mut().find(|m| m.id == safe_id) {
            slot.title = normalized_title;
            slot.updated_at_ms = now;
            slot.clone()
        } else {
            let key_name = KEY_NAMES
                .get((project.tuning.target_key as usize) % KEY_NAMES.len())
                .copied()
                .unwrap_or("C")
                .to_string();
            let meta = SavedProjectMeta {
                id: safe_id.clone(),
                title: normalized_title,
                source_type: project.meta.source_type.clone(),
                duration_ms: project.meta.duration_ms,
                track_count: project.tracks.len(),
                play_mode: project.play_mode,
                best_key_name: key_name,
                favorite: false,
                updated_at_ms: now,
            };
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

pub fn default_drum_profile(instrument_id: &str) -> DrumInstrumentProfile {
    DrumInstrumentProfile {
        instrument_id: instrument_id.to_string(),
        pad_labels: default_drum_pad_labels(),
        gm_drum_map: default_gm_drum_map(),
    }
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
        for id in [
            "drum_prophecy",
            "drum_standard",
            "drum_fortune",
            "cymbals",
            "drum_large",
        ] {
            map.insert(id.to_string(), default_drum_profile(id));
        }
        map
    }

    fn read_map_unlocked(&self) -> BTreeMap<String, DrumInstrumentProfile> {
        let mut map = Self::seeded_defaults();
        if let Ok(raw) = fs::read_to_string(&self.file_path) {
            if let Ok(saved) = serde_json::from_str::<BTreeMap<String, DrumInstrumentProfile>>(&raw)
            {
                for (k, v) in saved {
                    map.insert(k, v);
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
        if profile.instrument_id.trim().is_empty() {
            return Err(PlatformError::Storage(
                "drum profile instrumentId cannot be empty".to_string(),
            ));
        }
        // Clamp all mapped key indices to 0..=7
        for pad in profile.gm_drum_map.values_mut() {
            *pad = (*pad).min(7);
        }

        let mut map = self.read_map_unlocked();
        map.insert(profile.instrument_id.clone(), profile);

        if let Some(parent) = self.file_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(&map)?;
        fs::write(&self.file_path, json)?;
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
        if let Some(parent) = self.file_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(&spots)?;
        fs::write(&self.file_path, json)?;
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
    const MAX_RETRIES: usize = 3;
    const RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(25);

    let mut attempt = 0usize;
    loop {
        match fs::read(path) {
            Ok(bytes) => return Ok(bytes),
            Err(_) if attempt < MAX_RETRIES => {
                attempt += 1;
                std::thread::sleep(RETRY_DELAY);
            }
            Err(err) => return Err(err),
        }
    }
}

/// Thread-safe local store for user-uploaded custom instrument icons (`data_dir/instrument_icons/`).
pub struct InstrumentIconStore {
    icons_dir: PathBuf,
    lock: Mutex<()>,
}

impl InstrumentIconStore {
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

    fn remove_existing_variants_unlocked(&self, instrument_id: &str) -> Result<(), String> {
        for ext in ALLOWED_ICON_EXTS {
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
        self.remove_existing_variants_unlocked(id)?;

        let target = self.icons_dir.join(format!("{}.{}", id, norm_ext));
        fs::write(&target, bytes).map_err(|e| format!("保存自定义图标失败: {}", e))?;

        Ok(format!("data:{};base64,{}", mime, encode_base64(bytes)))
    }

    pub fn remove_icon(&self, instrument_id: &str) -> Result<(), String> {
        let id = validate_instrument_id(instrument_id)?;
        let _guard = self.lock.lock().map_err(|e| e.to_string())?;
        if !self.icons_dir.exists() {
            return Ok(());
        }
        self.remove_existing_variants_unlocked(id)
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
            },
            play_mode: PlayMode::Duet,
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

        // Same ID sanitization rule as load_project
        let sanitized_lookup = store.project_file_path("../path_song_1");
        assert_eq!(sanitized_lookup, Some(resolved));

        store.delete_project("path_song_1").unwrap();
        assert!(store.project_file_path("path_song_1").is_none());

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
        assert!(initial.contains_key("drum_large"));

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

        let _ = fs::remove_dir_all(&dir);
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

        let _ = fs::remove_dir_all(&dir);
    }
}
