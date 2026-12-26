use crate::dsp::midi_to_freq;
use crate::model::{InstrumentProfile, MappingMode, TrackMappingReport, MAJOR_SCALE_OFFSETS_15};
use std::collections::HashMap;
use std::f64::consts::PI;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::Path;

pub const SAMPLE_RATE: u32 = 44_100;

#[derive(Debug, Clone)]
pub struct LoadedWavSample {
    pub sample_rate: u32,
    pub samples: Vec<f32>,
}

/// Parses a standard RIFF/WAVE file (PCM 16/24/32-bit or IEEE Float 32-bit, mono or multi-channel)
/// into mono `f32` samples while preserving the exact sample rate declared in the WAV header.
pub fn read_wav_mono_f32(path: &Path) -> io::Result<LoadedWavSample> {
    let bytes = fs::read(path)?;
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid RIFF/WAVE header",
        ));
    }

    let mut pos = 12usize;
    let mut audio_format = 1u16;
    let mut num_channels = 1u16;
    let mut sample_rate = 0u32;
    let mut bits_per_sample = 16u16;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= bytes.len() {
        let chunk_id = &bytes[pos..pos + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let data_start = pos + 8;
        let data_end = data_start.saturating_add(chunk_size).min(bytes.len());

        if chunk_id == b"fmt " && chunk_size >= 16 && data_end - data_start >= 16 {
            audio_format = u16::from_le_bytes([bytes[data_start], bytes[data_start + 1]]);
            num_channels = u16::from_le_bytes([bytes[data_start + 2], bytes[data_start + 3]]);
            sample_rate = u32::from_le_bytes([
                bytes[data_start + 4],
                bytes[data_start + 5],
                bytes[data_start + 6],
                bytes[data_start + 7],
            ]);
            bits_per_sample = u16::from_le_bytes([bytes[data_start + 14], bytes[data_start + 15]]);
        } else if chunk_id == b"data" {
            data_slice = Some(&bytes[data_start..data_end]);
        }

        // RIFF chunks are word-aligned (padded to even byte boundary)
        let padded = chunk_size + (chunk_size % 2);
        pos = data_start.saturating_add(padded);
    }

    let raw = data_slice
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "WAV file missing data chunk"))?;
    if sample_rate == 0 || num_channels == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "WAV file has invalid fmt chunk",
        ));
    }

    let channels = num_channels as usize;
    let bytes_per_sample = (bits_per_sample / 8) as usize;
    if bytes_per_sample == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsupported WAV bit depth",
        ));
    }
    let frame_bytes = channels * bytes_per_sample;
    let frame_count = raw.len() / frame_bytes;
    let mut mono = Vec::with_capacity(frame_count);

    for f in 0..frame_count {
        let base = f * frame_bytes;
        let mut sum = 0.0f64;
        for ch in 0..channels {
            let off = base + ch * bytes_per_sample;
            let sample = match (audio_format, bits_per_sample) {
                (3, 32) => {
                    f32::from_le_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]]) as f64
                }
                (1, 16) => i16::from_le_bytes([raw[off], raw[off + 1]]) as f64 / 32768.0,
                (1, 24) => {
                    let b0 = raw[off] as i32;
                    let b1 = (raw[off + 1] as i32) << 8;
                    let b2 = (raw[off + 2] as i8 as i32) << 16;
                    (b0 | b1 | b2) as f64 / 8_388_608.0
                }
                (1, 32) => {
                    i32::from_le_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]]) as f64
                        / 2_147_483_648.0
                }
                _ => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "unsupported WAV encoding: format={}, bits={}",
                            audio_format, bits_per_sample
                        ),
                    ))
                }
            };
            sum += sample;
        }
        mono.push((sum / channels as f64) as f32);
    }

    Ok(LoadedWavSample {
        sample_rate,
        samples: mono,
    })
}

/// Linearly resamples mono `f32` PCM from `src_sr` to `dst_sr`, preserving exact pitch and duration.
pub fn resample_linear(samples: &[f32], src_sr: u32, dst_sr: u32) -> Vec<f32> {
    if samples.is_empty() || src_sr == 0 || dst_sr == 0 {
        return Vec::new();
    }
    if src_sr == dst_sr {
        return samples.to_vec();
    }
    let ratio = (src_sr as f64) / (dst_sr as f64);
    let out_len = ((samples.len() as f64) / ratio).round().max(1.0) as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = (i as f64) * ratio;
        let idx = pos.floor() as usize;
        let frac = (pos - (idx as f64)) as f32;
        let s0 = samples.get(idx).copied().unwrap_or(0.0);
        let s1 = samples.get(idx + 1).copied().unwrap_or(s0);
        out.push(s0 + (s1 - s0) * frac);
    }
    out
}

/// Loads `user_samples/<instrument_id>/key_XX.wav` (if present) and resamples it from its WAV header
/// sample rate (e.g. 48kHz) to `SAMPLE_RATE` (44.1kHz) so playback stays in tune and in tempo.
pub fn load_user_sample_at_output_rate(
    samples_root: &Path,
    instrument_id: &str,
    key_index: u8,
) -> io::Result<Option<Vec<f32>>> {
    let path = samples_root
        .join(instrument_id)
        .join(format!("key_{:02}.wav", key_index));
    if !path.is_file() {
        return Ok(None);
    }
    let loaded = read_wav_mono_f32(&path)?;
    Ok(Some(resample_linear(
        &loaded.samples,
        loaded.sample_rate,
        SAMPLE_RATE,
    )))
}

/// Offline multi-track synthesizer that mixes mapped Sky tracks into a normalized 16-bit PCM WAV file.
/// Allows users to audition Duet & Solo arrangements locally during Stage 3 PoC.
pub fn render_mixdown_wav(
    tracks: &[(&TrackMappingReport, &InstrumentProfile)],
    target_key: u8,
    output_path: &Path,
) -> io::Result<u64> {
    render_mixdown_wav_with_samples(tracks, target_key, output_path, None)
}

/// Offline multi-track synthesizer that optionally uses recorded `user_samples/<id>/key_XX.wav`
/// (resampled from each WAV's native rate to `SAMPLE_RATE`) with fallback to built-in synthesis.
pub fn render_mixdown_wav_with_samples(
    tracks: &[(&TrackMappingReport, &InstrumentProfile)],
    target_key: u8,
    output_path: &Path,
    samples_root: Option<&Path>,
) -> io::Result<u64> {
    let max_end_ms = tracks
        .iter()
        .flat_map(|(rep, _)| rep.events.iter().map(|e| e.time_ms + e.duration_ms))
        .max()
        .unwrap_or(1_000)
        + 1_200; // tail reverb decay

    let total_samples = ((max_end_ms as f64) * (SAMPLE_RATE as f64) / 1000.0).ceil() as usize;
    let mut mix = vec![0.0f64; total_samples];
    let mut sample_cache: HashMap<(String, u8), Option<Vec<f32>>> = HashMap::new();

    for &(report, inst) in tracks {
        let track_gain = match report.mode {
            MappingMode::GmDrum8Key | MappingMode::MelodyToDrum8Key => 0.55,
            _ => 0.70,
        };

        for ev in &report.events {
            let start_sample = ((ev.time_ms as f64) * (SAMPLE_RATE as f64) / 1000.0) as usize;
            let vel_gain = (ev.velocity.max(20) as f64 / 127.0) * track_gain;

            if let Some(root) = samples_root {
                let cache_key = (inst.id.clone(), ev.key_index);
                let cached = sample_cache.entry(cache_key).or_insert_with(|| {
                    load_user_sample_at_output_rate(root, &inst.id, ev.key_index)
                        .ok()
                        .flatten()
                });
                if let Some(sample_pcm) = cached.as_deref() {
                    mix_user_sample(
                        &mut mix,
                        start_sample,
                        ev.duration_ms,
                        inst.supports_sustain,
                        sample_pcm,
                        vel_gain,
                    );
                    continue;
                }
            }

            match report.mode {
                MappingMode::GmDrum8Key | MappingMode::MelodyToDrum8Key => {
                    synthesize_drum_hit(&mut mix, start_sample, ev.key_index, vel_gain);
                }
                MappingMode::Pitched8Key => {
                    let base = inst
                        .custom_pitches_c
                        .as_ref()
                        .and_then(|v| v.get(ev.key_index as usize))
                        .copied()
                        .unwrap_or(60);
                    let freq = midi_to_freq(base + (target_key % 12));
                    synthesize_pitched_note(
                        &mut mix,
                        start_sample,
                        ev.duration_ms,
                        freq,
                        "handpan",
                        false,
                        vel_gain,
                    );
                }
                MappingMode::Melody15Key => {
                    let offset = MAJOR_SCALE_OFFSETS_15
                        .get(ev.key_index as usize)
                        .copied()
                        .unwrap_or(0);
                    let midi = inst.min_midi_c + (target_key % 12) + offset;
                    let freq = midi_to_freq(midi);
                    synthesize_pitched_note(
                        &mut mix,
                        start_sample,
                        ev.duration_ms,
                        freq,
                        &inst.synth_timbre,
                        inst.supports_sustain,
                        vel_gain,
                    );
                }
            }
        }
    }

    // Peak normalize cleanly to -1.5 dBFS
    let peak = mix.iter().fold(0.0f64, |acc, &x| acc.max(x.abs()));
    let norm = if peak > 1e-6 { 0.85 / peak } else { 1.0 };

    let mut pcm: Vec<i16> = Vec::with_capacity(mix.len());
    for s in mix {
        let v = (s * norm).clamp(-1.0, 1.0);
        pcm.push((v * 32767.0) as i16);
    }

    write_wav_mono_16bit(output_path, SAMPLE_RATE, &pcm)?;
    Ok(max_end_ms)
}

fn synthesize_pitched_note(
    mix: &mut [f64],
    start_sample: usize,
    duration_ms: u64,
    freq: f64,
    timbre: &str,
    sustain: bool,
    gain: f64,
) {
    let sr = SAMPLE_RATE as f64;
    let hold_sec = (duration_ms as f64) / 1000.0;
    let total_sec = if sustain {
        hold_sec + 0.18
    } else {
        match timbre {
            "handpan" | "bell_soft" => 1.1,
            "piano" | "piano_bright" => 0.9,
            _ => 0.75,
        }
    };
    let len = (total_sec * sr) as usize;

    for i in 0..len {
        let idx = start_sample + i;
        if idx >= mix.len() {
            break;
        }
        let t = (i as f64) / sr;
        let env = if sustain {
            let attack = (t / 0.045).min(1.0);
            let release = if t > hold_sec {
                (1.0 - (t - hold_sec) / 0.18).max(0.0)
            } else {
                1.0
            };
            attack * release
        } else {
            let attack = (t / 0.008).min(1.0);
            let decay_rate = match timbre {
                "handpan" => 3.0,
                "piano" | "piano_bright" => 4.2,
                _ => 5.2,
            };
            attack * (-decay_rate * t).exp()
        };

        let phase = 2.0 * PI * freq * t;
        let wave = match timbre {
            "bowed_high" | "bowed_low" | "reed_sustain" => {
                // Warm bowed string / reed harmonic spectrum with subtle vibrato
                let vib = (2.0 * PI * 5.2 * t).sin() * 0.004 * (t / 0.2).min(1.0);
                let p = 2.0 * PI * freq * (1.0 + vib) * t;
                0.55 * p.sin()
                    + 0.28 * (2.0 * p).sin()
                    + 0.12 * (3.0 * p).sin()
                    + 0.05 * (4.0 * p).sin()
            }
            "handpan" | "bell_soft" => {
                0.70 * phase.sin() + 0.22 * (2.0 * phase).sin() + 0.08 * (2.98 * phase).sin()
            }
            "piano_bright" => {
                0.58 * phase.sin() + 0.26 * (2.0 * phase).sin() + 0.16 * (3.0 * phase).sin()
            }
            _ => {
                // Standard piano / warm plucked
                0.65 * phase.sin()
                    + 0.24 * (2.0 * phase).sin()
                    + 0.08 * (3.0 * phase).sin()
                    + 0.03 * (4.0 * phase).sin()
            }
        };

        mix[idx] += wave * env * gain;
    }
}

fn synthesize_drum_hit(mix: &mut [f64], start_sample: usize, key_idx: u8, gain: f64) {
    let sr = SAMPLE_RATE as f64;
    let dur_sec = match key_idx {
        0 => 0.22, // Kick
        1 => 0.16, // Snare
        4 => 0.08, // Closed Hi-hat
        5 => 0.28, // Open Hi-hat / Crash
        _ => 0.15, // Rim / Toms
    };
    let len = (dur_sec * sr) as usize;
    // Deterministic lightweight LCG noise generator for snare/hi-hat
    let mut seed: u64 = 0x9E37_79B9_7F4A_7C15 ^ ((start_sample as u64) << 3) ^ (key_idx as u64);

    for i in 0..len {
        let idx = start_sample + i;
        if idx >= mix.len() {
            break;
        }
        let t = (i as f64) / sr;
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        let noise = (((seed >> 33) as f64) / (u32::MAX as f64)) * 2.0 - 1.0;

        let sample = match key_idx {
            0 => {
                // Kick: fast pitch-dropping sub sine
                let f = 52.0 + 110.0 * (-28.0 * t).exp();
                let env = (-12.0 * t).exp();
                (2.0 * PI * f * t).sin() * env * 1.1
            }
            1 => {
                // Snare: body tone + crisp noise burst
                let body = (2.0 * PI * 185.0 * t).sin() * (-22.0 * t).exp() * 0.55;
                let snap = noise * (-24.0 * t).exp() * 0.65;
                body + snap
            }
            2 => {
                // Rim / Clap
                let click = (2.0 * PI * 760.0 * t).sin() * (-45.0 * t).exp() * 0.6;
                let clap = noise * (-35.0 * t).exp() * 0.45;
                click + clap
            }
            4 | 5 => {
                // Hi-hat / Crash
                let decay = if key_idx == 4 { 45.0 } else { 11.0 };
                let metallic = (2.0 * PI * 3200.0 * t).sin() * 0.25 + noise * 0.55;
                metallic * (-decay * t).exp()
            }
            _ => {
                // Toms (keys 3, 6, 7 increasing pitch)
                let base_f = match key_idx {
                    3 => 105.0,
                    6 => 145.0,
                    _ => 195.0,
                };
                let f = base_f + 45.0 * (-20.0 * t).exp();
                (2.0 * PI * f * t).sin() * (-15.0 * t).exp() * 0.85
            }
        };

        mix[idx] += sample * gain;
    }
}

fn mix_user_sample(
    mix: &mut [f64],
    start_sample: usize,
    duration_ms: u64,
    sustain: bool,
    sample_pcm: &[f32],
    gain: f64,
) {
    let sr = SAMPLE_RATE as f64;
    let hold_samples = ((duration_ms as f64) * sr / 1000.0).round() as usize;
    let release_samples = ((0.06 * sr).round() as usize).max(1);
    let max_len = if sustain {
        sample_pcm.len().min(hold_samples + release_samples)
    } else {
        sample_pcm.len()
    };

    for (i, &s) in sample_pcm.iter().take(max_len).enumerate() {
        let idx = start_sample + i;
        if idx >= mix.len() {
            break;
        }
        let env = if sustain && i > hold_samples {
            (1.0 - ((i - hold_samples) as f64 / release_samples as f64)).clamp(0.0, 1.0)
        } else {
            1.0
        };
        mix[idx] += (s as f64) * env * gain;
    }
}

fn write_wav_mono_16bit(path: &Path, sample_rate: u32, pcm: &[i16]) -> io::Result<()> {
    let mut f = File::create(path)?;
    let data_bytes = (pcm.len() * 2) as u32;
    let riff_size = 36 + data_bytes;

    f.write_all(b"RIFF")?;
    f.write_all(&riff_size.to_le_bytes())?;
    f.write_all(b"WAVE")?;
    f.write_all(b"fmt ")?;
    f.write_all(&16u32.to_le_bytes())?; // PCM chunk size
    f.write_all(&1u16.to_le_bytes())?; // AudioFormat = PCM
    f.write_all(&1u16.to_le_bytes())?; // Mono
    f.write_all(&sample_rate.to_le_bytes())?;
    f.write_all(&(sample_rate * 2).to_le_bytes())?; // ByteRate
    f.write_all(&2u16.to_le_bytes())?; // BlockAlign
    f.write_all(&16u16.to_le_bytes())?; // BitsPerSample
    f.write_all(b"data")?;
    f.write_all(&data_bytes.to_le_bytes())?;
    for &s in pcm {
        f.write_all(&s.to_le_bytes())?;
    }
    Ok(())
}
