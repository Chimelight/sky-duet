use crate::driver::{
    AudioLoopbackSession, AudioLoopbackSource, KeyOutputDriver, PlatformError, SafeKeyGuard,
};
use crate::storage::write_file_atomic;
use serde::{Deserialize, Serialize};
use skyduet_core::dsp::{
    detect_pitch_yin_robust, detect_sustain_capability, detect_sustain_capability_ab,
};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

/// Purely observational per-key acoustic metadata recorded BEFORE peak normalization.
/// NEVER used to trigger extra probe presses or override `InstrumentProfile.supports_sustain` (INV-3).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeyAcousticProfile {
    pub key_index: u8,
    /// Raw peak amplitude in dBFS (`20 * log10(peak)`, floored at `-96.0`) before normalization.
    pub raw_peak_db: f32,
    /// Observational attack duration (ms) from trimmed start to 90% of smoothed peak envelope.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attack_ms: Option<f32>,
    /// Observational decay time (ms) from peak envelope until envelope falls by 20 dB.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decay_20db_ms: Option<f32>,
    /// Observational mid-window RMS delta (dB) comparing `[450..600ms]` vs `[120..360ms]`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sustain_mid_dip_db: Option<f32>,
}

/// Purely observational instrument-level acoustic summary persisted in `manifest.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstrumentAcousticProfile {
    /// Reference peak level (median of finite key `raw_peak_db` values, in dBFS).
    pub reference_peak_db: f32,
    pub keys: Vec<KeyAcousticProfile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoSampleResult {
    pub instrument_id: String,
    pub key_count: u8,
    pub detected_key_name: Option<String>,
    pub detected_octave: Option<i32>,
    pub detected_supports_sustain: bool,
    #[serde(default)]
    pub sample_rate: u32,
    pub sample_dir: String,
    pub sample_files: Vec<String>,
    pub total_bytes: u64,
    /// Purely observational acoustic profile captured before peak normalization (INV-3 / NG-6).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acoustic_profile: Option<InstrumentAcousticProfile>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SamplerProgressEvent {
    pub instrument_id: String,
    pub current_key: u8,
    pub total_keys: u8,
    pub phase: String,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct AutoSamplerOptions {
    pub known_supports_sustain: Option<bool>,
    /// Whether to run YIN pitch/base-octave detection on Key 0.
    /// Defaults to `true` for backward compatibility; should be `false` for unpitched 8-key percussion.
    pub detect_pitch: bool,
    /// Optional cancellation flag polled across key presses and sleep intervals.
    pub cancel_flag: Option<Arc<AtomicBool>>,
}

impl Default for AutoSamplerOptions {
    fn default() -> Self {
        Self {
            known_supports_sustain: None,
            detect_pitch: true,
            cancel_flag: None,
        }
    }
}

/// Validates that `instrument_id` is a safe single-segment ASCII identifier (`[A-Za-z0-9_-]+`)
/// before using it as a subdirectory under `samples_root`.
pub fn validate_instrument_id(instrument_id: &str) -> Result<&str, PlatformError> {
    if instrument_id.is_empty() || instrument_id != instrument_id.trim() {
        return Err(PlatformError::AudioLoopback(
            "乐器 ID 不能为空或包含首尾空白".to_string(),
        ));
    }
    if instrument_id.contains("..")
        || !instrument_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(PlatformError::AudioLoopback(format!(
            "非法的乐器 ID（仅允许字母、数字、下划线与连字符）: {}",
            instrument_id
        )));
    }
    let mut components = Path::new(instrument_id).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(instrument_id),
        _ => Err(PlatformError::AudioLoopback(format!(
            "非法的乐器 ID 路径段: {}",
            instrument_id
        ))),
    }
}

fn is_sampler_cancelled(cancel_flag: Option<&AtomicBool>) -> bool {
    cancel_flag.is_some_and(|flag| flag.load(Ordering::SeqCst))
}

fn check_sampler_cancelled(cancel_flag: Option<&AtomicBool>) -> Result<(), PlatformError> {
    if is_sampler_cancelled(cancel_flag) {
        return Err(PlatformError::AudioLoopback("自动采音已取消".to_string()));
    }
    Ok(())
}

fn sleep_cancellable(total_ms: u64, cancel_flag: Option<&AtomicBool>) -> Result<(), PlatformError> {
    check_sampler_cancelled(cancel_flag)?;
    if total_ms == 0 {
        return Ok(());
    }
    let deadline = Instant::now() + Duration::from_millis(total_ms);
    loop {
        check_sampler_cancelled(cancel_flag)?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(());
        }
        thread::sleep(remaining.min(Duration::from_millis(20)));
    }
}

/// Backward-compatible entry point delegating to `run_auto_sampler_with_progress`.
pub fn run_auto_sampler<D: KeyOutputDriver, A: AudioLoopbackSource + ?Sized>(
    instrument_id: &str,
    key_labels: &[String],
    driver: &SafeKeyGuard<D>,
    audio: &A,
    device_id: Option<&str>,
    samples_root: &Path,
    fast_test_mode: bool,
) -> Result<AutoSampleResult, PlatformError> {
    run_auto_sampler_with_progress(
        instrument_id,
        key_labels,
        driver,
        audio,
        device_id,
        samples_root,
        fast_test_mode,
        |_| {},
    )
}

/// Backward-compatible entry point delegating to `run_auto_sampler_with_options`.
#[allow(clippy::too_many_arguments)]
pub fn run_auto_sampler_with_progress<D, A, F>(
    instrument_id: &str,
    key_labels: &[String],
    driver: &SafeKeyGuard<D>,
    audio: &A,
    device_id: Option<&str>,
    samples_root: &Path,
    fast_test_mode: bool,
    on_progress: F,
) -> Result<AutoSampleResult, PlatformError>
where
    D: KeyOutputDriver,
    A: AudioLoopbackSource + ?Sized,
    F: FnMut(SamplerProgressEvent),
{
    run_auto_sampler_with_options(
        instrument_id,
        key_labels,
        driver,
        audio,
        device_id,
        samples_root,
        fast_test_mode,
        AutoSamplerOptions::default(),
        on_progress,
    )
}

/// One-click high-fidelity Auto-Sampler with live per-key progress callback and sustain options:
/// 1. Step 1 (Probing):
///    - When `options.known_supports_sustain == Some(known)`: skips the separate Step 1 probe press
///      completely, directly applies `known` as `detected_supports_sustain` without risking false
///      sustain overrides on slow-decay pianos, and detects base pitch/octave directly from Key 0's
///      high-fidelity Step 2 capture (avoiding double-playing Key 0 and probe reverb bleed into
///      `key_00.wav`).
///    - When `options.known_supports_sustain == None` and `key_count == 15`: performs a short-press
///      (60ms hold, 1200ms capture) vs. long-press (1100ms hold, 1450ms capture) A/B comparison on
///      Key 0 and classifies via `detect_sustain_capability_ab` (falling back conservatively to
///      `false`).
///    - Otherwise (`known_supports_sustain == None` and `key_count != 15`): keeps legacy single-shot
///      probe behavior for backward compatibility.
/// 2. Step 2 (Sampling): steps through all 15 (or 8) keys, recording 1500ms for non-sustain
///    instruments (or 1100ms held + 350ms release tail = 1450ms for sustain instruments) at native
///    WASAPI sample rate, applies a 60ms smooth exponential tail fade, and writes 16-bit PCM WAV
///    + `manifest.json`.
#[allow(clippy::too_many_arguments)]
pub fn run_auto_sampler_with_options<D, A, F>(
    instrument_id: &str,
    key_labels: &[String],
    driver: &SafeKeyGuard<D>,
    audio: &A,
    device_id: Option<&str>,
    samples_root: &Path,
    fast_test_mode: bool,
    options: AutoSamplerOptions,
    mut on_progress: F,
) -> Result<AutoSampleResult, PlatformError>
where
    D: KeyOutputDriver,
    A: AudioLoopbackSource + ?Sized,
    F: FnMut(SamplerProgressEvent),
{
    let instrument_id = validate_instrument_id(instrument_id)?;
    let cancel_ref = options.cancel_flag.as_deref();
    check_sampler_cancelled(cancel_ref)?;

    let inst_dir = samples_root.join(instrument_id);
    fs::create_dir_all(&inst_dir)?;

    let key_count = key_labels.len() as u8;
    let first_key = key_labels
        .first()
        .ok_or_else(|| PlatformError::KeyOutput("empty key list".to_string()))?;

    let pre_delay_ms = if fast_test_mode { 0 } else { 60 };
    // Open a single reusable loopback audio session for the entire multi-key sampling run.
    // On Windows this reuses one WASAPI `IAudioClient` across all keys with <=20ms cancel response
    // and automatic `Drop` teardown; mocks and non-Windows targets fall back transparently.
    let mut session = audio.open_loopback_session(device_id)?;

    // Step 1: Probe base octave (and sustain capability via A/B when unknown for 15-key custom instruments).
    // When `known_supports_sustain` is already known, skip Step 1 completely so Key 0 is only pressed once;
    // base pitch/octave is computed from Key 0's raw PCM during Step 2 (if `options.detect_pitch` is true).
    let (mut pitch, supports_sustain, probe_sr) = match options.known_supports_sustain {
        Some(known) => (None, known, session.sample_rate()),
        None if key_count == 15 => {
            check_sampler_cancelled(cancel_ref)?;
            on_progress(SamplerProgressEvent {
                instrument_id: instrument_id.to_string(),
                current_key: 0,
                total_keys: key_count,
                phase: "probing".to_string(),
                message: "正在探测基准八度与延音特性（短按采样）...".to_string(),
            });

            let (short_pcm, short_sr) = capture_key_with_hold(
                first_key,
                1_200,
                60,
                driver,
                session.as_mut(),
                pre_delay_ms,
                fast_test_mode,
                cancel_ref,
            )?;

            if !fast_test_mode {
                if let Err(err) = sleep_cancellable(900, cancel_ref) {
                    driver.release_all_pressed();
                    return Err(err);
                }
            }

            check_sampler_cancelled(cancel_ref)?;
            on_progress(SamplerProgressEvent {
                instrument_id: instrument_id.to_string(),
                current_key: 0,
                total_keys: key_count,
                phase: "probing".to_string(),
                message: "正在探测基准八度与延音特性（长按对比）...".to_string(),
            });

            let (long_pcm, long_sr) = capture_key_with_hold(
                first_key,
                1_450,
                1_100,
                driver,
                session.as_mut(),
                pre_delay_ms,
                fast_test_mode,
                cancel_ref,
            )?;

            if !fast_test_mode {
                if let Err(err) = sleep_cancellable(250, cancel_ref) {
                    driver.release_all_pressed();
                    return Err(err);
                }
            }

            let pitch = if options.detect_pitch {
                detect_pitch_yin_robust(&long_pcm, long_sr)
                    .ok()
                    .or_else(|| detect_pitch_yin_robust(&short_pcm, short_sr).ok())
            } else {
                None
            };

            let detected_sustain = if short_sr == long_sr {
                detect_sustain_capability_ab(&short_pcm, &long_pcm, long_sr)
                    .map(|s| s.supports_sustain)
                    .unwrap_or(false)
            } else {
                false
            };

            (pitch, detected_sustain, long_sr)
        }
        None => {
            check_sampler_cancelled(cancel_ref)?;
            on_progress(SamplerProgressEvent {
                instrument_id: instrument_id.to_string(),
                current_key: 0,
                total_keys: key_count,
                phase: "probing".to_string(),
                message: "正在探测基准八度与延音特性...".to_string(),
            });

            let probe_res =
                session.capture_window_with_action(1_500, pre_delay_ms, cancel_ref, &mut || {
                    check_sampler_cancelled(cancel_ref)?;
                    driver.press(first_key)
                });
            let _ = driver.release(first_key);
            if is_sampler_cancelled(cancel_ref) {
                driver.release_all_pressed();
                return Err(PlatformError::AudioLoopback("自动采音已取消".to_string()));
            }
            let (probe_pcm, sr) = probe_res?;

            if !fast_test_mode {
                if let Err(err) = sleep_cancellable(250, cancel_ref) {
                    driver.release_all_pressed();
                    return Err(err);
                }
            }

            let pitch = if options.detect_pitch {
                detect_pitch_yin_robust(&probe_pcm, sr).ok()
            } else {
                None
            };
            let sustain = detect_sustain_capability(&probe_pcm, sr);
            let detected_sustain = sustain
                .as_ref()
                .map(|s| s.supports_sustain)
                .unwrap_or(false);
            (pitch, detected_sustain, sr)
        }
    };

    // Step 2: Capture every key at native sample rate with attack-safe pre-roll
    let mut sample_files = Vec::with_capacity(key_labels.len());
    let mut key_acoustics = Vec::with_capacity(key_labels.len());
    let mut total_bytes = 0u64;
    let mut recorded_sr = probe_sr;

    for (idx, label) in key_labels.iter().enumerate() {
        if let Err(err) = check_sampler_cancelled(cancel_ref) {
            driver.release_all_pressed();
            return Err(err);
        }
        let current_key = (idx + 1) as u8;
        on_progress(SamplerProgressEvent {
            instrument_id: instrument_id.to_string(),
            current_key,
            total_keys: key_count,
            phase: "sampling".to_string(),
            message: format!("正在采音 {}/{} 键 [{}]", current_key, key_count, label),
        });

        let (raw_pcm, sr) = capture_single_key(
            label,
            supports_sustain,
            driver,
            session.as_mut(),
            pre_delay_ms,
            fast_test_mode,
            cancel_ref,
        )?;
        recorded_sr = sr;

        if idx == 0 && options.known_supports_sustain.is_some() && options.detect_pitch {
            pitch = detect_pitch_yin_robust(&raw_pcm, sr).ok();
        }

        if let Err(err) = check_sampler_cancelled(cancel_ref) {
            driver.release_all_pressed();
            return Err(err);
        }

        let (processed, key_profile) =
            trim_and_normalize_sample_with_profile(&raw_pcm, sr, idx as u8, pre_delay_ms);
        key_acoustics.push(key_profile);
        let filename = format!("key_{:02}.wav", idx);
        let file_path: PathBuf = inst_dir.join(&filename);
        write_wav_16bit(&file_path, sr, &processed)?;
        total_bytes += fs::metadata(&file_path)?.len();
        sample_files.push(filename);

        if !fast_test_mode && idx + 1 < key_labels.len() {
            if let Err(err) =
                wait_for_inter_key_quiet(session.as_mut(), supports_sustain, cancel_ref)
            {
                driver.release_all_pressed();
                return Err(err);
            }
        }
    }

    if let Err(err) = check_sampler_cancelled(cancel_ref) {
        driver.release_all_pressed();
        return Err(err);
    }

    on_progress(SamplerProgressEvent {
        instrument_id: instrument_id.to_string(),
        current_key: key_count,
        total_keys: key_count,
        phase: "done".to_string(),
        message: format!("采音完成（{} 键 · {}Hz）", key_count, recorded_sr),
    });

    let acoustic_profile = build_instrument_acoustic_profile(key_acoustics);

    let result = AutoSampleResult {
        instrument_id: instrument_id.to_string(),
        key_count,
        detected_key_name: pitch.as_ref().map(|p| p.key_name.to_string()),
        detected_octave: pitch.as_ref().map(|p| p.octave),
        detected_supports_sustain: supports_sustain,
        sample_rate: recorded_sr,
        sample_dir: inst_dir.display().to_string(),
        sample_files,
        total_bytes,
        acoustic_profile,
    };

    let manifest_path = inst_dir.join("manifest.json");
    let json = serde_json::to_string_pretty(&result)
        .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;
    write_file_atomic(&manifest_path, json.as_bytes())?;

    Ok(result)
}

/// Waits between consecutive key captures so slow-decay / sustain reverb tail decays before
/// pressing the next key: baseline cooldown plus bounded quiet-floor settling on the live session.
fn wait_for_inter_key_quiet(
    session: &mut dyn AudioLoopbackSession,
    supports_sustain: bool,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(), PlatformError> {
    let base_cooldown_ms = if supports_sustain { 550 } else { 450 };
    sleep_cancellable(base_cooldown_ms, cancel_flag)?;

    const QUIET_PEAK_THRESHOLD: f32 = 0.015; // ~ -36.5 dBFS
    const PROBE_WINDOW_MS: u64 = 150;
    const MAX_PROBES: usize = 3;

    for _ in 0..MAX_PROBES {
        check_sampler_cancelled(cancel_flag)?;
        let (probe_pcm, _) =
            session.capture_window_with_action(PROBE_WINDOW_MS, 0, cancel_flag, &mut || Ok(()))?;
        let peak = probe_pcm.iter().fold(0.0f32, |acc, &x| acc.max(x.abs()));
        if peak <= QUIET_PEAK_THRESHOLD {
            break;
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn capture_single_key<D: KeyOutputDriver>(
    label: &str,
    supports_sustain: bool,
    driver: &SafeKeyGuard<D>,
    session: &mut dyn AudioLoopbackSession,
    pre_delay_ms: u64,
    fast_test_mode: bool,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(Vec<f32>, u32), PlatformError> {
    // Non-sustain: 1500ms natural decay window; sustain: 1100ms held + 350ms release tail = 1450ms
    let capture_ms = if supports_sustain { 1_450 } else { 1_500 };
    let hold_ms = if supports_sustain { 1_100 } else { 55 };
    capture_key_with_hold(
        label,
        capture_ms,
        hold_ms,
        driver,
        session,
        pre_delay_ms,
        fast_test_mode,
        cancel_flag,
    )
}

#[allow(clippy::too_many_arguments)]
fn capture_key_with_hold<D: KeyOutputDriver>(
    label: &str,
    capture_ms: u64,
    hold_ms: u64,
    driver: &SafeKeyGuard<D>,
    session: &mut dyn AudioLoopbackSession,
    pre_delay_ms: u64,
    fast_test_mode: bool,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(Vec<f32>, u32), PlatformError> {
    check_sampler_cancelled(cancel_flag)?;
    if fast_test_mode {
        let cap_res =
            session.capture_window_with_action(capture_ms, pre_delay_ms, cancel_flag, &mut || {
                check_sampler_cancelled(cancel_flag)?;
                driver.press(label)
            });
        let _ = driver.release(label);
        if is_sampler_cancelled(cancel_flag) {
            driver.release_all_pressed();
            return Err(PlatformError::AudioLoopback("自动采音已取消".to_string()));
        }
        return cap_res;
    }

    let (tx, rx) = mpsc::channel::<()>();

    thread::scope(|s| {
        let release_handle = s.spawn(move || {
            if rx.recv().is_ok() {
                let _ = sleep_cancellable(hold_ms, cancel_flag);
                let _ = driver.release(label);
            }
        });

        let cap_res =
            session.capture_window_with_action(capture_ms, pre_delay_ms, cancel_flag, &mut || {
                check_sampler_cancelled(cancel_flag)?;
                driver.press(label)?;
                let _ = tx.send(());
                Ok(())
            });

        // Drop tx so the release thread never blocks if press was never invoked
        drop(tx);
        let _ = release_handle.join();
        let _ = driver.release(label);
        if is_sampler_cancelled(cancel_flag) {
            driver.release_all_pressed();
            return Err(PlatformError::AudioLoopback("自动采音已取消".to_string()));
        }
        cap_res
    })
}

fn linear_to_dbfs(amp: f32) -> f32 {
    if !amp.is_finite() || amp <= 1e-5 {
        -96.0
    } else {
        (20.0 * amp.log10()).clamp(-96.0, 0.0)
    }
}

fn round_1dp(v: f32) -> f32 {
    (v * 10.0).round() / 10.0
}

fn build_instrument_acoustic_profile(
    keys: Vec<KeyAcousticProfile>,
) -> Option<InstrumentAcousticProfile> {
    if keys.is_empty() {
        return None;
    }
    let mut peaks: Vec<f32> = keys
        .iter()
        .map(|k| k.raw_peak_db)
        .filter(|db| db.is_finite() && *db > -90.0)
        .collect();
    if peaks.is_empty() {
        peaks = keys
            .iter()
            .map(|k| k.raw_peak_db)
            .filter(|db| db.is_finite())
            .collect();
    }
    if peaks.is_empty() {
        return None;
    }
    peaks.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let mid = peaks.len() / 2;
    let median = if peaks.len() % 2 == 1 {
        peaks[mid]
    } else {
        0.5 * (peaks[mid - 1] + peaks[mid])
    };
    Some(InstrumentAcousticProfile {
        reference_peak_db: round_1dp(median),
        keys,
    })
}

fn detect_valley_scan_start(raw: &[f32], sr: u32, expected_onset_ms: u64) -> usize {
    if raw.is_empty() || sr == 0 {
        return 0;
    }
    let ms_to_idx = |ms: u64| -> usize { ((sr as u64).saturating_mul(ms) / 1000) as usize };
    let head_len = raw.len().min(ms_to_idx(550));
    if head_len < ms_to_idx(80) {
        return 0;
    }

    let win = ms_to_idx(15).max(1);
    let mut prefix = Vec::with_capacity(head_len + 1);
    prefix.push(0.0f64);
    for &s in &raw[..head_len] {
        prefix.push(prefix.last().copied().unwrap_or(0.0) + (s.abs() as f64));
    }
    let half = win / 2;
    let mut env = vec![0.0f32; head_len];
    for (i, slot) in env.iter_mut().enumerate() {
        let lo = i.saturating_sub(half);
        let hi = (i + half + 1).min(head_len);
        *slot = ((prefix[hi] - prefix[lo]) / (hi - lo).max(1) as f64) as f32;
    }

    let global_peak_env = env.iter().copied().fold(0.0f32, f32::max);
    if global_peak_env <= 1e-4 {
        return 0;
    }

    let (onset_floor, search_lo, max_hi) = if expected_onset_ms > 0 {
        let floor = ms_to_idx(expected_onset_ms.saturating_sub(15)).min(head_len.saturating_sub(1));
        let lo = ms_to_idx(expected_onset_ms.saturating_sub(25)).min(head_len.saturating_sub(1));
        let hi = ms_to_idx(expected_onset_ms.saturating_add(300)).min(head_len);
        (floor, lo, hi)
    } else if raw.len() > ms_to_idx(1_350) {
        let lo = ms_to_idx(120).min(head_len.saturating_sub(1));
        let hi = ms_to_idx(360).min(head_len);
        (0, lo, hi)
    } else {
        return 0;
    };

    // Locate the real onset main peak first and strictly cap the valley search BEFORE it,
    // so short percussive attacks + post-attack decay dips/cavity resonances or post-hit
    // silence can never pull the valley past the true onset peak.
    let find_argmax = |from: usize, to: usize| -> usize {
        let mut best_idx = from;
        let mut best_val = env[from];
        for (offset, &val) in env[from..to].iter().enumerate() {
            if val > best_val {
                best_val = val;
                best_idx = from + offset;
            }
        }
        best_idx
    };

    let mut main_peak_idx = find_argmax(onset_floor, head_len);

    // When `expected_onset_ms > 0`, a peak sitting right on the `expected_onset_ms - 15ms`
    // left boundary is a decaying pre-press bleed tail entering the window. Walk past the
    // initial downward slope until a genuine post-valley rise begins, then locate the real
    // onset peak after that valley.
    if expected_onset_ms > 0
        && main_peak_idx <= onset_floor.saturating_add(ms_to_idx(5))
        && env[main_peak_idx] > 0.005
    {
        let mut cur_min_idx = main_peak_idx;
        let mut cur_min_val = env[main_peak_idx];
        let mut rise_idx: Option<usize> = None;
        for (offset, &val) in env[main_peak_idx..max_hi].iter().enumerate() {
            let idx = main_peak_idx + offset;
            if val < cur_min_val {
                cur_min_val = val;
                cur_min_idx = idx;
            } else if val > cur_min_val * 1.5 + 0.005 {
                rise_idx = Some(idx);
                break;
            }
        }
        if rise_idx.is_some() && cur_min_idx < head_len {
            main_peak_idx = find_argmax(cur_min_idx, head_len);
        }
    }

    let search_hi = main_peak_idx.min(max_hi);

    if search_hi > search_lo + 1 {
        let mut v_idx = search_lo;
        let mut v_val = env[search_lo];
        for (offset, &val) in env[search_lo..search_hi].iter().enumerate() {
            if val < v_val {
                v_val = val;
                v_idx = search_lo + offset;
            }
        }

        let pre_peak_env = env[..v_idx].iter().copied().fold(0.0f32, f32::max);
        let post_peak_env = env[main_peak_idx];
        let has_clear_valley = pre_peak_env > 0.005
            && post_peak_env >= global_peak_env * 0.25
            && v_val < post_peak_env * 0.45;

        if has_clear_valley {
            return v_idx;
        }
    }

    // Even without a deep valley, audio strictly before `expected_onset_ms - 15ms` occurred
    // before the key press and can only be residual bleed from the previous key.
    if expected_onset_ms >= 30 {
        let pre_press_floor = ms_to_idx(expected_onset_ms - 15).min(raw.len().saturating_sub(1));
        let post_peak = raw[pre_press_floor..]
            .iter()
            .fold(0.0f32, |acc, &x| acc.max(x.abs()));
        if post_peak >= 1e-4 {
            return pre_press_floor;
        }
    }

    0
}

fn measure_observational_features(
    trimmed: &[f32],
    sr: u32,
    key_index: u8,
    raw_peak: f32,
) -> KeyAcousticProfile {
    let raw_peak_db = round_1dp(linear_to_dbfs(raw_peak));
    if trimmed.is_empty() || sr == 0 || raw_peak <= 1e-4 {
        return KeyAcousticProfile {
            key_index,
            raw_peak_db,
            attack_ms: None,
            decay_20db_ms: None,
            sustain_mid_dip_db: None,
        };
    }

    // 10ms RMS frames for purely observational envelope metrics
    let hop = ((sr as usize) * 10 / 1000).max(1);
    let mut frame_rms: Vec<f32> = Vec::with_capacity(trimmed.len() / hop + 1);
    for chunk in trimmed.chunks(hop) {
        let sq: f64 = chunk.iter().map(|&x| (x as f64) * (x as f64)).sum();
        frame_rms.push((sq / chunk.len().max(1) as f64).sqrt() as f32);
    }

    let (peak_frame, peak_rms) = frame_rms
        .iter()
        .copied()
        .enumerate()
        .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
        .unwrap_or((0, 0.0));

    let attack_ms = if peak_rms > 1e-4 {
        let target = peak_rms * 0.90;
        frame_rms[..=peak_frame]
            .iter()
            .position(|&r| r >= target)
            .map(|idx| round_1dp((idx * hop) as f32 * 1000.0 / sr as f32))
    } else {
        None
    };

    let decay_20db_ms = if peak_rms > 1e-4 {
        let thresh = peak_rms * 0.10; // -20 dB
        frame_rms[peak_frame..]
            .iter()
            .position(|&r| r <= thresh)
            .map(|rel| round_1dp((rel * hop) as f32 * 1000.0 / sr as f32))
    } else {
        None
    };

    // Observational mid-window RMS delta comparing [450..600ms] vs [120..360ms]
    let idx_120 = (sr as usize).saturating_mul(120) / 1000;
    let idx_360 = (sr as usize).saturating_mul(360) / 1000;
    let idx_450 = (sr as usize).saturating_mul(450) / 1000;
    let idx_600 = (sr as usize).saturating_mul(600) / 1000;
    let sustain_mid_dip_db = if trimmed.len() >= idx_600 && idx_360 > idx_120 && idx_600 > idx_450 {
        let rms_of = |slice: &[f32]| -> f32 {
            let sq: f64 = slice.iter().map(|&x| (x as f64) * (x as f64)).sum();
            (sq / slice.len().max(1) as f64).sqrt() as f32
        };
        let early = rms_of(&trimmed[idx_120..idx_360]);
        let mid = rms_of(&trimmed[idx_450..idx_600]);
        if early > 1e-4 && mid > 1e-5 {
            Some(round_1dp(20.0 * (mid / early).log10()))
        } else {
            None
        }
    } else {
        None
    };

    KeyAcousticProfile {
        key_index,
        raw_peak_db,
        attack_ms,
        decay_20db_ms,
        sustain_mid_dip_db,
    }
}

/// Trims pre-key bleed & leading silence (3ms pre-roll) anchored to `expected_onset_ms` via
/// energy-valley detection, records purely observational acoustic metadata BEFORE normalization
/// (`rawPeakDb`, `attackMs`, `decay20dbMs`, `sustainMidDipDb`), applies a 60ms smooth exponential
/// tail fade-out, and peak-normalizes to -1.5 dBFS at native sample rate.
pub fn trim_and_normalize_sample_with_profile(
    raw: &[f32],
    sr: u32,
    key_index: u8,
    expected_onset_ms: u64,
) -> (Vec<i16>, KeyAcousticProfile) {
    if raw.is_empty() {
        return (
            Vec::new(),
            KeyAcousticProfile {
                key_index,
                raw_peak_db: -96.0,
                attack_ms: None,
                decay_20db_ms: None,
                sustain_mid_dip_db: None,
            },
        );
    }

    let scan_start = detect_valley_scan_start(raw, sr, expected_onset_ms);
    let active_slice = &raw[scan_start..];
    let peak = active_slice.iter().fold(0.0f32, |acc, &x| acc.max(x.abs()));
    let thresh = (peak * 0.05).max(1e-4);

    // Trim leading silence with 3ms pre-roll (never stepping back before scan_start bleed boundary)
    let pre_roll = ((sr as usize) * 3) / 1000;
    let rel_active = active_slice
        .iter()
        .position(|&x| x.abs() >= thresh)
        .unwrap_or(0);
    let first_active = scan_start + rel_active.saturating_sub(pre_roll);
    let mut trimmed = raw[first_active..].to_vec();

    let trimmed_peak = trimmed.iter().fold(0.0f32, |acc, &x| acc.max(x.abs()));
    let profile = measure_observational_features(&trimmed, sr, key_index, trimmed_peak);

    // Apply 60ms smooth exponential tail fade-out down to exact 0.0 to avoid click/pop
    let fade_len = (((sr as usize) * 60) / 1000).min(trimmed.len());
    let start_fade = trimmed.len().saturating_sub(fade_len);
    let denom = fade_len.saturating_sub(1).max(1) as f32;
    for (i, sample) in trimmed[start_fade..].iter_mut().enumerate() {
        let u = (i as f32) / denom; // 0.0 ..= 1.0
        let gain = ((1.0 - u) * (-3.5 * u).exp()).clamp(0.0, 1.0);
        *sample *= gain;
    }

    // Peak normalize to -1.5 dBFS
    let norm = if trimmed_peak > 1e-5 {
        0.85 / trimmed_peak
    } else {
        1.0
    };
    let pcm = trimmed
        .into_iter()
        .map(|s| ((s * norm).clamp(-1.0, 1.0) * 32767.0) as i16)
        .collect();
    (pcm, profile)
}

/// Trims leading silence (3ms pre-roll) and optional long-sample pre-key bleed, applies a 60ms
/// smooth exponential tail fade-out, peak-normalizes to -1.5 dBFS, and keeps native sample rate.
pub fn trim_and_normalize_sample_native(raw: &[f32], sr: u32) -> Vec<i16> {
    trim_and_normalize_sample_with_profile(raw, sr, 0, 0).0
}

fn write_wav_16bit(path: &Path, sr: u32, pcm: &[i16]) -> std::io::Result<()> {
    let mut f = std::io::BufWriter::new(File::create(path)?);
    let data_bytes = (pcm.len() * 2) as u32;
    let riff_size = 36 + data_bytes;
    f.write_all(b"RIFF")?;
    f.write_all(&riff_size.to_le_bytes())?;
    f.write_all(b"WAVE")?;
    f.write_all(b"fmt ")?;
    f.write_all(&16u32.to_le_bytes())?;
    f.write_all(&1u16.to_le_bytes())?;
    f.write_all(&1u16.to_le_bytes())?;
    f.write_all(&sr.to_le_bytes())?;
    f.write_all(&(sr * 2).to_le_bytes())?;
    f.write_all(&2u16.to_le_bytes())?;
    f.write_all(&16u16.to_le_bytes())?;
    f.write_all(b"data")?;
    f.write_all(&data_bytes.to_le_bytes())?;
    for &s in pcm {
        f.write_all(&s.to_le_bytes())?;
    }
    f.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::preset_8key_default;
    use crate::driver::MockPlatformDriver;
    use skyduet_core::instruments::InstrumentRegistry;
    use skyduet_core::synth::read_wav_mono_f32;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn test_r7_high_fidelity_sampler_48khz_1500ms_fade_and_37_instruments_sustain() {
        let mock = MockPlatformDriver::new();
        *mock.mock_audio_freq.lock().unwrap() = 261.63; // C4
        *mock.mock_sustain.lock().unwrap() = false; // non-sustain -> 1500ms capture
        let guard = SafeKeyGuard::new(mock.clone());

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "skyduet_r7_sampler_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);

        let keys_8 = preset_8key_default();
        let mut events: Vec<SamplerProgressEvent> = Vec::new();
        let res = run_auto_sampler_with_progress(
            "ocarina",
            &keys_8,
            &guard,
            &mock,
            None,
            &tmp_dir,
            true,
            |ev| events.push(ev),
        )
        .expect("high-fidelity auto sampler succeeds");

        assert_eq!(res.key_count, 8);
        assert_eq!(
            res.sample_rate, 48_000,
            "must preserve native 48kHz sample rate"
        );
        assert!(!res.detected_supports_sustain);
        // Progress: 1 probing + 8 sampling + 1 done = 10 events
        assert_eq!(events.len(), 10);
        assert_eq!(events.first().unwrap().phase, "probing");
        assert_eq!(events.last().unwrap().phase, "done");

        // Verify written WAV preserves 48kHz, ~1500ms length (~72,000 samples), and fades cleanly to 0
        let wav_path = tmp_dir.join("ocarina").join("key_00.wav");
        let loaded = read_wav_mono_f32(&wav_path).expect("parse written WAV");
        assert_eq!(
            loaded.sample_rate, 48_000,
            "WAV header must stay at native 48000Hz (no 22050Hz downsampling)"
        );
        assert!(
            loaded.samples.len() >= 68_000 && loaded.samples.len() <= 72_500,
            "expected ~1500ms (72000 samples) at 48kHz, got {}",
            loaded.samples.len()
        );
        // Tail fade ends at exact 0.0 without click
        assert!(
            loaded.samples.last().copied().unwrap().abs() < 1e-4,
            "tail sample must fade smoothly to 0"
        );

        let _ = fs::remove_dir_all(&tmp_dir);

        // Verify all 37 built-in instruments in data/instruments.json: exactly 8 sustain = true
        let reg = InstrumentRegistry::load_embedded().expect("load embedded instruments");
        assert_eq!(reg.len(), 37);
        let sustain_ids: Vec<&str> = reg
            .list()
            .into_iter()
            .filter(|i| i.supports_sustain)
            .map(|i| i.id.as_str())
            .collect();
        assert_eq!(sustain_ids.len(), 8);
        assert!(!reg.get("ocarina").unwrap().supports_sustain);
        assert!(!reg.get("ocarina_manta").unwrap().supports_sustain);
        assert!(!reg.get("flute_transverse").unwrap().supports_sustain);
    }

    #[derive(Clone, Copy)]
    enum MockInstrumentBehavior {
        SlowDecayPiano { tau_sec: f64 },
        GatedViolin,
    }

    struct AbProbeMockAudio {
        behavior: MockInstrumentBehavior,
        freq_hz: f64,
        captured_durations: std::sync::Mutex<Vec<u64>>,
    }

    impl AbProbeMockAudio {
        fn new(behavior: MockInstrumentBehavior, freq_hz: f64) -> Self {
            Self {
                behavior,
                freq_hz,
                captured_durations: std::sync::Mutex::new(Vec::new()),
            }
        }

        fn durations(&self) -> Vec<u64> {
            self.captured_durations.lock().unwrap().clone()
        }
    }

    impl AudioLoopbackSource for AbProbeMockAudio {
        fn list_output_devices(
            &self,
        ) -> Result<Vec<crate::driver::AudioDeviceInfo>, PlatformError> {
            Ok(Vec::new())
        }

        fn capture_mono_pcm(
            &self,
            _device_id: Option<&str>,
            duration_ms: u64,
        ) -> Result<(Vec<f32>, u32), PlatformError> {
            self.captured_durations.lock().unwrap().push(duration_ms);
            let sr = 48_000u32;
            let len = ((sr as u64 * duration_ms) / 1000) as usize;
            let onset = (sr as usize * 60) / 1000;
            let mut out = vec![0.0f32; len];

            for (i, slot) in out.iter_mut().enumerate().skip(onset) {
                let t = ((i - onset) as f64) / (sr as f64);
                let env = match self.behavior {
                    MockInstrumentBehavior::SlowDecayPiano { tau_sec } => (-t / tau_sec).exp(),
                    MockInstrumentBehavior::GatedViolin => {
                        // Short probe requests 1200ms (60ms hold); long probe / sustain key requests 1450ms (1100ms hold)
                        let hold_sec = if duration_ms <= 1_250 { 0.06 } else { 1.10 };
                        if t <= hold_sec {
                            1.0
                        } else {
                            (-(t - hold_sec) / 0.08).exp()
                        }
                    }
                };
                *slot = (0.6 * env * (2.0 * std::f64::consts::PI * self.freq_hz * t).sin()) as f32;
            }
            Ok((out, sr))
        }
    }

    #[test]
    fn test_auto_sampler_respects_known_sustain_without_false_override() {
        let mock_driver = MockPlatformDriver::new();
        let guard = SafeKeyGuard::new(mock_driver);
        // Slow-decay piano (tau = 1.8s) would be misclassified as sustain by legacy single-shot probe
        let piano_audio = AbProbeMockAudio::new(
            MockInstrumentBehavior::SlowDecayPiano { tau_sec: 1.8 },
            261.63,
        );

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "skyduet_known_sustain_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);

        let keys_15 = crate::config::preset_standard_right_hand();
        let mut events = Vec::new();
        let res = run_auto_sampler_with_options(
            "piano_duets_grand",
            &keys_15,
            &guard,
            &piano_audio,
            None,
            &tmp_dir,
            true,
            AutoSamplerOptions {
                known_supports_sustain: Some(false),
                ..AutoSamplerOptions::default()
            },
            |ev| events.push(ev),
        )
        .expect("known non-sustain auto sampler succeeds");

        assert!(
            !res.detected_supports_sustain,
            "known_supports_sustain=Some(false) must never be overridden by slow-decay piano audio"
        );
        assert_eq!(res.detected_key_name.as_deref(), Some("C"));
        assert_eq!(res.detected_octave, Some(4));
        // No separate Step 1 probe capture: only the 15 non-sustain key captures (1500ms each),
        // with base pitch/octave detected directly from Key 0's high-fidelity capture.
        let durations = piano_audio.durations();
        assert_eq!(durations.len(), 15);
        assert!(durations.iter().all(|&d| d == 1_500));
        assert_eq!(
            events.iter().filter(|e| e.phase == "probing").count(),
            0,
            "known sustain path must skip redundant Step 1 probing"
        );

        // Conversely, known_supports_sustain=Some(true) must stay true and use 1450ms capture
        let violin_override_audio = AbProbeMockAudio::new(
            MockInstrumentBehavior::SlowDecayPiano { tau_sec: 0.2 },
            440.0,
        );
        let res_sustain = run_auto_sampler_with_options(
            "violin_triumph",
            &keys_15,
            &guard,
            &violin_override_audio,
            None,
            &tmp_dir,
            true,
            AutoSamplerOptions {
                known_supports_sustain: Some(true),
                ..AutoSamplerOptions::default()
            },
            |_| {},
        )
        .expect("known sustain auto sampler succeeds");
        assert!(res_sustain.detected_supports_sustain);
        assert_eq!(res_sustain.detected_key_name.as_deref(), Some("A"));
        assert_eq!(res_sustain.detected_octave, Some(4));
        let sustain_durations = violin_override_audio.durations();
        assert_eq!(sustain_durations.len(), 15);
        assert!(sustain_durations.iter().all(|&d| d == 1_450));

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_auto_sampler_ab_probe_distinguishes_piano_vs_violin_for_custom_instrument() {
        let mock_driver = MockPlatformDriver::new();
        let guard = SafeKeyGuard::new(mock_driver);
        let keys_15 = crate::config::preset_standard_right_hand();

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "skyduet_ab_probe_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);

        // 1. Custom 15-key slow-decay piano -> A/B probe detects supports_sustain = false
        let piano_audio = AbProbeMockAudio::new(
            MockInstrumentBehavior::SlowDecayPiano { tau_sec: 1.8 },
            261.63,
        );
        let piano_res = run_auto_sampler_with_options(
            "custom_grand_piano",
            &keys_15,
            &guard,
            &piano_audio,
            None,
            &tmp_dir,
            true,
            AutoSamplerOptions {
                known_supports_sustain: None,
                ..AutoSamplerOptions::default()
            },
            |_| {},
        )
        .expect("custom piano A/B sampling succeeds");

        assert!(
            !piano_res.detected_supports_sustain,
            "A/B probe must classify custom slow-decay piano as non-sustain"
        );
        let piano_durs = piano_audio.durations();
        assert_eq!(piano_durs.len(), 17); // short(1200) + long(1450) + 15 keys(1500)
        assert_eq!(piano_durs[0], 1_200);
        assert_eq!(piano_durs[1], 1_450);
        assert!(piano_durs[2..].iter().all(|&d| d == 1_500));

        // 2. Custom 15-key gated violin -> A/B probe detects supports_sustain = true
        let violin_audio = AbProbeMockAudio::new(MockInstrumentBehavior::GatedViolin, 440.0);
        let violin_res = run_auto_sampler_with_options(
            "custom_season_violin",
            &keys_15,
            &guard,
            &violin_audio,
            None,
            &tmp_dir,
            true,
            AutoSamplerOptions {
                known_supports_sustain: None,
                ..AutoSamplerOptions::default()
            },
            |_| {},
        )
        .expect("custom violin A/B sampling succeeds");

        assert!(
            violin_res.detected_supports_sustain,
            "A/B probe must classify custom gated violin as sustain"
        );
        let violin_durs = violin_audio.durations();
        assert_eq!(violin_durs.len(), 17); // short(1200) + long(1450) + 15 keys(1450)
        assert_eq!(violin_durs[0], 1_200);
        assert_eq!(violin_durs[1], 1_450);
        assert!(violin_durs[2..].iter().all(|&d| d == 1_450));

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[derive(Clone, Default)]
    struct CountingKeyDriver {
        press_counts: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, usize>>>,
        release_counts: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, usize>>>,
        press_order: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    }

    impl CountingKeyDriver {
        fn new() -> Self {
            Self::default()
        }

        fn press_count(&self, key: &str) -> usize {
            self.press_counts
                .lock()
                .unwrap()
                .get(key)
                .copied()
                .unwrap_or(0)
        }

        fn release_count(&self, key: &str) -> usize {
            self.release_counts
                .lock()
                .unwrap()
                .get(key)
                .copied()
                .unwrap_or(0)
        }

        fn total_presses(&self) -> usize {
            self.press_counts.lock().unwrap().values().sum()
        }

        fn total_releases(&self) -> usize {
            self.release_counts.lock().unwrap().values().sum()
        }

        fn press_order(&self) -> Vec<String> {
            self.press_order.lock().unwrap().clone()
        }
    }

    impl KeyOutputDriver for CountingKeyDriver {
        fn key_down(&self, key_label: &str) -> Result<(), PlatformError> {
            *self
                .press_counts
                .lock()
                .unwrap()
                .entry(key_label.to_string())
                .or_insert(0) += 1;
            self.press_order.lock().unwrap().push(key_label.to_string());
            Ok(())
        }

        fn key_up(&self, key_label: &str) -> Result<(), PlatformError> {
            *self
                .release_counts
                .lock()
                .unwrap()
                .entry(key_label.to_string())
                .or_insert(0) += 1;
            Ok(())
        }

        fn release_all(&self) {}

        fn is_target_focused(&self, _process_name: &str) -> bool {
            true
        }
    }

    #[test]
    fn test_auto_sampler_known_sustain_presses_first_key_only_once() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "skyduet_single_press_key0_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);

        let keys_15 = crate::config::preset_standard_right_hand();
        let keys_8 = preset_8key_default();

        let cases = [
            (
                "piano_duets_grand",
                keys_15.as_slice(),
                false,
                MockInstrumentBehavior::SlowDecayPiano { tau_sec: 1.8 },
                261.63,
                "C",
                4,
                1_500u64,
            ),
            (
                "violin_triumph",
                keys_15.as_slice(),
                true,
                MockInstrumentBehavior::GatedViolin,
                440.0,
                "A",
                4,
                1_450u64,
            ),
            (
                "drum_standard",
                keys_8.as_slice(),
                false,
                MockInstrumentBehavior::SlowDecayPiano { tau_sec: 0.3 },
                293.66,
                "D",
                4,
                1_500u64,
            ),
        ];

        for (
            inst_id,
            keys,
            known_sustain,
            behavior,
            freq_hz,
            expected_key_name,
            expected_octave,
            expected_capture_ms,
        ) in cases
        {
            let driver = CountingKeyDriver::new();
            let audio = AbProbeMockAudio::new(behavior, freq_hz);
            let mut events = Vec::new();
            let res = {
                let guard = SafeKeyGuard::new(driver.clone());
                run_auto_sampler_with_options(
                    inst_id,
                    keys,
                    &guard,
                    &audio,
                    None,
                    &tmp_dir,
                    true,
                    AutoSamplerOptions {
                        known_supports_sustain: Some(known_sustain),
                        ..AutoSamplerOptions::default()
                    },
                    |ev| events.push(ev),
                )
                .expect("known sustain auto sampler succeeds")
            };

            assert_eq!(
                driver.press_count(&keys[0]),
                1,
                "{}: Key 0 ({}) must be pressed strictly once, not twice",
                inst_id,
                keys[0]
            );
            assert_eq!(
                driver.total_presses(),
                keys.len(),
                "{}: total key press count must equal key_labels.len()",
                inst_id
            );
            assert_eq!(
                driver.total_releases(),
                keys.len(),
                "{}: total key release count must equal key_labels.len()",
                inst_id
            );
            assert_eq!(
                driver.press_order(),
                keys,
                "{}: keys must be pressed in exact 0..len order with no duplicate Key 0",
                inst_id
            );
            for label in keys {
                assert_eq!(
                    driver.press_count(label),
                    1,
                    "{}: key '{}' must be pressed strictly once",
                    inst_id,
                    label
                );
                assert_eq!(
                    driver.release_count(label),
                    1,
                    "{}: key '{}' must be released strictly once",
                    inst_id,
                    label
                );
            }

            let durations = audio.durations();
            assert_eq!(durations.len(), keys.len());
            assert!(durations.iter().all(|&d| d == expected_capture_ms));

            assert_eq!(res.key_count, keys.len() as u8);
            assert_eq!(res.detected_key_name.as_deref(), Some(expected_key_name));
            assert_eq!(res.detected_octave, Some(expected_octave));
            assert_eq!(res.detected_supports_sustain, known_sustain);
            assert_eq!(res.sample_rate, 48_000);
            assert!(res.total_bytes > 0);
            let expected_files: Vec<String> = (0..keys.len())
                .map(|i| format!("key_{:02}.wav", i))
                .collect();
            assert_eq!(res.sample_files, expected_files);
            for filename in &expected_files {
                assert!(
                    tmp_dir.join(inst_id).join(filename).exists(),
                    "{}: missing sample file {}",
                    inst_id,
                    filename
                );
            }
            assert!(
                events.iter().all(|e| e.phase != "probing"),
                "{}: known sustain path must not emit a probing phase",
                inst_id
            );
            assert_eq!(events.len(), keys.len() + 1);
            assert_eq!(events.last().unwrap().phase, "done");
        }

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_validate_instrument_id_blocks_traversal_and_special_chars() {
        assert_eq!(
            validate_instrument_id("piano_standard").unwrap(),
            "piano_standard"
        );
        assert_eq!(
            validate_instrument_id("custom-lyre_15").unwrap(),
            "custom-lyre_15"
        );

        for invalid in [
            "",
            "   ",
            " piano",
            "piano ",
            "..",
            "../evil",
            "a/b",
            "a\\b",
            "evil\0id",
            "inst:1",
            "inst.name",
            "drum..large",
        ] {
            assert!(
                validate_instrument_id(invalid).is_err(),
                "expected invalid instrument_id {:?} to be rejected",
                invalid
            );
        }

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "skyduet_invalid_id_sampler_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);

        let driver = SafeKeyGuard::new(MockPlatformDriver::new());
        let audio = MockPlatformDriver::new();
        let keys_8 = preset_8key_default();
        assert!(run_auto_sampler_with_options(
            "../escape",
            &keys_8,
            &driver,
            &audio,
            None,
            &tmp_dir,
            true,
            AutoSamplerOptions::default(),
            |_| {},
        )
        .is_err());
        assert!(
            !tmp_dir.exists(),
            "invalid ID must fail before creating directories"
        );
    }

    #[test]
    fn test_auto_sampler_skips_pitch_detection_for_unpitched_8key_drum() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "skyduet_skip_pitch_drum_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);

        let driver = SafeKeyGuard::new(MockPlatformDriver::new());
        // Even when audio contains a clean 440Hz tone, detect_pitch=false must skip pitch detection.
        let audio = AbProbeMockAudio::new(
            MockInstrumentBehavior::SlowDecayPiano { tau_sec: 0.4 },
            440.0,
        );
        let keys_8 = preset_8key_default();

        let res = run_auto_sampler_with_options(
            "drum_fortune",
            &keys_8,
            &driver,
            &audio,
            None,
            &tmp_dir,
            true,
            AutoSamplerOptions {
                known_supports_sustain: Some(false),
                detect_pitch: false,
                cancel_flag: None,
            },
            |_| {},
        )
        .expect("unpitched 8-key drum sampling succeeds");

        assert_eq!(res.key_count, 8);
        assert!(
            res.detected_key_name.is_none(),
            "unpitched 8-key drum must skip pitch detection (key_name=None)"
        );
        assert!(
            res.detected_octave.is_none(),
            "unpitched 8-key drum must skip pitch detection (octave=None)"
        );
        assert_eq!(res.sample_files.len(), 8);

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    struct SilentMockAudio;

    impl AudioLoopbackSource for SilentMockAudio {
        fn list_output_devices(
            &self,
        ) -> Result<Vec<crate::driver::AudioDeviceInfo>, PlatformError> {
            Ok(Vec::new())
        }

        fn capture_mono_pcm(
            &self,
            _device_id: Option<&str>,
            duration_ms: u64,
        ) -> Result<(Vec<f32>, u32), PlatformError> {
            let sr = 48_000u32;
            let len = ((sr as u64 * duration_ms) / 1000) as usize;
            Ok((vec![0.0f32; len], sr))
        }
    }

    #[test]
    fn test_auto_sampler_silence_returns_none_pitch_quickly() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "skyduet_silent_sampler_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);

        let driver = SafeKeyGuard::new(MockPlatformDriver::new());
        let keys_8 = preset_8key_default();
        let started = Instant::now();
        let res = run_auto_sampler_with_options(
            "ocarina",
            &keys_8,
            &driver,
            &SilentMockAudio,
            None,
            &tmp_dir,
            true,
            AutoSamplerOptions {
                known_supports_sustain: Some(false),
                detect_pitch: true,
                cancel_flag: None,
            },
            |_| {},
        )
        .expect("silent mock sampling completes without crashing");

        assert!(
            res.detected_key_name.is_none() && res.detected_octave.is_none(),
            "silent audio must never produce a bogus detected pitch"
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "silent audio must not trigger slow unbounded YIN scan, took {:?}",
            started.elapsed()
        );

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    struct CancellingMockAudio {
        cancel_flag: Arc<AtomicBool>,
        cancel_after_captures: usize,
        captures: std::sync::atomic::AtomicUsize,
    }

    impl AudioLoopbackSource for CancellingMockAudio {
        fn list_output_devices(
            &self,
        ) -> Result<Vec<crate::driver::AudioDeviceInfo>, PlatformError> {
            Ok(Vec::new())
        }

        fn capture_mono_pcm(
            &self,
            _device_id: Option<&str>,
            duration_ms: u64,
        ) -> Result<(Vec<f32>, u32), PlatformError> {
            let count = self.captures.fetch_add(1, Ordering::SeqCst) + 1;
            if count >= self.cancel_after_captures {
                self.cancel_flag.store(true, Ordering::SeqCst);
            }
            let sr = 48_000u32;
            let len = ((sr as u64 * duration_ms) / 1000) as usize;
            Ok((vec![0.0f32; len], sr))
        }
    }

    #[test]
    fn test_auto_sampler_cancellation_stops_promptly_and_releases_keys() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "skyduet_cancel_sampler_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);

        let keys_8 = preset_8key_default();

        // 1. Pre-cancelled flag aborts before pressing any key
        let pre_cancel = Arc::new(AtomicBool::new(true));
        let pre_driver = CountingKeyDriver::new();
        let pre_guard = SafeKeyGuard::new(pre_driver.clone());
        let pre_err = run_auto_sampler_with_options(
            "piano_standard",
            &keys_8,
            &pre_guard,
            &SilentMockAudio,
            None,
            &tmp_dir,
            true,
            AutoSamplerOptions {
                known_supports_sustain: Some(false),
                detect_pitch: true,
                cancel_flag: Some(pre_cancel),
            },
            |_| {},
        )
        .expect_err("pre-cancelled sampler must abort");
        assert!(pre_err.to_string().contains("取消"));
        assert_eq!(pre_driver.total_presses(), 0);
        assert_eq!(pre_guard.pressed_count(), 0);

        // 2. Mid-run cancellation after 2nd key stops immediately, releases all keys, and skips manifest.json
        let mid_cancel = Arc::new(AtomicBool::new(false));
        let mid_driver = CountingKeyDriver::new();
        let mid_guard = SafeKeyGuard::new(mid_driver.clone());
        let audio = CancellingMockAudio {
            cancel_flag: Arc::clone(&mid_cancel),
            cancel_after_captures: 2,
            captures: std::sync::atomic::AtomicUsize::new(0),
        };
        let mut events = Vec::new();
        let mid_err = run_auto_sampler_with_options(
            "piano_standard",
            &keys_8,
            &mid_guard,
            &audio,
            None,
            &tmp_dir,
            true,
            AutoSamplerOptions {
                known_supports_sustain: Some(false),
                detect_pitch: true,
                cancel_flag: Some(mid_cancel),
            },
            |ev| events.push(ev),
        )
        .expect_err("mid-run cancellation must return error");
        assert!(mid_err.to_string().contains("取消"));
        assert_eq!(
            mid_driver.total_presses(),
            2,
            "must stop immediately after key 2 instead of continuing through all 8 keys"
        );
        assert_eq!(
            mid_driver.total_releases(),
            mid_driver.total_presses(),
            "every pressed key must be cleanly released on cancel"
        );
        assert_eq!(mid_guard.pressed_count(), 0);
        assert!(
            !tmp_dir
                .join("piano_standard")
                .join("manifest.json")
                .exists(),
            "cancelled run must not write manifest.json"
        );
        assert!(
            events.iter().all(|e| e.phase != "done"),
            "cancelled run must not emit done progress"
        );

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    struct SessionCountingMockAudio {
        open_count: Arc<std::sync::atomic::AtomicUsize>,
        window_count: Arc<std::sync::atomic::AtomicUsize>,
        drop_count: Arc<std::sync::atomic::AtomicUsize>,
        simulate_blocking_window: bool,
    }

    struct CountingSession {
        window_count: Arc<std::sync::atomic::AtomicUsize>,
        drop_count: Arc<std::sync::atomic::AtomicUsize>,
        simulate_blocking_window: bool,
    }

    impl Drop for CountingSession {
        fn drop(&mut self) {
            self.drop_count.fetch_add(1, Ordering::SeqCst);
        }
    }

    impl AudioLoopbackSession for CountingSession {
        fn sample_rate(&self) -> u32 {
            48_000
        }

        fn capture_window_with_action(
            &mut self,
            duration_ms: u64,
            _pre_action_delay_ms: u64,
            cancel_flag: Option<&AtomicBool>,
            on_stream_ready: &mut (dyn FnMut() -> Result<(), PlatformError> + Send),
        ) -> Result<(Vec<f32>, u32), PlatformError> {
            if cancel_flag.is_some_and(|flag| flag.load(Ordering::Acquire)) {
                return Err(PlatformError::AudioLoopback("自动采音已取消".to_string()));
            }
            self.window_count.fetch_add(1, Ordering::SeqCst);
            on_stream_ready()?;

            if self.simulate_blocking_window {
                let deadline = Instant::now() + Duration::from_millis(duration_ms);
                while Instant::now() < deadline {
                    if cancel_flag.is_some_and(|flag| flag.load(Ordering::Acquire)) {
                        return Err(PlatformError::AudioLoopback("自动采音已取消".to_string()));
                    }
                    thread::sleep(Duration::from_millis(5));
                }
            }

            let sr = 48_000u32;
            let len = ((sr as u64 * duration_ms) / 1000) as usize;
            Ok((vec![0.0f32; len], sr))
        }
    }

    impl AudioLoopbackSource for SessionCountingMockAudio {
        fn list_output_devices(
            &self,
        ) -> Result<Vec<crate::driver::AudioDeviceInfo>, PlatformError> {
            Ok(Vec::new())
        }

        fn capture_mono_pcm(
            &self,
            _device_id: Option<&str>,
            _duration_ms: u64,
        ) -> Result<(Vec<f32>, u32), PlatformError> {
            panic!(
                "sampler must reuse open_loopback_session instead of single-shot capture_mono_pcm"
            );
        }

        fn open_loopback_session<'a>(
            &'a self,
            _device_id: Option<&str>,
        ) -> Result<Box<dyn AudioLoopbackSession + 'a>, PlatformError> {
            self.open_count.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(CountingSession {
                window_count: Arc::clone(&self.window_count),
                drop_count: Arc::clone(&self.drop_count),
                simulate_blocking_window: self.simulate_blocking_window,
            }))
        }
    }

    #[test]
    fn test_auto_sampler_reuses_single_loopback_session_for_15_keys() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "skyduet_single_session_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);

        let keys_15 = crate::config::preset_standard_right_hand();

        // 1. Known-sustain 15-key run: strictly 1 session opened, 15 capture windows, 1 Drop teardown
        let open_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let window_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let drop_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let audio = SessionCountingMockAudio {
            open_count: Arc::clone(&open_count),
            window_count: Arc::clone(&window_count),
            drop_count: Arc::clone(&drop_count),
            simulate_blocking_window: false,
        };
        let driver = SafeKeyGuard::new(CountingKeyDriver::new());
        let res = run_auto_sampler_with_options(
            "piano_standard",
            &keys_15,
            &driver,
            &audio,
            None,
            &tmp_dir,
            true,
            AutoSamplerOptions {
                known_supports_sustain: Some(false),
                detect_pitch: false,
                cancel_flag: None,
            },
            |_| {},
        )
        .expect("15-key single-session sampling succeeds");
        assert_eq!(res.key_count, 15);
        assert_eq!(
            open_count.load(Ordering::SeqCst),
            1,
            "15-key sampling must open strictly 1 loopback session"
        );
        assert_eq!(window_count.load(Ordering::SeqCst), 15);
        assert_eq!(
            drop_count.load(Ordering::SeqCst),
            1,
            "loopback session must be dropped cleanly on completion"
        );

        // 2. Unknown-sustain A/B probe 15-key run: still strictly 1 session across 2 probe + 15 key windows
        let open_ab = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let win_ab = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let drop_ab = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let audio_ab = SessionCountingMockAudio {
            open_count: Arc::clone(&open_ab),
            window_count: Arc::clone(&win_ab),
            drop_count: Arc::clone(&drop_ab),
            simulate_blocking_window: false,
        };
        let _ = run_auto_sampler_with_options(
            "custom_ab_15",
            &keys_15,
            &driver,
            &audio_ab,
            None,
            &tmp_dir,
            true,
            AutoSamplerOptions {
                known_supports_sustain: None,
                detect_pitch: false,
                cancel_flag: None,
            },
            |_| {},
        )
        .expect("15-key A/B probe single-session sampling succeeds");
        assert_eq!(open_ab.load(Ordering::SeqCst), 1);
        assert_eq!(win_ab.load(Ordering::SeqCst), 17);
        assert_eq!(drop_ab.load(Ordering::SeqCst), 1);

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_auto_sampler_cancels_inside_active_window_promptly_and_drops_session() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "skyduet_mid_window_cancel_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);

        let keys_15 = crate::config::preset_standard_right_hand();
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let open_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let window_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let drop_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let audio = SessionCountingMockAudio {
            open_count: Arc::clone(&open_count),
            window_count: Arc::clone(&window_count),
            drop_count: Arc::clone(&drop_count),
            simulate_blocking_window: true,
        };
        let counting_driver = CountingKeyDriver::new();
        let guard = SafeKeyGuard::new(counting_driver.clone());

        let cancel_trigger = Arc::clone(&cancel_flag);
        let trigger_thread = thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            cancel_trigger.store(true, Ordering::SeqCst);
        });

        let started = Instant::now();
        let err = run_auto_sampler_with_options(
            "piano_standard",
            &keys_15,
            &guard,
            &audio,
            None,
            &tmp_dir,
            false,
            AutoSamplerOptions {
                known_supports_sustain: Some(false),
                detect_pitch: false,
                cancel_flag: Some(Arc::clone(&cancel_flag)),
            },
            |_| {},
        )
        .expect_err("mid-window cancel must abort sampling");
        let elapsed = started.elapsed();
        let _ = trigger_thread.join();

        assert!(err.to_string().contains("取消"));
        assert!(
            elapsed < Duration::from_millis(450),
            "cancellation inside a 1500ms capture window must exit promptly, took {:?}",
            elapsed
        );
        assert_eq!(open_count.load(Ordering::SeqCst), 1);
        assert_eq!(window_count.load(Ordering::SeqCst), 1);
        assert_eq!(
            drop_count.load(Ordering::SeqCst),
            1,
            "session must be dropped cleanly on cancellation"
        );
        assert_eq!(guard.pressed_count(), 0);
        assert!(
            counting_driver.total_releases() >= counting_driver.total_presses(),
            "every pressed key must be released at least once on cancellation"
        );
        assert!(!tmp_dir
            .join("piano_standard")
            .join("manifest.json")
            .exists());

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_valley_onset_trimming_strips_prekey_bleed_and_preserves_clean_onset() {
        let sr = 48_000u32;
        let ms = |m: usize| (sr as usize * m) / 1000;

        // 1. Pre-press bleed before expected_onset_ms=60ms, valley at 65ms, real onset at 95ms (peak 0.50 -> -6.0 dBFS)
        let mut with_bleed = vec![0.0f32; ms(1_500)];
        for (i, slot) in with_bleed[..ms(55)].iter_mut().enumerate() {
            let t = i as f32 / sr as f32;
            *slot = 0.30 * (-t * 40.0).exp() * (2.0 * std::f32::consts::PI * 261.63 * t).sin();
        }
        for (i, slot) in with_bleed[ms(95)..].iter_mut().enumerate() {
            let t = i as f32 / sr as f32;
            *slot = 0.50 * (-t * 1.5).exp() * (2.0 * std::f32::consts::PI * 440.0 * t).sin();
        }
        let (pcm_bleed, prof_bleed) =
            trim_and_normalize_sample_with_profile(&with_bleed, sr, 1, 60);
        // Should trim away the ~92ms bleed prefix -> remaining ~1408ms (~67,584 samples)
        assert!(
            pcm_bleed.len() <= ms(1_430) && pcm_bleed.len() >= ms(1_380),
            "expected ~1408ms after stripping 95ms pre-key bleed, got {} samples",
            pcm_bleed.len()
        );
        // Peak recorded BEFORE normalization must reflect the true 0.50 (-6.0 dBFS) real onset
        assert!(
            (prof_bleed.raw_peak_db - (-6.0)).abs() < 0.4,
            "expected rawPeakDb ~ -6.0 dBFS, got {}",
            prof_bleed.raw_peak_db
        );

        // 2. Long (>1.35s) recording with 240ms previous-key bleed in auto mode (expected_onset_ms=0)
        let mut long_bleed = vec![0.0f32; ms(1_600)];
        for (i, slot) in long_bleed[..ms(200)].iter_mut().enumerate() {
            let t = i as f32 / sr as f32;
            *slot = 0.35 * (-t * 16.0).exp() * (2.0 * std::f32::consts::PI * 330.0 * t).sin();
        }
        for (i, slot) in long_bleed[ms(260)..].iter_mut().enumerate() {
            let t = i as f32 / sr as f32;
            *slot = 0.80 * (-t * 1.2).exp() * (2.0 * std::f32::consts::PI * 523.25 * t).sin();
        }
        let (pcm_long, prof_long) = trim_and_normalize_sample_with_profile(&long_bleed, sr, 2, 0);
        assert!(
            pcm_long.len() <= ms(1_360) && pcm_long.len() >= ms(1_310),
            "expected ~1340ms after stripping 260ms long-sample bleed, got {} samples",
            pcm_long.len()
        );
        assert!(
            (prof_long.raw_peak_db - (-1.9)).abs() < 0.4,
            "expected rawPeakDb ~ -1.9 dBFS, got {}",
            prof_long.raw_peak_db
        );

        // 3. Clean zero-bleed onset starting at t=0 must NOT be over-trimmed
        let mut clean = vec![0.0f32; ms(1_500)];
        for (i, slot) in clean.iter_mut().enumerate() {
            let t = i as f32 / sr as f32;
            *slot = 0.25 * (-t * 2.5).exp() * (2.0 * std::f32::consts::PI * 440.0 * t).sin();
        }
        let (pcm_clean, prof_clean) = trim_and_normalize_sample_with_profile(&clean, sr, 0, 0);
        assert!(
            pcm_clean.len() >= ms(1_490),
            "clean zero-bleed onset must keep full ~1500ms length, got {} samples",
            pcm_clean.len()
        );
        assert!(
            (prof_clean.raw_peak_db - (-12.0)).abs() < 0.4,
            "expected rawPeakDb ~ -12.0 dBFS, got {}",
            prof_clean.raw_peak_db
        );

        // 4. Short drum attack (75..120ms) + decay dip (125ms) + cavity resonance bump (160ms, >=25% peak)
        //    must NEVER be mis-trimmed past its true 75ms attack peak.
        let mut short_drum_cavity = vec![0.0f32; ms(1_500)];
        for (i, slot) in short_drum_cavity[ms(75)..ms(120)].iter_mut().enumerate() {
            let t = i as f32 / sr as f32;
            *slot = 0.80 * (-t * 60.0).exp() * (2.0 * std::f32::consts::PI * 180.0 * t).sin();
        }
        // Cavity resonance bump at 150..210ms (~35% of main peak, after a deep dip at 125ms)
        for (i, slot) in short_drum_cavity[ms(150)..ms(210)].iter_mut().enumerate() {
            let t = i as f32 / sr as f32;
            let env_bump = (std::f32::consts::PI * t / 0.06).sin().max(0.0);
            *slot = 0.28 * env_bump * (2.0 * std::f32::consts::PI * 120.0 * t).sin();
        }
        let expected_drum_peak_db = round_1dp(linear_to_dbfs(
            short_drum_cavity[ms(75)..ms(120)]
                .iter()
                .fold(0.0f32, |acc, &x| acc.max(x.abs())),
        ));
        let (pcm_drum_cavity, prof_drum_cavity) =
            trim_and_normalize_sample_with_profile(&short_drum_cavity, sr, 0, 60);
        // Should start around 72ms -> remaining ~1428ms (if mis-trimmed at 125ms dip, len would be <= 1360ms)
        assert!(
            pcm_drum_cavity.len() >= ms(1_410) && pcm_drum_cavity.len() <= ms(1_440),
            "short drum attack with post-decay cavity resonance must not be mis-trimmed, got {} samples",
            pcm_drum_cavity.len()
        );
        assert!(
            (prof_drum_cavity.raw_peak_db - expected_drum_peak_db).abs() < 0.2,
            "expected main drum attack rawPeakDb ~ {} dBFS (not cavity bump), got {}",
            expected_drum_peak_db,
            prof_drum_cavity.raw_peak_db
        );

        // 5. Pre-key bleed extending past expected_onset_ms-15ms (0..55ms), valley at 60ms,
        //    short drum at 75..120ms, followed by complete silence 120..1500ms:
        //    valley must land at ~60ms (NOT post-drum silence) so 45..55ms bleed is stripped.
        let mut bleed_then_short_drum = vec![0.0f32; ms(1_500)];
        for (i, slot) in bleed_then_short_drum[..ms(55)].iter_mut().enumerate() {
            let t = i as f32 / sr as f32;
            *slot = 0.35 * (-t * 15.0).exp() * (2.0 * std::f32::consts::PI * 220.0 * t).sin();
        }
        for (i, slot) in bleed_then_short_drum[ms(75)..ms(120)]
            .iter_mut()
            .enumerate()
        {
            let t = i as f32 / sr as f32;
            *slot = 0.70 * (-t * 50.0).exp() * (2.0 * std::f32::consts::PI * 160.0 * t).sin();
        }
        let expected_short_bleed_peak_db = round_1dp(linear_to_dbfs(
            bleed_then_short_drum[ms(75)..ms(120)]
                .iter()
                .fold(0.0f32, |acc, &x| acc.max(x.abs())),
        ));
        let (pcm_short_bleed, prof_short_bleed) =
            trim_and_normalize_sample_with_profile(&bleed_then_short_drum, sr, 3, 60);
        // Should trim past the 60ms valley -> start around 72ms -> remaining ~1428ms
        // (if fallback to 45ms occurred, len would be ~1455ms and include 45..55ms bleed)
        assert!(
            pcm_short_bleed.len() <= ms(1_438) && pcm_short_bleed.len() >= ms(1_410),
            "bleed extending past 45ms before a short drum + silence must be stripped, got {} samples",
            pcm_short_bleed.len()
        );
        assert!(
            (prof_short_bleed.raw_peak_db - expected_short_bleed_peak_db).abs() < 0.2,
            "expected short drum rawPeakDb ~ {} dBFS, got {}",
            expected_short_bleed_peak_db,
            prof_short_bleed.raw_peak_db
        );

        // 5b. Loud decaying pre-key bleed louder than the new quiet short drum at 45ms boundary
        let mut loud_bleed_quiet_drum = vec![0.0f32; ms(1_500)];
        for (i, slot) in loud_bleed_quiet_drum[..ms(55)].iter_mut().enumerate() {
            let t = i as f32 / sr as f32;
            *slot = 0.80 * (-t * 15.0).exp() * (2.0 * std::f32::consts::PI * 220.0 * t).sin();
        }
        for (i, slot) in loud_bleed_quiet_drum[ms(75)..ms(120)]
            .iter_mut()
            .enumerate()
        {
            let t = i as f32 / sr as f32;
            *slot = 0.35 * (-t * 30.0).exp() * (2.0 * std::f32::consts::PI * 260.0 * t).sin();
        }
        let expected_quiet_drum_peak_db = round_1dp(linear_to_dbfs(
            loud_bleed_quiet_drum[ms(75)..ms(120)]
                .iter()
                .fold(0.0f32, |acc, &x| acc.max(x.abs())),
        ));
        let (pcm_loud_bleed, prof_loud_bleed) =
            trim_and_normalize_sample_with_profile(&loud_bleed_quiet_drum, sr, 7, 60);
        assert!(
            pcm_loud_bleed.len() <= ms(1_438) && pcm_loud_bleed.len() >= ms(1_410),
            "loud bleed entering 45ms boundary before quieter drum must be stripped, got {} samples",
            pcm_loud_bleed.len()
        );
        assert!(
            (prof_loud_bleed.raw_peak_db - expected_quiet_drum_peak_db).abs() < 0.2,
            "expected quieter drum rawPeakDb ~ {} dBFS (not louder bleed), got {}",
            expected_quiet_drum_peak_db,
            prof_loud_bleed.raw_peak_db
        );

        // 6. Auto mode (expected_onset_ms=0, >1.35s) fast-decay pluck at t=0 + reverb bump at 200ms
        //    must NOT trim away the true attack at t=0.
        let mut fast_pluck_reverb = vec![0.0f32; ms(1_600)];
        for (i, slot) in fast_pluck_reverb[..ms(80)].iter_mut().enumerate() {
            let t = i as f32 / sr as f32;
            *slot = 0.80 * (-t * 55.0).exp() * (2.0 * std::f32::consts::PI * 523.25 * t).sin();
        }
        for (i, slot) in fast_pluck_reverb[ms(180)..ms(260)].iter_mut().enumerate() {
            let t = i as f32 / sr as f32;
            let env_bump = (std::f32::consts::PI * t / 0.08).sin().max(0.0);
            *slot = 0.28 * env_bump * (2.0 * std::f32::consts::PI * 523.25 * t).sin();
        }
        let expected_pluck_peak_db = round_1dp(linear_to_dbfs(
            fast_pluck_reverb[..ms(80)]
                .iter()
                .fold(0.0f32, |acc, &x| acc.max(x.abs())),
        ));
        let (pcm_pluck, prof_pluck) =
            trim_and_normalize_sample_with_profile(&fast_pluck_reverb, sr, 4, 0);
        assert!(
            pcm_pluck.len() >= ms(1_590),
            "fast-decay pluck at t=0 with reverb bump must keep full ~1600ms, got {} samples",
            pcm_pluck.len()
        );
        assert!(
            (prof_pluck.raw_peak_db - expected_pluck_peak_db).abs() < 0.2,
            "expected fast pluck rawPeakDb ~ {} dBFS, got {}",
            expected_pluck_peak_db,
            prof_pluck.raw_peak_db
        );

        // 7. sustain_mid_dip_db length guard: strictly None when trimmed < 600ms, Some when >= 600ms
        let short_500ms: Vec<f32> = (0..ms(500))
            .map(|i| 0.50 * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / sr as f32).sin())
            .collect();
        let (_, prof_500) = trim_and_normalize_sample_with_profile(&short_500ms, sr, 5, 0);
        assert!(
            prof_500.sustain_mid_dip_db.is_none(),
            "500ms clip must yield sustain_mid_dip_db=None, got {:?}",
            prof_500.sustain_mid_dip_db
        );

        let long_700ms: Vec<f32> = (0..ms(700))
            .map(|i| 0.50 * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / sr as f32).sin())
            .collect();
        let (_, prof_700) = trim_and_normalize_sample_with_profile(&long_700ms, sr, 6, 0);
        assert!(
            prof_700.sustain_mid_dip_db.is_some(),
            "700ms sustained clip must compute sustain_mid_dip_db=Some(...)"
        );
    }

    #[test]
    fn test_manifest_acoustic_profile_atomic_write_legacy_compat_and_inv3_guard() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "skyduet_acoustic_manifest_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);

        // 1. Legacy manifest.json without acousticProfile deserializes cleanly (NG-6)
        let legacy_json = r#"{
            "instrumentId": "piano_standard",
            "keyCount": 15,
            "detectedKeyName": "C",
            "detectedOctave": 4,
            "detectedSupportsSustain": false,
            "sampleRate": 48000,
            "sampleDir": "samples/piano_standard",
            "sampleFiles": ["key_00.wav"],
            "totalBytes": 12345
        }"#;
        let legacy_parsed: AutoSampleResult =
            serde_json::from_str(legacy_json).expect("legacy manifest.json must deserialize");
        assert!(legacy_parsed.acoustic_profile.is_none());

        // 2. Variable-amplitude mock audio produces accurate per-key rawPeakDb + median referencePeakDb
        //    AND strictly preserves known_supports_sustain=Some(false) (INV-3)
        struct VariableGainMockAudio {
            amps: Vec<f32>,
            idx: std::sync::atomic::AtomicUsize,
        }
        impl AudioLoopbackSource for VariableGainMockAudio {
            fn list_output_devices(
                &self,
            ) -> Result<Vec<crate::driver::AudioDeviceInfo>, PlatformError> {
                Ok(Vec::new())
            }
            fn capture_mono_pcm(
                &self,
                _device_id: Option<&str>,
                duration_ms: u64,
            ) -> Result<(Vec<f32>, u32), PlatformError> {
                let k = self.idx.fetch_add(1, Ordering::SeqCst);
                let amp = self.amps[k % self.amps.len()];
                let sr = 48_000u32;
                let len = ((sr as u64 * duration_ms) / 1000) as usize;
                // Flat sustained tone that would fool a naive sustain detector if INV-3 were violated
                let pcm: Vec<f32> = (0..len)
                    .map(|i| {
                        amp * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / sr as f32).sin()
                    })
                    .collect();
                Ok((pcm, sr))
            }
        }

        let audio = VariableGainMockAudio {
            // Amplitudes: 0.50 (-6dB), 0.25 (-12dB), 0.125 (-18dB), ...
            amps: vec![0.50, 0.25, 0.125, 0.25, 0.25, 0.25, 0.25, 0.25],
            idx: std::sync::atomic::AtomicUsize::new(0),
        };
        let keys_8 = preset_8key_default();
        let driver = SafeKeyGuard::new(CountingKeyDriver::new());
        let res = run_auto_sampler_with_options(
            "piano_standard",
            &keys_8,
            &driver,
            &audio,
            None,
            &tmp_dir,
            true,
            AutoSamplerOptions {
                known_supports_sustain: Some(false),
                detect_pitch: false,
                cancel_flag: None,
            },
            |_| {},
        )
        .expect("sampling with acoustic profile succeeds");

        // INV-3: flat sustained waveform must NOT override fixed known_supports_sustain=Some(false)
        assert!(!res.detected_supports_sustain);
        let profile = res
            .acoustic_profile
            .as_ref()
            .expect("acoustic_profile must be populated");
        assert_eq!(profile.keys.len(), 8);
        assert!((profile.reference_peak_db - (-12.0)).abs() < 0.4);
        assert!((profile.keys[0].raw_peak_db - (-6.0)).abs() < 0.4);
        assert!((profile.keys[2].raw_peak_db - (-18.1)).abs() < 0.4);

        // Verify manifest.json written atomically with zero leftover .tmp files and round-trips cleanly
        let manifest_path = tmp_dir.join("piano_standard").join("manifest.json");
        let parsed: AutoSampleResult =
            serde_json::from_str(&fs::read_to_string(&manifest_path).unwrap())
                .expect("manifest.json must parse");
        assert_eq!(parsed.acoustic_profile, res.acoustic_profile);
        let stray_tmps: Vec<_> = fs::read_dir(tmp_dir.join("piano_standard"))
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("tmp"))
            .collect();
        assert!(stray_tmps.is_empty());

        let _ = fs::remove_dir_all(&tmp_dir);
    }
}
