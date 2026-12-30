use crate::model::{MappingMode, SourceKind, SourceNote, Track, TrackMapping, TrackRole};

/// Splits a single dense piano track into up to 3 independent tracks:
/// Melody (Skyline highest smooth voice), Bass (lowest root), and Inner Harmony.
pub fn split_single_track_piano(source: &Track, cluster_window_ms: u64) -> Vec<Track> {
    let mut notes: Vec<SourceNote> = source
        .source_notes
        .iter()
        .filter(|n| n.midi.is_some())
        .cloned()
        .collect();
    notes.sort_by_key(|n| (n.time_ms, n.midi.unwrap_or(0)));

    if notes.is_empty() {
        return vec![source.clone()];
    }

    let clusters = group_into_clusters(&notes, cluster_window_ms);
    let mut melody_notes: Vec<SourceNote> = Vec::new();
    let mut bass_notes: Vec<SourceNote> = Vec::new();
    let mut harmony_notes: Vec<SourceNote> = Vec::new();

    let mut prev_melody_midi: Option<i16> = None;

    for cluster in clusters {
        if cluster.len() == 1 {
            let n = cluster[0].clone();
            let m = n.midi.unwrap_or(60) as i16;
            if m < 52 {
                bass_notes.push(n);
            } else {
                prev_melody_midi = Some(m);
                melody_notes.push(n);
            }
            continue;
        }

        // Highest note (with slight preference for smooth continuation from prev melody)
        let melody_idx = pick_melody_index(&cluster, prev_melody_midi);
        let melody_note = cluster[melody_idx].clone();
        prev_melody_midi = melody_note.midi.map(|m| m as i16);
        melody_notes.push(melody_note);

        // Lowest remaining note goes to Bass if below melody
        let mut remaining: Vec<(usize, &SourceNote)> = cluster
            .iter()
            .enumerate()
            .filter(|&(i, _)| i != melody_idx)
            .collect();
        remaining.sort_by_key(|(_, n)| n.midi.unwrap_or(0));

        if let Some((_, lowest)) = remaining.first() {
            bass_notes.push((*lowest).clone());
        }
        for (_, mid) in remaining.iter().skip(1) {
            harmony_notes.push((*mid).clone());
        }
    }

    let mut result = Vec::new();
    if !melody_notes.is_empty() {
        result.push(Track {
            id: format!("{}_melody", source.id),
            name: format!("{} · 主旋律", source.name),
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
            source_notes: melody_notes,
        });
    }
    if !bass_notes.is_empty() {
        result.push(Track {
            id: format!("{}_bass", source.id),
            name: format!("{} · 低音根音", source.name),
            source_kind: SourceKind::Pitched,
            role: TrackRole::Bass,
            record_order: (result.len() + 1) as u32,
            is_anchor_track: result.is_empty(),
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
            source_notes: bass_notes,
        });
    }
    if !harmony_notes.is_empty() {
        result.push(Track {
            id: format!("{}_harmony", source.id),
            name: format!("{} · 和声伴奏", source.name),
            source_kind: SourceKind::Pitched,
            role: TrackRole::Harmony,
            record_order: (result.len() + 1) as u32,
            is_anchor_track: result.is_empty(),
            muted: false,
            mapping: TrackMapping {
                mode: MappingMode::Melody15Key,
                target_instrument_id: "harp".to_string(),
                octave_shift: 0,
                lock_octave_shift: false,
                drum_simplify_level: None,
                drum_map: None,
                melody_to_drum_strategy: None,
            },
            source_notes: harmony_notes,
        });
    }

    result
}

/// Duplicates any track losslessly so the user can bind it to another instrument (e.g., Piano + Violin or Drum melody).
pub fn duplicate_track(source: &Track, new_id: &str, new_name: &str) -> Track {
    let mut copy = source.clone();
    copy.id = new_id.to_string();
    copy.name = new_name.to_string();
    copy.is_anchor_track = false;
    copy
}

/// Merges multiple compatible tracks (either all pitched or all GM percussion) into one
/// combined track preserving all source notes. Mixing pitched and percussion tracks is rejected.
pub fn merge_tracks(tracks: &[&Track], new_id: &str, new_name: &str) -> Result<Track, String> {
    if tracks.is_empty() {
        return Err("无法合并：至少需要选择一条轨道".to_string());
    }

    let has_pitched = tracks.iter().any(|t| t.source_kind == SourceKind::Pitched);
    let has_percussion = tracks
        .iter()
        .any(|t| t.source_kind == SourceKind::GmPercussion);

    if has_pitched && has_percussion {
        return Err(
            "无法合并：打击乐轨道（GmPercussion）与旋律/和声轨道（Pitched）不能混合合并"
                .to_string(),
        );
    }

    if has_percussion {
        let mut all_notes: Vec<SourceNote> = tracks
            .iter()
            .flat_map(|t| t.source_notes.iter().cloned())
            .collect();
        all_notes.sort_by_key(|n| (n.time_ms, n.gm_drum.unwrap_or(0), n.midi.unwrap_or(0)));

        let first = tracks[0];
        let mode = MappingMode::GmDrum8Key;
        let target_instrument_id = if first.mapping.target_instrument_id.trim().is_empty() {
            "drum_prophecy".to_string()
        } else {
            first.mapping.target_instrument_id.clone()
        };

        return Ok(Track {
            id: new_id.to_string(),
            name: new_name.to_string(),
            source_kind: SourceKind::GmPercussion,
            role: TrackRole::Percussion,
            record_order: 1,
            is_anchor_track: true,
            muted: false,
            mapping: TrackMapping {
                mode,
                target_instrument_id,
                octave_shift: 0,
                lock_octave_shift: false,
                drum_simplify_level: first.mapping.drum_simplify_level,
                drum_map: first.mapping.drum_map.clone(),
                melody_to_drum_strategy: None,
            },
            source_notes: all_notes,
        });
    }

    let mut all_notes: Vec<SourceNote> = tracks
        .iter()
        .flat_map(|t| t.source_notes.iter().cloned())
        .collect();
    all_notes.sort_by_key(|n| (n.time_ms, n.midi.unwrap_or(0)));

    Ok(Track {
        id: new_id.to_string(),
        name: new_name.to_string(),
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
        source_notes: all_notes,
    })
}

/// Combines selected pitched tracks into a single clean solo track for Public Live Full-Song mode.
/// Enforces max concurrent notes per cluster, prioritizing highest melody note and lowest bass root,
/// while removing duplicate pitch classes when over limit.
pub fn solo_mixdown(tracks: &[&Track], max_concurrent: usize, cluster_window_ms: u64) -> Track {
    let limit = max_concurrent.max(1);
    let mut all_notes: Vec<SourceNote> = tracks
        .iter()
        .filter(|t| !t.muted && t.source_kind == SourceKind::Pitched)
        .flat_map(|t| t.source_notes.iter().filter(|n| n.midi.is_some()).cloned())
        .collect();
    all_notes.sort_by_key(|n| (n.time_ms, n.midi.unwrap_or(0)));

    let clusters = group_into_clusters(&all_notes, cluster_window_ms);
    let mut kept: Vec<SourceNote> = Vec::new();

    for mut cluster in clusters {
        // Deduplicate exact same MIDI pitch in the same cluster (keep longest duration)
        cluster.sort_by_key(|n| (n.midi.unwrap_or(0), std::cmp::Reverse(n.duration_ms)));
        cluster.dedup_by_key(|n| n.midi.unwrap_or(0));

        if cluster.len() <= limit {
            kept.extend(cluster);
            continue;
        }

        // Priority: highest note (melody) + lowest note (bass root) + distinct pitch classes from top down
        let mut selected: Vec<SourceNote> = Vec::with_capacity(limit);
        let highest = cluster.pop().unwrap();
        let lowest = cluster.remove(0);
        selected.push(highest);
        if limit >= 2 {
            selected.push(lowest);
        }

        // Fill remaining slots from high-to-low, preferring non-duplicate pitch classes
        cluster.reverse();
        for cand in &cluster {
            if selected.len() >= limit {
                break;
            }
            let pc = cand.midi.unwrap_or(0) % 12;
            let dup_pc = selected.iter().any(|s| s.midi.unwrap_or(0) % 12 == pc);
            if !dup_pc {
                selected.push(cand.clone());
            }
        }
        // If still under limit, fill with remaining highest notes
        for cand in cluster {
            if selected.len() >= limit {
                break;
            }
            if !selected.iter().any(|s| s.midi == cand.midi) {
                selected.push(cand);
            }
        }
        selected.sort_by_key(|n| (n.time_ms, n.midi.unwrap_or(0)));
        kept.extend(selected);
    }

    kept.sort_by_key(|n| (n.time_ms, n.midi.unwrap_or(0)));
    Track {
        id: "solo_mixdown".to_string(),
        name: "公共独奏精简合并轨".to_string(),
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
        source_notes: kept,
    }
}

fn group_into_clusters(notes: &[SourceNote], window_ms: u64) -> Vec<Vec<SourceNote>> {
    let mut clusters: Vec<Vec<SourceNote>> = Vec::new();
    for note in notes {
        if let Some(last) = clusters.last_mut() {
            let anchor_t = last[0].time_ms;
            if note.time_ms.saturating_sub(anchor_t) <= window_ms {
                last.push(note.clone());
                continue;
            }
        }
        clusters.push(vec![note.clone()]);
    }
    clusters
}

fn pick_melody_index(cluster: &[SourceNote], prev_melody: Option<i16>) -> usize {
    let max_midi = cluster.iter().filter_map(|n| n.midi).max().unwrap_or(60) as i16;

    // Skyline: highest pitch, unless another note within 3 semitones of top is much closer to prev_melody
    let mut best_idx = 0usize;
    let mut best_score = f64::NEG_INFINITY;
    for (i, n) in cluster.iter().enumerate() {
        let m = n.midi.unwrap_or(0) as i16;
        let height_score = (m - max_midi) as f64 * 2.0; // 0 for highest, negative below
        let continuity_penalty = match prev_melody {
            Some(prev) => -((m - prev).abs() as f64 * 0.15),
            None => 0.0,
        };
        let score = height_score + continuity_penalty;
        if score > best_score {
            best_score = score;
            best_idx = i;
        }
    }
    best_idx
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::DrumSimplifyLevel;

    fn make_pitched_track(id: &str, midi: u8, time_ms: u64) -> Track {
        Track {
            id: id.to_string(),
            name: format!("Pitched {}", id),
            source_kind: SourceKind::Pitched,
            role: TrackRole::Melody,
            record_order: 1,
            is_anchor_track: false,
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
            source_notes: vec![SourceNote {
                time_ms,
                duration_ms: 300,
                midi: Some(midi),
                gm_drum: None,
                velocity: 100,
            }],
        }
    }

    fn make_drum_track(id: &str, instrument_id: &str, gm_drum: u8, time_ms: u64) -> Track {
        Track {
            id: id.to_string(),
            name: format!("Drum {}", id),
            source_kind: SourceKind::GmPercussion,
            role: TrackRole::Percussion,
            record_order: 2,
            is_anchor_track: false,
            muted: false,
            mapping: TrackMapping {
                mode: MappingMode::GmDrum8Key,
                target_instrument_id: instrument_id.to_string(),
                octave_shift: 0,
                lock_octave_shift: false,
                drum_simplify_level: Some(DrumSimplifyLevel::Full),
                drum_map: None,
                melody_to_drum_strategy: None,
            },
            source_notes: vec![SourceNote {
                time_ms,
                duration_ms: 80,
                midi: None,
                gm_drum: Some(gm_drum),
                velocity: 110,
            }],
        }
    }

    #[test]
    fn test_merge_tracks_rejects_mixed_pitched_and_percussion() {
        let piano = make_pitched_track("t_piano", 60, 0);
        let drum = make_drum_track("t_drum", "drum_fortune", 36, 100);

        let err = merge_tracks(&[&piano, &drum], "merged_1", "合并轨道")
            .expect_err("mixing pitched and percussion tracks must fail instead of dropping drums");
        assert!(err.contains("打击乐"));
    }

    #[test]
    fn test_merge_tracks_all_percussion_preserves_kind_mode_instrument_and_notes() {
        let drum_a = make_drum_track("t_drum_a", "drum_fortune", 36, 200);
        let drum_b = make_drum_track("t_drum_b", "drum_prophecy", 38, 100);

        let merged = merge_tracks(&[&drum_a, &drum_b], "merged_drums", "合鼓轨")
            .expect("merging percussion tracks must succeed");
        assert_eq!(merged.source_kind, SourceKind::GmPercussion);
        assert_eq!(merged.role, TrackRole::Percussion);
        assert_eq!(merged.mapping.mode, MappingMode::GmDrum8Key);
        assert_eq!(merged.mapping.target_instrument_id, "drum_fortune");
        assert_eq!(
            merged.mapping.drum_simplify_level,
            Some(DrumSimplifyLevel::Full)
        );
        assert_eq!(merged.source_notes.len(), 2);
        assert_eq!(merged.source_notes[0].time_ms, 100);
        assert_eq!(merged.source_notes[0].gm_drum, Some(38));
        assert_eq!(merged.source_notes[1].time_ms, 200);
        assert_eq!(merged.source_notes[1].gm_drum, Some(36));
    }

    #[test]
    fn test_merge_tracks_all_pitched_and_empty_rejection() {
        let p1 = make_pitched_track("p1", 64, 300);
        let p2 = make_pitched_track("p2", 60, 100);

        let merged = merge_tracks(&[&p1, &p2], "merged_pitched", "合并旋律")
            .expect("merging pitched tracks must succeed");
        assert_eq!(merged.source_kind, SourceKind::Pitched);
        assert_eq!(merged.mapping.mode, MappingMode::Melody15Key);
        assert_eq!(merged.mapping.target_instrument_id, "piano_standard");
        assert_eq!(merged.source_notes.len(), 2);
        assert_eq!(merged.source_notes[0].midi, Some(60));
        assert_eq!(merged.source_notes[1].midi, Some(64));

        assert!(merge_tracks(&[], "empty", "空").is_err());
    }
}
