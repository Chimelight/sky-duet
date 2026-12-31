pub mod dsp;
pub mod highlight;
pub mod importer;
pub mod instruments;
pub mod mapper;
pub mod model;
pub mod splitter;
pub mod synth;

#[cfg(test)]
mod tests {
    use crate::dsp::{
        analyze_signal_level, detect_pitch_yin, detect_pitch_yin_robust, detect_sustain_capability,
        detect_sustain_capability_ab, midi_to_freq, AudioSyncTrigger, CalibrationError,
    };
    use crate::highlight::{
        apply_clip_scene_mode, recommend_highlights, recommend_highlights_for_window,
    };
    use crate::importer::{MidiImporter, ScoreImporter, SkyJsonImporter};
    use crate::instruments::InstrumentRegistry;
    use crate::mapper::{
        find_optimal_major_key, map_track, refresh_clip_anchor_order, slice_and_trim_tracks,
    };
    use crate::model::{
        fit_clip_range_for_window, AccidentalPolicy, ClipRange, ClipSceneMode, DrumSimplifyLevel,
        InstrumentArchetype, InstrumentProfile, MappingMode, MelodyToDrumStrategy, SourceKind,
        SourceNote, Track, TrackMapping, TrackRole, TuningConfig, HARMONY_HALL_LIMIT_MS,
        SCHEMA_VERSION, SHARED_MEMORY_LIMIT_MS,
    };
    use crate::splitter::{duplicate_track, solo_mixdown, split_single_track_piano};
    use midly::{
        Format, Header, MetaMessage, MidiMessage, Smf, Timing, TrackEvent, TrackEventKind,
    };
    use std::f64::consts::PI;

    fn make_test_midi_bytes() -> Vec<u8> {
        // Construct a realistic 140-second F Major multi-track MIDI (120 BPM, 480 TPB)
        // Structure: Intro (0-20s sparse), Verse (20-52s), Chorus 1 (52-84s dense + drums + violin),
        //            Verse 2 (84-108s), Chorus 2 (108-140s exact repeat of Chorus 1)
        let tpb = 480u16;
        let beat = tpb as u32; // 500ms at 120 BPM

        // F Major scale MIDI notes: F4=65, G4=67, A4=69, Bb4=70, C5=72, D5=74, E5=76, F5=77
        let chorus_melody = [
            65u8, 69, 72, 77, 76, 74, 72, 69, 70, 69, 67, 65, 67, 69, 72, 70,
        ];
        let verse_melody = [65u8, 67, 69, 65, 67, 69, 70, 69];

        // Track 0: Tempo + Piano
        let mut t0: Vec<TrackEvent> = vec![
            TrackEvent {
                delta: 0.into(),
                kind: TrackEventKind::Meta(MetaMessage::TrackName(b"Piano Main")),
            },
            TrackEvent {
                delta: 0.into(),
                kind: TrackEventKind::Meta(MetaMessage::Tempo(500_000.into())), // 120 BPM
            },
            TrackEvent {
                delta: 0.into(),
                kind: TrackEventKind::Midi {
                    channel: 0.into(),
                    message: MidiMessage::ProgramChange { program: 0.into() },
                },
            },
        ];

        // Add notes at absolute beats then convert to deltas
        let mut piano_abs: Vec<(u32, u32, u8)> = Vec::new(); // (start_tick, dur_tick, midi)
                                                             // Intro (beats 0..40, sparse half notes)
        for b in (0..40).step_by(4) {
            piano_abs.push((b * beat, beat * 2, 65));
        }
        // Verse 1 (beats 40..104)
        for i in 0..64 {
            let note = verse_melody[i % verse_melody.len()];
            piano_abs.push(((40 + i as u32) * beat, beat, note));
        }
        // Chorus 1 (beats 104..168, 8th-note melody + chord accompaniment)
        for i in 0..128 {
            let note = chorus_melody[i % chorus_melody.len()];
            let tick = 104 * beat + (i as u32) * (beat / 2);
            piano_abs.push((tick, beat / 2, note));
            if i % 4 == 0 {
                piano_abs.push((tick, beat * 2, 53)); // F3 bass
                piano_abs.push((tick, beat * 2, 57)); // A3
                piano_abs.push((tick, beat * 2, 60)); // C4
            }
        }
        // Verse 2 (beats 168..216)
        for i in 0..48 {
            let note = verse_melody[i % verse_melody.len()];
            piano_abs.push(((168 + i as u32) * beat, beat, note));
        }
        // Chorus 2 (beats 216..280, repeats Chorus 1)
        for i in 0..128 {
            let note = chorus_melody[i % chorus_melody.len()];
            let tick = 216 * beat + (i as u32) * (beat / 2);
            piano_abs.push((tick, beat / 2, note));
            if i % 4 == 0 {
                piano_abs.push((tick, beat * 2, 53));
                piano_abs.push((tick, beat * 2, 57));
                piano_abs.push((tick, beat * 2, 60));
            }
        }
        append_abs_notes(&mut t0, 0, &piano_abs);
        t0.push(TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::EndOfTrack),
        });

        // Track 1: Drums (Ch 10 -> index 9) during Chorus 1 & Chorus 2
        let mut t1: Vec<TrackEvent> = vec![TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::TrackName(b"Drum Kit")),
        }];
        let mut drum_abs: Vec<(u32, u32, u8)> = Vec::new();
        for &chorus_start in &[104u32, 216u32] {
            for b in 0..64u32 {
                let tick = (chorus_start + b) * beat;
                if b % 2 == 0 {
                    drum_abs.push((tick, beat / 4, 36)); // Kick
                } else {
                    drum_abs.push((tick, beat / 4, 38)); // Snare
                }
                // Rapid 16th hi-hats to test Medium simplification
                for sub in 0..4u32 {
                    drum_abs.push((tick + sub * (beat / 4), beat / 8, 42));
                }
            }
        }
        append_abs_notes(&mut t1, 9, &drum_abs);
        t1.push(TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::EndOfTrack),
        });

        // Track 2: Violin (Program 40, sustaining long notes) during Chorus 1 & 2
        let mut t2: Vec<TrackEvent> = vec![
            TrackEvent {
                delta: 0.into(),
                kind: TrackEventKind::Meta(MetaMessage::TrackName(b"Violin Lead")),
            },
            TrackEvent {
                delta: 0.into(),
                kind: TrackEventKind::Midi {
                    channel: 1.into(),
                    message: MidiMessage::ProgramChange { program: 40.into() },
                },
            },
        ];
        let mut violin_abs: Vec<(u32, u32, u8)> = Vec::new();
        for &chorus_start in &[104u32, 216u32] {
            for i in 0..16u32 {
                let tick = (chorus_start + i * 4) * beat;
                // Deliberate back-to-back identical note F5 (77) to verify sustain gap enforcement
                let pitch = 77u8;
                violin_abs.push((tick, beat * 4, pitch));
            }
        }
        append_abs_notes(&mut t2, 1, &violin_abs);
        t2.push(TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::EndOfTrack),
        });

        let smf = Smf {
            header: Header {
                format: Format::Parallel,
                timing: Timing::Metrical(tpb.into()),
            },
            tracks: vec![t0, t1, t2],
        };
        let mut buf = Vec::new();
        smf.write(&mut buf).unwrap();
        buf
    }

    fn append_abs_notes<'a>(
        track: &mut Vec<TrackEvent<'a>>,
        channel: u8,
        notes: &[(u32, u32, u8)],
    ) {
        let mut raw: Vec<(u32, bool, u8)> = Vec::with_capacity(notes.len() * 2);
        for &(start, dur, key) in notes {
            raw.push((start, true, key));
            raw.push((start + dur, false, key));
        }
        raw.sort_by_key(|&(t, is_on, k)| (t, is_on, k)); // NoteOff before NoteOn at same tick

        let mut last_tick = 0u32;
        for (tick, is_on, key) in raw {
            let delta = tick.saturating_sub(last_tick);
            last_tick = tick;
            let message = if is_on {
                MidiMessage::NoteOn {
                    key: key.into(),
                    vel: 96.into(),
                }
            } else {
                MidiMessage::NoteOff {
                    key: key.into(),
                    vel: 0.into(),
                }
            };
            track.push(TrackEvent {
                delta: delta.into(),
                kind: TrackEventKind::Midi {
                    channel: channel.into(),
                    message,
                },
            });
        }
    }

    #[test]
    fn test_instrument_registry_and_custom_registration() {
        let mut reg = InstrumentRegistry::load_embedded().expect("load embedded instruments");
        assert_eq!(
            reg.len(),
            37,
            "expected exactly 37 calibrated built-in Sky instruments"
        );
        for inst in reg.list() {
            assert_eq!(
                inst.icon_asset.as_deref(),
                Some(format!("{}.webp", inst.id).as_str()),
                "instrument '{}' must declare matching iconAsset",
                inst.id
            );
        }

        assert!(reg.get("piano_standard").is_some());
        assert!(reg.get("piano_upright").is_some());
        assert!(reg.get("piano_duets_grand").is_some());
        assert!(reg.get("cello_duets").unwrap().supports_sustain);
        assert!(reg.get("violin_triumph").unwrap().supports_sustain);
        assert!(reg.get("harmonica").unwrap().supports_sustain);
        assert!(!reg.get("flute_transverse").unwrap().supports_sustain);
        assert!(!reg.get("ocarina").unwrap().supports_sustain);
        assert!(!reg.get("ocarina_manta").unwrap().supports_sustain);

        let sustain_ids: Vec<&str> = reg
            .list()
            .into_iter()
            .filter(|i| i.supports_sustain)
            .map(|i| i.id.as_str())
            .collect();
        assert_eq!(
            sustain_ids.len(),
            8,
            "expected exactly 8 empirically verified sustain instruments, got {:?}",
            sustain_ids
        );
        for expected in [
            "cello",
            "cello_duets",
            "guitar_electric",
            "guitar_blue_electric",
            "saxophone_triumph",
            "violin_triumph",
            "voice_aurora",
            "harmonica",
        ] {
            let inst = reg.get(expected).expect("expected sustain instrument");
            assert!(inst.supports_sustain, "{} should support sustain", expected);
            assert_eq!(inst.archetype, InstrumentArchetype::Melody15KeySustain);
        }
        assert_eq!(reg.get("drum_prophecy").unwrap().key_count, 8);
        assert_eq!(reg.get("drum_fortune").unwrap().key_count, 8);
        assert_eq!(reg.get("cymbals").unwrap().key_count, 8);
        assert_eq!(reg.get("bell_small").unwrap().key_count, 8);
        assert_eq!(reg.get("bell_large").unwrap().key_count, 8);
        assert_eq!(reg.get("handpan_triumph").unwrap().key_count, 8);
        assert_eq!(
            reg.get("handpan_triumph")
                .unwrap()
                .custom_pitches_c
                .as_deref(),
            Some([50, 57, 60, 62, 65, 67, 69, 72].as_slice())
        );

        // Legacy instrument ID aliases resolve smoothly to calibrated built-in IDs
        assert_eq!(reg.get("piano_rhythm").unwrap().id, "guitar_rhythm");
        assert_eq!(reg.get("harp_bass").unwrap().id, "harp_fledgling");
        assert_eq!(reg.get("drum_large").unwrap().id, "drum_fortune");
        assert_eq!(reg.get("synth_keyboard").unwrap().id, "piano_standard");
        assert_eq!(reg.get("oboe").unwrap().id, "flute_transverse");

        // Register a brand new seasonal instrument dynamically
        reg.register_custom(InstrumentProfile {
            id: "custom_season_harp".to_string(),
            name_zh: "新季节竖琴".to_string(),
            name_en: "New Season Harp".to_string(),
            archetype: InstrumentArchetype::Melody15KeyNonsustain,
            key_count: 15,
            base_octave: 4,
            min_midi_c: 60,
            max_midi_c: 84,
            custom_pitches_c: None,
            supports_sustain: false,
            recommended_roles: vec!["melody".to_string()],
            synth_timbre: "plucked_warm".to_string(),
            verified_on_steam: true,
            icon_asset: None,
        });
        assert!(reg.get("custom_season_harp").is_some());
    }

    #[test]
    fn test_full_midi_import_key_detection_highlight_and_mapping() {
        let reg = InstrumentRegistry::load_embedded().unwrap();
        let midi_bytes = make_test_midi_bytes();
        let mut project = MidiImporter
            .import_bytes("Test F-Major Song", &midi_bytes)
            .expect("import MIDI");

        assert_eq!(project.tracks.len(), 3);
        assert_eq!(project.tracks[1].source_kind, SourceKind::GmPercussion);
        assert_eq!(
            project.tracks[2].mapping.target_instrument_id,
            "violin_triumph"
        );

        // 1. Optimal key detection should discover F Major (key_index = 5) with 100% hit rate
        let key_analysis = find_optimal_major_key(&project.tracks);
        assert_eq!(key_analysis.best_key, 5, "Expected F Major (5)");
        assert!((key_analysis.best_hit_rate - 1.0).abs() < 1e-6);
        project.tuning.target_key = key_analysis.best_key;

        // 2. Highlight detection defaults to Shared Memory 120s (115s effective window) on multi-track
        assert_eq!(project.schema_version, SCHEMA_VERSION);
        assert_eq!(project.duet_clip.max_limit_ms, SHARED_MEMORY_LIMIT_MS);
        assert_eq!(project.effective_scene_mode(), ClipSceneMode::SharedMemory);

        let highlights_120s = recommend_highlights(&project, 3);
        assert!(!highlights_120s.is_empty());
        assert_eq!(
            highlights_120s[0].end_ms - highlights_120s[0].start_ms,
            115_000
        );

        // And Harmony Hall 60s (55s effective window) via recommend_highlights_for_window hits Chorus 1 or 2
        let highlights = recommend_highlights_for_window(&project, 55_000, 3);
        assert!(!highlights.is_empty());
        assert_eq!(highlights[0].end_ms - highlights[0].start_ms, 55_000);
        // Best highlight should overlap heavily with Chorus 1 (52s-84s) or Chorus 2 (108s-140s)
        let top = &highlights[0];
        let hits_chorus = (top.start_ms <= 65_000 && top.end_ms >= 80_000)
            || (top.start_ms <= 115_000 && top.end_ms >= 135_000);
        assert!(hits_chorus, "Top highlight {:?} should cover chorus", top);

        project.duet_clip.start_ms = top.start_ms;
        project.duet_clip.end_ms = top.end_ms;
        let anchor = refresh_clip_anchor_order(&mut project);
        assert!(anchor.is_some());

        // 3. Slice & trim tracks, verify violin sustain gap enforcement (>= 35ms)
        let (sliced, _trimmed) = slice_and_trim_tracks(&project.tracks, top.start_ms, top.end_ms);
        let violin_inst = reg.get("violin_triumph").unwrap();
        let violin_rep = map_track(&sliced[2], violin_inst, &project.tuning, 120.0, 35);
        assert!(!violin_rep.events.is_empty());
        for pair in violin_rep.events.windows(2) {
            if pair[0].key_index == pair[1].key_index {
                let gap = pair[1]
                    .time_ms
                    .saturating_sub(pair[0].time_ms + pair[0].duration_ms);
                assert!(
                    gap >= 35,
                    "Expected sustain release gap >= 35ms, got {}",
                    gap
                );
            }
        }

        // 4. Drum simplification: Medium should emit fewer hi-hat events than Full
        let drum_inst = reg.get("drum_prophecy").unwrap();
        let mut drum_full = sliced[1].clone();
        drum_full.mapping.drum_simplify_level = Some(DrumSimplifyLevel::Full);
        let rep_full = map_track(&drum_full, drum_inst, &project.tuning, 120.0, 35);

        let mut drum_med = sliced[1].clone();
        drum_med.mapping.drum_simplify_level = Some(DrumSimplifyLevel::Medium);
        let rep_med = map_track(&drum_med, drum_inst, &project.tuning, 120.0, 35);
        assert!(rep_med.mapped_notes < rep_full.mapped_notes);

        // 5. Duplicate melody track and remap to 8-key Drum (melody_to_drum_8key!)
        let mut drum_melody = duplicate_track(&sliced[0], "track_drum_melody", "全鼓主旋律");
        drum_melody.mapping.mode = MappingMode::MelodyToDrum8Key;
        drum_melody.mapping.target_instrument_id = "drum_prophecy".to_string();
        drum_melody.mapping.melody_to_drum_strategy = Some(MelodyToDrumStrategy::PitchBuckets);
        let rep_drum_mel = map_track(&drum_melody, drum_inst, &project.tuning, 120.0, 35);
        assert!(!rep_drum_mel.events.is_empty());
        assert!(rep_drum_mel.events.iter().all(|e| e.key_index <= 7));

        drum_melody.mapping.melody_to_drum_strategy = Some(MelodyToDrumStrategy::BeatAccent);
        let rep_drum_beat = map_track(&drum_melody, drum_inst, &project.tuning, 120.0, 35);
        assert!(!rep_drum_beat.events.is_empty());
        assert!(rep_drum_beat.events.iter().all(|e| e.key_index <= 7));

        // 6. Verify .skyduet v1.2 JSON roundtrip serialization
        let serialized = serde_json::to_string_pretty(&project).unwrap();
        assert!(serialized.contains("\"schemaVersion\": \"1.2\""));
        let roundtrip: crate::model::SkyDuetProject = serde_json::from_str(&serialized).unwrap();
        assert_eq!(roundtrip.tracks.len(), project.tracks.len());
    }

    #[test]
    fn test_schema_v1_2_dual_scene_slots_tail_fit_and_legacy_v1_1_compat_issue_76() {
        let midi_bytes = make_test_midi_bytes(); // 140s, 3 tracks
        let mut project = MidiImporter
            .import_bytes("Dual Scene Song", &midi_bytes)
            .expect("import multi-track MIDI");

        // Multi-track import defaults to SharedMemory 120s (115s effective)
        assert_eq!(project.schema_version, "1.2");
        assert_eq!(project.duet_clip.max_limit_ms, SHARED_MEMORY_LIMIT_MS);
        assert_eq!(project.duet_clip.effective_window_ms(), 115_000);
        assert_eq!(project.effective_scene_mode(), ClipSceneMode::SharedMemory);

        // Single-track SkyJSON import defaults to FullSong (unclipped)
        let single_json = r#"[{"name":"Solo Star","bpm":100,"pitchLevel":0,"isEncrypted":false,"songNotes":[{"time":0,"key":"1Key0"},{"time":130000,"key":"1Key4"}]}]"#;
        let single_proj = SkyJsonImporter
            .import_bytes("Solo Star", single_json.as_bytes())
            .expect("import single-track SkyJSON");
        assert_eq!(single_proj.schema_version, "1.2");
        assert_eq!(single_proj.effective_scene_mode(), ClipSceneMode::FullSong);
        assert_eq!(single_proj.duet_clip.start_ms, 0);
        assert_eq!(single_proj.duet_clip.end_ms, single_proj.meta.duration_ms);

        // User adjusts 120s Shared Memory clip to [10_000, 125_000]
        project.duet_clip.start_ms = 10_000;
        project.duet_clip.end_ms = 125_000;
        project.duet_clip.shared_memory_clip = Some(ClipRange {
            start_ms: 10_000,
            end_ms: 125_000,
        });

        // Switch 120s -> 60s Harmony Hall (first time): saves 120s slot and auto-recommends 55s highlight
        apply_clip_scene_mode(&mut project, ClipSceneMode::HarmonyHall, None);
        assert_eq!(project.effective_scene_mode(), ClipSceneMode::HarmonyHall);
        assert_eq!(project.duet_clip.max_limit_ms, HARMONY_HALL_LIMIT_MS);
        assert_eq!(
            project.duet_clip.end_ms - project.duet_clip.start_ms,
            55_000
        );
        assert_eq!(
            project.duet_clip.shared_memory_clip,
            Some(ClipRange {
                start_ms: 10_000,
                end_ms: 125_000
            })
        );
        assert!(project.duet_clip.harmony_hall_clip.is_some());

        // User tweaks 60s Harmony Hall clip to [60_000, 115_000]
        project.duet_clip.start_ms = 60_000;
        project.duet_clip.end_ms = 115_000;

        // Switch 60s -> 120s Shared Memory: saves 60s slot & restores 120s slot verbatim!
        apply_clip_scene_mode(&mut project, ClipSceneMode::SharedMemory, None);
        assert_eq!(project.duet_clip.start_ms, 10_000);
        assert_eq!(project.duet_clip.end_ms, 125_000);
        assert_eq!(
            project.duet_clip.harmony_hall_clip,
            Some(ClipRange {
                start_ms: 60_000,
                end_ms: 115_000
            })
        );

        // Switch back 120s -> 60s: restores [60_000, 115_000] verbatim!
        apply_clip_scene_mode(&mut project, ClipSceneMode::HarmonyHall, None);
        assert_eq!(project.duet_clip.start_ms, 60_000);
        assert_eq!(project.duet_clip.end_ms, 115_000);

        // Switch to FullSong -> unclipped 0..duration_ms without wiping either remembered slot
        apply_clip_scene_mode(&mut project, ClipSceneMode::FullSong, None);
        assert_eq!(project.effective_scene_mode(), ClipSceneMode::FullSong);
        assert_eq!(project.duet_clip.start_ms, 0);
        assert_eq!(project.duet_clip.end_ms, project.meta.duration_ms);
        assert_eq!(
            project.duet_clip.shared_memory_clip,
            Some(ClipRange {
                start_ms: 10_000,
                end_ms: 125_000
            })
        );
        assert_eq!(
            project.duet_clip.harmony_hall_clip,
            Some(ClipRange {
                start_ms: 60_000,
                end_ms: 115_000
            })
        );

        // Expanding window near song tail shifts start_ms backward to keep full effective window
        let fitted = fit_clip_range_for_window(150_000, 180_000, 115_000);
        assert_eq!(
            fitted,
            ClipRange {
                start_ms: 65_000,
                end_ms: 180_000
            }
        );

        // Degenerate buffer config (effective_window == 0) must clamp to MIN_EFFECTIVE_CLIP_WINDOW_MS (10s), never 0ms
        let degenerate = fit_clip_range_for_window(50_000, 180_000, 0);
        assert_eq!(
            degenerate,
            ClipRange {
                start_ms: 50_000,
                end_ms: 60_000
            }
        );

        // Legacy v1.1 JSON without sceneMode/slots/songMeta deserializes cleanly (NG-6)
        let legacy_v1_1_duet = r#"{
            "schemaVersion": "1.1",
            "meta": { "title": "Legacy Duet", "sourceType": "midi", "bpm": 120.0, "durationMs": 140000 },
            "playMode": "duet",
            "tuning": { "targetKey": 5, "accidentalPolicy": "nearest_diatonic" },
            "duetClip": { "maxLimitMs": 60000, "leadBufferMs": 2000, "tailBufferMs": 3000, "startMs": 42000, "endMs": 97000 },
            "tracks": []
        }"#;
        let parsed_duet: crate::model::SkyDuetProject =
            serde_json::from_str(legacy_v1_1_duet).expect("legacy v1.1 duet must deserialize");
        assert_eq!(parsed_duet.effective_scene_mode(), ClipSceneMode::Custom);
        assert_eq!(parsed_duet.duet_clip.max_limit_ms, 60_000);
        assert_eq!(parsed_duet.duet_clip.start_ms, 42_000);
        assert_eq!(parsed_duet.duet_clip.end_ms, 97_000);
        assert_eq!(parsed_duet.meta.song_id, None);

        let legacy_v1_1_solo = r#"{
            "schemaVersion": "1.1",
            "meta": { "title": "Legacy Solo", "sourceType": "sky_json", "bpm": 120.0, "durationMs": 140000 },
            "playMode": "solo",
            "tuning": { "targetKey": 0, "accidentalPolicy": "nearest_diatonic" },
            "duetClip": { "maxLimitMs": 60000, "leadBufferMs": 2000, "tailBufferMs": 3000, "startMs": 0, "endMs": 55000 },
            "tracks": []
        }"#;
        let parsed_solo: crate::model::SkyDuetProject =
            serde_json::from_str(legacy_v1_1_solo).expect("legacy v1.1 solo must deserialize");
        assert_eq!(parsed_solo.effective_scene_mode(), ClipSceneMode::FullSong);
        assert_eq!(parsed_solo.duet_clip.max_limit_ms, 60_000);

        // Reserved ProjectMeta fields omit when None and roundtrip cleanly when Some;
        // newly serialized v1.2 JSON MUST NOT emit legacy `"playMode"`.
        let mut with_meta = parsed_duet;
        with_meta.meta.song_id = Some("song_aurora_01".to_string());
        with_meta.meta.song_title = Some("Aurora".to_string());
        with_meta.meta.artist = Some("AURORA".to_string());
        with_meta.meta.arrangement_label = Some("三轨合奏".to_string());
        let wire = serde_json::to_string(&with_meta).unwrap();
        assert!(wire.contains("\"songId\":\"song_aurora_01\""));
        assert!(wire.contains("\"arrangementLabel\":\"三轨合奏\""));
        assert!(
            !wire.contains("playMode"),
            "Serialized v1.2 JSON must not emit legacy playMode: {}",
            wire
        );
        let back: crate::model::SkyDuetProject = serde_json::from_str(&wire).unwrap();
        assert_eq!(back.meta, with_meta.meta);
        assert_eq!(back.effective_scene_mode(), ClipSceneMode::Custom);

        // Edge migration ignores stale playMode when explicit v1.2 sceneMode is already present
        let mismatched_v1_2 = r#"{
            "schemaVersion": "1.2",
            "meta": { "title": "Explicit Scene", "sourceType": "midi", "bpm": 120.0, "durationMs": 180000 },
            "playMode": "solo",
            "tuning": { "targetKey": 0, "accidentalPolicy": "nearest_diatonic" },
            "duetClip": {
                "maxLimitMs": 120000, "leadBufferMs": 2000, "tailBufferMs": 3000,
                "startMs": 10000, "endMs": 125000, "sceneMode": "shared_memory"
            },
            "tracks": []
        }"#;
        let parsed_explicit: crate::model::SkyDuetProject =
            serde_json::from_str(mismatched_v1_2).expect("explicit sceneMode must deserialize");
        assert_eq!(
            parsed_explicit.effective_scene_mode(),
            ClipSceneMode::SharedMemory
        );
        let wire_explicit = serde_json::to_string(&parsed_explicit).unwrap();
        assert!(!wire_explicit.contains("playMode"));

        // primary_instruments collects up to 3 distinct unmuted instrument IDs in track order
        let mut demo_for_insts = MidiImporter
            .import_bytes("Demo", &make_test_midi_bytes())
            .unwrap();
        for (idx, inst_id) in ["piano_standard", "harp", "piano_standard", "cello"]
            .into_iter()
            .enumerate()
        {
            if idx < demo_for_insts.tracks.len() {
                demo_for_insts.tracks[idx].mapping.target_instrument_id = inst_id.to_string();
            } else {
                let mut cloned = demo_for_insts.tracks[0].clone();
                cloned.id = format!("extra_{}", idx);
                cloned.mapping.target_instrument_id = inst_id.to_string();
                demo_for_insts.tracks.push(cloned);
            }
        }
        demo_for_insts.tracks[1].muted = true; // harp muted -> skipped
        assert_eq!(
            demo_for_insts.primary_instruments(),
            vec!["piano_standard".to_string(), "cello".to_string()]
        );
    }

    #[test]
    fn test_single_track_split_and_solo_mixdown() {
        // Dense 5-note chord at t=0 and t=500ms
        let track = Track {
            id: "piano_raw".to_string(),
            name: "Piano".to_string(),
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
            source_notes: vec![
                SourceNote {
                    time_ms: 0,
                    duration_ms: 400,
                    midi: Some(48),
                    gm_drum: None,
                    velocity: 90,
                },
                SourceNote {
                    time_ms: 0,
                    duration_ms: 400,
                    midi: Some(55),
                    gm_drum: None,
                    velocity: 80,
                },
                SourceNote {
                    time_ms: 0,
                    duration_ms: 400,
                    midi: Some(60),
                    gm_drum: None,
                    velocity: 80,
                },
                SourceNote {
                    time_ms: 0,
                    duration_ms: 400,
                    midi: Some(64),
                    gm_drum: None,
                    velocity: 85,
                },
                SourceNote {
                    time_ms: 0,
                    duration_ms: 400,
                    midi: Some(72),
                    gm_drum: None,
                    velocity: 100,
                },
            ],
        };

        let split = split_single_track_piano(&track, 40);
        assert_eq!(split.len(), 3); // melody (72), bass (48), harmony (55, 60, 64)
        assert_eq!(split[0].source_notes[0].midi, Some(72));
        assert_eq!(split[1].source_notes[0].midi, Some(48));
        assert_eq!(split[2].source_notes.len(), 3);

        // Solo mixdown capped at 3 concurrent keys must keep highest (72) & lowest (48)
        let solo = solo_mixdown(&[&track], 3, 35);
        assert_eq!(solo.source_notes.len(), 3);
        let midis: Vec<u8> = solo.source_notes.iter().filter_map(|n| n.midi).collect();
        assert!(midis.contains(&72));
        assert!(midis.contains(&48));
    }

    #[test]
    fn test_sky_json_importer_and_encrypted_rejection() {
        let valid = r#"[{
            "name": "Little Star",
            "bpm": 100,
            "pitchLevel": 0,
            "isEncrypted": false,
            "songNotes": [
                {"time": 0, "key": "1Key0"},
                {"time": 500, "key": "1Key0"},
                {"time": 1000, "key": "1Key4"}
            ]
        }]"#;
        let proj = SkyJsonImporter
            .import_bytes("Star", valid.as_bytes())
            .expect("import Sky JSON");
        assert_eq!(proj.tracks[0].source_notes.len(), 3);
        assert_eq!(proj.tracks[0].source_notes[2].midi, Some(67)); // G4

        let encrypted = r#"[{"name":"Locked","isEncrypted":true,"songNotes":[]}]"#;
        assert!(SkyJsonImporter
            .import_bytes("Locked", encrypted.as_bytes())
            .is_err());
    }

    #[test]
    fn test_yin_pitch_detector_all_12_keys_and_sustain_detector() {
        let sr = 48_000u32;
        // Test all 12 keys in C4..B4 (MIDI 60..=71) with rich harmonic sine
        for midi in 60u8..=71 {
            let freq = midi_to_freq(midi);
            let len = (sr as usize) / 4; // 250ms
            let samples: Vec<f32> = (0..len)
                .map(|i| {
                    let t = (i as f64) / (sr as f64);
                    (0.7 * (2.0 * PI * freq * t).sin() + 0.3 * (2.0 * PI * 2.0 * freq * t).sin())
                        as f32
                })
                .collect();
            let det = detect_pitch_yin(&samples, sr).expect("detect pitch");
            assert_eq!(det.midi, midi, "Mismatch for MIDI {}: got {:?}", midi, det);
            assert!(det.confidence >= 0.90);
        }

        // Test sustain detector: sustained violin vs fast-decay piano
        let dur_samples = (sr as usize) * 15 / 10; // 1.5s
        let f = 440.0;
        let sustained: Vec<f32> = (0..dur_samples)
            .map(|i| {
                let t = (i as f64) / (sr as f64);
                (0.6 * (2.0 * PI * f * t).sin()) as f32
            })
            .collect();
        let plucked: Vec<f32> = (0..dur_samples)
            .map(|i| {
                let t = (i as f64) / (sr as f64);
                (0.6 * (-4.5 * t).exp() * (2.0 * PI * f * t).sin()) as f32
            })
            .collect();

        assert!(
            detect_sustain_capability(&sustained, sr)
                .unwrap()
                .supports_sustain
        );
        assert!(
            !detect_sustain_capability(&plucked, sr)
                .unwrap()
                .supports_sustain
        );
    }

    #[test]
    fn test_audio_sync_trigger_anchor_offset_and_noise_rejection() {
        let sr = 48_000u32;
        let total_sec = 6;
        let mut pcm = vec![0.0f32; (sr as usize) * total_sec];

        // Inject broadband wind/rain noise throughout (amplitude 0.03)
        let mut seed = 123456789u64;
        for s in &mut pcm {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let n = (((seed >> 33) as f64) / (u32::MAX as f64)) * 2.0 - 1.0;
            *s = (n * 0.03) as f32;
        }

        // Anchor track has 3000ms leading silence in score (T_anchor = 3000ms).
        // In Shared Memory playback, anchor note (F4 = 349.23Hz) actually sounds at t = 4500ms!
        let f_anchor = midi_to_freq(65); // F4
        let hit_sample = (sr as usize) * 45 / 10; // 4500ms
        for i in 0..((sr as usize) / 2) {
            let t = (i as f64) / (sr as f64);
            pcm[hit_sample + i] += (0.55 * (2.0 * PI * f_anchor * t).sin()
                + 0.2 * (2.0 * PI * 2.0 * f_anchor * t).sin())
                as f32;
        }

        // User configured -35ms latency compensation (fire 35ms earlier)
        let trigger = AudioSyncTrigger::new(f_anchor, 3_000, -35, sr);
        let hit = trigger
            .scan_stream(&pcm)
            .expect("must trigger on anchor note");

        // Must NOT false-trigger during the 4500ms noisy silence
        assert!(
            (hit.clock_hit_ms as i64 - 4500).abs() <= 20,
            "Hit should be near 4500ms, got {}ms",
            hit.clock_hit_ms
        );

        // Track 2 Drum note at score time 5000ms should schedule at:
        // clock_hit(4500) - T_anchor(3000) + offset(-35) + 5000 = 6465ms (2000ms - 35ms after hit!)
        let drum_sched = AudioSyncTrigger::schedule_note_ms(&hit, 5_000);
        assert!(
            (drum_sched - 6465).abs() <= 20,
            "Expected drum scheduled near 6465ms, got {}ms",
            drum_sched
        );
    }

    #[test]
    fn test_audio_sync_trigger_works_at_44100_48000_and_96000_hz() {
        let f_anchor = midi_to_freq(65); // F4 (349.23Hz)
        let anchor_time_ms = 3_000u64;
        let user_offset_ms = -35i64;
        let hit_time_ms = 1_200usize;
        let total_sec = 3usize;

        for sr in [44_100u32, 48_000, 96_000] {
            let mut pcm = vec![0.0f32; (sr as usize) * total_sec];

            // Inject broadband wind/rain ambience (amplitude 0.03)
            let mut seed = 0x51A0_0001u64 ^ (sr as u64);
            for s in &mut pcm {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                let n = (((seed >> 33) as f64) / (u32::MAX as f64)) * 2.0 - 1.0;
                *s = (n * 0.03) as f32;
            }

            // Inject anchor note at hit_time_ms = 1200ms with fundamental + 2nd harmonic
            let hit_sample = (sr as usize * hit_time_ms) / 1000;
            let note_len = (sr as usize) / 2;
            for i in 0..note_len {
                let t = (i as f64) / (sr as f64);
                pcm[hit_sample + i] += (0.60 * (2.0 * PI * f_anchor * t).sin()
                    + 0.15 * (2.0 * PI * 2.0 * f_anchor * t).sin())
                    as f32;
            }

            let trigger = AudioSyncTrigger::new(f_anchor, anchor_time_ms, user_offset_ms, sr);
            let hit = trigger
                .scan_stream(&pcm)
                .unwrap_or_else(|| panic!("must trigger on anchor note at {} Hz", sr));

            assert!(
                (hit.clock_hit_ms as i64 - hit_time_ms as i64).abs() <= 20,
                "at {} Hz expected hit near {}ms, got {}ms",
                sr,
                hit_time_ms,
                hit.clock_hit_ms
            );

            let expected_origin_exact =
                (hit.clock_hit_ms as i64) - (anchor_time_ms as i64) + user_offset_ms;
            assert_eq!(hit.clock_origin_ms, expected_origin_exact);
            let expected_origin_nominal =
                (hit_time_ms as i64) - (anchor_time_ms as i64) + user_offset_ms;
            assert!(
                (hit.clock_origin_ms - expected_origin_nominal).abs() <= 20,
                "at {} Hz expected clock_origin_ms near {}ms, got {}ms",
                sr,
                expected_origin_nominal,
                hit.clock_origin_ms
            );

            // Regression check: a hardcoded 48kHz trigger must fail on 96kHz audio
            if sr == 96_000 {
                let wrong_sr_trigger =
                    AudioSyncTrigger::new(f_anchor, anchor_time_ms, user_offset_ms, 48_000);
                assert!(
                    wrong_sr_trigger.scan_stream(&pcm).is_none(),
                    "hardcoded 48kHz trigger should not falsely match 96kHz anchor audio"
                );
            }
        }
    }

    #[test]
    fn test_handpan_pitched_8key_mapping() {
        let reg = InstrumentRegistry::load_embedded().unwrap();
        let handpan = reg.get("handpan_sanctuary").unwrap();
        let track = Track {
            id: "hp".to_string(),
            name: "Handpan".to_string(),
            source_kind: SourceKind::Pitched,
            role: TrackRole::Harmony,
            record_order: 1,
            is_anchor_track: true,
            muted: false,
            mapping: TrackMapping {
                mode: MappingMode::Pitched8Key,
                target_instrument_id: "handpan_sanctuary".to_string(),
                octave_shift: 0,
                lock_octave_shift: false,
                drum_simplify_level: None,
                drum_map: None,
                melody_to_drum_strategy: None,
            },
            source_notes: vec![
                SourceNote {
                    time_ms: 0,
                    duration_ms: 300,
                    midi: Some(50),
                    gm_drum: None,
                    velocity: 90,
                }, // D3 -> key 0
                SourceNote {
                    time_ms: 300,
                    duration_ms: 300,
                    midi: Some(60),
                    gm_drum: None,
                    velocity: 90,
                }, // C4 -> key 2
                SourceNote {
                    time_ms: 600,
                    duration_ms: 300,
                    midi: Some(72),
                    gm_drum: None,
                    velocity: 90,
                }, // C5 -> key 7
            ],
        };
        let tuning = TuningConfig {
            target_key: 0,
            accidental_policy: AccidentalPolicy::NearestDiatonic,
        };
        let rep = map_track(&track, handpan, &tuning, 120.0, 35);
        assert_eq!(rep.events.len(), 3);
        assert_eq!(rep.events[0].key_index, 0);
        assert_eq!(rep.events[1].key_index, 2);
        assert_eq!(rep.events[2].key_index, 7);
    }

    #[test]
    fn test_r5_robust_yin_all_12_keys_with_delay_wind_noise_and_rejections() {
        let sr = 48_000u32;
        let total_ms = 450usize;
        let total_samples = (sr as usize * total_ms) / 1000;
        let delay_samples = (sr as usize * 100) / 1000; // 100ms leading silence before note

        // 1. All 12 major keys (C4..B4) with 100ms leading delay + deterministic mild wind noise
        for midi in 60u8..=71 {
            let freq = midi_to_freq(midi);
            let mut seed = 0x1234_5678_9ABC_DEF0u64 ^ (midi as u64 * 0x9E37_79B9);
            let mut wind_lp = 0.0f64;
            let mut pcm = Vec::with_capacity(total_samples);

            for i in 0..total_samples {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                let white = (((seed >> 33) as f64) / (u32::MAX as f64)) * 2.0 - 1.0;
                // Gentle low-passed wind/ocean bed (realistic Sky Home ambience)
                wind_lp = 0.92 * wind_lp + 0.08 * white;
                let mut sample = wind_lp * 0.04;

                if i >= delay_samples {
                    let t = ((i - delay_samples) as f64) / (sr as f64);
                    let env = (t / 0.008).min(1.0) * (-2.2 * t).exp();
                    sample += env
                        * (0.55 * (2.0 * PI * freq * t).sin()
                            + 0.22 * (2.0 * PI * 2.0 * freq * t).sin()
                            + 0.08 * (2.0 * PI * 3.0 * freq * t).sin());
                }
                pcm.push(sample as f32);
            }

            let det = detect_pitch_yin_robust(&pcm, sr)
                .unwrap_or_else(|e| panic!("MIDI {} failed robust detection: {}", midi, e));
            assert_eq!(
                det.midi, midi,
                "Expected MIDI {} under delay + wind noise, got {:?}",
                midi, det
            );
            assert_eq!(det.key_index, midi % 12);
            assert!(det.confidence >= 0.72);
        }

        // 2. Pure silence (and sub-threshold floor) -> SilentAudio
        let silent = vec![0.0f32; total_samples];
        let level = analyze_signal_level(&silent);
        assert!(level.is_silent);
        assert!(matches!(
            detect_pitch_yin_robust(&silent, sr),
            Err(CalibrationError::SilentAudio { .. })
        ));

        let near_zero = vec![0.0005f32; total_samples];
        assert!(matches!(
            detect_pitch_yin_robust(&near_zero, sr),
            Err(CalibrationError::SilentAudio { .. })
        ));

        // 3. Pure broadband white noise -> TooNoisyOrUnstable (never misclassified as a major key)
        let mut seed = 0xCAFE_BABE_1337_0001u64;
        let white_noise: Vec<f32> = (0..total_samples)
            .map(|_| {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                let n = (((seed >> 33) as f64) / (u32::MAX as f64)) * 2.0 - 1.0;
                (n * 0.35) as f32
            })
            .collect();
        let noise_check = analyze_signal_level(&white_noise);
        assert!(!noise_check.is_silent);
        assert!(matches!(
            detect_pitch_yin_robust(&white_noise, sr),
            Err(CalibrationError::TooNoisyOrUnstable { .. })
        ));
    }

    #[test]
    fn test_synth_user_sample_48khz_resamples_without_pitch_shift() {
        use crate::synth::{load_user_sample_at_output_rate, SAMPLE_RATE};
        use std::io::Write;

        let tmp_root = std::env::temp_dir().join(format!(
            "skyduet_synth_resample_test_{}",
            std::process::id()
        ));
        let inst_dir = tmp_root.join("piano_standard");
        let _ = std::fs::remove_dir_all(&tmp_root);
        std::fs::create_dir_all(&inst_dir).unwrap();

        // Write a 48kHz 16-bit mono WAV containing a 440Hz (A4, MIDI 69) sine wave (0.3s)
        let src_sr = 48_000u32;
        let len = (src_sr as usize) * 3 / 10;
        let pcm: Vec<i16> = (0..len)
            .map(|i| {
                let t = (i as f64) / (src_sr as f64);
                ((0.7 * (2.0 * PI * 440.0 * t).sin()) * 32767.0) as i16
            })
            .collect();

        let wav_path = inst_dir.join("key_00.wav");
        {
            let mut f = std::fs::File::create(&wav_path).unwrap();
            let data_bytes = (pcm.len() * 2) as u32;
            f.write_all(b"RIFF").unwrap();
            f.write_all(&(36 + data_bytes).to_le_bytes()).unwrap();
            f.write_all(b"WAVE").unwrap();
            f.write_all(b"fmt ").unwrap();
            f.write_all(&16u32.to_le_bytes()).unwrap();
            f.write_all(&1u16.to_le_bytes()).unwrap();
            f.write_all(&1u16.to_le_bytes()).unwrap();
            f.write_all(&src_sr.to_le_bytes()).unwrap();
            f.write_all(&(src_sr * 2).to_le_bytes()).unwrap();
            f.write_all(&2u16.to_le_bytes()).unwrap();
            f.write_all(&16u16.to_le_bytes()).unwrap();
            f.write_all(b"data").unwrap();
            f.write_all(&data_bytes.to_le_bytes()).unwrap();
            for &s in &pcm {
                f.write_all(&s.to_le_bytes()).unwrap();
            }
        }

        let resampled = load_user_sample_at_output_rate(&tmp_root, "piano_standard", 0)
            .expect("load wav")
            .expect("sample exists");
        let expected_len = ((len as f64) * (SAMPLE_RATE as f64) / (src_sr as f64)).round() as usize;
        assert!(
            (resampled.len() as isize - expected_len as isize).abs() <= 2,
            "expected resampled len ~{}, got {}",
            expected_len,
            resampled.len()
        );

        let det = detect_pitch_yin(&resampled, SAMPLE_RATE).expect("detect resampled pitch");
        assert_eq!(
            det.midi, 69,
            "48kHz A4 must stay A4 at 44.1kHz, got {:?}",
            det
        );
        assert!((det.f0_hz - 440.0).abs() < 2.0);

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    fn make_custom_profile(id: &str) -> InstrumentProfile {
        InstrumentProfile {
            id: id.to_string(),
            name_zh: format!("自定义 {}", id),
            name_en: format!("Custom {}", id),
            archetype: InstrumentArchetype::Melody15KeyNonsustain,
            key_count: 15,
            base_octave: 4,
            min_midi_c: 60,
            max_midi_c: 84,
            custom_pitches_c: None,
            supports_sustain: false,
            recommended_roles: vec!["melody".to_string()],
            synth_timbre: "plucked_warm".to_string(),
            verified_on_steam: false,
            icon_asset: None,
        }
    }

    #[test]
    fn test_registry_is_builtin_for_37_instruments_and_aliases_vs_custom() {
        let mut reg = InstrumentRegistry::load_embedded().expect("load embedded instruments");
        assert_eq!(reg.len(), 37);

        for inst in reg.list() {
            assert!(
                reg.is_builtin(&inst.id),
                "embedded instrument '{}' must be marked built-in",
                inst.id
            );
        }

        for alias in [
            "piano_rhythm",
            "harp_bass",
            "drum_large",
            "synth_keyboard",
            "oboe",
        ] {
            assert!(
                reg.is_builtin(alias),
                "legacy alias '{}' must resolve as built-in",
                alias
            );
        }

        reg.register_custom(make_custom_profile("custom_season_lyre"));
        assert!(!reg.is_builtin("custom_season_lyre"));
        assert!(!reg.is_builtin("nonexistent_instrument_id"));
    }

    #[test]
    fn test_registry_canonical_id_resolves_legacy_aliases() {
        let mut reg = InstrumentRegistry::load_embedded().expect("load embedded instruments");

        assert_eq!(reg.canonical_id("piano_rhythm"), Some("guitar_rhythm"));
        assert_eq!(reg.canonical_id("harp_bass"), Some("harp_fledgling"));
        assert_eq!(reg.canonical_id("drum_large"), Some("drum_fortune"));
        assert_eq!(reg.canonical_id("synth_keyboard"), Some("piano_standard"));
        assert_eq!(reg.canonical_id("oboe"), Some("flute_transverse"));

        assert_eq!(reg.canonical_id("piano_standard"), Some("piano_standard"));
        assert_eq!(reg.canonical_id("violin_triumph"), Some("violin_triumph"));
        assert_eq!(reg.canonical_id("unknown_inst"), None);

        reg.register_custom(make_custom_profile("custom_flute_2026"));
        assert_eq!(
            reg.canonical_id("custom_flute_2026"),
            Some("custom_flute_2026")
        );
    }

    #[test]
    fn test_registry_list_custom_only_excludes_builtins() {
        let mut reg = InstrumentRegistry::load_embedded().expect("load embedded instruments");
        assert!(reg.list_custom_only().is_empty());

        // Overwriting a built-in profile or registering a legacy alias must NOT leak into custom-only list
        let mut piano_override = reg.get("piano_standard").unwrap().clone();
        piano_override.name_zh = "覆盖内置钢琴".to_string();
        reg.register_custom(piano_override);
        reg.register_custom(make_custom_profile("piano_rhythm"));

        // Genuine custom instruments should appear in stable registration order
        reg.register_custom(make_custom_profile("custom_alpha"));
        reg.register_custom(make_custom_profile("custom_beta"));

        let customs = reg.list_custom_only();
        let ids: Vec<&str> = customs.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, vec!["custom_alpha", "custom_beta"]);
    }

    fn synth_decay_note(
        sr: u32,
        total_ms: usize,
        onset_ms: usize,
        tau_sec: f64,
        freq_hz: f64,
        amplitude: f64,
    ) -> Vec<f32> {
        let len = (sr as usize * total_ms) / 1000;
        let onset = (sr as usize * onset_ms) / 1000;
        let mut out = vec![0.0f32; len];
        for (i, slot) in out.iter_mut().enumerate().skip(onset) {
            let t = ((i - onset) as f64) / (sr as f64);
            let env = (-t / tau_sec).exp();
            *slot = (amplitude * env * (2.0 * PI * freq_hz * t).sin()) as f32;
        }
        out
    }

    fn synth_gated_sustain_note(
        sr: u32,
        total_ms: usize,
        onset_ms: usize,
        hold_ms: usize,
        release_tau_sec: f64,
        freq_hz: f64,
        amplitude: f64,
    ) -> Vec<f32> {
        let len = (sr as usize * total_ms) / 1000;
        let onset = (sr as usize * onset_ms) / 1000;
        let hold_sec = (hold_ms as f64) / 1000.0;
        let mut out = vec![0.0f32; len];
        for (i, slot) in out.iter_mut().enumerate().skip(onset) {
            let t = ((i - onset) as f64) / (sr as f64);
            let env = if t <= hold_sec {
                1.0
            } else {
                (-(t - hold_sec) / release_tau_sec).exp()
            };
            *slot = (amplitude * env * (2.0 * PI * freq_hz * t).sin()) as f32;
        }
        out
    }

    fn add_broadband_noise_dbfs(buf: &mut [f32], dbfs: f64, mut seed: u64) {
        // Uniform white noise in [-a, a] has RMS = a / sqrt(3)
        let target_rms = 10.0_f64.powf(dbfs / 20.0);
        let peak = target_rms * 3.0_f64.sqrt();
        for s in buf.iter_mut() {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let u = (((seed >> 33) as f64) / (u32::MAX as f64)) * 2.0 - 1.0;
            *s += (u * peak) as f32;
        }
    }

    #[test]
    fn test_sustain_ab_rejects_long_decay_piano() {
        let sr = 48_000u32;
        for tau in [1.5_f64, 2.0_f64] {
            let short_pcm = synth_decay_note(sr, 1_200, 60, tau, 261.63, 0.6);
            let long_pcm = synth_decay_note(sr, 1_450, 60, tau, 261.63, 0.6);
            let det = detect_sustain_capability_ab(&short_pcm, &long_pcm, sr)
                .expect("valid A/B detection");
            assert!(
                !det.supports_sustain,
                "slow natural decay piano (tau={}s) must NOT be misclassified as sustain: {:?}",
                tau, det
            );
            assert!(det.sustain_ratio >= 0.45);
        }
    }

    #[test]
    fn test_sustain_ab_detects_gated_sustain_instrument() {
        let sr = 48_000u32;
        let short_pcm = synth_gated_sustain_note(sr, 1_200, 60, 60, 0.08, 440.0, 0.6);
        let long_pcm = synth_gated_sustain_note(sr, 1_450, 60, 1_100, 0.08, 440.0, 0.6);
        let det =
            detect_sustain_capability_ab(&short_pcm, &long_pcm, sr).expect("valid A/B detection");
        assert!(
            det.supports_sustain,
            "gated sustain instrument must be detected as supports_sustain=true: {:?}",
            det
        );
        assert!(det.sustain_ratio >= 0.90);
    }

    #[test]
    fn test_sustain_ab_rejects_fast_plucked_instrument() {
        let sr = 48_000u32;
        let short_pcm = synth_decay_note(sr, 1_200, 60, 0.22, 329.63, 0.6);
        let long_pcm = synth_decay_note(sr, 1_450, 60, 0.22, 329.63, 0.6);
        let det =
            detect_sustain_capability_ab(&short_pcm, &long_pcm, sr).expect("valid A/B detection");
        assert!(
            !det.supports_sustain,
            "fast plucked instrument (tau=0.22s) must be rejected: {:?}",
            det
        );
    }

    #[test]
    fn test_sustain_ab_handles_onset_delay_and_ambient_noise() {
        let sr = 48_000u32;

        // 1. Slow-decay piano with mismatched onset delays (60ms vs 140ms) + -35 dBFS broadband noise
        let mut piano_short = synth_decay_note(sr, 1_200, 60, 1.8, 261.63, 0.6);
        let mut piano_long = synth_decay_note(sr, 1_450, 140, 1.8, 261.63, 0.6);
        add_broadband_noise_dbfs(&mut piano_short, -35.0, 0xA11C_E001);
        add_broadband_noise_dbfs(&mut piano_long, -35.0, 0xB0B0_0002);
        let piano_det = detect_sustain_capability_ab(&piano_short, &piano_long, sr)
            .expect("piano A/B detection under noise");
        assert!(
            !piano_det.supports_sustain,
            "slow-decay piano under -35 dBFS noise and onset offset must stay false: {:?}",
            piano_det
        );

        // 2. Gated sustain instrument with mismatched onset delays (60ms vs 140ms) + -35 dBFS noise
        let mut violin_short = synth_gated_sustain_note(sr, 1_200, 60, 60, 0.08, 440.0, 0.6);
        let mut violin_long = synth_gated_sustain_note(sr, 1_450, 140, 1_100, 0.08, 440.0, 0.6);
        add_broadband_noise_dbfs(&mut violin_short, -35.0, 0xC0DE_0003);
        add_broadband_noise_dbfs(&mut violin_long, -35.0, 0xD00D_0004);
        let violin_det = detect_sustain_capability_ab(&violin_short, &violin_long, sr)
            .expect("violin A/B detection under noise");
        assert!(
            violin_det.supports_sustain,
            "gated sustain under -35 dBFS noise and onset offset must be true: {:?}",
            violin_det
        );
    }

    #[test]
    fn test_sustain_ab_returns_none_on_silent_or_short_buffer() {
        let sr = 48_000u32;
        let silent = vec![0.0f32; (sr as usize) * 15 / 10];
        let valid = synth_gated_sustain_note(sr, 1_450, 60, 1_100, 0.08, 440.0, 0.6);

        assert!(detect_sustain_capability_ab(&silent, &valid, sr).is_none());
        assert!(detect_sustain_capability_ab(&valid, &silent, sr).is_none());
        assert!(detect_sustain_capability_ab(&silent, &silent, sr).is_none());

        // Too short to cover [t0 + 0.55s .. t0 + 0.95s]
        let short_buf = synth_decay_note(sr, 600, 60, 1.5, 440.0, 0.6);
        assert!(detect_sustain_capability_ab(&short_buf, &valid, sr).is_none());
        assert!(detect_sustain_capability_ab(&valid, &short_buf, sr).is_none());

        // Zero sample rate
        assert!(detect_sustain_capability_ab(&valid, &valid, 0).is_none());
    }
}
