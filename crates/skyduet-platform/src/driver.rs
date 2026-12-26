use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum PlatformError {
    #[error("key output error: {0}")]
    KeyOutput(String),
    #[error("audio loopback error: {0}")]
    AudioLoopback(String),
    #[error("platform unsupported: {0}")]
    Unsupported(String),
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

/// Abstract keyboard input driver; implemented by Win32 SendInput on Windows and MockDriver on macOS/tests.
pub trait KeyOutputDriver: Send + Sync {
    fn key_down(&self, key_label: &str) -> Result<(), PlatformError>;
    fn key_up(&self, key_label: &str) -> Result<(), PlatformError>;
    fn release_all(&self);
    fn is_target_focused(&self, process_name: &str) -> bool;
}

/// Abstract system audio loopback source; implemented by WASAPI Loopback on Windows.
pub trait AudioLoopbackSource: Send + Sync {
    fn list_output_devices(&self) -> Result<Vec<AudioDeviceInfo>, PlatformError>;
    fn capture_mono_pcm(
        &self,
        device_id: Option<&str>,
        duration_ms: u64,
    ) -> Result<(Vec<f32>, u32), PlatformError>;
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
}

impl MockPlatformDriver {
    pub fn new() -> Self {
        Self {
            log: Arc::new(Mutex::new(Vec::new())),
            focused: Arc::new(Mutex::new(true)),
            mock_audio_freq: Arc::new(Mutex::new(349.23)), // F4 default mock
            mock_sustain: Arc::new(Mutex::new(false)),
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
        Box::new(windows_impl::WinKeyDriver::default())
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
    use super::{AudioDeviceInfo, AudioLoopbackSource, KeyOutputDriver, PlatformError};
    use std::collections::VecDeque;
    use std::mem::size_of;
    use std::time::{Duration, Instant};
    use wasapi::{DeviceEnumerator, Direction, SampleType, ShareMode, StreamMode, WaveFormat};
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS,
        KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, MAPVK_VK_TO_VSC, VIRTUAL_KEY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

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
                if pid == 0 {
                    return false;
                }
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
                let path = String::from_utf16_lossy(&buf[..len as usize]);
                path.to_lowercase().ends_with(&process_name.to_lowercase())
            }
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

    pub struct WasapiLoopbackDriver;

    impl AudioLoopbackSource for WasapiLoopbackDriver {
        fn list_output_devices(&self) -> Result<Vec<AudioDeviceInfo>, PlatformError> {
            let _ = wasapi::initialize_mta();
            let enumerator =
                DeviceEnumerator::new().map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;
            let default_id = enumerator
                .get_default_device(&Direction::Render)
                .ok()
                .and_then(|d| d.get_id().ok())
                .unwrap_or_default();
            let collection = enumerator
                .get_device_collection(&Direction::Render)
                .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;
            let mut list = Vec::new();
            let count = collection.get_nbr_devices().unwrap_or(0);
            for i in 0..count {
                if let Ok(dev) = collection.get_device_at_index(i) {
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
            let _ = wasapi::initialize_mta();
            let enumerator =
                DeviceEnumerator::new().map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;
            let selected = device_id.and_then(|target_id| {
                let collection = enumerator.get_device_collection(&Direction::Render).ok()?;
                let count = collection.get_nbr_devices().ok()?;
                for i in 0..count {
                    if let Ok(dev) = collection.get_device_at_index(i) {
                        if dev.get_id().ok().as_deref() == Some(target_id) {
                            return Some(dev);
                        }
                    }
                }
                None
            });
            let device = match selected {
                Some(dev) => dev,
                None => enumerator
                    .get_default_device(&Direction::Render)
                    .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?,
            };
            let mut audio_client = device
                .get_iaudioclient()
                .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;

            let sr = 48_000u32;
            let desired = WaveFormat::new(32, 32, &SampleType::Float, sr as usize, 1, None);
            let mode = StreamMode::EventsShared {
                autoconvert: true,
                buffer_duration_hns: 200_000, // 20ms
            };
            audio_client
                .initialize_client(&desired, &Direction::Capture, &mode)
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

            let target_samples = ((sr as u64 * duration_ms) / 1000) as usize;
            let mut out: Vec<f32> = Vec::with_capacity(target_samples);
            let mut raw_queue: VecDeque<u8> = VecDeque::new();
            let deadline = Instant::now() + Duration::from_millis(duration_ms + 300);

            while out.len() < target_samples && Instant::now() < deadline {
                let _ = event.wait_for_event(50);
                let _ = capture_client.read_from_device_to_deque(&mut raw_queue);
                while raw_queue.len() >= 4 && out.len() < target_samples {
                    let b = [
                        raw_queue.pop_front().unwrap(),
                        raw_queue.pop_front().unwrap(),
                        raw_queue.pop_front().unwrap(),
                        raw_queue.pop_front().unwrap(),
                    ];
                    out.push(f32::from_le_bytes(b));
                }
            }
            let _ = audio_client.stop_stream();
            Ok((out, sr))
        }
    }
}
