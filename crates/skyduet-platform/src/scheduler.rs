use crate::config::HumanizeConfig;
use crate::driver::{KeyOutputDriver, SafeKeyGuard};
use serde::{Deserialize, Serialize};
use skyduet_core::model::MappedEvent;
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PlaybackState {
    Idle,
    Calibrating,
    Armed,
    Playing,
    Paused,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSnapshot {
    pub state: PlaybackState,
    pub track_name: String,
    pub instrument_name: String,
    pub current_ms: u64,
    pub total_ms: u64,
    pub speed: f64,
    pub active_keys: Vec<u8>,
    pub status_message: String,
}

#[derive(Debug, Clone)]
pub struct ScheduledAction {
    pub time_ms: u64,
    pub key_index: u8,
    pub key_label: String,
    pub is_down: bool,
}

/// Converts mapped Sky note events into a sorted KeyDown / KeyUp action timeline
/// with optional humanization jitter (±onset_jitter_ms, ±duration_jitter_ms, chord spread).
pub fn build_action_timeline(
    events: &[MappedEvent],
    key_labels: &[String],
    speed: f64,
    humanize: &HumanizeConfig,
    seed: u64,
) -> Vec<ScheduledAction> {
    let sp = speed.clamp(0.25, 2.0);
    let mut actions = Vec::with_capacity(events.len() * 2);
    let mut rng = seed ^ 0xA5A5_5A5A_1234_5678;

    let mut prev_time = u64::MAX;
    let mut chord_pos: u64 = 0;

    for ev in events {
        let Some(label) = key_labels.get(ev.key_index as usize) else {
            continue;
        };

        if ev.time_ms == prev_time {
            chord_pos += 1;
        } else {
            chord_pos = 0;
            prev_time = ev.time_ms;
        }

        let mut start_ms = ((ev.time_ms as f64) / sp).round() as i64;
        let mut dur_ms = ((ev.duration_ms as f64) / sp).round().max(25.0) as i64;

        if humanize.enabled {
            let onset_j = next_signed_jitter(&mut rng, humanize.onset_jitter_ms);
            let dur_j = next_signed_jitter(&mut rng, humanize.duration_jitter_ms);
            let spread = (chord_pos * humanize.chord_spread_ms) as i64;
            start_ms = (start_ms + onset_j + spread).max(0);
            dur_ms = (dur_ms + dur_j).max(25);
        }

        let down_t = start_ms as u64;
        let up_t = (start_ms + dur_ms) as u64;

        actions.push(ScheduledAction {
            time_ms: down_t,
            key_index: ev.key_index,
            key_label: label.clone(),
            is_down: true,
        });
        actions.push(ScheduledAction {
            time_ms: up_t,
            key_index: ev.key_index,
            key_label: label.clone(),
            is_down: false,
        });
    }

    // Sort by time; process KeyUp before KeyDown at identical timestamps to avoid swallowing repeats
    actions.sort_by_key(|a| (a.time_ms, a.is_down, a.key_index));
    actions
}

fn next_signed_jitter(state: &mut u64, max_abs: u64) -> i64 {
    if max_abs == 0 {
        return 0;
    }
    // Average of two uniforms gives a lightweight triangular bell distribution centered at 0
    *state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
    let u1 = ((*state >> 33) as f64) / (u32::MAX as f64);
    *state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
    let u2 = ((*state >> 33) as f64) / (u32::MAX as f64);
    let centered = (u1 + u2) - 1.0; // [-1.0, 1.0]
    (centered * (max_abs as f64)).round() as i64
}

/// High-precision playback runner with instant stop, focus guard, and zero-stuck-key guarantee.
#[allow(clippy::too_many_arguments)]
pub fn run_timeline_blocking<D: KeyOutputDriver>(
    actions: &[ScheduledAction],
    guard: &SafeKeyGuard<D>,
    stop_flag: &Arc<AtomicBool>,
    pause_flag: &Arc<AtomicBool>,
    enforce_focus_guard: bool,
    target_process: &str,
    live_active_keys: Option<&Arc<Mutex<BTreeSet<u8>>>>,
    live_progress_ms: Option<&Arc<Mutex<u64>>>,
) -> bool {
    let mut origin = Instant::now();
    let mut idx = 0usize;

    while idx < actions.len() {
        if stop_flag.load(Ordering::Relaxed) {
            guard.release_all_pressed();
            if let Some(ak) = live_active_keys {
                if let Ok(mut set) = ak.lock() {
                    set.clear();
                }
            }
            return false;
        }

        if pause_flag.load(Ordering::Relaxed)
            || (enforce_focus_guard && !guard.is_target_focused(target_process))
        {
            guard.release_all_pressed();
            if let Some(ak) = live_active_keys {
                if let Ok(mut set) = ak.lock() {
                    set.clear();
                }
            }
            let paused_at = Instant::now();
            while !stop_flag.load(Ordering::Relaxed)
                && (pause_flag.load(Ordering::Relaxed)
                    || (enforce_focus_guard && !guard.is_target_focused(target_process)))
            {
                thread::sleep(Duration::from_millis(15));
            }
            // Shift origin forward by paused duration so playback resumes seamlessly
            origin += paused_at.elapsed();
            continue;
        }

        let act = &actions[idx];
        let target_instant = origin + Duration::from_millis(act.time_ms);
        let now = Instant::now();
        if target_instant > now {
            let remaining = target_instant - now;
            if remaining > Duration::from_millis(3) {
                thread::sleep(remaining - Duration::from_millis(2));
            } else {
                // Fine spin wait for sub-millisecond timing accuracy
                while Instant::now() < target_instant && !stop_flag.load(Ordering::Relaxed) {
                    std::hint::spin_loop();
                }
            }
            continue;
        }

        if act.is_down {
            let _ = guard.press(&act.key_label);
            if let Some(ak) = live_active_keys {
                if let Ok(mut set) = ak.lock() {
                    set.insert(act.key_index);
                }
            }
        } else {
            let _ = guard.release(&act.key_label);
            if let Some(ak) = live_active_keys {
                if let Ok(mut set) = ak.lock() {
                    set.remove(&act.key_index);
                }
            }
        }

        if let Some(prog) = live_progress_ms {
            if let Ok(mut p) = prog.lock() {
                *p = act.time_ms;
            }
        }
        idx += 1;
    }

    guard.release_all_pressed();
    if let Some(ak) = live_active_keys {
        if let Ok(mut set) = ak.lock() {
            set.clear();
        }
    }
    true
}
