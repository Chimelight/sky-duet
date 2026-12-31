use crate::model::KEY_NAMES;
use serde::{Deserialize, Serialize};
use std::f64::consts::PI;
use thiserror::Error;

#[derive(Debug, Clone, PartialEq)]
pub struct PitchDetection {
    pub f0_hz: f64,
    pub confidence: f64,
    pub midi: u8,
    pub key_index: u8,
    pub key_name: &'static str,
    pub octave: i32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalibrationSignalCheck {
    pub peak: f32,
    pub rms: f32,
    pub is_silent: bool,
}

#[derive(Debug, Clone, PartialEq, Error)]
pub enum CalibrationError {
    #[error(
        "未检测到游戏音频（峰值 {peak:.5}，RMS {rms:.5}），请确认游戏未静音且选择了正确的输出设备"
    )]
    SilentAudio { peak: f32, rms: f32 },
    #[error("环境噪音过大或未识别到稳定基频（峰值 {peak:.4}，RMS {rms:.4}，最高置信度 {best_confidence:.2}），请重按 1 号键或手动选择当前场景调性")]
    TooNoisyOrUnstable {
        peak: f32,
        rms: f32,
        best_confidence: f64,
    },
}

/// Evaluates peak & RMS energy of a captured mono PCM buffer to detect silent loopback output.
pub fn analyze_signal_level(pcm: &[f32]) -> CalibrationSignalCheck {
    if pcm.is_empty() {
        return CalibrationSignalCheck {
            peak: 0.0,
            rms: 0.0,
            is_silent: true,
        };
    }
    let mut peak = 0.0f32;
    let mut sum_sq = 0.0f64;
    for &s in pcm {
        let a = if s.is_finite() { s.abs() } else { 0.0 };
        if a > peak {
            peak = a;
        }
        sum_sq += (a as f64) * (a as f64);
    }
    let rms_val = (sum_sq / (pcm.len() as f64)).sqrt() as f32;
    CalibrationSignalCheck {
        peak,
        rms: rms_val,
        is_silent: peak < 0.002,
    }
}

/// Converts MIDI pitch number to equal-temperament frequency (A4 = 440Hz, MIDI 69).
pub fn midi_to_freq(midi: u8) -> f64 {
    440.0 * 2.0_f64.powf((midi as f64 - 69.0) / 12.0)
}

const YIN_MIN_RMS: f64 = 0.001;
const YIN_MIN_CONFIDENCE: f64 = 0.65;

/// YIN fundamental frequency estimator for WASAPI Scene Key & Auto-Sampler calibration.
/// Detects frequencies in [60Hz, 1200Hz] (covers B1/C2 ~ D6, suited for mid-range 15-key
/// melodic instruments; intentionally keeps a 60Hz floor to reject 50Hz mains hum, so
/// Contrabass low register C1..Bb1 and percussion are outside calibration scope).
/// Short-circuits immediately on silent / low-RMS buffers and rejects noisy/aperiodic
/// signals whose periodicity confidence falls below `YIN_MIN_CONFIDENCE`.
pub fn detect_pitch_yin(samples: &[f32], sample_rate: u32) -> Option<PitchDetection> {
    if sample_rate == 0 || samples.len() < 1024 {
        return None;
    }
    let level = analyze_signal_level(samples);
    if level.is_silent || (level.rms as f64) < YIN_MIN_RMS {
        return None;
    }
    let sr = sample_rate as f64;
    let min_tau = ((sr / 1200.0).floor() as usize).max(2);
    let max_tau = ((sr / 60.0).ceil() as usize).min(samples.len() / 2);
    if max_tau <= min_tau {
        return None;
    }

    let window_len = samples.len() - max_tau;
    let mut diff = vec![0.0f64; max_tau + 1];
    for tau in 1..=max_tau {
        let mut sum = 0.0f64;
        for i in 0..window_len {
            let d = (samples[i] as f64) - (samples[i + tau] as f64);
            sum += d * d;
        }
        diff[tau] = sum;
    }

    // Cumulative mean normalized difference function (CMNDF)
    let mut cmndf = vec![1.0f64; max_tau + 1];
    let mut running_sum = 0.0f64;
    for tau in 1..=max_tau {
        running_sum += diff[tau];
        if running_sum > 1e-12 {
            cmndf[tau] = diff[tau] * (tau as f64) / running_sum;
        }
    }

    let threshold = 0.15;
    let mut best_tau = None;
    let mut tau = min_tau;
    while tau < max_tau {
        if cmndf[tau] < threshold {
            while tau + 1 < max_tau && cmndf[tau + 1] < cmndf[tau] {
                tau += 1;
            }
            best_tau = Some(tau);
            break;
        }
        tau += 1;
    }

    let tau_idx = match best_tau {
        Some(t) => t,
        None => {
            // Fallback to global minimum in [min_tau, max_tau]
            (min_tau..max_tau).min_by(|&a, &b| {
                cmndf[a]
                    .partial_cmp(&cmndf[b])
                    .unwrap_or(std::cmp::Ordering::Equal)
            })?
        }
    };

    let confidence = (1.0 - cmndf[tau_idx]).clamp(0.0, 1.0);
    if confidence < YIN_MIN_CONFIDENCE {
        return None;
    }

    // Parabolic interpolation around tau_idx for sub-sample precision
    let refined_tau = if tau_idx > 1 && tau_idx < max_tau {
        let s0 = cmndf[tau_idx - 1];
        let s1 = cmndf[tau_idx];
        let s2 = cmndf[tau_idx + 1];
        let denom = 2.0 * (2.0 * s1 - s2 - s0);
        if denom.abs() > 1e-12 {
            (tau_idx as f64) + (s2 - s0) / denom
        } else {
            tau_idx as f64
        }
    } else {
        tau_idx as f64
    };

    let f0_hz = sr / refined_tau;
    let midi_f = (69.0 + 12.0 * (f0_hz / 440.0).log2()).round();
    if !(12.0..=127.0).contains(&midi_f) {
        return None;
    }
    let midi = midi_f as u8;
    let key_index = midi % 12;
    let octave = (midi as i32 / 12) - 1;

    Some(PitchDetection {
        f0_hz,
        confidence,
        midi,
        key_index,
        key_name: KEY_NAMES[key_index as usize],
        octave,
    })
}

/// Robust multi-window YIN pitch estimator for live WASAPI scene key calibration.
///
/// 1. Checks signal energy first so silent output returns `CalibrationError::SilentAudio`.
/// 2. Locates the highest-energy 10ms frame (skipping leading silence / key-press delay)
///    and slices up to 3 overlapping ~120ms windows starting 20ms after the peak.
/// 3. Runs YIN on each window and votes by pitch class (`key_index`), rejecting pure
///    broadband noise or unstable pitch as `CalibrationError::TooNoisyOrUnstable`.
pub fn detect_pitch_yin_robust(
    pcm: &[f32],
    sample_rate: u32,
) -> Result<PitchDetection, CalibrationError> {
    let level = analyze_signal_level(pcm);
    if level.is_silent {
        return Err(CalibrationError::SilentAudio {
            peak: level.peak,
            rms: level.rms,
        });
    }
    if sample_rate == 0 || pcm.len() < 1024 {
        return Err(CalibrationError::TooNoisyOrUnstable {
            peak: level.peak,
            rms: level.rms,
            best_confidence: 0.0,
        });
    }

    let sr = sample_rate as usize;
    let win_len = ((sr * 120) / 1000).max(1024).min(pcm.len());
    let hop_len = ((sr * 40) / 1000).max(1);

    // Find highest-energy 10ms frame to skip leading silence and locate the note body.
    let energy_win = ((sr * 10) / 1000).max(64).min(pcm.len());
    let energy_hop = ((sr * 5) / 1000).max(32);
    let mut best_energy = -1.0f64;
    let mut peak_start = 0usize;
    let mut pos = 0usize;
    while pos + energy_win <= pcm.len() {
        let e = rms(&pcm[pos..pos + energy_win]);
        if e > best_energy {
            best_energy = e;
            peak_start = pos;
        }
        pos += energy_hop;
    }

    let max_start = pcm.len().saturating_sub(win_len);
    let post_peak_offset = (sr * 20) / 1000;
    let base_start = (peak_start + post_peak_offset).min(max_start);

    // Build up to 3 overlapping analysis window start indices.
    let mut starts = Vec::with_capacity(3);
    if max_start == 0 {
        starts.push(0);
    } else if base_start + 2 * hop_len <= max_start {
        starts.push(base_start);
        starts.push(base_start + hop_len);
        starts.push(base_start + 2 * hop_len);
    } else {
        let span = max_start.saturating_sub(base_start);
        if span >= 2 {
            starts.push(base_start);
            starts.push(base_start + span / 2);
            starts.push(max_start);
        } else {
            // Note occurred very near the end: anchor backwards from max_start
            let s0 = max_start
                .saturating_sub(2 * hop_len)
                .max(peak_start.min(max_start));
            let s1 = max_start.saturating_sub(hop_len).max(s0);
            starts.push(s0);
            if s1 != s0 {
                starts.push(s1);
            }
            if max_start != s1 {
                starts.push(max_start);
            }
        }
    }

    const MIN_CONFIDENCE: f64 = 0.72;
    let mut best_confidence = 0.0f64;
    let mut accepted: Vec<PitchDetection> = Vec::new();

    for &start in &starts {
        let slice = &pcm[start..start + win_len];
        // Skip windows that have decayed back into silence
        let win_level = analyze_signal_level(slice);
        if win_level.is_silent || (win_level.rms as f64) < YIN_MIN_RMS {
            continue;
        }
        if let Some(det) = detect_pitch_yin(slice, sample_rate) {
            if det.confidence > best_confidence {
                best_confidence = det.confidence;
            }
            if det.confidence >= MIN_CONFIDENCE {
                accepted.push(det);
            }
        }
    }

    if accepted.is_empty() {
        return Err(CalibrationError::TooNoisyOrUnstable {
            peak: level.peak,
            rms: level.rms,
            best_confidence,
        });
    }

    // Vote by pitch class (key_index 0..12), breaking ties by total confidence then peak confidence.
    let mut votes: [(usize, f64, f64); 12] = [(0, 0.0, 0.0); 12];
    for det in &accepted {
        let idx = (det.key_index % 12) as usize;
        votes[idx].0 += 1;
        votes[idx].1 += det.confidence;
        if det.confidence > votes[idx].2 {
            votes[idx].2 = det.confidence;
        }
    }

    let (winning_key, (win_count, _, win_peak_conf)) = votes
        .iter()
        .copied()
        .enumerate()
        .max_by(|(_, a), (_, b)| {
            a.0.cmp(&b.0)
                .then_with(|| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
                .then_with(|| a.2.partial_cmp(&b.2).unwrap_or(std::cmp::Ordering::Equal))
        })
        .unwrap();

    // When multiple windows were evaluated, require either >=2 agreeing votes or a single high-confidence hit
    if starts.len() >= 2 && win_count < 2 && win_peak_conf < 0.85 {
        return Err(CalibrationError::TooNoisyOrUnstable {
            peak: level.peak,
            rms: level.rms,
            best_confidence,
        });
    }

    let winner = accepted
        .into_iter()
        .filter(|d| (d.key_index % 12) as usize == winning_key)
        .max_by(|a, b| {
            a.confidence
                .partial_cmp(&b.confidence)
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .ok_or(CalibrationError::TooNoisyOrUnstable {
            peak: level.peak,
            rms: level.rms,
            best_confidence,
        })?;

    Ok(winner)
}

#[derive(Debug, Clone, PartialEq)]
pub struct SustainDetection {
    pub early_rms: f64,
    pub late_rms: f64,
    pub sustain_ratio: f64,
    pub supports_sustain: bool,
}

/// Evaluates a 1.5s held note recording (Auto-Sampler) to detect whether an instrument sustains.
/// Compares RMS energy at [0.25s..0.35s] vs [1.15s..1.25s].
pub fn detect_sustain_capability(samples: &[f32], sample_rate: u32) -> Option<SustainDetection> {
    let sr = sample_rate as usize;
    let early_start = (sr * 25) / 100;
    let early_end = (sr * 35) / 100;
    let late_start = (sr * 115) / 100;
    let late_end = (sr * 125) / 100;

    if samples.len() < late_end || early_end <= early_start {
        return None;
    }

    let early_rms = rms(&samples[early_start..early_end]);
    let late_rms = rms(&samples[late_start..late_end]);
    if early_rms < 1e-5 {
        return None;
    }
    let sustain_ratio = late_rms / early_rms;
    Some(SustainDetection {
        early_rms,
        late_rms,
        sustain_ratio,
        supports_sustain: sustain_ratio >= 0.45,
    })
}

fn onset_aligned_window_rms(samples: &[f32], sample_rate: u32) -> Option<(f64, f64)> {
    if sample_rate == 0 || samples.is_empty() {
        return None;
    }
    let mut peak = 0.0f32;
    for &s in samples {
        if s.is_finite() {
            let a = s.abs();
            if a > peak {
                peak = a;
            }
        }
    }
    let threshold = (peak * 0.10).max(0.003);
    if peak < 0.003 {
        return None;
    }

    let t0 = samples
        .iter()
        .position(|&s| s.is_finite() && s.abs() > threshold)?;

    let sr = sample_rate as usize;
    let early_start = t0.saturating_add((sr * 50) / 1000);
    let early_end = t0.saturating_add((sr * 150) / 1000);
    let late_start = t0.saturating_add((sr * 550) / 1000);
    let late_end = t0.saturating_add((sr * 950) / 1000);

    if early_end <= early_start || late_end <= late_start || samples.len() < late_end {
        return None;
    }

    let early_rms = rms(&samples[early_start..early_end]);
    let late_rms = rms(&samples[late_start..late_end]);
    if early_rms < 1e-5 {
        return None;
    }

    Some((early_rms, late_rms))
}

/// Evaluates an A/B pair of short-press vs. long-press recordings to distinguish true
/// key-gated sustain instruments (e.g. Violin, Cello, Harmonica) from slow natural-decay
/// instruments (e.g. Grand Piano, Winter Piano) that ring out equally regardless of hold duration.
pub fn detect_sustain_capability_ab(
    short_pcm: &[f32],
    long_pcm: &[f32],
    sample_rate: u32,
) -> Option<SustainDetection> {
    let (short_early, short_late) = onset_aligned_window_rms(short_pcm, sample_rate)?;
    let (long_early, long_late) = onset_aligned_window_rms(long_pcm, sample_rate)?;

    let r_short = short_late / short_early;
    let r_long = long_late / long_early;

    let supports_sustain =
        r_long >= 0.45 && (r_long / r_short.max(1e-4)) >= 1.8 && (r_long - r_short) >= 0.20;

    Some(SustainDetection {
        early_rms: long_early,
        late_rms: long_late,
        sustain_ratio: r_long,
        supports_sustain,
    })
}

fn rms(slice: &[f32]) -> f64 {
    let sum: f64 = slice
        .iter()
        .map(|&x| {
            if x.is_finite() {
                (x as f64) * (x as f64)
            } else {
                0.0
            }
        })
        .sum();
    (sum / (slice.len().max(1) as f64)).sqrt()
}

/// Narrowband Audio-Sync Trigger for Shared Memory Duet overdubbing.
/// Detects anchor note onset at target frequency + harmonics (ignoring broadband wind/rain noise)
/// and calculates exact clock origin: `clock_origin = clock_hit - T_anchor + user_offset_ms`.
#[derive(Debug, Clone)]
pub struct AudioSyncTrigger {
    pub target_freq_hz: f64,
    pub anchor_time_ms: u64,
    pub user_offset_ms: i64,
    pub sample_rate: u32,
    pub snr_threshold: f64,
    pub min_band_power: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SyncTriggerHit {
    pub clock_hit_ms: u64,
    pub clock_origin_ms: i64,
    pub snr_ratio: f64,
}

impl AudioSyncTrigger {
    pub fn new(
        target_freq_hz: f64,
        anchor_time_ms: u64,
        user_offset_ms: i64,
        sample_rate: u32,
    ) -> Self {
        Self {
            target_freq_hz,
            anchor_time_ms,
            user_offset_ms,
            sample_rate,
            snr_threshold: 4.5,
            min_band_power: 1e-4,
        }
    }

    /// Scans an incoming PCM stream in 10ms hops (25ms frame) and returns the first trigger hit.
    pub fn scan_stream(&self, samples: &[f32]) -> Option<SyncTriggerHit> {
        let sr = self.sample_rate as usize;
        let frame_len = (sr * 25) / 1000; // 25ms analysis frame
        let hop_len = (sr * 10) / 1000; // 10ms hop step
        if frame_len < 2 || hop_len == 0 || samples.len() < frame_len {
            return None;
        }

        let mut pos = 0usize;
        let mut prev_band_energy = 0.0f64;

        while pos + frame_len <= samples.len() {
            let frame = &samples[pos..pos + frame_len];
            let target_energy = goertzel_power(frame, self.target_freq_hz, self.sample_rate)
                + goertzel_power(frame, self.target_freq_hz * 2.0, self.sample_rate)
                + goertzel_power(frame, self.target_freq_hz * 3.0, self.sample_rate);

            let total_energy =
                frame.iter().map(|&s| (s as f64) * (s as f64)).sum::<f64>() / (frame.len() as f64);

            // Narrowband ratio against broadband noise floor
            let noise_floor = (total_energy - target_energy).max(1e-7);
            let snr = target_energy / noise_floor;
            let flux = target_energy - prev_band_energy;

            if target_energy >= self.min_band_power && snr >= self.snr_threshold && flux > 0.0 {
                let clock_hit_ms = ((pos as f64) * 1000.0 / (sr as f64)).round() as u64;
                let clock_origin_ms =
                    (clock_hit_ms as i64) - (self.anchor_time_ms as i64) + self.user_offset_ms;
                return Some(SyncTriggerHit {
                    clock_hit_ms,
                    clock_origin_ms,
                    snr_ratio: snr,
                });
            }

            prev_band_energy = target_energy;
            pos += hop_len;
        }

        None
    }

    /// Computes exact scheduled monotonic timestamp (ms) for a note at `note_time_ms` given `hit`.
    pub fn schedule_note_ms(hit: &SyncTriggerHit, note_time_ms: u64) -> i64 {
        hit.clock_origin_ms + (note_time_ms as i64)
    }
}

fn goertzel_power(frame: &[f32], freq_hz: f64, sample_rate: u32) -> f64 {
    let n = frame.len() as f64;
    let omega = 2.0 * PI * freq_hz / (sample_rate as f64);
    let coeff = 2.0 * omega.cos();
    let mut s_prev = 0.0f64;
    let mut s_prev2 = 0.0f64;
    for (i, &sample) in frame.iter().enumerate() {
        // Hann window reduces spectral leakage
        let w = 0.5 * (1.0 - (2.0 * PI * (i as f64) / (n - 1.0)).cos());
        let s = (sample as f64) * w + coeff * s_prev - s_prev2;
        s_prev2 = s_prev;
        s_prev = s;
    }
    // Parseval-calibrated mean-square power for a Hann-windowed real sinusoid:
    // coherent gain of Hann = 0.5 -> |X(k)|^2 = (0.25 * A * N)^2 = 0.0625 * A^2 * N^2;
    // multiplying by 8 / N^2 recovers true A^2 / 2 matching frame mean-square energy.
    let power = s_prev2 * s_prev2 + s_prev * s_prev - coeff * s_prev * s_prev2;
    (8.0 * power / (n * n)).max(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn test_detect_pitch_yin_rejects_silence_glitch_noise_and_percussion() {
        let sr = 48_000u32;

        // 1. 1.5s pure silence (72,000 samples) must return None and short-circuit rapidly
        let silence = vec![0.0f32; (sr as usize) * 3 / 2];
        let t0 = Instant::now();
        assert!(
            detect_pitch_yin(&silence, sr).is_none(),
            "pure silence must not return a bogus pitch"
        );
        assert!(
            t0.elapsed() < Duration::from_millis(50),
            "detect_pitch_yin must short-circuit quickly on silence, took {:?}",
            t0.elapsed()
        );

        // 2. Near-zero floor and single-sample glitch spike (peak >= 0.002, RMS < 0.001)
        let near_zero = vec![0.0005f32; 8192];
        assert!(detect_pitch_yin(&near_zero, sr).is_none());

        let mut single_glitch = vec![0.0f32; 8192];
        single_glitch[1000] = 0.05;
        assert!(
            detect_pitch_yin(&single_glitch, sr).is_none(),
            "single-sample glitch below RMS floor must return None"
        );

        // 3. Zero sample rate rejected cleanly
        let tone: Vec<f32> = (0..8192)
            .map(|i| (0.6 * (2.0 * PI * 440.0 * (i as f64) / (sr as f64)).sin()) as f32)
            .collect();
        assert!(detect_pitch_yin(&tone, 0).is_none());

        // 4. Broadband white noise must return None (below YIN confidence threshold)
        let mut seed = 0xDEAD_BEEF_1234_5678u64;
        let white_noise: Vec<f32> = (0..8192)
            .map(|_| {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                let n = (((seed >> 33) as f64) / (u32::MAX as f64)) * 2.0 - 1.0;
                (n * 0.4) as f32
            })
            .collect();
        assert!(
            detect_pitch_yin(&white_noise, sr).is_none(),
            "broadband white noise must return None instead of garbage pitch"
        );

        // 5. Impulsive unpitched drum/snare noise burst must return None
        let mut drum_seed = 0x1122_3344_5566_7788u64;
        let percussive: Vec<f32> = (0..8192)
            .map(|i| {
                drum_seed = drum_seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                let n = (((drum_seed >> 33) as f64) / (u32::MAX as f64)) * 2.0 - 1.0;
                let t = (i as f64) / (sr as f64);
                let env = (-28.0 * t).exp();
                (0.75 * env * n) as f32
            })
            .collect();
        assert!(
            detect_pitch_yin(&percussive, sr).is_none(),
            "unpitched percussive noise burst must return None"
        );

        // 6. Clean musical tone still detects accurately with high confidence
        let det = detect_pitch_yin(&tone, sr).expect("clean A4 tone must detect");
        assert_eq!(det.midi, 69);
        assert_eq!(det.key_name, "A");
        assert_eq!(det.octave, 4);
        assert!(det.confidence >= 0.90);

        // 7. Quiet (~-45 dBFS, amp=0.006) low C3 (130.81Hz) and high C6 (1046.50Hz) notes must NOT be falsely rejected
        for (midi, expected_oct) in [(48u8, 3i32), (84u8, 6i32)] {
            let freq = midi_to_freq(midi);
            let quiet_tone: Vec<f32> = (0..8192)
                .map(|i| (0.006 * (2.0 * PI * freq * (i as f64) / (sr as f64)).sin()) as f32)
                .collect();
            let det = detect_pitch_yin(&quiet_tone, sr)
                .unwrap_or_else(|| panic!("quiet MIDI {} ({:.2}Hz) must still detect", midi, freq));
            assert_eq!(det.midi, midi);
            assert_eq!(det.key_name, "C");
            assert_eq!(det.octave, expected_oct);
            assert!(det.confidence >= YIN_MIN_CONFIDENCE);
        }
    }
}
