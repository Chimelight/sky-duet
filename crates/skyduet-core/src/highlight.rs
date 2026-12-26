use crate::model::{HighlightCandidate, SkyDuetProject, SourceKind, TrackRole};

/// Recommends up to `top_k` non-overlapping Highlight clip windows fitting within
/// `project.duet_clip.effective_window_ms()` (default 55s for a 60s Shared Memory).
///
/// Weights strictly follow ADR spec:
/// - Density & melodic activity: 0.35
/// - Chorus self-similarity:     0.30
/// - Multi-track richness:       0.20
/// - Phrase boundary alignment:  0.15
pub fn recommend_highlights(project: &SkyDuetProject, top_k: usize) -> Vec<HighlightCandidate> {
    let total_ms = project.meta.duration_ms;
    let window_ms = project.duet_clip.effective_window_ms().max(10_000);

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

    let beat_ms = 60_000.0 / project.meta.bpm.max(40.0);
    let bar_ms = (beat_ms * 4.0).round().max(1_000.0) as u64;
    let step_ms = bar_ms.clamp(1_000, 2_000);

    // Precompute coarse 4-second melodic interval profiles for chorus self-similarity
    let seg_len_ms: u64 = 4_000;
    let num_segs = total_ms.div_ceil(seg_len_ms) as usize;
    let seg_profiles: Vec<[f64; 12]> = (0..num_segs)
        .map(|s| {
            let s_start = (s as u64) * seg_len_ms;
            let s_end = s_start + seg_len_ms;
            build_chroma_vector(project, s_start, s_end)
        })
        .collect();

    // Precompute per-segment chorus repetition score (how strongly it recurs elsewhere >= 16s away)
    let seg_chorus: Vec<f64> = (0..num_segs)
        .map(|i| {
            let mut best_sim = 0.0f64;
            for j in 0..num_segs {
                if i.abs_diff(j) < 4 {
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

    while start_ms + window_ms <= total_ms {
        let end_ms = start_ms + window_ms;
        let raw_density = compute_raw_melody_activity(project, start_ms, end_ms);
        if raw_density > max_raw_density {
            max_raw_density = raw_density;
        }
        raw_candidates.push((start_ms, end_ms, raw_density));
        start_ms += step_ms;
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
                    .any(|n| n.time_ms < t_next && (n.time_ms + n.duration_ms) > t_cur)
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
        if t.source_notes
            .iter()
            .any(|n| n.time_ms + 120 < end_ms && (n.time_ms + n.duration_ms) > end_ms + 120)
        {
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
