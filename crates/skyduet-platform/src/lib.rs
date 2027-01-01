pub mod config;
pub mod diagnostics;
pub mod driver;
pub mod hotkeys;
pub mod sampler;
pub mod scheduler;
pub mod storage;
pub mod updater;

pub use sampler::{
    run_auto_sampler, run_auto_sampler_with_options, run_auto_sampler_with_progress,
    AutoSampleResult, AutoSamplerOptions, InstrumentAcousticProfile, KeyAcousticProfile,
    SamplerProgressEvent,
};
pub use storage::{
    build_and_write_inventory_atomic, normalize_external_song_id, validate_skyduet_project,
    write_file_atomic, ArrangerContextPaths, InboxScanSummary, InstrumentInventory,
    InventoryInstrumentEntry, DEFAULT_SKILL_GUIDE_URL, INBOX_STABLE_MTIME_MS,
    MAX_INBOX_SKYDUET_BYTES,
};

#[cfg(test)]
mod tests {
    use crate::config::{preset_8key_default, preset_standard_right_hand, AppSettings};
    use crate::driver::{MockPlatformDriver, SafeKeyGuard};
    use crate::sampler::run_auto_sampler;
    use crate::scheduler::{build_action_timeline, run_timeline_blocking};
    use skyduet_core::model::MappedEvent;
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    #[test]
    fn test_safe_key_guard_prevents_stuck_keys_on_emergency_stop() {
        let mock = MockPlatformDriver::new();
        let guard = SafeKeyGuard::new(mock.clone());
        guard.press("Y").unwrap();
        guard.press("U").unwrap();
        assert_eq!(guard.pressed_count(), 2);

        guard.release_all_pressed();
        assert_eq!(guard.pressed_count(), 0);
        let events = mock.recorded_events();
        // 2 downs + 2 ups
        assert_eq!(events.len(), 4);
        assert_eq!(events.iter().filter(|&&(_, is_down)| !is_down).count(), 2);
    }

    #[test]
    fn test_scheduler_builds_and_executes_humanized_timeline() {
        let settings = AppSettings::default();
        let events = vec![
            MappedEvent {
                time_ms: 0,
                duration_ms: 40,
                key_index: 0,
                source_midi: Some(60),
                was_folded: false,
                was_accidental: false,
                velocity: 100,
            },
            MappedEvent {
                time_ms: 0,
                duration_ms: 40,
                key_index: 2,
                source_midi: Some(64),
                was_folded: false,
                was_accidental: false,
                velocity: 95,
            },
        ];

        let actions =
            build_action_timeline(&events, &settings.keys_15, 1.0, &settings.humanize, 42);
        assert_eq!(actions.len(), 4);

        let mock = MockPlatformDriver::new();
        let guard = SafeKeyGuard::new(mock.clone());
        let stop = Arc::new(AtomicBool::new(false));
        let pause = Arc::new(AtomicBool::new(false));

        let completed = run_timeline_blocking(
            &actions, &guard, &stop, &pause, false, "Sky.exe", None, None,
        );
        assert!(completed);
        assert_eq!(guard.pressed_count(), 0);
        assert_eq!(mock.recorded_events().len(), 4);
    }

    #[test]
    fn test_auto_sampler_detects_pitch_sustain_and_writes_samples() {
        let mock = MockPlatformDriver::new();
        *mock.mock_audio_freq.lock().unwrap() = 261.63; // C4
        *mock.mock_sustain.lock().unwrap() = true;
        let guard = SafeKeyGuard::new(mock.clone());

        let tmp_dir = std::env::temp_dir().join("skyduet_sampler_test");
        let _ = std::fs::remove_dir_all(&tmp_dir);

        let keys_8 = preset_8key_default();
        let res = run_auto_sampler(
            "test_violin_8",
            &keys_8,
            &guard,
            &mock,
            None,
            &tmp_dir,
            true,
        )
        .expect("auto sampler succeeds");

        assert_eq!(res.key_count, 8);
        assert_eq!(res.detected_key_name.as_deref(), Some("C"));
        assert_eq!(res.detected_octave, Some(4));
        assert!(res.detected_supports_sustain);
        assert_eq!(res.sample_files.len(), 8);
        assert!(res.total_bytes > 0);
        assert!(tmp_dir.join("test_violin_8/manifest.json").exists());

        let _ = std::fs::remove_dir_all(&tmp_dir);
        let _ = preset_standard_right_hand();
    }
}
