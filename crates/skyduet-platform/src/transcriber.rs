use crate::driver::PlatformError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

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
    pub has_demucs: bool,
    pub has_basic_pitch: bool,
    pub has_onnx: bool,
    pub has_ffmpeg: bool,
    pub gpu_available: bool,
    pub message: String,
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

/// Returns the root folder `data_dir/ai_transcriber`.
pub fn plugin_root_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("ai_transcriber")
}

/// Returns the isolated `.venv` Python interpreter path for the current OS.
pub fn venv_python_path(data_dir: &Path) -> PathBuf {
    let venv_dir = plugin_root_dir(data_dir).join(".venv");
    #[cfg(target_os = "windows")]
    {
        venv_dir.join("Scripts").join("python.exe")
    }
    #[cfg(not(target_os = "windows"))]
    {
        venv_dir.join("bin").join("python")
    }
}

/// Returns the isolated bundled `uv` executable path under `data_dir/ai_transcriber/bin`.
pub fn bundled_uv_path(data_dir: &Path) -> PathBuf {
    let bin_dir = plugin_root_dir(data_dir).join("bin");
    #[cfg(target_os = "windows")]
    {
        bin_dir.join("uv.exe")
    }
    #[cfg(not(target_os = "windows"))]
    {
        bin_dir.join("uv")
    }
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

/// Extracts the latest embedded `transcribe.py` and `requirements.txt` into `data_dir/ai_transcriber/`.
pub fn ensure_plugin_files(data_dir: &Path) -> Result<PathBuf, PlatformError> {
    let script_dir = plugin_root_dir(data_dir);
    fs::create_dir_all(&script_dir)?;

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

    Ok(script_dir)
}

/// Searches for `uv` in the isolated plugin directory, standard user paths, and system `PATH`.
pub fn find_uv_binary(data_dir: &Path) -> Option<PathBuf> {
    let bundled = bundled_uv_path(data_dir);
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

/// Probes whether the isolated AI transcriber Python runtime and dependencies are installed.
pub fn probe_status(data_dir: &Path) -> AiTranscriberStatus {
    let script_dir = ensure_plugin_files(data_dir).unwrap_or_else(|_| plugin_root_dir(data_dir));
    let script_dir_str = script_dir.to_string_lossy().to_string();
    let uv_path = find_uv_binary(data_dir).map(|p| p.to_string_lossy().to_string());
    let python_exe = venv_python_path(data_dir);

    if !python_exe.is_file() {
        return AiTranscriberStatus {
            installed: false,
            installing: false,
            busy: false,
            python_path: None,
            uv_path,
            script_dir: script_dir_str,
            has_demucs: false,
            has_basic_pitch: false,
            has_onnx: false,
            has_ffmpeg: false,
            gpu_available: false,
            message: "尚未安装 AI 扒谱插件运行环境，点击一键安装后即可将 MP3/WAV 自动转为多轨 MIDI"
                .to_string(),
        };
    }

    let python_str = python_exe.to_string_lossy().to_string();
    let script_path = script_dir.join("transcribe.py");

    let mut cmd = Command::new(&python_exe);
    cmd.arg(&script_path)
        .arg("--self-check")
        .env("PYTHONIOENCODING", "utf-8");

    match run_command_with_timeout(&mut cmd, Duration::from_secs(15)) {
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
            has_demucs: false,
            has_basic_pitch: false,
            has_onnx: false,
            has_ffmpeg: false,
            gpu_available: false,
            message: format!("AI 插件状态探测异常: {}", err),
        },
    }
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
/// and Demucs 4-stem separation runtime, reporting step-by-step progress.
pub fn install_runtime<F>(
    data_dir: &Path,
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
    let script_dir = ensure_plugin_files(data_dir)?;
    check_cancelled(cancel_flag, "安装任务")?;

    // Step 1: Locate or install `uv`
    let uv_bin = if let Some(existing) = find_uv_binary(data_dir) {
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
        find_uv_binary(data_dir).ok_or_else(|| {
            PlatformError::Transcriber(
                "uv 安装脚本执行完毕，但未找到 uv 可执行文件，请检查网络连接".to_string(),
            )
        })?
    };

    // Step 2: Create isolated Python 3.11 virtual environment
    let venv_dir = script_dir.join(".venv");
    let venv_python = venv_python_path(data_dir);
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
    apply_uv_pip_mirror(&mut demucs_cmd, opts.use_china_mirror);
    run_cancellable_command(&mut demucs_cmd, cancel_flag, "安装 Demucs 分轨引擎")?;

    // Step 6: Verify installation with --self-check
    emit("verify", 94, "正在校验 AI 扒谱运行环境...", false, None);
    check_cancelled(cancel_flag, "环境校验")?;
    let status = probe_status(data_dir);
    if !status.installed {
        return Err(PlatformError::Transcriber(format!(
            "安装已完成但环境自检未通过: {}",
            status.message
        )));
    }

    emit("done", 100, &status.message, true, None);
    Ok(status)
}

/// Executes `transcribe.py` inside the isolated `.venv` to convert an audio file into a multi-track MIDI.
pub fn run_transcribe_audio<F>(
    data_dir: &Path,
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

    let script_dir = ensure_plugin_files(data_dir)?;
    let python_exe = venv_python_path(data_dir);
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
        assert!(!status.has_demucs);
        assert!(!status.has_basic_pitch);
        assert!(!status.has_onnx);
        assert!(!status.has_ffmpeg);
        assert!(!status.gpu_available);
        assert!(Path::new(&status.script_dir)
            .join("transcribe.py")
            .is_file());

        let _ = fs::remove_dir_all(&tmp);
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
    }
}
