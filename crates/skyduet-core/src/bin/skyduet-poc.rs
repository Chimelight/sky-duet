use midly::{Format, Header, MetaMessage, MidiMessage, Smf, Timing, TrackEvent, TrackEventKind};
use skyduet_core::highlight::recommend_highlights;
use skyduet_core::importer::{MidiImporter, ScoreImporter, SkyJsonImporter};
use skyduet_core::instruments::InstrumentRegistry;
use skyduet_core::mapper::{
    find_optimal_major_key, map_track, refresh_clip_anchor_order, slice_and_trim_tracks,
};
use skyduet_core::model::{MappingMode, MelodyToDrumStrategy, KEY_NAMES};
use skyduet_core::splitter::{duplicate_track, solo_mixdown};
use skyduet_core::synth::render_mixdown_wav;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn main() {
    let args: Vec<String> = env::args().collect();
    let registry = InstrumentRegistry::load_embedded().expect("Failed to load instruments.json");

    let out_dir = PathBuf::from("poc_output");
    fs::create_dir_all(&out_dir).expect("Failed to create poc_output/");

    let (mut project, input_label) = if args.len() >= 2 && args[1] != "--demo" {
        let path = PathBuf::from(&args[1]);
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();
        let proj = if ext == "json" || ext == "txt" {
            SkyJsonImporter
                .import_file(&path)
                .expect("Failed to import Sky JSON")
        } else {
            MidiImporter
                .import_file(&path)
                .expect("Failed to import MIDI")
        };
        (proj, path.display().to_string())
    } else {
        let demo_midi_path = out_dir.join("demo_song_f_major.mid");
        let demo_bytes = build_rich_demo_midi();
        fs::write(&demo_midi_path, &demo_bytes).expect("Failed to write demo MIDI");
        let proj = MidiImporter
            .import_bytes("SkyDuet Demo Song (F Major)", &demo_bytes)
            .expect("Failed to import demo MIDI");
        (proj, demo_midi_path.display().to_string())
    };

    println!("============================================================");
    println!(" SkyDuet Stage 3 Core Algorithm PoC");
    println!("============================================================");
    println!("Input       : {}", input_label);
    println!("Title       : {}", project.meta.title);
    println!(
        "Duration    : {:.1}s | BPM: {:.1} | Tracks: {}",
        project.meta.duration_ms as f64 / 1000.0,
        project.meta.bpm,
        project.tracks.len()
    );

    // 1. 12-key optimal major transposition analysis
    let key_analysis = find_optimal_major_key(&project.tracks);
    project.tuning.target_key = key_analysis.best_key;
    println!(
        "\n[1] Optimal Key Detection: {} Major (key={}) | Diatonic Hit Rate: {:.1}%",
        key_analysis.best_key_name,
        key_analysis.best_key,
        key_analysis.best_hit_rate * 100.0
    );

    // 2. Auto Highlight recommendation (60s Shared Memory -> 55s active window)
    let highlights = recommend_highlights(&project, 3);
    println!("\n[2] Auto Highlight Candidates (55s Duet Clip Window):");
    for h in &highlights {
        println!(
            "  #{}: {:02}:{:02} - {:02}:{:02} | Total={:.3} (Density={:.2}, Chorus={:.2}, Richness={:.2}, Boundary={:.2}) | {}",
            h.rank,
            (h.start_ms / 1000) / 60,
            (h.start_ms / 1000) % 60,
            (h.end_ms / 1000) / 60,
            (h.end_ms / 1000) % 60,
            h.total_score,
            h.density_score,
            h.chorus_score,
            h.richness_score,
            h.boundary_score,
            h.reason
        );
    }

    if let Some(top) = highlights.first() {
        project.duet_clip.start_ms = top.start_ms;
        project.duet_clip.end_ms = top.end_ms;
    }

    // 3. Recompute anchor track order & slice/trim
    let anchor_info = refresh_clip_anchor_order(&mut project);
    let (sliced_tracks, trimmed_silence) = slice_and_trim_tracks(
        &project.tracks,
        project.duet_clip.start_ms,
        project.duet_clip.end_ms,
    );
    println!(
        "\n[3] Duet Clip Slice & Anchor Alignment (Trimmed leading silence: {}ms):",
        trimmed_silence
    );
    if let Some((anchor_id, t_anchor)) = anchor_info {
        println!(
            "  Recommended Anchor #1 Track: {} (T_anchor = {}ms)",
            anchor_id, t_anchor
        );
    }

    let mut duet_reports = Vec::new();
    let mut duet_insts = Vec::new();
    for track in &sliced_tracks {
        let inst = registry
            .get(&track.mapping.target_instrument_id)
            .or_else(|| registry.get("piano_standard"))
            .unwrap();
        let rep = map_track(track, inst, &project.tuning, project.meta.bpm, 35);
        println!(
            "  - [Rec #{}] {} ({:?}) -> {} ({:?}) | Notes: {}/{} | Folded: {:.1}% | FirstNote: {:?}ms",
            track.record_order,
            track.name,
            track.role,
            inst.name_zh,
            rep.mode,
            rep.mapped_notes,
            rep.total_source_notes,
            rep.fold_ratio * 100.0,
            rep.first_note_ms
        );
        duet_reports.push(rep);
        duet_insts.push(inst);
    }

    // 4. Render Duet Highlight WAV mixdown
    let duet_pairs: Vec<_> = duet_reports
        .iter()
        .zip(duet_insts.iter().copied())
        .collect();
    let duet_wav = out_dir.join("duet_highlight_preview.wav");
    let duet_dur = render_mixdown_wav(&duet_pairs, project.tuning.target_key, &duet_wav)
        .expect("Failed to render duet WAV");

    // 5. Demo "Melody-to-Drum" (全鼓打主旋律) WAV preview
    let drum_inst = registry.get("drum_prophecy").unwrap();
    if let Some(melody_track) = sliced_tracks
        .iter()
        .find(|t| t.source_kind == skyduet_core::model::SourceKind::Pitched)
    {
        let mut drum_mel = duplicate_track(melody_track, "melody_on_drum", "全鼓主旋律试听");
        drum_mel.mapping.mode = MappingMode::MelodyToDrum8Key;
        drum_mel.mapping.target_instrument_id = "drum_prophecy".to_string();
        drum_mel.mapping.melody_to_drum_strategy = Some(MelodyToDrumStrategy::PitchBuckets);
        let drum_mel_rep = map_track(&drum_mel, drum_inst, &project.tuning, project.meta.bpm, 35);
        let drum_wav = out_dir.join("melody_on_drum_preview.wav");
        render_mixdown_wav(&[(&drum_mel_rep, drum_inst)], 0, &drum_wav)
            .expect("Failed to render melody-on-drum WAV");
        println!(
            "\n[4] Melody-to-Drum (melody_to_drum_8key) Preview: {} hits -> {}",
            drum_mel_rep.mapped_notes,
            drum_wav.display()
        );
    }

    // 6. Render Public Solo Full-Song Mixdown (capped at 4 concurrent keys)
    let track_refs: Vec<_> = project.tracks.iter().collect();
    let solo_track = solo_mixdown(&track_refs, 4, 35);
    let piano_inst = registry.get("piano_standard").unwrap();
    let solo_rep = map_track(
        &solo_track,
        piano_inst,
        &project.tuning,
        project.meta.bpm,
        35,
    );
    let solo_wav = out_dir.join("solo_full_preview.wav");
    let solo_dur = render_mixdown_wav(
        &[(&solo_rep, piano_inst)],
        project.tuning.target_key,
        &solo_wav,
    )
    .expect("Failed to render solo WAV");

    // 7. Save .skyduet v1.1 project JSON
    let json_path = out_dir.join("project_export.skyduet");
    let json_text = serde_json::to_string_pretty(&project).unwrap();
    fs::write(&json_path, json_text).expect("Failed to write .skyduet JSON");

    println!(
        "\n[5] Generated Artifacts (Key = {} Major):",
        KEY_NAMES[project.tuning.target_key as usize]
    );
    println!("  - Project JSON : {}", Path::new(&json_path).display());
    println!(
        "  - Duet Preview : {} ({:.1}s)",
        duet_wav.display(),
        duet_dur as f64 / 1000.0
    );
    println!(
        "  - Solo Preview : {} ({:.1}s, {} notes)",
        solo_wav.display(),
        solo_dur as f64 / 1000.0,
        solo_rep.mapped_notes
    );
    println!("============================================================");
}

/// Builds a pleasant 144-second F-Major demo MIDI (Intro + Verse + Chorus 1 + Bridge + Chorus 2)
/// featuring Piano + Drums + Sustain Violin so the PoC runs out-of-the-box without external files.
fn build_rich_demo_midi() -> Vec<u8> {
    let tpb = 480u16;
    let beat = tpb as u32; // 500ms at 120 BPM

    // F Major (F4=65, G4=67, A4=69, Bb4=70, C5=72, D5=74, E5=76, F5=77)
    // Canon/Pop-like warm progression: F -> C -> Dm -> Am -> Bb -> F -> Gm -> C
    let prog_roots = [53u8, 48, 50, 45, 46, 53, 55, 48];
    let chorus_phrase = [
        72u8, 74, 72, 69, 70, 72, 69, 65, 74, 76, 77, 74, 72, 70, 69, 72,
    ];
    let verse_phrase = [65u8, 67, 69, 65, 67, 69, 70, 69];

    let mut piano_abs: Vec<(u32, u32, u8)> = Vec::new();
    let mut drum_abs: Vec<(u32, u32, u8)> = Vec::new();
    let mut violin_abs: Vec<(u32, u32, u8)> = Vec::new();

    // Intro: beats 0..32 (0..16s) gentle sparse piano arpeggios
    for bar in 0..8u32 {
        let root = prog_roots[(bar as usize) % prog_roots.len()];
        let t = bar * 4 * beat;
        piano_abs.push((t, beat * 2, root + 12));
        piano_abs.push((t + beat * 2, beat * 2, root + 19));
    }

    // Verse 1: beats 32..96 (16..48s)
    for step in 0..64u32 {
        let t = (32 + step) * beat;
        let note = verse_phrase[(step as usize) % verse_phrase.len()];
        piano_abs.push((t, beat, note));
        if step % 4 == 0 {
            let root = prog_roots[((step / 4) as usize) % prog_roots.len()];
            piano_abs.push((t, beat * 4, root));
        }
    }

    // Chorus 1 (beats 96..192, 48..96s) and Chorus 2 (beats 224..288, 112..144s)
    for &(start_beat, len_beats) in &[(96u32, 96u32), (224u32, 64u32)] {
        for sub in 0..(len_beats * 2) {
            let t = start_beat * beat + sub * (beat / 2);
            let mel = chorus_phrase[(sub as usize) % chorus_phrase.len()];
            piano_abs.push((t, beat / 2, mel));
            if sub % 8 == 0 {
                let bar = (sub / 8) as usize;
                let root = prog_roots[bar % prog_roots.len()];
                piano_abs.push((t, beat * 4, root));
                piano_abs.push((t, beat * 4, root + 7));
                piano_abs.push((t, beat * 4, root + 12));
                // Violin soaring sustained counter-melody
                violin_abs.push((t, beat * 4, mel + 5 - ((mel + 5 - 65) % 12 == 6) as u8));
            }
        }
        // Drums groove
        for b in 0..len_beats {
            let t = (start_beat + b) * beat;
            if b % 4 == 0 || b % 4 == 2 {
                drum_abs.push((t, beat / 4, 36)); // Kick
            } else {
                drum_abs.push((t, beat / 4, 38)); // Snare
            }
            drum_abs.push((t, beat / 8, 42));
            drum_abs.push((t + beat / 2, beat / 8, 42));
        }
    }

    // Bridge: beats 192..224 (96..112s) soft piano only
    for step in 0..32u32 {
        let t = (192 + step) * beat;
        let note = verse_phrase[(step as usize) % verse_phrase.len()] - 2;
        piano_abs.push((t, beat, note));
    }

    let mut t0 = vec![
        TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::TrackName(b"Piano Main")),
        },
        TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::Tempo(500_000.into())),
        },
        TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Midi {
                channel: 0.into(),
                message: MidiMessage::ProgramChange { program: 0.into() },
            },
        },
    ];
    push_notes(&mut t0, 0, &piano_abs);
    t0.push(TrackEvent {
        delta: 0.into(),
        kind: TrackEventKind::Meta(MetaMessage::EndOfTrack),
    });

    let mut t1 = vec![TrackEvent {
        delta: 0.into(),
        kind: TrackEventKind::Meta(MetaMessage::TrackName(b"Drum Groove")),
    }];
    push_notes(&mut t1, 9, &drum_abs);
    t1.push(TrackEvent {
        delta: 0.into(),
        kind: TrackEventKind::Meta(MetaMessage::EndOfTrack),
    });

    let mut t2 = vec![
        TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::TrackName(b"Violin Sustain")),
        },
        TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Midi {
                channel: 1.into(),
                message: MidiMessage::ProgramChange { program: 40.into() },
            },
        },
    ];
    push_notes(&mut t2, 1, &violin_abs);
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
    let mut out = Vec::new();
    smf.write(&mut out).unwrap();
    out
}

fn push_notes<'a>(track: &mut Vec<TrackEvent<'a>>, channel: u8, notes: &[(u32, u32, u8)]) {
    let mut evs: Vec<(u32, bool, u8)> = Vec::with_capacity(notes.len() * 2);
    for &(start, dur, key) in notes {
        evs.push((start, true, key));
        evs.push((start + dur, false, key));
    }
    evs.sort_by_key(|&(t, is_on, k)| (t, is_on, k));

    let mut last = 0u32;
    for (t, is_on, k) in evs {
        let delta = t.saturating_sub(last);
        last = t;
        let message = if is_on {
            MidiMessage::NoteOn {
                key: k.into(),
                vel: 96.into(),
            }
        } else {
            MidiMessage::NoteOff {
                key: k.into(),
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
