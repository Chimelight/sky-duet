use crate::model::{
    fit_clip_range_for_window, ClipRange, ClipSceneMode, HighlightCandidate, SkyDuetProject,
    SourceKind, TrackRole, CUSTOM_SHORT_LIMIT_MS, HARMONY_HALL_LIMIT_MS,
    MIN_EFFECTIVE_CLIP_WINDOW_MS, SHARED_MEMORY_LIMIT_MS,
};

/// Coarse segment length (4s) used for chorus self-similarity analysis.
const HIGHLIGHT_SEGMENT_LEN_MS: u64 = 4_000;

/// Hard upper bound on 4-second highlight analysis segments (900 segments = 3,600,000 ms = 1 hour).
/// Aligns with `MAX_INBOX_TIME_MS` and prevents OOM or quadratic CPU stalls if an unvalidated
/// project supplies an extreme `meta.duration_ms`.
pub const MAX_HIGHLIGHT_SEGMENTS: usize = 900;

/// Recommends up to `top_k` non-overlapping Highlight clip windows fitting within
/// `project.duet_clip.effective_window_ms()`.
pub fn recommend_highlights(project: &SkyDuetProject, top_k: usize) -> Vec<HighlightCandidate> {
    recommend_highlights_for_window(project, project.duet_clip.effective_window_ms(), top_k)
}

/// Recommends up to `top_k` non-overlapping Highlight clip windows fitting within `window_ms`
/// (e.g. 115s for 120s Shared Memory, 55s for 60s Harmony Hall, 25s for 30s custom clip).
///
/// Weights strictly follow ADR spec:
/// - Density & melodic activity: 0.35
/// - Chorus self-similarity:     0.30
/// - Multi-track richness:       0.20
/// - Phrase boundary alignment:  0.15
pub fn recommend_highlights_for_window(
    project: &SkyDuetProject,
    window_ms: u64,
    top_k: usize,
) -> Vec<HighlightCandidate> {
    if top_k == 0 {
        return Vec::new();
    }
    let seg_len_ms: u64 = HIGHLIGHT_SEGMENT_LEN_MS;
    let max_analyzable_ms = (MAX_HIGHLIGHT_SEGMENTS as u64).saturating_mul(seg_len_ms);
    let total_ms = project.meta.duration_ms.min(max_analyzable_ms);
    let window_ms = window_ms.max(MIN_EFFECTIVE_CLIP_WINDOW_MS);

    if total_ms <= window_ms {
        return vec![HighlightCandidate {
            rank: 1,
            start_ms: 0,
            end_ms: total_ms,
            total_score: 1.0,
            density_score: 1.0,
            chorus_score: 1.0,
            richness_score: 1.0,
            boundary_score: 1.0,
            reason: "整曲时长已在留影安全窗内，建议完整录制".to_string(),
        }];
    }

    let safe_bpm = if project.meta.bpm.is_finite() {
        project.meta.bpm.clamp(40.0, 999.0)
    } else {
        120.0
    };
    let beat_ms = 60_000.0 / safe_bpm;
    let bar_ms = (beat_ms * 4.0).round().max(1_000.0) as u64;
    let step_ms = bar_ms.clamp(1_000, 2_000);

    // Precompute coarse 4-second melodic interval profiles for chorus self-similarity
    let num_segs = (total_ms.div_ceil(seg_len_ms) as usize).min(MAX_HIGHLIGHT_SEGMENTS);
    let seg_profiles: Vec<[f64; 12]> = (0..num_segs)
        .map(|s| {
            let s_start = (s as u64).saturating_mul(seg_len_ms);
            let s_end = s_start.saturating_add(seg_len_ms);
            build_chroma_vector(project, s_start, s_end)
        })
        .collect();
    let seg_has_energy: Vec<bool> = seg_profiles
        .iter()
        .map(|p| p.iter().any(|&v| v > 1e-9))
        .collect();

    // Precompute per-segment chorus repetition score (how strongly it recurs elsewhere >= 16s away)
    let seg_chorus: Vec<f64> = (0..num_segs)
        .map(|i| {
            if !seg_has_energy[i] {
                return 0.0;
            }
            let mut best_sim = 0.0f64;
            for j in 0..num_segs {
                if !seg_has_energy[j] || i.abs_diff(j) < 4 {
                    continue;
                }
                let sim = cosine_similarity(&seg_profiles[i], &seg_profiles[j]);
                if sim > best_sim {
                    best_sim = sim;
                }
            }
            best_sim
        })
        .collect();

    // First pass: evaluate raw density & pitch span across candidate starts for normalization
    let mut raw_candidates = Vec::new();
    let mut start_ms = 0u64;
    let mut max_raw_density = 0.001f64;

    while let Some(end_ms) = start_ms.checked_add(window_ms) {
        if end_ms > total_ms {
            break;
        }
        let raw_density = compute_raw_melody_activity(project, start_ms, end_ms);
        if raw_density > max_raw_density {
            max_raw_density = raw_density;
        }
        raw_candidates.push((start_ms, end_ms, raw_density));
        match start_ms.checked_add(step_ms) {
            Some(next) => start_ms = next,
            None => break,
        }
    }

    let mut scored: Vec<HighlightCandidate> = raw_candidates
        .into_iter()
        .map(|(s_ms, e_ms, raw_density)| {
            let density_score = (raw_density / max_raw_density).clamp(0.0, 1.0);

            let seg_start = (s_ms / seg_len_ms) as usize;
            let seg_end = e_ms.div_ceil(seg_len_ms).min(num_segs as u64) as usize;
            let chorus_score = if seg_end > seg_start {
                let sum: f64 = seg_chorus[seg_start..seg_end].iter().sum();
                (sum / ((seg_end - seg_start) as f64)).clamp(0.0, 1.0)
            } else {
                0.0
            };

            let richness_score = compute_multitrack_richness(project, s_ms, e_ms);
            let boundary_score = compute_phrase_boundary_score(project, s_ms, e_ms, bar_ms);

            let total_score = 0.35 * density_score
                + 0.30 * chorus_score
                + 0.20 * richness_score
                + 0.15 * boundary_score;

            let reason =
                describe_reason(density_score, chorus_score, richness_score, boundary_score);
            HighlightCandidate {
                rank: 0,
                start_ms: s_ms,
                end_ms: e_ms,
                total_score,
                density_score,
                chorus_score,
                richness_score,
                boundary_score,
                reason,
            }
        })
        .collect();

    scored.sort_by(|a, b| {
        b.total_score
            .partial_cmp(&a.total_score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    // Non-maximum suppression (overlap ratio < 0.50)
    let mut selected: Vec<HighlightCandidate> = Vec::with_capacity(top_k);
    for cand in scored {
        if selected.len() >= top_k {
            break;
        }
        let overlaps = selected.iter().any(|kept| {
            overlap_ratio(kept.start_ms, kept.end_ms, cand.start_ms, cand.end_ms) >= 0.50
        });
        if !overlaps {
            let mut item = cand;
            item.rank = selected.len() + 1;
            selected.push(item);
        }
    }

    selected
}

fn build_chroma_vector(project: &SkyDuetProject, start_ms: u64, end_ms: u64) -> [f64; 12] {
    let mut vec = [0.0f64; 12];
    for t in &project.tracks {
        if t.muted || t.source_kind != SourceKind::Pitched {
            continue;
        }
        let weight = if t.role == TrackRole::Melody {
            2.5
        } else {
            1.0
        };
        for n in &t.source_notes {
            if n.time_ms >= start_ms && n.time_ms < end_ms {
                if let Some(m) = n.midi {
                    vec[(m % 12) as usize] += weight;
                }
            }
        }
    }
    vec
}

fn cosine_similarity(a: &[f64; 12], b: &[f64; 12]) -> f64 {
    let mut dot = 0.0;
    let mut na = 0.0;
    let mut nb = 0.0;
    for i in 0..12 {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    if na <= 1e-9 || nb <= 1e-9 {
        0.0
    } else {
        dot / (na.sqrt() * nb.sqrt())
    }
}

fn compute_raw_melody_activity(project: &SkyDuetProject, start_ms: u64, end_ms: u64) -> f64 {
    let mut note_count = 0.0f64;
    let mut min_p = 127u8;
    let mut max_p = 0u8;

    for t in &project.tracks {
        if t.muted {
            continue;
        }
        let weight = match t.role {
            TrackRole::Melody => 2.0,
            TrackRole::Harmony => 1.0,
            TrackRole::Percussion => 0.8,
            TrackRole::Bass => 0.7,
        };
        for n in &t.source_notes {
            if n.time_ms >= start_ms && n.time_ms < end_ms {
                note_count += weight;
                if let Some(m) = n.midi {
                    min_p = min_p.min(m);
                    max_p = max_p.max(m);
                }
            }
        }
    }

    let range_bonus = if max_p > min_p {
        1.0 + ((max_p - min_p).min(24) as f64) / 48.0
    } else {
        1.0
    };
    note_count * range_bonus
}

fn compute_multitrack_richness(project: &SkyDuetProject, start_ms: u64, end_ms: u64) -> f64 {
    let active_tracks: Vec<_> = project.tracks.iter().filter(|t| !t.muted).collect();
    if active_tracks.is_empty() {
        return 0.0;
    }
    let slice_ms = 2_000u64;
    let mut slices = 0usize;
    let mut richness_sum = 0.0f64;
    let mut t_cur = start_ms;

    while t_cur < end_ms {
        let t_next = (t_cur + slice_ms).min(end_ms);
        let playing_count = active_tracks
            .iter()
            .filter(|tr| {
                tr.source_notes
                    .iter()
                    .any(|n| n.time_ms < t_next && n.time_ms.saturating_add(n.duration_ms) > t_cur)
            })
            .count();
        richness_sum += (playing_count as f64) / (active_tracks.len() as f64);
        slices += 1;
        t_cur = t_next;
    }

    if slices > 0 {
        (richness_sum / (slices as f64)).clamp(0.0, 1.0)
    } else {
        0.0
    }
}

fn compute_phrase_boundary_score(
    project: &SkyDuetProject,
    start_ms: u64,
    end_ms: u64,
    bar_ms: u64,
) -> f64 {
    // 1. Bar alignment bonus
    let start_rem = start_ms % bar_ms;
    let start_bar_align: f64 = if start_rem < 150 || bar_ms.saturating_sub(start_rem) < 150 {
        0.5
    } else {
        0.1
    };

    // 2. Clean entry / clean exit (avoid cutting right through a sustained melody note at end_ms)
    let mut cuts_note_at_end = false;
    for t in &project.tracks {
        if t.muted || t.role != TrackRole::Melody {
            continue;
        }
        if t.source_notes.iter().any(|n| {
            n.time_ms.saturating_add(120) < end_ms
                && n.time_ms.saturating_add(n.duration_ms) > end_ms.saturating_add(120)
        }) {
            cuts_note_at_end = true;
            break;
        }
    }
    let exit_bonus: f64 = if cuts_note_at_end { 0.0 } else { 0.5 };
    (start_bar_align + exit_bonus).clamp(0.0, 1.0)
}

fn overlap_ratio(a_start: u64, a_end: u64, b_start: u64, b_end: u64) -> f64 {
    let inter_start = a_start.max(b_start);
    let inter_end = a_end.min(b_end);
    if inter_end <= inter_start {
        return 0.0;
    }
    let inter = (inter_end - inter_start) as f64;
    let min_len = (a_end - a_start).min(b_end - b_start).max(1) as f64;
    inter / min_len
}

fn describe_reason(density: f64, chorus: f64, richness: f64, boundary: f64) -> String {
    let mut tags = Vec::new();
    if chorus >= 0.75 {
        tags.push("高复现副歌段落");
    }
    if richness >= 0.75 {
        tags.push("多轨合奏层次丰满");
    }
    if density >= 0.80 {
        tags.push("主旋律活跃抓耳");
    }
    if boundary >= 0.85 {
        tags.push("起止乐句完整");
    }
    if tags.is_empty() {
        "节奏稳定、适合留影录制".to_string()
    } else {
        tags.join("，")
    }
}

/// Returns `Some(ClipRange { start_ms, end_ms })` when `(start_ms, end_ms)` is a valid
/// explicit selection fitting within `duration_ms` and the active scene's effective window
/// (preserving intentionally shorter clips without stretching them to fill the full window).
fn preserve_valid_clip_range(
    start_ms: u64,
    end_ms: u64,
    duration_ms: u64,
    effective_window_ms: u64,
) -> Option<ClipRange> {
    let safe_win = effective_window_ms.max(MIN_EFFECTIVE_CLIP_WINDOW_MS);
    if start_ms < end_ms && end_ms <= duration_ms && end_ms.saturating_sub(start_ms) <= safe_win {
        Some(ClipRange { start_ms, end_ms })
    } else {
        None
    }
}

/// Identifies uninitialized default clip placeholders that should still receive automatic
/// first-entry highlight recommendation:
/// - `(0, 0)` (unset), or
/// - `(0, safe_win)` on a song longer than `safe_win` (the initial prefix produced by
///   `DuetClip::default_for_duration` on fresh multi-track MIDI imports).
fn is_uninitialized_default_clip_range(
    start_ms: u64,
    end_ms: u64,
    duration_ms: u64,
    effective_window_ms: u64,
) -> bool {
    if start_ms == 0 && end_ms == 0 {
        return true;
    }
    let safe_win = effective_window_ms.max(MIN_EFFECTIVE_CLIP_WINDOW_MS);
    start_ms == 0 && duration_ms > safe_win && end_ms == safe_win
}

/// Switches `project` to `target_mode` while preserving each scene's remembered range:
/// 1. Saves current `(start_ms, end_ms)` back into the previous scene slot (`SharedMemory` / `HarmonyHall`).
/// 2. Restores target slot if present (preserving valid shorter clips or fitting window bounds if
///    the song/window changed), or on first entry into `SharedMemory` / `HarmonyHall` recommends the
///    optimal highlight for that window.
/// 3. When expanding the window near the song tail (e.g. `Custom`), shifts `start_ms` backward to keep
///    the full effective window.
pub fn apply_clip_scene_mode(
    project: &mut SkyDuetProject,
    target_mode: ClipSceneMode,
    custom_limit_ms: Option<u64>,
) {
    let prev_mode = project.effective_scene_mode();
    let duration_ms = project.meta.duration_ms;

    // 1. Write current range back to previous scene slot before leaving it
    if prev_mode != target_mode {
        project.duet_clip.save_active_range_to_slot(prev_mode);
    }

    match target_mode {
        ClipSceneMode::FullSong => {
            project.duet_clip.scene_mode = Some(ClipSceneMode::FullSong);
            project.duet_clip.start_ms = 0;
            project.duet_clip.end_ms = duration_ms;
        }
        ClipSceneMode::SharedMemory => {
            project.duet_clip.scene_mode = Some(ClipSceneMode::SharedMemory);
            project.duet_clip.max_limit_ms = SHARED_MEMORY_LIMIT_MS;
            let eff_win = project.duet_clip.effective_window_ms();
            let chosen = if let Some(saved) = project.duet_clip.shared_memory_clip {
                preserve_valid_clip_range(saved.start_ms, saved.end_ms, duration_ms, eff_win)
                    .unwrap_or_else(|| {
                        fit_clip_range_for_window(saved.start_ms, duration_ms, eff_win)
                    })
            } else if let Some(top) = recommend_highlights_for_window(project, eff_win, 3).first() {
                ClipRange {
                    start_ms: top.start_ms,
                    end_ms: top.end_ms,
                }
            } else {
                fit_clip_range_for_window(0, duration_ms, eff_win)
            };
            project.duet_clip.start_ms = chosen.start_ms;
            project.duet_clip.end_ms = chosen.end_ms;
            project.duet_clip.shared_memory_clip = Some(chosen);
        }
        ClipSceneMode::HarmonyHall => {
            project.duet_clip.scene_mode = Some(ClipSceneMode::HarmonyHall);
            project.duet_clip.max_limit_ms = HARMONY_HALL_LIMIT_MS;
            let eff_win = project.duet_clip.effective_window_ms();
            let chosen = if let Some(saved) = project.duet_clip.harmony_hall_clip {
                preserve_valid_clip_range(saved.start_ms, saved.end_ms, duration_ms, eff_win)
                    .unwrap_or_else(|| {
                        fit_clip_range_for_window(saved.start_ms, duration_ms, eff_win)
                    })
            } else if let Some(top) = recommend_highlights_for_window(project, eff_win, 3).first() {
                ClipRange {
                    start_ms: top.start_ms,
                    end_ms: top.end_ms,
                }
            } else {
                fit_clip_range_for_window(0, duration_ms, eff_win)
            };
            project.duet_clip.start_ms = chosen.start_ms;
            project.duet_clip.end_ms = chosen.end_ms;
            project.duet_clip.harmony_hall_clip = Some(chosen);
        }
        ClipSceneMode::Custom => {
            project.duet_clip.scene_mode = Some(ClipSceneMode::Custom);
            let next_limit = custom_limit_ms.unwrap_or(if project.duet_clip.max_limit_ms > 0 {
                project.duet_clip.max_limit_ms
            } else {
                CUSTOM_SHORT_LIMIT_MS
            });
            project.duet_clip.max_limit_ms = next_limit;
            let eff_win = project.duet_clip.effective_window_ms();
            let chosen =
                fit_clip_range_for_window(project.duet_clip.start_ms, duration_ms, eff_win);
            project.duet_clip.start_ms = chosen.start_ms;
            project.duet_clip.end_ms = chosen.end_ms;
        }
    }
}

/// Ensures active scene slot (`SharedMemory` / `HarmonyHall`) is initialized on first entry or
/// synchronized with the current clip range on edits:
/// - When the active slot is `None`, preserves an explicit valid `duetClip.startMs / endMs`
///   authored in external `.skyduet` arrangements (including deliberately shorter clips) instead
///   of overwriting it with `recommend_highlights_for_window`; falls back to highlight
///   recommendation only for uninitialized default ranges (`0..0` or `0..safe_win` on longer
///   songs) or ranges outside the scene's effective window.
/// - When the active slot is already initialized, preserves valid shorter `startMs / endMs`
///   without stretching `endMs` to fill the full safety window.
pub fn sync_active_clip_slot(project: &mut SkyDuetProject) {
    let mode = project.effective_scene_mode();
    let duration_ms = project.meta.duration_ms;
    match mode {
        ClipSceneMode::SharedMemory | ClipSceneMode::HarmonyHall => {
            let target_limit = match mode {
                ClipSceneMode::SharedMemory => SHARED_MEMORY_LIMIT_MS,
                ClipSceneMode::HarmonyHall => HARMONY_HALL_LIMIT_MS,
                _ => unreachable!(),
            };
            project.duet_clip.max_limit_ms = target_limit;
            let eff_win = project.duet_clip.effective_window_ms();
            let slot_is_none = match mode {
                ClipSceneMode::SharedMemory => project.duet_clip.shared_memory_clip.is_none(),
                ClipSceneMode::HarmonyHall => project.duet_clip.harmony_hall_clip.is_none(),
                _ => unreachable!(),
            };

            let chosen = if slot_is_none {
                let explicit_valid = if !is_uninitialized_default_clip_range(
                    project.duet_clip.start_ms,
                    project.duet_clip.end_ms,
                    duration_ms,
                    eff_win,
                ) {
                    preserve_valid_clip_range(
                        project.duet_clip.start_ms,
                        project.duet_clip.end_ms,
                        duration_ms,
                        eff_win,
                    )
                } else {
                    None
                };
                if let Some(explicit) = explicit_valid {
                    explicit
                } else if let Some(top) =
                    recommend_highlights_for_window(project, eff_win, 3).first()
                {
                    ClipRange {
                        start_ms: top.start_ms,
                        end_ms: top.end_ms,
                    }
                } else {
                    fit_clip_range_for_window(project.duet_clip.start_ms, duration_ms, eff_win)
                }
            } else {
                preserve_valid_clip_range(
                    project.duet_clip.start_ms,
                    project.duet_clip.end_ms,
                    duration_ms,
                    eff_win,
                )
                .unwrap_or_else(|| {
                    fit_clip_range_for_window(project.duet_clip.start_ms, duration_ms, eff_win)
                })
            };

            project.duet_clip.start_ms = chosen.start_ms;
            project.duet_clip.end_ms = chosen.end_ms;
            match mode {
                ClipSceneMode::SharedMemory => project.duet_clip.shared_memory_clip = Some(chosen),
                ClipSceneMode::HarmonyHall => project.duet_clip.harmony_hall_clip = Some(chosen),
                _ => unreachable!(),
            }
        }
        ClipSceneMode::FullSong | ClipSceneMode::Custom => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{
        AccidentalPolicy, DuetClip, MappingMode, ProjectMeta, SourceNote, Track, TrackMapping,
        TuningConfig, SCHEMA_VERSION,
    };

    fn make_multitrack_project(duration_ms: u64, clip: DuetClip) -> SkyDuetProject {
        // Place sparse intro (0..90s) and dense chorus (110s..170s) so highlight recommender
        // strongly prefers the chorus around 60s..175s (115s) or 110s..165s (55s).
        let mut melody_notes = Vec::new();
        for sec in (0..90).step_by(5) {
            melody_notes.push(SourceNote {
                time_ms: sec * 1_000,
                duration_ms: 400,
                midi: Some(60),
                gm_drum: None,
                velocity: 80,
            });
        }
        let chorus_pitches = [60u8, 64, 67, 72, 74, 72, 69, 67];
        for i in 0..240u64 {
            let t = 110_000 + i * 250;
            if t < duration_ms {
                melody_notes.push(SourceNote {
                    time_ms: t,
                    duration_ms: 200,
                    midi: Some(chorus_pitches[(i as usize) % chorus_pitches.len()]),
                    gm_drum: None,
                    velocity: 100,
                });
            }
        }

        let harmony_notes: Vec<SourceNote> = (0..60u64)
            .filter_map(|i| {
                let t = 110_000 + i * 1_000;
                (t < duration_ms).then_some(SourceNote {
                    time_ms: t,
                    duration_ms: 500,
                    midi: Some(55),
                    gm_drum: None,
                    velocity: 88,
                })
            })
            .collect();

        SkyDuetProject {
            schema_version: SCHEMA_VERSION.to_string(),
            meta: ProjectMeta {
                title: "Highlight Safety Test".to_string(),
                source_type: "external".to_string(),
                bpm: 120.0,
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
            duet_clip: clip,
            tracks: vec![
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
                        target_instrument_id: "piano_standard".to_string(),
                        octave_shift: 0,
                        lock_octave_shift: false,
                        drum_simplify_level: None,
                        drum_map: None,
                        melody_to_drum_strategy: None,
                    },
                    source_notes: melody_notes,
                },
                Track {
                    id: "t2".to_string(),
                    name: "Harmony".to_string(),
                    source_kind: SourceKind::Pitched,
                    role: TrackRole::Harmony,
                    record_order: 2,
                    is_anchor_track: false,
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
                },
            ],
        }
    }

    #[test]
    fn test_issue_112_recommend_highlights_for_window_caps_extreme_duration_without_oom() {
        let mut extreme =
            make_multitrack_project(u64::MAX, DuetClip::default_for_duration(180_000));
        extreme.meta.bpm = f64::NAN;

        let max_ms = (MAX_HIGHLIGHT_SEGMENTS as u64) * HIGHLIGHT_SEGMENT_LEN_MS;
        let results = recommend_highlights_for_window(&extreme, 55_000, 3);
        assert!(
            !results.is_empty(),
            "extreme duration input must safely return bounded highlight candidates"
        );
        for cand in &results {
            assert!(
                cand.end_ms <= max_ms,
                "candidate end_ms {} exceeded hard cap {}",
                cand.end_ms,
                max_ms
            );
            assert!(cand.total_score.is_finite());
        }
    }

    #[test]
    fn test_issue_112_sync_active_clip_slot_preserves_explicit_external_range_and_short_clips() {
        // 1. External v1.2 SharedMemory arrangement with explicit shorter 50s clip (32s..82s)
        //    and unpopulated shared_memory_clip slot must NOT be overwritten or stretched to 115s.
        let mut ext_sm = make_multitrack_project(
            180_000,
            DuetClip {
                max_limit_ms: SHARED_MEMORY_LIMIT_MS,
                lead_buffer_ms: 2_000,
                tail_buffer_ms: 3_000,
                start_ms: 32_000,
                end_ms: 82_000,
                scene_mode: Some(ClipSceneMode::SharedMemory),
                shared_memory_clip: None,
                harmony_hall_clip: None,
            },
        );
        sync_active_clip_slot(&mut ext_sm);
        assert_eq!(ext_sm.duet_clip.start_ms, 32_000);
        assert_eq!(ext_sm.duet_clip.end_ms, 82_000);
        assert_eq!(
            ext_sm.duet_clip.shared_memory_clip,
            Some(ClipRange {
                start_ms: 32_000,
                end_ms: 82_000
            })
        );

        // Second sync (slot already Some) must ALSO keep deliberate 50s range intact without stretching
        sync_active_clip_slot(&mut ext_sm);
        assert_eq!(ext_sm.duet_clip.start_ms, 32_000);
        assert_eq!(ext_sm.duet_clip.end_ms, 82_000);

        // Switching to FullSong and back to SharedMemory preserves deliberate 50s range
        apply_clip_scene_mode(&mut ext_sm, ClipSceneMode::FullSong, None);
        apply_clip_scene_mode(&mut ext_sm, ClipSceneMode::SharedMemory, None);
        assert_eq!(ext_sm.duet_clip.start_ms, 32_000);
        assert_eq!(ext_sm.duet_clip.end_ms, 82_000);

        // 2. External v1.2 HarmonyHall arrangement with explicit short 35s clip (15s..50s)
        let mut ext_hh = make_multitrack_project(
            180_000,
            DuetClip {
                max_limit_ms: HARMONY_HALL_LIMIT_MS,
                lead_buffer_ms: 2_000,
                tail_buffer_ms: 3_000,
                start_ms: 15_000,
                end_ms: 50_000,
                scene_mode: Some(ClipSceneMode::HarmonyHall),
                shared_memory_clip: None,
                harmony_hall_clip: None,
            },
        );
        sync_active_clip_slot(&mut ext_hh);
        assert_eq!(ext_hh.duet_clip.start_ms, 15_000);
        assert_eq!(ext_hh.duet_clip.end_ms, 50_000);
        assert_eq!(
            ext_hh.duet_clip.harmony_hall_clip,
            Some(ClipRange {
                start_ms: 15_000,
                end_ms: 50_000
            })
        );

        // 3. Explicit short intro starting at 0ms (0..48s < 115s default window) is preserved
        let mut ext_intro = make_multitrack_project(
            180_000,
            DuetClip {
                max_limit_ms: SHARED_MEMORY_LIMIT_MS,
                lead_buffer_ms: 2_000,
                tail_buffer_ms: 3_000,
                start_ms: 0,
                end_ms: 48_000,
                scene_mode: Some(ClipSceneMode::SharedMemory),
                shared_memory_clip: None,
                harmony_hall_clip: None,
            },
        );
        sync_active_clip_slot(&mut ext_intro);
        assert_eq!(ext_intro.duet_clip.start_ms, 0);
        assert_eq!(ext_intro.duet_clip.end_ms, 48_000);

        // 4. Uninitialized default ranges (0..115s from fresh MIDI import, or 0..0) still auto-recommend chorus
        let mut fresh_midi =
            make_multitrack_project(180_000, DuetClip::default_for_duration(180_000));
        sync_active_clip_slot(&mut fresh_midi);
        assert!(
            fresh_midi.duet_clip.start_ms > 0,
            "fresh MIDI default (0..115s) should still auto-recommend chorus starting after sparse intro, got {}..{}",
            fresh_midi.duet_clip.start_ms,
            fresh_midi.duet_clip.end_ms
        );
        assert_eq!(
            fresh_midi.duet_clip.end_ms - fresh_midi.duet_clip.start_ms,
            115_000
        );

        let mut zero_range = make_multitrack_project(
            180_000,
            DuetClip {
                max_limit_ms: HARMONY_HALL_LIMIT_MS,
                lead_buffer_ms: 2_000,
                tail_buffer_ms: 3_000,
                start_ms: 0,
                end_ms: 0,
                scene_mode: Some(ClipSceneMode::HarmonyHall),
                shared_memory_clip: None,
                harmony_hall_clip: None,
            },
        );
        sync_active_clip_slot(&mut zero_range);
        assert_eq!(
            zero_range.duet_clip.end_ms - zero_range.duet_clip.start_ms,
            55_000
        );
        assert!(zero_range.duet_clip.start_ms >= 90_000);
    }
}
