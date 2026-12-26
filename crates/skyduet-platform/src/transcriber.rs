use crate::driver::PlatformError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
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
    status: AiTranscriberStatus,
}

fn probe_cache_path_in(runtime_root: &Path) -> PathBuf {
    runtime_root.join(PROBE_CACHE_FILENAME)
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
    status: &AiTranscriberStatus,
) {
    let cache = ProbeCacheFile {
        fingerprint,
        status: status.clone(),
    };
    if let Ok(json) = serde_json::to_string_pretty(&cache) {
        let _ = fs::write(probe_cache_path_in(runtime_root), json);
    }
}

fn clear_probe_cache(runtime_root: &Path) {
    let path = probe_cache_path_in(runtime_root);
    if path.exists() {
        let _ = fs::remove_file(path);
    }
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

/// Runs a short-lived command with a hard timeout so status probing never blocks the UI.
fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
) -> Result<(bool, String, String), PlatformError> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    configure_background_command(cmd);

    let mut child = cmd.spawn().map_err(|e| {
        PlatformError::Transcriber(format!("failed to spawn self-check process: {}", e))
    })?;

    let stdout_handle = child.stdout.take().map(|out| {
        thread::spawn(move || {
            let mut buf = String::new();
            let mut reader = BufReader::new(out);
            let _ = std::io::Read::read_to_string(&mut reader, &mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|err| {
        thread::spawn(move || {
            let mut buf = String::new();
            let mut reader = BufReader::new(err);
            let _ = std::io::Read::read_to_string(&mut reader, &mut buf);
            buf
        })
    });

    let start = Instant::now();
    let status = loop {
        match child.try_wait()? {
            Some(st) => break st,
            None => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(PlatformError::Transcriber(
                        "self-check timed out".to_string(),
                    ));
                }
                thread::sleep(Duration::from_millis(40));
            }
        }
    };

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    Ok((status.success(), stdout, stderr))
}

/// Probes whether the isolated AI transcriber Python runtime and dependencies are installed,
/// with `probe_cache.json` fast-path caching keyed on `.venv/pyvenv.cfg` mtime + size.
///
/// - When `!force_refresh` and `probe_cache.json` matches the current `.venv/pyvenv.cfg`
///   fingerprint with `installed == true`, returns immediately without spawning Python
///   or recursively traversing `.venv` disk usage.
/// - On cache miss (`!force_refresh`), invokes `transcribe.py --self-check --fast`
///   (falling back to `--self-check` if an older script does not accept `--fast`).
/// - When `force_refresh == true`, runs full `--self-check` and refreshes `disk_usage_bytes`.
pub fn probe_status_cached(
    data_dir: &Path,
    shared_root: Option<&Path>,
    force_refresh: bool,
) -> AiTranscriberStatus {
    let runtime_root = plugin_root_dir_with_shared(data_dir, shared_root);
    let runtime_dir_str = runtime_root.to_string_lossy().to_string();
    let python_exe = venv_python_path_in(&runtime_root);

    if !python_exe.is_file() {
        clear_probe_cache(&runtime_root);
        let uv_path = find_uv_binary_in(&runtime_root).map(|p| p.to_string_lossy().to_string());
        let disk_usage_bytes = total_ai_disk_usage_bytes(data_dir, shared_root);
        return AiTranscriberStatus {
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
    }

    let current_fp = read_venv_fingerprint(&runtime_root);
    if !force_refresh {
        if let (Some(fp), Some(cached)) = (current_fp.as_ref(), read_probe_cache(&runtime_root)) {
            if &cached.fingerprint == fp && cached.status.installed {
                return cached.status;
            }
        }
    }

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
        run_command_with_timeout(&mut cmd, Duration::from_secs(15))
    };

    let check_res = if !force_refresh {
        match run_check(true) {
            Ok((false, _out, ref err)) if err.contains("unrecognized arguments: --fast") => {
                run_check(false)
            }
            other => other,
        }
    } else {
        run_check(false)
    };

    let status = match check_res {
        Ok((true, stdout, _stderr)) => {
            let parsed = stdout
                .lines()
                .rev()
                .find_map(|line| serde_json::from_str::<SelfCheckJson>(line.trim()).ok());
            match parsed {
                Some(check) => {
                    let core_installed =
                        check.onnxruntime && check.basic_pitch && check.ffmpeg_available;
                    let message = if core_installed && check.demucs {
                        if check.gpu_available {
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
                        gpu_available: check.gpu_available,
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
        if let Some(fp) = current_fp {
            write_probe_cache(&runtime_root, fp, &status);
        }
    } else {
        clear_probe_cache(&runtime_root);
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

/// Runs a subprocess while polling `cancel_flag` every 120ms so cancellation kills it promptly.
fn run_cancellable_command(
    cmd: &mut Command,
    cancel_flag: &AtomicBool,
    step_label: &str,
) -> Result<(), PlatformError> {
    check_cancelled(cancel_flag, step_label)?;

    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    configure_background_command(cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| PlatformError::Transcriber(format!("启动「{}」失败: {}", step_label, e)))?;

    let stdout_handle = child.stdout.take().map(|out| {
        thread::spawn(move || {
            let mut tail = Vec::new();
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if !line.trim().is_empty() {
                    tail.push(line);
                    if tail.len() > 8 {
                        tail.remove(0);
                    }
                }
            }
            tail
        })
    });

    let stderr_handle = child.stderr.take().map(|err| {
        thread::spawn(move || {
            let mut tail = Vec::new();
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                if !line.trim().is_empty() {
                    tail.push(line);
                    if tail.len() > 8 {
                        tail.remove(0);
                    }
                }
            }
            tail
        })
    });

    let status = loop {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(PlatformError::Transcriber(format!("已取消{}", step_label)));
        }
        match child.try_wait()? {
            Some(st) => break st,
            None => thread::sleep(Duration::from_millis(120)),
        }
    };

    let out_tail = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let err_tail = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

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

fn build_uv_install_command(bin_dir: &Path) -> Command {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("powershell");
        c.args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "irm https://astral.sh/uv/install.ps1 | iex",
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
        let mut uv_cmd = build_uv_install_command(&bin_dir);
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
    let stderr = child.stderr.take();

    let (tx, rx) = mpsc::channel::<String>();
    let stdout_thread = thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });

    let stderr_thread = stderr.map(|err| {
        thread::spawn(move || {
            let mut tail = Vec::new();
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                if !line.trim().is_empty() {
                    tail.push(line);
                    if tail.len() > 10 {
                        tail.remove(0);
                    }
                }
            }
            tail
        })
    });

    let mut last_error_msg: Option<String> = None;

    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_thread.join();
            if let Some(h) = stderr_thread {
                let _ = h.join();
            }
            return Err(PlatformError::Transcriber(
                "已取消 AI 音频扒谱任务".to_string(),
            ));
        }

        match rx.recv_timeout(Duration::from_millis(120)) {
            Ok(line) => {
                if let Some(parsed) = parse_transcribe_progress_line(&line) {
                    if parsed.stage == "error" {
                        last_error_msg = Some(parsed.message.clone());
                    }
                    on_progress(parsed.into_progress_event());
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    let status = child.wait()?;
    let _ = stdout_thread.join();
    let stderr_tail = stderr_thread
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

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
        write_probe_cache(&shared_dir, fp.clone(), &cached_status);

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
        write_probe_cache(&shared_dir, fp, &cached_status);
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
}
