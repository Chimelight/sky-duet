use crate::model::{
    AccidentalPolicy, DrumSimplifyLevel, DuetClip, MappingMode, ProjectMeta, SkyDuetProject,
    SourceKind, SourceNote, Track, TrackMapping, TrackRole, TuningConfig, MAJOR_SCALE_OFFSETS_15,
    SCHEMA_VERSION,
};
use midly::{MetaMessage, MidiMessage, Smf, Timing, TrackEventKind};
use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ImportError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("MIDI parse error: {0}")]
    MidiParse(String),
    #[error("Sky JSON parse error: {0}")]
    SkyJsonParse(String),
    #[error("encrypted Sky music sheet is not supported")]
    EncryptedSheet,
    #[error("no playable note tracks found in input file")]
    NoPlayableNotes,
}

pub trait ScoreImporter {
    fn import_bytes(&self, title_hint: &str, bytes: &[u8]) -> Result<SkyDuetProject, ImportError>;

    fn import_file(&self, path: &Path) -> Result<SkyDuetProject, ImportError> {
        let bytes = fs::read(path)?;
        let title_hint = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled");
        self.import_bytes(title_hint, &bytes)
    }
}

pub struct MidiImporter;

const DEFAULT_BPM: f64 = 120.0;
const MIN_VALID_BPM: f64 = 1.0;
const MAX_VALID_BPM: f64 = 999.0;
const DEFAULT_US_PER_BEAT: u32 = 500_000; // 120 BPM

#[derive(Debug, Clone, Copy)]
enum MidiTimingMode {
    Metrical { ticks_per_beat: f64 },
    Timecode { ticks_per_second: f64 },
}

fn sanitize_bpm(raw_bpm: f64) -> f64 {
    if !raw_bpm.is_finite() || raw_bpm <= 0.0 {
        return DEFAULT_BPM;
    }
    let clamped = raw_bpm.clamp(MIN_VALID_BPM, MAX_VALID_BPM);
    let rounded = (clamped * 10.0).round() / 10.0;
    if rounded.is_finite() {
        rounded.clamp(MIN_VALID_BPM, MAX_VALID_BPM)
    } else {
        DEFAULT_BPM
    }
}

#[derive(Debug, Clone)]
struct TempoPoint {
    tick: u64,
    us_per_beat: u32,
    time_ms: f64,
}

impl ScoreImporter for MidiImporter {
    fn import_bytes(&self, title_hint: &str, bytes: &[u8]) -> Result<SkyDuetProject, ImportError> {
        let smf = Smf::parse(bytes).map_err(|e| ImportError::MidiParse(e.to_string()))?;

        let timing_mode = match smf.header.timing {
            Timing::Metrical(tpb) => {
                let tpb_int = tpb.as_int();
                if tpb_int == 0 {
                    return Err(ImportError::MidiParse(
                        "MIDI header has invalid ticks-per-beat (0)".to_string(),
                    ));
                }
                MidiTimingMode::Metrical {
                    ticks_per_beat: tpb_int as f64,
                }
            }
            Timing::Timecode(fps, sub) => {
                let ticks_per_second = (fps.as_f32() as f64) * (sub as f64);
                if sub == 0 || !ticks_per_second.is_finite() || ticks_per_second <= 0.0 {
                    return Err(ImportError::MidiParse(
                        "MIDI header has invalid SMPTE timecode ticks-per-frame (0)".to_string(),
                    ));
                }
                MidiTimingMode::Timecode { ticks_per_second }
            }
        };

        // 1. Collect valid (non-zero) tempo changes across all tracks to build an accurate tick -> ms map.
        let mut raw_tempos: Vec<(u64, u32)> = Vec::new();
        for track in &smf.tracks {
            let mut abs_tick: u64 = 0;
            for ev in track {
                abs_tick = abs_tick.saturating_add(ev.delta.as_int() as u64);
                if let TrackEventKind::Meta(MetaMessage::Tempo(us)) = ev.kind {
                    let us_int = us.as_int();
                    if us_int > 0 {
                        raw_tempos.push((abs_tick, us_int));
                    }
                }
            }
        }
        raw_tempos.sort_by_key(|(tick, _)| *tick);
        let tempo_map = match timing_mode {
            MidiTimingMode::Metrical { ticks_per_beat } => {
                build_tempo_map(&raw_tempos, ticks_per_beat)
            }
            MidiTimingMode::Timecode { .. } => build_tempo_map(&raw_tempos, 480.0),
        };
        let initial_us = tempo_map
            .first()
            .map(|p| p.us_per_beat)
            .filter(|&us| us > 0)
            .unwrap_or(DEFAULT_US_PER_BEAT);
        let initial_bpm = sanitize_bpm(60_000_000.0 / (initial_us as f64));

        // 2. Parse each MIDI track into channel-separated note buckets (so Type 0 MIDI also splits Ch 10!).
        let mut parsed_tracks: Vec<Track> = Vec::new();
        let mut track_seq: usize = 0;

        for (t_idx, raw_track) in smf.tracks.iter().enumerate() {
            let mut abs_tick: u64 = 0;
            let mut track_name: Option<String> = None;
            let mut active_notes: HashMap<(u8, u8), Vec<(u64, u8)>> = HashMap::new();
            let mut pitched_notes: Vec<SourceNote> = Vec::new();
            let mut drum_notes: Vec<SourceNote> = Vec::new();
            let mut program_by_channel: HashMap<u8, u8> = HashMap::new();

            for ev in raw_track {
                abs_tick = abs_tick.saturating_add(ev.delta.as_int() as u64);
                match ev.kind {
                    TrackEventKind::Meta(MetaMessage::TrackName(name_bytes)) => {
                        if let Ok(s) = std::str::from_utf8(name_bytes) {
                            let trimmed = s.trim();
                            if !trimmed.is_empty() {
                                track_name = Some(trimmed.to_string());
                            }
                        }
                    }
                    TrackEventKind::Midi { channel, message } => {
                        let ch = channel.as_int();
                        match message {
                            MidiMessage::ProgramChange { program } => {
                                program_by_channel.insert(ch, program.as_int());
                            }
                            MidiMessage::NoteOn { key, vel } if vel.as_int() > 0 => {
                                active_notes
                                    .entry((ch, key.as_int()))
                                    .or_default()
                                    .push((abs_tick, vel.as_int()));
                            }
                            MidiMessage::NoteOff { key, .. } | MidiMessage::NoteOn { key, .. } => {
                                if let Some(stack) = active_notes.get_mut(&(ch, key.as_int())) {
                                    if let Some((start_tick, vel)) = stack.pop() {
                                        let start_ms =
                                            tick_to_ms(start_tick, &tempo_map, timing_mode);
                                        let end_ms = tick_to_ms(abs_tick, &tempo_map, timing_mode);
                                        let duration_ms = end_ms.saturating_sub(start_ms).max(40);
                                        if ch == 9 {
                                            drum_notes.push(SourceNote {
                                                time_ms: start_ms,
                                                duration_ms,
                                                midi: None,
                                                gm_drum: Some(key.as_int()),
                                                velocity: vel,
                                            });
                                        } else {
                                            pitched_notes.push(SourceNote {
                                                time_ms: start_ms,
                                                duration_ms,
                                                midi: Some(key.as_int()),
                                                gm_drum: None,
                                                velocity: vel,
                                            });
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    _ => {}
                }
            }

            if !pitched_notes.is_empty() {
                pitched_notes.sort_by_key(|n| (n.time_ms, n.midi.unwrap_or(0)));
                track_seq += 1;
                let primary_program = program_by_channel
                    .iter()
                    .find(|(&ch, _)| ch != 9)
                    .map(|(_, &p)| p);
                let (role, instrument_id) = classify_pitched_track(&pitched_notes, primary_program);
                let label = track_name
                    .clone()
                    .unwrap_or_else(|| format!("Track {}", t_idx + 1));
                parsed_tracks.push(Track {
                    id: format!("track_{}", track_seq),
                    name: label,
                    source_kind: SourceKind::Pitched,
                    role,
                    record_order: track_seq as u32,
                    is_anchor_track: false,
                    muted: false,
                    mapping: TrackMapping {
                        mode: MappingMode::Melody15Key,
                        target_instrument_id: instrument_id.to_string(),
                        octave_shift: 0,
                        lock_octave_shift: false,
                        drum_simplify_level: None,
                        drum_map: None,
                        melody_to_drum_strategy: None,
                    },
                    source_notes: pitched_notes,
                });
            }

            if !drum_notes.is_empty() {
                drum_notes.sort_by_key(|n| (n.time_ms, n.gm_drum.unwrap_or(0)));
                track_seq += 1;
                let label = track_name
                    .map(|n| format!("{} (Drums)", n))
                    .unwrap_or_else(|| format!("Drums Track {}", t_idx + 1));
                parsed_tracks.push(Track {
                    id: format!("track_{}", track_seq),
                    name: label,
                    source_kind: SourceKind::GmPercussion,
                    role: TrackRole::Percussion,
                    record_order: track_seq as u32,
                    is_anchor_track: false,
                    muted: false,
                    mapping: TrackMapping {
                        mode: MappingMode::GmDrum8Key,
                        target_instrument_id: "drum_prophecy".to_string(),
                        octave_shift: 0,
                        lock_octave_shift: false,
                        drum_simplify_level: Some(DrumSimplifyLevel::Medium),
                        drum_map: None,
                        melody_to_drum_strategy: None,
                    },
                    source_notes: drum_notes,
                });
            }
        }

        if parsed_tracks.is_empty() {
            return Err(ImportError::NoPlayableNotes);
        }

        let duration_ms = parsed_tracks
            .iter()
            .flat_map(|t| t.source_notes.iter())
            .map(|n| n.time_ms.saturating_add(n.duration_ms))
            .max()
            .unwrap_or(0);

        let track_count = parsed_tracks.len();
        let mut project = SkyDuetProject {
            schema_version: SCHEMA_VERSION.to_string(),
            meta: ProjectMeta {
                title: title_hint.to_string(),
                source_type: "midi".to_string(),
                bpm: initial_bpm,
                duration_ms,
                song_id: None,
                song_title: None,
                artist: None,
                arrangement_label: None,
            },
            tuning: TuningConfig {
                target_key: 0,
                accidental_policy: AccidentalPolicy::NearestDiatonic,
            },
            duet_clip: DuetClip::default_for_track_count(duration_ms, track_count),
            tracks: parsed_tracks,
        };

        assign_recommended_record_order(&mut project);
        Ok(project)
    }
}

fn build_tempo_map(raw_tempos: &[(u64, u32)], ticks_per_beat: f64) -> Vec<TempoPoint> {
    let mut map = Vec::new();
    let mut cur_tick: u64 = 0;
    let mut cur_us: u32 = DEFAULT_US_PER_BEAT;
    let mut cur_ms: f64 = 0.0;

    if let Some(&(_, first_us)) = raw_tempos.iter().find(|&&(tick, us)| tick == 0 && us > 0) {
        cur_us = first_us;
    }
    map.push(TempoPoint {
        tick: 0,
        us_per_beat: cur_us,
        time_ms: 0.0,
    });

    for &(tick, us) in raw_tempos {
        if tick == 0 || us == 0 {
            continue;
        }
        let dt_ticks = tick.saturating_sub(cur_tick) as f64;
        let delta_ms = (dt_ticks / ticks_per_beat) * (cur_us as f64) / 1000.0;
        if delta_ms.is_finite() && delta_ms >= 0.0 {
            cur_ms += delta_ms;
        }
        cur_tick = tick;
        cur_us = us;
        map.push(TempoPoint {
            tick,
            us_per_beat: us,
            time_ms: cur_ms,
        });
    }
    map
}

fn tick_to_ms(tick: u64, tempo_map: &[TempoPoint], timing_mode: MidiTimingMode) -> u64 {
    let ms = match timing_mode {
        MidiTimingMode::Metrical { ticks_per_beat } => {
            let idx = match tempo_map.binary_search_by_key(&tick, |p| p.tick) {
                Ok(i) => i,
                Err(i) => i.saturating_sub(1),
            };
            let tp = &tempo_map[idx];
            let dt_ticks = tick.saturating_sub(tp.tick) as f64;
            tp.time_ms + (dt_ticks / ticks_per_beat) * (tp.us_per_beat as f64) / 1000.0
        }
        MidiTimingMode::Timecode { ticks_per_second } => (tick as f64) * 1_000.0 / ticks_per_second,
    };
    if !ms.is_finite() || ms <= 0.0 {
        0
    } else if ms >= u64::MAX as f64 {
        u64::MAX
    } else {
        ms.round() as u64
    }
}

fn classify_pitched_track(notes: &[SourceNote], program: Option<u8>) -> (TrackRole, &'static str) {
    let avg_midi = notes
        .iter()
        .filter_map(|n| n.midi.map(|m| m as f64))
        .sum::<f64>()
        / (notes.len().max(1) as f64);

    if let Some(p) = program {
        match p {
            // Bowed strings: Violin / Viola / Cello / Contrabass / Strings
            40 => return (TrackRole::Melody, "violin_triumph"),
            41..=43 | 48..=51 => {
                return if avg_midi < 55.0 {
                    (TrackRole::Bass, "cello")
                } else {
                    (TrackRole::Melody, "violin_triumph")
                };
            }
            // Bass
            32..=39 => return (TrackRole::Bass, "contrabass"),
            // Acoustic / Electric Guitar
            24..=25 => return (TrackRole::Harmony, "guitar_acoustic"),
            26..=31 => return (TrackRole::Melody, "guitar_electric"),
            // Harp
            46 => return (TrackRole::Harmony, "harp"),
            // Flute / Reed
            64..=67 => return (TrackRole::Melody, "saxophone_triumph"),
            72..=79 => return (TrackRole::Melody, "flute"),
            // Brass
            56..=63 => {
                return if avg_midi < 56.0 {
                    (TrackRole::Bass, "horn")
                } else {
                    (TrackRole::Melody, "piano_standard")
                };
            }
            // Choir / Voice
            52..=54 => return (TrackRole::Melody, "voice_aurora"),
            _ => {}
        }
    }

    if avg_midi < 50.0 {
        (TrackRole::Bass, "cello")
    } else if avg_midi < 62.0 {
        (TrackRole::Harmony, "piano_standard")
    } else {
        (TrackRole::Melody, "piano_standard")
    }
}

/// Assigns recommended recording order so the earliest-sounding track becomes Anchor Track #1.
pub fn assign_recommended_record_order(project: &mut SkyDuetProject) {
    let mut order_keys: Vec<(usize, u64, u8)> = project
        .tracks
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let first = t
                .source_notes
                .iter()
                .map(|n| n.time_ms)
                .min()
                .unwrap_or(u64::MAX);
            // Tie-breaker: prefer clear-attack piano/melody over sustain/percussion as Anchor #1
            let attack_priority = match t.role {
                TrackRole::Melody => 0,
                TrackRole::Harmony => 1,
                TrackRole::Percussion => 2,
                TrackRole::Bass => 3,
            };
            (i, first, attack_priority)
        })
        .collect();

    order_keys.sort_by_key(|&(_, first, prio)| (first, prio));
    for (rank, (idx, _, _)) in order_keys.into_iter().enumerate() {
        project.tracks[idx].record_order = (rank + 1) as u32;
        project.tracks[idx].is_anchor_track = rank == 0;
    }
}

// ---------- Sky Studio JSON Importer ----------

pub struct SkyJsonImporter;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkyStudioSong {
    name: Option<String>,
    bpm: Option<f64>,
    pitch_level: Option<u8>,
    is_encrypted: Option<bool>,
    song_notes: Vec<SkyStudioNote>,
}

#[derive(Debug, Deserialize)]
struct SkyStudioNote {
    time: u64,
    key: String,
}

impl ScoreImporter for SkyJsonImporter {
    fn import_bytes(&self, title_hint: &str, bytes: &[u8]) -> Result<SkyDuetProject, ImportError> {
        let text = std::str::from_utf8(bytes)
            .map_err(|e| ImportError::SkyJsonParse(e.to_string()))?
            .trim();

        let song: SkyStudioSong = if text.starts_with('[') {
            let mut list: Vec<SkyStudioSong> =
                serde_json::from_str(text).map_err(|e| ImportError::SkyJsonParse(e.to_string()))?;
            if list.is_empty() {
                return Err(ImportError::NoPlayableNotes);
            }
            list.remove(0)
        } else {
            serde_json::from_str(text).map_err(|e| ImportError::SkyJsonParse(e.to_string()))?
        };

        if song.is_encrypted.unwrap_or(false) {
            return Err(ImportError::EncryptedSheet);
        }

        let target_key = song.pitch_level.unwrap_or(0) % 12;
        let mut notes: Vec<SourceNote> = Vec::new();
        for sn in &song.song_notes {
            if let Some(key_idx) = parse_sky_key(&sn.key) {
                if (key_idx as usize) < MAJOR_SCALE_OFFSETS_15.len() {
                    let midi = 60 + target_key + MAJOR_SCALE_OFFSETS_15[key_idx as usize];
                    notes.push(SourceNote {
                        time_ms: sn.time,
                        duration_ms: 150,
                        midi: Some(midi),
                        gm_drum: None,
                        velocity: 96,
                    });
                }
            }
        }

        if notes.is_empty() {
            return Err(ImportError::NoPlayableNotes);
        }
        notes.sort_by_key(|n| (n.time_ms, n.midi.unwrap_or(0)));
        let duration_ms = notes
            .iter()
            .map(|n| n.time_ms.saturating_add(n.duration_ms))
            .max()
            .unwrap_or(0);

        let project = SkyDuetProject {
            schema_version: SCHEMA_VERSION.to_string(),
            meta: ProjectMeta {
                title: song.name.unwrap_or_else(|| title_hint.to_string()),
                source_type: "sky_json".to_string(),
                bpm: sanitize_bpm(song.bpm.unwrap_or(DEFAULT_BPM)),
                duration_ms,
                song_id: None,
                song_title: None,
                artist: None,
                arrangement_label: None,
            },
            tuning: TuningConfig {
                target_key,
                accidental_policy: AccidentalPolicy::NearestDiatonic,
            },
            duet_clip: DuetClip::full_song_for_duration(duration_ms),
            tracks: vec![Track {
                id: "track_1".to_string(),
                name: "Sky Sheet Track".to_string(),
                source_kind: SourceKind::Pitched,
                role: TrackRole::Melody,
                record_order: 1,
                is_anchor_track: true,
                muted: false,
                mapping: TrackMapping {
                    mode: MappingMode::Melody15Key,
                    target_instrument_id: "piano_standard".to_string(),
                    octave_shift: 0,
                    lock_octave_shift: false,
                    drum_simplify_level: None,
                    drum_map: None,
                    melody_to_drum_strategy: None,
                },
                source_notes: notes,
            }],
        };

        Ok(project)
    }
}

fn parse_sky_key(key: &str) -> Option<u8> {
    // Supports "1Key0".."1Key14" or "2Key0".."2Key14"
    let pos = key.find("Key")?;
    key[pos + 3..].parse::<u8>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use midly::{Format, Fps, Header, TrackEvent};

    fn build_single_note_midi(timing: Timing, tempo_us: Option<u32>) -> Vec<u8> {
        let mut track: Vec<TrackEvent> = Vec::new();
        if let Some(us) = tempo_us {
            track.push(TrackEvent {
                delta: 0.into(),
                kind: TrackEventKind::Meta(MetaMessage::Tempo(us.into())),
            });
        }
        track.push(TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Midi {
                channel: 0.into(),
                message: MidiMessage::NoteOn {
                    key: 60.into(),
                    vel: 96.into(),
                },
            },
        });
        track.push(TrackEvent {
            delta: 480.into(),
            kind: TrackEventKind::Midi {
                channel: 0.into(),
                message: MidiMessage::NoteOff {
                    key: 60.into(),
                    vel: 0.into(),
                },
            },
        });
        track.push(TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::EndOfTrack),
        });

        let smf = Smf {
            header: Header {
                format: Format::SingleTrack,
                timing,
            },
            tracks: vec![track],
        };
        let mut bytes = Vec::new();
        smf.write(&mut bytes).expect("write test midi");
        bytes
    }

    #[test]
    fn test_issue_112_midi_tempo_zero_and_invalid_timing_guards() {
        // 1. MetaMessage::Tempo(0) must NOT produce Infinite BPM or serialize "bpm":null
        let tempo_zero_midi = build_single_note_midi(Timing::Metrical(480.into()), Some(0));
        let proj = MidiImporter
            .import_bytes("Tempo Zero", &tempo_zero_midi)
            .expect("Tempo(0) should fall back cleanly to default BPM");
        assert!(proj.meta.bpm.is_finite());
        assert_eq!(proj.meta.bpm, 120.0);
        let serialized = serde_json::to_string(&proj).expect("serialize project");
        assert!(
            !serialized.contains("\"bpm\":null"),
            "serialized project must never contain bpm:null"
        );
        let roundtrip: SkyDuetProject =
            serde_json::from_str(&serialized).expect("roundtrip deserialize");
        assert_eq!(roundtrip.meta.bpm, 120.0);

        // 2. Extreme Tempo(1) (= 60,000,000 BPM) must be clamped into 1.0..=999.0
        let extreme_tempo_midi = build_single_note_midi(Timing::Metrical(480.into()), Some(1));
        let clamped = MidiImporter
            .import_bytes("Extreme Tempo", &extreme_tempo_midi)
            .expect("extreme tempo should clamp safely");
        assert!(clamped.meta.bpm.is_finite());
        assert!((1.0..=999.0).contains(&clamped.meta.bpm));
        assert_eq!(clamped.meta.bpm, 999.0);

        // 3. Timing::Metrical(0) (tpb == 0) must be rejected safely
        let tpb_zero_midi = build_single_note_midi(Timing::Metrical(0.into()), Some(500_000));
        let err = MidiImporter
            .import_bytes("Zero TPB", &tpb_zero_midi)
            .expect_err("tpb == 0 must be rejected");
        assert!(matches!(err, ImportError::MidiParse(_)));

        // 4. Timing::Timecode with sub == 0 must be rejected safely
        let bad_timecode_midi =
            build_single_note_midi(Timing::Timecode(Fps::Fps25, 0), Some(500_000));
        let err = MidiImporter
            .import_bytes("Bad Timecode", &bad_timecode_midi)
            .expect_err("Timecode with sub == 0 must be rejected");
        assert!(matches!(err, ImportError::MidiParse(_)));

        // 5. Valid Timing::Timecode (25 fps * 4 sub = 100 ticks/s -> 480 ticks = 4800ms)
        let ok_timecode_midi = build_single_note_midi(Timing::Timecode(Fps::Fps25, 4), Some(0));
        let tc_proj = MidiImporter
            .import_bytes("Valid Timecode", &ok_timecode_midi)
            .expect("valid SMPTE timecode MIDI should import cleanly");
        assert_eq!(tc_proj.meta.bpm, 120.0);
        assert_eq!(tc_proj.tracks[0].source_notes[0].duration_ms, 4_800);
    }

    #[test]
    fn test_issue_112_sky_json_invalid_bpm_is_sanitized() {
        for (raw_bpm, expected_bpm) in [
            ("0", 120.0),
            ("-45", 120.0),
            ("0.2", 1.0),
            ("999999", 999.0),
            ("1e308", 999.0),
        ] {
            let json = format!(
                r#"[{{"name":"Bad BPM","bpm":{},"pitchLevel":0,"isEncrypted":false,"songNotes":[{{"time":0,"key":"1Key0"}}]}}]"#,
                raw_bpm
            );
            let proj = SkyJsonImporter
                .import_bytes("Bad BPM", json.as_bytes())
                .expect("SkyJSON with abnormal BPM should sanitize cleanly");
            assert!(proj.meta.bpm.is_finite());
            assert_eq!(proj.meta.bpm, expected_bpm);
            let serialized = serde_json::to_string(&proj).expect("serialize SkyJSON project");
            assert!(!serialized.contains("\"bpm\":null"));
        }
    }
}
