use crate::driver::PlatformError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant, UNIX_EPOCH};

/// Embedded Python CLI script extracted into `data_dir/ai_transcriber/` on first run.
pub const EMBEDDED_TRANSCRIBE_PY: &str =
    include_str!("../../../plugins/audio-transcriber/transcribe.py");

/// Embedded Python requirements manifest extracted alongside `transcribe.py`.
pub const EMBEDDED_REQUIREMENTS_TXT: &str =
    include_str!("../../../plugins/audio-transcriber/requirements.txt");

const CHINA_PYPI_MIRROR: &str = "https://pypi.tuna.tsinghua.edu.cn/simple";
const CHINA_UV_PYTHON_MIRROR: &str =
    "https://registry.npmmirror.com/-/binary/python-build-standalone";
const PYTORCH_CUDA_INDEX: &str = "https://download.pytorch.org/whl/cu121";

const SUPPORTED_AUDIO_EXTENSIONS: &[&str] = &["mp3", "wav", "flac", "m4a", "ogg"];

fn default_true() -> bool {
    true
}

fn default_mode() -> String {
    "multitrack".to_string()
}

fn default_min_note_ms() -> u64 {
    65
}

fn default_min_vel() -> u8 {
    32
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTranscriberStatus {
    pub installed: bool,
    pub installing: bool,
    pub busy: bool,
    pub python_path: Option<String>,
    pub uv_path: Option<String>,
    pub script_dir: String,
    #[serde(default)]
    pub runtime_dir: String,
    #[serde(default)]
    pub disk_usage_bytes: u64,
    pub has_demucs: bool,
    pub has_basic_pitch: bool,
    pub has_onnx: bool,
    pub has_ffmpeg: bool,
    pub gpu_available: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUninstallResult {
    pub freed_bytes: u64,
    pub status: AiTranscriberStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiInstallOptions {
    #[serde(default = "default_true")]
    pub use_china_mirror: bool,
    #[serde(default)]
    pub enable_cuda: bool,
}

impl Default for AiInstallOptions {
    fn default() -> Self {
        Self {
            use_china_mirror: true,
            enable_cuda: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTranscribeOptions {
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default = "default_min_note_ms")]
    pub min_note_ms: u64,
    #[serde(default = "default_min_vel")]
    pub min_vel: u8,
}

impl Default for AiTranscribeOptions {
    fn default() -> Self {
        Self {
            mode: default_mode(),
            min_note_ms: default_min_note_ms(),
            min_vel: default_min_vel(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProgressEvent {
    pub task: String,
    pub stage: String,
    pub progress: u8,
    pub message: String,
    pub done: bool,
    pub error: Option<String>,
}

/// Structured JSON-Lines record emitted by `transcribe.py` on stdout.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeProgressLine {
    pub stage: String,
    pub progress: u8,
    pub message: String,
    #[serde(default)]
    pub midi_path: Option<String>,
    #[serde(default)]
    pub bpm: Option<f64>,
    #[serde(default)]
    pub track_count: Option<u32>,
    #[serde(default)]
    pub filtered_short_notes: Option<u32>,
}

impl TranscribeProgressLine {
    pub fn into_progress_event(self) -> AiProgressEvent {
        let is_error = self.stage == "error";
        let is_done = self.stage == "done" || is_error;
        let error = if is_error {
            Some(self.message.clone())
        } else {
            None
        };
        AiProgressEvent {
            task: "transcribe".to_string(),
            stage: self.stage,
            progress: self.progress.min(100),
            message: self.message,
            done: is_done,
            error,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelfCheckJson {
    #[serde(default)]
    fast: bool,
    #[serde(default)]
    onnxruntime: bool,
    #[serde(default)]
    basic_pitch: bool,
    #[serde(default)]
    demucs: bool,
    #[serde(default)]
    ffmpeg_available: bool,
    #[serde(default)]
    gpu_available: bool,
}

const PROBE_CACHE_FILENAME: &str = "probe_cache.json";
const PROBE_NEGATIVE_CACHE_FILENAME: &str = "probe_negative_cache.json";
const NEGATIVE_PROBE_CACHE_TTL_SECS: u64 = 60;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct VenvFingerprint {
    modified_secs: u64,
    modified_nanos: u32,
    size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeCacheFile {
    fingerprint: VenvFingerprint,
    #[serde(default)]
    fast_probe: bool,
    status: AiTranscriberStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NegativeProbeCacheFile {
    cached_at_secs: u64,
    has_python: bool,
    venv_fingerprint: Option<VenvFingerprint>,
    status: AiTranscriberStatus,
}

fn now_epoch_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn probe_cache_path_in(runtime_root: &Path) -> PathBuf {
    runtime_root.join(PROBE_CACHE_FILENAME)
}

fn negative_probe_cache_path_in(runtime_root: &Path) -> PathBuf {
    runtime_root.join(PROBE_NEGATIVE_CACHE_FILENAME)
}

fn read_venv_fingerprint(runtime_root: &Path) -> Option<VenvFingerprint> {
    let cfg_path = runtime_root.join(".venv").join("pyvenv.cfg");
    let meta = fs::metadata(&cfg_path).ok()?;
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).unwrap_or_default();
    Some(VenvFingerprint {
        modified_secs: dur.as_secs(),
        modified_nanos: dur.subsec_nanos(),
        size_bytes: meta.len(),
    })
}

fn read_probe_cache(runtime_root: &Path) -> Option<ProbeCacheFile> {
    let raw = fs::read_to_string(probe_cache_path_in(runtime_root)).ok()?;
    serde_json::from_str::<ProbeCacheFile>(&raw).ok()
}

fn write_probe_cache(
    runtime_root: &Path,
    fingerprint: VenvFingerprint,
    fast_probe: bool,
    status: &AiTranscriberStatus,
) {
    // Never let a `--self-check --fast` result (which intentionally skips torch/ONNX GPU probing)
    // downgrade a same-fingerprint verified full-probe cache entry.
    if fast_probe {
        if let Some(existing) = read_probe_cache(runtime_root) {
            if existing.fingerprint == fingerprint
                && existing.status.installed
                && !existing.fast_probe
            {
                return;
            }
        }
    }
    let cache = ProbeCacheFile {
        fingerprint,
        fast_probe,
        status: status.clone(),
    };
    if let Ok(json) = serde_json::to_string_pretty(&cache) {
        let _ = fs::write(probe_cache_path_in(runtime_root), json);
    }
}

fn read_valid_negative_probe_cache(
    runtime_root: &Path,
    has_python: bool,
    venv_fingerprint: Option<&VenvFingerprint>,
) -> Option<AiTranscriberStatus> {
    let raw = fs::read_to_string(negative_probe_cache_path_in(runtime_root)).ok()?;
    let cache = serde_json::from_str::<NegativeProbeCacheFile>(&raw).ok()?;
    let now = now_epoch_secs();
    if now.saturating_sub(cache.cached_at_secs) > NEGATIVE_PROBE_CACHE_TTL_SECS {
        return None;
    }
    if cache.has_python != has_python || cache.venv_fingerprint.as_ref() != venv_fingerprint {
        return None;
    }
    Some(cache.status)
}

fn write_negative_probe_cache(
    runtime_root: &Path,
    has_python: bool,
    venv_fingerprint: Option<VenvFingerprint>,
    status: &AiTranscriberStatus,
) {
    // Only persist negative cache if the runtime root already exists on disk;
    // never create empty folders for users who never installed the AI plugin.
    if !runtime_root.is_dir() {
        return;
    }
    let cache = NegativeProbeCacheFile {
        cached_at_secs: now_epoch_secs(),
        has_python,
        venv_fingerprint,
        status: status.clone(),
    };
    if let Ok(json) = serde_json::to_string_pretty(&cache) {
        let _ = fs::write(negative_probe_cache_path_in(runtime_root), json);
    }
}

fn clear_positive_probe_cache(runtime_root: &Path) {
    let path = probe_cache_path_in(runtime_root);
    if path.exists() {
        let _ = fs::remove_file(path);
    }
}

fn clear_negative_probe_cache(runtime_root: &Path) {
    let path = negative_probe_cache_path_in(runtime_root);
    if path.exists() {
        let _ = fs::remove_file(path);
    }
}

fn clear_probe_cache(runtime_root: &Path) {
    clear_positive_probe_cache(runtime_root);
    clear_negative_probe_cache(runtime_root);
}

/// Returns the default standalone persistent AI runtime root directory outside the
/// app-specific data directory so OS installers/uninstallers (such as Windows NSIS
/// `RmDir /r`) do not wipe multi-GB Python/model caches during app upgrades or reinstalls.
pub fn default_shared_ai_root() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(|local| PathBuf::from(local).join("SkyDuet-AI"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(|home| {
                PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join("SkyDuet-AI")
            })
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(xdg).join("SkyDuet-AI"));
        }
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(|home| {
                PathBuf::from(home)
                    .join(".local")
                    .join("share")
                    .join("SkyDuet-AI")
            })
    }
}

/// Resolves the AI runtime root directory with optional standalone `shared_root`.
///
/// Priority when `shared_root` is `Some(shared)`:
/// 1. If `shared/.venv` exists -> use `shared`.
/// 2. Else if legacy `data_dir/ai_transcriber/.venv` exists -> keep using legacy dir
///    so existing users are not forced to re-download gigabytes of dependencies.
/// 3. Else (fresh install) -> use `shared`.
///
/// When `shared_root` is `None` (e.g. isolated unit tests), returns `data_dir/ai_transcriber`.
pub fn plugin_root_dir_with_shared(data_dir: &Path, shared_root: Option<&Path>) -> PathBuf {
    let legacy = data_dir.join("ai_transcriber");
    if let Some(shared) = shared_root {
        if shared.join(".venv").exists() {
            return shared.to_path_buf();
        }
        if legacy.join(".venv").exists() {
            return legacy;
        }
        return shared.to_path_buf();
    }
    legacy
}

/// Returns the legacy root folder `data_dir/ai_transcriber`.
pub fn plugin_root_dir(data_dir: &Path) -> PathBuf {
    plugin_root_dir_with_shared(data_dir, None)
}

fn venv_python_path_in(runtime_root: &Path) -> PathBuf {
    let venv_dir = runtime_root.join(".venv");
    #[cfg(target_os = "windows")]
    {
        venv_dir.join("Scripts").join("python.exe")
    }
    #[cfg(not(target_os = "windows"))]
    {
        venv_dir.join("bin").join("python")
    }
}

/// Returns the isolated `.venv` Python interpreter path for the current OS.
pub fn venv_python_path_with_shared(data_dir: &Path, shared_root: Option<&Path>) -> PathBuf {
    venv_python_path_in(&plugin_root_dir_with_shared(data_dir, shared_root))
}

/// Returns the isolated `.venv` Python interpreter path under `data_dir/ai_transcriber`.
pub fn venv_python_path(data_dir: &Path) -> PathBuf {
    venv_python_path_with_shared(data_dir, None)
}

fn bundled_uv_path_in(runtime_root: &Path) -> PathBuf {
    let bin_dir = runtime_root.join("bin");
    #[cfg(target_os = "windows")]
    {
        bin_dir.join("uv.exe")
    }
    #[cfg(not(target_os = "windows"))]
    {
        bin_dir.join("uv")
    }
}

/// Returns the isolated bundled `uv` executable path under the resolved runtime root.
pub fn bundled_uv_path_with_shared(data_dir: &Path, shared_root: Option<&Path>) -> PathBuf {
    bundled_uv_path_in(&plugin_root_dir_with_shared(data_dir, shared_root))
}

/// Returns the isolated bundled `uv` executable path under `data_dir/ai_transcriber/bin`.
pub fn bundled_uv_path(data_dir: &Path) -> PathBuf {
    bundled_uv_path_with_shared(data_dir, None)
}

/// Configures environment variables so Python binaries, uv package caches, and AI model
/// weights (PyTorch/Demucs, HuggingFace, XDG) persist inside `runtime_root`, and forces
/// UTF-8 I/O to eliminate Windows GBK decoding crashes on Chinese filenames and console logs.
fn apply_runtime_env(cmd: &mut Command, runtime_root: &Path) {
    let models_cache = runtime_root.join("models_cache");
    cmd.env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("TORCH_HOME", models_cache.join("torch"))
        .env("HF_HOME", models_cache.join("huggingface"))
        .env("XDG_CACHE_HOME", models_cache.join("xdg"))
        .env("UV_CACHE_DIR", runtime_root.join("uv_cache"))
        .env("UV_PYTHON_INSTALL_DIR", runtime_root.join("python"));
}

/// Safely computes the recursive disk usage in bytes for `path`, skipping symlinks to
/// avoid cycles and returning `0` when `path` does not exist.
pub fn compute_dir_size_bytes(path: &Path) -> u64 {
    let Ok(root_meta) = fs::symlink_metadata(path) else {
        return 0;
    };
    if root_meta.file_type().is_symlink() {
        return 0;
    }
    if root_meta.is_file() {
        return root_meta.len();
    }
    if !root_meta.is_dir() {
        return 0;
    }

    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let entry_path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&entry_path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(entry_path);
            } else if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn collect_ai_runtime_dirs(data_dir: &Path, shared_root: Option<&Path>) -> Vec<PathBuf> {
    let legacy = data_dir.join("ai_transcriber");
    let mut dirs = Vec::new();
    if let Some(shared) = shared_root {
        dirs.push(shared.to_path_buf());
        let same_path = if shared == legacy {
            true
        } else {
            match (fs::canonicalize(shared), fs::canonicalize(&legacy)) {
                (Ok(a), Ok(b)) => a == b,
                _ => false,
            }
        };
        if !same_path {
            dirs.push(legacy);
        }
    } else {
        dirs.push(legacy);
    }
    dirs
}

fn total_ai_disk_usage_bytes(data_dir: &Path, shared_root: Option<&Path>) -> u64 {
    collect_ai_runtime_dirs(data_dir, shared_root)
        .into_iter()
        .map(|dir| compute_dir_size_bytes(&dir))
        .fold(0u64, u64::saturating_add)
}

fn is_safe_ai_uninstall_dir(path: &Path) -> bool {
    if path.as_os_str().is_empty() {
        return false;
    }
    if path.parent().is_none()
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    let has_non_empty_parent = path
        .parent()
        .map(|p| !p.as_os_str().is_empty())
        .unwrap_or(false);
    if !has_non_empty_parent {
        return false;
    }
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    name.contains("SkyDuet-AI") || name.contains("ai_transcriber")
}

fn uv_binary_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "uv.exe"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "uv"
    }
}

/// Prevents spawning a visible console window on Windows for background sidecar commands.
fn configure_background_command(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cmd;
    }
}

/// Returns `true` if `filename` has a supported audio extension (`.mp3`/`.wav`/`.flac`/`.m4a`/`.ogg`).
pub fn is_supported_audio_ext(filename: &str) -> bool {
    Path::new(filename)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            let lower = ext.to_ascii_lowercase();
            SUPPORTED_AUDIO_EXTENSIONS.contains(&lower.as_str())
        })
        .unwrap_or(false)
}

/// Parses a single JSON-Lines progress message emitted by `transcribe.py`.
pub fn parse_transcribe_progress_line(line: &str) -> Option<TranscribeProgressLine> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    serde_json::from_str::<TranscribeProgressLine>(trimmed).ok()
}

fn ensure_plugin_files_in(script_dir: &Path) -> Result<PathBuf, PlatformError> {
    fs::create_dir_all(script_dir)?;

    let script_path = script_dir.join("transcribe.py");
    let should_write_script = fs::read_to_string(&script_path)
        .map(|existing| existing != EMBEDDED_TRANSCRIBE_PY)
        .unwrap_or(true);
    if should_write_script {
        fs::write(&script_path, EMBEDDED_TRANSCRIBE_PY)?;
    }

    let req_path = script_dir.join("requirements.txt");
    let should_write_req = fs::read_to_string(&req_path)
        .map(|existing| existing != EMBEDDED_REQUIREMENTS_TXT)
        .unwrap_or(true);
    if should_write_req {
        fs::write(&req_path, EMBEDDED_REQUIREMENTS_TXT)?;
    }

    Ok(script_dir.to_path_buf())
}

/// Extracts the latest embedded `transcribe.py` and `requirements.txt` into the resolved AI runtime directory.
pub fn ensure_plugin_files_with_shared(
    data_dir: &Path,
    shared_root: Option<&Path>,
) -> Result<PathBuf, PlatformError> {
    let script_dir = plugin_root_dir_with_shared(data_dir, shared_root);
    ensure_plugin_files_in(&script_dir)
}

/// Extracts the latest embedded `transcribe.py` and `requirements.txt` into `data_dir/ai_transcriber/`.
pub fn ensure_plugin_files(data_dir: &Path) -> Result<PathBuf, PlatformError> {
    ensure_plugin_files_with_shared(data_dir, None)
}

fn find_uv_binary_in(runtime_root: &Path) -> Option<PathBuf> {
    let bundled = bundled_uv_path_in(runtime_root);
    if bundled.is_file() {
        return Some(bundled);
    }

    let bin_name = uv_binary_name();

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let cand = dir.join(bin_name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }

    #[cfg(target_os = "windows")]
    let home_dir = std::env::var_os("USERPROFILE").map(PathBuf::from);
    #[cfg(not(target_os = "windows"))]
    let home_dir = std::env::var_os("HOME").map(PathBuf::from);

    if let Some(home) = home_dir {
        for rel in [
            PathBuf::from(".local").join("bin").join(bin_name),
            PathBuf::from(".cargo").join("bin").join(bin_name),
        ] {
            let cand = home.join(rel);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }

    None
}

/// Searches for `uv` in the resolved plugin directory, standard user paths, and system `PATH`.
pub fn find_uv_binary_with_shared(data_dir: &Path, shared_root: Option<&Path>) -> Option<PathBuf> {
    let runtime_root = plugin_root_dir_with_shared(data_dir, shared_root);
    find_uv_binary_in(&runtime_root)
}

/// Searches for `uv` in the isolated plugin directory, standard user paths, and system `PATH`.
pub fn find_uv_binary(data_dir: &Path) -> Option<PathBuf> {
    find_uv_binary_with_shared(data_dir, None)
}

/// Terminates a spawned child process and, on Windows, its entire descendant process tree
/// (`taskkill /F /T /PID <pid>`) so grandchildren like `demucs`, `ffmpeg`, or `uv` cannot
/// linger or keep inherited stdio pipes open after timeout/cancellation.
fn terminate_child_process_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let pid = child.id().to_string();
        let mut kill_cmd = Command::new("taskkill");
        kill_cmd
            .args(["/F", "/T", "/PID", &pid])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_background_command(&mut kill_cmd);
        let _ = kill_cmd.status();
    }
    let _ = child.kill();
}

/// Polls `child.try_wait()` up to `timeout` so reaping a killed/exiting process never
/// blocks indefinitely if OS process teardown stalls.
fn wait_child_with_timeout(
    child: &mut Child,
    timeout: Duration,
) -> std::io::Result<Option<ExitStatus>> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(Some(status));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(None);
        }
        thread::sleep(remaining.min(Duration::from_millis(20)));
    }
}

/// Spawns a background reader thread that reads raw bytes from `reader`, splits lines on `\n` or
/// `\r`, and decodes each line with `String::from_utf8_lossy`.
///
/// Unlike `BufReader::lines()`, invalid UTF-8 bytes (such as GBK/CP936 console errors on Chinese
/// Windows) never terminate the read loop or prematurely close the pipe (which would otherwise
/// drop subsequent output or trigger `BrokenPipeError` in the child process).
fn spawn_lossy_line_reader<R: Read + Send + 'static>(mut reader: R) -> mpsc::Receiver<String> {
    let (tx, rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut pending: Vec<u8> = Vec::new();
        let mut prev_was_cr = false;

        loop {
            match reader.read(&mut buf) {
                Ok(0) => {
                    if !pending.is_empty() {
                        let line = String::from_utf8_lossy(&pending).into_owned();
                        let _ = tx.send(line);
                    }
                    break;
                }
                Ok(n) => {
                    for &b in &buf[..n] {
                        if b == b'\r' {
                            let line = String::from_utf8_lossy(&pending).into_owned();
                            pending.clear();
                            prev_was_cr = true;
                            if tx.send(line).is_err() {
                                return;
                            }
                        } else if b == b'\n' {
                            if prev_was_cr && pending.is_empty() {
                                prev_was_cr = false;
                                continue;
                            }
                            prev_was_cr = false;
                            let line = String::from_utf8_lossy(&pending).into_owned();
                            pending.clear();
                            if tx.send(line).is_err() {
                                return;
                            }
                        } else {
                            prev_was_cr = false;
                            pending.push(b);
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    if !pending.is_empty() {
                        let line = String::from_utf8_lossy(&pending).into_owned();
                        let _ = tx.send(line);
                    }
                    break;
                }
            }
        }
    });
    rx
}

fn push_tail_line(tail: &mut Vec<String>, line: String, max_lines: usize) {
    if !line.trim().is_empty() {
        tail.push(line);
        if tail.len() > max_lines {
            tail.remove(0);
        }
    }
}

fn drain_tail_lines_nonblocking(
    rx: &mut Option<mpsc::Receiver<String>>,
    tail: &mut Vec<String>,
    max_lines: usize,
) {
    let mut disconnected = false;
    if let Some(receiver) = rx.as_ref() {
        loop {
            match receiver.try_recv() {
                Ok(line) => push_tail_line(tail, line, max_lines),
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    disconnected = true;
                    break;
                }
            }
        }
    }
    if disconnected {
        *rx = None;
    }
}

fn drain_lines_until<F>(rx: &mut Option<mpsc::Receiver<String>>, deadline: Instant, mut on_line: F)
where
    F: FnMut(String),
{
    loop {
        let mut disconnected = false;
        if let Some(receiver) = rx.as_ref() {
            loop {
                match receiver.try_recv() {
                    Ok(line) => on_line(line),
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => {
                        disconnected = true;
                        break;
                    }
                }
            }
        }
        if disconnected {
            *rx = None;
            break;
        }
        let Some(receiver) = rx.as_ref() else {
            break;
        };
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match receiver.recv_timeout(remaining) {
            Ok(line) => on_line(line),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                *rx = None;
                break;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => break,
        }
    }
}

fn drain_tail_lines_until(
    rx: &mut Option<mpsc::Receiver<String>>,
    tail: &mut Vec<String>,
    max_lines: usize,
    deadline: Instant,
) {
    drain_lines_until(rx, deadline, |line| push_tail_line(tail, line, max_lines));
}

fn spawn_pipe_reader<R: Read + Send + 'static>(mut reader: R) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    rx
}

fn collect_pipe_until(rx: Option<mpsc::Receiver<Vec<u8>>>, deadline: Instant) -> (String, bool) {
    let Some(rx) = rx else {
        return (String::new(), false);
    };
    let mut bytes = Vec::new();
    let mut timed_out = false;

    loop {
        loop {
            match rx.try_recv() {
                Ok(chunk) => bytes.extend_from_slice(&chunk),
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    return (String::from_utf8_lossy(&bytes).into_owned(), false);
                }
            }
        }

        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            timed_out = true;
            break;
        }
        match rx.recv_timeout(remaining) {
            Ok(chunk) => bytes.extend_from_slice(&chunk),
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                timed_out = true;
                break;
            }
        }
    }

    (String::from_utf8_lossy(&bytes).into_owned(), timed_out)
}

const SELF_CHECK_TIMEOUT_PREFIX: &str = "self-check timed out";

fn is_self_check_timeout_error(err: &PlatformError) -> bool {
    matches!(err, PlatformError::Transcriber(msg) if msg.starts_with(SELF_CHECK_TIMEOUT_PREFIX))
}

/// Runs a short-lived command with a hard timeout so status probing never blocks the UI,
/// even if a grandchild process inherits stdout/stderr pipe handles and keeps them open.
fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
) -> Result<(bool, String, String), PlatformError> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    configure_background_command(cmd);

    let mut child = cmd.spawn().map_err(|e| {
        PlatformError::Transcriber(format!("failed to spawn self-check process: {}", e))
    })?;

    let stdout_rx = child.stdout.take().map(spawn_pipe_reader);
    let stderr_rx = child.stderr.take().map(spawn_pipe_reader);

    let start = Instant::now();
    let status = loop {
        match child.try_wait()? {
            Some(st) => break st,
            None => {
                if start.elapsed() >= timeout {
                    terminate_child_process_tree(&mut child);
                    let _ = wait_child_with_timeout(&mut child, Duration::from_millis(500));
                    let drain_deadline = Instant::now() + Duration::from_millis(200);
                    let (_out, out_timed_out) = collect_pipe_until(stdout_rx, drain_deadline);
                    let (_err, err_timed_out) = collect_pipe_until(stderr_rx, drain_deadline);
                    let msg = if out_timed_out || err_timed_out {
                        "self-check timed out (pipe drain aborted because child/grandchild kept stdio open)"
                    } else {
                        "self-check timed out"
                    };
                    return Err(PlatformError::Transcriber(msg.to_string()));
                }
                thread::sleep(Duration::from_millis(40));
            }
        }
    };

    let drain_deadline = Instant::now() + Duration::from_millis(500);
    let (stdout, out_timed_out) = collect_pipe_until(stdout_rx, drain_deadline);
    let (mut stderr, err_timed_out) = collect_pipe_until(stderr_rx, drain_deadline);
    if out_timed_out || err_timed_out {
        if !stderr.is_empty() && !stderr.ends_with('\n') {
            stderr.push('\n');
        }
        stderr.push_str("[pipe drain timed out after 500ms; descendant may still hold stdio]");
    }

    Ok((status.success(), stdout, stderr))
}

/// Non-blocking fast diagnostic status snapshot for feedback/diagnostic report generation.
///
/// Strictly reads only existing `probe_cache.json` (and negative cache if present) plus lightweight
/// path existence checks. NEVER recursively scans directory sizes (`compute_dir_size_bytes`) and
/// NEVER spawns `python` or any other subprocess, guaranteeing `< 50ms` latency.
pub fn probe_status_fast_for_diagnostics(
    data_dir: &Path,
    shared_root: Option<&Path>,
) -> AiTranscriberStatus {
    let runtime_root = plugin_root_dir_with_shared(data_dir, shared_root);
    let runtime_dir_str = runtime_root.to_string_lossy().to_string();
    let python_exe = venv_python_path_in(&runtime_root);
    let has_python = python_exe.is_file();
    let current_fp = read_venv_fingerprint(&runtime_root);

    if has_python {
        if let (Some(fp), Some(cached)) = (current_fp.as_ref(), read_probe_cache(&runtime_root)) {
            if &cached.fingerprint == fp && cached.status.installed {
                return cached.status;
            }
        }
    }

    if let Some(cached_neg) =
        read_valid_negative_probe_cache(&runtime_root, has_python, current_fp.as_ref())
    {
        return cached_neg;
    }

    let uv_path = find_uv_binary_in(&runtime_root).map(|p| p.to_string_lossy().to_string());
    if !has_python {
        return AiTranscriberStatus {
            installed: false,
            installing: false,
            busy: false,
            python_path: None,
            uv_path,
            script_dir: runtime_dir_str.clone(),
            runtime_dir: runtime_dir_str,
            disk_usage_bytes: 0,
            has_demucs: false,
            has_basic_pitch: false,
            has_onnx: false,
            has_ffmpeg: false,
            gpu_available: false,
            message: "尚未安装 AI 扒谱插件运行环境（快速诊断）".to_string(),
        };
    }

    AiTranscriberStatus {
        installed: false,
        installing: false,
        busy: false,
        python_path: Some(python_exe.to_string_lossy().to_string()),
        uv_path,
        script_dir: runtime_dir_str.clone(),
        runtime_dir: runtime_dir_str,
        disk_usage_bytes: 0,
        has_demucs: false,
        has_basic_pitch: false,
        has_onnx: false,
        has_ffmpeg: false,
        gpu_available: false,
        message: "检测到本地 Python 虚拟环境，但尚无有效自检缓存（快速诊断已跳过子进程探测）"
            .to_string(),
    }
}

/// Probes whether the isolated AI transcriber Python runtime and dependencies are installed,
/// with `probe_cache.json` fast-path caching keyed on `.venv/pyvenv.cfg` mtime + size, plus
/// a short-TTL (60s) negative cache (`probe_negative_cache.json`) so leftover or incomplete
/// directories do not repeatedly block cold startup with recursive disk scans or Python spawns.
///
/// - When `!force_refresh` and `probe_cache.json` matches the current `.venv/pyvenv.cfg`
///   fingerprint with `installed == true`, returns immediately without spawning Python
///   or recursively traversing `.venv` disk usage.
/// - When `!force_refresh` and `probe_negative_cache.json` matches the current venv state within
///   the 60s TTL, returns immediately without re-scanning disk or spawning Python.
/// - On cache miss (`!force_refresh`), invokes `transcribe.py --self-check --fast`
///   (falling back to `--self-check` if an older script does not accept `--fast`).
/// - When `force_refresh == true`, bypasses all caches, runs full `--self-check`, and refreshes
///   `disk_usage_bytes`.
pub fn probe_status_cached(
    data_dir: &Path,
    shared_root: Option<&Path>,
    force_refresh: bool,
) -> AiTranscriberStatus {
    probe_status_cached_with_timeout(
        data_dir,
        shared_root,
        force_refresh,
        Duration::from_secs(15),
    )
}

fn probe_status_cached_with_timeout(
    data_dir: &Path,
    shared_root: Option<&Path>,
    force_refresh: bool,
    probe_timeout: Duration,
) -> AiTranscriberStatus {
    let runtime_root = plugin_root_dir_with_shared(data_dir, shared_root);
    let runtime_dir_str = runtime_root.to_string_lossy().to_string();
    let python_exe = venv_python_path_in(&runtime_root);
    let current_fp = read_venv_fingerprint(&runtime_root);

    if !python_exe.is_file() {
        if !force_refresh {
            if let Some(cached_neg) =
                read_valid_negative_probe_cache(&runtime_root, false, current_fp.as_ref())
            {
                return cached_neg;
            }
        }
        clear_probe_cache(&runtime_root);
        let uv_path = find_uv_binary_in(&runtime_root).map(|p| p.to_string_lossy().to_string());
        let disk_usage_bytes = total_ai_disk_usage_bytes(data_dir, shared_root);
        let status = AiTranscriberStatus {
            installed: false,
            installing: false,
            busy: false,
            python_path: None,
            uv_path,
            script_dir: runtime_dir_str.clone(),
            runtime_dir: runtime_dir_str,
            disk_usage_bytes,
            has_demucs: false,
            has_basic_pitch: false,
            has_onnx: false,
            has_ffmpeg: false,
            gpu_available: false,
            message: "尚未安装 AI 扒谱插件运行环境，点击一键安装后即可将 MP3/WAV 自动转为多轨 MIDI"
                .to_string(),
        };
        write_negative_probe_cache(&runtime_root, false, current_fp, &status);
        return status;
    }

    let existing_positive_cache = read_probe_cache(&runtime_root);
    let mut upgrade_from_fast_cache = false;
    if !force_refresh {
        if let (Some(fp), Some(cached)) = (current_fp.as_ref(), existing_positive_cache.as_ref()) {
            if &cached.fingerprint == fp && cached.status.installed {
                if !cached.fast_probe {
                    return cached.status.clone();
                }
                // Cold-start previously ran `--self-check --fast` (which skips GPU probing);
                // upgrade once via full `--self-check` so `gpu_available` is verified accurately.
                upgrade_from_fast_cache = true;
            }
        }
        if !upgrade_from_fast_cache {
            if let Some(cached_neg) =
                read_valid_negative_probe_cache(&runtime_root, true, current_fp.as_ref())
            {
                return cached_neg;
            }
        }
    }

    clear_negative_probe_cache(&runtime_root);
    let uv_path = find_uv_binary_in(&runtime_root).map(|p| p.to_string_lossy().to_string());
    let script_dir = ensure_plugin_files_in(&runtime_root).unwrap_or_else(|_| runtime_root.clone());
    let script_dir_str = script_dir.to_string_lossy().to_string();
    let disk_usage_bytes = total_ai_disk_usage_bytes(data_dir, shared_root);
    let python_str = python_exe.to_string_lossy().to_string();
    let script_path = script_dir.join("transcribe.py");

    let run_check = |use_fast: bool| {
        let mut cmd = Command::new(&python_exe);
        cmd.arg(&script_path).arg("--self-check");
        if use_fast {
            cmd.arg("--fast");
        }
        apply_runtime_env(&mut cmd, &runtime_root);
        run_command_with_timeout(&mut cmd, probe_timeout)
    };

    let (used_fast_arg, check_res) = if !force_refresh && !upgrade_from_fast_cache {
        match run_check(true) {
            Ok((false, _out, ref err)) if err.contains("unrecognized arguments: --fast") => {
                (false, run_check(false))
            }
            other => (true, other),
        }
    } else {
        (false, run_check(false))
    };

    // If a background upgrade from a valid same-fingerprint `fast_probe: true` cache times out
    // during full `--self-check` (e.g. cold HDD / antivirus scanning torch import), preserve the
    // existing valid positive cache rather than clearing it or writing a negative cache.
    if upgrade_from_fast_cache {
        if let Err(ref err) = check_res {
            if is_self_check_timeout_error(err) {
                if let (Some(fp), Some(cached)) =
                    (current_fp.as_ref(), existing_positive_cache.as_ref())
                {
                    if &cached.fingerprint == fp && cached.status.installed {
                        let mut preserved = cached.status.clone();
                        preserved.disk_usage_bytes = disk_usage_bytes;
                        return preserved;
                    }
                }
            }
        }
    }

    let mut is_fast_probe = used_fast_arg;
    let status = match check_res {
        Ok((true, stdout, _stderr)) => {
            let parsed = stdout
                .lines()
                .rev()
                .find_map(|line| serde_json::from_str::<SelfCheckJson>(line.trim()).ok());
            match parsed {
                Some(check) => {
                    is_fast_probe = used_fast_arg || check.fast;
                    let core_installed =
                        check.onnxruntime && check.basic_pitch && check.ffmpeg_available;
                    // `--self-check --fast` skips torch/CUDA probing and always emits gpuAvailable=false.
                    // Only preserve `gpu_available` from a SAME-fingerprint verified full-probe cache;
                    // never leak stale GPU status across `.venv` fingerprint rebuilds.
                    let preserved_gpu = is_fast_probe
                        && !check.gpu_available
                        && current_fp.as_ref().is_some_and(|fp| {
                            existing_positive_cache.as_ref().is_some_and(|c| {
                                &c.fingerprint == fp
                                    && c.status.installed
                                    && !c.fast_probe
                                    && c.status.gpu_available
                            })
                        });
                    let effective_gpu = check.gpu_available || preserved_gpu;
                    let message = if core_installed && check.demucs {
                        if effective_gpu {
                            "AI 扒谱插件已就绪（支持 Demucs 四轨分离 + GPU 加速）".to_string()
                        } else {
                            "AI 扒谱插件已就绪（支持 Demucs 四轨分离与快速扒谱）".to_string()
                        }
                    } else if core_installed {
                        "AI 扒谱插件部分就绪（缺少 Demucs，仅支持快速单轨模式）".to_string()
                    } else {
                        "AI 扒谱依赖不完整，请重新执行一键安装".to_string()
                    };

                    AiTranscriberStatus {
                        installed: core_installed,
                        installing: false,
                        busy: false,
                        python_path: Some(python_str),
                        uv_path,
                        script_dir: script_dir_str,
                        runtime_dir: runtime_dir_str,
                        disk_usage_bytes,
                        has_demucs: check.demucs,
                        has_basic_pitch: check.basic_pitch,
                        has_onnx: check.onnxruntime,
                        has_ffmpeg: check.ffmpeg_available,
                        gpu_available: effective_gpu,
                        message,
                    }
                }
                None => AiTranscriberStatus {
                    installed: false,
                    installing: false,
                    busy: false,
                    python_path: Some(python_str),
                    uv_path,
                    script_dir: script_dir_str,
                    runtime_dir: runtime_dir_str,
                    disk_usage_bytes,
                    has_demucs: false,
                    has_basic_pitch: false,
                    has_onnx: false,
                    has_ffmpeg: false,
                    gpu_available: false,
                    message: "AI 插件自检输出解析失败，请重新安装运行环境".to_string(),
                },
            }
        }
        Ok((false, _stdout, stderr)) => AiTranscriberStatus {
            installed: false,
            installing: false,
            busy: false,
            python_path: Some(python_str),
            uv_path,
            script_dir: script_dir_str,
            runtime_dir: runtime_dir_str,
            disk_usage_bytes,
            has_demucs: false,
            has_basic_pitch: false,
            has_onnx: false,
            has_ffmpeg: false,
            gpu_available: false,
            message: format!(
                "AI 插件自检失败，请重新安装: {}",
                stderr.lines().last().unwrap_or("unknown error")
            ),
        },
        Err(err) => AiTranscriberStatus {
            installed: false,
            installing: false,
            busy: false,
            python_path: Some(python_str),
            uv_path,
            script_dir: script_dir_str,
            runtime_dir: runtime_dir_str,
            disk_usage_bytes,
            has_demucs: false,
            has_basic_pitch: false,
            has_onnx: false,
            has_ffmpeg: false,
            gpu_available: false,
            message: format!("AI 插件状态探测异常: {}", err),
        },
    };

    if status.installed {
        clear_negative_probe_cache(&runtime_root);
        if let Some(fp) = current_fp {
            write_probe_cache(&runtime_root, fp, is_fast_probe, &status);
        }
    } else {
        clear_positive_probe_cache(&runtime_root);
        write_negative_probe_cache(&runtime_root, true, current_fp, &status);
    }

    status
}

/// Probes whether the isolated AI transcriber Python runtime and dependencies are installed,
/// using optional standalone `shared_root` and fast `probe_cache.json` lookup when valid.
pub fn probe_status_with_shared(
    data_dir: &Path,
    shared_root: Option<&Path>,
) -> AiTranscriberStatus {
    probe_status_cached(data_dir, shared_root, false)
}

/// Probes whether the isolated AI transcriber Python runtime and dependencies are installed.
pub fn probe_status(data_dir: &Path) -> AiTranscriberStatus {
    probe_status_with_shared(data_dir, None)
}

/// Safely removes offline AI runtime directories (`shared_root` and legacy `data_dir/ai_transcriber`),
/// returning total freed bytes and the refreshed status.
pub fn uninstall_runtime_with_shared(
    data_dir: &Path,
    shared_root: Option<&Path>,
) -> Result<AiUninstallResult, PlatformError> {
    let targets = collect_ai_runtime_dirs(data_dir, shared_root);
    for target in &targets {
        if !is_safe_ai_uninstall_dir(target) {
            return Err(PlatformError::Transcriber(format!(
                "安全校验拒绝删除非 AI 运行环境目录: {}",
                target.display()
            )));
        }
    }

    let mut freed_bytes = 0u64;
    for target in &targets {
        clear_probe_cache(target);
        if !target.exists() {
            continue;
        }
        freed_bytes = freed_bytes.saturating_add(compute_dir_size_bytes(target));
        fs::remove_dir_all(target).map_err(|e| {
            PlatformError::Transcriber(format!(
                "删除离线 AI 目录失败 ({}): {}",
                target.display(),
                e
            ))
        })?;
    }

    let status = probe_status_cached(data_dir, shared_root, true);
    Ok(AiUninstallResult {
        freed_bytes,
        status,
    })
}

fn check_cancelled(cancel_flag: &AtomicBool, action: &str) -> Result<(), PlatformError> {
    if cancel_flag.load(Ordering::SeqCst) {
        return Err(PlatformError::Transcriber(format!("已取消{}", action)));
    }
    Ok(())
}

/// Runs a subprocess while polling `cancel_flag` every 120ms so cancellation kills the entire
/// process tree promptly and pipe readers are drained with bounded deadlines (never `.join()`).
fn run_cancellable_command_capture(
    cmd: &mut Command,
    cancel_flag: &AtomicBool,
    step_label: &str,
) -> Result<(ExitStatus, Vec<String>, Vec<String>), PlatformError> {
    check_cancelled(cancel_flag, step_label)?;

    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    configure_background_command(cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| PlatformError::Transcriber(format!("启动「{}」失败: {}", step_label, e)))?;

    let mut stdout_rx = child.stdout.take().map(spawn_lossy_line_reader);
    let mut stderr_rx = child.stderr.take().map(spawn_lossy_line_reader);
    let mut out_tail = Vec::new();
    let mut err_tail = Vec::new();

    let status = loop {
        drain_tail_lines_nonblocking(&mut stdout_rx, &mut out_tail, 8);
        drain_tail_lines_nonblocking(&mut stderr_rx, &mut err_tail, 8);

        if cancel_flag.load(Ordering::SeqCst) {
            terminate_child_process_tree(&mut child);
            let _ = wait_child_with_timeout(&mut child, Duration::from_millis(500));
            let drain_deadline = Instant::now() + Duration::from_millis(250);
            drain_tail_lines_until(&mut stdout_rx, &mut out_tail, 8, drain_deadline);
            drain_tail_lines_until(&mut stderr_rx, &mut err_tail, 8, drain_deadline);
            return Err(PlatformError::Transcriber(format!("已取消{}", step_label)));
        }
        match child.try_wait()? {
            Some(st) => break st,
            None => thread::sleep(Duration::from_millis(120)),
        }
    };

    let drain_deadline = Instant::now() + Duration::from_millis(500);
    drain_tail_lines_until(&mut stdout_rx, &mut out_tail, 8, drain_deadline);
    drain_tail_lines_until(&mut stderr_rx, &mut err_tail, 8, drain_deadline);

    Ok((status, out_tail, err_tail))
}

/// Runs a subprocess while polling `cancel_flag` every 120ms so cancellation kills it promptly.
fn run_cancellable_command(
    cmd: &mut Command,
    cancel_flag: &AtomicBool,
    step_label: &str,
) -> Result<(), PlatformError> {
    let (status, out_tail, err_tail) =
        run_cancellable_command_capture(cmd, cancel_flag, step_label)?;

    if !status.success() {
        let detail = if !err_tail.is_empty() {
            err_tail.join(" | ")
        } else if !out_tail.is_empty() {
            out_tail.join(" | ")
        } else {
            format!("exit code {:?}", status.code())
        };
        return Err(PlatformError::Transcriber(format!(
            "「{}」执行失败: {}",
            step_label, detail
        )));
    }
    Ok(())
}

#[cfg(any(target_os = "windows", test))]
const WINDOWS_UV_INSTALL_PS_SCRIPT: &str = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; irm https://astral.sh/uv/install.ps1 | iex";

fn build_uv_install_command(bin_dir: &Path, runtime_root: &Path) -> Command {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("powershell");
        c.args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            WINDOWS_UV_INSTALL_PS_SCRIPT,
        ]);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", "curl -LsSf https://astral.sh/uv/install.sh | sh"]);
        c
    };

    cmd.env("UV_INSTALL_DIR", bin_dir);
    cmd.env("UV_NO_MODIFY_PATH", "1");
    apply_runtime_env(&mut cmd, runtime_root);
    cmd
}

fn apply_uv_pip_mirror(cmd: &mut Command, use_china_mirror: bool) {
    if use_china_mirror {
        cmd.args(["--index-url", CHINA_PYPI_MIRROR]);
    }
}

/// Automatically installs isolated `uv`, Python 3.11 `.venv`, ONNX Basic Pitch (without TensorFlow),
/// and Demucs 4-stem separation runtime into the resolved AI directory, reporting step-by-step progress.
pub fn install_runtime_with_shared<F>(
    data_dir: &Path,
    shared_root: Option<&Path>,
    opts: &AiInstallOptions,
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<AiTranscriberStatus, PlatformError>
where
    F: FnMut(AiProgressEvent),
{
    let mut emit = |stage: &str, progress: u8, message: &str, done: bool, error: Option<String>| {
        on_progress(AiProgressEvent {
            task: "install".to_string(),
            stage: stage.to_string(),
            progress,
            message: message.to_string(),
            done,
            error,
        });
    };

    emit("prepare", 4, "正在释放内置 AI 扒谱插件脚本...", false, None);
    let script_dir = ensure_plugin_files_with_shared(data_dir, shared_root)?;
    check_cancelled(cancel_flag, "安装任务")?;

    // Step 1: Locate or install `uv`
    let uv_bin = if let Some(existing) = find_uv_binary_in(&script_dir) {
        emit("install_uv", 14, "已检测到 uv 包管理器", false, None);
        existing
    } else {
        emit(
            "install_uv",
            10,
            "未检测到 uv，正在下载轻量级包管理器 uv...",
            false,
            None,
        );
        let bin_dir = script_dir.join("bin");
        fs::create_dir_all(&bin_dir)?;
        let mut uv_cmd = build_uv_install_command(&bin_dir, &script_dir);
        run_cancellable_command(&mut uv_cmd, cancel_flag, "下载安装 uv")?;
        find_uv_binary_in(&script_dir).ok_or_else(|| {
            PlatformError::Transcriber(
                "uv 安装脚本执行完毕，但未找到 uv 可执行文件，请检查网络连接".to_string(),
            )
        })?
    };

    // Step 2: Create isolated Python 3.11 virtual environment
    let venv_dir = script_dir.join(".venv");
    let venv_python = venv_python_path_in(&script_dir);
    if !venv_python.is_file() {
        emit(
            "create_venv",
            22,
            "正在创建隔离 Python 3.11 运行环境（无需本机预装 Python）...",
            false,
            None,
        );
        if venv_dir.exists() {
            let _ = fs::remove_dir_all(&venv_dir);
        }
        let mut venv_cmd = Command::new(&uv_bin);
        venv_cmd
            .args(["venv", "--python", "3.11"])
            .arg(&venv_dir)
            .env("PYTHONIOENCODING", "utf-8");
        apply_runtime_env(&mut venv_cmd, &script_dir);
        if opts.use_china_mirror {
            venv_cmd.env("UV_PYTHON_INSTALL_MIRROR", CHINA_UV_PYTHON_MIRROR);
            venv_cmd.env("UV_DEFAULT_INDEX", CHINA_PYPI_MIRROR);
        }
        run_cancellable_command(&mut venv_cmd, cancel_flag, "创建 Python 3.11 虚拟环境")?;
    } else {
        emit(
            "create_venv",
            28,
            "检测到已有隔离 Python 3.11 环境，跳过重建",
            false,
            None,
        );
    }

    if !venv_python.is_file() {
        return Err(PlatformError::Transcriber(format!(
            "虚拟环境创建后未找到 Python 解释器: {}",
            venv_python.display()
        )));
    }

    // Step 3: Install core audio/MIDI/ONNX + Basic Pitch lightweight non-TF deps
    emit(
        "install_core",
        40,
        "正在安装 ONNX Runtime、音频解码与 DSP 依赖（跳过 TensorFlow）...",
        false,
        None,
    );
    let mut core_cmd = Command::new(&uv_bin);
    core_cmd
        .args(["pip", "install", "--python"])
        .arg(&venv_python)
        .args([
            "numpy>=1.24,<2.3",
            "scipy",
            "soundfile",
            "mido",
            "imageio-ffmpeg",
            "onnxruntime",
            "pretty-midi",
            "librosa",
            "resampy",
            "mir-eval",
            "scikit-learn",
            "typing-extensions",
        ]);
    apply_runtime_env(&mut core_cmd, &script_dir);
    apply_uv_pip_mirror(&mut core_cmd, opts.use_china_mirror);
    run_cancellable_command(&mut core_cmd, cancel_flag, "安装 ONNX 与音频核心依赖")?;

    // Step 4: Install basic-pitch with --no-deps to strictly avoid pulling TensorFlow
    emit(
        "install_basic_pitch",
        60,
        "正在安装 Basic Pitch（ONNX 轻量模式，不拉取 TensorFlow）...",
        false,
        None,
    );
    let mut bp_cmd = Command::new(&uv_bin);
    bp_cmd
        .args(["pip", "install", "--python"])
        .arg(&venv_python)
        .args(["--no-deps", "basic-pitch"]);
    apply_runtime_env(&mut bp_cmd, &script_dir);
    apply_uv_pip_mirror(&mut bp_cmd, opts.use_china_mirror);
    run_cancellable_command(&mut bp_cmd, cancel_flag, "安装 Basic Pitch 扒谱模块")?;

    // Step 5: Install PyTorch (optional CUDA) + Demucs 4-stem separator
    if opts.enable_cuda {
        emit(
            "install_cuda",
            70,
            "正在安装 PyTorch CUDA 加速版本（NVIDIA GPU）...",
            false,
            None,
        );
        let mut cuda_cmd = Command::new(&uv_bin);
        cuda_cmd
            .args(["pip", "install", "--python"])
            .arg(&venv_python)
            .args(["torch", "torchaudio", "--index-url", PYTORCH_CUDA_INDEX]);
        apply_runtime_env(&mut cuda_cmd, &script_dir);
        run_cancellable_command(&mut cuda_cmd, cancel_flag, "安装 PyTorch CUDA 组件")?;
    }

    emit(
        "install_demucs",
        80,
        "正在安装 Demucs 四轨人声/伴奏/贝斯/鼓组分离引擎...",
        false,
        None,
    );
    let mut demucs_cmd = Command::new(&uv_bin);
    demucs_cmd
        .args(["pip", "install", "--python"])
        .arg(&venv_python)
        .arg("demucs");
    apply_runtime_env(&mut demucs_cmd, &script_dir);
    apply_uv_pip_mirror(&mut demucs_cmd, opts.use_china_mirror);
    run_cancellable_command(&mut demucs_cmd, cancel_flag, "安装 Demucs 分轨引擎")?;

    // Step 6: Verify installation with full --self-check and refresh probe_cache.json
    emit("verify", 94, "正在校验 AI 扒谱运行环境...", false, None);
    check_cancelled(cancel_flag, "环境校验")?;
    let status = probe_status_cached(data_dir, shared_root, true);
    if !status.installed {
        return Err(PlatformError::Transcriber(format!(
            "安装已完成但环境自检未通过: {}",
            status.message
        )));
    }

    emit("done", 100, &status.message, true, None);
    Ok(status)
}

/// Automatically installs isolated `uv`, Python 3.11 `.venv`, ONNX Basic Pitch (without TensorFlow),
/// and Demucs 4-stem separation runtime into `data_dir/ai_transcriber`.
pub fn install_runtime<F>(
    data_dir: &Path,
    opts: &AiInstallOptions,
    cancel_flag: &AtomicBool,
    on_progress: F,
) -> Result<AiTranscriberStatus, PlatformError>
where
    F: FnMut(AiProgressEvent),
{
    install_runtime_with_shared(data_dir, None, opts, cancel_flag, on_progress)
}

/// Executes `transcribe.py` inside the isolated `.venv` to convert an audio file into a multi-track MIDI.
pub fn run_transcribe_audio_with_shared<F>(
    data_dir: &Path,
    shared_root: Option<&Path>,
    input_audio_path: &Path,
    output_midi_path: &Path,
    opts: &AiTranscribeOptions,
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<PathBuf, PlatformError>
where
    F: FnMut(AiProgressEvent),
{
    check_cancelled(cancel_flag, "AI 扒谱任务")?;

    let script_dir = ensure_plugin_files_with_shared(data_dir, shared_root)?;
    let python_exe = venv_python_path_in(&script_dir);
    if !python_exe.is_file() {
        return Err(PlatformError::Transcriber(
            "尚未安装 AI 扒谱插件运行环境，请先点击「一键安装 AI 扒谱插件」".to_string(),
        ));
    }
    if !input_audio_path.is_file() {
        return Err(PlatformError::Transcriber(format!(
            "输入音频文件不存在: {}",
            input_audio_path.display()
        )));
    }
    let filename = input_audio_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if !is_supported_audio_ext(filename) {
        return Err(PlatformError::Transcriber(format!(
            "不支持的音频格式: {}（支持 .mp3 / .wav / .flac / .m4a / .ogg）",
            filename
        )));
    }

    if let Some(parent) = output_midi_path.parent() {
        fs::create_dir_all(parent)?;
    }

    let mode = if opts.mode.trim().eq_ignore_ascii_case("fast") {
        "fast"
    } else {
        "multitrack"
    };
    let min_note_ms = opts.min_note_ms.clamp(20, 500);
    let min_vel = opts.min_vel.clamp(1, 127);

    let script_path = script_dir.join("transcribe.py");
    let mut cmd = Command::new(&python_exe);
    cmd.arg(&script_path)
        .arg("--input")
        .arg(input_audio_path)
        .arg("--output")
        .arg(output_midi_path)
        .arg("--mode")
        .arg(mode)
        .arg("--min-note-ms")
        .arg(min_note_ms.to_string())
        .arg("--min-vel")
        .arg(min_vel.to_string())
        .arg("--device")
        .arg("auto")
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    apply_runtime_env(&mut cmd, &script_dir);
    configure_background_command(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| PlatformError::Transcriber(format!("启动 AI 扒谱进程失败: {}", e)))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| PlatformError::Transcriber("无法捕获 AI 扒谱进程标准输出".to_string()))?;
    let mut stdout_rx = Some(spawn_lossy_line_reader(stdout));
    let mut stderr_rx = child.stderr.take().map(spawn_lossy_line_reader);
    let mut stderr_tail: Vec<String> = Vec::new();
    let mut last_error_msg: Option<String> = None;

    let mut handle_stdout_line = |line: &str| {
        if let Some(parsed) = parse_transcribe_progress_line(line) {
            if parsed.stage == "error" {
                last_error_msg = Some(parsed.message.clone());
            }
            on_progress(parsed.into_progress_event());
        }
    };

    let status = loop {
        if cancel_flag.load(Ordering::SeqCst) {
            terminate_child_process_tree(&mut child);
            let _ = wait_child_with_timeout(&mut child, Duration::from_millis(500));
            let drain_deadline = Instant::now() + Duration::from_millis(250);
            drain_lines_until(&mut stdout_rx, drain_deadline, |_| {});
            drain_tail_lines_until(&mut stderr_rx, &mut stderr_tail, 10, drain_deadline);
            return Err(PlatformError::Transcriber(
                "已取消 AI 音频扒谱任务".to_string(),
            ));
        }

        drain_tail_lines_nonblocking(&mut stderr_rx, &mut stderr_tail, 10);

        let mut stdout_disconnected = false;
        if let Some(rx) = stdout_rx.as_ref() {
            match rx.recv_timeout(Duration::from_millis(120)) {
                Ok(line) => {
                    handle_stdout_line(&line);
                    while !cancel_flag.load(Ordering::SeqCst) {
                        match rx.try_recv() {
                            Ok(more) => handle_stdout_line(&more),
                            Err(mpsc::TryRecvError::Empty) => break,
                            Err(mpsc::TryRecvError::Disconnected) => {
                                stdout_disconnected = true;
                                break;
                            }
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    stdout_disconnected = true;
                }
            }
        }
        if stdout_disconnected {
            stdout_rx = None;
        }

        if let Some(st) = child.try_wait()? {
            break st;
        }

        if stdout_rx.is_none() {
            thread::sleep(Duration::from_millis(40));
        }
    };

    let drain_deadline = Instant::now() + Duration::from_millis(500);
    drain_lines_until(&mut stdout_rx, drain_deadline, |line| {
        handle_stdout_line(&line);
    });
    drain_tail_lines_until(&mut stderr_rx, &mut stderr_tail, 10, drain_deadline);

    if !status.success() {
        let detail = last_error_msg.unwrap_or_else(|| {
            if !stderr_tail.is_empty() {
                stderr_tail.join(" | ")
            } else {
                format!("AI 扒谱进程异常退出 ({:?})", status.code())
            }
        });
        return Err(PlatformError::Transcriber(detail));
    }

    if !output_midi_path.is_file() {
        return Err(PlatformError::Transcriber(
            "AI 扒谱进程已结束，但未找到生成的 MIDI 文件".to_string(),
        ));
    }

    Ok(output_midi_path.to_path_buf())
}

/// Executes `transcribe.py` inside the isolated `.venv` under `data_dir/ai_transcriber`.
pub fn run_transcribe_audio<F>(
    data_dir: &Path,
    input_audio_path: &Path,
    output_midi_path: &Path,
    opts: &AiTranscribeOptions,
    cancel_flag: &AtomicBool,
    on_progress: F,
) -> Result<PathBuf, PlatformError>
where
    F: FnMut(AiProgressEvent),
{
    run_transcribe_audio_with_shared(
        data_dir,
        None,
        input_audio_path,
        output_midi_path,
        opts,
        cancel_flag,
        on_progress,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("{}_{}_{}", prefix, std::process::id(), nanos))
    }

    #[test]
    fn test_ensure_plugin_files_extracts_embedded_scripts() {
        let tmp = unique_temp_dir("skyduet_transcriber_extract");
        let _ = fs::remove_dir_all(&tmp);

        let script_dir = ensure_plugin_files(&tmp).expect("extracts embedded scripts");
        let py_path = script_dir.join("transcribe.py");
        let req_path = script_dir.join("requirements.txt");

        assert!(py_path.is_file());
        assert!(req_path.is_file());
        assert_eq!(
            fs::read_to_string(&py_path).unwrap(),
            EMBEDDED_TRANSCRIBE_PY
        );
        assert_eq!(
            fs::read_to_string(&req_path).unwrap(),
            EMBEDDED_REQUIREMENTS_TXT
        );
        assert!(EMBEDDED_TRANSCRIBE_PY.contains("filter_sky_notes"));
        assert!(!EMBEDDED_REQUIREMENTS_TXT
            .to_lowercase()
            .contains("tensorflow=="));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_parse_transcribe_progress_line_valid_and_invalid() {
        let line = r#"{"stage":"separating","progress":42,"message":"Demucs 60%"}"#;
        let parsed = parse_transcribe_progress_line(line).expect("valid progress line");
        assert_eq!(parsed.stage, "separating");
        assert_eq!(parsed.progress, 42);
        assert_eq!(parsed.message, "Demucs 60%");
        let ev = parsed.into_progress_event();
        assert_eq!(ev.task, "transcribe");
        assert!(!ev.done);
        assert!(ev.error.is_none());

        let done_line = r#"{"stage":"done","progress":100,"message":"完成","midiPath":"/tmp/a.mid","bpm":124.5,"trackCount":4,"filteredShortNotes":18}"#;
        let done_parsed = parse_transcribe_progress_line(done_line).expect("valid done line");
        assert_eq!(done_parsed.midi_path.as_deref(), Some("/tmp/a.mid"));
        assert_eq!(done_parsed.bpm, Some(124.5));
        assert_eq!(done_parsed.track_count, Some(4));
        assert_eq!(done_parsed.filtered_short_notes, Some(18));
        let done_ev = done_parsed.into_progress_event();
        assert!(done_ev.done);
        assert!(done_ev.error.is_none());

        assert!(parse_transcribe_progress_line("plain log text").is_none());
        assert!(parse_transcribe_progress_line("{invalid json}").is_none());
    }

    #[test]
    fn test_is_supported_audio_ext_cases() {
        assert!(is_supported_audio_ext("song.mp3"));
        assert!(is_supported_audio_ext("TRACK.WAV"));
        assert!(is_supported_audio_ext("/Users/demo/music.flac"));
        assert!(is_supported_audio_ext("voice.m4a"));
        assert!(is_supported_audio_ext("bgm.ogg"));

        assert!(!is_supported_audio_ext("score.mid"));
        assert!(!is_supported_audio_ext("project.skyduet"));
        assert!(!is_supported_audio_ext("notes.txt"));
        assert!(!is_supported_audio_ext("no_extension"));
    }

    #[test]
    fn test_probe_status_when_not_installed() {
        let tmp = unique_temp_dir("skyduet_transcriber_probe");
        let _ = fs::remove_dir_all(&tmp);

        let status = probe_status(&tmp);
        assert!(!status.installed);
        assert!(!status.installing);
        assert!(!status.busy);
        assert!(status.python_path.is_none());
        assert_eq!(status.runtime_dir, status.script_dir);
        assert_eq!(status.disk_usage_bytes, 0);
        assert!(!status.has_demucs);
        assert!(!status.has_basic_pitch);
        assert!(!status.has_onnx);
        assert!(!status.has_ffmpeg);
        assert!(!status.gpu_available);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_plugin_root_dir_with_shared_priority_and_legacy_fallback() {
        let base = unique_temp_dir("skyduet_transcriber_shared_prio");
        let _ = fs::remove_dir_all(&base);
        let data_dir = base.join("app_data");
        let shared_dir = base.join("SkyDuet-AI");
        let legacy_dir = data_dir.join("ai_transcriber");

        // 1. Fresh install with shared_root -> prefers shared_root
        assert_eq!(
            plugin_root_dir_with_shared(&data_dir, Some(&shared_dir)),
            shared_dir
        );
        // 2. shared_root = None -> isolated in legacy data_dir/ai_transcriber
        assert_eq!(plugin_root_dir_with_shared(&data_dir, None), legacy_dir);

        // 3. Existing legacy .venv without shared .venv -> falls back to legacy
        fs::create_dir_all(legacy_dir.join(".venv")).unwrap();
        assert_eq!(
            plugin_root_dir_with_shared(&data_dir, Some(&shared_dir)),
            legacy_dir
        );

        // 4. Once shared .venv exists -> shared takes priority over legacy
        fs::create_dir_all(shared_dir.join(".venv")).unwrap();
        assert_eq!(
            plugin_root_dir_with_shared(&data_dir, Some(&shared_dir)),
            shared_dir
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_compute_dir_size_bytes_accuracy_and_missing_path() {
        let base = unique_temp_dir("skyduet_transcriber_size");
        let _ = fs::remove_dir_all(&base);

        assert_eq!(compute_dir_size_bytes(&base), 0);

        let nested = base.join("models_cache").join("torch");
        fs::create_dir_all(&nested).unwrap();
        fs::write(base.join("a.bin"), vec![1u8; 1024]).unwrap();
        fs::write(nested.join("weights.pt"), vec![2u8; 4096]).unwrap();

        assert_eq!(compute_dir_size_bytes(&base), 1024 + 4096);
        assert_eq!(compute_dir_size_bytes(&base.join("a.bin")), 1024);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_uninstall_runtime_with_shared_cleans_ai_dirs_and_preserves_user_data() {
        let base = unique_temp_dir("skyduet_transcriber_uninstall");
        let _ = fs::remove_dir_all(&base);
        let data_dir = base.join("app_data");
        let shared_dir = base.join("SkyDuet-AI");
        let legacy_dir = data_dir.join("ai_transcriber");

        // Create sibling user data that must NEVER be touched
        let projects_dir = data_dir.join("projects");
        fs::create_dir_all(&projects_dir).unwrap();
        let project_file = projects_dir.join("my_song.skyduet");
        let settings_file = data_dir.join("settings.json");
        fs::write(&project_file, b"{\"title\":\"keep me\"}").unwrap();
        fs::write(&settings_file, b"{\"theme\":\"dark\"}").unwrap();

        // Populate both shared and legacy AI directories
        fs::create_dir_all(shared_dir.join("models_cache").join("torch")).unwrap();
        fs::write(
            shared_dir.join("models_cache").join("torch").join("m.bin"),
            vec![7u8; 2048],
        )
        .unwrap();
        fs::create_dir_all(legacy_dir.join(".venv")).unwrap();
        fs::write(legacy_dir.join(".venv").join("old.bin"), vec![9u8; 1024]).unwrap();

        let status_before = probe_status_with_shared(&data_dir, Some(&shared_dir));
        assert_eq!(status_before.disk_usage_bytes, 2048 + 1024);

        let res = uninstall_runtime_with_shared(&data_dir, Some(&shared_dir))
            .expect("uninstall succeeds");
        assert_eq!(res.freed_bytes, 2048 + 1024);
        assert!(!res.status.installed);
        assert_eq!(res.status.disk_usage_bytes, 0);
        assert_eq!(res.status.runtime_dir, shared_dir.to_string_lossy());
        assert!(!shared_dir.exists());
        assert!(!legacy_dir.exists());

        // Sibling user files remain completely intact
        assert!(project_file.is_file());
        assert!(settings_file.is_file());
        assert_eq!(
            fs::read_to_string(&settings_file).unwrap(),
            "{\"theme\":\"dark\"}"
        );

        // Safety check: rejecting arbitrary non-AI directories
        let unsafe_dir = base.join("important_user_folder");
        fs::create_dir_all(&unsafe_dir).unwrap();
        assert!(uninstall_runtime_with_shared(&data_dir, Some(&unsafe_dir)).is_err());
        assert!(unsafe_dir.exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_default_shared_ai_root_ends_with_skyduet_ai() {
        if let Some(root) = default_shared_ai_root() {
            assert_eq!(
                root.file_name().and_then(|n| n.to_str()),
                Some("SkyDuet-AI")
            );
        }
    }

    #[test]
    fn test_options_camel_case_serde_defaults() {
        let install_opts: AiInstallOptions = serde_json::from_str("{}").unwrap();
        assert!(install_opts.use_china_mirror);
        assert!(!install_opts.enable_cuda);

        let transcribe_opts: AiTranscribeOptions = serde_json::from_str("{}").unwrap();
        assert_eq!(transcribe_opts.mode, "multitrack");
        assert_eq!(transcribe_opts.min_note_ms, 65);
        assert_eq!(transcribe_opts.min_vel, 32);

        let serialized = serde_json::to_string(&install_opts).unwrap();
        assert!(serialized.contains("useChinaMirror"));
        assert!(serialized.contains("enableCuda"));

        let status_json = serde_json::to_string(&AiTranscriberStatus {
            installed: false,
            installing: false,
            busy: false,
            python_path: None,
            uv_path: None,
            script_dir: "/tmp/SkyDuet-AI".to_string(),
            runtime_dir: "/tmp/SkyDuet-AI".to_string(),
            disk_usage_bytes: 12345,
            has_demucs: false,
            has_basic_pitch: false,
            has_onnx: false,
            has_ffmpeg: false,
            gpu_available: false,
            message: "ok".to_string(),
        })
        .unwrap();
        assert!(status_json.contains("runtimeDir"));
        assert!(status_json.contains("diskUsageBytes"));
    }

    #[test]
    fn test_r1_probe_cache_hit_skips_spawn_under_200ms_and_invalidates_on_venv_change() {
        let base = unique_temp_dir("skyduet_transcriber_r1_cache");
        let _ = fs::remove_dir_all(&base);
        let data_dir = base.join("app_data");
        let shared_dir = base.join("SkyDuet-AI");

        // Create a mock .venv with pyvenv.cfg and a non-executable dummy python binary.
        // If probe_status_with_shared ever attempted to spawn Python on cache hit, it would fail!
        let python_exe = venv_python_path_in(&shared_dir);
        fs::create_dir_all(python_exe.parent().unwrap()).unwrap();
        fs::write(&python_exe, b"not-a-valid-python-binary").unwrap();
        let pyvenv_cfg = shared_dir.join(".venv").join("pyvenv.cfg");
        fs::write(&pyvenv_cfg, "home = /fake/python\nversion = 3.11.9\n").unwrap();

        let fp = read_venv_fingerprint(&shared_dir).expect("fingerprint must exist");
        let cached_status = AiTranscriberStatus {
            installed: true,
            installing: false,
            busy: false,
            python_path: Some(python_exe.to_string_lossy().to_string()),
            uv_path: None,
            script_dir: shared_dir.to_string_lossy().to_string(),
            runtime_dir: shared_dir.to_string_lossy().to_string(),
            disk_usage_bytes: 987_654,
            has_demucs: true,
            has_basic_pitch: true,
            has_onnx: true,
            has_ffmpeg: true,
            gpu_available: false,
            message: "AI 扒谱插件已就绪（缓存命中）".to_string(),
        };
        write_probe_cache(&shared_dir, fp.clone(), false, &cached_status);

        // 1. Cache hit: returns installed=true without spawning Python in < 200ms
        let start = Instant::now();
        let hit = probe_status_with_shared(&data_dir, Some(&shared_dir));
        let elapsed = start.elapsed();
        assert!(
            hit.installed,
            "cache hit must return installed=true without spawning dummy python"
        );
        assert!(hit.has_demucs);
        assert_eq!(hit.disk_usage_bytes, 987_654);
        assert!(
            elapsed < Duration::from_millis(200),
            "cache hit must finish in < 200ms, took {:?}",
            elapsed
        );

        // 2. force_refresh = true bypasses valid cache and attempts real probe (dummy python fails)
        let forced = probe_status_cached(&data_dir, Some(&shared_dir), true);
        assert!(
            !forced.installed,
            "force_refresh must bypass cache and re-probe"
        );
        assert!(!probe_cache_path_in(&shared_dir).exists());

        // 3. Re-seed valid cache, then mutate pyvenv.cfg -> fingerprint changes -> cache invalidates
        write_probe_cache(&shared_dir, fp, false, &cached_status);
        assert!(probe_status_with_shared(&data_dir, Some(&shared_dir)).installed);

        fs::write(
            &pyvenv_cfg,
            "home = /fake/python\nversion = 3.11.10\ninclude-system-site-packages = false\n",
        )
        .unwrap();
        let invalidated = probe_status_with_shared(&data_dir, Some(&shared_dir));
        assert!(
            !invalidated.installed,
            "modifying pyvenv.cfg must invalidate probe_cache.json"
        );
        assert!(!probe_cache_path_in(&shared_dir).exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_r2_apply_runtime_env_forces_utf8_variables() {
        let root = PathBuf::from("/tmp/skyduet_ai_env_test");
        let mut cmd = Command::new("python");
        apply_runtime_env(&mut cmd, &root);

        let envs: std::collections::HashMap<String, Option<String>> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().to_string(),
                    v.map(|val| val.to_string_lossy().to_string()),
                )
            })
            .collect();

        assert_eq!(
            envs.get("PYTHONUTF8").and_then(|v| v.as_deref()),
            Some("1"),
            "apply_runtime_env must set PYTHONUTF8=1"
        );
        assert_eq!(
            envs.get("PYTHONIOENCODING").and_then(|v| v.as_deref()),
            Some("utf-8"),
            "apply_runtime_env must set PYTHONIOENCODING=utf-8"
        );
        assert!(envs.contains_key("TORCH_HOME"));
        assert!(envs.contains_key("HF_HOME"));
        assert!(envs.contains_key("UV_CACHE_DIR"));
    }

    #[test]
    fn test_run_command_with_timeout_returns_promptly_even_if_grandchild_holds_pipes() {
        // 1. Direct child prints JSON and exits immediately, while a grandchild sleeps 5s holding stdout/stderr open.
        #[cfg(unix)]
        let mut cmd_exit = {
            let mut c = Command::new("sh");
            c.args(["-c", "(sleep 5) & echo SKYDUET_PIPE_OK; exit 0"]);
            c
        };
        #[cfg(windows)]
        let mut cmd_exit = {
            let mut c = Command::new("cmd");
            c.args(["/C", "start /B ping -n 6 127.0.0.1 & echo SKYDUET_PIPE_OK"]);
            c
        };

        let start = Instant::now();
        let res = run_command_with_timeout(&mut cmd_exit, Duration::from_secs(3))
            .expect("normal exit with grandchild holding pipes must not hang");
        let elapsed = start.elapsed();
        assert!(res.0, "direct child exited with status 0");
        assert!(
            res.1.contains("SKYDUET_PIPE_OK"),
            "captured stdout before pipe drain cutoff: {:?}",
            res.1
        );
        assert!(
            elapsed < Duration::from_millis(2_000),
            "must return promptly (~500ms pipe drain) rather than waiting 5s for grandchild, took {:?}",
            elapsed
        );

        // 2. Hanging child + grandchild exceeds timeout and must be killed and drained promptly.
        #[cfg(unix)]
        let mut cmd_hang = {
            let mut c = Command::new("sh");
            c.args(["-c", "(sleep 5) & sleep 5"]);
            c
        };
        #[cfg(windows)]
        let mut cmd_hang = {
            let mut c = Command::new("cmd");
            c.args(["/C", "ping -n 10 127.0.0.1"]);
            c
        };

        let start_hang = Instant::now();
        let err = run_command_with_timeout(&mut cmd_hang, Duration::from_millis(250));
        let elapsed_hang = start_hang.elapsed();
        assert!(err.is_err(), "hanging process must return timeout error");
        assert!(
            elapsed_hang < Duration::from_millis(2_500),
            "timeout kill + pipe drain must not hang, took {:?}",
            elapsed_hang
        );
    }

    #[test]
    fn test_probe_status_fast_for_diagnostics_is_nonblocking() {
        let base = unique_temp_dir("skyduet_transcriber_diag_fast");
        let _ = fs::remove_dir_all(&base);
        let data_dir = base.join("app_data");
        let shared_dir = base.join("SkyDuet-AI");

        // 1. Fresh non-installed directory -> < 50ms, no disk scan, no subprocess
        let t0 = Instant::now();
        let st_missing = probe_status_fast_for_diagnostics(&data_dir, Some(&shared_dir));
        assert!(
            t0.elapsed() < Duration::from_millis(50),
            "fast diagnostic probe (missing) took {:?}",
            t0.elapsed()
        );
        assert!(!st_missing.installed);
        assert!(st_missing.python_path.is_none());
        assert_eq!(st_missing.disk_usage_bytes, 0);

        // 2. Venv exists with dummy python + models_cache files, no probe_cache.json yet ->
        //    must NOT spawn dummy python and must NOT recursively scan models_cache (< 50ms)
        let python_exe = venv_python_path_in(&shared_dir);
        fs::create_dir_all(python_exe.parent().unwrap()).unwrap();
        fs::write(&python_exe, b"non-executable-dummy-python").unwrap();
        let pyvenv_cfg = shared_dir.join(".venv").join("pyvenv.cfg");
        fs::write(&pyvenv_cfg, "home = /fake/python\nversion = 3.11.9\n").unwrap();
        fs::create_dir_all(shared_dir.join("models_cache")).unwrap();
        fs::write(
            shared_dir.join("models_cache").join("big.bin"),
            vec![1u8; 4096],
        )
        .unwrap();

        let t1 = Instant::now();
        let st_uncached = probe_status_fast_for_diagnostics(&data_dir, Some(&shared_dir));
        assert!(
            t1.elapsed() < Duration::from_millis(50),
            "fast diagnostic probe (uncached) took {:?}",
            t1.elapsed()
        );
        assert!(!st_uncached.installed);
        assert!(st_uncached.python_path.is_some());
        assert_eq!(
            st_uncached.disk_usage_bytes, 0,
            "fast diagnostic probe must skip recursive compute_dir_size_bytes"
        );

        // 3. Valid probe_cache.json present -> returns cached installed=true in < 50ms
        let fp = read_venv_fingerprint(&shared_dir).expect("fingerprint exists");
        let cached_status = AiTranscriberStatus {
            installed: true,
            installing: false,
            busy: false,
            python_path: Some(python_exe.to_string_lossy().to_string()),
            uv_path: None,
            script_dir: shared_dir.to_string_lossy().to_string(),
            runtime_dir: shared_dir.to_string_lossy().to_string(),
            disk_usage_bytes: 4096,
            has_demucs: true,
            has_basic_pitch: true,
            has_onnx: true,
            has_ffmpeg: true,
            gpu_available: false,
            message: "AI 扒谱插件已就绪（缓存命中）".to_string(),
        };
        write_probe_cache(&shared_dir, fp, false, &cached_status);

        let t2 = Instant::now();
        let st_cached = probe_status_fast_for_diagnostics(&data_dir, Some(&shared_dir));
        assert!(
            t2.elapsed() < Duration::from_millis(50),
            "fast diagnostic probe (cached) took {:?}",
            t2.elapsed()
        );
        assert!(st_cached.installed);
        assert!(st_cached.has_demucs);
        assert_eq!(st_cached.disk_usage_bytes, 4096);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_probe_status_cached_uses_negative_cache_to_avoid_repeated_blocking() {
        let base = unique_temp_dir("skyduet_transcriber_neg_cache");
        let _ = fs::remove_dir_all(&base);
        let data_dir = base.join("app_data");
        let shared_dir = base.join("SkyDuet-AI");

        // Leftover partial directory without python executable
        fs::create_dir_all(shared_dir.join("models_cache")).unwrap();
        fs::write(
            shared_dir.join("models_cache").join("partial.bin"),
            vec![3u8; 2048],
        )
        .unwrap();

        let first = probe_status_cached(&data_dir, Some(&shared_dir), false);
        assert!(!first.installed);
        assert_eq!(first.disk_usage_bytes, 2048);
        assert!(negative_probe_cache_path_in(&shared_dir).is_file());

        // Add another file without forcing refresh -> negative cache returns previous result immediately
        fs::write(
            shared_dir.join("models_cache").join("extra.bin"),
            vec![4u8; 1024],
        )
        .unwrap();
        let start_hit = Instant::now();
        let second = probe_status_cached(&data_dir, Some(&shared_dir), false);
        assert!(start_hit.elapsed() < Duration::from_millis(50));
        assert!(!second.installed);
        assert_eq!(
            second.disk_usage_bytes, 2048,
            "negative cache hit must skip recursive directory re-scan within TTL"
        );

        // force_refresh bypasses negative cache and observes the updated disk usage
        let forced = probe_status_cached(&data_dir, Some(&shared_dir), true);
        assert!(!forced.installed);
        assert_eq!(forced.disk_usage_bytes, 2048 + 1024);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_build_uv_install_command_forces_utf8_and_runtime_env() {
        let root = PathBuf::from("/tmp/skyduet_ai_uv_env_test");
        let bin_dir = root.join("bin");
        let cmd = build_uv_install_command(&bin_dir, &root);

        assert!(WINDOWS_UV_INSTALL_PS_SCRIPT.starts_with(
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;"
        ));
        assert!(WINDOWS_UV_INSTALL_PS_SCRIPT.contains("irm https://astral.sh/uv/install.ps1 | iex"));

        let envs: std::collections::HashMap<String, Option<String>> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().to_string(),
                    v.map(|val| val.to_string_lossy().to_string()),
                )
            })
            .collect();

        assert_eq!(
            envs.get("UV_NO_MODIFY_PATH").and_then(|v| v.as_deref()),
            Some("1")
        );
        assert_eq!(envs.get("PYTHONUTF8").and_then(|v| v.as_deref()), Some("1"));
        assert_eq!(
            envs.get("PYTHONIOENCODING").and_then(|v| v.as_deref()),
            Some("utf-8")
        );
        assert!(envs.contains_key("UV_CACHE_DIR"));
    }

    #[test]
    fn test_cancellable_command_handles_non_utf8_bytes_without_dropping_stream() {
        let cancel_flag = AtomicBool::new(false);

        // 1. Subprocess emits invalid UTF-8 bytes (including GBK bytes) to BOTH stdout and stderr,
        //    followed by valid lines, and exits 0. Verify both streams keep reading intact.
        #[cfg(unix)]
        let mut cmd_both = {
            let mut c = Command::new("sh");
            c.args([
                "-c",
                "printf 'bad_out:\\377\\376\\200\\nSTDOUT_AFTER_INVALID_UTF8\\n'; printf 'bad_err:\\264\\355\\316\\363\\nSTDERR_AFTER_INVALID_UTF8\\n' >&2",
            ]);
            c
        };
        #[cfg(windows)]
        let mut cmd_both = {
            let mut c = Command::new("powershell");
            c.args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "$out=[Console]::OpenStandardOutput();$b1=[byte[]]@(0xFF,0xFE,0x80,0x0A)+[Text.Encoding]::ASCII.GetBytes('STDOUT_AFTER_INVALID_UTF8')+[byte[]]@(0x0A);$out.Write($b1,0,$b1.Length);$out.Flush();$err=[Console]::OpenStandardError();$b2=[byte[]]@(0xB4,0xED,0xCE,0xF3,0x0A)+[Text.Encoding]::ASCII.GetBytes('STDERR_AFTER_INVALID_UTF8')+[byte[]]@(0x0A);$err.Write($b2,0,$b2.Length);$err.Flush()",
            ]);
            c
        };

        let (status, out_tail, err_tail) =
            run_cancellable_command_capture(&mut cmd_both, &cancel_flag, "非UTF-8双流测试")
                .expect("command with invalid UTF-8 bytes must not fail");
        assert!(
            status.success(),
            "child process must exit 0 without BrokenPipe"
        );
        assert!(
            out_tail.iter().any(|l| l == "STDOUT_AFTER_INVALID_UTF8"),
            "stdout reader must survive invalid UTF-8 and receive subsequent lines: {:?}",
            out_tail
        );
        assert!(
            err_tail.iter().any(|l| l == "STDERR_AFTER_INVALID_UTF8"),
            "stderr reader must survive invalid UTF-8 and receive subsequent lines: {:?}",
            err_tail
        );

        // 2. Failing subprocess emits invalid UTF-8 followed by an ASCII error detail on stderr.
        //    Verify run_cancellable_command surfaces the subsequent line in the error message.
        #[cfg(unix)]
        let mut cmd_fail = {
            let mut c = Command::new("sh");
            c.args([
                "-c",
                "printf 'gbk:\\264\\355\\316\\363\\nERROR_LINE_AFTER_GBK\\n' >&2; exit 1",
            ]);
            c
        };
        #[cfg(windows)]
        let mut cmd_fail = {
            let mut c = Command::new("powershell");
            c.args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "$err=[Console]::OpenStandardError();$b=[byte[]]@(0xB4,0xED,0xCE,0xF3,0x0A)+[Text.Encoding]::ASCII.GetBytes('ERROR_LINE_AFTER_GBK')+[byte[]]@(0x0A);$err.Write($b,0,$b.Length);$err.Flush();exit 1",
            ]);
            c
        };

        let err = run_cancellable_command(&mut cmd_fail, &cancel_flag, "非UTF-8报错测试")
            .expect_err("failing command must return error");
        let err_msg = err.to_string();
        assert!(
            err_msg.contains("ERROR_LINE_AFTER_GBK"),
            "error detail must preserve lines after invalid UTF-8 bytes: {}",
            err_msg
        );
    }

    #[test]
    fn test_cancellable_command_cancel_returns_promptly_when_grandchild_holds_pipes() {
        use std::sync::Arc;

        let cancel_flag = Arc::new(AtomicBool::new(false));
        let flag_for_thread = Arc::clone(&cancel_flag);
        let trigger = thread::spawn(move || {
            thread::sleep(Duration::from_millis(180));
            flag_for_thread.store(true, Ordering::SeqCst);
        });

        #[cfg(unix)]
        let mut cmd = {
            let mut c = Command::new("sh");
            c.args(["-c", "(sleep 6) & sleep 6"]);
            c
        };
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", "start /B ping -n 10 127.0.0.1 & ping -n 10 127.0.0.1"]);
            c
        };

        let start = Instant::now();
        let res = run_cancellable_command(&mut cmd, &cancel_flag, "取消孙进程测试");
        let elapsed = start.elapsed();
        let _ = trigger.join();

        let err = res.expect_err("cancelled command must return cancellation error");
        assert!(
            err.to_string().contains("已取消"),
            "expected cancellation error, got: {}",
            err
        );
        let max_cancel_elapsed = if cfg!(windows) {
            Duration::from_secs(4)
        } else {
            Duration::from_secs(2)
        };
        assert!(
            elapsed < max_cancel_elapsed,
            "cancellation with grandchild holding pipes must return in < {:?}, took {:?}",
            max_cancel_elapsed,
            elapsed
        );
    }

    #[test]
    fn test_fast_probe_does_not_pollute_positive_gpu_cache_and_legacy_compat() {
        let base = unique_temp_dir("skyduet_transcriber_fast_gpu_cache");
        let _ = fs::remove_dir_all(&base);
        let shared_dir = base.join("SkyDuet-AI");
        fs::create_dir_all(shared_dir.join(".venv")).unwrap();
        let pyvenv_cfg = shared_dir.join(".venv").join("pyvenv.cfg");
        fs::write(&pyvenv_cfg, "home = /fake/python\nversion = 3.11.9\n").unwrap();
        let fp = read_venv_fingerprint(&shared_dir).expect("fingerprint exists");

        let make_status = |gpu: bool| AiTranscriberStatus {
            installed: true,
            installing: false,
            busy: false,
            python_path: Some(
                venv_python_path_in(&shared_dir)
                    .to_string_lossy()
                    .to_string(),
            ),
            uv_path: None,
            script_dir: shared_dir.to_string_lossy().to_string(),
            runtime_dir: shared_dir.to_string_lossy().to_string(),
            disk_usage_bytes: 4096,
            has_demucs: true,
            has_basic_pitch: true,
            has_onnx: true,
            has_ffmpeg: true,
            gpu_available: gpu,
            message: if gpu {
                "AI 扒谱插件已就绪（支持 Demucs 四轨分离 + GPU 加速）".to_string()
            } else {
                "AI 扒谱插件已就绪（支持 Demucs 四轨分离与快速扒谱）".to_string()
            },
        };

        // 1. Backward compatibility (NG-6): legacy probe_cache.json without `fastProbe` field loads cleanly
        let legacy_json = serde_json::json!({
            "fingerprint": fp,
            "status": make_status(true),
        });
        fs::write(
            probe_cache_path_in(&shared_dir),
            serde_json::to_string_pretty(&legacy_json).unwrap(),
        )
        .unwrap();
        let loaded_legacy = read_probe_cache(&shared_dir).expect("legacy cache must deserialize");
        assert!(!loaded_legacy.fast_probe);
        assert!(loaded_legacy.status.gpu_available);

        // 2. Fast probe returning gpu_available=false MUST NOT overwrite existing gpu_available=true cache
        write_probe_cache(&shared_dir, fp.clone(), true, &make_status(false));
        let after_fast = read_probe_cache(&shared_dir).expect("cache must still exist");
        assert!(
            after_fast.status.gpu_available,
            "--self-check --fast must never pollute positive gpu_available=true cache"
        );
        assert!(!after_fast.fast_probe);

        // 3. Authoritative full probe (fast_probe=false) CAN update gpu_available=false if CUDA was removed
        write_probe_cache(&shared_dir, fp.clone(), false, &make_status(false));
        let after_full_false = read_probe_cache(&shared_dir).expect("cache must exist");
        assert!(!after_full_false.status.gpu_available);
        assert!(!after_full_false.fast_probe);

        // 4. Cold fast probe marks fast_probe=true explicitly in probe_cache.json
        clear_probe_cache(&shared_dir);
        write_probe_cache(&shared_dir, fp.clone(), true, &make_status(false));
        let cold_fast = read_probe_cache(&shared_dir).expect("cold fast cache must exist");
        assert!(cold_fast.fast_probe);
        assert!(!cold_fast.status.gpu_available);

        // 5. Full probe upgrades cold fast cache to fast_probe=false, gpu_available=true
        write_probe_cache(&shared_dir, fp, false, &make_status(true));
        let upgraded = read_probe_cache(&shared_dir).expect("upgraded cache must exist");
        assert!(!upgraded.fast_probe);
        assert!(upgraded.status.gpu_available);

        // 6. On Unix, verify end-to-end probe_status_cached:
        //    (a) Cold GPU machine: first non-forced probe runs `--fast` (fast_probe=true),
        //        second non-forced probe automatically upgrades via full `--self-check` to
        //        `gpu_available=true` + `fast_probe=false`, third hits instant cache (<50ms)
        //        without spawning!
        //    (b) Fingerprint change when rebuilt as CPU-only venv MUST NOT leak stale gpu_available=true!
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let data_dir = base.join("app_data");
            let python_exe = venv_python_path_in(&shared_dir);
            fs::create_dir_all(python_exe.parent().unwrap()).unwrap();
            let call_log = base.join("probe_calls.log");
            let mock_py = format!(
                r#"#!/bin/sh
echo "$*" >> "{log}"
if echo "$*" | grep -q -- "--fast"; then
  echo '{{"ok":true,"fast":true,"onnxruntime":true,"basicPitch":true,"demucs":true,"ffmpegAvailable":true,"gpuAvailable":false}}'
else
  echo '{{"ok":true,"fast":false,"onnxruntime":true,"basicPitch":true,"demucs":true,"ffmpegAvailable":true,"gpuAvailable":true}}'
fi
"#,
                log = call_log.display()
            );
            fs::write(&python_exe, mock_py).unwrap();
            let mut perms = fs::metadata(&python_exe).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&python_exe, perms).unwrap();

            clear_probe_cache(&shared_dir);

            // Call 1 (cold start): runs `--fast`, marks fast_probe=true
            let first = probe_status_cached(&data_dir, Some(&shared_dir), false);
            assert!(first.installed);
            assert!(!first.gpu_available);
            assert!(read_probe_cache(&shared_dir).unwrap().fast_probe);
            assert_eq!(fs::read_to_string(&call_log).unwrap().lines().count(), 1);

            // Diagnostics fast path still returns cached installed=true without spawning
            let diag = probe_status_fast_for_diagnostics(&data_dir, Some(&shared_dir));
            assert!(diag.installed);
            assert_eq!(fs::read_to_string(&call_log).unwrap().lines().count(), 1);

            // Call 2 (non-forced): sees fast_probe=true -> auto-upgrades via full `--self-check`!
            let second = probe_status_cached(&data_dir, Some(&shared_dir), false);
            assert!(second.installed);
            assert!(
                second.gpu_available,
                "second probe must auto-upgrade fast_probe cache via full self-check"
            );
            let upgraded_cache = read_probe_cache(&shared_dir).unwrap();
            assert!(!upgraded_cache.fast_probe);
            assert!(upgraded_cache.status.gpu_available);
            assert_eq!(fs::read_to_string(&call_log).unwrap().lines().count(), 2);

            // Call 3 (non-forced): verified full-probe cache hit (<50ms, zero spawn)
            let t_hit = Instant::now();
            let third = probe_status_cached(&data_dir, Some(&shared_dir), false);
            assert!(t_hit.elapsed() < Duration::from_millis(50));
            assert!(third.installed);
            assert!(third.gpu_available);
            assert_eq!(
                fs::read_to_string(&call_log).unwrap().lines().count(),
                2,
                "verified full-probe cache hit must not spawn Python"
            );

            // Now rebuild `.venv` as CPU-only (different pyvenv.cfg fingerprint + python returns gpuAvailable=false even on full check)
            let mock_cpu_py = r#"#!/bin/sh
if echo "$*" | grep -q -- "--fast"; then
  echo '{"ok":true,"fast":true,"onnxruntime":true,"basicPitch":true,"demucs":true,"ffmpegAvailable":true,"gpuAvailable":false}'
else
  echo '{"ok":true,"fast":false,"onnxruntime":true,"basicPitch":true,"demucs":true,"ffmpegAvailable":true,"gpuAvailable":false}'
fi
"#;
            fs::write(&python_exe, mock_cpu_py).unwrap();
            let mut perms2 = fs::metadata(&python_exe).unwrap().permissions();
            perms2.set_mode(0o755);
            fs::set_permissions(&python_exe, perms2).unwrap();
            fs::write(
                &pyvenv_cfg,
                "home = /fake/python\nversion = 3.11.11\ninclude-system-site-packages = false\n",
            )
            .unwrap();

            let rebuilt = probe_status_cached(&data_dir, Some(&shared_dir), false);
            assert!(rebuilt.installed);
            assert!(
                !rebuilt.gpu_available,
                "stale gpu_available=true must NEVER leak across a pyvenv.cfg fingerprint rebuild"
            );
            assert!(!read_probe_cache(&shared_dir).unwrap().status.gpu_available);
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_fast_cache_upgrade_timeout_preserves_positive_cache_without_negative_cache() {
        // Platform-independent timeout classifier check
        assert!(is_self_check_timeout_error(&PlatformError::Transcriber(
            "self-check timed out".to_string()
        )));
        assert!(is_self_check_timeout_error(&PlatformError::Transcriber(
            "self-check timed out (pipe drain aborted because child/grandchild kept stdio open)"
                .to_string()
        )));
        assert!(!is_self_check_timeout_error(&PlatformError::Transcriber(
            "failed to spawn self-check process: not found".to_string()
        )));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let base = unique_temp_dir("skyduet_transcriber_upgrade_timeout");
            let _ = fs::remove_dir_all(&base);
            let data_dir = base.join("app_data");
            let shared_dir = base.join("SkyDuet-AI");
            let python_exe = venv_python_path_in(&shared_dir);
            fs::create_dir_all(python_exe.parent().unwrap()).unwrap();
            let pyvenv_cfg = shared_dir.join(".venv").join("pyvenv.cfg");
            fs::write(&pyvenv_cfg, "home = /fake/python\nversion = 3.11.9\n").unwrap();

            // Mock python: `--fast` succeeds immediately; full `--self-check` hangs (> timeout)
            let mock_slow_full = r#"#!/bin/sh
if echo "$*" | grep -q -- "--fast"; then
  echo '{"ok":true,"fast":true,"onnxruntime":true,"basicPitch":true,"demucs":true,"ffmpegAvailable":true,"gpuAvailable":false}'
  exit 0
fi
sleep 4
"#;
            fs::write(&python_exe, mock_slow_full).unwrap();
            let mut perms = fs::metadata(&python_exe).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&python_exe, perms).unwrap();

            // 1. Cold probe succeeds with fast_probe=true
            let first = probe_status_cached_with_timeout(
                &data_dir,
                Some(&shared_dir),
                false,
                Duration::from_millis(300),
            );
            assert!(first.installed);
            let cached_before = read_probe_cache(&shared_dir).expect("fast positive cache written");
            assert!(cached_before.fast_probe);
            assert!(cached_before.status.installed);

            // 2. Second probe attempts full-probe upgrade and times out ->
            //    MUST preserve existing fast_probe=true positive cache and return installed=true,
            //    with NO negative cache written!
            let second = probe_status_cached_with_timeout(
                &data_dir,
                Some(&shared_dir),
                false,
                Duration::from_millis(250),
            );
            assert!(
                second.installed,
                "full-probe timeout during fast-cache upgrade must return installed=true"
            );
            assert!(second.has_demucs);
            let cached_after = read_probe_cache(&shared_dir)
                .expect("existing fast_probe positive cache must be preserved on timeout");
            assert!(cached_after.fast_probe);
            assert!(cached_after.status.installed);
            assert!(
                !negative_probe_cache_path_in(&shared_dir).exists(),
                "full-probe timeout during fast-cache upgrade must NOT write negative cache"
            );

            // 3. Real non-zero exit (broken venv, NOT timeout) during upgrade STILL invalidates cache
            let mock_broken_full = r#"#!/bin/sh
echo "ModuleNotFoundError: No module named onnxruntime" >&2
exit 1
"#;
            fs::write(&python_exe, mock_broken_full).unwrap();
            let mut perms2 = fs::metadata(&python_exe).unwrap().permissions();
            perms2.set_mode(0o755);
            fs::set_permissions(&python_exe, perms2).unwrap();

            let broken = probe_status_cached_with_timeout(
                &data_dir,
                Some(&shared_dir),
                false,
                Duration::from_secs(2),
            );
            assert!(
                !broken.installed,
                "real non-zero self-check failure must invalidate fast_probe cache"
            );
            assert!(
                !probe_cache_path_in(&shared_dir).exists(),
                "positive cache must be cleared on real non-zero self-check error"
            );
            assert!(
                negative_probe_cache_path_in(&shared_dir).is_file(),
                "negative cache must be written on real non-zero self-check error"
            );

            let _ = fs::remove_dir_all(&base);
        }
    }
}
