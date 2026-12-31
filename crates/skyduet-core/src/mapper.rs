use crate::instruments::default_gm_drum_map_for_instrument;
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

/// Recomputes anchor track & recommended recording order within the active clip window
/// (or across the full song when `effective_scene_mode() == FullSong`).
/// Unpitched percussion tracks (`GmDrum8Key` / `MelodyToDrum8Key` / unpitched `GmPercussion`)
/// are deprioritized behind pitched tracks so they never steal the default audio-sync anchor
/// from melody, harmony, or bass tracks (Issue #75).
pub fn refresh_clip_anchor_order(project: &mut SkyDuetProject) -> Option<(String, u64)> {
    let (win_start, win_end) =
        if project.effective_scene_mode() == crate::model::ClipSceneMode::FullSong {
            (0, project.meta.duration_ms)
        } else {
            (project.duet_clip.start_ms, project.duet_clip.end_ms)
        };
    let (sliced, _) = slice_and_trim_tracks(&project.tracks, win_start, win_end);
    let mut order: Vec<(usize, bool, u64, u8)> = sliced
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
            let is_unpitched_percussion = matches!(
                t.mapping.mode,
                MappingMode::GmDrum8Key | MappingMode::MelodyToDrum8Key
            ) || (t.source_kind == SourceKind::GmPercussion
                && t.mapping.mode != MappingMode::Pitched8Key);
            let prio = match t.role {
                TrackRole::Melody => 0,
                TrackRole::Harmony => 1,
                TrackRole::Bass => 2,
                TrackRole::Percussion => 3,
            };
            (idx, is_unpitched_percussion, first, prio)
        })
        .collect();

    order.sort_by_key(|&(_, is_unpitched, first, prio)| (is_unpitched, first, prio));
    for t in &mut project.tracks {
        t.is_anchor_track = false;
    }

    let mut anchor_info = None;
    for (rank, (idx, _, first_ms, _)) in order.into_iter().enumerate() {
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
    // Defensive normalization in case a corrupted legacy instrument JSON has min_midi_c > max_midi_c
    let raw_min = instrument.min_midi_c.min(instrument.max_midi_c) as i16;
    let raw_max = instrument.min_midi_c.max(instrument.max_midi_c) as i16;
    let base_min = raw_min + key_offset;
    let base_max = raw_max + key_offset;

    // Determine integer octave shift:
    // - Explicit lock (`lock_octave_shift == true`) or non-zero shift skips auto-search.
    // - Legacy/default (`octave_shift == 0 && !lock_octave_shift`) auto-searches best octave shift.
    let chosen_octave_shift = if track.mapping.lock_octave_shift || track.mapping.octave_shift != 0
    {
        track.mapping.octave_shift
    } else {
        choose_best_octave_shift(&track.source_notes, base_min, base_max)
    };

    let mut events: Vec<MappedEvent> = Vec::with_capacity(track.source_notes.len());
    let mut skipped_accidental_count = 0usize;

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
        let Some(key_index) = key_opt else {
            if is_accidental {
                skipped_accidental_count += 1;
            }
            continue;
        };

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

    // Sort by (time_ms ASC, key_index ASC, duration_ms DESC, velocity DESC), then deduplicate
    // simultaneous collisions on the exact same (time_ms, key_index) keeping the longest duration
    // (breaking ties by highest velocity).
    events.sort_by(|a, b| {
        a.time_ms
            .cmp(&b.time_ms)
            .then_with(|| a.key_index.cmp(&b.key_index))
            .then_with(|| b.duration_ms.cmp(&a.duration_ms))
            .then_with(|| b.velocity.cmp(&a.velocity))
    });
    events
        .dedup_by(|later, kept| later.time_ms == kept.time_ms && later.key_index == kept.key_index);

    if instrument.supports_sustain {
        enforce_sustain_gaps(&mut events, sustain_gap_ms);
    }

    let mapped_notes = events.len();
    let accidental_count =
        skipped_accidental_count + events.iter().filter(|e| e.was_accidental).count();
    let folded_count = events.iter().filter(|e| e.was_folded).count();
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
            let next_start = events[next_idx].time_ms;
            let max_span = next_start.saturating_sub(cur_start);
            let cur_end = cur_start.saturating_add(events[cur_idx].duration_ms);

            if next_start < cur_end.saturating_add(gap_min_ms) {
                let target_end = next_start.saturating_sub(gap_min_ms);
                let ideal_dur = target_end.saturating_sub(cur_start);
                // Prefer >= 30ms hold when space permits, but strictly guarantee
                // cur.time_ms + cur.duration_ms <= next.time_ms (and never lengthen cur).
                let new_dur = ideal_dur
                    .max(30)
                    .min(events[cur_idx].duration_ms)
                    .min(max_span);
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
        let min_p = shifted_pitches.iter().copied().min().unwrap_or(48);
        let max_p = shifted_pitches.iter().copied().max().unwrap_or(72);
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
        .unwrap_or_else(|| default_gm_drum_map_for_instrument(&instrument.id));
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{InstrumentArchetype, TrackMapping};

    fn make_sustain_violin() -> InstrumentProfile {
        InstrumentProfile {
            id: "violin_triumph".to_string(),
            name_zh: "凯旋小提琴".to_string(),
            name_en: "Triumph Violin".to_string(),
            archetype: InstrumentArchetype::Melody15KeySustain,
            key_count: 15,
            base_octave: 4,
            min_midi_c: 60,
            max_midi_c: 84,
            custom_pitches_c: None,
            supports_sustain: true,
            recommended_roles: vec!["melody".to_string()],
            synth_timbre: "bowed_high".to_string(),
            verified_on_steam: true,
            icon_asset: None,
        }
    }

    fn make_pitched_track(notes: Vec<SourceNote>) -> Track {
        Track {
            id: "t1".to_string(),
            name: "Melody".to_string(),
            source_kind: SourceKind::Pitched,
            role: TrackRole::Melody,
            record_order: 1,
            is_anchor_track: true,
            muted: false,
            mapping: TrackMapping {
                mode: MappingMode::Melody15Key,
                target_instrument_id: "violin_triumph".to_string(),
                octave_shift: 0,
                lock_octave_shift: false,
                drum_simplify_level: None,
                drum_map: None,
                melody_to_drum_strategy: None,
            },
            source_notes: notes,
        }
    }

    #[test]
    fn test_map_melody_15key_dedups_same_time_and_key_by_longest_duration_then_velocity() {
        let inst = make_sustain_violin();
        let tuning = TuningConfig {
            target_key: 0, // C Major: C4=60 -> key 0, C#4=61 snaps to C4 -> key 0, C3=48 folds to C4 -> key 0
            accidental_policy: AccidentalPolicy::NearestDiatonic,
        };
        let track = make_pitched_track(vec![
            // Anchor high notes at t=200ms so auto octave shift stays at 0
            SourceNote {
                time_ms: 200,
                duration_ms: 200,
                midi: Some(76), // E5 -> key 9
                gm_drum: None,
                velocity: 90,
            },
            SourceNote {
                time_ms: 200,
                duration_ms: 200,
                midi: Some(84), // C6 -> key 14
                gm_drum: None,
                velocity: 90,
            },
            // At t=100ms, three notes all collide on key 0 (C4=60):
            // 1) short duration, high velocity
            SourceNote {
                time_ms: 100,
                duration_ms: 200,
                midi: Some(60),
                gm_drum: None,
                velocity: 120,
            },
            // 2) longest duration (600ms), lower velocity
            SourceNote {
                time_ms: 100,
                duration_ms: 600,
                midi: Some(61), // snaps to key 0
                gm_drum: None,
                velocity: 70,
            },
            // 3) tied longest duration (600ms), higher velocity -> MUST WIN
            SourceNote {
                time_ms: 100,
                duration_ms: 600,
                midi: Some(36), // C2 folds +24 to 60 -> key 0
                gm_drum: None,
                velocity: 105,
            },
            // Different key at same timestamp must NOT be deduplicated
            SourceNote {
                time_ms: 100,
                duration_ms: 300,
                midi: Some(64), // E4 -> key 2
                gm_drum: None,
                velocity: 90,
            },
        ]);

        let report = map_track(&track, &inst, &tuning, 120.0, 35);
        assert_eq!(report.chosen_octave_shift, 0);
        assert_eq!(
            report.events.len(),
            4,
            "3 collisions on key 0 at t=100ms must collapse to 1 (+ key 2 at t=100ms + 2 notes at t=200ms)"
        );
        assert_eq!(report.mapped_notes, 4);
        assert!(report.fold_ratio <= 1.0);

        let key0 = report
            .events
            .iter()
            .find(|e| e.time_ms == 100 && e.key_index == 0)
            .expect("key 0 event");
        assert_eq!(key0.time_ms, 100);
        assert_eq!(key0.duration_ms, 600);
        assert_eq!(key0.velocity, 105);
        assert_eq!(key0.source_midi, Some(36));

        let key2 = report
            .events
            .iter()
            .find(|e| e.time_ms == 100 && e.key_index == 2)
            .expect("key 2 event");
        assert_eq!(key2.duration_ms, 300);
    }

    #[test]
    fn test_enforce_sustain_gaps_never_ends_after_next_note_even_under_tight_spacing() {
        let inst = make_sustain_violin();
        let tuning = TuningConfig {
            target_key: 0,
            accidental_policy: AccidentalPolicy::NearestDiatonic,
        };
        // Two notes on same key (C4 -> key 0) only 15ms apart (< 30ms AND < 35ms gap_min_ms),
        // followed by a third note 50ms later (< 30 + 35ms), followed by a fourth note 1000ms later.
        let track = make_pitched_track(vec![
            SourceNote {
                time_ms: 100,
                duration_ms: 500,
                midi: Some(60),
                gm_drum: None,
                velocity: 90,
            },
            SourceNote {
                time_ms: 115, // only 15ms after previous!
                duration_ms: 1200,
                midi: Some(60),
                gm_drum: None,
                velocity: 100,
            },
            SourceNote {
                time_ms: 165, // 50ms after t=115
                duration_ms: 800,
                midi: Some(60),
                gm_drum: None,
                velocity: 100,
            },
            SourceNote {
                time_ms: 1165, // 1000ms after t=165
                duration_ms: 500,
                midi: Some(60),
                gm_drum: None,
                velocity: 100,
            },
        ]);

        let report = map_track(&track, &inst, &tuning, 120.0, 35);
        assert_eq!(report.events.len(), 4);

        // Strictly guarantee cur.time_ms + cur.duration_ms <= next.time_ms for ALL pairs
        for pair in report.events.windows(2) {
            let cur_end = pair[0].time_ms + pair[0].duration_ms;
            assert!(
                cur_end <= pair[1].time_ms,
                "cur event [{}, {}] must NEVER end after next start {}",
                pair[0].time_ms,
                cur_end,
                pair[1].time_ms
            );
        }

        // Exact checks:
        // Event 0 (100 -> 115, span=15ms): clamped to 15ms so key-up does not cut off event 1
        assert_eq!(report.events[0].duration_ms, 15);
        // Event 1 (115 -> 165, span=50ms, gap=35ms): keeps 30ms hold with 20ms gap before 165
        assert_eq!(report.events[1].duration_ms, 30);
        // Event 2 (165 -> 1165, span=1000ms, dur=800ms): 165+800+35=1000 <= 1165, stays 800ms
        assert_eq!(report.events[2].duration_ms, 800);
        // Event 3 (last): untouched
        assert_eq!(report.events[3].duration_ms, 500);
    }

    #[test]
    fn test_map_melody_15key_defensively_handles_inverted_corrupted_pitch_range() {
        let mut corrupted_inst = make_sustain_violin();
        // Corrupted legacy JSON where min_midi_c > max_midi_c (would previously panic in clamp)
        corrupted_inst.min_midi_c = 84;
        corrupted_inst.max_midi_c = 60;

        let tuning = TuningConfig {
            target_key: 0,
            accidental_policy: AccidentalPolicy::NearestDiatonic,
        };
        let track = make_pitched_track(vec![SourceNote {
            time_ms: 0,
            duration_ms: 400,
            midi: Some(72),
            gm_drum: None,
            velocity: 96,
        }]);

        let report = map_track(&track, &corrupted_inst, &tuning, 120.0, 35);
        assert_eq!(report.events.len(), 1);
        assert!(report.events[0].key_index < 15);
    }

    #[test]
    fn test_map_melody_15key_recomputes_accidental_count_after_dedup_and_preserves_skip_count() {
        let inst = make_sustain_violin();

        // 1. NearestDiatonic: colliding accidental beaten by diatonic note on same (time, key)
        //    must not count as accidental, and two colliding accidentals collapse to 1.
        let tuning_nearest = TuningConfig {
            target_key: 0,
            accidental_policy: AccidentalPolicy::NearestDiatonic,
        };
        let track = make_pitched_track(vec![
            // Anchor high notes so auto octave shift stays at 0
            SourceNote {
                time_ms: 0,
                duration_ms: 200,
                midi: Some(84), // C6 diatonic -> key 14
                gm_drum: None,
                velocity: 90,
            },
            SourceNote {
                time_ms: 50,
                duration_ms: 200,
                midi: Some(76), // E5 diatonic -> key 9
                gm_drum: None,
                velocity: 90,
            },
            // At t=100ms, key 0 collision: C4 (diatonic, dur=500) beats C#4 (accidental, dur=200)
            SourceNote {
                time_ms: 100,
                duration_ms: 500,
                midi: Some(60),
                gm_drum: None,
                velocity: 100,
            },
            SourceNote {
                time_ms: 100,
                duration_ms: 200,
                midi: Some(61), // snaps to key 0, dropped by dedup
                gm_drum: None,
                velocity: 80,
            },
            // At t=200ms, two accidentals both collide on key 1 (D4): D#4 (63) and D#3 folded (51)
            SourceNote {
                time_ms: 200,
                duration_ms: 300,
                midi: Some(63),
                gm_drum: None,
                velocity: 95,
            },
            SourceNote {
                time_ms: 200,
                duration_ms: 150,
                midi: Some(51), // folds to 63 -> snaps to key 1, dropped by dedup
                gm_drum: None,
                velocity: 85,
            },
        ]);

        let report = map_track(&track, &inst, &tuning_nearest, 120.0, 35);
        assert_eq!(report.chosen_octave_shift, 0);
        assert_eq!(report.mapped_notes, 4);
        assert_eq!(
            report.accidental_count, 1,
            "accidental_count must reflect post-dedup surviving accidental events"
        );
        assert!(report.accidental_count <= report.mapped_notes);

        // 2. Skip mode: skipped accidentals remain counted while mapped_notes only counts kept diatonics
        let tuning_skip = TuningConfig {
            target_key: 0,
            accidental_policy: AccidentalPolicy::Skip,
        };
        let report_skip = map_track(&track, &inst, &tuning_skip, 120.0, 35);
        assert_eq!(report_skip.mapped_notes, 3); // C6 at t=0, E5 at t=50, C4 at t=100
        assert_eq!(
            report_skip.accidental_count, 3,
            "Skip mode must still report all skipped accidental source notes"
        );
    }

    #[test]
    fn test_contrabass_lock_octave_shift_preserves_original_octave_and_legacy_compat() {
        let contrabass = InstrumentProfile {
            id: "contrabass".to_string(),
            name_zh: "低音提琴".to_string(),
            name_en: "Contrabass".to_string(),
            archetype: InstrumentArchetype::Melody15KeyNonsustain,
            key_count: 15,
            base_octave: 1,
            min_midi_c: 24,
            max_midi_c: 48,
            custom_pitches_c: None,
            supports_sustain: false,
            recommended_roles: vec!["bass".to_string()],
            synth_timbre: "bass_pluck".to_string(),
            verified_on_steam: false,
            icon_asset: Some("contrabass.webp".to_string()),
        };
        // Ab Major (key_offset = 8): contrabass valid range is MIDI 32..=56 (center 44.0).
        let tuning_ab = TuningConfig {
            target_key: 8,
            accidental_policy: AccidentalPolicy::NearestDiatonic,
        };
        // Ab1..Ab2 diatonic bass line (MIDI 32..=44) anchored in the lower octave:
        // all notes fit in [32, 56] at both shift=0 (avg dist 8.25 from center 44.0)
        // and shift=+1 (avg dist 3.75 from center 44.0), so auto-search picks +1.
        let bass_notes: Vec<SourceNote> = [32u8, 32, 34, 36, 37, 39, 32, 44]
            .iter()
            .enumerate()
            .map(|(idx, &midi)| SourceNote {
                time_ms: (idx as u64) * 250,
                duration_ms: 200,
                midi: Some(midi),
                gm_drum: None,
                velocity: 96,
            })
            .collect();

        // 1. Legacy .skyduet TrackMapping JSON without `lockOctaveShift` defaults to false (auto)
        let legacy_mapping_json = r#"{
            "mode": "melody_15key",
            "targetInstrumentId": "contrabass",
            "octaveShift": 0
        }"#;
        let legacy_mapping: TrackMapping = serde_json::from_str(legacy_mapping_json)
            .expect("legacy TrackMapping without lockOctaveShift must deserialize cleanly");
        assert_eq!(legacy_mapping.octave_shift, 0);
        assert!(!legacy_mapping.lock_octave_shift);

        let auto_track = Track {
            id: "bass_1".to_string(),
            name: "Contrabass".to_string(),
            source_kind: SourceKind::Pitched,
            role: TrackRole::Bass,
            record_order: 1,
            is_anchor_track: true,
            muted: false,
            mapping: legacy_mapping,
            source_notes: bass_notes.clone(),
        };

        let auto_report = map_track(&auto_track, &contrabass, &tuning_ab, 120.0, 35);
        assert_eq!(
            auto_report.chosen_octave_shift, 1,
            "legacy auto mode preserves center-distance octave search (+1)"
        );
        assert_eq!(auto_report.folded_count, 0);

        // 2. Explicit lock on original octave (`lock_octave_shift: true`, `octave_shift: 0`)
        let mut locked_track = auto_track.clone();
        locked_track.mapping.lock_octave_shift = true;
        let locked_json = serde_json::to_string(&locked_track.mapping).unwrap();
        assert!(locked_json.contains("\"lockOctaveShift\":true"));
        let roundtripped_mapping: TrackMapping = serde_json::from_str(&locked_json).unwrap();
        assert!(roundtripped_mapping.lock_octave_shift);
        assert_eq!(roundtripped_mapping.octave_shift, 0);

        let locked_report = map_track(&locked_track, &contrabass, &tuning_ab, 120.0, 35);
        assert_eq!(locked_report.chosen_octave_shift, 0);
        assert_eq!(locked_report.folded_count, 0);
        assert_eq!(locked_report.mapped_notes, bass_notes.len());
        assert_eq!(
            locked_report.events[0].key_index, 0,
            "Ab1 (MIDI 32) must map to lowest key 0 instead of being shifted up +1 octave"
        );
        assert_eq!(locked_report.events.last().unwrap().key_index, 7);
    }

    #[test]
    fn test_map_gm_drum_8key_uses_calibrated_drum_standard_map_and_preserves_fortune() {
        let reg = crate::instruments::InstrumentRegistry::load_embedded().unwrap();
        let drum_std = reg.get("drum_standard").unwrap();
        let drum_fortune = reg.get("drum_fortune").unwrap();
        let tuning = TuningConfig {
            target_key: 0,
            accidental_policy: AccidentalPolicy::NearestDiatonic,
        };
        let notes = vec![
            SourceNote {
                time_ms: 0,
                duration_ms: 40,
                midi: None,
                gm_drum: Some(36), // Kick
                velocity: 100,
            },
            SourceNote {
                time_ms: 250,
                duration_ms: 40,
                midi: None,
                gm_drum: Some(38), // Snare
                velocity: 100,
            },
            SourceNote {
                time_ms: 500,
                duration_ms: 40,
                midi: None,
                gm_drum: Some(42), // Closed Hi-Hat
                velocity: 100,
            },
            SourceNote {
                time_ms: 750,
                duration_ms: 40,
                midi: None,
                gm_drum: Some(49), // Crash
                velocity: 100,
            },
        ];
        let track = Track {
            id: "drum_1".to_string(),
            name: "Drums".to_string(),
            source_kind: SourceKind::GmPercussion,
            role: TrackRole::Percussion,
            record_order: 1,
            is_anchor_track: false,
            muted: false,
            mapping: TrackMapping {
                mode: MappingMode::GmDrum8Key,
                target_instrument_id: "drum_standard".to_string(),
                octave_shift: 0,
                lock_octave_shift: false,
                drum_simplify_level: Some(DrumSimplifyLevel::Full),
                drum_map: None,
                melody_to_drum_strategy: None,
            },
            source_notes: notes,
        };

        let std_report = map_track(&track, drum_std, &tuning, 120.0, 35);
        let std_keys: Vec<u8> = std_report.events.iter().map(|e| e.key_index).collect();
        assert_eq!(std_keys, vec![0, 3, 5, 7]);

        let fortune_report = map_track(&track, drum_fortune, &tuning, 120.0, 35);
        let fortune_keys: Vec<u8> = fortune_report.events.iter().map(|e| e.key_index).collect();
        assert_eq!(fortune_keys, vec![0, 1, 4, 5]);
    }

    #[test]
    fn test_refresh_clip_anchor_order_deprioritizes_unpitched_percussion_behind_bass_and_melody() {
        use crate::model::{DuetClip, PlayMode, ProjectMeta};

        let mut project = SkyDuetProject {
            schema_version: "1.1".to_string(),
            meta: ProjectMeta {
                title: "Drum Intro Song".to_string(),
                source_type: "midi".to_string(),
                bpm: 120.0,
                duration_ms: 10_000,
                song_id: None,
                song_title: None,
                artist: None,
                arrangement_label: None,
            },
            play_mode: PlayMode::Duet,
            tuning: TuningConfig {
                target_key: 0,
                accidental_policy: AccidentalPolicy::NearestDiatonic,
            },
            duet_clip: DuetClip::default_for_duration(10_000),
            tracks: vec![
                Track {
                    id: "drums".to_string(),
                    name: "Drums".to_string(),
                    source_kind: SourceKind::GmPercussion,
                    role: TrackRole::Percussion,
                    record_order: 1,
                    is_anchor_track: false,
                    muted: false,
                    mapping: TrackMapping {
                        mode: MappingMode::GmDrum8Key,
                        target_instrument_id: "drum_standard".to_string(),
                        octave_shift: 0,
                        lock_octave_shift: false,
                        drum_simplify_level: Some(DrumSimplifyLevel::Full),
                        drum_map: None,
                        melody_to_drum_strategy: None,
                    },
                    source_notes: vec![SourceNote {
                        time_ms: 0,
                        duration_ms: 100,
                        midi: None,
                        gm_drum: Some(36),
                        velocity: 100,
                    }],
                },
                Track {
                    id: "bass".to_string(),
                    name: "Bass".to_string(),
                    source_kind: SourceKind::Pitched,
                    role: TrackRole::Bass,
                    record_order: 2,
                    is_anchor_track: false,
                    muted: false,
                    mapping: TrackMapping {
                        mode: MappingMode::Melody15Key,
                        target_instrument_id: "cello".to_string(),
                        octave_shift: 0,
                        lock_octave_shift: false,
                        drum_simplify_level: None,
                        drum_map: None,
                        melody_to_drum_strategy: None,
                    },
                    source_notes: vec![SourceNote {
                        time_ms: 500,
                        duration_ms: 400,
                        midi: Some(48),
                        gm_drum: None,
                        velocity: 90,
                    }],
                },
                Track {
                    id: "melody".to_string(),
                    name: "Melody".to_string(),
                    source_kind: SourceKind::Pitched,
                    role: TrackRole::Melody,
                    record_order: 3,
                    is_anchor_track: false,
                    muted: false,
                    mapping: TrackMapping {
                        mode: MappingMode::Melody15Key,
                        target_instrument_id: "piano_winter".to_string(),
                        octave_shift: 0,
                        lock_octave_shift: false,
                        drum_simplify_level: None,
                        drum_map: None,
                        melody_to_drum_strategy: None,
                    },
                    source_notes: vec![SourceNote {
                        time_ms: 500,
                        duration_ms: 400,
                        midi: Some(72),
                        gm_drum: None,
                        velocity: 100,
                    }],
                },
            ],
        };

        let anchor = refresh_clip_anchor_order(&mut project).expect("must select anchor");
        // Even though drums start at t=0ms, pitched Melody (t=500ms, prio 0) must be anchor,
        // followed by Bass (prio 2), with unpitched Drums last!
        assert_eq!(anchor, ("melody".to_string(), 500));
        assert!(project.tracks[2].is_anchor_track);
        assert_eq!(project.tracks[2].record_order, 1);
        assert_eq!(project.tracks[1].record_order, 2);
        assert_eq!(project.tracks[0].record_order, 3);
        assert!(!project.tracks[0].is_anchor_track);

        // In FullSong mode, refresh_clip_anchor_order must inspect 0..duration_ms even if duet_clip
        // holds a stale narrow window (e.g., 40s..95s from a legacy v1.1 project)
        project.duet_clip.scene_mode = Some(crate::model::ClipSceneMode::FullSong);
        project.duet_clip.start_ms = 4_000;
        project.duet_clip.end_ms = 9_500;
        let full_song_anchor =
            refresh_clip_anchor_order(&mut project).expect("FullSong must still find early anchor");
        assert_eq!(full_song_anchor, ("melody".to_string(), 500));
    }
}
