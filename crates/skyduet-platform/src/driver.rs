use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum PlatformError {
    #[error("key output error: {0}")]
    KeyOutput(String),
    #[error("audio loopback error: {0}")]
    AudioLoopback(String),
    #[error("platform unsupported: {0}")]
    Unsupported(String),
    #[error("storage error: {0}")]
    Storage(String),
    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", content = "detail", rename_all = "snake_case")]
pub enum FocusTargetResult {
    Focused,
    ProcessNotRunning,
    PermissionDenied(String),
}

/// Pure-Rust cross-platform PCM byte decoder & multi-channel mono downmixer.
/// Supports 1/2/6/8 (or arbitrary >=1) channels of Float32, Float64, Int16, Int24, and Int32
/// little-endian interleaved audio streams, averaging channels into normalized mono `f32`.
pub fn downmix_pcm_bytes_to_mono(
    raw: &[u8],
    channels: usize,
    bits_per_sample: u16,
    is_float: bool,
) -> Vec<f32> {
    if channels == 0 || raw.is_empty() {
        return Vec::new();
    }
    let bytes_per_sample = (bits_per_sample / 8) as usize;
    if bytes_per_sample == 0 {
        return Vec::new();
    }
    let supported = matches!(
        (is_float, bits_per_sample),
        (true, 32) | (true, 64) | (false, 16) | (false, 24) | (false, 32)
    );
    if !supported {
        return Vec::new();
    }

    let frame_bytes = channels * bytes_per_sample;
    let frame_count = raw.len() / frame_bytes;
    let mut mono = Vec::with_capacity(frame_count);

    for f in 0..frame_count {
        let base = f * frame_bytes;
        let mut acc = 0.0f64;
        for ch in 0..channels {
            let off = base + ch * bytes_per_sample;
            let sample = match (is_float, bits_per_sample) {
                (true, 32) => {
                    let v = f32::from_le_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]])
                        as f64;
                    if v.is_finite() {
                        v
                    } else {
                        0.0
                    }
                }
                (true, 64) => {
                    let v = f64::from_le_bytes([
                        raw[off],
                        raw[off + 1],
                        raw[off + 2],
                        raw[off + 3],
                        raw[off + 4],
                        raw[off + 5],
                        raw[off + 6],
                        raw[off + 7],
                    ]);
                    if v.is_finite() {
                        v
                    } else {
                        0.0
                    }
                }
                (false, 16) => i16::from_le_bytes([raw[off], raw[off + 1]]) as f64 / 32768.0,
                (false, 24) => {
                    let b0 = raw[off] as i32;
                    let b1 = (raw[off + 1] as i32) << 8;
                    let b2 = (raw[off + 2] as i8 as i32) << 16;
                    (b0 | b1 | b2) as f64 / 8_388_608.0
                }
                (false, 32) => {
                    i32::from_le_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]]) as f64
                        / 2_147_483_648.0
                }
                _ => 0.0,
            };
            acc += sample;
        }
        mono.push((acc / channels as f64) as f32);
    }

    mono
}

/// Reads available raw PCM packets from a capture callback into `raw_queue`, propagating any
/// stream/device read failure immediately instead of swallowing errors into silence, then
/// downmixes complete frames into mono `f32`.
#[cfg(any(target_os = "windows", test))]
fn read_available_mono_from_reader<E, F>(
    raw_queue: &mut std::collections::VecDeque<u8>,
    scratch: &mut Vec<u8>,
    channels: usize,
    bits_per_sample: u16,
    is_float: bool,
    frame_bytes: usize,
    mut read_into_deque: F,
) -> Result<Vec<f32>, PlatformError>
where
    E: std::fmt::Display,
    F: FnMut(&mut std::collections::VecDeque<u8>) -> Result<(), E>,
{
    read_into_deque(raw_queue)
        .map_err(|e| PlatformError::AudioLoopback(format!("音频采集流中断或设备失效: {}", e)))?;
    if frame_bytes == 0 {
        return Ok(Vec::new());
    }
    let avail_frames = raw_queue.len() / frame_bytes;
    if avail_frames == 0 {
        return Ok(Vec::new());
    }
    let take_bytes = avail_frames * frame_bytes;
    scratch.clear();
    scratch.reserve(take_bytes);
    for _ in 0..take_bytes {
        if let Some(b) = raw_queue.pop_front() {
            scratch.push(b);
        }
    }
    Ok(downmix_pcm_bytes_to_mono(
        scratch,
        channels,
        bits_per_sample,
        is_float,
    ))
}

/// Returns `true` when the current process is running with Administrator elevation on Windows.
/// Always returns `false` on non-Windows platforms.
pub fn is_process_elevated() -> bool {
    #[cfg(target_os = "windows")]
    {
        windows_impl::is_process_elevated_windows()
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

/// Abstract keyboard input driver; implemented by Win32 SendInput on Windows and MockDriver on macOS/tests.
pub trait KeyOutputDriver: Send + Sync {
    fn key_down(&self, key_label: &str) -> Result<(), PlatformError>;
    fn key_up(&self, key_label: &str) -> Result<(), PlatformError>;
    fn release_all(&self);
    fn is_target_focused(&self, process_name: &str) -> bool;

    /// Finds the target game window (e.g. `Sky.exe`), restores it if minimized, brings it to
    /// the foreground, and verifies focus. Defaults to `Ok(())` for compatibility wrappers.
    fn focus_target_window(&self, _process_name: &str) -> Result<(), PlatformError> {
        Ok(())
    }
}

/// Reusable loopback audio capture session (holds a single WASAPI `IAudioClient` on Windows
/// across multi-key sampling, supporting <=20ms cancellation and `Drop` stream teardown).
pub trait AudioLoopbackSession {
    /// Native sample rate (Hz) of the underlying audio stream.
    fn sample_rate(&self) -> u32;

    /// Captures a mono PCM window of `duration_ms` (after `pre_action_delay_ms`), invoking
    /// `on_stream_ready` once the stream is live and flushed, while polling `cancel_flag` at <=20ms.
    fn capture_window_with_action(
        &mut self,
        duration_ms: u64,
        pre_action_delay_ms: u64,
        cancel_flag: Option<&AtomicBool>,
        on_stream_ready: &mut (dyn FnMut() -> Result<(), PlatformError> + Send),
    ) -> Result<(Vec<f32>, u32), PlatformError>;
}

struct FallbackLoopbackSession<'a, S: AudioLoopbackSource + ?Sized> {
    source: &'a S,
    device_id: Option<String>,
    sample_rate: u32,
}

impl<S: AudioLoopbackSource + ?Sized> AudioLoopbackSession for FallbackLoopbackSession<'_, S> {
    fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    fn capture_window_with_action(
        &mut self,
        duration_ms: u64,
        pre_action_delay_ms: u64,
        cancel_flag: Option<&AtomicBool>,
        on_stream_ready: &mut (dyn FnMut() -> Result<(), PlatformError> + Send),
    ) -> Result<(Vec<f32>, u32), PlatformError> {
        if cancel_flag.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return Err(PlatformError::AudioLoopback("自动采音已取消".to_string()));
        }
        let (pcm, sr) = self.source.capture_mono_pcm_with_action(
            self.device_id.as_deref(),
            duration_ms,
            pre_action_delay_ms,
            on_stream_ready,
        )?;
        if sr > 0 {
            self.sample_rate = sr;
        }
        if cancel_flag.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return Err(PlatformError::AudioLoopback("自动采音已取消".to_string()));
        }
        Ok((pcm, sr))
    }
}

/// Abstract system audio loopback source; implemented by WASAPI Loopback on Windows.
pub trait AudioLoopbackSource: Send + Sync {
    fn list_output_devices(&self) -> Result<Vec<AudioDeviceInfo>, PlatformError>;
    fn capture_mono_pcm(
        &self,
        device_id: Option<&str>,
        duration_ms: u64,
    ) -> Result<(Vec<f32>, u32), PlatformError>;

    /// Starts the audio loopback stream FIRST, waits `pre_action_delay_ms` (e.g. 60–80ms)
    /// so the audio pipeline is live, then invokes `on_stream_ready` to press the key and
    /// finishes capturing `duration_ms` of audio without losing the attack transient.
    fn capture_mono_pcm_with_action(
        &self,
        device_id: Option<&str>,
        duration_ms: u64,
        pre_action_delay_ms: u64,
        on_stream_ready: &mut (dyn FnMut() -> Result<(), PlatformError> + Send),
    ) -> Result<(Vec<f32>, u32), PlatformError> {
        let _ = pre_action_delay_ms;
        on_stream_ready()?;
        self.capture_mono_pcm(device_id, duration_ms)
    }

    /// Opens a reusable loopback capture session that keeps a single underlying audio stream
    /// alive across multiple key captures. Default implementation falls back to single-shot
    /// `capture_mono_pcm_with_action` for full compatibility with mocks and non-Windows targets.
    fn open_loopback_session<'a>(
        &'a self,
        device_id: Option<&str>,
    ) -> Result<Box<dyn AudioLoopbackSession + 'a>, PlatformError> {
        Ok(Box::new(FallbackLoopbackSession {
            source: self,
            device_id: device_id.map(ToOwned::to_owned),
            sample_rate: 48_000,
        }))
    }

    /// Continuously monitors loopback audio in `chunk_ms` windows up to `max_duration_ms`,
    /// passing `(mono_pcm_chunk, actual_sample_rate)` to `on_chunk`.
    /// Stops immediately and returns `Ok(())` when `on_chunk` returns `true` (trigger hit),
    /// `stop_flag` is set, or `max_duration_ms` elapses.
    ///
    /// Default implementation loops `capture_mono_pcm` for Mock / non-Windows sources;
    /// Windows WASAPI overrides this to keep a single `IAudioClient` stream open continuously.
    fn monitor_mono_pcm_stream(
        &self,
        device_id: Option<&str>,
        max_duration_ms: u64,
        chunk_ms: u64,
        stop_flag: &AtomicBool,
        on_chunk: &mut dyn FnMut(&[f32], u32) -> bool,
    ) -> Result<(), PlatformError> {
        let step_ms = chunk_ms.max(20);
        let start = Instant::now();
        let max_dur = Duration::from_millis(max_duration_ms);
        let mut simulated_elapsed_ms = 0u64;

        while !stop_flag.load(Ordering::Acquire)
            && start.elapsed() < max_dur
            && simulated_elapsed_ms < max_duration_ms
        {
            let remaining_ms = max_duration_ms.saturating_sub(simulated_elapsed_ms);
            let capture_ms = step_ms.min(remaining_ms).max(1);
            let (pcm, sr) = self.capture_mono_pcm(device_id, capture_ms)?;
            simulated_elapsed_ms = simulated_elapsed_ms.saturating_add(capture_ms);
            if stop_flag.load(Ordering::Acquire) {
                break;
            }
            if !pcm.is_empty() && on_chunk(&pcm, sr) {
                break;
            }
        }
        Ok(())
    }
}

/// Safe wrapper that tracks pressed keys to guarantee zero stuck keys on pause/abort/drop.
pub struct SafeKeyGuard<D: KeyOutputDriver> {
    inner: D,
    pressed: Mutex<HashSet<String>>,
}

impl<D: KeyOutputDriver> SafeKeyGuard<D> {
    pub fn new(inner: D) -> Self {
        Self {
            inner,
            pressed: Mutex::new(HashSet::new()),
        }
    }

    pub fn press(&self, key: &str) -> Result<(), PlatformError> {
        self.inner.key_down(key)?;
        if let Ok(mut set) = self.pressed.lock() {
            set.insert(key.to_string());
        }
        Ok(())
    }

    pub fn release(&self, key: &str) -> Result<(), PlatformError> {
        let res = self.inner.key_up(key);
        if let Ok(mut set) = self.pressed.lock() {
            set.remove(key);
        }
        res
    }

    pub fn release_all_pressed(&self) {
        let keys: Vec<String> = if let Ok(mut set) = self.pressed.lock() {
            set.drain().collect()
        } else {
            Vec::new()
        };
        for k in keys {
            let _ = self.inner.key_up(&k);
        }
        self.inner.release_all();
    }

    pub fn is_target_focused(&self, process_name: &str) -> bool {
        self.inner.is_target_focused(process_name)
    }

    pub fn focus_target_window(&self, process_name: &str) -> Result<(), PlatformError> {
        self.inner.focus_target_window(process_name)
    }

    pub fn pressed_count(&self) -> usize {
        self.pressed.lock().map(|s| s.len()).unwrap_or(0)
    }
}

impl<D: KeyOutputDriver> Drop for SafeKeyGuard<D> {
    fn drop(&mut self) {
        self.release_all_pressed();
    }
}

/// Recording mock driver for macOS UI preview and deterministic unit tests.
#[derive(Default, Clone)]
pub struct MockPlatformDriver {
    pub log: Arc<Mutex<Vec<(String, bool)>>>,
    pub focused: Arc<Mutex<bool>>,
    pub mock_audio_freq: Arc<Mutex<f64>>,
    pub mock_sustain: Arc<Mutex<bool>>,
    pub mock_focus_error: Arc<Mutex<Option<String>>>,
}

impl MockPlatformDriver {
    pub fn new() -> Self {
        Self {
            log: Arc::new(Mutex::new(Vec::new())),
            focused: Arc::new(Mutex::new(true)),
            mock_audio_freq: Arc::new(Mutex::new(349.23)), // F4 default mock
            mock_sustain: Arc::new(Mutex::new(false)),
            mock_focus_error: Arc::new(Mutex::new(None)),
        }
    }

    pub fn recorded_events(&self) -> Vec<(String, bool)> {
        self.log.lock().map(|l| l.clone()).unwrap_or_default()
    }
}

impl KeyOutputDriver for MockPlatformDriver {
    fn key_down(&self, key_label: &str) -> Result<(), PlatformError> {
        if let Ok(mut l) = self.log.lock() {
            l.push((key_label.to_string(), true));
        }
        Ok(())
    }

    fn key_up(&self, key_label: &str) -> Result<(), PlatformError> {
        if let Ok(mut l) = self.log.lock() {
            l.push((key_label.to_string(), false));
        }
        Ok(())
    }

    fn release_all(&self) {}

    fn is_target_focused(&self, _process_name: &str) -> bool {
        self.focused.lock().map(|f| *f).unwrap_or(true)
    }

    fn focus_target_window(&self, _process_name: &str) -> Result<(), PlatformError> {
        if let Ok(err_guard) = self.mock_focus_error.lock() {
            if let Some(msg) = err_guard.as_ref() {
                if let Ok(mut f) = self.focused.lock() {
                    *f = false;
                }
                return Err(PlatformError::KeyOutput(msg.clone()));
            }
        }
        if let Ok(mut f) = self.focused.lock() {
            *f = true;
        }
        Ok(())
    }
}

impl AudioLoopbackSource for MockPlatformDriver {
    fn list_output_devices(&self) -> Result<Vec<AudioDeviceInfo>, PlatformError> {
        Ok(vec![AudioDeviceInfo {
            id: "mock_loopback_default".to_string(),
            name: "Simulated Loopback (macOS Dev Mode)".to_string(),
            is_default: true,
        }])
    }

    fn capture_mono_pcm(
        &self,
        _device_id: Option<&str>,
        duration_ms: u64,
    ) -> Result<(Vec<f32>, u32), PlatformError> {
        let sr = 48_000u32;
        let len = ((sr as u64 * duration_ms) / 1000) as usize;
        let freq = self.mock_audio_freq.lock().map(|f| *f).unwrap_or(261.63);
        let sustain = self.mock_sustain.lock().map(|s| *s).unwrap_or(false);
        let samples: Vec<f32> = (0..len)
            .map(|i| {
                let t = (i as f64) / (sr as f64);
                let env = if sustain { 1.0 } else { (-4.0 * t).exp() };
                (0.55 * env * (2.0 * std::f64::consts::PI * freq * t).sin()
                    + 0.2 * env * (2.0 * std::f64::consts::PI * 2.0 * freq * t).sin())
                    as f32
            })
            .collect();
        Ok((samples, sr))
    }
}

/// Creates the native Windows driver when built on Windows, or MockPlatformDriver on macOS/Linux.
pub fn create_default_key_driver() -> Box<dyn KeyOutputDriver> {
    #[cfg(target_os = "windows")]
    {
        Box::new(windows_impl::WinKeyDriver)
    }
    #[cfg(not(target_os = "windows"))]
    {
        Box::new(MockPlatformDriver::new())
    }
}

pub fn create_default_audio_source() -> Box<dyn AudioLoopbackSource> {
    #[cfg(target_os = "windows")]
    {
        Box::new(windows_impl::WasapiLoopbackDriver)
    }
    #[cfg(not(target_os = "windows"))]
    {
        Box::new(MockPlatformDriver::new())
    }
}

#[cfg(target_os = "windows")]
pub mod windows_impl {
    use super::{
        read_available_mono_from_reader, AudioDeviceInfo, AudioLoopbackSession,
        AudioLoopbackSource, KeyOutputDriver, PlatformError,
    };
    use std::collections::VecDeque;
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};
    use wasapi::{
        get_default_device, initialize_mta, DeviceCollection, Direction, SampleType, ShareMode,
    };
    use windows::core::PWSTR;
    use windows::Win32::Foundation::{CloseHandle, BOOL, HANDLE, HWND, LPARAM};
    use windows::Win32::System::Threading::{
        AttachThreadInput, GetCurrentProcess, GetCurrentThreadId, OpenProcess,
        QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS,
        KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, MAPVK_VK_TO_VSC, VIRTUAL_KEY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, EnumWindows, GetForegroundWindow, GetWindowThreadProcessId, IsIconic,
        IsWindowVisible, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    #[repr(C)]
    struct TokenElevation {
        token_is_elevated: u32,
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(
            process_handle: *mut c_void,
            desired_access: u32,
            token_handle: *mut *mut c_void,
        ) -> i32;
        fn GetTokenInformation(
            token_handle: *mut c_void,
            token_information_class: u32,
            token_information: *mut c_void,
            token_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
    }

    /// Checks whether the current Windows process holds an elevated Administrator token.
    pub fn is_process_elevated_windows() -> bool {
        const TOKEN_QUERY: u32 = 0x0008;
        const TOKEN_ELEVATION_CLASS: u32 = 20;

        unsafe {
            let process = GetCurrentProcess();
            let mut token_raw: *mut c_void = std::ptr::null_mut();
            if OpenProcessToken(process.0, TOKEN_QUERY, &mut token_raw) == 0 || token_raw.is_null()
            {
                return false;
            }
            let mut elevation = TokenElevation {
                token_is_elevated: 0,
            };
            let mut ret_len = 0u32;
            let ok = GetTokenInformation(
                token_raw,
                TOKEN_ELEVATION_CLASS,
                (&mut elevation as *mut TokenElevation).cast::<c_void>(),
                size_of::<TokenElevation>() as u32,
                &mut ret_len,
            );
            let _ = CloseHandle(HANDLE(token_raw));
            ok != 0 && elevation.token_is_elevated != 0
        }
    }

    fn process_image_matches(pid: u32, target_lower: &str) -> bool {
        if pid == 0 {
            return false;
        }
        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return false;
            };
            let mut buf = [0u16; 512];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
            .is_ok();
            let _ = CloseHandle(handle);
            if !ok {
                return false;
            }
            let path_lower = String::from_utf16_lossy(&buf[..len as usize]).to_lowercase();
            path_lower == target_lower
                || path_lower.ends_with(&format!("\\{}", target_lower))
                || path_lower.ends_with(&format!("/{}", target_lower))
        }
    }

    struct EnumProcessWindowCtx {
        target_lower: String,
        found: Option<HWND>,
    }

    unsafe extern "system" fn enum_process_window_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut EnumProcessWindowCtx);
        if !IsWindowVisible(hwnd).as_bool() {
            return BOOL(1);
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if process_image_matches(pid, &ctx.target_lower) {
            ctx.found = Some(hwnd);
            return BOOL(0);
        }
        BOOL(1)
    }

    fn find_visible_window_for_process(process_name: &str) -> Option<HWND> {
        let mut ctx = EnumProcessWindowCtx {
            target_lower: process_name.trim().to_lowercase(),
            found: None,
        };
        if ctx.target_lower.is_empty() {
            return None;
        }
        unsafe {
            let lparam = LPARAM((&mut ctx as *mut EnumProcessWindowCtx).cast::<c_void>() as isize);
            let _ = EnumWindows(Some(enum_process_window_cb), lparam);
        }
        ctx.found
    }

    #[derive(Default)]
    pub struct WinKeyDriver;

    impl KeyOutputDriver for WinKeyDriver {
        fn key_down(&self, key_label: &str) -> Result<(), PlatformError> {
            send_scancode_key(key_label, false)
        }

        fn key_up(&self, key_label: &str) -> Result<(), PlatformError> {
            send_scancode_key(key_label, true)
        }

        fn release_all(&self) {}

        fn is_target_focused(&self, process_name: &str) -> bool {
            unsafe {
                let hwnd = GetForegroundWindow();
                if hwnd.0.is_null() {
                    return false;
                }
                let mut pid = 0u32;
                GetWindowThreadProcessId(hwnd, Some(&mut pid));
                process_image_matches(pid, &process_name.trim().to_lowercase())
            }
        }

        fn focus_target_window(&self, process_name: &str) -> Result<(), PlatformError> {
            let Some(hwnd) = find_visible_window_for_process(process_name) else {
                return Err(PlatformError::KeyOutput(format!(
                    "未检测到运行中的 {} 窗口，请先启动游戏",
                    process_name
                )));
            };

            unsafe {
                if IsIconic(hwnd).as_bool() {
                    let _ = ShowWindow(hwnd, SW_RESTORE);
                }

                let cur_tid = GetCurrentThreadId();
                let fg_hwnd = GetForegroundWindow();
                let fg_tid = if fg_hwnd.0.is_null() {
                    0
                } else {
                    GetWindowThreadProcessId(fg_hwnd, None)
                };
                let target_tid = GetWindowThreadProcessId(hwnd, None);

                let attached_fg = if fg_tid != 0 && fg_tid != cur_tid {
                    AttachThreadInput(cur_tid, fg_tid, true).as_bool()
                } else {
                    false
                };
                let attached_target =
                    if target_tid != 0 && target_tid != cur_tid && target_tid != fg_tid {
                        AttachThreadInput(cur_tid, target_tid, true).as_bool()
                    } else {
                        false
                    };

                let _ = BringWindowToTop(hwnd);
                let _ = SetForegroundWindow(hwnd);

                if attached_target {
                    let _ = AttachThreadInput(cur_tid, target_tid, false);
                }
                if attached_fg {
                    let _ = AttachThreadInput(cur_tid, fg_tid, false);
                }
            }

            std::thread::sleep(Duration::from_millis(80));
            if !self.is_target_focused(process_name) {
                return Err(PlatformError::KeyOutput(
                    "检测到游戏窗口但无法切至前台（权限不匹配），请右键以管理员身份运行 SkyDuet"
                        .to_string(),
                ));
            }

            Ok(())
        }
    }

    fn send_scancode_key(key_label: &str, key_up: bool) -> Result<(), PlatformError> {
        let vk = key_label_to_vk(key_label)
            .ok_or_else(|| PlatformError::KeyOutput(format!("Unsupported key: {}", key_label)))?;
        let scancode = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
        let mut flags = KEYEVENTF_SCANCODE;
        if key_up {
            flags |= KEYEVENTF_KEYUP;
        }
        let input = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: scancode,
                    dwFlags: KEYBD_EVENT_FLAGS(flags.0),
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let sent = unsafe { SendInput(&[input], size_of::<INPUT>() as i32) };
        if sent == 0 {
            return Err(PlatformError::KeyOutput(
                "SendInput returned 0 (check UIPI / administrator privilege match)".to_string(),
            ));
        }
        Ok(())
    }

    fn key_label_to_vk(label: &str) -> Option<u16> {
        let s = label.trim().to_uppercase();
        if s.len() == 1 {
            let b = s.as_bytes()[0];
            if b.is_ascii_alphanumeric() {
                return Some(b as u16);
            }
            return match b {
                b';' => Some(0xBA),
                b',' => Some(0xBC),
                b'.' => Some(0xBE),
                b'/' => Some(0xBF),
                b'[' => Some(0xDB),
                b']' => Some(0xDD),
                _ => None,
            };
        }
        match s.as_str() {
            "F1" => Some(0x70),
            "F2" => Some(0x71),
            "F3" => Some(0x72),
            "F4" => Some(0x73),
            "F5" => Some(0x74),
            "F6" => Some(0x75),
            "F7" => Some(0x76),
            "F8" => Some(0x77),
            "F9" => Some(0x78),
            "F10" => Some(0x79),
            "F11" => Some(0x7A),
            "F12" => Some(0x7B),
            _ => None,
        }
    }

    struct InitializedWasapiLoopback {
        audio_client: wasapi::AudioClient,
        event: wasapi::Handle,
        capture_client: wasapi::AudioCaptureClient,
        channels: usize,
        sample_rate: u32,
        bits_per_sample: u16,
        is_float: bool,
        frame_bytes: usize,
        stream_started: bool,
    }

    impl InitializedWasapiLoopback {
        fn open(device_id: Option<&str>) -> Result<Self, PlatformError> {
            let _ = initialize_mta();
            let selected = device_id.and_then(|target_id| {
                let collection = DeviceCollection::new(&Direction::Render).ok()?;
                (&collection)
                    .into_iter()
                    .flatten()
                    .find(|dev| dev.get_id().ok().as_deref() == Some(target_id))
            });
            let device = match selected {
                Some(dev) => dev,
                None => get_default_device(&Direction::Render)
                    .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?,
            };
            let mut audio_client = device
                .get_iaudioclient()
                .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;

            // Query device's native mix format (handles stereo/5.1/7.1, 44.1/48/96kHz, Float32/Int16/Int32)
            let mix = audio_client
                .get_mixformat()
                .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;
            let channels = (mix.get_nchannels() as usize).max(1);
            let sample_rate = mix.get_samplespersec();
            if sample_rate == 0 {
                return Err(PlatformError::AudioLoopback(
                    "WASAPI mix format returned 0 Hz sample rate".to_string(),
                ));
            }
            let bits_per_sample = mix.get_bitspersample();
            let is_float = matches!(
                mix.get_subformat().unwrap_or(SampleType::Float),
                SampleType::Float
            );
            let bytes_per_sample = ((bits_per_sample / 8) as usize).max(1);
            let frame_bytes = channels * bytes_per_sample;

            let (def_time, min_time) = audio_client
                .get_periods()
                .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;
            let buffer_time = def_time.max(min_time);

            // Initializing a Render device with Direction::Capture activates WASAPI Loopback
            // using native mix format with autoconvert = false to avoid silent AUDCLNT_E_UNSUPPORTED_FORMAT.
            audio_client
                .initialize_client(
                    &mix,
                    buffer_time,
                    &Direction::Capture,
                    &ShareMode::Shared,
                    false,
                )
                .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;
            let event = audio_client
                .set_get_eventhandle()
                .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;
            let capture_client = audio_client
                .get_audiocaptureclient()
                .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;

            audio_client
                .start_stream()
                .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;

            Ok(Self {
                audio_client,
                event,
                capture_client,
                channels,
                sample_rate,
                bits_per_sample,
                is_float,
                frame_bytes,
                stream_started: true,
            })
        }

        fn read_available_mono(
            &self,
            raw_queue: &mut VecDeque<u8>,
            scratch: &mut Vec<u8>,
        ) -> Result<Vec<f32>, PlatformError> {
            read_available_mono_from_reader(
                raw_queue,
                scratch,
                self.channels,
                self.bits_per_sample,
                self.is_float,
                self.frame_bytes,
                |queue| {
                    self.capture_client
                        .read_from_device_to_deque(queue)
                        .map(|_| ())
                },
            )
        }
    }

    impl Drop for InitializedWasapiLoopback {
        fn drop(&mut self) {
            if self.stream_started {
                let _ = self.audio_client.stop_stream();
                self.stream_started = false;
            }
        }
    }

    pub struct WasapiLoopbackSession {
        client: InitializedWasapiLoopback,
        raw_queue: VecDeque<u8>,
        scratch: Vec<u8>,
    }

    impl WasapiLoopbackSession {
        fn open(device_id: Option<&str>) -> Result<Self, PlatformError> {
            Ok(Self {
                client: InitializedWasapiLoopback::open(device_id)?,
                raw_queue: VecDeque::new(),
                scratch: Vec::new(),
            })
        }

        fn drain_stale_packets(&mut self) -> Result<(), PlatformError> {
            self.raw_queue.clear();
            for _ in 0..64 {
                let before = self.raw_queue.len();
                self.client
                    .capture_client
                    .read_from_device_to_deque(&mut self.raw_queue)
                    .map_err(|e| {
                        PlatformError::AudioLoopback(format!("音频采集流中断或设备失效: {}", e))
                    })?;
                if self.raw_queue.len() == before {
                    break;
                }
                self.raw_queue.clear();
            }
            Ok(())
        }

        fn capture_window_inner(
            &mut self,
            duration_ms: u64,
            pre_action_delay_ms: u64,
            cancel_flag: Option<&AtomicBool>,
            mut on_stream_ready: Option<&mut (dyn FnMut() -> Result<(), PlatformError> + Send)>,
        ) -> Result<(Vec<f32>, u32), PlatformError> {
            let is_cancelled = || cancel_flag.is_some_and(|flag| flag.load(Ordering::Acquire));
            if is_cancelled() {
                return Err(PlatformError::AudioLoopback("自动采音已取消".to_string()));
            }

            // Flush any audio buffered in the ring buffer between keys so this capture starts live.
            self.drain_stale_packets()?;

            let sr = self.client.sample_rate;
            let stream_start = Instant::now();
            let total_capture_ms = if on_stream_ready.is_some() {
                duration_ms.saturating_add(pre_action_delay_ms)
            } else {
                duration_ms
            };
            let target_samples = ((sr as u64).saturating_mul(total_capture_ms) / 1000) as usize;
            let mut out: Vec<f32> = Vec::with_capacity(target_samples);
            let deadline = stream_start + Duration::from_millis(total_capture_ms + 350);
            let mut action_fired = on_stream_ready.is_none();

            while out.len() < target_samples && Instant::now() < deadline {
                if is_cancelled() {
                    return Err(PlatformError::AudioLoopback("自动采音已取消".to_string()));
                }

                if !action_fired
                    && stream_start.elapsed() >= Duration::from_millis(pre_action_delay_ms)
                {
                    action_fired = true;
                    if let Some(cb) = on_stream_ready.take() {
                        cb()?;
                    }
                }

                let _ = self.client.event.wait_for_event(15);
                if is_cancelled() {
                    return Err(PlatformError::AudioLoopback("自动采音已取消".to_string()));
                }

                let mono = self
                    .client
                    .read_available_mono(&mut self.raw_queue, &mut self.scratch)?;
                if !mono.is_empty() {
                    let remaining = target_samples.saturating_sub(out.len());
                    out.extend(mono.into_iter().take(remaining));
                }
            }

            // Ensure action fires even if deadline was reached extremely quickly (unless cancelled)
            if !action_fired {
                if is_cancelled() {
                    return Err(PlatformError::AudioLoopback("自动采音已取消".to_string()));
                }
                if let Some(cb) = on_stream_ready.take() {
                    cb()?;
                }
            }

            Ok((out, sr))
        }
    }

    impl AudioLoopbackSession for WasapiLoopbackSession {
        fn sample_rate(&self) -> u32 {
            self.client.sample_rate
        }

        fn capture_window_with_action(
            &mut self,
            duration_ms: u64,
            pre_action_delay_ms: u64,
            cancel_flag: Option<&AtomicBool>,
            on_stream_ready: &mut (dyn FnMut() -> Result<(), PlatformError> + Send),
        ) -> Result<(Vec<f32>, u32), PlatformError> {
            self.capture_window_inner(
                duration_ms,
                pre_action_delay_ms,
                cancel_flag,
                Some(on_stream_ready),
            )
        }
    }

    pub struct WasapiLoopbackDriver;

    impl WasapiLoopbackDriver {
        fn capture_mono_pcm_inner(
            &self,
            device_id: Option<&str>,
            duration_ms: u64,
            pre_action_delay_ms: u64,
            on_stream_ready: Option<&mut (dyn FnMut() -> Result<(), PlatformError> + Send)>,
        ) -> Result<(Vec<f32>, u32), PlatformError> {
            let mut session = WasapiLoopbackSession::open(device_id)?;
            session.capture_window_inner(duration_ms, pre_action_delay_ms, None, on_stream_ready)
        }
    }

    impl AudioLoopbackSource for WasapiLoopbackDriver {
        fn list_output_devices(&self) -> Result<Vec<AudioDeviceInfo>, PlatformError> {
            let _ = initialize_mta();
            let default_id = get_default_device(&Direction::Render)
                .ok()
                .and_then(|d| d.get_id().ok())
                .unwrap_or_default();
            let collection = DeviceCollection::new(&Direction::Render)
                .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;
            let mut list = Vec::new();
            for (i, item) in (&collection).into_iter().enumerate() {
                if let Ok(dev) = item {
                    let id = dev.get_id().unwrap_or_default();
                    let name = dev
                        .get_friendlyname()
                        .unwrap_or_else(|_| format!("Audio Output {}", i + 1));
                    list.push(AudioDeviceInfo {
                        is_default: id == default_id,
                        id,
                        name,
                    });
                }
            }
            Ok(list)
        }

        fn capture_mono_pcm(
            &self,
            device_id: Option<&str>,
            duration_ms: u64,
        ) -> Result<(Vec<f32>, u32), PlatformError> {
            self.capture_mono_pcm_inner(device_id, duration_ms, 0, None)
        }

        fn capture_mono_pcm_with_action(
            &self,
            device_id: Option<&str>,
            duration_ms: u64,
            pre_action_delay_ms: u64,
            on_stream_ready: &mut (dyn FnMut() -> Result<(), PlatformError> + Send),
        ) -> Result<(Vec<f32>, u32), PlatformError> {
            self.capture_mono_pcm_inner(
                device_id,
                duration_ms,
                pre_action_delay_ms,
                Some(on_stream_ready),
            )
        }

        fn open_loopback_session<'a>(
            &'a self,
            device_id: Option<&str>,
        ) -> Result<Box<dyn AudioLoopbackSession + 'a>, PlatformError> {
            Ok(Box::new(WasapiLoopbackSession::open(device_id)?))
        }

        fn monitor_mono_pcm_stream(
            &self,
            device_id: Option<&str>,
            max_duration_ms: u64,
            chunk_ms: u64,
            stop_flag: &AtomicBool,
            on_chunk: &mut dyn FnMut(&[f32], u32) -> bool,
        ) -> Result<(), PlatformError> {
            if stop_flag.load(Ordering::Acquire) || max_duration_ms == 0 {
                return Ok(());
            }

            let client = InitializedWasapiLoopback::open(device_id)?;
            let sr = client.sample_rate;
            let effective_chunk_ms = chunk_ms.max(20);
            let chunk_samples =
                ((sr as u64).saturating_mul(effective_chunk_ms) / 1000).max(1) as usize;
            let flush_interval = Duration::from_millis(effective_chunk_ms);
            let deadline = Instant::now() + Duration::from_millis(max_duration_ms);

            let mut raw_queue: VecDeque<u8> = VecDeque::new();
            let mut scratch: Vec<u8> = Vec::new();
            let mut chunk_buf: Vec<f32> = Vec::with_capacity(chunk_samples * 2);
            let mut last_flush = Instant::now();
            let mut hit_found = false;

            while !stop_flag.load(Ordering::Acquire) && Instant::now() < deadline {
                let _ = client.event.wait_for_event(15);
                if stop_flag.load(Ordering::Acquire) {
                    break;
                }

                let mono = client.read_available_mono(&mut raw_queue, &mut scratch)?;
                if !mono.is_empty() {
                    chunk_buf.extend(mono);
                }

                let should_emit = chunk_buf.len() >= chunk_samples
                    || (!chunk_buf.is_empty() && last_flush.elapsed() >= flush_interval);
                if should_emit {
                    let hit = on_chunk(&chunk_buf, sr);
                    chunk_buf.clear();
                    last_flush = Instant::now();
                    if hit {
                        hit_found = true;
                        break;
                    }
                }
            }

            if !hit_found && !stop_flag.load(Ordering::Acquire) && !chunk_buf.is_empty() {
                let _ = on_chunk(&chunk_buf, sr);
            }

            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_r4_downmix_pcm_bytes_to_mono_multichannel_and_formats() {
        // 1. Stereo (2ch) Float32
        let mut stereo_f32 = Vec::new();
        for &(l, r) in &[(0.8f32, 0.2f32), (-0.5f32, 0.5f32), (-1.0f32, -0.4f32)] {
            stereo_f32.extend_from_slice(&l.to_le_bytes());
            stereo_f32.extend_from_slice(&r.to_le_bytes());
        }
        let mono_2ch = downmix_pcm_bytes_to_mono(&stereo_f32, 2, 32, true);
        assert_eq!(mono_2ch.len(), 3);
        assert!((mono_2ch[0] - 0.5).abs() < 1e-6);
        assert!(mono_2ch[1].abs() < 1e-6);
        assert!((mono_2ch[2] - (-0.7)).abs() < 1e-6);

        // 2. 5.1 Surround (6ch) Float32
        let mut surround_f32 = Vec::new();
        let frame6 = [0.6f32, 0.6, 0.0, 0.0, 0.3, 0.3]; // sum = 1.8, avg = 0.3
        for &s in &frame6 {
            surround_f32.extend_from_slice(&s.to_le_bytes());
        }
        let mono_6ch = downmix_pcm_bytes_to_mono(&surround_f32, 6, 32, true);
        assert_eq!(mono_6ch.len(), 1);
        assert!((mono_6ch[0] - 0.3).abs() < 1e-6);

        // 3. 7.1 Surround (8ch) Int16
        let mut surround_i16 = Vec::new();
        let frame8: [i16; 8] = [16384, 16384, 0, 0, 0, 0, 16384, 16384]; // 4 * 0.5 / 8 = 0.25
        for &s in &frame8 {
            surround_i16.extend_from_slice(&s.to_le_bytes());
        }
        let mono_8ch = downmix_pcm_bytes_to_mono(&surround_i16, 8, 16, false);
        assert_eq!(mono_8ch.len(), 1);
        assert!((mono_8ch[0] - 0.25).abs() < 1e-4);

        // 4. Stereo (2ch) Int16 & Int32
        let mut stereo_i16 = Vec::new();
        stereo_i16.extend_from_slice(&16384i16.to_le_bytes()); // +0.5
        stereo_i16.extend_from_slice(&(-8192i16).to_le_bytes()); // -0.25 -> avg +0.125
        let mono_i16 = downmix_pcm_bytes_to_mono(&stereo_i16, 2, 16, false);
        assert_eq!(mono_i16.len(), 1);
        assert!((mono_i16[0] - 0.125).abs() < 1e-4);

        let mut mono_i32_bytes = Vec::new();
        mono_i32_bytes.extend_from_slice(&(1_073_741_824i32).to_le_bytes()); // +0.5
        let mono_i32 = downmix_pcm_bytes_to_mono(&mono_i32_bytes, 1, 32, false);
        assert_eq!(mono_i32.len(), 1);
        assert!((mono_i32[0] - 0.5).abs() < 1e-6);

        // 5. Trailing incomplete frame bytes are safely ignored
        let mut partial = stereo_f32.clone();
        partial.extend_from_slice(&[1u8, 2, 3]);
        assert_eq!(downmix_pcm_bytes_to_mono(&partial, 2, 32, true).len(), 3);
    }

    #[test]
    fn test_r8_focus_target_window_failure_emits_clear_error_and_sends_no_keys() {
        let mock = MockPlatformDriver::new();
        let guard = SafeKeyGuard::new(mock.clone());

        // Case 1: Process not running -> returns clear error, zero keys sent
        *mock.mock_focus_error.lock().unwrap() =
            Some("未检测到运行中的 Sky.exe 窗口，请先启动游戏".to_string());
        let err = guard.focus_target_window("Sky.exe").unwrap_err();
        assert!(err.to_string().contains("Sky.exe"));
        assert!(!guard.is_target_focused("Sky.exe"));
        assert!(mock.recorded_events().is_empty());

        // Case 2: Permission mismatch (UIPI) -> returns clear admin hint, zero keys sent
        *mock.mock_focus_error.lock().unwrap() = Some(
            "检测到游戏窗口但无法切至前台（权限不匹配），请右键以管理员身份运行 SkyDuet"
                .to_string(),
        );
        let err_perm = guard.focus_target_window("Sky.exe").unwrap_err();
        assert!(err_perm.to_string().contains("管理员"));
        assert!(mock.recorded_events().is_empty());

        // Case 3: Success -> focuses cleanly
        *mock.mock_focus_error.lock().unwrap() = None;
        guard.focus_target_window("Sky.exe").unwrap();
        assert!(guard.is_target_focused("Sky.exe"));
    }

    #[test]
    fn test_monitor_mono_pcm_stream_stops_on_hit_and_reports_sample_rate() {
        let mock = MockPlatformDriver::new();
        let stop = AtomicBool::new(false);
        let mut chunk_count = 0usize;
        let mut observed_sr = 0u32;
        let mut observed_samples = 0usize;

        mock.monitor_mono_pcm_stream(None, 2_000, 80, &stop, &mut |pcm, sr| {
            chunk_count += 1;
            observed_sr = sr;
            observed_samples += pcm.len();
            chunk_count >= 2
        })
        .expect("stream monitor succeeds");

        assert_eq!(
            chunk_count, 2,
            "must stop immediately once on_chunk returns true"
        );
        assert_eq!(observed_sr, 48_000);
        assert!(observed_samples > 0);
    }

    #[test]
    fn test_monitor_mono_pcm_stream_respects_stop_flag_and_max_duration() {
        let mock = MockPlatformDriver::new();

        // 1. Pre-set stop_flag skips capture completely
        let pre_stopped = AtomicBool::new(true);
        let mut calls = 0usize;
        mock.monitor_mono_pcm_stream(None, 1_000, 80, &pre_stopped, &mut |_pcm, _sr| {
            calls += 1;
            false
        })
        .expect("pre-stopped monitor returns Ok");
        assert_eq!(calls, 0);

        // 2. Setting stop_flag inside callback exits immediately without extra chunks
        let stop_mid = AtomicBool::new(false);
        let mut mid_calls = 0usize;
        mock.monitor_mono_pcm_stream(None, 5_000, 80, &stop_mid, &mut |_pcm, _sr| {
            mid_calls += 1;
            if mid_calls == 3 {
                stop_mid.store(true, Ordering::SeqCst);
            }
            false
        })
        .expect("mid-stopped monitor returns Ok");
        assert_eq!(mid_calls, 3);

        // 3. Reaches max_duration_ms cleanly when callback never matches
        let never_stop = AtomicBool::new(false);
        let mut total_chunks = 0usize;
        mock.monitor_mono_pcm_stream(None, 320, 80, &never_stop, &mut |_pcm, _sr| {
            total_chunks += 1;
            false
        })
        .expect("timed-out monitor returns Ok");
        assert_eq!(total_chunks, 4);
    }

    #[cfg(target_os = "windows")]
    #[test]
    #[ignore = "requires local Windows audio output device"]
    fn test_windows_wasapi_single_session_reuse_and_cancel_smoke() {
        let drv = windows_impl::WasapiLoopbackDriver;
        let mut session = drv
            .open_loopback_session(None)
            .expect("open real WASAPI loopback session");
        let sr = session.sample_rate();
        assert!(sr > 0, "WASAPI sample rate must be > 0, got {}", sr);

        // Reuse the same single IAudioClient across 3 consecutive windows
        for i in 0..3 {
            let mut fired = false;
            let (_pcm, got_sr) = session
                .capture_window_with_action(120, 20, None, &mut || {
                    fired = true;
                    Ok(())
                })
                .expect("capture window on reused WASAPI session");
            assert!(fired, "window {} callback must fire", i);
            assert_eq!(got_sr, sr);
        }

        // Mid-window cancellation must interrupt a 1500ms capture in <= 120ms
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_trigger = Arc::clone(&cancel);
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(35));
            cancel_trigger.store(true, Ordering::SeqCst);
        });
        let started = Instant::now();
        let err = session
            .capture_window_with_action(1_500, 20, Some(cancel.as_ref()), &mut || Ok(()))
            .expect_err("real WASAPI window must abort on cancel_flag");
        let elapsed = started.elapsed();
        let _ = handle.join();
        assert!(err.to_string().contains("取消"));
        assert!(
            elapsed < Duration::from_millis(200),
            "WASAPI cancel must abort promptly instead of waiting 1500ms, took {:?}",
            elapsed
        );

        // Drop session cleanly and verify a new session opens with zero leaked handles
        drop(session);
        let reopen = drv
            .open_loopback_session(None)
            .expect("reopening WASAPI session after Drop must succeed");
        assert_eq!(reopen.sample_rate(), sr);
    }

    #[test]
    fn test_issue_112_wasapi_read_error_propagates_instead_of_yielding_silence() {
        let mut raw_queue = std::collections::VecDeque::new();
        let mut scratch = Vec::new();

        // 1. Valid stereo Float32 frame decodes cleanly
        let samples = read_available_mono_from_reader(
            &mut raw_queue,
            &mut scratch,
            2,
            32,
            true,
            8,
            |q| -> Result<(), &'static str> {
                for &v in &[0.8f32, 0.2f32] {
                    q.extend(v.to_le_bytes());
                }
                Ok(())
            },
        )
        .expect("valid PCM read succeeds");
        assert_eq!(samples.len(), 1);
        assert!((samples[0] - 0.5).abs() < 1e-6);

        // 2. Empty packet (AUDCLNT_S_BUFFER_EMPTY -> 0 frames written, Ok(())) yields empty Vec
        let empty = read_available_mono_from_reader(
            &mut raw_queue,
            &mut scratch,
            2,
            32,
            true,
            8,
            |_q| -> Result<(), &'static str> { Ok(()) },
        )
        .expect("empty buffer succeeds with empty vec");
        assert!(empty.is_empty());

        // 3. Device disconnect / invalidation error MUST propagate immediately instead of yielding silence
        let err = read_available_mono_from_reader(
            &mut raw_queue,
            &mut scratch,
            2,
            32,
            true,
            8,
            |_q| -> Result<(), &'static str> { Err("AUDCLNT_E_DEVICE_INVALIDATED (0x88890004)") },
        )
        .expect_err("device invalidation error must not be swallowed");
        assert!(
            err.to_string().contains("AUDCLNT_E_DEVICE_INVALIDATED"),
            "unexpected error: {}",
            err
        );

        // 4. Source contract: windows_impl must propagate read_from_device_to_deque errors everywhere
        let src = include_str!("driver.rs");
        let runtime_src = src.split("#[cfg(test)]").next().unwrap();
        let read_fn_start = runtime_src
            .find("fn read_available_mono(")
            .expect("read_available_mono must exist");
        let read_fn_end = runtime_src[read_fn_start..]
            .find("impl Drop for InitializedWasapiLoopback")
            .map(|off| read_fn_start + off)
            .expect("Drop impl must follow read_available_mono");
        let read_fn_src = &runtime_src[read_fn_start..read_fn_end];
        assert!(
            read_fn_src.contains("-> Result<Vec<f32>, PlatformError>"),
            "read_available_mono must return Result<Vec<f32>, PlatformError>"
        );
        assert!(
            !read_fn_src.contains("let _ = self.capture_client.read_from_device_to_deque"),
            "read_available_mono must never swallow read_from_device_to_deque errors"
        );
        let drain_start = runtime_src
            .find("fn drain_stale_packets(")
            .expect("drain_stale_packets must exist");
        let drain_end = runtime_src[drain_start..]
            .find("fn capture_window_inner(")
            .map(|off| drain_start + off)
            .expect("capture_window_inner must follow drain_stale_packets");
        let drain_src = &runtime_src[drain_start..drain_end];
        assert!(
            drain_src.contains("-> Result<(), PlatformError>")
                && !drain_src.contains("let _ = self"),
            "drain_stale_packets must propagate device read failures"
        );
        let capture_end = runtime_src[drain_end..]
            .find("impl AudioLoopbackSession for WasapiLoopbackSession")
            .map(|off| drain_end + off)
            .expect("AudioLoopbackSession impl must follow capture_window_inner");
        let capture_src = &runtime_src[drain_end..capture_end];
        assert!(
            capture_src.contains("self.drain_stale_packets()?;")
                && capture_src
                    .contains(".read_available_mono(&mut self.raw_queue, &mut self.scratch)?;"),
            "capture_window_inner must propagate drain_stale_packets and read_available_mono errors via ?"
        );
        let mon_start = runtime_src
            .find("fn monitor_mono_pcm_stream(")
            .and_then(|first| {
                runtime_src[first + 1..]
                    .find("fn monitor_mono_pcm_stream(")
                    .map(|off| first + 1 + off)
            })
            .expect("windows_impl monitor_mono_pcm_stream must exist");
        let mon_src = &runtime_src[mon_start..];
        assert!(
            mon_src.contains("client.read_available_mono(&mut raw_queue, &mut scratch)?;"),
            "windows_impl monitor_mono_pcm_stream must propagate read_available_mono errors via ?"
        );
    }

    #[test]
    fn test_issue_112_sampler_aborts_immediately_on_mid_stream_audio_device_failure() {
        use crate::sampler::{run_auto_sampler_with_options, AutoSamplerOptions};
        use std::sync::atomic::AtomicUsize;

        struct FailingMidStreamSession {
            calls: Arc<AtomicUsize>,
        }

        impl AudioLoopbackSession for FailingMidStreamSession {
            fn sample_rate(&self) -> u32 {
                48_000
            }

            fn capture_window_with_action(
                &mut self,
                duration_ms: u64,
                _pre_action_delay_ms: u64,
                _cancel_flag: Option<&AtomicBool>,
                on_stream_ready: &mut (dyn FnMut() -> Result<(), PlatformError> + Send),
            ) -> Result<(Vec<f32>, u32), PlatformError> {
                on_stream_ready()?;
                let idx = self.calls.fetch_add(1, Ordering::SeqCst);
                if idx >= 1 {
                    return Err(PlatformError::AudioLoopback(
                        "音频采集流中断或设备失效: AUDCLNT_E_DEVICE_INVALIDATED".to_string(),
                    ));
                }
                let n = ((48_000u64 * duration_ms) / 1000) as usize;
                let pcm: Vec<f32> = (0..n)
                    .map(|i| {
                        let t = i as f32 / 48_000.0;
                        0.4 * (2.0 * std::f32::consts::PI * 440.0 * t).sin()
                    })
                    .collect();
                Ok((pcm, 48_000))
            }
        }

        struct FailingMidStreamSource {
            calls: Arc<AtomicUsize>,
        }

        impl AudioLoopbackSource for FailingMidStreamSource {
            fn list_output_devices(&self) -> Result<Vec<AudioDeviceInfo>, PlatformError> {
                Ok(Vec::new())
            }

            fn capture_mono_pcm(
                &self,
                _device_id: Option<&str>,
                _duration_ms: u64,
            ) -> Result<(Vec<f32>, u32), PlatformError> {
                Err(PlatformError::AudioLoopback(
                    "unexpected single-shot fallback".to_string(),
                ))
            }

            fn open_loopback_session<'a>(
                &'a self,
                _device_id: Option<&str>,
            ) -> Result<Box<dyn AudioLoopbackSession + 'a>, PlatformError> {
                Ok(Box::new(FailingMidStreamSession {
                    calls: Arc::clone(&self.calls),
                }))
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "skyduet_issue112_wasapi_disconnect_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);

        let key_mock = MockPlatformDriver::new();
        let guard = SafeKeyGuard::new(key_mock.clone());
        let audio = FailingMidStreamSource {
            calls: Arc::new(AtomicUsize::new(0)),
        };
        let keys: Vec<String> = ["Y", "U", "I", "O", "P", "H", "J", "K"]
            .into_iter()
            .map(String::from)
            .collect();

        let err = run_auto_sampler_with_options(
            "drum_prophecy",
            &keys,
            &guard,
            &audio,
            None,
            &dir,
            true,
            AutoSamplerOptions {
                known_supports_sustain: Some(false),
                detect_pitch: false,
                cancel_flag: None,
            },
            |_| {},
        )
        .expect_err("mid-stream device disconnect must abort auto-sampler with error");

        assert!(
            err.to_string().contains("AUDCLNT_E_DEVICE_INVALIDATED"),
            "unexpected error: {}",
            err
        );
        assert!(
            !dir.join("drum_prophecy").join("manifest.json").exists(),
            "failed capture must never commit manifest.json with silent WAVs"
        );
        let events = key_mock.recorded_events();
        let downs = events.iter().filter(|(_, is_down)| *is_down).count();
        let ups = events.iter().filter(|(_, is_down)| !*is_down).count();
        assert_eq!(
            downs, ups,
            "all pressed keys must be released on disconnect"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
