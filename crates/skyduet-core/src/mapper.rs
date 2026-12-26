use crate::instruments::default_gm_drum_map;
use crate::model::{
    AccidentalPolicy, DrumSimplifyLevel, InstrumentProfile, MappedEvent, MappingMode,
    MelodyToDrumStrategy, SkyDuetProject, SourceKind, SourceNote, Track, TrackMappingReport,
    TrackRole, TuningConfig, KEY_NAMES, MAJOR_PITCH_CLASSES, MAJOR_SCALE_OFFSETS_15,
};

#[derive(Debug, Clone)]
pub struct KeyScore {
    pub key_index: u8,
    pub key_name: &'static str,
    pub score: f64,
    pub diatonic_hit_rate: f64,
}

#[derive(Debug, Clone)]
pub struct KeyAnalysis {
    pub best_key: u8,
    pub best_key_name: &'static str,
    pub best_hit_rate: f64,
    pub all_keys: Vec<KeyScore>,
}

/// Evaluates all 12 major keys (0=C .. 11=B) and returns the optimal key maximizing
/// weighted diatonic note match (melody weight = 3.0, other pitched tracks = 1.0).
pub fn find_optimal_major_key(tracks: &[Track]) -> KeyAnalysis {
    let mut all_keys = Vec::with_capacity(12);

    for key_idx in 0u8..12 {
        let mut weighted_hits = 0.0f64;
        let mut weighted_total = 0.0f64;
        let mut raw_hits = 0usize;
        let mut raw_total = 0usize;

        for track in tracks {
            if track.muted || track.source_kind != SourceKind::Pitched {
                continue;
            }
            let weight = match track.role {
                TrackRole::Melody => 3.0,
                TrackRole::Bass => 1.5,
                TrackRole::Harmony => 1.0,
                TrackRole::Percussion => 0.0,
            };
            for note in &track.source_notes {
                if let Some(midi) = note.midi {
                    let rel_pc = (midi + 12 - (key_idx % 12)) % 12;
                    let is_diatonic = MAJOR_PITCH_CLASSES.contains(&rel_pc);
                    weighted_total += weight;
                    raw_total += 1;
                    if is_diatonic {
                        weighted_hits += weight;
                        raw_hits += 1;
                    } else {
                        // Slight penalty for non-diatonic accidentals
                        weighted_hits -= 0.5 * weight;
                    }
                }
            }
        }

        let score = if weighted_total > 0.0 {
            weighted_hits / weighted_total
        } else {
            0.0
        };
        let hit_rate = if raw_total > 0 {
            (raw_hits as f64) / (raw_total as f64)
        } else {
            1.0
        };

        all_keys.push(KeyScore {
            key_index: key_idx,
            key_name: KEY_NAMES[key_idx as usize],
            score,
            diatonic_hit_rate: hit_rate,
        });
    }

    let best = all_keys
        .iter()
        .max_by(|a, b| {
            a.score
                .partial_cmp(&b.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.key_index.cmp(&a.key_index))
        })
        .cloned()
        .unwrap_or(KeyScore {
            key_index: 0,
            key_name: "C",
            score: 0.0,
            diatonic_hit_rate: 1.0,
        });

    KeyAnalysis {
        best_key: best.key_index,
        best_key_name: best.key_name,
        best_hit_rate: best.diatonic_hit_rate,
        all_keys,
    }
}

/// Slices all tracks to [start_ms, end_ms], rebases timestamps to 0, and trims shared leading silence.
/// Returns (sliced_tracks, trimmed_leading_silence_ms).
pub fn slice_and_trim_tracks(tracks: &[Track], start_ms: u64, end_ms: u64) -> (Vec<Track>, u64) {
    let mut sliced: Vec<Track> = tracks
        .iter()
        .map(|t| {
            let mut copy = t.clone();
            copy.source_notes = t
                .source_notes
                .iter()
                .filter(|n| n.time_ms >= start_ms && n.time_ms < end_ms)
                .map(|n| {
                    let mut sn = n.clone();
                    sn.time_ms -= start_ms;
                    let remaining = end_ms.saturating_sub(n.time_ms);
                    sn.duration_ms = sn.duration_ms.min(remaining).max(30);
                    sn
                })
                .collect();
            copy
        })
        .collect();

    let shared_leading_silence = sliced
        .iter()
        .filter(|t| !t.muted)
        .flat_map(|t| t.source_notes.iter().map(|n| n.time_ms))
        .min()
        .unwrap_or(0);

    if shared_leading_silence > 0 {
        for t in &mut sliced {
            for n in &mut t.source_notes {
                n.time_ms = n.time_ms.saturating_sub(shared_leading_silence);
            }
        }
    }

    (sliced, shared_leading_silence)
}

/// Recomputes anchor track & recommended recording order within the active duet clip.
pub fn refresh_clip_anchor_order(project: &mut SkyDuetProject) -> Option<(String, u64)> {
    let (sliced, _) = slice_and_trim_tracks(
        &project.tracks,
        project.duet_clip.start_ms,
        project.duet_clip.end_ms,
    );
    let mut order: Vec<(usize, u64, u8)> = sliced
        .iter()
        .enumerate()
        .filter(|(_, t)| !t.muted && !t.source_notes.is_empty())
        .map(|(idx, t)| {
            let first = t
                .source_notes
                .iter()
                .map(|n| n.time_ms)
                .min()
                .unwrap_or(u64::MAX);
            let prio = match t.role {
                TrackRole::Melody => 0,
                TrackRole::Harmony => 1,
                TrackRole::Percussion => 2,
                TrackRole::Bass => 3,
            };
            (idx, first, prio)
        })
        .collect();

    order.sort_by_key(|&(_, first, prio)| (first, prio));
    for t in &mut project.tracks {
        t.is_anchor_track = false;
    }

    let mut anchor_info = None;
    for (rank, (idx, first_ms, _)) in order.into_iter().enumerate() {
        project.tracks[idx].record_order = (rank + 1) as u32;
        if rank == 0 {
            project.tracks[idx].is_anchor_track = true;
            anchor_info = Some((project.tracks[idx].id.clone(), first_ms));
        }
    }
    anchor_info
}

/// Maps any track losslessly from `source_notes` into Sky playable `MappedEvent`s using its `mapping.mode`.
pub fn map_track(
    track: &Track,
    instrument: &InstrumentProfile,
    tuning: &TuningConfig,
    bpm: f64,
    sustain_gap_ms: u64,
) -> TrackMappingReport {
    match track.mapping.mode {
        MappingMode::Melody15Key => map_melody_15key(track, instrument, tuning, sustain_gap_ms),
        MappingMode::Pitched8Key => map_pitched_8key(track, instrument, tuning),
        MappingMode::GmDrum8Key => map_gm_drum_8key(track, instrument, bpm),
        MappingMode::MelodyToDrum8Key => map_melody_to_drum_8key(track, instrument, bpm),
    }
}

fn map_melody_15key(
    track: &Track,
    instrument: &InstrumentProfile,
    tuning: &TuningConfig,
    sustain_gap_ms: u64,
) -> TrackMappingReport {
    let key_offset = (tuning.target_key % 12) as i16;
    let base_min = instrument.min_midi_c as i16 + key_offset;
    let base_max = instrument.max_midi_c as i16 + key_offset;

    // Determine best integer octave shift (if track.mapping.octave_shift == 0, auto-search)
    let chosen_octave_shift = if track.mapping.octave_shift != 0 {
        track.mapping.octave_shift
    } else {
        choose_best_octave_shift(&track.source_notes, base_min, base_max)
    };

    let mut events: Vec<MappedEvent> = Vec::with_capacity(track.source_notes.len());
    let mut accidental_count = 0usize;
    let mut folded_count = 0usize;

    for note in &track.source_notes {
        let Some(raw_midi) = note.midi else { continue };
        let mut shifted = raw_midi as i16 + (chosen_octave_shift as i16) * 12;

        let mut was_folded = false;
        while shifted < base_min {
            shifted += 12;
            was_folded = true;
        }
        while shifted > base_max {
            shifted -= 12;
            was_folded = true;
        }
        // Final clamp guard in case of extreme edge
        shifted = shifted.clamp(base_min, base_max);

        let rel_semitones = (shifted - base_min) as u8; // 0..=24
        let (key_opt, is_accidental) = semitone_to_15key(rel_semitones, tuning.accidental_policy);
        if is_accidental {
            accidental_count += 1;
        }
        let Some(key_index) = key_opt else {
            continue;
        };
        if was_folded {
            folded_count += 1;
        }

        let duration_ms = if instrument.supports_sustain {
            note.duration_ms.max(40)
        } else {
            40
        };

        events.push(MappedEvent {
            time_ms: note.time_ms,
            duration_ms,
            key_index,
            source_midi: Some(raw_midi),
            was_folded,
            was_accidental: is_accidental,
            velocity: note.velocity,
        });
    }

    events.sort_by_key(|e| (e.time_ms, e.key_index));
    if instrument.supports_sustain {
        enforce_sustain_gaps(&mut events, sustain_gap_ms);
    }

    let mapped_notes = events.len();
    let fold_ratio = if mapped_notes > 0 {
        (folded_count as f64) / (mapped_notes as f64)
    } else {
        0.0
    };
    let first_note_ms = events.first().map(|e| e.time_ms);

    TrackMappingReport {
        track_id: track.id.clone(),
        track_name: track.name.clone(),
        instrument_id: instrument.id.clone(),
        mode: MappingMode::Melody15Key,
        total_source_notes: track.source_notes.len(),
        mapped_notes,
        accidental_count,
        folded_count,
        fold_ratio,
        chosen_octave_shift,
        first_note_ms,
        events,
    }
}

fn choose_best_octave_shift(notes: &[SourceNote], min_midi: i16, max_midi: i16) -> i8 {
    let mut best_shift = 0i8;
    let mut best_in_range = -1isize;
    let mut best_center_dist = f64::INFINITY;
    let center = (min_midi + max_midi) as f64 / 2.0;

    for shift in -3i8..=3i8 {
        let mut in_range = 0isize;
        let mut dist_sum = 0.0f64;
        let mut count = 0usize;
        for n in notes {
            if let Some(m) = n.midi {
                let s = m as i16 + (shift as i16) * 12;
                if s >= min_midi && s <= max_midi {
                    in_range += 1;
                }
                dist_sum += ((s as f64) - center).abs();
                count += 1;
            }
        }
        let avg_dist = if count > 0 {
            dist_sum / (count as f64)
        } else {
            0.0
        };
        if in_range > best_in_range || (in_range == best_in_range && avg_dist < best_center_dist) {
            best_in_range = in_range;
            best_center_dist = avg_dist;
            best_shift = shift;
        }
    }
    best_shift
}

fn semitone_to_15key(rel_semitones: u8, policy: AccidentalPolicy) -> (Option<u8>, bool) {
    if let Some(pos) = MAJOR_SCALE_OFFSETS_15
        .iter()
        .position(|&s| s == rel_semitones)
    {
        return (Some(pos as u8), false);
    }

    match policy {
        AccidentalPolicy::Skip => (None, true),
        AccidentalPolicy::NearestDiatonic | AccidentalPolicy::HighlightOnly => {
            // Find closest diatonic offset (tie-break downward for smoother voice leading)
            let mut best_idx = 0usize;
            let mut best_diff = u8::MAX;
            for (idx, &offset) in MAJOR_SCALE_OFFSETS_15.iter().enumerate() {
                let diff = offset.abs_diff(rel_semitones);
                if diff < best_diff {
                    best_diff = diff;
                    best_idx = idx;
                }
            }
            (Some(best_idx as u8), true)
        }
    }
}

fn enforce_sustain_gaps(events: &mut [MappedEvent], gap_min_ms: u64) {
    // Group indices by key_index and truncate overlapping/too-close consecutive notes on the same key
    let mut by_key: [Vec<usize>; 15] = Default::default();
    for (idx, ev) in events.iter().enumerate() {
        if (ev.key_index as usize) < 15 {
            by_key[ev.key_index as usize].push(idx);
        }
    }
    for indices in by_key {
        for pair in indices.windows(2) {
            let cur_idx = pair[0];
            let next_idx = pair[1];
            let cur_start = events[cur_idx].time_ms;
            let cur_end = cur_start + events[cur_idx].duration_ms;
            let next_start = events[next_idx].time_ms;

            if next_start < cur_end + gap_min_ms {
                let target_end = next_start.saturating_sub(gap_min_ms);
                let new_dur = target_end.saturating_sub(cur_start).max(30);
                events[cur_idx].duration_ms = new_dur;
            }
        }
    }
}

fn map_pitched_8key(
    track: &Track,
    instrument: &InstrumentProfile,
    tuning: &TuningConfig,
) -> TrackMappingReport {
    let base_pitches = instrument
        .custom_pitches_c
        .clone()
        .unwrap_or_else(|| vec![50, 57, 60, 62, 65, 67, 69, 72]);
    let key_offset = (tuning.target_key % 12) as i16;
    let shifted_pitches: Vec<i16> = base_pitches
        .iter()
        .map(|&p| p as i16 + key_offset)
        .collect();

    let mut events = Vec::new();
    let mut accidental_count = 0usize;
    let mut folded_count = 0usize;

    for note in &track.source_notes {
        let Some(raw_midi) = note.midi else { continue };
        let mut p = raw_midi as i16;
        let min_p = *shifted_pitches.first().unwrap_or(&48);
        let max_p = *shifted_pitches.last().unwrap_or(&72);
        let mut folded = false;
        while p < min_p {
            p += 12;
            folded = true;
        }
        while p > max_p {
            p -= 12;
            folded = true;
        }

        let (best_idx, best_diff) = shifted_pitches
            .iter()
            .enumerate()
            .min_by_key(|&(_, &sp)| (sp - p).abs())
            .map(|(i, &sp)| (i as u8, (sp - p).abs()))
            .unwrap_or((0, 0));

        let is_acc = best_diff > 0;
        if is_acc {
            accidental_count += 1;
            if tuning.accidental_policy == AccidentalPolicy::Skip {
                continue;
            }
        }
        if folded {
            folded_count += 1;
        }

        events.push(MappedEvent {
            time_ms: note.time_ms,
            duration_ms: 45,
            key_index: best_idx,
            source_midi: Some(raw_midi),
            was_folded: folded,
            was_accidental: is_acc,
            velocity: note.velocity,
        });
    }

    events.sort_by_key(|e| (e.time_ms, e.key_index));
    let mapped = events.len();
    TrackMappingReport {
        track_id: track.id.clone(),
        track_name: track.name.clone(),
        instrument_id: instrument.id.clone(),
        mode: MappingMode::Pitched8Key,
        total_source_notes: track.source_notes.len(),
        mapped_notes: mapped,
        accidental_count,
        folded_count,
        fold_ratio: if mapped > 0 {
            folded_count as f64 / mapped as f64
        } else {
            0.0
        },
        chosen_octave_shift: 0,
        first_note_ms: events.first().map(|e| e.time_ms),
        events,
    }
}

fn map_gm_drum_8key(track: &Track, instrument: &InstrumentProfile, bpm: f64) -> TrackMappingReport {
    let drum_map = track
        .mapping
        .drum_map
        .clone()
        .unwrap_or_else(default_gm_drum_map);
    let simplify = track
        .mapping
        .drum_simplify_level
        .unwrap_or(DrumSimplifyLevel::Medium);
    // BPM-aware thinning threshold (~0.42 beat): keeps crisp 8th-note hi-hats while thinning 16th-note chatter
    let hihat_min_gap_ms = ((60_000.0 / bpm.max(40.0)) * 0.42).round() as u64;

    let mut events: Vec<MappedEvent> = Vec::new();
    let mut last_hihat_ms: Option<u64> = None;

    for note in &track.source_notes {
        let Some(gm) = note.gm_drum else { continue };
        let Some(&key_idx) = drum_map.get(&gm) else {
            continue;
        };

        // Simplification rules to avoid muddy rapid percussion
        match simplify {
            DrumSimplifyLevel::Full => {}
            DrumSimplifyLevel::Medium => {
                // Thin rapid closed/pedal hi-hats closer than 0.42 beat
                if matches!(gm, 42 | 44) {
                    if let Some(prev) = last_hihat_ms {
                        if note.time_ms.saturating_sub(prev) < hihat_min_gap_ms {
                            continue;
                        }
                    }
                    last_hihat_ms = Some(note.time_ms);
                }
            }
            DrumSimplifyLevel::Backbone => {
                // Keep only Kick (35,36), Snare (38,40), Crash (49,57)
                if !matches!(gm, 35 | 36 | 38 | 40 | 49 | 57) {
                    continue;
                }
            }
        }

        events.push(MappedEvent {
            time_ms: note.time_ms,
            duration_ms: 40,
            key_index: key_idx.min(7),
            source_midi: Some(gm),
            was_folded: false,
            was_accidental: false,
            velocity: note.velocity,
        });
    }

    events.sort_by_key(|e| (e.time_ms, e.key_index));
    // Deduplicate identical drum key within 20ms
    events.dedup_by(|b, a| b.key_index == a.key_index && b.time_ms.saturating_sub(a.time_ms) < 20);

    let mapped = events.len();
    TrackMappingReport {
        track_id: track.id.clone(),
        track_name: track.name.clone(),
        instrument_id: instrument.id.clone(),
        mode: MappingMode::GmDrum8Key,
        total_source_notes: track.source_notes.len(),
        mapped_notes: mapped,
        accidental_count: 0,
        folded_count: 0,
        fold_ratio: 0.0,
        chosen_octave_shift: 0,
        first_note_ms: events.first().map(|e| e.time_ms),
        events,
    }
}

/// Maps any pitched melody track onto an unpitched 8-key Sky drum, supporting:
/// - `PitchBuckets`: maps track's [p_min, p_max] smoothly across drum pads 0..=7 (low->bright)
/// - `BeatAccent`: maps bar beat phase (downbeat->Kick 0, backbeat->Snare 1, offbeat->HiHat 4, syncopation->Rim 2/Tom 3)
fn map_melody_to_drum_8key(
    track: &Track,
    instrument: &InstrumentProfile,
    bpm: f64,
) -> TrackMappingReport {
    let strategy = track
        .mapping
        .melody_to_drum_strategy
        .unwrap_or(MelodyToDrumStrategy::PitchBuckets);

    let pitches: Vec<u8> = track.source_notes.iter().filter_map(|n| n.midi).collect();
    let p_min = *pitches.iter().min().unwrap_or(&60);
    let p_max = *pitches.iter().max().unwrap_or(&72);
    let span = (p_max.saturating_sub(p_min)).max(1) as f64;
    let beat_ms = 60_000.0 / bpm.max(40.0);

    let mut events = Vec::with_capacity(track.source_notes.len());
    for note in &track.source_notes {
        let Some(midi) = note.midi else { continue };
        let key_index = match strategy {
            MelodyToDrumStrategy::PitchBuckets => {
                let norm = (midi.saturating_sub(p_min) as f64) / span;
                ((norm * 7.0).round() as u8).min(7)
            }
            MelodyToDrumStrategy::BeatAccent => {
                let beat_pos = (note.time_ms as f64) / beat_ms;
                let bar_beat = beat_pos % 4.0;
                let frac = bar_beat.fract();
                if frac < 0.15 || frac > 0.85 {
                    let beat_idx = (bar_beat.round() as u32) % 4;
                    match beat_idx {
                        0 => 0, // Downbeat -> Kick
                        2 => 1, // Backbeat -> Snare
                        _ => 4, // Beats 2 & 4 -> Hi-hat / mid pulse
                    }
                } else if (frac - 0.5).abs() < 0.15 {
                    2 // Off-beat 8th -> Rim / Clap
                } else {
                    3 // Syncopated 16th -> Tom fill
                }
            }
        };

        events.push(MappedEvent {
            time_ms: note.time_ms,
            duration_ms: 40,
            key_index,
            source_midi: Some(midi),
            was_folded: false,
            was_accidental: false,
            velocity: note.velocity,
        });
    }

    events.sort_by_key(|e| (e.time_ms, e.key_index));
    // Collapse simultaneous chord hits on same drum pad within 25ms
    events.dedup_by(|b, a| b.key_index == a.key_index && b.time_ms.saturating_sub(a.time_ms) < 25);

    let mapped = events.len();
    TrackMappingReport {
        track_id: track.id.clone(),
        track_name: track.name.clone(),
        instrument_id: instrument.id.clone(),
        mode: MappingMode::MelodyToDrum8Key,
        total_source_notes: track.source_notes.len(),
        mapped_notes: mapped,
        accidental_count: 0,
        folded_count: 0,
        fold_ratio: 0.0,
        chosen_octave_shift: 0,
        first_note_ms: events.first().map(|e| e.time_ms),
        events,
    }
}
