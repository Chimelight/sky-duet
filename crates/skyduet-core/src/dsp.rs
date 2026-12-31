use crate::model::{InstrumentArchetype, InstrumentProfile, KEY_NAMES, MAJOR_SCALE_OFFSETS_15};
use serde::{Deserialize, Serialize};
use std::f64::consts::PI;
use thiserror::Error;

/// Normalizes a detected calibration octave into a global scene octave offset (`-2..=2`).
///
/// - When the calibration reference instrument is explicitly known and C-rooted (`min_midi_c > 0`,
///   `min_midi_c % 12 == 0`, `base_octave > 0`, e.g. Piano / Harp / Winter Piano), computes
///   `(detected_octave - ref_inst.base_octave).clamp(-2, 2)`.
/// - When no reference instrument was specified (e.g. one-click F7 calibration where the player may
///   hold Piano Oct 4, Harp Oct 3, or Winter Piano Oct 5) or the instrument is unpitched / non-C-rooted
///   (e.g. `handpan_*` starting on D3), returns `0` so the held calibration instrument's own register
///   is never baked onto every anchor track in the project.
pub fn normalize_scene_octave_offset(
    detected_octave: i32,
    reference_instrument: Option<&InstrumentProfile>,
) -> i8 {
    match reference_instrument {
        Some(inst)
            if inst.archetype != InstrumentArchetype::Unpitched8KeyPercussion
                && inst.min_midi_c > 0
                && inst.min_midi_c % 12 == 0
                && inst.base_octave > 0 =>
        {
            (detected_octave - (inst.base_octave as i32)).clamp(-2, 2) as i8
        }
        _ => 0,
    }
}

/// Authoritative single-source formula resolving a Sky instrument key press (`key_idx`)
/// in a given scene major key (`scene_key`: `0..=11`, C..=B) and optional global scene octave
/// shift (`scene_octave_offset`, normally `0`) to its sounding MIDI note number.
///
/// - `Unpitched8KeyPercussion` or `min_midi_c == 0` -> `None` (no pitched fundamental)
/// - `Pitched8Key` -> `custom_pitches_c[key_idx] + (scene_key % 12) + 12 * scene_octave_offset`
///   (falls back to first 8 entries of `MAJOR_SCALE_OFFSETS_15` from `min_midi_c` if a custom
///   8-key pitched instrument omits `custom_pitches_c`)
/// - `Melody15KeyNonsustain` / `Melody15KeySustain` ->
///   `min_midi_c + (scene_key % 12) + MAJOR_SCALE_OFFSETS_15[key_idx] + 12 * scene_octave_offset`
/// - Out-of-range `key_idx` or MIDI outside `0..=127` -> `None`.
pub fn resolve_instrument_key_midi(
    inst: &InstrumentProfile,
    key_idx: u8,
    scene_key: u8,
    scene_octave_offset: i8,
) -> Option<u8> {
    if inst.archetype == InstrumentArchetype::Unpitched8KeyPercussion || inst.min_midi_c == 0 {
        return None;
    }

    let key_offset = (scene_key % 12) as i32;
    let octave_semitones = (scene_octave_offset as i32) * 12;

    let base_midi: i32 = match inst.archetype {
        InstrumentArchetype::Unpitched8KeyPercussion => return None,
        InstrumentArchetype::Pitched8Key => {
            if let Some(pitches) = inst.custom_pitches_c.as_ref() {
                let p = *pitches.get(key_idx as usize)?;
                if p == 0 {
                    return None;
                }
                p as i32
            } else {
                if key_idx >= 8 {
                    return None;
                }
                let scale_off = *MAJOR_SCALE_OFFSETS_15.get(key_idx as usize)?;
                (inst.min_midi_c as i32) + (scale_off as i32)
            }
        }
        InstrumentArchetype::Melody15KeyNonsustain | InstrumentArchetype::Melody15KeySustain => {
            let scale_off = *MAJOR_SCALE_OFFSETS_15.get(key_idx as usize)?;
            (inst.min_midi_c as i32) + (scale_off as i32)
        }
    };

    let midi = base_midi + key_offset + octave_semitones;
    if (0..=127).contains(&midi) {
        Some(midi as u8)
    } else {
        None
    }
}

/// Authoritative single-source formula resolving a Sky instrument key press to its sounding
/// fundamental frequency in Hz (A4 = 440Hz). Returns `None` for unpitched percussion or
/// out-of-range keys.
pub fn resolve_instrument_key_freq(
    inst: &InstrumentProfile,
    key_idx: u8,
    scene_key: u8,
    scene_octave_offset: i8,
) -> Option<f64> {
    resolve_instrument_key_midi(inst, key_idx, scene_key, scene_octave_offset).map(midi_to_freq)
}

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

/// Diagnostic hint emitted when a strong musical onset lands one octave away from `target_freq_hz`
/// without falsely triggering playback.
#[derive(Debug, Clone, PartialEq)]
pub struct OctaveMismatchHint {
    /// `-1` when detected signal is one octave below target, `+1` when one octave above target.
    pub octave_delta: i8,
    pub detected_freq_hz: f64,
    pub snr_ratio: f64,
}

const LOW_REGISTER_FREQ_HZ: f64 = 110.0;
const ULTRA_LOW_FREQ_HZ: f64 = 65.0;

fn bounded_goertzel_power(frame: &[f32], freq_hz: f64, sample_rate: u32) -> f64 {
    let nyquist_guard = (sample_rate as f64) * 0.45;
    if freq_hz <= 0.0 || freq_hz >= nyquist_guard {
        return 0.0;
    }
    goertzel_power(frame, freq_hz, sample_rate)
}

/// Evaluates target harmonic band energy and SNR for a single analysis frame.
/// - For mid/high notes (`>= 110Hz`), requires fundamental `f0` to carry at least 15% of the
///   in-band harmonic energy so a note one octave higher (`2*f0` with zero `f0`) cannot falsely trigger.
/// - For low-register bass notes (`< 110Hz`, e.g. Cello C2..G#2 / Contrabass C1..G#2), gives extra
///   weight to the 2nd/3rd harmonics (and 4th harmonic below 65Hz) because speakers and game audio
///   often attenuate very low fundamentals while preserving crisp upper harmonics.
fn evaluate_harmonic_band(frame: &[f32], freq_hz: f64, sample_rate: u32) -> (f64, f64, bool) {
    let p1 = bounded_goertzel_power(frame, freq_hz, sample_rate);
    let p2 = bounded_goertzel_power(frame, freq_hz * 2.0, sample_rate);
    let p3 = bounded_goertzel_power(frame, freq_hz * 3.0, sample_rate);
    let p4 = if freq_hz < ULTRA_LOW_FREQ_HZ {
        bounded_goertzel_power(frame, freq_hz * 4.0, sample_rate)
    } else {
        0.0
    };

    let raw_inband = p1 + p2 + p3 + p4;
    let total_energy =
        frame.iter().map(|&s| (s as f64) * (s as f64)).sum::<f64>() / (frame.len() as f64);
    let noise_floor = (total_energy - raw_inband.min(total_energy)).max(1e-7);

    if freq_hz < ULTRA_LOW_FREQ_HZ {
        let weighted = 0.5 * p1 + 1.25 * p2 + 1.25 * p3 + p4;
        // Accept either:
        // 1) Strong fundamental + 2nd harmonic (headphone/subwoofer contrabass with intact f0)
        // 2) Odd+even harmonic comb (laptop speaker contrabass with attenuated f0)
        // Both reject +1 oct (2*f0, 4*f0 -> lacks f0 & 3*f0), +2 oct (4*f0), 50/60Hz hum, and standalone 3*f0.
        let denom = raw_inband.max(1e-12);
        let has_strong_f0 = p1 >= 0.30 * denom && p2 >= 0.08 * denom;
        let has_comb_structure = p3 >= 0.15 * denom && (p1 + p2) >= 0.25 * denom;
        (
            weighted,
            weighted / noise_floor,
            has_strong_f0 || has_comb_structure,
        )
    } else if freq_hz < LOW_REGISTER_FREQ_HZ {
        let weighted = 0.75 * p1 + 1.15 * p2 + 1.15 * p3;
        // Require either fundamental presence or strong 2f0+3f0 harmonic pair (rejects single-tone +1 oct sine)
        let has_support = p1 >= 0.12 * raw_inband.max(1e-12)
            || (p2 >= 0.25 * raw_inband.max(1e-12) && p3 >= 0.15 * raw_inband.max(1e-12));
        (weighted, weighted / noise_floor, has_support)
    } else {
        let has_fundamental = p1 >= 0.15 * raw_inband.max(1e-12);
        (raw_inband, raw_inband / noise_floor, has_fundamental)
    }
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

    fn analysis_frame_len(&self) -> usize {
        let sr = self.sample_rate as usize;
        // Hann mainlobe half-width is 2 / T:
        // - < 65Hz (Contrabass C1=32.7Hz): 65ms -> 30.8Hz half-width separates f0 / 2f0 / 3f0 cleanly
        // - 65..110Hz (Cello C2=65.4Hz): 40ms -> 50Hz half-width separates harmonics cleanly
        // - >= 110Hz (Harp/Piano/Winter): 25ms -> tight onset timing
        let frame_ms = if self.target_freq_hz < ULTRA_LOW_FREQ_HZ {
            65
        } else if self.target_freq_hz < LOW_REGISTER_FREQ_HZ {
            40
        } else {
            25
        };
        (sr * frame_ms) / 1000
    }

    /// Scans an incoming PCM stream in 10ms hops (25ms frame, 40ms for 65..110Hz, 65ms for <65Hz)
    /// and returns the first trigger hit.
    pub fn scan_stream(&self, samples: &[f32]) -> Option<SyncTriggerHit> {
        let sr = self.sample_rate as usize;
        let frame_len = self.analysis_frame_len();
        let hop_len = (sr * 10) / 1000; // 10ms hop step
        if frame_len < 2 || hop_len == 0 || samples.len() < frame_len {
            return None;
        }

        let mut pos = 0usize;
        let mut prev_band_energy = 0.0f64;

        while pos + frame_len <= samples.len() {
            let frame = &samples[pos..pos + frame_len];
            let (target_energy, snr, valid_structure) =
                evaluate_harmonic_band(frame, self.target_freq_hz, self.sample_rate);
            let flux = target_energy - prev_band_energy;

            if valid_structure
                && target_energy >= self.min_band_power
                && snr >= self.snr_threshold
                && flux > 0.0
            {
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

    /// Non-triggering diagnostic helper: inspects `samples` for a strong narrowband onset
    /// landing exactly `-1` octave (`target / 2`) or `+1` octave (`target * 2`) away from
    /// `target_freq_hz`. Never used to trigger playback; only surfaced as a timeout diagnostic.
    pub fn detect_octave_mismatch(&self, samples: &[f32]) -> Option<OctaveMismatchHint> {
        let sr = self.sample_rate as usize;
        let frame_len = ((sr * 40) / 1000).max(2);
        let hop_len = (sr * 20) / 1000;
        if hop_len == 0 || samples.len() < frame_len {
            return None;
        }

        let nyquist_guard = (self.sample_rate as f64) * 0.45;
        let candidates: [(i8, f64); 2] = [
            (-1, self.target_freq_hz * 0.5),
            (1, self.target_freq_hz * 2.0),
        ];

        let mut best: Option<OctaveMismatchHint> = None;
        let mut pos = 0usize;
        while pos + frame_len <= samples.len() {
            let frame = &samples[pos..pos + frame_len];
            let (_, target_snr, target_valid) =
                evaluate_harmonic_band(frame, self.target_freq_hz, self.sample_rate);
            for &(delta, cand_freq) in &candidates {
                if cand_freq < 30.0 || cand_freq >= nyquist_guard {
                    continue;
                }
                let p1 = bounded_goertzel_power(frame, cand_freq, self.sample_rate);
                let p2 = bounded_goertzel_power(frame, cand_freq * 2.0, self.sample_rate);
                let p3 = bounded_goertzel_power(frame, cand_freq * 3.0, self.sample_rate);
                let cand_energy = p1 + p2 + p3;
                if cand_energy < self.min_band_power {
                    continue;
                }
                // Require clear fundamental at the mismatched octave so harmonics don't alias
                if p1 < 0.35 * cand_energy {
                    continue;
                }
                let total_energy = frame.iter().map(|&s| (s as f64) * (s as f64)).sum::<f64>()
                    / (frame.len() as f64);
                let noise_floor = (total_energy - cand_energy.min(total_energy)).max(1e-7);
                let snr = cand_energy / noise_floor;
                let beats_target = !target_valid || snr > target_snr * 1.5;
                if snr >= self.snr_threshold && beats_target {
                    let replace = best.as_ref().map(|cur| snr > cur.snr_ratio).unwrap_or(true);
                    if replace {
                        best = Some(OctaveMismatchHint {
                            octave_delta: delta,
                            detected_freq_hz: cand_freq,
                            snr_ratio: snr,
                        });
                    }
                }
            }
            pos += hop_len;
        }

        best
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

    #[test]
    fn test_resolve_instrument_key_midi_cross_octave_pitched8_custom_and_unpitched() {
        use crate::instruments::InstrumentRegistry;

        let mut reg = InstrumentRegistry::load_embedded().expect("load embedded instruments");
        reg.register_custom(InstrumentProfile {
            id: "custom_high_lyre".to_string(),
            name_zh: "自定义高音里拉".to_string(),
            name_en: "Custom High Lyre".to_string(),
            archetype: InstrumentArchetype::Melody15KeyNonsustain,
            key_count: 15,
            base_octave: 5,
            min_midi_c: 72,
            max_midi_c: 96,
            custom_pitches_c: None,
            supports_sustain: false,
            recommended_roles: vec!["melody".to_string()],
            synth_timbre: "harp".to_string(),
            verified_on_steam: false,
            icon_asset: None,
        });
        let piano = reg.get("piano_standard").unwrap();
        let winter = reg.get("piano_winter").unwrap();
        let harp = reg.get("harp").unwrap();
        let cello = reg.get("cello").unwrap();
        let contrabass = reg.get("contrabass").unwrap();
        let handpan = reg.get("handpan_sanctuary").unwrap();
        let bell_small = reg.get("bell_small").unwrap();
        let custom_lyre = reg.get("custom_high_lyre").unwrap();
        let drum = reg.get("drum_standard").unwrap();
        let cymbals = reg.get("cymbals").unwrap();

        // F Major (scene_key = 5), standard unattributed calibration -> offset = 0
        let f_key = 5u8;
        assert_eq!(normalize_scene_octave_offset(4, None), 0);
        assert_eq!(normalize_scene_octave_offset(3, None), 0);
        assert_eq!(normalize_scene_octave_offset(4, Some(piano)), 0);
        assert_eq!(normalize_scene_octave_offset(3, Some(piano)), -1);
        assert_eq!(normalize_scene_octave_offset(3, Some(harp)), 0);
        // Non-C-rooted pitched_8key (handpan_sanctuary, D3 = MIDI 50) normalizes safely to 0
        assert_eq!(normalize_scene_octave_offset(4, Some(handpan)), 0);

        // Key 0 (root) & Key 4 (5th, +7 semitones) across 15-key octaves
        assert_eq!(resolve_instrument_key_midi(piano, 0, f_key, 0), Some(65)); // F4
        assert_eq!(resolve_instrument_key_midi(winter, 0, f_key, 0), Some(77)); // F5
        assert_eq!(resolve_instrument_key_midi(harp, 0, f_key, 0), Some(53)); // F3
        assert_eq!(resolve_instrument_key_midi(cello, 0, f_key, 0), Some(41)); // F2
        assert_eq!(
            resolve_instrument_key_midi(contrabass, 0, f_key, 0),
            Some(29)
        ); // F1
        assert_eq!(resolve_instrument_key_midi(winter, 4, f_key, 0), Some(84)); // C6
        assert_eq!(resolve_instrument_key_midi(harp, 14, f_key, 0), Some(77)); // F5
        assert_eq!(resolve_instrument_key_midi(piano, 15, f_key, 0), None); // out of 15-key bounds

        // Explicit scene octave offset (-1) shifts all pitched instruments consistently
        assert_eq!(resolve_instrument_key_midi(winter, 0, f_key, -1), Some(65)); // F4

        // Pitched 8-key instruments (custom_pitches_c + scene_key)
        // handpan_sanctuary C-major pitches: [50, 57, 60, 62, 65, 67, 69, 72]
        assert_eq!(resolve_instrument_key_midi(handpan, 0, 0, 0), Some(50)); // D3
        assert_eq!(resolve_instrument_key_midi(handpan, 0, f_key, 0), Some(55)); // G3
        assert_eq!(resolve_instrument_key_midi(handpan, 2, f_key, 0), Some(65)); // F4
        assert_eq!(resolve_instrument_key_midi(handpan, 8, f_key, 0), None); // out of 8-key bounds

        // bell_small C-major pitches: [72, 74, 76, 77, 79, 81, 83, 84]
        assert_eq!(
            resolve_instrument_key_midi(bell_small, 0, f_key, 0),
            Some(77)
        ); // F5
        assert_eq!(
            resolve_instrument_key_midi(bell_small, 7, f_key, 0),
            Some(89)
        ); // F6

        // Custom 15-key instrument lookup
        assert_eq!(
            resolve_instrument_key_midi(custom_lyre, 0, f_key, 0),
            Some(77)
        );
        let freq_f5 = resolve_instrument_key_freq(custom_lyre, 0, f_key, 0).unwrap();
        assert!((freq_f5 - midi_to_freq(77)).abs() < 1e-6);

        // Unpitched percussion (min_midi_c == 0) must ALWAYS return None
        assert_eq!(resolve_instrument_key_midi(drum, 0, f_key, 0), None);
        assert_eq!(resolve_instrument_key_freq(drum, 0, f_key, 0), None);
        assert_eq!(resolve_instrument_key_midi(cymbals, 0, 0, 0), None);
    }

    #[test]
    fn test_audio_sync_trigger_low_register_harmonics_and_octave_mismatch_diagnostics() {
        let sr = 48_000u32;

        // Helper: build 1.2s PCM with gentle broadband ambience and a harmonic tone at t=400ms
        let build_pcm = |f0: f64, h1: f64, h2: f64, h3: f64, h4: f64| -> Vec<f32> {
            let total = (sr as usize) * 12 / 10;
            let hit = (sr as usize) * 4 / 10;
            let mut seed = 0x75AA_0001u64;
            let mut pcm = vec![0.0f32; total];
            for s in &mut pcm {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                let n = (((seed >> 33) as f64) / (u32::MAX as f64)) * 2.0 - 1.0;
                *s = (n * 0.02) as f32;
            }
            for i in 0..((sr as usize) * 4 / 10) {
                let t = (i as f64) / (sr as f64);
                pcm[hit + i] += (h1 * (2.0 * PI * f0 * t).sin()
                    + h2 * (2.0 * PI * 2.0 * f0 * t).sin()
                    + h3 * (2.0 * PI * 3.0 * f0 * t).sin()
                    + h4 * (2.0 * PI * 4.0 * f0 * t).sin()) as f32;
            }
            pcm
        };

        // 1. Low Cello F2 (87.31Hz) with attenuated fundamental and strong 2f0/3f0 triggers cleanly
        let f_cello_f2 = midi_to_freq(41);
        let cello_pcm = build_pcm(f_cello_f2, 0.12, 0.50, 0.35, 0.0);
        let cello_trigger = AudioSyncTrigger::new(f_cello_f2, 1_000, -35, sr);
        let cello_hit = cello_trigger
            .scan_stream(&cello_pcm)
            .expect("low cello F2 with strong 2f0/3f0 must trigger");
        assert!(
            (cello_hit.clock_hit_ms as i64 - 400).abs() <= 25,
            "cello hit near 400ms, got {}ms",
            cello_hit.clock_hit_ms
        );

        // 2. Ultra-low Contrabass F1 (43.65Hz) with weak fundamental and strong 2f0/3f0/4f0 triggers cleanly,
        //    while +1 octave (F2 / C2) and +2 octave (C3) notes MUST NOT falsely trigger Contrabass F1 / C1!
        let f_cb_f1 = midi_to_freq(29);
        let cb_pcm = build_pcm(f_cb_f1, 0.08, 0.45, 0.35, 0.25);
        let cb_trigger = AudioSyncTrigger::new(f_cb_f1, 1_000, -35, sr);
        let cb_hit = cb_trigger
            .scan_stream(&cb_pcm)
            .expect("contrabass F1 with strong 2f0/3f0/4f0 harmonics must trigger");
        assert!(
            (cb_hit.clock_hit_ms as i64 - 400).abs() <= 25,
            "contrabass hit near 400ms, got {}ms",
            cb_hit.clock_hit_ms
        );

        // Full-fundamental Contrabass F1 (headphone/subwoofer playback) must also trigger cleanly
        let cb_strong_f0_pcm = build_pcm(f_cb_f1, 0.50, 0.30, 0.20, 0.10);
        let cb_strong_hit = cb_trigger
            .scan_stream(&cb_strong_f0_pcm)
            .expect("contrabass F1 with intact strong fundamental must trigger");
        assert!(
            (cb_strong_hit.clock_hit_ms as i64 - 400).abs() <= 25,
            "strong-f0 contrabass hit near 400ms, got {}ms",
            cb_strong_hit.clock_hit_ms
        );

        let f2_pure_pcm = build_pcm(f_cello_f2, 0.55, 0.0, 0.0, 0.0);
        let f2_harm_pcm = build_pcm(f_cello_f2, 0.50, 0.30, 0.15, 0.0);
        assert!(
            cb_trigger.scan_stream(&f2_pure_pcm).is_none(),
            "+1 octave pure F2 must NOT falsely trigger contrabass F1"
        );
        assert!(
            cb_trigger.scan_stream(&f2_harm_pcm).is_none(),
            "+1 octave harmonic F2 must NOT falsely trigger contrabass F1"
        );

        let f_cb_c1 = midi_to_freq(24);
        let c1_trigger = AudioSyncTrigger::new(f_cb_c1, 1_000, -35, sr);
        let c2_pure_pcm = build_pcm(midi_to_freq(36), 0.55, 0.0, 0.0, 0.0);
        let c3_pure_pcm = build_pcm(midi_to_freq(48), 0.55, 0.0, 0.0, 0.0);
        assert!(
            c1_trigger.scan_stream(&c2_pure_pcm).is_none(),
            "+1 octave C2 must NOT falsely trigger contrabass C1"
        );
        assert!(
            c1_trigger.scan_stream(&c3_pure_pcm).is_none(),
            "+2 octave C3 must NOT falsely trigger contrabass C1"
        );

        // Pure +1 octave F3 (174.61Hz) must NOT trigger Cello F2 (87.31Hz) AND must diagnose +1 octave
        let f3_pure_pcm = build_pcm(midi_to_freq(53), 0.55, 0.0, 0.0, 0.0);
        assert!(
            cello_trigger.scan_stream(&f3_pure_pcm).is_none(),
            "+1 octave pure F3 must NOT falsely trigger cello F2"
        );
        let cello_hint_up = cello_trigger
            .detect_octave_mismatch(&f3_pure_pcm)
            .expect("must diagnose +1 octave mismatch for pure F3 on cello F2 target");
        assert_eq!(cello_hint_up.octave_delta, 1);

        // 3. Octave mismatch guard: expecting Piano F4 (349.23Hz) while Winter Piano plays F5 (698.46Hz)
        // must NOT falsely trigger, AND detect_octave_mismatch must diagnose +1 octave!
        let f4 = midi_to_freq(65);
        let f5 = midi_to_freq(77);
        let f3 = midi_to_freq(53);
        let winter_f5_pcm = build_pcm(f5, 0.65, 0.20, 0.08, 0.0);
        let piano_f4_trigger = AudioSyncTrigger::new(f4, 1_000, -35, sr);
        assert!(
            piano_f4_trigger.scan_stream(&winter_f5_pcm).is_none(),
            "+1 octave F5 note must NOT falsely trigger F4 target"
        );
        let hint_up = piano_f4_trigger
            .detect_octave_mismatch(&winter_f5_pcm)
            .expect("must diagnose +1 octave mismatch when F5 is played for F4 target");
        assert_eq!(hint_up.octave_delta, 1);
        assert!((hint_up.detected_freq_hz - f5).abs() < 1.0);

        // 4. Reverse mismatch: expecting Piano F4 while Harp plays F3 (174.61Hz)
        // must NOT falsely trigger, AND detect_octave_mismatch must diagnose -1 octave!
        let harp_f3_pcm = build_pcm(f3, 0.65, 0.20, 0.08, 0.0);
        assert!(
            piano_f4_trigger.scan_stream(&harp_f3_pcm).is_none(),
            "-1 octave F3 note must NOT falsely trigger F4 target"
        );
        let hint_down = piano_f4_trigger
            .detect_octave_mismatch(&harp_f3_pcm)
            .expect("must diagnose -1 octave mismatch when F3 is played for F4 target");
        assert_eq!(hint_down.octave_delta, -1);
        assert!((hint_down.detected_freq_hz - f3).abs() < 1.0);
    }
}
