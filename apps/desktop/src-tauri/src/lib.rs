use base64::Engine;
use midly::{Format, Header, MetaMessage, MidiMessage, Smf, Timing, TrackEvent, TrackEventKind};
use serde::{Deserialize, Serialize};
use skyduet_core::dsp::{detect_pitch_yin, midi_to_freq, AudioSyncTrigger};
use skyduet_core::highlight::recommend_highlights;
use skyduet_core::importer::{MidiImporter, ScoreImporter, SkyJsonImporter};
use skyduet_core::instruments::InstrumentRegistry;
use skyduet_core::mapper::{
    find_optimal_major_key, map_track, refresh_clip_anchor_order, slice_and_trim_tracks,
};
use skyduet_core::model::{
    HighlightCandidate, InstrumentProfile, MappingMode, PlayMode, SkyDuetProject, Track,
    TrackMappingReport, KEY_NAMES, MAJOR_SCALE_OFFSETS_15,
};
use skyduet_core::splitter::{
    duplicate_track, merge_tracks, solo_mixdown, split_single_track_piano,
};
use skyduet_platform::config::AppSettings;
use skyduet_platform::driver::{
    create_default_audio_source, create_default_key_driver, AudioDeviceInfo, SafeKeyGuard,
};
use skyduet_platform::sampler::{run_auto_sampler, AutoSampleResult};
use skyduet_platform::scheduler::{
    build_action_timeline, run_timeline_blocking, PlaybackSnapshot, PlaybackState,
};
use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

pub struct SharedAppState {
    pub registry: Mutex<InstrumentRegistry>,
    pub settings: Mutex<AppSettings>,
    pub active_project: Mutex<Option<SkyDuetProject>>,
    pub playback_state: Arc<Mutex<PlaybackState>>,
    pub live_active_keys: Arc<Mutex<BTreeSet<u8>>>,
    pub live_progress_ms: Arc<Mutex<u64>>,
    pub live_total_ms: Arc<Mutex<u64>>,
    pub live_track_name: Arc<Mutex<String>>,
    pub live_instrument_name: Arc<Mutex<String>>,
    pub live_speed: Arc<Mutex<f64>>,
    pub live_status_msg: Arc<Mutex<String>>,
    pub stop_flag: Arc<AtomicBool>,
    pub pause_flag: Arc<AtomicBool>,
    pub data_dir: PathBuf,
}

impl SharedAppState {
    fn new(data_dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&data_dir);
        let settings_path = data_dir.join("settings.json");
        let settings = fs::read_to_string(&settings_path)
            .ok()
            .and_then(|s| serde_json::from_str::<AppSettings>(&s).ok())
            .unwrap_or_default();

        let mut registry =
            InstrumentRegistry::load_embedded().expect("embedded instruments.json must be valid");
        let custom_inst_path = data_dir.join("custom_instruments.json");
        if let Ok(raw) = fs::read_to_string(&custom_inst_path) {
            if let Ok(list) = serde_json::from_str::<Vec<InstrumentProfile>>(&raw) {
                for inst in list {
                    registry.register_custom(inst);
                }
            }
        }

        Self {
            registry: Mutex::new(registry),
            settings: Mutex::new(settings),
            active_project: Mutex::new(None),
            playback_state: Arc::new(Mutex::new(PlaybackState::Idle)),
            live_active_keys: Arc::new(Mutex::new(BTreeSet::new())),
            live_progress_ms: Arc::new(Mutex::new(0)),
            live_total_ms: Arc::new(Mutex::new(0)),
            live_track_name: Arc::new(Mutex::new(String::new())),
            live_instrument_name: Arc::new(Mutex::new(String::new())),
            live_speed: Arc::new(Mutex::new(1.0)),
            live_status_msg: Arc::new(Mutex::new("待机中".to_string())),
            stop_flag: Arc::new(AtomicBool::new(false)),
            pause_flag: Arc::new(AtomicBool::new(false)),
            data_dir,
        }
    }

    fn samples_dir(&self) -> PathBuf {
        self.data_dir.join("user_samples")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAnalysisResponse {
    pub project: SkyDuetProject,
    pub best_key: u8,
    pub best_key_name: String,
    pub best_hit_rate: f64,
    pub highlights: Vec<HighlightCandidate>,
    pub trimmed_leading_silence_ms: u64,
    pub anchor_track_id: Option<String>,
    pub anchor_time_ms: Option<u64>,
    pub mapped_tracks: Vec<TrackMappingReport>,
    pub solo_mixdown_report: Option<TrackMappingReport>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalibrationResponse {
    pub f0_hz: f64,
    pub confidence: f64,
    pub key_index: u8,
    pub key_name: String,
    pub octave: i32,
}

#[tauri::command]
fn list_instruments(state: State<'_, SharedAppState>) -> Result<Vec<InstrumentProfile>, String> {
    let reg = state.registry.lock().map_err(|e| e.to_string())?;
    Ok(reg.list().into_iter().cloned().collect())
}

#[tauri::command]
fn register_custom_instrument(
    profile: InstrumentProfile,
    state: State<'_, SharedAppState>,
) -> Result<Vec<InstrumentProfile>, String> {
    let mut reg = state.registry.lock().map_err(|e| e.to_string())?;
    reg.register_custom(profile);
    let all: Vec<InstrumentProfile> = reg.list().into_iter().cloned().collect();

    let custom_path = state.data_dir.join("custom_instruments.json");
    if let Ok(json) = serde_json::to_string_pretty(&all) {
        let _ = fs::write(custom_path, json);
    }
    Ok(all)
}

#[tauri::command]
fn list_sampled_instruments(state: State<'_, SharedAppState>) -> Result<Vec<String>, String> {
    let dir = state.samples_dir();
    let mut ids = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() && p.join("manifest.json").exists() {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    ids.push(name.to_string());
                }
            }
        }
    }
    Ok(ids)
}

#[tauri::command]
fn read_sample_wav_base64(
    instrument_id: String,
    key_index: u8,
    state: State<'_, SharedAppState>,
) -> Result<Option<String>, String> {
    let file = state
        .samples_dir()
        .join(&instrument_id)
        .join(format!("key_{:02}.wav", key_index));
    if !file.exists() {
        return Ok(None);
    }
    let bytes = fs::read(file).map_err(|e| e.to_string())?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(Some(b64))
}

#[tauri::command]
fn get_settings(state: State<'_, SharedAppState>) -> Result<AppSettings, String> {
    let s = state.settings.lock().map_err(|e| e.to_string())?;
    Ok(s.clone())
}

#[tauri::command]
fn save_settings(
    settings: AppSettings,
    state: State<'_, SharedAppState>,
) -> Result<AppSettings, String> {
    let mut guard = state.settings.lock().map_err(|e| e.to_string())?;
    *guard = settings.clone();
    let path = state.data_dir.join("settings.json");
    let json = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    fs::write(path, json).map_err(|e| e.to_string())?;
    Ok(settings)
}

#[tauri::command]
fn list_audio_devices() -> Result<Vec<AudioDeviceInfo>, String> {
    let source = create_default_audio_source();
    source.list_output_devices().map_err(|e| e.to_string())
}

#[tauri::command]
fn load_demo_project(state: State<'_, SharedAppState>) -> Result<ProjectAnalysisResponse, String> {
    let bytes = build_demo_midi_bytes();
    let mut project = MidiImporter
        .import_bytes("SkyDuet 演示曲 (F大调三轨)", &bytes)
        .map_err(|e| e.to_string())?;
    let analysis = find_optimal_major_key(&project.tracks);
    project.tuning.target_key = analysis.best_key;
    let highlights = recommend_highlights(&project, 3);
    if let Some(top) = highlights.first() {
        project.duet_clip.start_ms = top.start_ms;
        project.duet_clip.end_ms = top.end_ms;
    }
    analyze_and_store(project, &state)
}

#[tauri::command]
fn import_score_base64(
    filename: String,
    content_base64: String,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(content_base64)
        .map_err(|e| format!("base64 decode failed: {}", e))?;
    let lower = filename.to_lowercase();
    let title = filename
        .rsplit_once('.')
        .map(|(stem, _)| stem)
        .unwrap_or(&filename);

    let mut project = if lower.ends_with(".skyduet") {
        serde_json::from_slice::<SkyDuetProject>(&bytes)
            .map_err(|e| format!("invalid .skyduet file: {}", e))?
    } else if lower.ends_with(".json") || lower.ends_with(".txt") {
        SkyJsonImporter
            .import_bytes(title, &bytes)
            .map_err(|e| e.to_string())?
    } else {
        MidiImporter
            .import_bytes(title, &bytes)
            .map_err(|e| e.to_string())?
    };

    if project.meta.source_type == "midi" {
        let key_info = find_optimal_major_key(&project.tracks);
        project.tuning.target_key = key_info.best_key;
        let highlights = recommend_highlights(&project, 3);
        if let Some(top) = highlights.first() {
            project.duet_clip.start_ms = top.start_ms;
            project.duet_clip.end_ms = top.end_ms;
        }
    }

    analyze_and_store(project, &state)
}

#[tauri::command]
fn analyze_project(
    project: SkyDuetProject,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    analyze_and_store(project, &state)
}

#[tauri::command]
fn split_track_cmd(
    project: SkyDuetProject,
    track_id: String,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let mut updated = project;
    if let Some(pos) = updated.tracks.iter().position(|t| t.id == track_id) {
        let src = updated.tracks[pos].clone();
        let split = split_single_track_piano(&src, 40);
        if split.len() > 1 {
            updated.tracks.splice(pos..=pos, split);
        }
    }
    analyze_and_store(updated, &state)
}

#[tauri::command]
fn duplicate_track_cmd(
    project: SkyDuetProject,
    track_id: String,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let mut updated = project;
    if let Some(src) = updated.tracks.iter().find(|t| t.id == track_id).cloned() {
        let new_id = format!("{}_copy_{}", src.id, updated.tracks.len() + 1);
        let new_name = format!("{} (副本)", src.name);
        let copy = duplicate_track(&src, &new_id, &new_name);
        updated.tracks.push(copy);
    }
    analyze_and_store(updated, &state)
}

#[tauri::command]
fn merge_tracks_cmd(
    project: SkyDuetProject,
    track_ids: Vec<String>,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let mut updated = project;
    let refs: Vec<&Track> = updated
        .tracks
        .iter()
        .filter(|t| track_ids.contains(&t.id))
        .collect();
    if refs.len() >= 2 {
        let merged = merge_tracks(
            &refs,
            &format!("merged_{}", updated.tracks.len() + 1),
            "合并轨道",
        );
        updated.tracks.retain(|t| !track_ids.contains(&t.id));
        updated.tracks.insert(0, merged);
    }
    analyze_and_store(updated, &state)
}

fn analyze_and_store(
    mut project: SkyDuetProject,
    state: &State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let reg = state.registry.lock().map_err(|e| e.to_string())?;
    let settings = state.settings.lock().map_err(|e| e.to_string())?;
    let gap_ms = settings.sync.sustain_release_gap_ms;

    let key_info = find_optimal_major_key(&project.tracks);
    let highlights = recommend_highlights(&project, 3);
    let anchor = refresh_clip_anchor_order(&mut project);

    let (active_tracks, trimmed_silence) = if project.play_mode == PlayMode::Duet {
        slice_and_trim_tracks(
            &project.tracks,
            project.duet_clip.start_ms,
            project.duet_clip.end_ms,
        )
    } else {
        (project.tracks.clone(), 0)
    };

    let mut mapped_tracks = Vec::with_capacity(active_tracks.len());
    for track in &active_tracks {
        let inst = reg
            .get(&track.mapping.target_instrument_id)
            .or_else(|| reg.get("piano_standard"))
            .ok_or_else(|| "default piano_standard instrument missing".to_string())?;
        let rep = map_track(track, inst, &project.tuning, project.meta.bpm, gap_ms);
        mapped_tracks.push(rep);
    }

    let track_refs: Vec<&Track> = project.tracks.iter().collect();
    let solo_track = solo_mixdown(&track_refs, 4, 35);
    let solo_inst = reg
        .get("piano_standard")
        .ok_or_else(|| "piano_standard missing".to_string())?;
    let solo_rep = map_track(
        &solo_track,
        solo_inst,
        &project.tuning,
        project.meta.bpm,
        gap_ms,
    );

    if let Ok(mut guard) = state.active_project.lock() {
        *guard = Some(project.clone());
    }

    Ok(ProjectAnalysisResponse {
        project,
        best_key: key_info.best_key,
        best_key_name: key_info.best_key_name.to_string(),
        best_hit_rate: key_info.best_hit_rate,
        highlights,
        trimmed_leading_silence_ms: trimmed_silence,
        anchor_track_id: anchor.as_ref().map(|(id, _)| id.clone()),
        anchor_time_ms: anchor.as_ref().map(|(_, t)| *t),
        mapped_tracks,
        solo_mixdown_report: Some(solo_rep),
    })
}

#[tauri::command]
fn calibrate_scene_key(state: State<'_, SharedAppState>) -> Result<CalibrationResponse, String> {
    if let Ok(mut st) = state.playback_state.lock() {
        *st = PlaybackState::Calibrating;
    }
    let settings = state.settings.lock().map_err(|e| e.to_string())?.clone();
    let key_driver = SafeKeyGuard::new(BoxedKeyDriver(create_default_key_driver()));
    let audio_source = create_default_audio_source();

    let key0 = settings.keys_15[0].clone();
    let _ = key_driver.press(&key0);
    let capture_res = audio_source.capture_mono_pcm(settings.sync.audio_device_id.as_deref(), 320);
    let _ = key_driver.release(&key0);
    key_driver.release_all_pressed();

    if let Ok(mut st) = state.playback_state.lock() {
        *st = PlaybackState::Idle;
    }

    let (pcm, sr) = capture_res.map_err(|e| e.to_string())?;
    let det = detect_pitch_yin(&pcm, sr).ok_or_else(|| {
        "环境音干扰较大或未捕获到有效声音，请重按 1 号键或手动选择调性".to_string()
    })?;

    if det.confidence < 0.70 {
        return Err(
            "环境音干扰较大，基频置信度不足，请重按 1 号键或手动选择当前场景 Key".to_string(),
        );
    }

    if let Ok(mut s) = state.settings.lock() {
        s.sync.detected_scene_key = det.key_index;
        s.sync.detected_scene_octave = det.octave;
    }

    Ok(CalibrationResponse {
        f0_hz: (det.f0_hz * 100.0).round() / 100.0,
        confidence: (det.confidence * 1000.0).round() / 1000.0,
        key_index: det.key_index,
        key_name: det.key_name.to_string(),
        octave: det.octave,
    })
}

#[tauri::command]
fn run_auto_sampler_cmd(
    instrument_id: String,
    key_count: u8,
    state: State<'_, SharedAppState>,
) -> Result<AutoSampleResult, String> {
    let settings = state.settings.lock().map_err(|e| e.to_string())?.clone();
    let key_labels: Vec<String> = if key_count == 8 {
        settings.keys_8.to_vec()
    } else {
        settings.keys_15.to_vec()
    };

    let driver = SafeKeyGuard::new(BoxedKeyDriver(create_default_key_driver()));
    let audio = create_default_audio_source();
    let fast_mode = !cfg!(target_os = "windows");

    let res = run_auto_sampler(
        &instrument_id,
        &key_labels,
        &driver,
        &*audio,
        settings.sync.audio_device_id.as_deref(),
        &state.samples_dir(),
        fast_mode,
    )
    .map_err(|e| e.to_string())?;

    // Auto-update verified octave & sustain on registry
    if let Ok(mut reg) = state.registry.lock() {
        if let Some(mut inst) = reg.get(&instrument_id).cloned() {
            if let Some(oct) = res.detected_octave {
                if (1..=5).contains(&oct) && inst.key_count == 15 {
                    inst.base_octave = oct as u8;
                    inst.min_midi_c = (oct as u8 + 1) * 12;
                    inst.max_midi_c = inst.min_midi_c + 24;
                }
            }
            inst.supports_sustain = res.detected_supports_sustain;
            inst.verified_on_steam = cfg!(target_os = "windows");
            reg.register_custom(inst);
        }
    }

    Ok(res)
}

#[tauri::command]
fn start_playback_cmd(
    report: TrackMappingReport,
    speed: f64,
    armed_audio_sync: bool,
    anchor_first_key: Option<u8>,
    anchor_time_ms: Option<u64>,
    state: State<'_, SharedAppState>,
) -> Result<(), String> {
    // Stop any previous run first
    state.stop_flag.store(true, Ordering::Relaxed);
    thread::sleep(Duration::from_millis(25));
    state.stop_flag.store(false, Ordering::Relaxed);
    state.pause_flag.store(false, Ordering::Relaxed);

    let settings = state.settings.lock().map_err(|e| e.to_string())?.clone();
    let reg = state.registry.lock().map_err(|e| e.to_string())?;
    let inst_name = reg
        .get(&report.instrument_id)
        .map(|i| i.name_zh.clone())
        .unwrap_or_else(|| report.instrument_id.clone());
    let key_labels: Vec<String> = match report.mode {
        MappingMode::GmDrum8Key | MappingMode::MelodyToDrum8Key | MappingMode::Pitched8Key => {
            settings.keys_8.to_vec()
        }
        MappingMode::Melody15Key => settings.keys_15.to_vec(),
    };

    let total_ms = report
        .events
        .iter()
        .map(|e| e.time_ms + e.duration_ms)
        .max()
        .unwrap_or(0);

    *state.live_track_name.lock().unwrap() = report.track_name.clone();
    *state.live_instrument_name.lock().unwrap() = inst_name;
    *state.live_total_ms.lock().unwrap() = total_ms;
    *state.live_progress_ms.lock().unwrap() = 0;
    *state.live_speed.lock().unwrap() = speed;

    let playback_state = Arc::clone(&state.playback_state);
    let active_keys = Arc::clone(&state.live_active_keys);
    let progress_ms = Arc::clone(&state.live_progress_ms);
    let status_msg = Arc::clone(&state.live_status_msg);
    let stop_flag = Arc::clone(&state.stop_flag);
    let pause_flag = Arc::clone(&state.pause_flag);

    let actions =
        build_action_timeline(&report.events, &key_labels, speed, &settings.humanize, 2026);
    let enforce_focus = settings.enforce_focus_guard && cfg!(target_os = "windows");
    let target_proc = settings.target_process_name.clone();

    thread::spawn(move || {
        if armed_audio_sync {
            *playback_state.lock().unwrap() = PlaybackState::Armed;
            *status_msg.lock().unwrap() = "音频对拍待命（等待基准轨首音）".to_string();

            let key_idx = anchor_first_key.unwrap_or(0).min(14) as usize;
            let scene_base = ((settings.sync.detected_scene_octave + 1) * 12) as u8
                + (settings.sync.detected_scene_key % 12);
            let target_midi = scene_base.saturating_add(MAJOR_SCALE_OFFSETS_15[key_idx]);
            let target_freq = midi_to_freq(target_midi);
            let t_anchor = anchor_time_ms.unwrap_or(0);

            let audio = create_default_audio_source();
            let trigger =
                AudioSyncTrigger::new(target_freq, t_anchor, settings.sync.user_offset_ms, 48_000);

            // Listen in short chunks up to 15s waiting for anchor onset
            let mut hit_found = false;
            for _ in 0..45 {
                if stop_flag.load(Ordering::Relaxed) {
                    *playback_state.lock().unwrap() = PlaybackState::Idle;
                    *status_msg.lock().unwrap() = "已取消待命".to_string();
                    return;
                }
                if let Ok((pcm, _sr)) =
                    audio.capture_mono_pcm(settings.sync.audio_device_id.as_deref(), 320)
                {
                    if trigger.scan_stream(&pcm).is_some() {
                        hit_found = true;
                        break;
                    }
                }
            }
            if !hit_found {
                *playback_state.lock().unwrap() = PlaybackState::Idle;
                *status_msg.lock().unwrap() =
                    "待命超时（15s 未命中基准音），请重试或切手动起拍".to_string();
                return;
            }
        }

        *playback_state.lock().unwrap() = PlaybackState::Playing;
        *status_msg.lock().unwrap() = "演奏中".to_string();
        let driver = SafeKeyGuard::new(BoxedKeyDriver(create_default_key_driver()));
        let finished = run_timeline_blocking(
            &actions,
            &driver,
            &stop_flag,
            &pause_flag,
            enforce_focus,
            &target_proc,
            Some(&active_keys),
            Some(&progress_ms),
        );
        *playback_state.lock().unwrap() = PlaybackState::Idle;
        *status_msg.lock().unwrap() = if finished {
            "本轨演奏完成".to_string()
        } else {
            "已急停并释放全部按键".to_string()
        };
    });

    Ok(())
}

#[tauri::command]
fn toggle_pause_cmd(state: State<'_, SharedAppState>) -> Result<PlaybackState, String> {
    let cur = state.pause_flag.load(Ordering::Relaxed);
    state.pause_flag.store(!cur, Ordering::Relaxed);
    let mut st = state.playback_state.lock().map_err(|e| e.to_string())?;
    if !cur && *st == PlaybackState::Playing {
        *st = PlaybackState::Paused;
    } else if cur && *st == PlaybackState::Paused {
        *st = PlaybackState::Playing;
    }
    Ok(*st)
}

#[tauri::command]
fn emergency_stop_cmd(state: State<'_, SharedAppState>) -> Result<(), String> {
    state.stop_flag.store(true, Ordering::Relaxed);
    state.pause_flag.store(false, Ordering::Relaxed);
    if let Ok(mut st) = state.playback_state.lock() {
        *st = PlaybackState::Idle;
    }
    if let Ok(mut keys) = state.live_active_keys.lock() {
        keys.clear();
    }
    if let Ok(mut msg) = state.live_status_msg.lock() {
        *msg = "已急停并释放全部按键".to_string();
    }
    Ok(())
}

#[tauri::command]
fn get_playback_snapshot(state: State<'_, SharedAppState>) -> Result<PlaybackSnapshot, String> {
    Ok(PlaybackSnapshot {
        state: *state.playback_state.lock().map_err(|e| e.to_string())?,
        track_name: state
            .live_track_name
            .lock()
            .map_err(|e| e.to_string())?
            .clone(),
        instrument_name: state
            .live_instrument_name
            .lock()
            .map_err(|e| e.to_string())?
            .clone(),
        current_ms: *state.live_progress_ms.lock().map_err(|e| e.to_string())?,
        total_ms: *state.live_total_ms.lock().map_err(|e| e.to_string())?,
        speed: *state.live_speed.lock().map_err(|e| e.to_string())?,
        active_keys: state
            .live_active_keys
            .lock()
            .map_err(|e| e.to_string())?
            .iter()
            .copied()
            .collect(),
        status_message: state
            .live_status_msg
            .lock()
            .map_err(|e| e.to_string())?
            .clone(),
    })
}

#[tauri::command]
fn set_overlay_visibility(app: AppHandle, visible: bool) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("overlay") {
        if visible {
            win.show().map_err(|e| e.to_string())?;
        } else {
            win.hide().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
fn set_overlay_click_through(app: AppHandle, ignore: bool) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("overlay") {
        win.set_ignore_cursor_events(ignore)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn get_platform_info() -> serde_json::Value {
    serde_json::json!({
        "os": std::env::consts::OS,
        "isWindows": cfg!(target_os = "windows"),
        "keyNames": KEY_NAMES
    })
}

struct BoxedKeyDriver(Box<dyn skyduet_platform::driver::KeyOutputDriver>);

impl skyduet_platform::driver::KeyOutputDriver for BoxedKeyDriver {
    fn key_down(&self, key_label: &str) -> Result<(), skyduet_platform::driver::PlatformError> {
        self.0.key_down(key_label)
    }
    fn key_up(&self, key_label: &str) -> Result<(), skyduet_platform::driver::PlatformError> {
        self.0.key_up(key_label)
    }
    fn release_all(&self) {
        self.0.release_all();
    }
    fn is_target_focused(&self, process_name: &str) -> bool {
        self.0.is_target_focused(process_name)
    }
}

fn build_demo_midi_bytes() -> Vec<u8> {
    let tpb = 480u16;
    let beat = tpb as u32;
    let prog_roots = [53u8, 48, 50, 45, 46, 53, 55, 48];
    let chorus_phrase = [
        72u8, 74, 72, 69, 70, 72, 69, 65, 74, 76, 77, 74, 72, 70, 69, 72,
    ];
    let verse_phrase = [65u8, 67, 69, 65, 67, 69, 70, 69];

    let mut piano_abs = Vec::new();
    let mut drum_abs = Vec::new();
    let mut violin_abs = Vec::new();

    for bar in 0..8u32 {
        let root = prog_roots[(bar as usize) % prog_roots.len()];
        let t = bar * 4 * beat;
        piano_abs.push((t, beat * 2, root + 12));
        piano_abs.push((t + beat * 2, beat * 2, root + 19));
    }
    for step in 0..64u32 {
        let t = (32 + step) * beat;
        piano_abs.push((t, beat, verse_phrase[(step as usize) % verse_phrase.len()]));
        if step % 4 == 0 {
            piano_abs.push((
                t,
                beat * 4,
                prog_roots[((step / 4) as usize) % prog_roots.len()],
            ));
        }
    }
    for &(start_beat, len_beats) in &[(96u32, 96u32), (224u32, 64u32)] {
        for sub in 0..(len_beats * 2) {
            let t = start_beat * beat + sub * (beat / 2);
            let mel = chorus_phrase[(sub as usize) % chorus_phrase.len()];
            piano_abs.push((t, beat / 2, mel));
            if sub % 8 == 0 {
                let root = prog_roots[((sub / 8) as usize) % prog_roots.len()];
                piano_abs.push((t, beat * 4, root));
                piano_abs.push((t, beat * 4, root + 7));
                piano_abs.push((t, beat * 4, root + 12));
                violin_abs.push((t, beat * 4, mel));
            }
        }
        for b in 0..len_beats {
            let t = (start_beat + b) * beat;
            drum_abs.push((t, beat / 4, if b % 2 == 0 { 36 } else { 38 }));
            drum_abs.push((t, beat / 8, 42));
            drum_abs.push((t + beat / 2, beat / 8, 42));
        }
    }
    for step in 0..32u32 {
        let t = (192 + step) * beat;
        piano_abs.push((
            t,
            beat,
            verse_phrase[(step as usize) % verse_phrase.len()] - 2,
        ));
    }

    let make_track = |name: &'static [u8], ch: u8, prog: Option<u8>, notes: &[(u32, u32, u8)]| {
        let mut t = vec![TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::TrackName(name)),
        }];
        if ch == 0 {
            t.push(TrackEvent {
                delta: 0.into(),
                kind: TrackEventKind::Meta(MetaMessage::Tempo(500_000.into())),
            });
        }
        if let Some(p) = prog {
            t.push(TrackEvent {
                delta: 0.into(),
                kind: TrackEventKind::Midi {
                    channel: ch.into(),
                    message: MidiMessage::ProgramChange { program: p.into() },
                },
            });
        }
        let mut evs: Vec<(u32, bool, u8)> = Vec::with_capacity(notes.len() * 2);
        for &(s, d, k) in notes {
            evs.push((s, true, k));
            evs.push((s + d, false, k));
        }
        evs.sort_by_key(|&(tm, on, k)| (tm, on, k));
        let mut last = 0u32;
        for (tm, on, k) in evs {
            let delta = tm.saturating_sub(last);
            last = tm;
            t.push(TrackEvent {
                delta: delta.into(),
                kind: TrackEventKind::Midi {
                    channel: ch.into(),
                    message: if on {
                        MidiMessage::NoteOn {
                            key: k.into(),
                            vel: 96.into(),
                        }
                    } else {
                        MidiMessage::NoteOff {
                            key: k.into(),
                            vel: 0.into(),
                        }
                    },
                },
            });
        }
        t.push(TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::EndOfTrack),
        });
        t
    };

    let smf = Smf {
        header: Header {
            format: Format::Parallel,
            timing: Timing::Metrical(tpb.into()),
        },
        tracks: vec![
            make_track(b"Piano Main", 0, Some(0), &piano_abs),
            make_track(b"Drum Groove", 9, None, &drum_abs),
            make_track(b"Violin Sustain", 1, Some(40), &violin_abs),
        ],
    };
    let mut out = Vec::new();
    smf.write(&mut out).unwrap();
    out
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| PathBuf::from("./skyduet_data"));
            app.manage(SharedAppState::new(data_dir));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_instruments,
            register_custom_instrument,
            list_sampled_instruments,
            read_sample_wav_base64,
            get_settings,
            save_settings,
            list_audio_devices,
            load_demo_project,
            import_score_base64,
            analyze_project,
            split_track_cmd,
            duplicate_track_cmd,
            merge_tracks_cmd,
            calibrate_scene_key,
            run_auto_sampler_cmd,
            start_playback_cmd,
            toggle_pause_cmd,
            emergency_stop_cmd,
            get_playback_snapshot,
            set_overlay_visibility,
            set_overlay_click_through,
            get_platform_info,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SkyDuet desktop application");
}
