use crate::config::HumanizeConfig;
use crate::driver::{KeyOutputDriver, SafeKeyGuard};
use serde::{Deserialize, Serialize};
use skyduet_core::model::MappedEvent;
use std::collections::{BTreeMap, BTreeSet};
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_params: Option<BTreeMap<String, String>>,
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
    struct ScheduledNote {
        key_index: u8,
        key_label: String,
        down_t: u64,
        up_t: u64,
        dropped: bool,
    }

    let sp = speed.clamp(0.25, 2.0);
    let mut notes = Vec::with_capacity(events.len());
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

        notes.push(ScheduledNote {
            key_index: ev.key_index,
            key_label: label.clone(),
            down_t,
            up_t,
            dropped: false,
        });
    }

    // Group scheduled notes by key_index and guarantee that for consecutive events on the same
    // key, `cur.up_t <= next.down_t` (so KeyUp of cur never lands after KeyDown of next even
    // under tight spacing, high speed, or humanization jitter).
    let mut by_key: BTreeMap<u8, Vec<usize>> = BTreeMap::new();
    for (idx, note) in notes.iter().enumerate() {
        by_key.entry(note.key_index).or_default().push(idx);
    }

    for indices in by_key.values_mut() {
        indices.sort_by_key(|&i| (notes[i].down_t, notes[i].up_t));
        for pair in indices.windows(2) {
            let cur_idx = pair[0];
            let next_idx = pair[1];
            let cur_down = notes[cur_idx].down_t;
            let next_down = notes[next_idx].down_t;
            if cur_down == next_down {
                // Coalesce simultaneous same-key starts (e.g. from humanize jitter) to avoid
                // emitting an orphan KeyUp before KeyDown at the same timestamp.
                notes[next_idx].up_t = notes[next_idx].up_t.max(notes[cur_idx].up_t);
                notes[cur_idx].dropped = true;
            } else {
                notes[cur_idx].up_t = notes[cur_idx].up_t.min(next_down).max(cur_down);
            }
        }
    }

    let mut actions = Vec::with_capacity(notes.len() * 2);
    for note in notes {
        if note.dropped {
            continue;
        }
        actions.push(ScheduledAction {
            time_ms: note.down_t,
            key_index: note.key_index,
            key_label: note.key_label.clone(),
            is_down: true,
        });
        actions.push(ScheduledAction {
            time_ms: note.up_t,
            key_index: note.key_index,
            key_label: note.key_label,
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

const MAX_WAIT_SLICE: Duration = Duration::from_millis(12);
const FINE_SPIN_WINDOW: Duration = Duration::from_millis(3);
const SPIN_MARGIN: Duration = Duration::from_millis(2);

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

    let clear_live_keys = |live_keys: Option<&Arc<Mutex<BTreeSet<u8>>>>| {
        if let Some(ak) = live_keys {
            if let Ok(mut set) = ak.lock() {
                set.clear();
            }
        }
    };

    while idx < actions.len() {
        if stop_flag.load(Ordering::Acquire) {
            guard.release_all_pressed();
            clear_live_keys(live_active_keys);
            return false;
        }

        if pause_flag.load(Ordering::Acquire)
            || (enforce_focus_guard && !guard.is_target_focused(target_process))
        {
            guard.release_all_pressed();
            clear_live_keys(live_active_keys);
            let paused_at = Instant::now();
            while !stop_flag.load(Ordering::Acquire)
                && (pause_flag.load(Ordering::Acquire)
                    || (enforce_focus_guard && !guard.is_target_focused(target_process)))
            {
                thread::sleep(MAX_WAIT_SLICE);
            }
            if stop_flag.load(Ordering::Acquire) {
                guard.release_all_pressed();
                clear_live_keys(live_active_keys);
                return false;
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
            if remaining > FINE_SPIN_WINDOW {
                // Bounded short sleep slice so emergency stop, pause, and focus guard
                // respond within <= 12ms even across multi-second rests or held notes.
                let sleep_dur = (remaining - SPIN_MARGIN).min(MAX_WAIT_SLICE);
                thread::sleep(sleep_dur);
            } else {
                // Fine spin wait for sub-millisecond timing accuracy
                while Instant::now() < target_instant
                    && !stop_flag.load(Ordering::Acquire)
                    && !pause_flag.load(Ordering::Acquire)
                {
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
    clear_live_keys(live_active_keys);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AppSettings;
    use crate::driver::MockPlatformDriver;

    #[test]
    fn test_scheduler_emergency_stop_interrupts_long_rest_promptly() {
        let mut settings = AppSettings::default();
        settings.humanize.enabled = false;
        let events = vec![
            MappedEvent {
                time_ms: 0,
                duration_ms: 5_000,
                key_index: 0,
                source_midi: Some(60),
                was_folded: false,
                was_accidental: false,
                velocity: 100,
            },
            MappedEvent {
                time_ms: 10_000,
                duration_ms: 500,
                key_index: 1,
                source_midi: Some(62),
                was_folded: false,
                was_accidental: false,
                velocity: 100,
            },
        ];

        let actions = build_action_timeline(&events, &settings.keys_15, 1.0, &settings.humanize, 7);
        let mock = MockPlatformDriver::new();
        let guard = SafeKeyGuard::new(mock.clone());
        let stop = Arc::new(AtomicBool::new(false));
        let pause = Arc::new(AtomicBool::new(false));
        let active_keys = Arc::new(Mutex::new(BTreeSet::new()));

        let stop_trigger = Arc::clone(&stop);
        let stopper = thread::spawn(move || {
            thread::sleep(Duration::from_millis(60));
            let sent_at = Instant::now();
            stop_trigger.store(true, Ordering::SeqCst);
            sent_at
        });

        let started_at = Instant::now();
        let completed = run_timeline_blocking(
            &actions,
            &guard,
            &stop,
            &pause,
            false,
            "Sky.exe",
            Some(&active_keys),
            None,
        );
        let stopped_at = Instant::now();
        let stop_sent_at = stopper.join().expect("stopper thread joined");
        let stop_latency = stopped_at.saturating_duration_since(stop_sent_at);

        assert!(!completed, "playback must report stopped");
        assert!(
            stop_latency < Duration::from_millis(150),
            "emergency stop should exit in < 150ms, got {:?}",
            stop_latency
        );
        assert!(
            started_at.elapsed() < Duration::from_millis(500),
            "scheduler should not block for the 5s note duration"
        );
        assert_eq!(guard.pressed_count(), 0, "zero stuck keys after stop");
        assert!(
            active_keys.lock().unwrap().is_empty(),
            "live active keys must be cleared after stop"
        );

        let recorded = mock.recorded_events();
        let downs = recorded.iter().filter(|(_, is_down)| *is_down).count();
        let ups = recorded.iter().filter(|(_, is_down)| !*is_down).count();
        assert!(downs >= 1, "first key should have been pressed before stop");
        assert_eq!(downs, ups, "every pressed key must have a matching key_up");
    }

    #[test]
    fn test_scheduler_pause_and_focus_loss_release_keys_promptly() {
        let mut settings = AppSettings::default();
        settings.humanize.enabled = false;
        let long_event = vec![MappedEvent {
            time_ms: 0,
            duration_ms: 5_000,
            key_index: 0,
            source_midi: Some(60),
            was_folded: false,
            was_accidental: false,
            velocity: 100,
        }];
        let long_actions =
            build_action_timeline(&long_event, &settings.keys_15, 1.0, &settings.humanize, 11);

        // Case 1: Pause during a 5s sustained note releases held keys in < 150ms
        {
            let mock = MockPlatformDriver::new();
            let guard = Arc::new(SafeKeyGuard::new(mock.clone()));
            let stop = Arc::new(AtomicBool::new(false));
            let pause = Arc::new(AtomicBool::new(false));
            let active_keys = Arc::new(Mutex::new(BTreeSet::new()));

            let worker_actions = long_actions.clone();
            let worker_guard = Arc::clone(&guard);
            let worker_stop = Arc::clone(&stop);
            let worker_pause = Arc::clone(&pause);
            let worker_active = Arc::clone(&active_keys);

            let handle = thread::spawn(move || {
                run_timeline_blocking(
                    &worker_actions,
                    &worker_guard,
                    &worker_stop,
                    &worker_pause,
                    false,
                    "Sky.exe",
                    Some(&worker_active),
                    None,
                )
            });

            let wait_press = Instant::now();
            while guard.pressed_count() == 0 && wait_press.elapsed() < Duration::from_millis(200) {
                thread::sleep(Duration::from_millis(2));
            }
            assert_eq!(guard.pressed_count(), 1, "key should be held before pause");

            let paused_at = Instant::now();
            pause.store(true, Ordering::SeqCst);
            while (guard.pressed_count() > 0 || !active_keys.lock().unwrap().is_empty())
                && paused_at.elapsed() < Duration::from_millis(500)
            {
                thread::sleep(Duration::from_millis(2));
            }
            let release_latency = paused_at.elapsed();
            assert_eq!(guard.pressed_count(), 0, "pause must release held keys");
            assert!(active_keys.lock().unwrap().is_empty());
            assert!(
                release_latency < Duration::from_millis(150),
                "pause key release took {:?}, expected < 150ms",
                release_latency
            );

            // Emergency stop while paused must also exit promptly
            let stop_at = Instant::now();
            stop.store(true, Ordering::SeqCst);
            let completed = handle.join().expect("worker joined");
            assert!(!completed);
            assert!(
                stop_at.elapsed() < Duration::from_millis(150),
                "stop while paused took {:?}",
                stop_at.elapsed()
            );
            assert_eq!(guard.pressed_count(), 0);
        }

        // Case 2: Focus loss during a 5s sustained note releases held keys in < 150ms
        {
            let mock = MockPlatformDriver::new();
            let guard = Arc::new(SafeKeyGuard::new(mock.clone()));
            let stop = Arc::new(AtomicBool::new(false));
            let pause = Arc::new(AtomicBool::new(false));
            let active_keys = Arc::new(Mutex::new(BTreeSet::new()));

            let worker_actions = long_actions.clone();
            let worker_guard = Arc::clone(&guard);
            let worker_stop = Arc::clone(&stop);
            let worker_pause = Arc::clone(&pause);
            let worker_active = Arc::clone(&active_keys);

            let handle = thread::spawn(move || {
                run_timeline_blocking(
                    &worker_actions,
                    &worker_guard,
                    &worker_stop,
                    &worker_pause,
                    true,
                    "Sky.exe",
                    Some(&worker_active),
                    None,
                )
            });

            let wait_press = Instant::now();
            while guard.pressed_count() == 0 && wait_press.elapsed() < Duration::from_millis(200) {
                thread::sleep(Duration::from_millis(2));
            }
            assert_eq!(
                guard.pressed_count(),
                1,
                "key should be held before focus loss"
            );

            let unfocused_at = Instant::now();
            *mock.focused.lock().unwrap() = false;
            while (guard.pressed_count() > 0 || !active_keys.lock().unwrap().is_empty())
                && unfocused_at.elapsed() < Duration::from_millis(500)
            {
                thread::sleep(Duration::from_millis(2));
            }
            let release_latency = unfocused_at.elapsed();
            assert_eq!(
                guard.pressed_count(),
                0,
                "focus loss must release held keys"
            );
            assert!(active_keys.lock().unwrap().is_empty());
            assert!(
                release_latency < Duration::from_millis(150),
                "focus loss key release took {:?}, expected < 150ms",
                release_latency
            );

            let stop_at = Instant::now();
            stop.store(true, Ordering::SeqCst);
            let completed = handle.join().expect("worker joined");
            assert!(!completed);
            assert!(
                stop_at.elapsed() < Duration::from_millis(150),
                "stop while unfocused took {:?}",
                stop_at.elapsed()
            );
            assert_eq!(guard.pressed_count(), 0);
        }

        // Case 3: Resuming from pause accurately compensates paused duration
        {
            let short_event = vec![MappedEvent {
                time_ms: 0,
                duration_ms: 120,
                key_index: 0,
                source_midi: Some(60),
                was_folded: false,
                was_accidental: false,
                velocity: 100,
            }];
            let short_actions =
                build_action_timeline(&short_event, &settings.keys_15, 1.0, &settings.humanize, 13);
            let mock = MockPlatformDriver::new();
            let guard = SafeKeyGuard::new(mock);
            let stop = Arc::new(AtomicBool::new(false));
            let pause = Arc::new(AtomicBool::new(false));

            let pause_ctrl = Arc::clone(&pause);
            let pauser = thread::spawn(move || {
                thread::sleep(Duration::from_millis(30));
                pause_ctrl.store(true, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(120));
                pause_ctrl.store(false, Ordering::SeqCst);
            });

            let started = Instant::now();
            let completed = run_timeline_blocking(
                &short_actions,
                &guard,
                &stop,
                &pause,
                false,
                "Sky.exe",
                None,
                None,
            );
            let total_elapsed = started.elapsed();
            pauser.join().expect("pauser joined");

            assert!(completed);
            assert_eq!(guard.pressed_count(), 0);
            assert!(
                total_elapsed >= Duration::from_millis(210),
                "expected pause duration compensation (>= 210ms), got {:?}",
                total_elapsed
            );
        }
    }

    #[test]
    fn test_build_action_timeline_caps_same_key_up_before_next_down_under_tight_spacing_and_high_speed(
    ) {
        let mut settings = AppSettings::default();
        settings.humanize.enabled = false;

        // Case 1: Tight 15ms spacing at speed = 1.0 (ev0 dur=15ms would previously be inflated to 25ms,
        // causing KeyUp(ev0) at 125ms to cut off ev1's long sustain starting at 115ms!).
        let tight_events = vec![
            MappedEvent {
                time_ms: 100,
                duration_ms: 15,
                key_index: 0,
                source_midi: Some(60),
                was_folded: false,
                was_accidental: false,
                velocity: 100,
            },
            MappedEvent {
                time_ms: 115,
                duration_ms: 1_000,
                key_index: 0,
                source_midi: Some(60),
                was_folded: false,
                was_accidental: false,
                velocity: 100,
            },
        ];

        let actions_1x =
            build_action_timeline(&tight_events, &settings.keys_15, 1.0, &settings.humanize, 1);
        assert_eq!(actions_1x.len(), 4);
        assert_eq!((actions_1x[0].time_ms, actions_1x[0].is_down), (100, true));
        assert_eq!((actions_1x[1].time_ms, actions_1x[1].is_down), (115, false));
        assert_eq!((actions_1x[2].time_ms, actions_1x[2].is_down), (115, true));
        assert_eq!(
            (actions_1x[3].time_ms, actions_1x[3].is_down),
            (1115, false)
        );
        assert!(actions_1x[1].time_ms <= actions_1x[2].time_ms);

        // Case 2: 40ms spacing at speed = 2.0 -> scaled span is 20ms (< 25ms min duration!).
        // KeyUp(ev0) must be capped to 70ms and ordered BEFORE KeyDown(ev1) at 70ms.
        let fast_events = vec![
            MappedEvent {
                time_ms: 100,
                duration_ms: 40,
                key_index: 3,
                source_midi: Some(65),
                was_folded: false,
                was_accidental: false,
                velocity: 96,
            },
            MappedEvent {
                time_ms: 140,
                duration_ms: 800,
                key_index: 3,
                source_midi: Some(65),
                was_folded: false,
                was_accidental: false,
                velocity: 96,
            },
        ];

        let actions_2x =
            build_action_timeline(&fast_events, &settings.keys_15, 2.0, &settings.humanize, 2);
        assert_eq!(actions_2x.len(), 4);
        assert_eq!((actions_2x[0].time_ms, actions_2x[0].is_down), (50, true));
        assert_eq!((actions_2x[1].time_ms, actions_2x[1].is_down), (70, false));
        assert_eq!((actions_2x[2].time_ms, actions_2x[2].is_down), (70, true));
        assert_eq!((actions_2x[3].time_ms, actions_2x[3].is_down), (470, false));
        assert!(actions_2x[1].time_ms <= actions_2x[2].time_ms);

        // Case 3: With humanization enabled on tight same-key notes, KeyDown/KeyUp must still
        // strictly alternate (never two KeyDowns in a row or KeyUp cutting into next sustain).
        settings.humanize.enabled = true;
        settings.humanize.onset_jitter_ms = 12;
        settings.humanize.duration_jitter_ms = 10;
        let actions_hum = build_action_timeline(
            &tight_events,
            &settings.keys_15,
            2.0,
            &settings.humanize,
            99,
        );
        let mut held = false;
        for act in &actions_hum {
            assert_eq!(act.key_index, 0);
            if act.is_down {
                assert!(
                    !held,
                    "KeyDown emitted while key was already held: {:?}",
                    actions_hum
                );
                held = true;
            } else {
                assert!(
                    held,
                    "KeyUp emitted while key was not held: {:?}",
                    actions_hum
                );
                held = false;
            }
        }
        assert!(!held, "all pressed keys must be released");
    }
}
