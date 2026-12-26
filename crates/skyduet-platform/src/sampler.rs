use crate::driver::{AudioLoopbackSource, KeyOutputDriver, PlatformError, SafeKeyGuard};
use serde::{Deserialize, Serialize};
use skyduet_core::dsp::{detect_pitch_yin, detect_sustain_capability};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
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
    pub sample_dir: String,
    pub sample_files: Vec<String>,
    pub total_bytes: u64,
}

/// One-click Auto-Sampler:
/// 1. Triggers key 0 for 1.5s to measure pitch/octave + sustain capability.
/// 2. Steps through all 15 (or 8) keys, records WASAPI loopback, trims leading silence,
///    applies a 20ms tail fade, downsamples to crisp 22.05kHz 16-bit mono WAV (~40KB/key),
///    and writes `user_samples/<instrument_id>/key_XX.wav` + `manifest.json`.
pub fn run_auto_sampler<D: KeyOutputDriver, A: AudioLoopbackSource + ?Sized>(
    instrument_id: &str,
    key_labels: &[String],
    driver: &SafeKeyGuard<D>,
    audio: &A,
    device_id: Option<&str>,
    samples_root: &Path,
    fast_test_mode: bool,
) -> Result<AutoSampleResult, PlatformError> {
    let inst_dir = samples_root.join(instrument_id);
    fs::create_dir_all(&inst_dir)?;

    let key_count = key_labels.len() as u8;
    let first_key = key_labels
        .first()
        .ok_or_else(|| PlatformError::KeyOutput("empty key list".to_string()))?;

    // Step 1: Probe sustain & base octave on Key 0
    driver.press(first_key)?;
    let (probe_pcm, probe_sr) = audio.capture_mono_pcm(device_id, 1_500)?;
    driver.release(first_key)?;
    if !fast_test_mode {
        thread::sleep(Duration::from_millis(250));
    }

    let pitch = detect_pitch_yin(&probe_pcm, probe_sr);
    let sustain = detect_sustain_capability(&probe_pcm, probe_sr);

    // Step 2: Capture every key cleanly
    let mut sample_files = Vec::with_capacity(key_labels.len());
    let mut total_bytes = 0u64;

    for (idx, label) in key_labels.iter().enumerate() {
        driver.press(label)?;
        if !fast_test_mode {
            thread::sleep(Duration::from_millis(45));
        }
        let capture_ms = if sustain
            .as_ref()
            .map(|s| s.supports_sustain)
            .unwrap_or(false)
        {
            1_100
        } else {
            900
        };
        let (raw_pcm, sr) = audio.capture_mono_pcm(device_id, capture_ms)?;
        driver.release(label)?;

        let processed = trim_and_normalize_sample(&raw_pcm, sr, 22_050);
        let filename = format!("key_{:02}.wav", idx);
        let file_path: PathBuf = inst_dir.join(&filename);
        write_wav_16bit(&file_path, 22_050, &processed)?;
        total_bytes += fs::metadata(&file_path)?.len();
        sample_files.push(filename);

        if !fast_test_mode {
            thread::sleep(Duration::from_millis(220));
        }
    }

    let result = AutoSampleResult {
        instrument_id: instrument_id.to_string(),
        key_count,
        detected_key_name: pitch.as_ref().map(|p| p.key_name.to_string()),
        detected_octave: pitch.as_ref().map(|p| p.octave),
        detected_supports_sustain: sustain.map(|s| s.supports_sustain).unwrap_or(false),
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

fn trim_and_normalize_sample(raw: &[f32], src_sr: u32, dst_sr: u32) -> Vec<i16> {
    if raw.is_empty() {
        return Vec::new();
    }
    let peak = raw.iter().fold(0.0f32, |acc, &x| acc.max(x.abs()));
    let thresh = (peak * 0.05).max(1e-4);

    // Trim leading silence with 3ms pre-roll
    let pre_roll = ((src_sr as usize) * 3) / 1000;
    let first_active = raw
        .iter()
        .position(|&x| x.abs() >= thresh)
        .unwrap_or(0)
        .saturating_sub(pre_roll);
    let trimmed = &raw[first_active..];

    // Linear resample to compact 22.05kHz
    let ratio = (src_sr as f64) / (dst_sr as f64);
    let out_len = ((trimmed.len() as f64) / ratio).floor() as usize;
    let mut resampled = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = (i as f64) * ratio;
        let idx = pos.floor() as usize;
        let frac = (pos - (idx as f64)) as f32;
        let s0 = trimmed.get(idx).copied().unwrap_or(0.0);
        let s1 = trimmed.get(idx + 1).copied().unwrap_or(s0);
        resampled.push(s0 + (s1 - s0) * frac);
    }

    // Apply 20ms tail fade-out to avoid click
    let fade_len = (((dst_sr as usize) * 20) / 1000).min(resampled.len());
    let start_fade = resampled.len().saturating_sub(fade_len);
    for (i, sample) in resampled[start_fade..].iter_mut().enumerate() {
        let gain = 1.0 - ((i as f32) / (fade_len.max(1) as f32));
        *sample *= gain;
    }

    // Peak normalize to -1.5 dBFS
    let norm = if peak > 1e-5 { 0.85 / peak } else { 1.0 };
    resampled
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
