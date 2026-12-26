use crate::driver::{AudioLoopbackSource, KeyOutputDriver, PlatformError, SafeKeyGuard};
use serde::{Deserialize, Serialize};
use skyduet_core::dsp::{detect_pitch_yin, detect_pitch_yin_robust, detect_sustain_capability};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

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

/// One-click high-fidelity Auto-Sampler with live per-key progress callback:
/// 1. Starts audio loopback first, delays 60ms then triggers Key 0 for 1.5s to measure
///    base pitch/octave and sustain capability without missing the attack transient.
/// 2. Steps through all 15 (or 8) keys, recording 1500ms for non-sustain instruments
///    (or 1100ms held + 350ms release tail for sustain instruments) at native WASAPI
///    sample rate (e.g. 44.1kHz / 48kHz — zero destructive 22.05kHz downsampling!),
///    applies a 60ms smooth exponential tail fade, and writes 16-bit PCM WAV + `manifest.json`.
#[allow(clippy::too_many_arguments)]
pub fn run_auto_sampler_with_progress<D, A, F>(
    instrument_id: &str,
    key_labels: &[String],
    driver: &SafeKeyGuard<D>,
    audio: &A,
    device_id: Option<&str>,
    samples_root: &Path,
    fast_test_mode: bool,
    mut on_progress: F,
) -> Result<AutoSampleResult, PlatformError>
where
    D: KeyOutputDriver,
    A: AudioLoopbackSource + ?Sized,
    F: FnMut(SamplerProgressEvent),
{
    let inst_dir = samples_root.join(instrument_id);
    fs::create_dir_all(&inst_dir)?;

    let key_count = key_labels.len() as u8;
    let first_key = key_labels
        .first()
        .ok_or_else(|| PlatformError::KeyOutput("empty key list".to_string()))?;

    let pre_delay_ms = if fast_test_mode { 0 } else { 60 };

    // Step 1: Probe sustain & base octave on Key 0 (start stream before key press)
    on_progress(SamplerProgressEvent {
        instrument_id: instrument_id.to_string(),
        current_key: 0,
        total_keys: key_count,
        phase: "probing".to_string(),
        message: "正在探测基准八度与延音特性...".to_string(),
    });

    let probe_res = audio.capture_mono_pcm_with_action(device_id, 1_500, pre_delay_ms, &mut || {
        driver.press(first_key)
    });
    let _ = driver.release(first_key);
    let (probe_pcm, probe_sr) = probe_res?;

    if !fast_test_mode {
        thread::sleep(Duration::from_millis(250));
    }

    let pitch = detect_pitch_yin_robust(&probe_pcm, probe_sr)
        .ok()
        .or_else(|| detect_pitch_yin(&probe_pcm, probe_sr));
    let sustain = detect_sustain_capability(&probe_pcm, probe_sr);
    let supports_sustain = sustain
        .as_ref()
        .map(|s| s.supports_sustain)
        .unwrap_or(false);

    // Step 2: Capture every key at native sample rate with attack-safe pre-roll
    let mut sample_files = Vec::with_capacity(key_labels.len());
    let mut total_bytes = 0u64;
    let mut recorded_sr = probe_sr;

    for (idx, label) in key_labels.iter().enumerate() {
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
            audio,
            device_id,
            pre_delay_ms,
            fast_test_mode,
        )?;
        recorded_sr = sr;

        let processed = trim_and_normalize_sample_native(&raw_pcm, sr);
        let filename = format!("key_{:02}.wav", idx);
        let file_path: PathBuf = inst_dir.join(&filename);
        write_wav_16bit(&file_path, sr, &processed)?;
        total_bytes += fs::metadata(&file_path)?.len();
        sample_files.push(filename);

        if !fast_test_mode {
            thread::sleep(Duration::from_millis(220));
        }
    }

    on_progress(SamplerProgressEvent {
        instrument_id: instrument_id.to_string(),
        current_key: key_count,
        total_keys: key_count,
        phase: "done".to_string(),
        message: format!("采音完成（{} 键 · {}Hz）", key_count, recorded_sr),
    });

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
    };

    let manifest_path = inst_dir.join("manifest.json");
    let json = serde_json::to_string_pretty(&result)
        .map_err(|e| PlatformError::AudioLoopback(e.to_string()))?;
    fs::write(manifest_path, json)?;

    Ok(result)
}

fn capture_single_key<D: KeyOutputDriver, A: AudioLoopbackSource + ?Sized>(
    label: &str,
    supports_sustain: bool,
    driver: &SafeKeyGuard<D>,
    audio: &A,
    device_id: Option<&str>,
    pre_delay_ms: u64,
    fast_test_mode: bool,
) -> Result<(Vec<f32>, u32), PlatformError> {
    // Non-sustain: 1500ms natural decay window; sustain: 1100ms held + 350ms release tail = 1450ms
    let capture_ms = if supports_sustain { 1_450 } else { 1_500 };

    if fast_test_mode {
        let cap_res =
            audio.capture_mono_pcm_with_action(device_id, capture_ms, pre_delay_ms, &mut || {
                driver.press(label)
            });
        let _ = driver.release(label);
        return cap_res;
    }

    let hold_ms = if supports_sustain { 1_100 } else { 55 };
    let (tx, rx) = mpsc::channel::<()>();

    thread::scope(|s| {
        let release_handle = s.spawn(move || {
            if rx.recv().is_ok() {
                thread::sleep(Duration::from_millis(hold_ms));
                let _ = driver.release(label);
            }
        });

        let cap_res =
            audio.capture_mono_pcm_with_action(device_id, capture_ms, pre_delay_ms, &mut || {
                driver.press(label)?;
                let _ = tx.send(());
                Ok(())
            });

        // Drop tx so the release thread never blocks if press was never invoked
        drop(tx);
        let _ = release_handle.join();
        let _ = driver.release(label);
        cap_res
    })
}

/// Trims leading silence (3ms pre-roll), applies a 60ms smooth exponential tail fade-out,
/// peak-normalizes to -1.5 dBFS, and keeps the native sample rate intact (no downsampling).
pub fn trim_and_normalize_sample_native(raw: &[f32], sr: u32) -> Vec<i16> {
    if raw.is_empty() {
        return Vec::new();
    }
    let peak = raw.iter().fold(0.0f32, |acc, &x| acc.max(x.abs()));
    let thresh = (peak * 0.05).max(1e-4);

    // Trim leading silence with 3ms pre-roll
    let pre_roll = ((sr as usize) * 3) / 1000;
    let first_active = raw
        .iter()
        .position(|&x| x.abs() >= thresh)
        .unwrap_or(0)
        .saturating_sub(pre_roll);
    let mut trimmed = raw[first_active..].to_vec();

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
    let norm = if peak > 1e-5 { 0.85 / peak } else { 1.0 };
    trimmed
        .into_iter()
        .map(|s| ((s * norm).clamp(-1.0, 1.0) * 32767.0) as i16)
        .collect()
}

fn write_wav_16bit(path: &Path, sr: u32, pcm: &[i16]) -> std::io::Result<()> {
    let mut f = File::create(path)?;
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
}
