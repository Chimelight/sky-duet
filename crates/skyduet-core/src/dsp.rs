use crate::model::KEY_NAMES;
use std::f64::consts::PI;

#[derive(Debug, Clone, PartialEq)]
pub struct PitchDetection {
    pub f0_hz: f64,
    pub confidence: f64,
    pub midi: u8,
    pub key_index: u8,
    pub key_name: &'static str,
    pub octave: i32,
}

/// Converts MIDI pitch number to equal-temperament frequency (A4 = 440Hz, MIDI 69).
pub fn midi_to_freq(midi: u8) -> f64 {
    440.0 * 2.0_f64.powf((midi as f64 - 69.0) / 12.0)
}

/// YIN fundamental frequency estimator for WASAPI Scene Key & Auto-Sampler calibration.
/// Detects frequencies in [60Hz, 1200Hz] (covers Contrabass C2 ~ Winter Piano D6).
pub fn detect_pitch_yin(samples: &[f32], sample_rate: u32) -> Option<PitchDetection> {
    if samples.len() < 1024 {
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
            (min_tau..max_tau)
                .min_by(|&a, &b| {
                    cmndf[a]
                        .partial_cmp(&cmndf[b])
                        .unwrap_or(std::cmp::Ordering::Equal)
                })?
        }
    };

    // Parabolic interpolation around tau_idx for sub-sample precision
    let refined_tau = if tau_idx > 1 && tau_idx + 1 <= max_tau {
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
    let confidence = (1.0 - cmndf[tau_idx]).clamp(0.0, 1.0);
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

fn rms(slice: &[f32]) -> f64 {
    let sum: f64 = slice.iter().map(|&x| (x as f64) * (x as f64)).sum();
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
    pub fn new(target_freq_hz: f64, anchor_time_ms: u64, user_offset_ms: i64, sample_rate: u32) -> Self {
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
        let hop_len = (sr * 10) / 1000;   // 10ms hop step
        if samples.len() < frame_len {
            return None;
        }

        let mut pos = 0usize;
        let mut prev_band_energy = 0.0f64;

        while pos + frame_len <= samples.len() {
            let frame = &samples[pos..pos + frame_len];
            let target_energy = goertzel_power(frame, self.target_freq_hz, self.sample_rate)
                + goertzel_power(frame, self.target_freq_hz * 2.0, self.sample_rate)
                + goertzel_power(frame, self.target_freq_hz * 3.0, self.sample_rate);

            let total_energy = frame
                .iter()
                .map(|&s| (s as f64) * (s as f64))
                .sum::<f64>()
                / (frame.len() as f64);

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
