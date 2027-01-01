use base64::Engine;
use midly::{Format, Header, MetaMessage, MidiMessage, Smf, Timing, TrackEvent, TrackEventKind};
use serde::{Deserialize, Serialize};
use skyduet_core::dsp::{
    detect_pitch_yin_robust, midi_to_freq, normalize_scene_octave_offset,
    resolve_instrument_key_midi, AudioSyncTrigger, CalibrationError, OctaveMismatchHint,
    SyncTriggerHit,
};
use skyduet_core::highlight::{recommend_highlights, sync_active_clip_slot};
use skyduet_core::importer::{MidiImporter, ScoreImporter, SkyJsonImporter};
use skyduet_core::instruments::InstrumentRegistry;
use skyduet_core::mapper::{
    find_optimal_major_key, map_track, refresh_clip_anchor_order, slice_and_trim_tracks,
};
use skyduet_core::model::{
    ClipSceneMode, HighlightCandidate, InstrumentArchetype, InstrumentProfile, MappingMode,
    SkyDuetProject, Track, TrackMappingReport, KEY_NAMES, SCHEMA_VERSION,
    SUPPORTED_SCHEMA_VERSIONS,
};
use skyduet_core::splitter::{
    duplicate_track, merge_tracks, solo_mixdown, split_single_track_piano,
};
use skyduet_platform::config::{AppSettings, LocaleMode, SyncConfig};
use skyduet_platform::diagnostics::{
    build_diagnostic_markdown, get_github_token_status as load_github_token_status,
    load_github_token, save_github_token, submit_github_issue, DiagnosticContext, DiagnosticDraft,
    DiagnosticIssueInput, GithubTokenStatus, SubmittedIssueResult, DEFAULT_GITHUB_OWNER,
    DEFAULT_GITHUB_REPO,
};
use skyduet_platform::driver::{
    create_default_audio_source, create_default_key_driver, is_process_elevated, AudioDeviceInfo,
    AudioLoopbackSource, KeyOutputDriver, PlatformError, SafeKeyGuard,
};
use skyduet_platform::hotkeys::{parse_hotkey_spec, HotkeyGuardState, HotkeyModifiers};
use skyduet_platform::sampler::{
    run_auto_sampler_with_options, validate_instrument_id, AutoSampleResult, AutoSamplerOptions,
};
use skyduet_platform::scheduler::{
    build_action_timeline, run_timeline_blocking, PlaybackSnapshot, PlaybackState, ScheduledAction,
};
use skyduet_platform::storage::{
    build_and_write_inventory_atomic, validate_skyduet_project, write_file_atomic, AppLogger,
    ArrangementMetaUpdate, ArrangerContextPaths, CustomRealmSpot, DrumInstrumentProfile,
    DrumProfileStore, InboxScanSummary, InstrumentIconStore, InstrumentInventory, ProjectStore,
    RealmSpotStore, SavedProjectMeta, DEFAULT_SKILL_GUIDE_URL,
};
use skyduet_platform::updater::{
    check_for_updates as fetch_latest_release, download_and_verify_update, UpdateCheckResult,
    UpdateProgressEvent,
};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const INSTRUMENT_OVERRIDES_FILENAME: &str = "instrument_overrides.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyRegistrationStatus {
    pub action: String,
    pub shortcut: String,
    pub native_registered: bool,
    pub fallback_active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeyTestDoneEvent {
    pub grid: String,
    pub key_count: usize,
    pub completed: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstrumentSamplePackResponse {
    pub instrument_id: String,
    pub sample_rate: u32,
    pub key_wavs_base64: BTreeMap<u8, String>,
    /// Optional per-key loudness compensation (dB) derived from `manifest.json` `rawPeakDb`
    /// relative to the instrument's median peak (`0 dB` fallback when absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_gain_db: Option<BTreeMap<u8, f32>>,
    /// Optional per-key raw peak amplitude in dBFS from `manifest.json` (purely observational).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_raw_peak_db: Option<BTreeMap<u8, f32>>,
    /// Optional reference (median) raw peak amplitude in dBFS from `manifest.json`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_peak_db: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct OverlayBannerPayload {
    text: String,
    tone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    params: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LiveStatusState {
    message: String,
    code: Option<String>,
    params: Option<BTreeMap<String, String>>,
}

impl LiveStatusState {
    fn idle() -> Self {
        Self {
            message: "待机中".to_string(),
            code: Some("idle".to_string()),
            params: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct OverlayWindowSpec {
    label: &'static str,
    url: &'static str,
    title: &'static str,
    width: f64,
    height: f64,
    decorations: bool,
    transparent: bool,
    always_on_top: bool,
    skip_taskbar: bool,
    shadow: bool,
}

fn overlay_window_spec() -> OverlayWindowSpec {
    OverlayWindowSpec {
        label: "overlay",
        url: "index.html?window=overlay",
        title: "SkyDuet Overlay",
        width: 436.0,
        height: 340.0,
        decorations: false,
        transparent: true,
        always_on_top: true,
        skip_taskbar: true,
        shadow: false,
    }
}

fn ensure_overlay_allowed(state: &SharedAppState) -> Result<(), String> {
    if state.is_runtime_blocked_for_shutdown() {
        return Err("应用正在退出或更新，已拒绝创建悬浮窗".to_string());
    }
    Ok(())
}

fn ensure_overlay_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    if let Some(state) = app.try_state::<SharedAppState>() {
        ensure_overlay_allowed(&state)?;
    }
    let spec = overlay_window_spec();
    if let Some(win) = app.get_webview_window(spec.label) {
        return Ok(win);
    }
    let win =
        tauri::WebviewWindowBuilder::new(app, spec.label, tauri::WebviewUrl::App(spec.url.into()))
            .title(spec.title)
            .inner_size(spec.width, spec.height)
            .decorations(spec.decorations)
            .transparent(spec.transparent)
            .always_on_top(spec.always_on_top)
            .skip_taskbar(spec.skip_taskbar)
            .shadow(spec.shadow)
            .visible(false)
            .build()
            .map_err(|e| e.to_string())?;
    if let Some(state) = app.try_state::<SharedAppState>() {
        if state.is_runtime_blocked_for_shutdown() {
            let _ = win.destroy();
            return Err("应用正在退出或更新，已销毁新建悬浮窗".to_string());
        }
        state
            .logger
            .info("Lazily created overlay WebView window on demand");
    }
    Ok(win)
}

fn shutdown_runtime_before_exit(
    app: &AppHandle,
    state: &SharedAppState,
    reason: &str,
    block_on_overlay_lock: bool,
) {
    state.mark_shutting_down(reason);
    if block_on_overlay_lock {
        // Safe on background worker threads (e.g. spawn_blocking before NSIS update exit):
        // serializes with any in-flight ensure_overlay_window so no overlay window survives exit.
        let _guard = state.overlay_window_lock.lock().ok();
        if let Some(overlay) = app.get_webview_window("overlay") {
            let _ = overlay.destroy();
        }
    } else {
        // Safe on the main UI thread (WindowEvent::CloseRequested):
        // never block waiting on overlay_window_lock because a spawn_blocking worker holding
        // overlay_window_lock may be dispatching WebviewWindowBuilder::build() to the main thread.
        let _guard = state.overlay_window_lock.try_lock().ok();
        if let Some(overlay) = app.get_webview_window("overlay") {
            let _ = overlay.destroy();
        }
    }
}

/// Two-phase NSIS update launch sequence guarded by RAII `update_launching`:
/// 1. Sets `update_launching` (automatically cleared on drop) so `is_runtime_blocked_for_shutdown()`
///    immediately blocks concurrent overlay creation, playback, key testing, calibration, sampling,
///    file dialogs, and non-emergency-stop hotkeys during the launch window.
/// 2. Reversibly quiesces active runtime tasks and acquires `overlay_window_lock` ONLY around
///    `destroy_overlay()` (never across `Command::spawn()`).
/// 3. Latches irreversible `mark_shutting_down` ONLY after `spawn_installer` succeeds; if spawn
///    fails (e.g., Defender/SmartScreen block), `_launching_guard` resets `update_launching` so
///    the live app remains fully functional.
fn quiesce_and_spawn_update_installer<D, S, E>(
    state: &SharedAppState,
    reason: &str,
    destroy_overlay: D,
    spawn_installer: S,
) -> Result<(), E>
where
    D: FnOnce(),
    S: FnOnce() -> Result<(), E>,
{
    state.update_launching.store(true, Ordering::SeqCst);
    let _launching_guard = AtomicFlagGuard(Arc::clone(&state.update_launching));

    state.quiesce_runtime_for_update_launch(reason);
    {
        let _overlay_guard = state.overlay_window_lock.lock().ok();
        destroy_overlay();
    }
    spawn_installer()?;
    state.mark_shutting_down(reason);
    Ok(())
}

fn emit_overlay_banner(
    app: &AppHandle,
    text: impl Into<String>,
    tone: &str,
    code: &str,
    params: Option<BTreeMap<String, String>>,
) {
    let payload = build_overlay_banner_payload(text, tone, Some(code), params);
    let _ = app.emit("skyduet://overlay-banner", &payload);
}

fn build_overlay_banner_payload(
    text: impl Into<String>,
    tone: &str,
    code: Option<&str>,
    params: Option<BTreeMap<String, String>>,
) -> OverlayBannerPayload {
    OverlayBannerPayload {
        text: text.into(),
        tone: tone.to_string(),
        code: code.map(|c| c.to_string()),
        params: params.filter(|p| !p.is_empty()),
    }
}

fn status_params<const N: usize>(pairs: [(&str, String); N]) -> Option<BTreeMap<String, String>> {
    if N == 0 {
        return None;
    }
    Some(pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
}

fn format_platform_error(err: PlatformError) -> String {
    match err {
        PlatformError::KeyOutput(inner) => inner,
        other => other.to_string(),
    }
}

fn focus_game_window_before_input(
    driver: &SafeKeyGuard<BoxedKeyDriver>,
    process_name: &str,
    logger: &AppLogger,
    context: &str,
) -> Result<(), String> {
    if let Err(err) = driver.focus_target_window(process_name) {
        let msg = format_platform_error(err);
        logger.warn(&format!(
            "{}: failed to focus target window '{}': {}",
            context, process_name, msg
        ));
        return Err(msg);
    }
    thread::sleep(Duration::from_millis(150));
    Ok(())
}

fn apply_sustain_to_profile(inst: &mut InstrumentProfile, supports_sustain: bool) {
    inst.supports_sustain = supports_sustain;
    if matches!(
        inst.archetype,
        InstrumentArchetype::Melody15KeyNonsustain | InstrumentArchetype::Melody15KeySustain
    ) {
        inst.archetype = if supports_sustain {
            InstrumentArchetype::Melody15KeySustain
        } else {
            InstrumentArchetype::Melody15KeyNonsustain
        };
    }
}

fn load_instrument_sustain_overrides(data_dir: &Path) -> BTreeMap<String, bool> {
    let path = data_dir.join(INSTRUMENT_OVERRIDES_FILENAME);
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<BTreeMap<String, bool>>(&raw).ok())
        .unwrap_or_default()
}

fn save_instrument_sustain_override(
    data_dir: &Path,
    instrument_id: &str,
    supports_sustain: bool,
    registry: &InstrumentRegistry,
) -> Result<(), String> {
    let trimmed_id = instrument_id.trim();
    let canonical_id = registry.canonical_id(trimmed_id).unwrap_or(trimmed_id);
    let mut overrides = load_instrument_sustain_overrides(data_dir);
    overrides.retain(|k, _| {
        let tk = k.trim();
        tk != canonical_id && registry.canonical_id(tk) != Some(canonical_id)
    });
    overrides.insert(canonical_id.to_string(), supports_sustain);
    let path = data_dir.join(INSTRUMENT_OVERRIDES_FILENAME);
    let json = serde_json::to_string_pretty(&overrides).map_err(|e| e.to_string())?;
    write_file_atomic(&path, json.as_bytes()).map_err(|e| e.to_string())
}

fn remove_instrument_sustain_override(
    data_dir: &Path,
    canonical_id: &str,
    registry: &InstrumentRegistry,
) -> Result<(), String> {
    let canonical_id = canonical_id.trim();
    let mut overrides = load_instrument_sustain_overrides(data_dir);
    let before_len = overrides.len();
    overrides.retain(|k, _| {
        let tk = k.trim();
        tk != canonical_id && registry.canonical_id(tk) != Some(canonical_id)
    });
    if overrides.len() == before_len {
        return Ok(());
    }
    let path = data_dir.join(INSTRUMENT_OVERRIDES_FILENAME);
    if overrides.is_empty() {
        if path.exists() {
            fs::remove_file(path).map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    let json = serde_json::to_string_pretty(&overrides).map_err(|e| e.to_string())?;
    write_file_atomic(&path, json.as_bytes()).map_err(|e| e.to_string())
}

fn builtin_default_sustain(instrument_id: &str) -> Option<bool> {
    InstrumentRegistry::load_embedded()
        .ok()
        .and_then(|embedded| {
            embedded
                .get(instrument_id)
                .map(|inst| inst.supports_sustain)
        })
}

fn sanitize_sample_dir_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("乐器 ID 不能为空".to_string());
    }
    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(name)), None) => {
            let s = name.to_string_lossy().to_string();
            if s.contains('/') || s.contains('\\') || s.contains("..") {
                Err(format!("非法的乐器 ID: {}", raw))
            } else {
                Ok(s)
            }
        }
        _ => Err(format!("非法的乐器 ID: {}", raw)),
    }
}

fn parse_wav_sample_rate(bytes: &[u8]) -> Option<u32> {
    if bytes.len() < 28 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    if &bytes[12..16] == b"fmt " {
        let sr = u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]);
        if sr > 0 {
            return Some(sr);
        }
    }
    let mut pos = 12usize;
    while pos + 8 <= bytes.len() {
        let chunk_id = &bytes[pos..pos + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let data_start = pos + 8;
        if chunk_id == b"fmt " && data_start + 8 <= bytes.len() {
            let sr = u32::from_le_bytes([
                bytes[data_start + 4],
                bytes[data_start + 5],
                bytes[data_start + 6],
                bytes[data_start + 7],
            ]);
            if sr > 0 {
                return Some(sr);
            }
        }
        let padded = chunk_size.saturating_add(chunk_size % 2);
        pos = data_start.saturating_add(padded);
    }
    None
}

fn load_instrument_sample_pack_from_dir(
    samples_root: &Path,
    instrument_id: &str,
) -> Result<Option<InstrumentSamplePackResponse>, String> {
    let safe_id = sanitize_sample_dir_id(instrument_id)?;
    let inst_dir = samples_root.join(&safe_id);
    if !inst_dir.is_dir() {
        return Ok(None);
    }

    let mut key_wavs_base64 = BTreeMap::new();
    let mut detected_sr: Option<u32> = None;

    for key_idx in 0u8..15u8 {
        let wav_path = inst_dir.join(format!("key_{:02}.wav", key_idx));
        if !wav_path.is_file() {
            continue;
        }
        let bytes = fs::read(&wav_path)
            .map_err(|e| format!("读取样本文件 {} 失败: {}", wav_path.display(), e))?;
        if detected_sr.is_none() {
            detected_sr = parse_wav_sample_rate(&bytes);
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        key_wavs_base64.insert(key_idx, b64);
    }

    if key_wavs_base64.is_empty() {
        return Ok(None);
    }

    // Read optional `manifest.json` acoustic profile for relative loudness restoration (NG-6:
    // missing/legacy manifest or missing acousticProfile smoothly falls back to 0 dB).
    let (key_gain_db, key_raw_peak_db, reference_peak_db) =
        fs::read_to_string(inst_dir.join("manifest.json"))
            .ok()
            .and_then(|raw| serde_json::from_str::<skyduet_platform::AutoSampleResult>(&raw).ok())
            .and_then(|manifest| manifest.acoustic_profile)
            .filter(|prof| prof.reference_peak_db.is_finite())
            .map(|prof| {
                let mut gains = BTreeMap::new();
                let mut raw_peaks = BTreeMap::new();
                for key in prof.keys {
                    if !key.raw_peak_db.is_finite() || !key_wavs_base64.contains_key(&key.key_index)
                    {
                        continue;
                    }
                    let delta = (key.raw_peak_db - prof.reference_peak_db).clamp(-12.0, 6.0);
                    let rounded_delta = (delta * 10.0).round() / 10.0;
                    gains.insert(key.key_index, rounded_delta);
                    raw_peaks.insert(key.key_index, key.raw_peak_db);
                }
                if gains.is_empty() {
                    (None, None, None)
                } else {
                    (Some(gains), Some(raw_peaks), Some(prof.reference_peak_db))
                }
            })
            .unwrap_or((None, None, None));

    Ok(Some(InstrumentSamplePackResponse {
        instrument_id: safe_id,
        sample_rate: detected_sr.unwrap_or(48_000),
        key_wavs_base64,
        key_gain_db,
        key_raw_peak_db,
        reference_peak_db,
    }))
}

fn log_warn_nonblocking(logger: &Arc<AppLogger>, message: impl Into<String>) {
    let logger = Arc::clone(logger);
    let msg = message.into();
    let _ = thread::Builder::new()
        .name("skyduet-log".to_string())
        .spawn(move || {
            logger.warn(&msg);
        });
}

fn resolve_app_data_dir(env_override: Option<OsString>, default_dir: PathBuf) -> PathBuf {
    if let Some(raw) = env_override {
        match raw.to_str() {
            Some(s) => {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return PathBuf::from(trimmed);
                }
            }
            None => {
                if !raw.is_empty() {
                    return PathBuf::from(raw);
                }
            }
        }
    }
    default_dir
}

#[derive(Debug, Clone)]
struct AudioSyncMatch {
    #[allow(dead_code)]
    hit: SyncTriggerHit,
    sample_rate: u32,
    chunk_end_instant: Instant,
    alignment_delta_ms: i64,
}

/// Computes the signed offset (in milliseconds) from the end of the scanned PCM window
/// (`chunk_end_instant`) to the desired timeline origin `t = 0`:
/// - Positive: timeline `t = 0` is still in the future -> delay before starting playback.
/// - Negative: timeline `t = 0` already passed -> skip/shift timeline forward by `-delta`.
fn compute_sync_alignment_delta_ms(
    hit: &SyncTriggerHit,
    window_samples: usize,
    sample_rate: u32,
) -> i64 {
    if sample_rate == 0 {
        return hit.clock_origin_ms;
    }
    let window_dur_ms = ((window_samples as f64) * 1000.0 / (sample_rate as f64)).round() as i64;
    hit.clock_origin_ms - window_dur_ms
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArmedSyncUnsupportedReason {
    UnpitchedPercussion,
    InvalidKeyOrPitch,
}

#[derive(Debug, Clone, PartialEq)]
enum ArmedSyncTarget {
    Ready {
        instrument_id: String,
        instrument_name_zh: String,
        key_idx: u8,
        target_midi: u8,
        target_freq_hz: f64,
    },
    UnsupportedAnchor {
        reason: ArmedSyncUnsupportedReason,
        instrument_name_zh: String,
        instrument_name_en: String,
    },
}

#[derive(Debug, Clone)]
struct AnchorTrackSummary {
    instrument_id: String,
    mode: MappingMode,
}

fn resolve_armed_sync_target(
    registry: &InstrumentRegistry,
    anchor_track: Option<&AnchorTrackSummary>,
    anchor_instrument_id: Option<&str>,
    anchor_first_key: Option<u8>,
    sync: &SyncConfig,
) -> ArmedSyncTarget {
    let explicit_id = anchor_instrument_id
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let resolved_id = explicit_id
        .or_else(|| anchor_track.map(|a| a.instrument_id.as_str()))
        .unwrap_or("piano_standard");

    let canonical_resolved = registry.canonical_id(resolved_id).unwrap_or(resolved_id);

    if let Some(anchor) = anchor_track {
        let canonical_anchor = registry
            .canonical_id(&anchor.instrument_id)
            .unwrap_or(&anchor.instrument_id);
        let same_track = explicit_id.is_none() || canonical_anchor == canonical_resolved;
        if same_track
            && matches!(
                anchor.mode,
                MappingMode::GmDrum8Key | MappingMode::MelodyToDrum8Key
            )
        {
            let (name_zh, name_en) = registry
                .get(resolved_id)
                .map(|i| (i.name_zh.clone(), i.name_en.clone()))
                .unwrap_or_else(|| (resolved_id.to_string(), resolved_id.to_string()));
            return ArmedSyncTarget::UnsupportedAnchor {
                reason: ArmedSyncUnsupportedReason::UnpitchedPercussion,
                instrument_name_zh: name_zh,
                instrument_name_en: name_en,
            };
        }
    }

    let Some(inst) = registry.get(resolved_id) else {
        return ArmedSyncTarget::UnsupportedAnchor {
            reason: ArmedSyncUnsupportedReason::InvalidKeyOrPitch,
            instrument_name_zh: resolved_id.to_string(),
            instrument_name_en: resolved_id.to_string(),
        };
    };

    if inst.archetype == InstrumentArchetype::Unpitched8KeyPercussion || inst.min_midi_c == 0 {
        return ArmedSyncTarget::UnsupportedAnchor {
            reason: ArmedSyncUnsupportedReason::UnpitchedPercussion,
            instrument_name_zh: inst.name_zh.clone(),
            instrument_name_en: inst.name_en.clone(),
        };
    }

    let key_idx = anchor_first_key.unwrap_or(0);
    let Some(target_midi) = resolve_instrument_key_midi(
        inst,
        key_idx,
        sync.detected_scene_key,
        sync.scene_octave_offset,
    ) else {
        return ArmedSyncTarget::UnsupportedAnchor {
            reason: ArmedSyncUnsupportedReason::InvalidKeyOrPitch,
            instrument_name_zh: inst.name_zh.clone(),
            instrument_name_en: inst.name_en.clone(),
        };
    };

    let target_freq_hz = midi_to_freq(target_midi);
    if !target_freq_hz.is_finite() || target_freq_hz <= 0.0 {
        return ArmedSyncTarget::UnsupportedAnchor {
            reason: ArmedSyncUnsupportedReason::InvalidKeyOrPitch,
            instrument_name_zh: inst.name_zh.clone(),
            instrument_name_en: inst.name_en.clone(),
        };
    }

    ArmedSyncTarget::Ready {
        instrument_id: inst.id.clone(),
        instrument_name_zh: inst.name_zh.clone(),
        key_idx,
        target_midi,
        target_freq_hz,
    }
}

/// Streaming audio-sync scanner that adapts `AudioSyncTrigger` dynamically to the real WASAPI
/// capture sample rate (44.1kHz / 48kHz / 96kHz / etc.) and maintains an overlap tail
/// across chunk boundaries so onsets straddling two chunks are never missed.
struct StreamingAudioSyncScanner {
    target_freq_hz: f64,
    anchor_time_ms: u64,
    user_offset_ms: i64,
    overlap_ms: u64,
    trigger: Option<AudioSyncTrigger>,
    overlap_tail: Vec<f32>,
    last_octave_mismatch: Option<OctaveMismatchHint>,
}

impl StreamingAudioSyncScanner {
    fn new(target_freq_hz: f64, anchor_time_ms: u64, user_offset_ms: i64) -> Self {
        let overlap_ms = if target_freq_hz < 65.0 {
            75
        } else if target_freq_hz < 110.0 {
            55
        } else {
            40
        };
        Self {
            target_freq_hz,
            anchor_time_ms,
            user_offset_ms,
            overlap_ms,
            trigger: None,
            overlap_tail: Vec::new(),
            last_octave_mismatch: None,
        }
    }

    fn last_octave_mismatch(&self) -> Option<&OctaveMismatchHint> {
        self.last_octave_mismatch.as_ref()
    }

    fn push_chunk(
        &mut self,
        chunk: &[f32],
        actual_sr: u32,
        chunk_end_instant: Instant,
    ) -> Option<AudioSyncMatch> {
        if actual_sr == 0 || chunk.is_empty() {
            return None;
        }
        if self.trigger.as_ref().map(|t| t.sample_rate) != Some(actual_sr) {
            self.trigger = Some(AudioSyncTrigger::new(
                self.target_freq_hz,
                self.anchor_time_ms,
                self.user_offset_ms,
                actual_sr,
            ));
            self.overlap_tail.clear();
        }

        let mut window = Vec::with_capacity(self.overlap_tail.len() + chunk.len());
        window.extend_from_slice(&self.overlap_tail);
        window.extend_from_slice(chunk);

        let hit_opt = self.trigger.as_ref().and_then(|t| t.scan_stream(&window));
        if hit_opt.is_none() {
            if let Some(hint) = self
                .trigger
                .as_ref()
                .and_then(|t| t.detect_octave_mismatch(&window))
            {
                let replace = self
                    .last_octave_mismatch
                    .as_ref()
                    .map(|cur| hint.snr_ratio > cur.snr_ratio)
                    .unwrap_or(true);
                if replace {
                    self.last_octave_mismatch = Some(hint);
                }
            }
        }

        let overlap_samples = ((actual_sr as usize) * (self.overlap_ms as usize)) / 1000;
        if overlap_samples == 0 {
            self.overlap_tail.clear();
        } else if window.len() > overlap_samples {
            self.overlap_tail.clear();
            self.overlap_tail
                .extend_from_slice(&window[window.len() - overlap_samples..]);
        } else {
            self.overlap_tail.clear();
            self.overlap_tail.extend_from_slice(&window);
        }

        hit_opt.map(|hit| {
            let alignment_delta_ms = compute_sync_alignment_delta_ms(&hit, window.len(), actual_sr);
            AudioSyncMatch {
                hit,
                sample_rate: actual_sr,
                chunk_end_instant,
                alignment_delta_ms,
            }
        })
    }
}

/// Shifts a scheduled action timeline backward by `skip_ms` when audio-sync alignment detects
/// that timeline `t = 0` already passed.
///
/// Guarantees:
/// - Notes with `KeyDown` at `>= skip_ms` are shifted cleanly to `time_ms - skip_ms`.
/// - Barely-late downbeats (`skip_ms - time_ms <= 60ms`) whose matching `KeyUp` still has
///   `>= 25ms` remaining are clamped to `t = 0` so chunk detection latency doesn't drop the
///   first beat.
/// - Earlier notes are dropped together with their matching `KeyUp` so zero orphan presses
///   or orphan releases are produced.
fn shift_actions_for_skip(actions: &[ScheduledAction], skip_ms: u64) -> Vec<ScheduledAction> {
    if skip_ms == 0 {
        return actions.to_vec();
    }
    const LATE_DOWNBEAT_GRACE_MS: u64 = 60;
    const MIN_REMAINING_HOLD_MS: u64 = 25;

    let mut out = Vec::with_capacity(actions.len());
    let mut emitted_downs: BTreeMap<u8, usize> = BTreeMap::new();

    for (idx, act) in actions.iter().enumerate() {
        if act.is_down {
            if act.time_ms >= skip_ms {
                let mut shifted = act.clone();
                shifted.time_ms -= skip_ms;
                out.push(shifted);
                *emitted_downs.entry(act.key_index).or_insert(0) += 1;
            } else if skip_ms - act.time_ms <= LATE_DOWNBEAT_GRACE_MS {
                let has_remaining_body = actions[idx + 1..]
                    .iter()
                    .find(|next| !next.is_down && next.key_index == act.key_index)
                    .is_some_and(|up| up.time_ms >= skip_ms.saturating_add(MIN_REMAINING_HOLD_MS));
                if has_remaining_body {
                    let mut clamped = act.clone();
                    clamped.time_ms = 0;
                    out.push(clamped);
                    *emitted_downs.entry(act.key_index).or_insert(0) += 1;
                }
            }
        } else if let Some(count) = emitted_downs.get_mut(&act.key_index) {
            if *count > 0 {
                *count -= 1;
                let mut shifted = act.clone();
                shifted.time_ms = act.time_ms.saturating_sub(skip_ms);
                out.push(shifted);
            }
        }
    }

    out.sort_by_key(|a| (a.time_ms, a.is_down, a.key_index));
    out
}

/// Interruptibly waits until `deadline` in short `<= 10ms` slices, returning `false`
/// immediately if `stop_flag` is set.
fn wait_interruptible_until(deadline: Instant, stop_flag: &AtomicBool) -> bool {
    const SLICE: Duration = Duration::from_millis(10);
    while !stop_flag.load(Ordering::Acquire) {
        let now = Instant::now();
        if now >= deadline {
            return true;
        }
        let remaining = deadline - now;
        thread::sleep(remaining.min(SLICE));
    }
    false
}

#[derive(Clone)]
pub struct SharedAppState {
    pub registry: Arc<Mutex<InstrumentRegistry>>,
    pub settings: Arc<Mutex<AppSettings>>,
    pub active_project: Arc<Mutex<Option<SkyDuetProject>>>,
    pub active_analysis: Arc<Mutex<Option<ProjectAnalysisResponse>>>,
    pub active_project_id: Arc<Mutex<Option<String>>>,
    pub playback_state: Arc<Mutex<PlaybackState>>,
    pub live_active_keys: Arc<Mutex<BTreeSet<u8>>>,
    pub live_progress_ms: Arc<Mutex<u64>>,
    pub live_total_ms: Arc<Mutex<u64>>,
    pub live_track_name: Arc<Mutex<String>>,
    pub live_instrument_name: Arc<Mutex<String>>,
    pub live_speed: Arc<Mutex<f64>>,
    live_status: Arc<Mutex<LiveStatusState>>,
    pub stop_flag: Arc<AtomicBool>,
    pub active_run_stop: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    pub playback_run_id: Arc<AtomicU64>,
    pub pause_flag: Arc<AtomicBool>,
    pub app_shutting_down: Arc<AtomicBool>,
    pub update_launching: Arc<AtomicBool>,
    pub sampler_running: Arc<AtomicBool>,
    pub sampler_cancel_flag: Arc<AtomicBool>,
    pub calibration_cancel_flag: Arc<AtomicBool>,
    pub update_cancel: Arc<AtomicBool>,
    pub update_running: Arc<AtomicBool>,
    pub file_dialog_open: Arc<AtomicBool>,
    pub hotkey_guard: Arc<Mutex<HotkeyGuardState>>,
    pub hotkey_statuses: Arc<Mutex<Vec<HotkeyRegistrationStatus>>>,
    pub hotkey_shutdown: Arc<AtomicBool>,
    pub overlay_window_lock: Arc<Mutex<()>>,
    pub config_write_lock: Arc<Mutex<()>>,
    pub inventory_export_lock: Arc<Mutex<()>>,
    pub data_dir: PathBuf,
    pub logger: Arc<AppLogger>,
    pub project_store: Arc<ProjectStore>,
    pub drum_profile_store: Arc<DrumProfileStore>,
    pub realm_spot_store: Arc<RealmSpotStore>,
    pub instrument_icon_store: Arc<InstrumentIconStore>,
}

impl SharedAppState {
    pub fn new(data_dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&data_dir);
        let logger = Arc::new(AppLogger::new(&data_dir));
        let project_store = Arc::new(ProjectStore::new(&data_dir));
        let drum_profile_store = Arc::new(DrumProfileStore::new(&data_dir));
        let realm_spot_store = Arc::new(RealmSpotStore::new(&data_dir));
        let instrument_icon_store = Arc::new(InstrumentIconStore::new(&data_dir));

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
                let mut had_legacy_or_builtin = false;
                let mut seen_custom_ids: std::collections::HashSet<String> =
                    std::collections::HashSet::new();
                let mut clean_customs = Vec::new();
                for mut inst in list {
                    let trimmed_id = inst.id.trim().to_string();
                    let normalized_lower = trimmed_id.to_ascii_lowercase();
                    if trimmed_id.is_empty()
                        || registry.is_builtin(&trimmed_id)
                        || registry.is_builtin(&normalized_lower)
                        || !seen_custom_ids.insert(normalized_lower)
                    {
                        had_legacy_or_builtin = true;
                        continue;
                    }
                    if inst.id != trimmed_id {
                        inst.id = trimmed_id;
                        had_legacy_or_builtin = true;
                    }
                    clean_customs.push(inst.clone());
                    registry.register_custom(inst);
                }
                if had_legacy_or_builtin {
                    if let Ok(json) = serde_json::to_string_pretty(&clean_customs) {
                        let _ = write_file_atomic(&custom_inst_path, json.as_bytes());
                    }
                    logger.info(&format!(
                        "Sanitized custom_instruments.json: stripped built-in/legacy snapshots, kept {} custom instrument(s)",
                        clean_customs.len()
                    ));
                }
            }
        }
        let sustain_overrides = load_instrument_sustain_overrides(&data_dir);
        // Apply legacy alias entries first so canonical IDs always take precedence on startup.
        for (inst_id, supports_sustain) in &sustain_overrides {
            let trimmed = inst_id.trim();
            if InstrumentRegistry::legacy_alias(trimmed).is_some() {
                if let Some(mut inst) = registry.get(trimmed).cloned() {
                    apply_sustain_to_profile(&mut inst, *supports_sustain);
                    registry.register_custom(inst);
                }
            }
        }
        for (inst_id, supports_sustain) in &sustain_overrides {
            let trimmed = inst_id.trim();
            if InstrumentRegistry::legacy_alias(trimmed).is_none() {
                if let Some(mut inst) = registry.get(trimmed).cloned() {
                    apply_sustain_to_profile(&mut inst, *supports_sustain);
                    registry.register_custom(inst);
                }
            }
        }

        let initial_hotkey_statuses: Vec<HotkeyRegistrationStatus> = default_global_shortcuts()
            .into_iter()
            .map(|(label, _, action)| HotkeyRegistrationStatus {
                action: action.to_string(),
                shortcut: label.to_string(),
                native_registered: false,
                fallback_active: cfg!(target_os = "windows"),
            })
            .collect();

        logger.info(&format!(
            "SharedAppState initialized (data_dir={}, instruments={})",
            data_dir.display(),
            registry.len()
        ));

        Self {
            registry: Arc::new(Mutex::new(registry)),
            settings: Arc::new(Mutex::new(settings)),
            active_project: Arc::new(Mutex::new(None)),
            active_analysis: Arc::new(Mutex::new(None)),
            active_project_id: Arc::new(Mutex::new(None)),
            playback_state: Arc::new(Mutex::new(PlaybackState::Idle)),
            live_active_keys: Arc::new(Mutex::new(BTreeSet::new())),
            live_progress_ms: Arc::new(Mutex::new(0)),
            live_total_ms: Arc::new(Mutex::new(0)),
            live_track_name: Arc::new(Mutex::new(String::new())),
            live_instrument_name: Arc::new(Mutex::new(String::new())),
            live_speed: Arc::new(Mutex::new(1.0)),
            live_status: Arc::new(Mutex::new(LiveStatusState::idle())),
            stop_flag: Arc::new(AtomicBool::new(false)),
            active_run_stop: Arc::new(Mutex::new(None)),
            playback_run_id: Arc::new(AtomicU64::new(0)),
            pause_flag: Arc::new(AtomicBool::new(false)),
            app_shutting_down: Arc::new(AtomicBool::new(false)),
            update_launching: Arc::new(AtomicBool::new(false)),
            sampler_running: Arc::new(AtomicBool::new(false)),
            sampler_cancel_flag: Arc::new(AtomicBool::new(false)),
            calibration_cancel_flag: Arc::new(AtomicBool::new(false)),
            update_cancel: Arc::new(AtomicBool::new(false)),
            update_running: Arc::new(AtomicBool::new(false)),
            file_dialog_open: Arc::new(AtomicBool::new(false)),
            hotkey_guard: Arc::new(Mutex::new(HotkeyGuardState::new())),
            hotkey_statuses: Arc::new(Mutex::new(initial_hotkey_statuses)),
            hotkey_shutdown: Arc::new(AtomicBool::new(false)),
            overlay_window_lock: Arc::new(Mutex::new(())),
            config_write_lock: Arc::new(Mutex::new(())),
            inventory_export_lock: Arc::new(Mutex::new(())),
            data_dir,
            logger,
            project_store,
            drum_profile_store,
            realm_spot_store,
            instrument_icon_store,
        }
    }

    fn samples_dir(&self) -> PathBuf {
        self.data_dir.join("user_samples")
    }

    fn is_runtime_blocked_for_shutdown(&self) -> bool {
        self.app_shutting_down.load(Ordering::SeqCst)
            || self.update_launching.load(Ordering::SeqCst)
    }

    fn begin_new_playback_run(&self) -> Result<(u64, Arc<AtomicBool>), String> {
        if self.is_runtime_blocked_for_shutdown() {
            return Err("应用正在退出或更新，已拒绝启动演奏任务".to_string());
        }
        let new_stop = Arc::new(AtomicBool::new(false));
        let (run_id, prev_stop) = {
            let mut guard = self
                .active_run_stop
                .lock()
                .map_err(|_| "演奏状态锁异常，无法启动新任务".to_string())?;
            if self.is_runtime_blocked_for_shutdown() {
                return Err("应用正在退出或更新，已拒绝启动演奏任务".to_string());
            }
            let next_id = self
                .playback_run_id
                .fetch_add(1, Ordering::SeqCst)
                .wrapping_add(1);
            let prev = guard.replace(Arc::clone(&new_stop));
            self.stop_flag.store(false, Ordering::SeqCst);
            self.pause_flag.store(false, Ordering::SeqCst);
            (next_id, prev)
        };
        if let Some(prev) = prev_stop {
            prev.store(true, Ordering::SeqCst);
        }
        if self.is_runtime_blocked_for_shutdown() {
            new_stop.store(true, Ordering::SeqCst);
            self.stop_flag.store(true, Ordering::SeqCst);
            return Err("应用正在退出或更新，已拒绝启动演奏任务".to_string());
        }
        Ok((run_id, new_stop))
    }

    fn is_playback_run_current(&self, run_id: u64) -> bool {
        self.playback_run_id.load(Ordering::SeqCst) == run_id
    }

    fn set_live_status(
        &self,
        status_message: impl Into<String>,
        status_code: &str,
        params: Option<BTreeMap<String, String>>,
    ) {
        if let Ok(mut live) = self.live_status.lock() {
            live.message = status_message.into();
            live.code = Some(status_code.to_string());
            live.params = params.filter(|p| !p.is_empty());
        }
    }

    fn live_status_snapshot(&self) -> (String, Option<String>, Option<BTreeMap<String, String>>) {
        self.live_status
            .lock()
            .map(|g| (g.message.clone(), g.code.clone(), g.params.clone()))
            .unwrap_or_default()
    }

    fn finish_playback_run_if_current(
        &self,
        run_id: u64,
        status_message: &str,
        status_code: &str,
        params: Option<BTreeMap<String, String>>,
    ) -> bool {
        if self.playback_run_id.load(Ordering::SeqCst) != run_id {
            return false;
        }
        let Ok(mut active_stop) = self.active_run_stop.lock() else {
            return false;
        };
        if self.playback_run_id.load(Ordering::SeqCst) != run_id {
            return false;
        }
        *active_stop = None;
        if let Ok(mut st) = self.playback_state.lock() {
            *st = PlaybackState::Idle;
        }
        if let Ok(mut keys) = self.live_active_keys.lock() {
            keys.clear();
        }
        self.set_live_status(status_message, status_code, params);
        true
    }

    fn trigger_emergency_stop(&self, reason: &str) {
        let active_token = self
            .active_run_stop
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().cloned());
        if let Some(token) = active_token {
            token.store(true, Ordering::SeqCst);
        }
        self.stop_flag.store(true, Ordering::SeqCst);
        self.pause_flag.store(false, Ordering::SeqCst);
        self.sampler_cancel_flag.store(true, Ordering::SeqCst);
        self.calibration_cancel_flag.store(true, Ordering::SeqCst);
        if let Ok(mut st) = self.playback_state.lock() {
            *st = PlaybackState::Idle;
        }
        if let Ok(mut keys) = self.live_active_keys.lock() {
            keys.clear();
        }
        self.set_live_status("已急停并释放全部按键", "emergency_stopped", None);
        log_warn_nonblocking(&self.logger, reason);
    }

    fn quiesce_runtime_for_update_launch(&self, reason: &str) {
        self.sampler_cancel_flag.store(true, Ordering::SeqCst);
        self.calibration_cancel_flag.store(true, Ordering::SeqCst);
        self.trigger_emergency_stop(reason);
    }

    fn mark_shutting_down(&self, reason: &str) {
        self.app_shutting_down.store(true, Ordering::SeqCst);
        self.hotkey_shutdown.store(true, Ordering::SeqCst);
        self.update_cancel.store(true, Ordering::SeqCst);
        self.sampler_cancel_flag.store(true, Ordering::SeqCst);
        self.calibration_cancel_flag.store(true, Ordering::SeqCst);
        self.trigger_emergency_stop(reason);
    }

    fn try_acquire_sampler(&self) -> Result<AtomicFlagGuard, String> {
        if self.is_runtime_blocked_for_shutdown() {
            return Err("应用正在退出或更新，已取消自动采音".to_string());
        }
        if self
            .sampler_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("已有自动采音任务正在进行中，请等待完成或按 F10 急停".to_string());
        }
        let guard = AtomicFlagGuard(Arc::clone(&self.sampler_running));
        self.sampler_cancel_flag.store(false, Ordering::SeqCst);
        if self.is_runtime_blocked_for_shutdown() {
            self.sampler_cancel_flag.store(true, Ordering::SeqCst);
            drop(guard);
            return Err("应用正在退出或更新，已取消自动采音".to_string());
        }
        Ok(guard)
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
pub struct RenameProjectResponse {
    pub projects: Vec<SavedProjectMeta>,
    pub active_analysis: Option<ProjectAnalysisResponse>,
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

fn register_custom_instrument_in_state(
    state: &SharedAppState,
    mut profile: InstrumentProfile,
) -> Result<Vec<InstrumentProfile>, String> {
    let trimmed_id = profile.id.trim().to_string();
    if trimmed_id.is_empty() {
        return Err("自定义乐器 ID 不能为空".to_string());
    }
    if profile.min_midi_c > profile.max_midi_c {
        return Err(format!(
            "自定义乐器音域无效：最低音 minMidiC ({}) 不能高于最高音 maxMidiC ({})",
            profile.min_midi_c, profile.max_midi_c
        ));
    }
    if profile.max_midi_c > 127 {
        return Err(format!(
            "自定义乐器音域无效：最高音 maxMidiC ({}) 超出 MIDI 有效范围 (0..=127)",
            profile.max_midi_c
        ));
    }
    if let Some(ref pitches) = profile.custom_pitches_c {
        if pitches.iter().any(|&p| p > 127) {
            return Err("自定义乐器音高数组包含超出 MIDI 有效范围 (0..=127) 的值".to_string());
        }
    }
    profile.id = trimmed_id.clone();
    let normalized_lower = trimmed_id.to_ascii_lowercase();

    // Serialize config file read-modify-write under config_write_lock (fixed lock order:
    // config_write_lock -> registry; never hold registry across disk I/O).
    let all = {
        let _write_guard = state.config_write_lock.lock().map_err(|e| e.to_string())?;
        let custom_only = {
            let reg = state.registry.lock().map_err(|e| e.to_string())?;
            if reg.is_builtin(&trimmed_id) || reg.is_builtin(&normalized_lower) {
                return Err(format!(
                    "不允许使用内置乐器或历史别名 ID '{}' 注册自定义乐器",
                    trimmed_id
                ));
            }
            let mut staged = reg.clone();
            staged.register_custom(profile.clone());
            staged.list_custom_only()
        };

        let custom_path = state.data_dir.join("custom_instruments.json");
        let json = serde_json::to_string_pretty(&custom_only)
            .map_err(|e| format!("序列化自定义乐器配置失败: {}", e))?;
        write_file_atomic(&custom_path, json.as_bytes())
            .map_err(|e| format!("写入 custom_instruments.json 失败: {}", e))?;

        let mut reg = state.registry.lock().map_err(|e| e.to_string())?;
        reg.register_custom(profile);
        reg.list().into_iter().cloned().collect::<Vec<_>>()
    };

    state
        .logger
        .info(&format!("Registered custom instrument: {}", trimmed_id));
    export_inventory_best_effort(state, "register_custom_instrument");
    Ok(all)
}

#[tauri::command]
async fn register_custom_instrument(
    app: AppHandle,
    profile: InstrumentProfile,
    state: State<'_, SharedAppState>,
) -> Result<Vec<InstrumentProfile>, String> {
    let st = state.inner().clone();
    let all = tauri::async_runtime::spawn_blocking(move || {
        register_custom_instrument_in_state(&st, profile)
    })
    .await
    .map_err(|e| format!("注册自定义乐器任务异常: {}", e))??;
    let _ = app.emit("skyduet://instruments-updated", ());
    Ok(all)
}

fn update_instrument_sustain_in_state(
    state: &SharedAppState,
    instrument_id: &str,
    supports_sustain: bool,
) -> Result<Vec<InstrumentProfile>, String> {
    let (resolved_id, reverted_to_default, all) = {
        // Serialize override/custom config disk updates (fixed lock order: config_write_lock -> registry;
        // registry is released before any disk I/O).
        let _write_guard = state.config_write_lock.lock().map_err(|e| e.to_string())?;
        let (resolved_id, is_builtin, updated_profile, custom_only, staged_reg) = {
            let reg = state.registry.lock().map_err(|e| e.to_string())?;
            let mut inst = reg
                .get(instrument_id)
                .cloned()
                .ok_or_else(|| format!("未找到乐器: {}", instrument_id))?;
            let resolved_id = inst.id.clone();
            let is_builtin = reg.is_builtin(&resolved_id);
            apply_sustain_to_profile(&mut inst, supports_sustain);
            let mut staged = reg.clone();
            staged.register_custom(inst.clone());
            let custom_only = staged.list_custom_only();
            (resolved_id, is_builtin, inst, custom_only, staged)
        };

        let reverted_to_default =
            is_builtin && builtin_default_sustain(&resolved_id) == Some(supports_sustain);

        if reverted_to_default {
            remove_instrument_sustain_override(&state.data_dir, &resolved_id, &staged_reg)?;
        } else {
            save_instrument_sustain_override(
                &state.data_dir,
                &resolved_id,
                supports_sustain,
                &staged_reg,
            )?;
            if !is_builtin {
                let custom_path = state.data_dir.join("custom_instruments.json");
                let json = serde_json::to_string_pretty(&custom_only)
                    .map_err(|e| format!("序列化自定义乐器配置失败: {}", e))?;
                write_file_atomic(&custom_path, json.as_bytes())
                    .map_err(|e| format!("写入 custom_instruments.json 失败: {}", e))?;
            }
        }

        let mut reg = state.registry.lock().map_err(|e| e.to_string())?;
        reg.register_custom(updated_profile);
        let all = reg.list().into_iter().cloned().collect::<Vec<_>>();
        (resolved_id, reverted_to_default, all)
    };

    if reverted_to_default {
        state.logger.info(&format!(
            "Cleared instrument sustain override (reverted to built-in default): {} -> {}",
            resolved_id, supports_sustain
        ));
    } else {
        state.logger.info(&format!(
            "Updated instrument sustain override: {} -> {}",
            resolved_id, supports_sustain
        ));
    }
    export_inventory_best_effort(state, "update_instrument_sustain");
    Ok(all)
}

#[tauri::command]
async fn update_instrument_sustain(
    app: AppHandle,
    state: State<'_, SharedAppState>,
    instrument_id: String,
    supports_sustain: bool,
) -> Result<Vec<InstrumentProfile>, String> {
    let st = state.inner().clone();
    let all = tauri::async_runtime::spawn_blocking(move || {
        update_instrument_sustain_in_state(&st, &instrument_id, supports_sustain)
    })
    .await
    .map_err(|e| format!("更新乐器延音属性任务异常: {}", e))??;
    let _ = app.emit("skyduet://instruments-updated", ());
    Ok(all)
}

#[tauri::command]
async fn load_instrument_sample_pack(
    state: State<'_, SharedAppState>,
    instrument_id: String,
) -> Result<Option<InstrumentSamplePackResponse>, String> {
    let samples_dir = state.samples_dir();
    tauri::async_runtime::spawn_blocking(move || {
        load_instrument_sample_pack_from_dir(&samples_dir, &instrument_id)
    })
    .await
    .map_err(|e| format!("读取乐器采样包任务异常: {}", e))?
}

fn decode_icon_base64(data_base64: &str) -> Result<Vec<u8>, String> {
    let trimmed = data_base64.trim();
    let payload = if trimmed.starts_with("data:") {
        let Some(marker_idx) = trimmed.find(";base64,") else {
            return Err("无效的 Data URL：缺少 ;base64, 标记".to_string());
        };
        &trimmed[marker_idx + 8..]
    } else {
        trimmed
    };
    let compact: String = payload
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    base64::engine::general_purpose::STANDARD
        .decode(compact)
        .map_err(|e| format!("图标 base64 解码失败: {}", e))
}

#[tauri::command]
async fn list_custom_instrument_icons(
    state: State<'_, SharedAppState>,
) -> Result<BTreeMap<String, String>, String> {
    let store = Arc::clone(&state.instrument_icon_store);
    tauri::async_runtime::spawn_blocking(move || store.list_icon_data_urls())
        .await
        .map_err(|e| format!("读取自定义图标列表任务异常: {}", e))?
}

#[tauri::command]
async fn save_custom_instrument_icon(
    app: AppHandle,
    state: State<'_, SharedAppState>,
    instrument_id: String,
    file_name: String,
    data_base64: String,
) -> Result<String, String> {
    let store = Arc::clone(&state.instrument_icon_store);
    let logger = Arc::clone(&state.logger);
    tauri::async_runtime::spawn_blocking(move || {
        let ext = Path::new(&file_name)
            .extension()
            .and_then(|e| e.to_str())
            .filter(|e| !e.trim().is_empty())
            .ok_or_else(|| format!("图标文件名 '{}' 缺少有效扩展名", file_name))?;
        let bytes = decode_icon_base64(&data_base64)?;
        let data_url = store.save_icon(&instrument_id, ext, &bytes)?;
        logger.info(&format!(
            "Saved custom instrument icon for '{}' ({}, {} bytes)",
            instrument_id,
            ext.to_ascii_lowercase(),
            bytes.len()
        ));
        let _ = app.emit("skyduet://instrument-icons-updated", &instrument_id);
        Ok(data_url)
    })
    .await
    .map_err(|e| format!("保存自定义图标任务异常: {}", e))?
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PickedIconFile {
    pub file_name: String,
    pub data_url: String,
}

const MAX_SCORE_IMPORT_BYTES: usize = 16 * 1024 * 1024;
const ALLOWED_SCORE_EXTS: [&str; 5] = ["mid", "midi", "json", "txt", "skyduet"];
const ALLOWED_ICON_DIALOG_EXTS: [&str; 5] = ["png", "webp", "jpg", "jpeg", "svg"];

struct FileDialogGuard {
    flag: Arc<AtomicBool>,
}

impl Drop for FileDialogGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

fn try_acquire_file_dialog(state: &SharedAppState, zh: bool) -> Result<FileDialogGuard, String> {
    if state.is_runtime_blocked_for_shutdown() {
        return Err(if zh {
            "应用正在退出或更新，无法打开文件选择窗口".to_string()
        } else {
            "SkyDuet is shutting down or updating; cannot open a file dialog.".to_string()
        });
    }
    let guard = state
        .file_dialog_open
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .map(|_| FileDialogGuard {
            flag: Arc::clone(&state.file_dialog_open),
        })
        .map_err(|_| {
            if zh {
                "已有文件选择窗口正在打开，请先完成或关闭当前对话框".to_string()
            } else {
                "A file dialog is already open. Please finish or close it first.".to_string()
            }
        })?;
    if state.is_runtime_blocked_for_shutdown() {
        drop(guard);
        return Err(if zh {
            "应用正在退出或更新，无法打开文件选择窗口".to_string()
        } else {
            "SkyDuet is shutting down or updating; cannot open a file dialog.".to_string()
        });
    }
    Ok(guard)
}

#[cfg(windows)]
fn system_ui_is_zh() -> bool {
    extern "system" {
        fn GetUserDefaultUILanguage() -> u16;
    }
    // Win32 PRIMARYLANGID(langid) == LANG_CHINESE (0x04)
    let lang_id = unsafe { GetUserDefaultUILanguage() };
    (lang_id & 0x03ff) == 0x04
}

#[cfg(not(windows))]
fn system_ui_is_zh() -> bool {
    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim().to_ascii_lowercase();
            if !trimmed.is_empty() {
                return trimmed.starts_with("zh");
            }
        }
    }
    false
}

fn is_zh_dialog_locale(state: &SharedAppState) -> bool {
    let locale = state
        .settings
        .lock()
        .map(|cfg| cfg.locale)
        .unwrap_or(LocaleMode::System);
    match locale {
        LocaleMode::ZhCn => true,
        LocaleMode::EnUs => false,
        LocaleMode::System => system_ui_is_zh(),
    }
}

fn build_native_file_dialog(
    app: &AppHandle,
    title: &str,
    filter_name: &str,
    extensions: &[&str],
) -> rfd::AsyncFileDialog {
    let dialog = rfd::AsyncFileDialog::new()
        .set_title(title)
        .add_filter(filter_name, extensions);
    if let Some(main_win) = app.get_webview_window("main") {
        dialog.set_parent(&main_win)
    } else {
        dialog
    }
}

fn import_score_bytes_for_filename(filename: &str, bytes: &[u8]) -> Result<SkyDuetProject, String> {
    if bytes.is_empty() {
        return Err("曲谱或工程文件内容为空".to_string());
    }
    if bytes.len() > MAX_SCORE_IMPORT_BYTES {
        return Err(format!(
            "曲谱或工程文件超出 16 MB 限制（当前 {} 字节）",
            bytes.len()
        ));
    }

    let lower = filename.to_lowercase();
    let title = filename
        .rsplit_once('.')
        .map(|(stem, _)| stem)
        .unwrap_or(filename);

    let mut project = if lower.ends_with(".skyduet") {
        let raw = std::str::from_utf8(bytes)
            .map_err(|e| format!("invalid .skyduet UTF-8 encoding: {}", e))?;
        parse_and_validate_skyduet_json(raw)?
    } else if lower.ends_with(".json") || lower.ends_with(".txt") {
        SkyJsonImporter
            .import_bytes(title, bytes)
            .map_err(|e| e.to_string())?
    } else {
        MidiImporter
            .import_bytes(title, bytes)
            .map_err(|e| e.to_string())?
    };

    if project.meta.source_type == "midi" {
        let key_info = find_optimal_major_key(&project.tracks);
        project.tuning.target_key = key_info.best_key;
    }

    Ok(project)
}

fn read_and_import_score_path(path: &Path) -> Result<(String, SkyDuetProject), String> {
    let filename = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.trim().is_empty())
        .ok_or_else(|| "无法识别所选文件名".to_string())?
        .to_string();
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.trim().to_ascii_lowercase())
        .filter(|e| !e.is_empty())
        .ok_or_else(|| format!("文件 '{}' 缺少有效扩展名", filename))?;
    if !ALLOWED_SCORE_EXTS.contains(&ext.as_str()) {
        return Err(format!(
            "不支持的文件格式 '.{}': 仅支持 .mid / .midi / .json / .txt / .skyduet",
            ext
        ));
    }

    let meta = fs::metadata(path).map_err(|e| format!("读取文件信息失败: {}", e))?;
    if !meta.is_file() {
        return Err("所选路径不是有效文件".to_string());
    }
    if meta.len() == 0 {
        return Err("曲谱或工程文件内容为空".to_string());
    }
    if meta.len() > MAX_SCORE_IMPORT_BYTES as u64 {
        return Err(format!(
            "曲谱或工程文件超出 16 MB 限制（当前 {} 字节）",
            meta.len()
        ));
    }

    let mut bytes = Vec::new();
    {
        use std::io::Read;
        let file = fs::File::open(path).map_err(|e| format!("读取文件失败: {}", e))?;
        file.take((MAX_SCORE_IMPORT_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("读取文件失败: {}", e))?;
    }
    let project = import_score_bytes_for_filename(&filename, &bytes)?;
    Ok((filename, project))
}

#[tauri::command]
async fn pick_and_save_custom_instrument_icon(
    app: AppHandle,
    state: State<'_, SharedAppState>,
    instrument_id: String,
) -> Result<Option<String>, String> {
    InstrumentIconStore::validate_id(&instrument_id)?;
    let zh = is_zh_dialog_locale(state.inner());
    let _dialog_guard = try_acquire_file_dialog(state.inner(), zh)?;
    let title = if zh {
        "选择乐器自定义图标"
    } else {
        "Choose Custom Instrument Icon"
    };
    let filter_name = if zh {
        "图标图片 (PNG / WebP / JPG / SVG)"
    } else {
        "Icon Images (PNG / WebP / JPG / SVG)"
    };
    let Some(handle) =
        build_native_file_dialog(&app, title, filter_name, &ALLOWED_ICON_DIALOG_EXTS)
            .pick_file()
            .await
    else {
        return Ok(None);
    };

    let path = handle.path().to_path_buf();
    let store = Arc::clone(&state.instrument_icon_store);
    let logger = Arc::clone(&state.logger);
    tauri::async_runtime::spawn_blocking(move || {
        let validated = InstrumentIconStore::read_validated_icon_file(&path)?;
        let data_url = store.save_icon(&instrument_id, &validated.ext, &validated.bytes)?;
        logger.info(&format!(
            "Saved custom instrument icon for '{}' via native dialog ({}, {} bytes)",
            instrument_id,
            validated.ext,
            validated.bytes.len()
        ));
        let _ = app.emit("skyduet://instrument-icons-updated", &instrument_id);
        Ok(Some(data_url))
    })
    .await
    .map_err(|e| format!("选择并保存自定义图标任务异常: {}", e))?
}

#[tauri::command]
async fn pick_custom_instrument_icon_file(
    app: AppHandle,
    state: State<'_, SharedAppState>,
) -> Result<Option<PickedIconFile>, String> {
    let zh = is_zh_dialog_locale(state.inner());
    let _dialog_guard = try_acquire_file_dialog(state.inner(), zh)?;
    let title = if zh {
        "选择乐器自定义图标"
    } else {
        "Choose Custom Instrument Icon"
    };
    let filter_name = if zh {
        "图标图片 (PNG / WebP / JPG / SVG)"
    } else {
        "Icon Images (PNG / WebP / JPG / SVG)"
    };
    let Some(handle) =
        build_native_file_dialog(&app, title, filter_name, &ALLOWED_ICON_DIALOG_EXTS)
            .pick_file()
            .await
    else {
        return Ok(None);
    };

    let path = handle.path().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        let validated = InstrumentIconStore::read_validated_icon_file(&path)?;
        Ok(Some(PickedIconFile {
            file_name: validated.file_name,
            data_url: validated.data_url,
        }))
    })
    .await
    .map_err(|e| format!("选择自定义图标任务异常: {}", e))?
}

#[tauri::command]
async fn delete_custom_instrument_icon(
    app: AppHandle,
    state: State<'_, SharedAppState>,
    instrument_id: String,
) -> Result<(), String> {
    let store = Arc::clone(&state.instrument_icon_store);
    let logger = Arc::clone(&state.logger);
    tauri::async_runtime::spawn_blocking(move || {
        store.remove_icon(&instrument_id)?;
        logger.info(&format!(
            "Deleted custom instrument icon for '{}'",
            instrument_id
        ));
        let _ = app.emit("skyduet://instrument-icons-updated", &instrument_id);
        Ok(())
    })
    .await
    .map_err(|e| format!("删除自定义图标任务异常: {}", e))?
}

#[tauri::command]
async fn list_sampled_instruments(state: State<'_, SharedAppState>) -> Result<Vec<String>, String> {
    let dir = state.samples_dir();
    tauri::async_runtime::spawn_blocking(move || {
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
    })
    .await
    .map_err(|e| format!("扫描已采音乐器目录任务异常: {}", e))?
}

#[tauri::command]
async fn read_sample_wav_base64(
    instrument_id: String,
    key_index: u8,
    state: State<'_, SharedAppState>,
) -> Result<Option<String>, String> {
    let samples_dir = state.samples_dir();
    tauri::async_runtime::spawn_blocking(move || {
        let safe_id = sanitize_sample_dir_id(&instrument_id)?;
        let file = samples_dir
            .join(&safe_id)
            .join(format!("key_{:02}.wav", key_index));
        if !file.exists() {
            return Ok(None);
        }
        let bytes = fs::read(file).map_err(|e| e.to_string())?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        Ok(Some(b64))
    })
    .await
    .map_err(|e| format!("读取采音 WAV 文件任务异常: {}", e))?
}

#[tauri::command]
fn get_settings(state: State<'_, SharedAppState>) -> Result<AppSettings, String> {
    let s = state.settings.lock().map_err(|e| e.to_string())?;
    Ok(s.clone())
}

fn save_settings_in_state(
    state: &SharedAppState,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    let path = state.data_dir.join("settings.json");
    let json = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;

    // Serialize settings.json persistence and in-memory commit under config_write_lock
    // (fixed lock order: config_write_lock -> settings; never hold settings across disk I/O).
    {
        let _write_guard = state.config_write_lock.lock().map_err(|e| e.to_string())?;
        write_file_atomic(&path, json.as_bytes()).map_err(|e| e.to_string())?;
        let mut guard = state.settings.lock().map_err(|e| e.to_string())?;
        *guard = settings.clone();
    }
    state.logger.info("Saved user settings");
    Ok(settings)
}

fn update_settings_in_state<F>(state: &SharedAppState, mutate: F) -> Result<AppSettings, String>
where
    F: FnOnce(&mut AppSettings),
{
    let path = state.data_dir.join("settings.json");

    // Serialize read-mutate-write-commit under config_write_lock
    // (fixed lock order: config_write_lock -> settings; never hold settings across disk I/O).
    let next = {
        let _write_guard = state.config_write_lock.lock().map_err(|e| e.to_string())?;
        let mut next = state.settings.lock().map_err(|e| e.to_string())?.clone();
        mutate(&mut next);
        let json = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
        write_file_atomic(&path, json.as_bytes()).map_err(|e| e.to_string())?;
        let mut guard = state.settings.lock().map_err(|e| e.to_string())?;
        *guard = next.clone();
        next
    };
    state.logger.info("Updated user settings");
    Ok(next)
}

#[tauri::command]
async fn save_settings(
    app: AppHandle,
    settings: AppSettings,
    state: State<'_, SharedAppState>,
) -> Result<AppSettings, String> {
    let st = state.inner().clone();
    let saved = tauri::async_runtime::spawn_blocking(move || save_settings_in_state(&st, settings))
        .await
        .map_err(|e| format!("保存用户配置任务异常: {}", e))??;
    let _ = app.emit("skyduet://settings-updated", &saved);
    Ok(saved)
}

#[tauri::command]
async fn list_audio_devices() -> Result<Vec<AudioDeviceInfo>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let source = create_default_audio_source();
        source.list_output_devices().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("枚举音频设备任务异常: {}", e))?
}

#[tauri::command]
async fn load_demo_project(
    app: AppHandle,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = build_demo_midi_bytes();
        let mut project = MidiImporter
            .import_bytes("SkyDuet 演示曲 (F大调三轨)", &bytes)
            .map_err(|e| e.to_string())?;
        let analysis = find_optimal_major_key(&project.tracks);
        project.tuning.target_key = analysis.best_key;
        st.logger.info("Loaded built-in demo project");
        analyze_and_store(&app, project, Some("demo_f_major".to_string()), &st)
    })
    .await
    .map_err(|e| format!("加载演示曲任务异常: {}", e))?
}

#[tauri::command]
async fn import_score_base64(
    app: AppHandle,
    filename: String,
    content_base64: String,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(content_base64)
            .map_err(|e| format!("base64 decode failed: {}", e))?;
        let project = import_score_bytes_for_filename(&filename, &bytes)?;

        // Importing a new file starts a fresh local library entry without mutating active state before disk save.
        st.logger
            .info(&format!("Imported score file: {}", filename));
        analyze_and_store_new(&app, project, &st)
    })
    .await
    .map_err(|e| format!("导入谱面任务异常: {}", e))?
}

#[tauri::command]
async fn pick_and_import_score_file(
    app: AppHandle,
    state: State<'_, SharedAppState>,
) -> Result<Option<ProjectAnalysisResponse>, String> {
    let zh = is_zh_dialog_locale(state.inner());
    let _dialog_guard = try_acquire_file_dialog(state.inner(), zh)?;
    let title = if zh {
        "导入曲谱或工程文件"
    } else {
        "Import Score or Project File"
    };
    let filter_name = if zh {
        "曲谱与工程 (.mid / .midi / .json / .txt / .skyduet)"
    } else {
        "Scores & Projects (.mid / .midi / .json / .txt / .skyduet)"
    };
    let Some(handle) = build_native_file_dialog(&app, title, filter_name, &ALLOWED_SCORE_EXTS)
        .pick_file()
        .await
    else {
        return Ok(None);
    };

    let path = handle.path().to_path_buf();
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (filename, project) = read_and_import_score_path(&path)?;
        st.logger.info(&format!(
            "Imported score file via native dialog: {}",
            filename
        ));
        let analysis = analyze_and_store_new(&app, project, &st)?;
        Ok(Some(analysis))
    })
    .await
    .map_err(|e| format!("选择并导入谱面任务异常: {}", e))?
}

#[tauri::command]
async fn analyze_project(
    app: AppHandle,
    project: SkyDuetProject,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || analyze_and_store(&app, project, None, &st))
        .await
        .map_err(|e| format!("分析工程任务异常: {}", e))?
}

#[tauri::command]
async fn split_track_cmd(
    app: AppHandle,
    project: SkyDuetProject,
    track_id: String,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut updated = project;
        if let Some(pos) = updated.tracks.iter().position(|t| t.id == track_id) {
            let src = updated.tracks[pos].clone();
            let split = split_single_track_piano(&src, 40);
            if split.len() > 1 {
                updated.tracks.splice(pos..=pos, split);
            }
        }
        analyze_and_store(&app, updated, None, &st)
    })
    .await
    .map_err(|e| format!("拆轨任务异常: {}", e))?
}

fn next_unique_track_id(tracks: &[Track], prefix: &str) -> String {
    let existing: std::collections::HashSet<&str> = tracks.iter().map(|t| t.id.as_str()).collect();
    let prefix_with_sep = format!("{}_", prefix);
    let max_existing = tracks
        .iter()
        .filter_map(|t| t.id.strip_prefix(&prefix_with_sep))
        .filter_map(|rest| rest.parse::<usize>().ok())
        .max()
        .unwrap_or(0);
    let mut suffix = max_existing.max(tracks.len()) + 1;
    loop {
        let candidate = format!("{}_{}", prefix, suffix);
        if !existing.contains(candidate.as_str()) {
            return candidate;
        }
        suffix += 1;
    }
}

fn duplicate_track_in_project(project: &mut SkyDuetProject, track_id: &str) {
    if let Some(src) = project.tracks.iter().find(|t| t.id == track_id).cloned() {
        let prefix = format!("{}_copy", src.id);
        let new_id = next_unique_track_id(&project.tracks, &prefix);
        let new_name = format!("{} (副本)", src.name);
        let copy = duplicate_track(&src, &new_id, &new_name);
        project.tracks.push(copy);
    }
}

fn merge_tracks_in_project(
    project: &mut SkyDuetProject,
    track_ids: &[String],
) -> Result<(), String> {
    let refs: Vec<&Track> = project
        .tracks
        .iter()
        .filter(|t| track_ids.contains(&t.id))
        .collect();
    if refs.len() >= 2 {
        let new_id = next_unique_track_id(&project.tracks, "merged");
        let merged = merge_tracks(&refs, &new_id, "合并轨道")?;
        project.tracks.retain(|t| !track_ids.contains(&t.id));
        project.tracks.insert(0, merged);
    }
    Ok(())
}

#[tauri::command]
async fn duplicate_track_cmd(
    app: AppHandle,
    project: SkyDuetProject,
    track_id: String,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut updated = project;
        duplicate_track_in_project(&mut updated, &track_id);
        analyze_and_store(&app, updated, None, &st)
    })
    .await
    .map_err(|e| format!("复制轨道任务异常: {}", e))?
}

#[tauri::command]
async fn merge_tracks_cmd(
    app: AppHandle,
    project: SkyDuetProject,
    track_ids: Vec<String>,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut updated = project;
        merge_tracks_in_project(&mut updated, &track_ids)?;
        analyze_and_store(&app, updated, None, &st)
    })
    .await
    .map_err(|e| format!("合并轨道任务异常: {}", e))?
}

#[tauri::command]
fn get_active_analysis(
    state: State<'_, SharedAppState>,
) -> Result<Option<ProjectAnalysisResponse>, String> {
    let guard = state.active_analysis.lock().map_err(|e| e.to_string())?;
    Ok(guard.clone())
}

#[tauri::command]
async fn list_saved_projects(
    state: State<'_, SharedAppState>,
) -> Result<Vec<SavedProjectMeta>, String> {
    let store = Arc::clone(&state.project_store);
    tauri::async_runtime::spawn_blocking(move || store.list_projects().map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("读取已保存工程列表任务异常: {}", e))?
}

#[tauri::command]
async fn load_saved_project(
    app: AppHandle,
    project_id: String,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let project = st
            .project_store
            .load_project(&project_id)
            .map_err(|e| e.to_string())?;
        st.logger
            .info(&format!("Loaded saved project: {}", project_id));
        analyze_and_store(&app, project, Some(project_id), &st)
    })
    .await
    .map_err(|e| format!("加载已保存工程任务异常: {}", e))?
}

fn delete_saved_project_in_state_with_active_flag(
    state: &SharedAppState,
    project_id: &str,
) -> Result<(Vec<SavedProjectMeta>, bool), String> {
    let remaining = state
        .project_store
        .delete_project(project_id)
        .map_err(|e| e.to_string())?;

    // Clear all three active state fields atomically under the exact same fixed lock order
    // (active_project_id -> active_project -> active_analysis) as analyze/rename.
    let cleared_active = {
        let mut id_guard = state.active_project_id.lock().map_err(|e| e.to_string())?;
        if id_guard.as_deref() == Some(project_id) {
            let mut proj_guard = state.active_project.lock().map_err(|e| e.to_string())?;
            let mut analysis_guard = state.active_analysis.lock().map_err(|e| e.to_string())?;
            *id_guard = None;
            *proj_guard = None;
            *analysis_guard = None;
            true
        } else {
            false
        }
    };

    state
        .logger
        .info(&format!("Deleted saved project: {}", project_id));
    Ok((remaining, cleared_active))
}

#[tauri::command]
async fn delete_saved_project(
    app: AppHandle,
    project_id: String,
    state: State<'_, SharedAppState>,
) -> Result<Vec<SavedProjectMeta>, String> {
    let st = state.inner().clone();
    let (remaining, cleared_active) = tauri::async_runtime::spawn_blocking(move || {
        delete_saved_project_in_state_with_active_flag(&st, &project_id)
    })
    .await
    .map_err(|e| format!("删除已保存工程任务异常: {}", e))??;

    let _ = app.emit("skyduet://projects-updated", &remaining);
    if cleared_active {
        let _ = app.emit(
            "skyduet://project-updated",
            Option::<ProjectAnalysisResponse>::None,
        );
    }
    Ok(remaining)
}

#[tauri::command]
async fn toggle_project_favorite(
    app: AppHandle,
    project_id: String,
    state: State<'_, SharedAppState>,
) -> Result<Vec<SavedProjectMeta>, String> {
    let store = Arc::clone(&state.project_store);
    let projects = tauri::async_runtime::spawn_blocking(move || {
        store
            .toggle_favorite(&project_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("切换工程收藏状态任务异常: {}", e))??;

    let _ = app.emit("skyduet://projects-updated", &projects);
    Ok(projects)
}

#[tauri::command]
async fn toggle_song_favorite(
    app: AppHandle,
    song_id: String,
    state: State<'_, SharedAppState>,
) -> Result<Vec<SavedProjectMeta>, String> {
    let store = Arc::clone(&state.project_store);
    let projects = tauri::async_runtime::spawn_blocking(move || {
        store
            .toggle_song_favorite(&song_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("切换歌曲收藏状态任务异常: {}", e))??;

    let _ = app.emit("skyduet://projects-updated", &projects);
    Ok(projects)
}

fn rename_song_in_state(
    state: &SharedAppState,
    song_id: &str,
    new_song_title: &str,
) -> Result<RenameProjectResponse, String> {
    let (updated_projects, projects) = state
        .project_store
        .rename_song(song_id, new_song_title)
        .map_err(|e| e.to_string())?;

    let active_id = state
        .active_project_id
        .lock()
        .map_err(|e| e.to_string())?
        .clone();

    let matching_active = active_id
        .as_deref()
        .and_then(|aid| updated_projects.into_iter().find(|(pid, _)| pid == aid));

    let active_analysis = if let Some((aid, updated_proj)) = matching_active {
        let analysis = build_project_analysis(updated_proj, state)?;
        let id_guard = state.active_project_id.lock().map_err(|e| e.to_string())?;
        if id_guard.as_deref() == Some(aid.as_str()) {
            let mut proj_guard = state.active_project.lock().map_err(|e| e.to_string())?;
            let mut analysis_guard = state.active_analysis.lock().map_err(|e| e.to_string())?;
            *proj_guard = Some(analysis.project.clone());
            *analysis_guard = Some(analysis.clone());
            Some(analysis)
        } else {
            None
        }
    } else {
        None
    };

    Ok(RenameProjectResponse {
        projects,
        active_analysis,
    })
}

#[tauri::command]
async fn rename_song(
    app: AppHandle,
    song_id: String,
    new_song_title: String,
    state: State<'_, SharedAppState>,
) -> Result<RenameProjectResponse, String> {
    let st = state.inner().clone();
    let resp = tauri::async_runtime::spawn_blocking(move || {
        let resp = rename_song_in_state(&st, &song_id, &new_song_title)?;
        st.logger.info(&format!(
            "Renamed song '{}' -> '{}' (active={})",
            song_id,
            new_song_title.trim(),
            resp.active_analysis.is_some()
        ));
        Ok::<RenameProjectResponse, String>(resp)
    })
    .await
    .map_err(|e| format!("重命名歌曲任务异常: {}", e))??;

    let _ = app.emit("skyduet://projects-updated", &resp.projects);
    if let Some(ref analysis) = resp.active_analysis {
        let _ = app.emit("skyduet://project-updated", analysis);
    }

    Ok(resp)
}

fn update_arrangement_meta_in_state(
    state: &SharedAppState,
    project_id: &str,
    update: ArrangementMetaUpdate,
) -> Result<RenameProjectResponse, String> {
    let (updated_project, updated_meta, projects) = state
        .project_store
        .update_arrangement_meta(project_id, update)
        .map_err(|e| e.to_string())?;

    let is_active = state
        .active_project_id
        .lock()
        .map_err(|e| e.to_string())?
        .as_deref()
        == Some(updated_meta.id.as_str());

    let active_analysis = if is_active {
        let analysis = build_project_analysis(updated_project, state)?;
        let id_guard = state.active_project_id.lock().map_err(|e| e.to_string())?;
        if id_guard.as_deref() == Some(updated_meta.id.as_str()) {
            let mut proj_guard = state.active_project.lock().map_err(|e| e.to_string())?;
            let mut analysis_guard = state.active_analysis.lock().map_err(|e| e.to_string())?;
            *proj_guard = Some(analysis.project.clone());
            *analysis_guard = Some(analysis.clone());
            Some(analysis)
        } else {
            None
        }
    } else {
        None
    };

    Ok(RenameProjectResponse {
        projects,
        active_analysis,
    })
}

#[tauri::command]
async fn update_arrangement_meta(
    app: AppHandle,
    project_id: String,
    update: ArrangementMetaUpdate,
    state: State<'_, SharedAppState>,
) -> Result<RenameProjectResponse, String> {
    let st = state.inner().clone();
    let resp = tauri::async_runtime::spawn_blocking(move || {
        let resp = update_arrangement_meta_in_state(&st, &project_id, update)?;
        st.logger.info(&format!(
            "Updated arrangement metadata for '{}' (active={})",
            project_id,
            resp.active_analysis.is_some()
        ));
        Ok::<RenameProjectResponse, String>(resp)
    })
    .await
    .map_err(|e| format!("更新编曲版本信息任务异常: {}", e))??;

    let _ = app.emit("skyduet://projects-updated", &resp.projects);
    if let Some(ref analysis) = resp.active_analysis {
        let _ = app.emit("skyduet://project-updated", analysis);
    }

    Ok(resp)
}

fn rename_saved_project_in_state_inner<F>(
    state: &SharedAppState,
    project_id: &str,
    new_title: &str,
    after_analysis: F,
) -> Result<RenameProjectResponse, String>
where
    F: FnOnce(),
{
    let (renamed_project, updated_meta, projects) = state
        .project_store
        .rename_project(project_id, new_title)
        .map_err(|e| e.to_string())?;

    let is_active = state
        .active_project_id
        .lock()
        .map_err(|e| e.to_string())?
        .as_deref()
        == Some(updated_meta.id.as_str());

    let active_analysis = if is_active {
        let analysis = build_project_analysis(renamed_project, state)?;
        after_analysis();

        // Re-check active_project_id under consistent lock order
        // (active_project_id -> active_project -> active_analysis) to prevent TOCTOU overwrite.
        let id_guard = state.active_project_id.lock().map_err(|e| e.to_string())?;
        if id_guard.as_deref() == Some(updated_meta.id.as_str()) {
            let mut proj_guard = state.active_project.lock().map_err(|e| e.to_string())?;
            let mut analysis_guard = state.active_analysis.lock().map_err(|e| e.to_string())?;
            *proj_guard = Some(analysis.project.clone());
            *analysis_guard = Some(analysis.clone());
            Some(analysis)
        } else {
            None
        }
    } else {
        None
    };

    Ok(RenameProjectResponse {
        projects,
        active_analysis,
    })
}

fn rename_saved_project_in_state(
    state: &SharedAppState,
    project_id: &str,
    new_title: &str,
) -> Result<RenameProjectResponse, String> {
    rename_saved_project_in_state_inner(state, project_id, new_title, || {})
}

#[tauri::command]
async fn rename_saved_project(
    app: AppHandle,
    project_id: String,
    new_title: String,
    state: State<'_, SharedAppState>,
) -> Result<RenameProjectResponse, String> {
    let st = state.inner().clone();
    let resp = tauri::async_runtime::spawn_blocking(move || {
        let resp = rename_saved_project_in_state(&st, &project_id, &new_title)?;
        let saved_title = resp
            .projects
            .iter()
            .find(|m| m.id == project_id)
            .map(|m| m.title.as_str())
            .unwrap_or(new_title.trim());
        st.logger.info(&format!(
            "Renamed saved project '{}' -> '{}' (active={})",
            project_id,
            saved_title,
            resp.active_analysis.is_some()
        ));
        Ok::<RenameProjectResponse, String>(resp)
    })
    .await
    .map_err(|e| format!("重命名已保存工程任务异常: {}", e))??;

    let _ = app.emit("skyduet://projects-updated", &resp.projects);
    if let Some(ref analysis) = resp.active_analysis {
        let _ = app.emit("skyduet://project-updated", analysis);
    }

    Ok(resp)
}

#[tauri::command]
async fn export_active_project_json(state: State<'_, SharedAppState>) -> Result<String, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let project = {
            let guard = st.active_project.lock().map_err(|e| e.to_string())?;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| "当前没有打开的编配工程".to_string())?
        };
        st.project_store
            .export_project_json(&project)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("导出工程 JSON 任务异常: {}", e))?
}

fn parse_and_validate_skyduet_json(raw: &str) -> Result<SkyDuetProject, String> {
    let project = serde_json::from_str::<SkyDuetProject>(raw).map_err(|e| {
        format!(
            "外部编辑的 .skyduet JSON 解析失败（当前内存工程已保留未受破坏）: {}",
            e
        )
    })?;
    let ver = project.schema_version.trim();
    if ver.is_empty() {
        return Err(
            "外部编辑的 .skyduet 缺少有效的 schemaVersion 字段（当前内存工程已保留未受破坏）"
                .to_string(),
        );
    }
    if !SUPPORTED_SCHEMA_VERSIONS.contains(&ver) {
        return Err(format!(
            "外部编辑的 .skyduet 使用了不受支持的 schemaVersion '{}'（当前支持 1.0 / 1.1 / 1.2，内存工程已保留未受破坏）",
            ver
        ));
    }
    if project.tracks.is_empty() {
        return Err(
            "外部编辑的 .skyduet 未包含任何轨道 tracks（当前内存工程已保留未受破坏）".to_string(),
        );
    }
    validate_skyduet_project(&project).map_err(|e| {
        format!(
            "外部编辑的 .skyduet 字段或数值范围无效（当前内存工程已保留未受破坏）: {}",
            e
        )
    })?;
    Ok(project)
}

fn export_inventory_snapshot_blocking(
    state: &SharedAppState,
) -> Result<InstrumentInventory, String> {
    // Serialize inventory.json writes under dedicated `inventory_export_lock` so concurrent
    // triggers (startup, sampler, custom instrument, drum profile) cannot overwrite a newer
    // snapshot with an older one. `registry` is briefly locked to clone a read-only snapshot
    // and released before any disk I/O (INV-4).
    let _export_guard = state
        .inventory_export_lock
        .lock()
        .map_err(|e| e.to_string())?;
    let (instruments, custom_ids): (Vec<InstrumentProfile>, HashSet<String>) = {
        let reg = state.registry.lock().map_err(|e| e.to_string())?;
        let instruments = reg.list().into_iter().cloned().collect::<Vec<_>>();
        let custom_ids = reg
            .list_custom_only()
            .into_iter()
            .map(|p| p.id)
            .collect::<HashSet<_>>();
        (instruments, custom_ids)
    };
    let drum_profiles = state
        .drum_profile_store
        .load_profiles()
        .map_err(|e| format!("读取打击乐档案失败: {}", e))?;
    build_and_write_inventory_atomic(&state.data_dir, &instruments, &custom_ids, drum_profiles)
        .map_err(|e| format!("导出 inventory.json 失败: {}", e))
}

fn export_inventory_best_effort(state: &SharedAppState, reason: &str) {
    match export_inventory_snapshot_blocking(state) {
        Ok(inv) => {
            state.logger.info(&format!(
                "Exported inventory.json ({}, instruments={}, sampled={})",
                reason,
                inv.instruments.len(),
                inv.sampled_count
            ));
        }
        Err(err) => {
            state.logger.warn(&format!(
                "Failed to export inventory.json ({}): {}",
                reason, err
            ));
        }
    }
}

fn build_arranger_context_paths(state: &SharedAppState) -> Result<ArrangerContextPaths, String> {
    let inbox_dir = state
        .project_store
        .ensure_inbox_dir()
        .map_err(|e| format!("初始化 inbox 目录失败: {}", e))?;
    let inventory_path = state.data_dir.join("inventory.json");
    if !inventory_path.is_file() {
        if let Err(err) = export_inventory_snapshot_blocking(state) {
            state.logger.warn(&format!(
                "build_arranger_context_paths: fallback inventory.json export failed: {}",
                err
            ));
        }
    }
    Ok(ArrangerContextPaths {
        data_dir: state.data_dir.to_string_lossy().to_string(),
        inventory_path: inventory_path.to_string_lossy().to_string(),
        inbox_dir: inbox_dir.to_string_lossy().to_string(),
        samples_dir: state.samples_dir().to_string_lossy().to_string(),
        skill_guide_url: DEFAULT_SKILL_GUIDE_URL.to_string(),
    })
}

#[tauri::command]
async fn refresh_instrument_inventory(
    state: State<'_, SharedAppState>,
) -> Result<InstrumentInventory, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let inv = export_inventory_snapshot_blocking(&st)?;
        st.logger.info(&format!(
            "Refreshed inventory.json via explicit command (instruments={}, sampled={})",
            inv.instruments.len(),
            inv.sampled_count
        ));
        Ok(inv)
    })
    .await
    .map_err(|e| format!("刷新乐器清单 inventory.json 任务异常: {}", e))?
}

#[tauri::command]
async fn get_arranger_context_paths(
    state: State<'_, SharedAppState>,
) -> Result<ArrangerContextPaths, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || build_arranger_context_paths(&st))
        .await
        .map_err(|e| format!("获取编曲上下文路径任务异常: {}", e))?
}

#[tauri::command]
async fn scan_inbox_projects(
    app: AppHandle,
    state: State<'_, SharedAppState>,
) -> Result<InboxScanSummary, String> {
    let st = state.inner().clone();
    let summary = tauri::async_runtime::spawn_blocking(move || {
        st.project_store.scan_inbox().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("扫描 inbox 目录任务异常: {}", e))??;

    if summary.imported_count > 0 {
        let _ = app.emit("skyduet://projects-updated", &summary.projects);
    }
    Ok(summary)
}

fn load_validated_active_project_from_disk(
    state: &SharedAppState,
) -> Result<(String, PathBuf, SkyDuetProject), String> {
    let project_id = state
        .active_project_id
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or_else(|| "当前没有已保存的活跃工程，请先导入或打开工程".to_string())?;
    let disk_path = state
        .project_store
        .project_file_path(&project_id)
        .ok_or_else(|| {
            format!(
                "磁盘上未找到当前工程对应的 .skyduet 文件 (id={})",
                project_id
            )
        })?;
    let raw = fs::read_to_string(&disk_path).map_err(|e| {
        format!(
            "读取磁盘 .skyduet 文件失败（当前内存工程已保留未受破坏）: {}",
            e
        )
    })?;
    let project = parse_and_validate_skyduet_json(&raw)?;
    Ok((project_id, disk_path, project))
}

#[tauri::command]
async fn get_active_project_path(
    state: State<'_, SharedAppState>,
) -> Result<Option<String>, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let active_id = st
            .active_project_id
            .lock()
            .map_err(|e| e.to_string())?
            .clone();
        let Some(project_id) = active_id else {
            return Ok(None);
        };
        Ok(st
            .project_store
            .project_file_path(&project_id)
            .map(|p| p.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| format!("获取当前工程路径任务异常: {}", e))?
}

#[tauri::command]
async fn reload_active_project_from_disk(
    app: AppHandle,
    state: State<'_, SharedAppState>,
) -> Result<ProjectAnalysisResponse, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (project_id, disk_path, project) = load_validated_active_project_from_disk(&st)?;
        st.logger.info(&format!(
            "Reloaded active project '{}' from disk ({})",
            project_id,
            disk_path.display()
        ));
        analyze_and_store(&app, project, Some(project_id), &st)
    })
    .await
    .map_err(|e| format!("重载磁盘工程任务异常: {}", e))?
}

fn build_diagnostic_draft_for_state(
    input: &DiagnosticIssueInput,
    state: &SharedAppState,
) -> Result<DiagnosticDraft, String> {
    let settings = state.settings.lock().map_err(|e| e.to_string())?.clone();
    let recent_logs = state.logger.read_recent_lines(150);

    let ctx = DiagnosticContext {
        data_dir: &state.data_dir,
        app_version: env!("CARGO_PKG_VERSION"),
        settings: &settings,
        recent_logs: &recent_logs,
    };
    build_diagnostic_markdown(input, &ctx).map_err(|e| e.to_string())
}

fn validate_external_github_url(url: &str) -> Result<&str, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://github.com/") {
        return Err("出于安全限制，仅允许打开 https://github.com/ 开头的链接".to_string());
    }
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '"' | '\'' | '`' | '|' | ';' | '<' | '>' | '^' | '\\')
    }) {
        return Err("外部链接包含非法或不受支持的字符".to_string());
    }
    Ok(trimmed)
}

#[tauri::command]
async fn get_github_token_status(
    state: State<'_, SharedAppState>,
) -> Result<GithubTokenStatus, String> {
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || Ok(load_github_token_status(&data_dir)))
        .await
        .map_err(|e| format!("读取 GitHub Token 状态任务异常: {}", e))?
}

#[tauri::command]
async fn save_github_token_cmd(
    token: String,
    state: State<'_, SharedAppState>,
) -> Result<GithubTokenStatus, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let status = save_github_token(&st.data_dir, &token).map_err(|e| e.to_string())?;
        st.logger.info(&format!(
            "Updated GitHub token configuration (configured={})",
            status.configured
        ));
        Ok(status)
    })
    .await
    .map_err(|e| format!("保存 GitHub Token 任务异常: {}", e))?
}

#[tauri::command]
async fn prepare_diagnostic_issue_draft(
    input: DiagnosticIssueInput,
    state: State<'_, SharedAppState>,
) -> Result<DiagnosticDraft, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let draft = build_diagnostic_draft_for_state(&input, &st)?;
        st.logger.info(&format!(
            "Prepared redacted diagnostic report ({} log lines, saved={})",
            draft.redacted_log_lines, draft.saved_report_path
        ));
        Ok(draft)
    })
    .await
    .map_err(|e| format!("生成诊断报告任务执行异常: {}", e))?
}

#[tauri::command]
async fn submit_diagnostic_issue(
    input: DiagnosticIssueInput,
    state: State<'_, SharedAppState>,
) -> Result<SubmittedIssueResult, String> {
    if input.title.trim().is_empty() {
        return Err("请填写反馈标题后再提交".to_string());
    }
    let st = state.inner().clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        let token = load_github_token(&st.data_dir).ok_or_else(|| {
            "尚未配置 GitHub Token，请先保存 Token 或使用浏览器预填链接提交".to_string()
        })?;
        let draft = build_diagnostic_draft_for_state(&input, &st)?;
        let submitted =
            submit_github_issue(&token, DEFAULT_GITHUB_OWNER, DEFAULT_GITHUB_REPO, &draft)
                .map_err(|e| e.to_string())?;
        st.logger.info(&format!(
            "Submitted diagnostic GitHub issue #{} ({})",
            submitted.number, submitted.html_url
        ));
        Ok::<SubmittedIssueResult, String>(submitted)
    })
    .await
    .map_err(|e| format!("提交任务执行异常: {}", e))??;

    Ok(result)
}

#[tauri::command]
async fn open_external_url(url: String) -> Result<(), String> {
    let validated = validate_external_github_url(&url)?.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            std::process::Command::new("cmd")
                .arg("/C")
                .arg("start")
                .raw_arg("\"\"")
                .raw_arg(format!("\"{}\"", validated))
                .spawn()
                .map_err(|e| format!("无法打开外部链接: {}", e))?;
        }
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg(&validated)
                .spawn()
                .map_err(|e| format!("无法打开外部链接: {}", e))?;
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            std::process::Command::new("xdg-open")
                .arg(&validated)
                .spawn()
                .map_err(|e| format!("无法打开外部链接: {}", e))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("打开外部链接任务执行异常: {}", e))?
}

#[tauri::command]
async fn get_drum_profiles(
    state: State<'_, SharedAppState>,
) -> Result<BTreeMap<String, DrumInstrumentProfile>, String> {
    let store = Arc::clone(&state.drum_profile_store);
    tauri::async_runtime::spawn_blocking(move || store.load_profiles().map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("读取打击乐映射配置任务异常: {}", e))?
}

fn save_drum_profile_in_state(
    state: &SharedAppState,
    profile: DrumInstrumentProfile,
) -> Result<BTreeMap<String, DrumInstrumentProfile>, String> {
    let inst_id = profile.instrument_id.clone();
    let updated = state
        .drum_profile_store
        .save_profile(profile)
        .map_err(|e| e.to_string())?;
    state
        .logger
        .info(&format!("Saved drum profile for instrument: {}", inst_id));
    export_inventory_best_effort(state, "save_drum_profile");
    Ok(updated)
}

#[tauri::command]
async fn save_drum_profile(
    profile: DrumInstrumentProfile,
    state: State<'_, SharedAppState>,
) -> Result<BTreeMap<String, DrumInstrumentProfile>, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || save_drum_profile_in_state(&st, profile))
        .await
        .map_err(|e| format!("保存打击乐映射配置任务异常: {}", e))?
}

#[tauri::command]
async fn get_custom_realm_spots(
    state: State<'_, SharedAppState>,
) -> Result<Vec<CustomRealmSpot>, String> {
    let store = Arc::clone(&state.realm_spot_store);
    tauri::async_runtime::spawn_blocking(move || store.load_spots().map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("读取自定义地图点位任务异常: {}", e))?
}

#[tauri::command]
async fn save_custom_realm_spots(
    spots: Vec<CustomRealmSpot>,
    state: State<'_, SharedAppState>,
) -> Result<Vec<CustomRealmSpot>, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let saved = st
            .realm_spot_store
            .save_spots(spots)
            .map_err(|e| e.to_string())?;
        st.logger
            .info(&format!("Saved {} custom realm spot(s)", saved.len()));
        Ok(saved)
    })
    .await
    .map_err(|e| format!("保存自定义地图点位任务异常: {}", e))?
}

#[tauri::command]
async fn read_recent_logs(
    max_lines: usize,
    state: State<'_, SharedAppState>,
) -> Result<Vec<String>, String> {
    let logger = Arc::clone(&state.logger);
    tauri::async_runtime::spawn_blocking(move || Ok(logger.read_recent_lines(max_lines)))
        .await
        .map_err(|e| format!("读取最近日志任务异常: {}", e))?
}

#[tauri::command]
fn get_data_dir_path(state: State<'_, SharedAppState>) -> Result<String, String> {
    Ok(state.data_dir.to_string_lossy().to_string())
}

#[tauri::command]
async fn open_data_dir(state: State<'_, SharedAppState>) -> Result<(), String> {
    let data_dir = state.data_dir.clone();
    let logger = Arc::clone(&state.logger);
    tauri::async_runtime::spawn_blocking(move || {
        fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
        #[cfg(target_os = "windows")]
        {
            std::process::Command::new("explorer")
                .arg(&data_dir)
                .spawn()
                .map_err(|e| format!("无法打开数据目录: {}", e))?;
        }
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg(&data_dir)
                .spawn()
                .map_err(|e| format!("无法打开数据目录: {}", e))?;
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            std::process::Command::new("xdg-open")
                .arg(&data_dir)
                .spawn()
                .map_err(|e| format!("无法打开数据目录: {}", e))?;
        }
        logger.info(&format!("Opened data dir: {}", data_dir.display()));
        Ok(())
    })
    .await
    .map_err(|e| format!("打开数据目录任务异常: {}", e))?
}

#[tauri::command]
async fn test_key_sequence(
    app: AppHandle,
    grid: String,
    delay_sec: u64,
    state: State<'_, SharedAppState>,
) -> Result<String, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if st.is_runtime_blocked_for_shutdown() {
            return Err("应用正在退出或更新，已拒绝启动键位测试".to_string());
        }
        let settings = st.settings.lock().map_err(|e| e.to_string())?.clone();
        let lower = grid.trim().to_lowercase();
        let (normalized_grid, key_labels): (String, Vec<String>) =
            if lower == "8" || lower == "8key" || lower == "8_key" {
                ("8".to_string(), settings.keys_8.to_vec())
            } else {
                ("15".to_string(), settings.keys_15.to_vec())
            };

        // Issue #16: switch focus to Sky.exe before sending any test keystrokes
        let focus_driver = SafeKeyGuard::new(BoxedKeyDriver(create_default_key_driver()));
        if let Err(err) = focus_game_window_before_input(
            &focus_driver,
            &settings.target_process_name,
            &st.logger,
            "test_key_sequence",
        ) {
            emit_overlay_banner(
                &app,
                err.clone(),
                "danger",
                "focus_target_failed",
                status_params([("process", settings.target_process_name.clone())]),
            );
            return Err(err);
        }

        if st.is_runtime_blocked_for_shutdown() {
            return Err("应用正在退出或更新，已取消键位测试".to_string());
        }

        // Automatically focused Sky.exe already; keep countdown at most 1s
        let clamped_delay = delay_sec.min(1);
        let key_count = key_labels.len();

        // Issue #45: assign an isolated per-run stop token + monotonic run ID
        // (stops any previous run immediately without racy 25ms flag toggling).
        let (my_run_id, run_stop) = st.begin_new_playback_run()?;

        let active_keys = Arc::clone(&st.live_active_keys);
        let progress_ms = Arc::clone(&st.live_progress_ms);

        if let Ok(mut name) = st.live_track_name.lock() {
            *name = "键位逐键自检".to_string();
        }
        if let Ok(mut inst) = st.live_instrument_name.lock() {
            *inst = format!("{} 键网格", key_count);
        }
        if let Ok(mut total) = st.live_total_ms.lock() {
            *total = (key_count as u64) * 224;
        }
        if let Ok(mut prog) = st.live_progress_ms.lock() {
            *prog = 0;
        }
        if let Ok(mut ak) = st.live_active_keys.lock() {
            ak.clear();
        }
        if let Ok(mut pst) = st.playback_state.lock() {
            *pst = PlaybackState::Playing;
        }
        if clamped_delay > 0 {
            st.set_live_status(
                format!("键位自检倒计时 {}s，即将逐键测试...", clamped_delay),
                "key_test_countdown",
                status_params([("seconds", clamped_delay.to_string())]),
            );
        } else {
            st.set_live_status("演奏中", "playing", None);
        }
        emit_playback_snapshot(&app, &st);

        st.logger.info(&format!(
            "Starting {}key sequence test (delay={}s, run_id={})",
            key_count, clamped_delay, my_run_id
        ));

        let st_for_thread = st.clone();
        let app_for_thread = app.clone();
        thread::spawn(move || {
            // Short interruptible countdown
            for remaining in (1..=clamped_delay).rev() {
                if st_for_thread.is_playback_run_current(my_run_id) {
                    st_for_thread.set_live_status(
                        format!("键位自检倒计时 {}s，即将逐键测试...", remaining),
                        "key_test_countdown",
                        status_params([("seconds", remaining.to_string())]),
                    );
                }
                for _ in 0..20 {
                    if run_stop.load(Ordering::SeqCst) {
                        let cancel_msg = "已取消键位逐键测试".to_string();
                        if st_for_thread.finish_playback_run_if_current(
                            my_run_id,
                            &cancel_msg,
                            "key_test_cancelled",
                            None,
                        ) {
                            emit_playback_snapshot(&app_for_thread, &st_for_thread);
                            let _ = app_for_thread.emit(
                                "skyduet://key-test-done",
                                &KeyTestDoneEvent {
                                    grid: normalized_grid.clone(),
                                    key_count,
                                    completed: false,
                                    message: cancel_msg.clone(),
                                },
                            );
                            emit_overlay_banner(
                                &app_for_thread,
                                cancel_msg,
                                "danger",
                                "key_test_cancelled",
                                None,
                            );
                        }
                        return;
                    }
                    thread::sleep(Duration::from_millis(50));
                }
            }

            let driver = SafeKeyGuard::new(BoxedKeyDriver(create_default_key_driver()));
            for (idx, label) in key_labels.iter().enumerate() {
                if run_stop.load(Ordering::SeqCst)
                    || st_for_thread.is_runtime_blocked_for_shutdown()
                {
                    driver.release_all_pressed();
                    let stop_msg = "已急停并中止键位测试".to_string();
                    if st_for_thread.finish_playback_run_if_current(
                        my_run_id,
                        &stop_msg,
                        "key_test_stopped",
                        None,
                    ) {
                        emit_playback_snapshot(&app_for_thread, &st_for_thread);
                        let _ = app_for_thread.emit(
                            "skyduet://key-test-done",
                            &KeyTestDoneEvent {
                                grid: normalized_grid.clone(),
                                key_count,
                                completed: false,
                                message: stop_msg.clone(),
                            },
                        );
                        emit_overlay_banner(
                            &app_for_thread,
                            stop_msg,
                            "danger",
                            "key_test_stopped",
                            None,
                        );
                    }
                    return;
                }
                if st_for_thread.is_playback_run_current(my_run_id) {
                    st_for_thread.set_live_status(
                        format!(
                            "键位测试 {}/{}：轻按 [{}]",
                            idx + 1,
                            key_labels.len(),
                            label
                        ),
                        "key_test_pressing",
                        status_params([
                            ("current", (idx + 1).to_string()),
                            ("total", key_labels.len().to_string()),
                            ("key", label.clone()),
                        ]),
                    );
                }
                let _ = driver.press(label);
                if st_for_thread.is_playback_run_current(my_run_id) {
                    if let Ok(mut ak) = active_keys.lock() {
                        ak.insert(idx as u8);
                    }
                    if let Ok(mut prog) = progress_ms.lock() {
                        *prog = ((idx + 1) as u64) * 224;
                    }
                }
                for _ in 0..4 {
                    if run_stop.load(Ordering::SeqCst) {
                        break;
                    }
                    thread::sleep(Duration::from_millis(28));
                }
                let _ = driver.release(label);
                if st_for_thread.is_playback_run_current(my_run_id) {
                    if let Ok(mut ak) = active_keys.lock() {
                        ak.remove(&(idx as u8));
                    }
                }
                for _ in 0..4 {
                    if run_stop.load(Ordering::SeqCst) {
                        break;
                    }
                    thread::sleep(Duration::from_millis(28));
                }
            }

            driver.release_all_pressed();
            let done_msg = format!("{} 键逐键测试完成", key_labels.len());
            let done_params = status_params([("keyCount", key_labels.len().to_string())]);
            if st_for_thread.finish_playback_run_if_current(
                my_run_id,
                &done_msg,
                "key_test_completed",
                done_params.clone(),
            ) {
                emit_playback_snapshot(&app_for_thread, &st_for_thread);
                let _ = app_for_thread.emit(
                    "skyduet://key-test-done",
                    &KeyTestDoneEvent {
                        grid: normalized_grid,
                        key_count,
                        completed: true,
                        message: done_msg.clone(),
                    },
                );
                emit_overlay_banner(
                    &app_for_thread,
                    done_msg,
                    "success",
                    "key_test_completed",
                    done_params,
                );
            }
        });

        Ok(if clamped_delay == 0 {
            format!("已切回游戏并开始 {} 键逐键测试", key_count)
        } else {
            format!(
                "已切回游戏并启动 {} 键逐键测试，将在 {} 秒后依次轻按各键",
                key_count, clamped_delay
            )
        })
    })
    .await
    .map_err(|e| format!("键位测试任务执行异常: {}", e))?
}

fn normalize_project_instrument_aliases(
    project: &mut SkyDuetProject,
    registry: &InstrumentRegistry,
) -> bool {
    let mut changed = false;
    for track in &mut project.tracks {
        if let Some(canonical) = registry.canonical_id(&track.mapping.target_instrument_id) {
            if canonical != track.mapping.target_instrument_id {
                track.mapping.target_instrument_id = canonical.to_string();
                changed = true;
            }
        }
    }
    changed
}

fn build_project_analysis(
    mut project: SkyDuetProject,
    state: &SharedAppState,
) -> Result<ProjectAnalysisResponse, String> {
    // Acquire registry lock briefly: normalize legacy aliases and clone needed instrument profiles.
    let (track_instruments, solo_inst) = {
        let reg = state.registry.lock().map_err(|e| e.to_string())?;
        normalize_project_instrument_aliases(&mut project, &reg);

        let mut per_track = Vec::with_capacity(project.tracks.len());
        for track in &project.tracks {
            let inst = reg
                .get(&track.mapping.target_instrument_id)
                .or_else(|| reg.get("piano_standard"))
                .cloned()
                .ok_or_else(|| "default piano_standard instrument missing".to_string())?;
            per_track.push((track.id.clone(), inst));
        }
        let solo_inst = reg
            .get("piano_standard")
            .cloned()
            .ok_or_else(|| "piano_standard missing".to_string())?;
        (per_track, solo_inst)
    };

    // Acquire settings lock briefly and drop before any disk I/O or mapping work.
    let gap_ms = {
        let settings = state.settings.lock().map_err(|e| e.to_string())?;
        settings.sync.sustain_release_gap_ms
    };

    let drum_profiles = state.drum_profile_store.load_profiles().unwrap_or_default();

    // Stamp current Schema v1.2 and materialize effective scene_mode so saved files are
    // self-describing and contain zero legacy `playMode`.
    let materialized_scene = project.effective_scene_mode();
    project.schema_version = SCHEMA_VERSION.to_string();
    if project.duet_clip.scene_mode.is_none() {
        project.duet_clip.scene_mode = Some(materialized_scene);
    }
    sync_active_clip_slot(&mut project);

    let key_info = find_optimal_major_key(&project.tracks);
    let highlights = recommend_highlights(&project, 3);
    let anchor = refresh_clip_anchor_order(&mut project);

    let (active_tracks, trimmed_silence) =
        if project.effective_scene_mode() != ClipSceneMode::FullSong {
            slice_and_trim_tracks(
                &project.tracks,
                project.duet_clip.start_ms,
                project.duet_clip.end_ms,
            )
        } else {
            (project.tracks.clone(), 0)
        };

    let inst_by_track_id: BTreeMap<String, InstrumentProfile> =
        track_instruments.into_iter().collect();

    let mut mapped_tracks = Vec::with_capacity(active_tracks.len());
    for track in &active_tracks {
        let inst = inst_by_track_id.get(&track.id).unwrap_or(&solo_inst);
        let rep =
            if track.mapping.mode == MappingMode::GmDrum8Key && track.mapping.drum_map.is_none() {
                if let Some(profile) = drum_profiles.get(&inst.id) {
                    let mut temp = track.clone();
                    temp.mapping.drum_map = Some(profile.gm_drum_map.clone());
                    map_track(&temp, inst, &project.tuning, project.meta.bpm, gap_ms)
                } else {
                    map_track(track, inst, &project.tuning, project.meta.bpm, gap_ms)
                }
            } else {
                map_track(track, inst, &project.tuning, project.meta.bpm, gap_ms)
            };
        mapped_tracks.push(rep);
    }

    let solo_mixdown_report = if active_tracks.len() > 1 {
        let track_refs: Vec<&Track> = active_tracks.iter().collect();
        let solo_track = solo_mixdown(&track_refs, 4, 35);
        Some(map_track(
            &solo_track,
            &solo_inst,
            &project.tuning,
            project.meta.bpm,
            gap_ms,
        ))
    } else {
        None
    };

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
        solo_mixdown_report,
    })
}

enum ActiveProjectIdTarget {
    ReuseActive,
    ForceNew,
    Explicit(String),
}

fn analyze_project_for_state_with_target(
    project: SkyDuetProject,
    target: ActiveProjectIdTarget,
    state: &SharedAppState,
) -> Result<ProjectAnalysisResponse, String> {
    let res = build_project_analysis(project, state)?;

    // Snapshot target project ID BEFORE disk I/O (never hold state locks across disk I/O).
    let target_id = match target {
        ActiveProjectIdTarget::Explicit(id) => Some(id),
        ActiveProjectIdTarget::ForceNew => None,
        ActiveProjectIdTarget::ReuseActive => state
            .active_project_id
            .lock()
            .map_err(|e| e.to_string())?
            .clone(),
    };

    // Persist to disk FIRST so failed writes never corrupt in-memory active state, and
    // active_project_id / active_project / active_analysis are committed atomically together.
    let meta = state
        .project_store
        .save_project(target_id.as_deref(), &res.project, &res.best_key_name)
        .map_err(|e| {
            let msg = format!("保存工程到磁盘失败: {}", e);
            state.logger.warn(&msg);
            msg
        })?;

    // Commit all three active state fields atomically under the exact same fixed lock order
    // (active_project_id -> active_project -> active_analysis) as rename_saved_project_in_state.
    {
        let mut id_guard = state.active_project_id.lock().map_err(|e| e.to_string())?;
        let mut proj_guard = state.active_project.lock().map_err(|e| e.to_string())?;
        let mut analysis_guard = state.active_analysis.lock().map_err(|e| e.to_string())?;
        *id_guard = Some(meta.id);
        *proj_guard = Some(res.project.clone());
        *analysis_guard = Some(res.clone());
    }

    Ok(res)
}

fn analyze_project_for_state(
    project: SkyDuetProject,
    explicit_project_id: Option<String>,
    state: &SharedAppState,
) -> Result<ProjectAnalysisResponse, String> {
    let target = match explicit_project_id {
        Some(id) => ActiveProjectIdTarget::Explicit(id),
        None => ActiveProjectIdTarget::ReuseActive,
    };
    analyze_project_for_state_with_target(project, target, state)
}

fn analyze_and_store(
    app: &AppHandle,
    project: SkyDuetProject,
    explicit_project_id: Option<String>,
    state: &SharedAppState,
) -> Result<ProjectAnalysisResponse, String> {
    let res = analyze_project_for_state(project, explicit_project_id, state)?;
    let _ = app.emit("skyduet://project-updated", &res);
    Ok(res)
}

fn analyze_and_store_new(
    app: &AppHandle,
    project: SkyDuetProject,
    state: &SharedAppState,
) -> Result<ProjectAnalysisResponse, String> {
    let res =
        analyze_project_for_state_with_target(project, ActiveProjectIdTarget::ForceNew, state)?;
    let _ = app.emit("skyduet://project-updated", &res);
    Ok(res)
}

fn run_calibration_capture_with_session<D: KeyOutputDriver>(
    state: &SharedAppState,
    audio_source: &dyn AudioLoopbackSource,
    device_id: Option<&str>,
    key_driver: &SafeKeyGuard<D>,
    key0: &str,
) -> Result<(Vec<f32>, u32), PlatformError> {
    if state.is_runtime_blocked_for_shutdown() {
        return Err(PlatformError::AudioLoopback("自动识调已取消".to_string()));
    }
    state.calibration_cancel_flag.store(false, Ordering::SeqCst);
    if state.is_runtime_blocked_for_shutdown() {
        state.calibration_cancel_flag.store(true, Ordering::SeqCst);
        return Err(PlatformError::AudioLoopback("自动识调已取消".to_string()));
    }

    let mut session = audio_source.open_loopback_session(device_id)?;
    let capture_res = session.capture_window_with_action(
        750,
        80,
        Some(state.calibration_cancel_flag.as_ref()),
        &mut || {
            if state.is_runtime_blocked_for_shutdown()
                || state.calibration_cancel_flag.load(Ordering::SeqCst)
            {
                return Err(PlatformError::AudioLoopback("自动识调已取消".to_string()));
            }
            key_driver.press(key0)
        },
    );
    let _ = key_driver.release(key0);
    key_driver.release_all_pressed();
    capture_res
}

#[tauri::command]
async fn calibrate_scene_key(
    app: AppHandle,
    reference_instrument_id: Option<String>,
    state: State<'_, SharedAppState>,
) -> Result<CalibrationResponse, String> {
    let st = state.inner().clone();
    let app_for_task = app.clone();

    tauri::async_runtime::spawn_blocking(move || {
        if st.is_runtime_blocked_for_shutdown() {
            return Err("应用正在退出或更新，已拒绝自动识调".to_string());
        }
        let settings = st.settings.lock().map_err(|e| e.to_string())?.clone();
        let ref_inst = if let Some(ref_id) = reference_instrument_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            st.registry
                .lock()
                .map_err(|e| e.to_string())?
                .get(ref_id)
                .cloned()
        } else {
            None
        };
        let key_driver = SafeKeyGuard::new(BoxedKeyDriver(create_default_key_driver()));
        if let Err(err) = key_driver.focus_target_window(&settings.target_process_name) {
            let msg = format_platform_error(err);
            st.logger.warn(&format!(
                "calibrate_scene_key: failed to focus target window '{}': {}",
                settings.target_process_name, msg
            ));
            emit_overlay_banner(
                &app_for_task,
                msg.clone(),
                "danger",
                "focus_target_failed",
                status_params([("process", settings.target_process_name.clone())]),
            );
            return Err(msg);
        }
        thread::sleep(Duration::from_millis(150));

        if st.is_runtime_blocked_for_shutdown() {
            return Err("应用正在退出或更新，已取消自动识调".to_string());
        }

        if let Ok(mut pst) = st.playback_state.lock() {
            *pst = PlaybackState::Calibrating;
        }
        st.set_live_status("识调中", "calibrating", None);
        emit_playback_snapshot(&app_for_task, &st);

        let audio_source = create_default_audio_source();
        let key0 = settings.keys_15[0].clone();
        let capture_res = run_calibration_capture_with_session(
            &st,
            audio_source.as_ref(),
            settings.sync.audio_device_id.as_deref(),
            &key_driver,
            &key0,
        );

        let was_cancelled = st.is_runtime_blocked_for_shutdown()
            || st.calibration_cancel_flag.load(Ordering::SeqCst);
        if let Ok(mut pst) = st.playback_state.lock() {
            *pst = PlaybackState::Idle;
        }
        if !was_cancelled {
            st.set_live_status("待机中", "idle", None);
            emit_playback_snapshot(&app_for_task, &st);
        }

        let (pcm, sr) = match capture_res {
            Ok(res) => {
                if was_cancelled {
                    let cancel_msg = "自动识调已取消".to_string();
                    st.logger.info("calibrate_scene_key: cancelled");
                    return Err(cancel_msg);
                }
                res
            }
            Err(err) => {
                if was_cancelled {
                    let cancel_msg = "自动识调已取消".to_string();
                    st.logger.info("calibrate_scene_key: cancelled");
                    return Err(cancel_msg);
                }
                let raw_err = format_platform_error(err);
                let err_msg = format!("系统音频回环采集失败：{}", raw_err);
                st.logger
                    .warn(&format!("calibrate_scene_key: {}", err_msg));
                emit_overlay_banner(
                    &app_for_task,
                    err_msg.clone(),
                    "danger",
                    "calibrate_audio_capture_failed",
                    status_params([("error", raw_err)]),
                );
                return Err(err_msg);
            }
        };

        let det = match detect_pitch_yin_robust(&pcm, sr) {
            Ok(pitch) => pitch,
            Err(CalibrationError::SilentAudio { peak, rms }) => {
                let peak_str = format!("{:.4}", peak);
                let msg = format!(
                    "未检测到游戏音频（峰值 {}），请确认系统输出设备选择正确且《光·遇》未静音",
                    peak_str
                );
                st.logger.warn(&format!(
                    "calibrate_scene_key: silent audio (peak={:.5}, rms={:.5}, sr={})",
                    peak, rms, sr
                ));
                emit_overlay_banner(
                    &app_for_task,
                    msg.clone(),
                    "danger",
                    "calibrate_silent_audio",
                    status_params([("peak", peak_str)]),
                );
                return Err(msg);
            }
            Err(CalibrationError::TooNoisyOrUnstable {
                peak,
                rms,
                best_confidence,
            }) => {
                let conf_str = format!("{:.0}", best_confidence * 100.0);
                let msg = format!(
                    "环境噪音偏大或琴声不够稳定（置信度 {}%），建议前往安静区域再试",
                    conf_str
                );
                st.logger.warn(&format!(
                    "calibrate_scene_key: noisy/unstable pitch (peak={:.4}, rms={:.4}, best_conf={:.3}, sr={})",
                    peak, rms, best_confidence, sr
                ));
                emit_overlay_banner(
                    &app_for_task,
                    msg.clone(),
                    "danger",
                    "calibrate_noisy_audio",
                    status_params([("confidence", conf_str)]),
                );
                return Err(msg);
            }
        };

        // Persist calibrated scene key atomically under config_write_lock so concurrent
        // save_settings updates cannot be overwritten by a stale snapshot.
        // Normalize scene_octave_offset relative to reference instrument (0 when unattributed)
        // so the calibration instrument's register is never baked onto all anchor tracks (#75).
        let normalized_octave_offset =
            normalize_scene_octave_offset(det.octave, ref_inst.as_ref());
        let saved_settings = update_settings_in_state(&st, |s| {
            s.sync.detected_scene_key = det.key_index;
            s.sync.detected_scene_octave = det.octave;
            s.sync.scene_octave_offset = normalized_octave_offset;
        })
        .map_err(|e| format!("保存校 Key 配置 settings.json 失败: {}", e))?;
        let _ = app_for_task.emit("skyduet://settings-updated", &saved_settings);

        let hz_str = format!("{:.1}", det.f0_hz);
        let conf_str = format!("{:.0}", det.confidence * 100.0);
        emit_overlay_banner(
            &app_for_task,
            format!(
                "校 Key 成功：{} 大调（八度 {} · {}Hz · 置信度 {}%）",
                det.key_name, det.octave, hz_str, conf_str
            ),
            "success",
            "calibrate_success",
            status_params([
                ("key", det.key_name.to_string()),
                ("octave", det.octave.to_string()),
                ("hz", hz_str),
                ("confidence", conf_str),
            ]),
        );

        st.logger.info(&format!(
            "Scene key calibrated: {} (octave {}, normalized_offset={}, ref_inst={:?}, f0={:.2}Hz, conf={:.3}, sr={})",
            det.key_name,
            det.octave,
            normalized_octave_offset,
            ref_inst.as_ref().map(|i| i.id.as_str()),
            det.f0_hz,
            det.confidence,
            sr
        ));

        Ok(CalibrationResponse {
            f0_hz: (det.f0_hz * 100.0).round() / 100.0,
            confidence: (det.confidence * 1000.0).round() / 1000.0,
            key_index: det.key_index,
            key_name: det.key_name.to_string(),
            octave: det.octave,
        })
    })
    .await
    .map_err(|e| format!("校 Key 任务执行异常: {}", e))?
}

/// Resolves and strictly validates the target instrument ID for auto-sampling,
/// canonicalizing legacy aliases (e.g. `drum_large` -> `drum_fortune`) and determining
/// whether pitch/base-octave detection should run (skipped for unpitched 8-key percussion).
fn resolve_sampler_target(
    state: &SharedAppState,
    instrument_id: &str,
    key_count: u8,
) -> Result<(String, bool, bool), String> {
    let trimmed = instrument_id.trim();
    let (resolved_id, known_supports_sustain, detect_pitch) = {
        let reg = state.registry.lock().map_err(|e| e.to_string())?;
        if let Some(inst) = reg.get(trimmed) {
            let detect_pitch = inst.archetype != InstrumentArchetype::Unpitched8KeyPercussion;
            (inst.id.clone(), inst.supports_sustain, detect_pitch)
        } else {
            (trimmed.to_string(), false, key_count != 8)
        }
    };
    validate_instrument_id(&resolved_id).map_err(format_platform_error)?;
    Ok((resolved_id, known_supports_sustain, detect_pitch))
}

/// Post-processes an auto-sampler run against the in-memory instrument registry and persists
/// updated base-octave metadata for custom 15-key instruments to `custom_instruments.json`.
///
/// Issue #32 & #50 product rules (`INV-3`):
/// - `supports_sustain` / `archetype` is a fixed instrument attribute (pre-calibrated for
///   all 37 built-ins, explicitly chosen by user for custom instruments) and is NEVER
///   overwritten by auto-sampling, nor is `instrument_overrides.json` written.
/// - Built-in instruments are also protected against `base_octave` overwrites.
/// - Only custom 15-key instruments may adopt a valid `detected_octave` (1..=5); when
///   changed, the updated custom instruments list is written atomically under
///   `config_write_lock -> registry` lock order (releasing `registry` before disk I/O).
///
/// Returns `(resolved_id, effective_sustain, custom_registry_updated)`.
fn apply_auto_sampler_outcome(
    state: &SharedAppState,
    instrument_id: &str,
    res: &AutoSampleResult,
) -> Result<(String, bool, bool), String> {
    let _write_guard = state.config_write_lock.lock().map_err(|e| e.to_string())?;
    let (resolved_id, effective_sustain, pending_update) = {
        let reg = state.registry.lock().map_err(|e| e.to_string())?;
        let Some(mut inst) = reg.get(instrument_id).cloned() else {
            return Ok((instrument_id.to_string(), false, false));
        };
        let resolved_id = inst.id.clone();
        let effective_sustain = inst.supports_sustain;
        if reg.is_builtin(&resolved_id) {
            return Ok((resolved_id, effective_sustain, false));
        }

        let prev_oct = inst.base_octave;
        let prev_min = inst.min_midi_c;
        let prev_max = inst.max_midi_c;
        let prev_verified = inst.verified_on_steam;

        if let Some(oct) = res.detected_octave {
            if (1..=5).contains(&oct)
                && inst.key_count == 15
                && inst.archetype != InstrumentArchetype::Unpitched8KeyPercussion
            {
                inst.base_octave = oct as u8;
                inst.min_midi_c = (oct as u8 + 1) * 12;
                inst.max_midi_c = inst.min_midi_c + 24;
            }
        }
        inst.verified_on_steam = cfg!(target_os = "windows");

        let changed = inst.base_octave != prev_oct
            || inst.min_midi_c != prev_min
            || inst.max_midi_c != prev_max
            || inst.verified_on_steam != prev_verified;

        if changed {
            let mut staged = reg.clone();
            staged.register_custom(inst.clone());
            let custom_only = staged.list_custom_only();
            (resolved_id, effective_sustain, Some((inst, custom_only)))
        } else {
            (resolved_id, effective_sustain, None)
        }
    };

    let Some((updated_inst, custom_only)) = pending_update else {
        return Ok((resolved_id, effective_sustain, false));
    };

    // Persist to disk BEFORE committing to in-memory registry (registry lock is already released).
    let custom_path = state.data_dir.join("custom_instruments.json");
    let json = serde_json::to_string_pretty(&custom_only)
        .map_err(|e| format!("序列化自定义乐器配置失败: {}", e))?;
    write_file_atomic(&custom_path, json.as_bytes())
        .map_err(|e| format!("写入 custom_instruments.json 失败: {}", e))?;

    let mut reg = state.registry.lock().map_err(|e| e.to_string())?;
    reg.register_custom(updated_inst);
    Ok((resolved_id, effective_sustain, true))
}

#[tauri::command]
async fn run_auto_sampler_cmd(
    app: AppHandle,
    instrument_id: String,
    key_count: u8,
    state: State<'_, SharedAppState>,
) -> Result<AutoSampleResult, String> {
    let st = state.inner().clone();
    let app_for_task = app.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let (resolved_id, known_supports_sustain, detect_pitch) =
            resolve_sampler_target(&st, &instrument_id, key_count)?;
        let sampler_guard = st.try_acquire_sampler()?;

        let settings = st.settings.lock().map_err(|e| e.to_string())?.clone();
        let sampler_options = AutoSamplerOptions {
            known_supports_sustain: Some(known_supports_sustain),
            detect_pitch,
            cancel_flag: Some(Arc::clone(&st.sampler_cancel_flag)),
        };
        let key_labels: Vec<String> = if key_count == 8 {
            settings.keys_8.to_vec()
        } else {
            settings.keys_15.to_vec()
        };
        let samples_dir = st.samples_dir();

        let driver = SafeKeyGuard::new(BoxedKeyDriver(create_default_key_driver()));
        if let Err(err) = driver.focus_target_window(&settings.target_process_name) {
            let msg = format_platform_error(err);
            st.logger.warn(&format!(
                "run_auto_sampler_cmd: failed to focus target window '{}': {}",
                settings.target_process_name, msg
            ));
            drop(sampler_guard);
            emit_overlay_banner(
                &app_for_task,
                msg.clone(),
                "danger",
                "focus_target_failed",
                status_params([("process", settings.target_process_name.clone())]),
            );
            return Err(msg);
        }
        if st.sampler_cancel_flag.load(Ordering::SeqCst) || st.is_runtime_blocked_for_shutdown() {
            drop(sampler_guard);
            emit_overlay_banner(
                &app_for_task,
                "自动采音已取消",
                "danger",
                "sampler_cancelled",
                None,
            );
            return Err("自动采音已取消".to_string());
        }
        thread::sleep(Duration::from_millis(150));
        if st.sampler_cancel_flag.load(Ordering::SeqCst) || st.is_runtime_blocked_for_shutdown() {
            drop(sampler_guard);
            emit_overlay_banner(
                &app_for_task,
                "自动采音已取消",
                "danger",
                "sampler_cancelled",
                None,
            );
            return Err("自动采音已取消".to_string());
        }

        let audio = create_default_audio_source();
        let fast_mode = !cfg!(target_os = "windows");

        let res = match run_auto_sampler_with_options(
            &resolved_id,
            &key_labels,
            &driver,
            &*audio,
            settings.sync.audio_device_id.as_deref(),
            &samples_dir,
            fast_mode,
            sampler_options,
            |ev| {
                let _ = app_for_task.emit("skyduet://sampler-progress", &ev);
            },
        ) {
            Ok(r) => r,
            Err(err) => {
                let msg = format_platform_error(err);
                st.logger.warn(&format!(
                    "run_auto_sampler_cmd failed for '{}': {}",
                    resolved_id, msg
                ));
                let was_cancelled = st.sampler_cancel_flag.load(Ordering::SeqCst);
                drop(sampler_guard);
                if was_cancelled {
                    emit_overlay_banner(
                        &app_for_task,
                        "自动采音已取消",
                        "danger",
                        "sampler_cancelled",
                        None,
                    );
                } else {
                    emit_overlay_banner(
                        &app_for_task,
                        format!("自动采音失败：{}", msg),
                        "danger",
                        "sampler_failed",
                        status_params([("error", msg.clone())]),
                    );
                }
                return Err(msg);
            }
        };

        let (final_id, effective_sustain, custom_updated) =
            match apply_auto_sampler_outcome(&st, &resolved_id, &res) {
                Ok(outcome) => outcome,
                Err(err) => {
                    st.logger.warn(&format!(
                        "run_auto_sampler_cmd: failed to persist custom instrument '{}': {}",
                        resolved_id, err
                    ));
                    drop(sampler_guard);
                    emit_overlay_banner(
                        &app_for_task,
                        format!("自动采音保存失败：{}", err),
                        "danger",
                        "sampler_save_failed",
                        status_params([("error", err.clone())]),
                    );
                    return Err(err);
                }
            };

        drop(sampler_guard);

        export_inventory_best_effort(&st, "auto_sampler");

        if custom_updated {
            let _ = app_for_task.emit("skyduet://instruments-updated", ());
        }

        let sustain_desc = if effective_sustain {
            "支持延音"
        } else {
            "单音衰减"
        };
        emit_overlay_banner(
            &app_for_task,
            format!(
                "采音完成：{} 键 · {}Hz（{}）",
                res.key_count, res.sample_rate, sustain_desc
            ),
            "success",
            "sampler_completed",
            status_params([
                ("keyCount", res.key_count.to_string()),
                ("sampleRate", res.sample_rate.to_string()),
                (
                    "sustain",
                    if effective_sustain { "true" } else { "false" }.to_string(),
                ),
            ]),
        );

        st.logger.info(&format!(
            "Auto-sampler completed for {} ({} keys, {}Hz, sustain={}, custom_updated={}, {} bytes)",
            final_id, res.key_count, res.sample_rate, effective_sustain, custom_updated, res.total_bytes
        ));

        Ok(res)
    })
    .await
    .map_err(|e| format!("自动采音任务执行异常: {}", e))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn start_playback_cmd(
    app: AppHandle,
    report: TrackMappingReport,
    speed: f64,
    armed_audio_sync: bool,
    anchor_first_key: Option<u8>,
    anchor_time_ms: Option<u64>,
    anchor_instrument_id: Option<String>,
    state: State<'_, SharedAppState>,
) -> Result<(), String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if st.is_runtime_blocked_for_shutdown() {
            return Err("应用正在退出或更新，已拒绝启动演奏".to_string());
        }
        let settings = st.settings.lock().map_err(|e| e.to_string())?.clone();

        // Issue #75: resolve anchor track's actual instrument & target frequency BEFORE focusing
        // the game window or entering Armed state, so unpitched percussion / invalid pitch anchors
        // fail fast with a clear localized hint instead of waiting 15s for timeout.
        let resolved_sync_target = if armed_audio_sync {
            let anchor_summary = {
                let proj_guard = st.active_project.lock().map_err(|e| e.to_string())?;
                proj_guard
                    .as_ref()
                    .and_then(|p| p.tracks.iter().find(|t| t.is_anchor_track))
                    .map(|t| AnchorTrackSummary {
                        instrument_id: t.mapping.target_instrument_id.clone(),
                        mode: t.mapping.mode,
                    })
            };
            let target = {
                let reg = st.registry.lock().map_err(|e| e.to_string())?;
                resolve_armed_sync_target(
                    &reg,
                    anchor_summary.as_ref(),
                    anchor_instrument_id.as_deref(),
                    anchor_first_key,
                    &settings.sync,
                )
            };
            match target {
                ArmedSyncTarget::Ready {
                    instrument_id,
                    instrument_name_zh,
                    key_idx,
                    target_midi,
                    target_freq_hz,
                } => Some((
                    instrument_id,
                    instrument_name_zh,
                    key_idx,
                    target_midi,
                    target_freq_hz,
                )),
                ArmedSyncTarget::UnsupportedAnchor {
                    reason,
                    instrument_name_zh,
                    instrument_name_en,
                } => {
                    let (code, msg) = match reason {
                        ArmedSyncUnsupportedReason::UnpitchedPercussion => (
                            "armed_anchor_unpitched",
                            format!(
                                "基准轨乐器「{}」为无音高打击乐，无法音频对拍；请将旋律/有音高轨设为基准轨或改用手动起拍",
                                instrument_name_zh
                            ),
                        ),
                        ArmedSyncUnsupportedReason::InvalidKeyOrPitch => (
                            "armed_anchor_invalid_pitch",
                            format!(
                                "无法根据基准轨乐器「{}」换算有效对拍频点，请检查基准轨乐器配置或改用手动起拍",
                                instrument_name_zh
                            ),
                        ),
                    };
                    st.logger.warn(&format!(
                        "start_playback_cmd: armed audio sync rejected ({:?}, anchor_inst='{}'): {}",
                        reason, instrument_name_zh, msg
                    ));
                    emit_overlay_banner(
                        &app,
                        msg.clone(),
                        "danger",
                        code,
                        status_params([
                            ("instrument", instrument_name_zh),
                            ("instrumentEn", instrument_name_en),
                        ]),
                    );
                    return Err(msg);
                }
            }
        } else {
            None
        };

        // Issue #16: switch focus to Sky.exe before sending any playback keystrokes
        let focus_driver = SafeKeyGuard::new(BoxedKeyDriver(create_default_key_driver()));
        if let Err(err) = focus_game_window_before_input(
            &focus_driver,
            &settings.target_process_name,
            &st.logger,
            "start_playback_cmd",
        ) {
            emit_overlay_banner(
                &app,
                err.clone(),
                "danger",
                "focus_target_failed",
                status_params([("process", settings.target_process_name.clone())]),
            );
            return Err(err);
        }

        if st.is_runtime_blocked_for_shutdown() {
            return Err("应用正在退出或更新，已取消启动演奏".to_string());
        }

        // Issue #45: assign an isolated per-run stop token + monotonic run ID
        // (stops any previous run immediately without racy 25ms flag toggling).
        let (my_run_id, run_stop) = st.begin_new_playback_run()?;

        let inst_name = {
            let reg = st.registry.lock().map_err(|e| e.to_string())?;
            reg.get(&report.instrument_id)
                .map(|i| i.name_zh.clone())
                .unwrap_or_else(|| report.instrument_id.clone())
        };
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

        if let Ok(mut g) = st.live_track_name.lock() {
            *g = report.track_name.clone();
        }
        if let Ok(mut g) = st.live_instrument_name.lock() {
            *g = inst_name;
        }
        if let Ok(mut g) = st.live_total_ms.lock() {
            *g = total_ms;
        }
        if let Ok(mut g) = st.live_progress_ms.lock() {
            *g = 0;
        }
        if let Ok(mut ak) = st.live_active_keys.lock() {
            ak.clear();
        }
        if let Ok(mut g) = st.live_speed.lock() {
            *g = speed;
        }
        if armed_audio_sync {
            if let Ok(mut g) = st.playback_state.lock() {
                *g = PlaybackState::Armed;
            }
            st.set_live_status("音频对拍待命（等待基准轨首音）", "armed_waiting", None);
        } else {
            if let Ok(mut g) = st.playback_state.lock() {
                *g = PlaybackState::Playing;
            }
            st.set_live_status("演奏中", "playing", None);
        }
        emit_playback_snapshot(&app, &st);

        st.logger.info(&format!(
            "Playback started: track='{}', instrument='{}', armed_sync={}, speed={:.2}, run_id={}",
            report.track_name, report.instrument_id, armed_audio_sync, speed, my_run_id
        ));

        let active_keys = Arc::clone(&st.live_active_keys);
        let progress_ms = Arc::clone(&st.live_progress_ms);
        let pause_flag = Arc::clone(&st.pause_flag);

        let mut actions =
            build_action_timeline(&report.events, &key_labels, speed, &settings.humanize, 2026);
        let enforce_focus = settings.enforce_focus_guard && cfg!(target_os = "windows");
        let target_proc = settings.target_process_name.clone();
        let st_for_thread = st.clone();
        let app_for_thread = app.clone();

        thread::spawn(move || {
            if let Some((
                anchor_inst_id,
                _anchor_inst_name,
                anchor_key_idx,
                target_midi,
                target_freq,
            )) = resolved_sync_target
            {
                let t_anchor = anchor_time_ms.unwrap_or(0);
                let scaled_anchor_ms = ((t_anchor as f64) / speed.clamp(0.25, 2.0)).round() as u64;
                st_for_thread.logger.info(&format!(
                    "Audio-sync armed: anchor_inst='{}', key_idx={}, scene_key={}, octave_offset={}, target_midi={}, target_freq={:.2}Hz, scaled_anchor_ms={}",
                    anchor_inst_id,
                    anchor_key_idx,
                    settings.sync.detected_scene_key,
                    settings.sync.scene_octave_offset,
                    target_midi,
                    target_freq,
                    scaled_anchor_ms
                ));

                let audio = create_default_audio_source();
                let mut scanner = StreamingAudioSyncScanner::new(
                    target_freq,
                    scaled_anchor_ms,
                    settings.sync.user_offset_ms,
                );
                let mut sync_match: Option<AudioSyncMatch> = None;

                // Issue #46 & #75: continuously monitor a single WASAPI stream in 80ms chunks
                // with real sample-rate adaptation and overlap tail across chunks.
                let monitor_res = audio.monitor_mono_pcm_stream(
                    settings.sync.audio_device_id.as_deref(),
                    15_000,
                    80,
                    &run_stop,
                    &mut |chunk, actual_sr| {
                        if let Some(m) = scanner.push_chunk(chunk, actual_sr, Instant::now()) {
                            sync_match = Some(m);
                            true
                        } else {
                            false
                        }
                    },
                );

                if run_stop.load(Ordering::SeqCst) || !st_for_thread.is_playback_run_current(my_run_id) {
                    if st_for_thread.finish_playback_run_if_current(
                        my_run_id,
                        "已取消待命",
                        "armed_cancelled",
                        None,
                    ) {
                        emit_playback_snapshot(&app_for_thread, &st_for_thread);
                    }
                    return;
                }

                if let Err(err) = monitor_res {
                    let raw_err = format_platform_error(err);
                    let msg = format!("音频对拍流启动失败：{}", raw_err);
                    let err_params = status_params([("error", raw_err)]);
                    st_for_thread.logger.warn(&format!("armed_audio_sync: {}", msg));
                    if st_for_thread.finish_playback_run_if_current(
                        my_run_id,
                        &msg,
                        "armed_stream_failed",
                        err_params.clone(),
                    ) {
                        emit_playback_snapshot(&app_for_thread, &st_for_thread);
                        emit_overlay_banner(
                            &app_for_thread,
                            msg,
                            "danger",
                            "armed_stream_failed",
                            err_params,
                        );
                    }
                    return;
                }

                let Some(matched) = sync_match else {
                    if let Some(hint) = scanner.last_octave_mismatch() {
                        let delta_str = format!("{:+}", hint.octave_delta);
                        let detected_hz = format!("{:.0}", hint.detected_freq_hz);
                        let target_hz = format!("{:.0}", target_freq);
                        let msg = format!(
                            "待命超时：检测到偏移 {} 八度的琴声（{}Hz，期望 {}Hz），请核对基准轨乐器或重新校准",
                            delta_str, detected_hz, target_hz
                        );
                        let mismatch_params = status_params([
                            ("delta", delta_str),
                            ("detectedHz", detected_hz),
                            ("targetHz", target_hz),
                        ]);
                        st_for_thread.logger.warn(&format!(
                            "Audio-sync timed out with octave mismatch hint: anchor_inst='{}', target={:.1}Hz, detected={:.1}Hz ({:+} oct, snr={:.1})",
                            anchor_inst_id,
                            target_freq,
                            hint.detected_freq_hz,
                            hint.octave_delta,
                            hint.snr_ratio
                        ));
                        if st_for_thread.finish_playback_run_if_current(
                            my_run_id,
                            &msg,
                            "armed_timeout_octave_mismatch",
                            mismatch_params.clone(),
                        ) {
                            emit_playback_snapshot(&app_for_thread, &st_for_thread);
                            emit_overlay_banner(
                                &app_for_thread,
                                msg,
                                "danger",
                                "armed_timeout_octave_mismatch",
                                mismatch_params,
                            );
                        }
                    } else if st_for_thread.finish_playback_run_if_current(
                        my_run_id,
                        "待命超时（15s 未命中基准音），请重试或切手动起拍",
                        "armed_timeout",
                        None,
                    ) {
                        emit_playback_snapshot(&app_for_thread, &st_for_thread);
                    }
                    return;
                };

                st_for_thread.logger.info(&format!(
                    "Audio-sync anchor hit: sr={}Hz, clock_hit={}ms, clock_origin={}ms, alignment_delta={}ms",
                    matched.sample_rate,
                    matched.hit.clock_hit_ms,
                    matched.hit.clock_origin_ms,
                    matched.alignment_delta_ms
                ));

                if matched.alignment_delta_ms > 0 {
                    let target_start = matched.chunk_end_instant
                        + Duration::from_millis(matched.alignment_delta_ms as u64);
                    if !wait_interruptible_until(target_start, &run_stop) {
                        if st_for_thread.finish_playback_run_if_current(
                            my_run_id,
                            "已取消待命",
                            "armed_cancelled",
                            None,
                        ) {
                            emit_playback_snapshot(&app_for_thread, &st_for_thread);
                        }
                        return;
                    }
                } else if matched.alignment_delta_ms < 0 {
                    let elapsed_ms = matched.chunk_end_instant.elapsed().as_millis() as i64;
                    let skip_ms = (-matched.alignment_delta_ms + elapsed_ms).max(0) as u64;
                    actions = shift_actions_for_skip(&actions, skip_ms);
                }

                if run_stop.load(Ordering::SeqCst)
                    || !st_for_thread.is_playback_run_current(my_run_id)
                {
                    if st_for_thread.finish_playback_run_if_current(
                        my_run_id,
                        "已取消待命",
                        "armed_cancelled",
                        None,
                    ) {
                        emit_playback_snapshot(&app_for_thread, &st_for_thread);
                    }
                    return;
                }

                if let Ok(mut pst) = st_for_thread.playback_state.lock() {
                    *pst = PlaybackState::Playing;
                }
                st_for_thread.set_live_status("演奏中", "playing", None);
                emit_playback_snapshot(&app_for_thread, &st_for_thread);
            }

            let driver = SafeKeyGuard::new(BoxedKeyDriver(create_default_key_driver()));
            let finished = run_timeline_blocking(
                &actions,
                &driver,
                &run_stop,
                &pause_flag,
                enforce_focus,
                &target_proc,
                Some(&active_keys),
                Some(&progress_ms),
            );
            let (final_msg, final_code) = if finished {
                ("本轨演奏完成", "playback_finished")
            } else {
                ("已急停并释放全部按键", "emergency_stopped")
            };
            if st_for_thread.finish_playback_run_if_current(
                my_run_id,
                final_msg,
                final_code,
                None,
            ) {
                emit_playback_snapshot(&app_for_thread, &st_for_thread);
            }
        });

        Ok(())
    })
    .await
    .map_err(|e| format!("启动演奏任务执行异常: {}", e))?
}

fn build_playback_snapshot(state: &SharedAppState) -> PlaybackSnapshot {
    let (status_message, status_code, status_params) = state.live_status_snapshot();
    PlaybackSnapshot {
        state: state
            .playback_state
            .lock()
            .map(|g| *g)
            .unwrap_or(PlaybackState::Idle),
        track_name: state
            .live_track_name
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default(),
        instrument_name: state
            .live_instrument_name
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default(),
        current_ms: state.live_progress_ms.lock().map(|g| *g).unwrap_or(0),
        total_ms: state.live_total_ms.lock().map(|g| *g).unwrap_or(0),
        speed: state.live_speed.lock().map(|g| *g).unwrap_or(1.0),
        active_keys: state
            .live_active_keys
            .lock()
            .map(|g| g.iter().copied().collect())
            .unwrap_or_default(),
        status_message,
        status_code,
        status_params,
    }
}

fn emit_playback_snapshot(app: &AppHandle, state: &SharedAppState) {
    let snap = build_playback_snapshot(state);
    let _ = app.emit("skyduet://playback-snapshot", &snap);
}

#[tauri::command]
fn toggle_pause_cmd(
    app: AppHandle,
    state: State<'_, SharedAppState>,
) -> Result<PlaybackState, String> {
    let cur = state.pause_flag.load(Ordering::SeqCst);
    state.pause_flag.store(!cur, Ordering::SeqCst);
    let next_state = {
        let mut st = state.playback_state.lock().map_err(|e| e.to_string())?;
        if !cur && *st == PlaybackState::Playing {
            *st = PlaybackState::Paused;
        } else if cur && *st == PlaybackState::Paused {
            *st = PlaybackState::Playing;
        }
        *st
    };
    match next_state {
        PlaybackState::Paused => state.set_live_status("已暂停", "paused", None),
        PlaybackState::Playing => state.set_live_status("演奏中", "playing", None),
        _ => {}
    }
    emit_playback_snapshot(&app, &state);
    Ok(next_state)
}

#[tauri::command]
fn emergency_stop_cmd(app: AppHandle, state: State<'_, SharedAppState>) -> Result<(), String> {
    state.trigger_emergency_stop("IPC emergency_stop_cmd triggered");
    emit_playback_snapshot(&app, &state);
    Ok(())
}

#[tauri::command]
fn get_playback_snapshot(state: State<'_, SharedAppState>) -> Result<PlaybackSnapshot, String> {
    Ok(build_playback_snapshot(&state))
}

#[tauri::command]
async fn set_overlay_visibility(
    app: AppHandle,
    state: State<'_, SharedAppState>,
    visible: bool,
) -> Result<(), String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        {
            let _guard = st
                .overlay_window_lock
                .lock()
                .map_err(|e| format!("overlay window lock poisoned: {}", e))?;
            if visible {
                ensure_overlay_allowed(&st)?;
                let win = ensure_overlay_window(&app)?;
                win.show().map_err(|e| e.to_string())?;
            } else if let Some(win) = app.get_webview_window("overlay") {
                let _ = win.set_ignore_cursor_events(false);
                let _ = win.hide();
            }
        }
        let _ = app.emit("skyduet://overlay-visibility", visible);
        Ok(())
    })
    .await
    .map_err(|e| format!("悬浮窗显示切换任务执行异常: {}", e))?
}

#[tauri::command]
async fn set_overlay_click_through(
    app: AppHandle,
    state: State<'_, SharedAppState>,
    ignore: bool,
) -> Result<(), String> {
    let lock = Arc::clone(&state.overlay_window_lock);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock
            .lock()
            .map_err(|e| format!("overlay window lock poisoned: {}", e))?;
        if let Some(win) = app.get_webview_window("overlay") {
            win.set_ignore_cursor_events(ignore)
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("切换悬浮窗点击穿透任务异常: {}", e))?
}

#[tauri::command]
async fn set_overlay_window_size(
    app: AppHandle,
    state: State<'_, SharedAppState>,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let lock = Arc::clone(&state.overlay_window_lock);
    let clamped_w = if width.is_finite() {
        width.clamp(240.0, 960.0)
    } else {
        408.0
    };
    let clamped_h = if height.is_finite() {
        height.clamp(48.0, 780.0)
    } else {
        68.0
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock
            .lock()
            .map_err(|e| format!("overlay window lock poisoned: {}", e))?;
        if let Some(win) = app.get_webview_window("overlay") {
            win.set_size(tauri::LogicalSize::new(clamped_w, clamped_h))
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("调整悬浮窗尺寸任务异常: {}", e))?
}

#[tauri::command]
async fn recover_overlay_window(
    app: AppHandle,
    state: State<'_, SharedAppState>,
) -> Result<(), String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        {
            let _guard = st
                .overlay_window_lock
                .lock()
                .map_err(|e| format!("overlay window lock poisoned: {}", e))?;
            ensure_overlay_allowed(&st)?;
            let win = ensure_overlay_window(&app)?;
            let _ = win.set_ignore_cursor_events(false);
            let _ = win.unminimize();
            win.show().map_err(|e| e.to_string())?;
        }
        let _ = app.emit("skyduet://overlay-visibility", true);
        let _ = app.emit("skyduet://hotkey", "recover_overlay");
        emit_overlay_banner(
            &app,
            "悬浮窗已恢复并解除点击穿透",
            "success",
            "overlay_recovered",
            None,
        );
        st.logger
            .info("Recovered overlay window (click-through disabled and shown)");
        Ok(())
    })
    .await
    .map_err(|e| format!("恢复悬浮窗任务执行异常: {}", e))?
}

#[tauri::command]
fn get_hotkey_statuses(
    state: State<'_, SharedAppState>,
) -> Result<Vec<HotkeyRegistrationStatus>, String> {
    let statuses = state.hotkey_statuses.lock().map_err(|e| e.to_string())?;
    Ok(statuses.clone())
}

#[tauri::command]
fn is_running_as_admin() -> bool {
    is_process_elevated()
}

#[tauri::command]
fn get_platform_info() -> serde_json::Value {
    serde_json::json!({
        "os": std::env::consts::OS,
        "isWindows": cfg!(target_os = "windows"),
        "keyNames": KEY_NAMES
    })
}

fn reveal_in_file_manager(path: &std::path::Path) {
    #[cfg(target_os = "windows")]
    {
        let arg = format!("/select,{}", path.display());
        let _ = std::process::Command::new("explorer").arg(arg).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open")
            .arg("-R")
            .arg(path)
            .spawn();
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let target = path.parent().unwrap_or(path);
        let _ = std::process::Command::new("xdg-open").arg(target).spawn();
    }
}

#[tauri::command]
fn get_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
async fn check_for_updates(
    state: State<'_, SharedAppState>,
    app: AppHandle,
    include_prereleases: Option<bool>,
) -> Result<UpdateCheckResult, String> {
    let current_version = app.package_info().version.to_string();
    let include = match include_prereleases {
        Some(v) => v,
        None => state
            .settings
            .lock()
            .map(|s| s.include_prereleases)
            .unwrap_or(true),
    };
    let logger = Arc::clone(&state.logger);

    tauri::async_runtime::spawn_blocking(move || {
        logger.info(&format!(
            "Checking for updates (current_version={}, include_prereleases={})",
            current_version, include
        ));

        let result = fetch_latest_release(&current_version, include);

        match &result {
            Ok(info) => {
                logger.info(&format!(
                    "Update check finished: current={}, latest={}, has_update={}, prerelease={}",
                    info.current_version, info.latest_version, info.has_update, info.is_prerelease
                ));
            }
            Err(err) => {
                logger.warn(&format!("Update check failed: {}", err));
            }
        }

        result
    })
    .await
    .map_err(|e| format!("检查更新任务执行异常: {}", e))?
}

/// Arguments passed to the Tauri 2 NSIS installer for passive in-place upgrade and auto-restart:
/// `/P` passive progress UI, `/UPDATE` skip uninstall confirmation & preserve app data,
/// `/R` relaunch updated app via `RunAsUser` upon completion.
fn build_nsis_update_args() -> [&'static str; 3] {
    ["/P", "/UPDATE", "/R"]
}

fn panic_payload_to_string(payload: Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic".to_string()
    }
}

/// Runs an update download/install task while holding `guard`, guaranteeing `update_running`
/// is released BEFORE any terminal `UpdateProgressEvent` (`completed` / `failed` / `cancelled`
/// / `launching`) is emitted, and catching panics so the frontend never deadlocks.
fn run_guarded_update_task<W, E>(
    guard: AtomicFlagGuard,
    logger: Option<&Arc<AppLogger>>,
    work: W,
    emit_final: E,
) -> Result<String, String>
where
    W: FnOnce() -> Result<(String, UpdateProgressEvent), (String, UpdateProgressEvent)>,
    E: FnOnce(UpdateProgressEvent),
{
    let outcome = {
        let _guard = guard;
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
    };
    match outcome {
        Ok(Ok((saved_path, ev))) => {
            emit_final(ev);
            Ok(saved_path)
        }
        Ok(Err((err, ev))) => {
            emit_final(ev);
            Err(err)
        }
        Err(payload) => {
            let detail = panic_payload_to_string(payload);
            let msg = format!("更新下载任务发生内部异常：{}", detail);
            if let Some(log) = logger {
                log_warn_nonblocking(log, format!("Update download worker panicked: {}", detail));
            }
            emit_final(UpdateProgressEvent {
                stage: "failed".to_string(),
                percent: 0,
                downloaded_bytes: 0,
                total_bytes: 0,
                message: msg.clone(),
                saved_path: None,
            });
            Err(msg)
        }
    }
}

#[tauri::command]
async fn download_and_install_update(
    state: State<'_, SharedAppState>,
    app: AppHandle,
    asset_name: String,
    download_url: String,
    sha256sums_url: String,
    auto_launch: bool,
) -> Result<String, String> {
    if state.is_runtime_blocked_for_shutdown() {
        return Err("应用正在退出或更新，无法启动更新下载".to_string());
    }
    if state
        .update_running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("已有更新下载任务正在进行中，请稍候或先取消".to_string());
    }
    let running_guard = AtomicFlagGuard(Arc::clone(&state.update_running));
    state.update_cancel.store(false, Ordering::SeqCst);
    if state.is_runtime_blocked_for_shutdown() {
        state.update_cancel.store(true, Ordering::SeqCst);
        drop(running_guard);
        return Err("应用正在退出或更新，无法启动更新下载".to_string());
    }

    let st = state.inner().clone();
    let app_for_task = app.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let logger = Arc::clone(&st.logger);
        let emit_app = app_for_task.clone();
        let mut reveal_path: Option<PathBuf> = None;
        let mut exit_for_nsis = false;

        let res = run_guarded_update_task(
            running_guard,
            Some(&logger),
            || {
                st.logger.info(&format!(
                    "Starting update download: asset='{}', auto_launch={}",
                    asset_name, auto_launch
                ));

                let download_res = download_and_verify_update(
                    &st.data_dir,
                    &asset_name,
                    &download_url,
                    &sha256sums_url,
                    &st.update_cancel,
                    |ev| {
                        let _ = app_for_task.emit("skyduet://update-progress", &ev);
                    },
                );

                let verified_path = match download_res {
                    Ok(path) => path,
                    Err(err) => {
                        let stage = if st.update_cancel.load(Ordering::SeqCst) {
                            "cancelled"
                        } else {
                            "failed"
                        };
                        st.logger
                            .warn(&format!("Update download ended (stage={}): {}", stage, err));
                        return Err((
                            err.clone(),
                            UpdateProgressEvent {
                                stage: stage.to_string(),
                                percent: 0,
                                downloaded_bytes: 0,
                                total_bytes: 0,
                                message: err,
                                saved_path: None,
                            },
                        ));
                    }
                };

                let saved_path_str = verified_path.to_string_lossy().to_string();
                let file_size = fs::metadata(&verified_path).map(|m| m.len()).unwrap_or(0);
                let is_exe = verified_path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .map(|ext| ext.eq_ignore_ascii_case("exe"))
                    .unwrap_or(false);

                if cfg!(target_os = "windows") && auto_launch && is_exe {
                    st.logger.info(&format!(
                        "SHA-256 verified, shutting down runtime before launching Windows installer: {}",
                        saved_path_str
                    ));

                    let launching_event = UpdateProgressEvent {
                        stage: "launching".to_string(),
                        percent: 100,
                        downloaded_bytes: file_size,
                        total_bytes: file_size,
                        message: "SHA-256 校验通过，正在启动安装程序并退出当前版本..."
                            .to_string(),
                        saved_path: Some(saved_path_str.clone()),
                    };
                    let _ = app_for_task.emit("skyduet://update-progress", &launching_event);

                    // Phase 1 (reversible): guard launch window with RAII `update_launching`,
                    // quiesce playback/sampler/calibration, and narrow `overlay_window_lock` to
                    // only wrap `destroy_overlay()` BEFORE spawning the NSIS installer.
                    // Phase 2: latch irreversible app_shutting_down & hotkey_shutdown ONLY after
                    // spawn() succeeds, so a blocked/failed spawn keeps the live app usable.
                    if let Err(e) = quiesce_and_spawn_update_installer(
                        &st,
                        "Launching NSIS installer for app update",
                        || {
                            if let Some(overlay) = app_for_task.get_webview_window("overlay") {
                                let _ = overlay.destroy();
                            }
                        },
                        || {
                            std::process::Command::new(&verified_path)
                                .args(build_nsis_update_args())
                                .spawn()
                                .map(|_| ())
                        },
                    ) {
                        let err_msg = format!("拉起安装程序失败: {}", e);
                        log_warn_nonblocking(
                            &st.logger,
                            format!("Failed to spawn verified NSIS installer: {}", e),
                        );
                        reveal_path = Some(verified_path);
                        return Err((
                            err_msg.clone(),
                            UpdateProgressEvent {
                                stage: "failed".to_string(),
                                percent: 0,
                                downloaded_bytes: file_size,
                                total_bytes: file_size,
                                message: err_msg,
                                saved_path: Some(saved_path_str),
                            },
                        ));
                    }

                    exit_for_nsis = true;
                    Ok((saved_path_str, launching_event))
                } else {
                    st.logger.info(&format!(
                        "SHA-256 verified, update package saved at: {}",
                        saved_path_str
                    ));
                    reveal_path = Some(verified_path);
                    Ok((
                        saved_path_str.clone(),
                        UpdateProgressEvent {
                            stage: "completed".to_string(),
                            percent: 100,
                            downloaded_bytes: file_size,
                            total_bytes: file_size,
                            message: "更新包已下载并通过 SHA-256 校验，已打开所在目录".to_string(),
                            saved_path: Some(saved_path_str),
                        },
                    ))
                }
            },
            move |final_event| {
                if final_event.stage != "launching" {
                    let _ = emit_app.emit("skyduet://update-progress", &final_event);
                }
            },
        );

        if let Some(path) = reveal_path {
            reveal_in_file_manager(&path);
        }
        if exit_for_nsis {
            let app_for_exit = app_for_task.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(150));
                app_for_exit.exit(0);
            });
        }

        res
    })
    .await
    .map_err(|e| format!("更新下载任务执行异常: {}", e))?
}

#[tauri::command]
fn cancel_update_download(state: State<'_, SharedAppState>) -> Result<(), String> {
    state.update_cancel.store(true, Ordering::SeqCst);
    log_warn_nonblocking(
        &state.logger,
        "IPC cancel_update_download triggered: cancelling active update download",
    );
    Ok(())
}

struct AtomicFlagGuard(Arc<AtomicBool>);

impl Drop for AtomicFlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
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
    fn focus_target_window(
        &self,
        process_name: &str,
    ) -> Result<(), skyduet_platform::driver::PlatformError> {
        self.0.focus_target_window(process_name)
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

const DEFAULT_HOTKEY_ACTIONS: [&str; 7] = [
    "calibrate_key",
    "toggle_overlay",
    "toggle_click_through",
    "play_or_arm",
    "emergency_stop",
    "prev_track",
    "next_track",
];

fn default_global_shortcuts() -> [(&'static str, Shortcut, &'static str); 7] {
    [
        (
            "F7",
            Shortcut::new(None, Code::F7),
            DEFAULT_HOTKEY_ACTIONS[0],
        ),
        (
            "F8",
            Shortcut::new(None, Code::F8),
            DEFAULT_HOTKEY_ACTIONS[1],
        ),
        (
            "Alt+L",
            Shortcut::new(Some(Modifiers::ALT), Code::KeyL),
            DEFAULT_HOTKEY_ACTIONS[2],
        ),
        (
            "F9",
            Shortcut::new(None, Code::F9),
            DEFAULT_HOTKEY_ACTIONS[3],
        ),
        (
            "F10",
            Shortcut::new(None, Code::F10),
            DEFAULT_HOTKEY_ACTIONS[4],
        ),
        (
            "Alt+[",
            Shortcut::new(Some(Modifiers::ALT), Code::BracketLeft),
            DEFAULT_HOTKEY_ACTIONS[5],
        ),
        (
            "Alt+]",
            Shortcut::new(Some(Modifiers::ALT), Code::BracketRight),
            DEFAULT_HOTKEY_ACTIONS[6],
        ),
    ]
}

fn should_dispatch_hotkey_action(state: &SharedAppState, action: &str) -> bool {
    action == "emergency_stop" || !state.is_runtime_blocked_for_shutdown()
}

fn dispatch_hotkey_action(app: &AppHandle, action: &str) {
    if action != "emergency_stop" {
        if let Some(state) = app.try_state::<SharedAppState>() {
            if !should_dispatch_hotkey_action(&state, action) {
                return;
            }
        }
    }
    match action {
        "emergency_stop" => {
            // Highest priority: stop directly in Rust backend before emitting event
            if let Some(state) = app.try_state::<SharedAppState>() {
                state.trigger_emergency_stop("Global hotkey F10 triggered emergency stop");
                emit_playback_snapshot(app, &state);
            }
            let _ = app.emit("skyduet://hotkey", "emergency_stop");
        }
        "toggle_overlay" => {
            // Issue #14, #26, #29 & #96: lazily create overlay off the main UI thread via
            // spawn_blocking (guarded by overlay_window_lock) to avoid Windows WebView2
            // STA deadlock; never hide() here; if hidden/uncreated, ensure visible and
            // interactive, otherwise let frontend purely toggle expanded/compact without
            // mutating click-through lock state.
            let app_handle = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let state_opt = app_handle
                    .try_state::<SharedAppState>()
                    .map(|st| st.inner().clone());
                if let Some(ref st) = state_opt {
                    if st.is_runtime_blocked_for_shutdown() {
                        return;
                    }
                }
                let lock_opt = state_opt
                    .as_ref()
                    .map(|st| Arc::clone(&st.overlay_window_lock));
                let mut showed_overlay = false;
                let mut create_err: Option<String> = None;
                {
                    let _guard = lock_opt.as_ref().and_then(|l| l.lock().ok());
                    if state_opt
                        .as_ref()
                        .is_some_and(|st| st.is_runtime_blocked_for_shutdown())
                    {
                        return;
                    }
                    let needs_show = match app_handle.get_webview_window("overlay") {
                        Some(win) => !win.is_visible().unwrap_or(false),
                        None => true,
                    };
                    if needs_show {
                        match ensure_overlay_window(&app_handle) {
                            Ok(win) => {
                                let _ = win.set_ignore_cursor_events(false);
                                let _ = win.show();
                                showed_overlay = true;
                            }
                            Err(err) => {
                                create_err = Some(err);
                            }
                        }
                    }
                }
                if state_opt
                    .as_ref()
                    .is_some_and(|st| st.is_runtime_blocked_for_shutdown())
                {
                    return;
                }
                if showed_overlay {
                    let _ = app_handle.emit("skyduet://overlay-visibility", true);
                } else if let Some(err) = create_err {
                    if let Some(state) = app_handle.try_state::<SharedAppState>() {
                        state.logger.warn(&format!(
                            "Failed to lazily create overlay window on toggle_overlay: {}",
                            err
                        ));
                    }
                }
                let _ = app_handle.emit("skyduet://hotkey", "toggle_overlay");
            });
        }
        other => {
            let _ = app.emit("skyduet://hotkey", other);
        }
    }
}

fn handle_global_shortcut(app: &AppHandle, shortcut: &Shortcut, event_state: ShortcutState) {
    if event_state != ShortcutState::Pressed {
        return;
    }
    let shortcuts = default_global_shortcuts();
    let Some((_, _, action)) = shortcuts.iter().find(|(_, sc, _)| sc == shortcut) else {
        return;
    };

    let expected_mods = parse_hotkey_spec(action)
        .map(|(mods, _)| mods)
        .unwrap_or_else(HotkeyModifiers::none);
    let allowed = if let Some(state) = app.try_state::<SharedAppState>() {
        state
            .hotkey_guard
            .lock()
            .map(|mut guard| {
                guard.try_trigger_primary(action, expected_mods, expected_mods, Instant::now())
            })
            .unwrap_or(true)
    } else {
        true
    };
    if !allowed {
        return;
    }

    dispatch_hotkey_action(app, action);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .on_window_event(|window, event| match (window.label(), event) {
            ("main", tauri::WindowEvent::CloseRequested { .. }) => {
                let app = window.app_handle();
                if let Some(state) = app.try_state::<SharedAppState>() {
                    shutdown_runtime_before_exit(app, &state, "Main window closing", false);
                } else if let Some(overlay) = app.get_webview_window("overlay") {
                    let _ = overlay.destroy();
                }
            }
            ("main", tauri::WindowEvent::Destroyed) => {
                let app = window.app_handle();
                if let Some(state) = app.try_state::<SharedAppState>() {
                    state.mark_shutting_down("Main window destroyed");
                }
                app.exit(0);
            }
            ("overlay", tauri::WindowEvent::CloseRequested { api, .. }) => {
                api.prevent_close();
                let _ = window.set_ignore_cursor_events(false);
                let _ = window.hide();
                let _ = window
                    .app_handle()
                    .emit("skyduet://overlay-visibility", false);
            }
            _ => {}
        })
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    handle_global_shortcut(app, shortcut, event.state());
                })
                .build(),
        )
        .setup(|app| {
            let default_data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| PathBuf::from("./skyduet_data"));
            let data_dir =
                resolve_app_data_dir(std::env::var_os("SKYDUET_DATA_DIR"), default_data_dir);
            let state = SharedAppState::new(data_dir);

            let mut registered_count = 0usize;
            let mut statuses = Vec::with_capacity(default_global_shortcuts().len());
            for (label, shortcut, action) in default_global_shortcuts() {
                let native_registered = match app.global_shortcut().register(shortcut) {
                    Ok(()) => {
                        registered_count += 1;
                        true
                    }
                    Err(err) => {
                        state.logger.warn(&format!(
                            "Global shortcut '{}' registration failed (non-fatal): {}",
                            label, err
                        ));
                        false
                    }
                };
                statuses.push(HotkeyRegistrationStatus {
                    action: action.to_string(),
                    shortcut: label.to_string(),
                    native_registered,
                    fallback_active: cfg!(target_os = "windows"),
                });
            }
            if let Ok(mut guard) = state.hotkey_statuses.lock() {
                *guard = statuses;
            }
            state.logger.info(&format!(
                "Registered {}/{} default global shortcuts (fallback_polling={})",
                registered_count,
                default_global_shortcuts().len(),
                cfg!(target_os = "windows")
            ));

            #[cfg(target_os = "windows")]
            {
                let app_handle = app.handle().clone();
                let guard_arc = Arc::clone(&state.hotkey_guard);
                let shutdown = Arc::clone(&state.hotkey_shutdown);
                thread::spawn(move || {
                    let mut triggered: [&'static str; DEFAULT_HOTKEY_ACTIONS.len()] =
                        [""; DEFAULT_HOTKEY_ACTIONS.len()];
                    while !shutdown.load(Ordering::Relaxed) {
                        thread::sleep(Duration::from_millis(25));
                        if shutdown.load(Ordering::Relaxed) {
                            break;
                        }
                        let now = Instant::now();
                        let mut triggered_count = 0usize;
                        if let Ok(mut guard) = guard_arc.lock() {
                            for &action in &DEFAULT_HOTKEY_ACTIONS {
                                let Some((key_down, expected_mods, actual_mods)) =
                                    skyduet_platform::hotkeys::poll_hotkey_raw_windows(action)
                                else {
                                    continue;
                                };
                                if guard.poll_edge(
                                    action,
                                    key_down,
                                    expected_mods,
                                    actual_mods,
                                    now,
                                ) {
                                    triggered[triggered_count] = action;
                                    triggered_count += 1;
                                }
                            }
                        }
                        for &action in &triggered[..triggered_count] {
                            dispatch_hotkey_action(&app_handle, action);
                        }
                    }
                });
            }

            let state_for_inventory = state.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = state_for_inventory.project_store.ensure_inbox_dir();
                export_inventory_best_effort(&state_for_inventory, "startup");
            });

            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_instruments,
            register_custom_instrument,
            update_instrument_sustain,
            load_instrument_sample_pack,
            list_custom_instrument_icons,
            save_custom_instrument_icon,
            pick_and_save_custom_instrument_icon,
            pick_custom_instrument_icon_file,
            delete_custom_instrument_icon,
            list_sampled_instruments,
            read_sample_wav_base64,
            get_settings,
            save_settings,
            list_audio_devices,
            load_demo_project,
            import_score_base64,
            pick_and_import_score_file,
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
            set_overlay_window_size,
            recover_overlay_window,
            get_hotkey_statuses,
            is_running_as_admin,
            get_platform_info,
            get_app_version,
            check_for_updates,
            download_and_install_update,
            cancel_update_download,
            get_active_analysis,
            list_saved_projects,
            load_saved_project,
            delete_saved_project,
            toggle_project_favorite,
            toggle_song_favorite,
            rename_saved_project,
            rename_song,
            update_arrangement_meta,
            export_active_project_json,
            get_active_project_path,
            reload_active_project_from_disk,
            refresh_instrument_inventory,
            get_arranger_context_paths,
            scan_inbox_projects,
            get_github_token_status,
            save_github_token_cmd,
            prepare_diagnostic_issue_draft,
            submit_diagnostic_issue,
            open_external_url,
            get_drum_profiles,
            save_drum_profile,
            get_custom_realm_spots,
            save_custom_realm_spots,
            read_recent_logs,
            get_data_dir_path,
            open_data_dir,
            test_key_sequence,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SkyDuet desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delete_saved_project_in_state(
        state: &SharedAppState,
        project_id: &str,
    ) -> Result<Vec<SavedProjectMeta>, String> {
        delete_saved_project_in_state_with_active_flag(state, project_id).map(|(rem, _)| rem)
    }

    fn now_epoch_millis() -> u128 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    }

    #[test]
    fn test_default_global_shortcuts_unique_and_complete() {
        let list = default_global_shortcuts();
        assert_eq!(list.len(), 7);
        let actions: BTreeSet<&str> = list.iter().map(|(_, _, a)| *a).collect();
        assert_eq!(actions.len(), 7);
        assert!(actions.contains("calibrate_key"));
        assert!(actions.contains("toggle_overlay"));
        assert!(actions.contains("toggle_click_through"));
        assert!(actions.contains("play_or_arm"));
        assert!(actions.contains("emergency_stop"));
        assert!(actions.contains("prev_track"));
        assert!(actions.contains("next_track"));
        assert!(!actions.contains("toggle_guide"));
    }

    #[test]
    fn test_shared_app_state_emergency_stop_resets_state() {
        let dir = std::env::temp_dir().join("skyduet_desktop_state_test");
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());
        *state.playback_state.lock().unwrap() = PlaybackState::Playing;
        state.live_active_keys.lock().unwrap().insert(3);

        state.trigger_emergency_stop("unit test stop");
        assert!(state.stop_flag.load(Ordering::SeqCst));
        assert_eq!(*state.playback_state.lock().unwrap(), PlaybackState::Idle);
        assert!(state.live_active_keys.lock().unwrap().is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_validate_external_github_url_allowlist_and_injection_guard() {
        assert!(validate_external_github_url(
            "https://github.com/Chimelight/sky-duet/issues/new?title=Bug&labels=bug&body=hello%20world"
        )
        .is_ok());
        assert!(validate_external_github_url("http://github.com/Chimelight/sky-duet").is_err());
        assert!(validate_external_github_url("https://github.com.evil.com/phish").is_err());
        assert!(validate_external_github_url("https://example.com/foo").is_err());
        assert!(validate_external_github_url("https://github.com/a/b\" && calc.exe").is_err());
        assert!(validate_external_github_url("https://github.com/a/b\ncalc").is_err());
    }

    #[test]
    fn test_reload_active_project_from_disk_preserves_memory_on_corrupted_json() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_reload_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let demo_bytes = build_demo_midi_bytes();
        let original = MidiImporter
            .import_bytes("Original Safe Song", &demo_bytes)
            .unwrap();
        let meta = state
            .project_store
            .save_project(Some("reload_case"), &original, "F")
            .unwrap();
        *state.active_project_id.lock().unwrap() = Some(meta.id.clone());
        *state.active_project.lock().unwrap() = Some(original.clone());

        let disk_path = state
            .project_store
            .project_file_path(&meta.id)
            .expect("disk path must exist");

        // 1. Corrupt JSON externally -> reload must error AND leave active_project untouched
        fs::write(&disk_path, "{ broken json !!!").unwrap();
        let err = load_validated_active_project_from_disk(&state).unwrap_err();
        assert!(err.contains("JSON"));
        assert_eq!(
            state
                .active_project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .meta
                .title,
            "Original Safe Song"
        );

        // 2. Valid JSON but empty tracks -> must reject and preserve memory
        let mut empty_tracks = original.clone();
        empty_tracks.tracks.clear();
        fs::write(
            &disk_path,
            serde_json::to_string_pretty(&empty_tracks).unwrap(),
        )
        .unwrap();
        let err = load_validated_active_project_from_disk(&state).unwrap_err();
        assert!(err.contains("tracks"));
        assert_eq!(
            state
                .active_project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .tracks
                .len(),
            original.tracks.len()
        );

        // 3. Valid JSON with empty or unsupported schemaVersion -> must reject; 1.0/1.1/1.2 accepted
        let mut empty_schema = original.clone();
        empty_schema.schema_version = "   ".to_string();
        fs::write(
            &disk_path,
            serde_json::to_string_pretty(&empty_schema).unwrap(),
        )
        .unwrap();
        let err = load_validated_active_project_from_disk(&state).unwrap_err();
        assert!(err.contains("schemaVersion"));

        let mut unsupported_schema = original.clone();
        unsupported_schema.schema_version = "2.0".to_string();
        let unsupported_raw = serde_json::to_string_pretty(&unsupported_schema).unwrap();
        let unsupported_err = parse_and_validate_skyduet_json(&unsupported_raw).unwrap_err();
        assert!(unsupported_err.contains("2.0"));
        assert!(
            import_score_bytes_for_filename("bad.skyduet", unsupported_raw.as_bytes()).is_err()
        );

        for valid_ver in ["1.0", "1.1", "1.2"] {
            let mut valid_proj = original.clone();
            valid_proj.schema_version = valid_ver.to_string();
            let valid_raw = serde_json::to_string_pretty(&valid_proj).unwrap();
            let parsed = parse_and_validate_skyduet_json(&valid_raw).unwrap_or_else(|e| {
                panic!("schemaVersion '{}' must be accepted: {}", valid_ver, e)
            });
            assert_eq!(parsed.schema_version, valid_ver);
        }

        // 4. Valid externally edited JSON -> loads updated title cleanly
        let mut edited = original.clone();
        edited.meta.title = "Externally Edited Song".to_string();
        fs::write(&disk_path, serde_json::to_string_pretty(&edited).unwrap()).unwrap();
        let (reloaded_id, resolved_path, reloaded_project) =
            load_validated_active_project_from_disk(&state).unwrap();
        assert_eq!(reloaded_id, "reload_case");
        assert_eq!(resolved_path, disk_path);
        assert_eq!(reloaded_project.meta.title, "Externally Edited Song");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_build_diagnostic_draft_for_state_roundtrip() {
        let dir =
            std::env::temp_dir().join(format!("skyduet_desktop_diag_test_{}", now_epoch_millis()));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());
        state
            .logger
            .info("Simulated log with /Users/tester/secret.mid and ghp_SecretToken123456");

        let input = DiagnosticIssueInput {
            title: "Test feedback".to_string(),
            category: "enhancement".to_string(),
            module: "Settings".to_string(),
            description: "Please add more presets".to_string(),
        };
        let draft = build_diagnostic_draft_for_state(&input, &state).unwrap();
        assert_eq!(draft.labels, vec!["enhancement".to_string()]);
        assert!(draft.redacted_log_lines >= 2);
        assert!(!draft.body_markdown.contains("tester"));
        assert!(!draft.body_markdown.contains("ghp_SecretToken"));
        assert!(PathBuf::from(&draft.saved_report_path).is_file());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_decode_icon_base64_and_state_icon_store_roundtrip() {
        let raw = b"\x89PNG\r\n\x1a\ntest-icon";
        let bare = base64::engine::general_purpose::STANDARD.encode(raw);
        let data_url = format!("data:image/png;base64,{}", bare);

        assert_eq!(decode_icon_base64(&bare).unwrap(), raw);
        assert_eq!(decode_icon_base64(&data_url).unwrap(), raw);
        assert!(decode_icon_base64("data:image/png,not-base64").is_err());

        let dir =
            std::env::temp_dir().join(format!("skyduet_desktop_icon_test_{}", now_epoch_millis()));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let saved = state
            .instrument_icon_store
            .save_icon("piano_standard", "png", raw)
            .unwrap();
        assert_eq!(saved, data_url);
        let listed = state.instrument_icon_store.list_icon_data_urls().unwrap();
        assert_eq!(listed.get("piano_standard"), Some(&data_url));

        state
            .instrument_icon_store
            .remove_icon("piano_standard")
            .unwrap();
        assert!(state
            .instrument_icon_store
            .list_icon_data_urls()
            .unwrap()
            .is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_build_nsis_update_args_includes_passive_update_and_relaunch() {
        let args = build_nsis_update_args();
        assert_eq!(args, ["/P", "/UPDATE", "/R"]);
        assert!(args.contains(&"/P"));
        assert!(args.contains(&"/UPDATE"));
        assert!(args.contains(&"/R"));
    }

    #[test]
    fn test_legacy_audio_ai_skyduet_project_loads_and_analyzes_cleanly() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_legacy_audio_ai_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let bytes = build_demo_midi_bytes();
        let mut legacy_project = MidiImporter.import_bytes("Legacy AI Song", &bytes).unwrap();
        legacy_project.meta.source_type = "audio_ai".to_string();

        // Save as historical `.skyduet` JSON on disk and verify smooth reload + analysis (NG-6)
        let saved_meta = state
            .project_store
            .save_project(Some("legacy_ai_01"), &legacy_project, "C")
            .expect("legacy audio_ai project must persist");
        assert_eq!(saved_meta.source_type, "audio_ai");

        let reloaded = state
            .project_store
            .load_project("legacy_ai_01")
            .expect("legacy audio_ai project must deserialize cleanly");
        assert_eq!(reloaded.meta.source_type, "audio_ai");
        assert_eq!(reloaded.meta.title, "Legacy AI Song");
        assert!(!reloaded.tracks.is_empty());

        let analysis =
            analyze_project_for_state(reloaded, Some("legacy_ai_01".to_string()), &state)
                .expect("legacy audio_ai project must analyze cleanly");
        assert_eq!(analysis.project.meta.source_type, "audio_ai");
        assert!(!analysis.mapped_tracks.is_empty());
        assert!(analysis.best_hit_rate > 0.0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_single_track_solo_project_skips_mixdown_and_preserves_sustain() {
        use skyduet_core::model::{
            AccidentalPolicy, DuetClip, MappingMode, ProjectMeta, SourceKind, SourceNote,
            TrackMapping, TrackRole, TuningConfig, SCHEMA_VERSION,
        };

        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_single_track_solo_sustain_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let violin_track = Track {
            id: "track_violin".to_string(),
            name: "Violin Lead".to_string(),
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
            source_notes: vec![
                SourceNote {
                    time_ms: 0,
                    duration_ms: 900,
                    midi: Some(60),
                    gm_drum: None,
                    velocity: 100,
                },
                SourceNote {
                    time_ms: 1000,
                    duration_ms: 1200,
                    midi: Some(64),
                    gm_drum: None,
                    velocity: 96,
                },
            ],
        };

        let single_project = SkyDuetProject {
            schema_version: SCHEMA_VERSION.to_string(),
            meta: ProjectMeta {
                title: "Single Violin Solo".to_string(),
                source_type: "midi".to_string(),
                bpm: 120.0,
                duration_ms: 2500,
                song_id: None,
                song_title: None,
                artist: None,
                arrangement_label: None,
            },
            tuning: TuningConfig {
                target_key: 0,
                accidental_policy: AccidentalPolicy::NearestDiatonic,
            },
            duet_clip: DuetClip::full_song_for_duration(2500),
            tracks: vec![violin_track.clone()],
        };

        let single_analysis = build_project_analysis(single_project.clone(), &state)
            .expect("single-track solo analysis must succeed");
        assert!(
            single_analysis.solo_mixdown_report.is_none(),
            "single-track project must not emit a fake piano_standard solo_mixdown_report"
        );
        assert_eq!(single_analysis.mapped_tracks.len(), 1);
        let violin_report = &single_analysis.mapped_tracks[0];
        assert_eq!(violin_report.instrument_id, "violin_triumph");
        assert_eq!(violin_report.events.len(), 2);
        assert_eq!(violin_report.events[0].duration_ms, 900);
        assert_eq!(violin_report.events[1].duration_ms, 1200);

        // Multi-track solo project still generates solo_mixdown_report
        let mut second_track = violin_track;
        second_track.id = "track_harmony".to_string();
        second_track.name = "Harmony".to_string();
        second_track.role = TrackRole::Harmony;
        second_track.is_anchor_track = false;
        second_track.record_order = 2;

        let mut multi_project = single_project;
        multi_project.tracks.push(second_track);
        let multi_analysis = build_project_analysis(multi_project, &state)
            .expect("multi-track solo analysis must succeed");
        let mixdown = multi_analysis
            .solo_mixdown_report
            .expect("multi-track project must still generate solo_mixdown_report");
        assert!(mixdown.mapped_notes > 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_instrument_sustain_override_persistence_and_archetype_sync() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_sustain_override_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let state = SharedAppState::new(dir.clone());
        {
            let reg = state.registry.lock().unwrap();
            let ocarina = reg.get("ocarina").expect("ocarina must exist");
            assert!(!ocarina.supports_sustain);
            assert_eq!(
                ocarina.archetype,
                InstrumentArchetype::Melody15KeyNonsustain
            );
        }

        let reg_snap = state.registry.lock().unwrap().clone();
        save_instrument_sustain_override(&dir, "ocarina", true, &reg_snap).unwrap();
        save_instrument_sustain_override(&dir, "drum_fortune", true, &reg_snap).unwrap();

        let reloaded = SharedAppState::new(dir.clone());
        let reg = reloaded.registry.lock().unwrap();
        let ocarina = reg.get("ocarina").expect("ocarina must exist");
        assert!(ocarina.supports_sustain);
        assert_eq!(ocarina.archetype, InstrumentArchetype::Melody15KeySustain);

        let drum = reg.get("drum_fortune").expect("drum_fortune must exist");
        assert!(drum.supports_sustain);
        assert_eq!(drum.archetype, InstrumentArchetype::Unpitched8KeyPercussion);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_load_instrument_sample_pack_reads_native_sr_and_blocks_traversal() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_sample_pack_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let inst_dir = dir.join("ocarina");
        fs::create_dir_all(&inst_dir).unwrap();

        // Build minimal valid 48kHz 16-bit mono WAV
        let mut wav = Vec::new();
        let sr = 48_000u32;
        let data_bytes = 4u32;
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36u32 + data_bytes).to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&sr.to_le_bytes());
        wav.extend_from_slice(&(sr * 2).to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_bytes.to_le_bytes());
        wav.extend_from_slice(&[0u8, 0, 10, 0]);

        fs::write(inst_dir.join("key_00.wav"), &wav).unwrap();
        fs::write(inst_dir.join("key_14.wav"), &wav).unwrap();

        let pack = load_instrument_sample_pack_from_dir(&dir, "ocarina")
            .unwrap()
            .expect("pack must be loaded");
        assert_eq!(pack.instrument_id, "ocarina");
        assert_eq!(pack.sample_rate, 48_000);
        assert_eq!(pack.key_wavs_base64.len(), 2);
        // Legacy / missing manifest.json smoothly falls back to None (0 dB gain compensation)
        assert!(pack.key_gain_db.is_none());
        assert!(pack.key_raw_peak_db.is_none());
        assert!(pack.reference_peak_db.is_none());
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(pack.key_wavs_base64.get(&0).unwrap())
            .unwrap();
        assert_eq!(decoded, wav);

        // Write manifest.json with acousticProfile -> pack exposes clamped relative gain dB
        let manifest_with_profile = serde_json::json!({
            "instrumentId": "ocarina",
            "keyCount": 15,
            "detectedKeyName": "C",
            "detectedOctave": 4,
            "detectedSupportsSustain": false,
            "sampleRate": 48000,
            "sampleDir": "samples/ocarina",
            "sampleFiles": ["key_00.wav", "key_14.wav"],
            "totalBytes": 96,
            "acousticProfile": {
                "referencePeakDb": -12.0,
                "keys": [
                    { "keyIndex": 0, "rawPeakDb": -9.0 },
                    { "keyIndex": 14, "rawPeakDb": -30.0 }
                ]
            }
        });
        fs::write(
            inst_dir.join("manifest.json"),
            serde_json::to_string_pretty(&manifest_with_profile).unwrap(),
        )
        .unwrap();
        let pack_with_profile = load_instrument_sample_pack_from_dir(&dir, "ocarina")
            .unwrap()
            .expect("pack with manifest must load");
        assert_eq!(pack_with_profile.reference_peak_db, Some(-12.0));
        let gains = pack_with_profile
            .key_gain_db
            .as_ref()
            .expect("key_gain_db must be populated");
        assert_eq!(gains.get(&0), Some(&3.0));
        assert_eq!(gains.get(&14), Some(&-12.0)); // clamped from -18 dB to -12 dB

        assert!(load_instrument_sample_pack_from_dir(&dir, "unsampled_inst")
            .unwrap()
            .is_none());
        assert!(load_instrument_sample_pack_from_dir(&dir, "../evil").is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_hotkey_registration_status_defaults_and_camel_case_json() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_hotkey_status_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());
        let statuses = state.hotkey_statuses.lock().unwrap().clone();
        assert_eq!(statuses.len(), 7);
        let json = serde_json::to_string(&statuses[0]).unwrap();
        assert!(json.contains("\"nativeRegistered\""));
        assert!(json.contains("\"fallbackActive\""));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_overlay_window_spec_matches_lazy_overlay_contract() {
        let spec = overlay_window_spec();
        assert_eq!(spec.label, "overlay");
        assert_eq!(spec.url, "index.html?window=overlay");
        assert_eq!(spec.title, "SkyDuet Overlay");
        assert!((spec.width - 436.0).abs() < f64::EPSILON);
        assert!((spec.height - 340.0).abs() < f64::EPSILON);
        assert!(!spec.decorations);
        assert!(spec.transparent);
        assert!(spec.always_on_top);
        assert!(spec.skip_taskbar);
        assert!(!spec.shadow);
    }

    #[test]
    fn test_build_playback_snapshot_idle_and_playing_states() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_snapshot_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let idle = build_playback_snapshot(&state);
        assert_eq!(idle.state, PlaybackState::Idle);
        assert_eq!(idle.track_name, "");
        assert_eq!(idle.instrument_name, "");
        assert_eq!(idle.current_ms, 0);
        assert_eq!(idle.total_ms, 0);
        assert!((idle.speed - 1.0).abs() < f64::EPSILON);
        assert!(idle.active_keys.is_empty());
        assert_eq!(idle.status_message, "待机中");

        *state.playback_state.lock().unwrap() = PlaybackState::Playing;
        *state.live_track_name.lock().unwrap() = "Piano Main".to_string();
        *state.live_instrument_name.lock().unwrap() = "电子琴".to_string();
        *state.live_progress_ms.lock().unwrap() = 12_340;
        *state.live_total_ms.lock().unwrap() = 60_000;
        *state.live_speed.lock().unwrap() = 1.25;
        state.live_active_keys.lock().unwrap().insert(2);
        state.live_active_keys.lock().unwrap().insert(7);
        state.set_live_status("演奏中", "playing", None);

        let playing = build_playback_snapshot(&state);
        assert_eq!(playing.state, PlaybackState::Playing);
        assert_eq!(playing.track_name, "Piano Main");
        assert_eq!(playing.instrument_name, "电子琴");
        assert_eq!(playing.current_ms, 12_340);
        assert_eq!(playing.total_ms, 60_000);
        assert!((playing.speed - 1.25).abs() < f64::EPSILON);
        assert_eq!(playing.active_keys, vec![2, 7]);
        assert_eq!(playing.status_message, "演奏中");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_blocking_and_window_commands_are_async() {
        let src = include_str!("lib.rs");
        let runtime_src = src
            .split("#[cfg(test)]")
            .next()
            .expect("lib.rs must contain #[cfg(test)]");

        // Explicitly audited, minimal allowlist of purely in-memory / instant-atomic
        // commands that perform zero disk I/O, zero subprocess calls, and zero window ops.
        // Any command NOT in this allowlist MUST be `async fn` + `spawn_blocking`.
        let sync_pure_memory_allowlist: BTreeSet<&str> = [
            "list_instruments",       // pure in-memory registry read
            "get_settings",           // pure in-memory settings clone
            "get_active_analysis",    // pure in-memory active analysis clone
            "get_playback_snapshot",  // pure in-memory playback snapshot
            "get_hotkey_statuses",    // pure in-memory hotkey registration snapshot
            "get_data_dir_path",      // pure in-memory PathBuf string conversion
            "get_platform_info",      // pure compile-time platform constants
            "get_app_version",        // pure in-memory package version string
            "is_running_as_admin",    // instant process elevation token query
            "toggle_pause_cmd",       // instant atomic pause toggle + short memory lock
            "emergency_stop_cmd",     // instant atomic stop + memory reset + non-blocking log
            "cancel_update_download", // instant atomic cancel flag + non-blocking log
        ]
        .into_iter()
        .collect();

        let lines: Vec<&str> = runtime_src.lines().collect();
        let mut parsed_commands: Vec<(String, bool)> = Vec::new();
        let mut i = 0usize;
        while i < lines.len() {
            let trimmed = lines[i].trim();
            if trimmed == "#[tauri::command]" || trimmed.starts_with("#[tauri::command(") {
                let mut j = i + 1;
                while j < lines.len() {
                    let cand = lines[j].trim();
                    if cand.is_empty() || cand.starts_with("//") || cand.starts_with("#[") {
                        j += 1;
                        continue;
                    }
                    let is_async = cand.starts_with("async fn ") || cand.contains(" async fn ");
                    let fn_pos = cand.find("fn ").unwrap_or_else(|| {
                        panic!(
                            "Expected `fn` signature after #[tauri::command] at line {}, found: {}",
                            j + 1,
                            cand
                        )
                    });
                    let after_fn = &cand[fn_pos + 3..];
                    let name: String = after_fn
                        .chars()
                        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                        .collect();
                    assert!(
                        !name.is_empty(),
                        "Failed to parse command name at line {}: {}",
                        j + 1,
                        cand
                    );
                    parsed_commands.push((name, is_async));
                    i = j;
                    break;
                }
            }
            i += 1;
        }

        assert!(
            parsed_commands.len() >= 55,
            "Reverse audit parser expected >= 55 #[tauri::command] items, found {}",
            parsed_commands.len()
        );

        let all_cmd_names: BTreeSet<&str> =
            parsed_commands.iter().map(|(n, _)| n.as_str()).collect();
        for allowed in &sync_pure_memory_allowlist {
            assert!(
                all_cmd_names.contains(allowed),
                "Stale entry `{}` in sync_pure_memory_allowlist is no longer a #[tauri::command]",
                allowed
            );
        }

        let mut violations = Vec::new();
        for (name, is_async) in &parsed_commands {
            if !is_async && !sync_pure_memory_allowlist.contains(name.as_str()) {
                violations.push(name.clone());
            }
        }
        assert!(
            violations.is_empty(),
            "Found synchronous #[tauri::command](s) outside the pure-memory allowlist (must be `async fn` + `spawn_blocking`): {:?}",
            violations
        );
    }

    #[test]
    fn test_dispatch_toggle_overlay_does_not_build_window_synchronously() {
        let src = include_str!("lib.rs");
        let runtime_src = src
            .split("#[cfg(test)]")
            .next()
            .expect("lib.rs must contain #[cfg(test)]");

        let fn_start = runtime_src
            .find("fn dispatch_hotkey_action(")
            .expect("dispatch_hotkey_action must exist");
        let fn_body = &runtime_src[fn_start..];
        let fn_end = fn_body
            .find("fn handle_global_shortcut(")
            .expect("handle_global_shortcut must follow dispatch_hotkey_action");
        let dispatch_src = &fn_body[..fn_end];

        let toggle_start = dispatch_src
            .find("\"toggle_overlay\" =>")
            .expect("toggle_overlay arm must exist");
        let toggle_arm = &dispatch_src[toggle_start..];
        let spawn_pos = toggle_arm
            .find("tauri::async_runtime::spawn_blocking")
            .expect("toggle_overlay arm must dispatch via tauri::async_runtime::spawn_blocking");
        let ensure_pos = toggle_arm
            .find("ensure_overlay_window(")
            .expect("toggle_overlay arm should call ensure_overlay_window inside spawn_blocking");

        assert!(
            spawn_pos < ensure_pos,
            "ensure_overlay_window must only be invoked inside spawn_blocking, never synchronously on the main thread"
        );
    }

    #[test]
    fn test_no_lock_unwrap_in_runtime_paths() {
        fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
            let entries = fs::read_dir(dir)
                .unwrap_or_else(|e| panic!("failed to read {}: {}", dir.display(), e));
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    collect_rs_files(&p, out);
                } else if p.extension().and_then(|e| e.to_str()) == Some("rs") {
                    out.push(p);
                }
            }
        }

        let forbidden_patterns = [
            ".lock().unwrap()",
            ".lock().expect(",
            ".read().unwrap()",
            ".read().expect(",
            ".write().unwrap()",
            ".write().expect(",
        ];

        let mut sources: Vec<(String, String)> = vec![(
            "apps/desktop/src-tauri/src/lib.rs".to_string(),
            include_str!("lib.rs").to_string(),
        )];

        let platform_src_dir =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../crates/skyduet-platform/src");
        let mut platform_files = Vec::new();
        collect_rs_files(&platform_src_dir, &mut platform_files);
        platform_files.sort();
        assert!(
            platform_files.len() >= 8,
            "Expected >= 8 .rs files under {}, found {}",
            platform_src_dir.display(),
            platform_files.len()
        );
        for file in platform_files {
            let content = fs::read_to_string(&file)
                .unwrap_or_else(|e| panic!("failed to read {}: {}", file.display(), e));
            sources.push((file.display().to_string(), content));
        }

        for (label, src) in sources {
            let runtime_src = src.split("#[cfg(test)]").next().unwrap_or(&src);
            let compact: String = runtime_src.chars().filter(|c| !c.is_whitespace()).collect();
            for pat in &forbidden_patterns {
                assert!(
                    !compact.contains(pat),
                    "Runtime path in `{}` must not contain `{}`",
                    label,
                    pat
                );
            }
        }
    }

    #[test]
    fn test_custom_instruments_load_ignores_legacy_and_builtin_snapshots() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_custom_inst_sanitize_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let embedded = InstrumentRegistry::load_embedded().unwrap();
        let builtin_count = embedded.len();
        assert_eq!(builtin_count, 37);

        let mut stale_piano = embedded.get("piano_standard").unwrap().clone();
        stale_piano.name_zh = "旧版无图标电子琴".to_string();
        stale_piano.icon_asset = None;

        let mut legacy_synth = stale_piano.clone();
        legacy_synth.id = "synth_keyboard".to_string();
        legacy_synth.name_zh = "旧别名电子琴".to_string();
        legacy_synth.icon_asset = None;

        let mut legacy_rhythm = stale_piano.clone();
        legacy_rhythm.id = "piano_rhythm".to_string();
        legacy_rhythm.name_zh = "旧别名节奏琴".to_string();
        legacy_rhythm.icon_asset = None;

        let custom_lyre = InstrumentProfile {
            id: "custom_starlight_lyre".to_string(),
            name_zh: "星光自定义竖琴".to_string(),
            name_en: "Starlight Custom Lyre".to_string(),
            archetype: InstrumentArchetype::Melody15KeyNonsustain,
            key_count: 15,
            base_octave: 3,
            min_midi_c: 48,
            max_midi_c: 72,
            supports_sustain: false,
            recommended_roles: vec!["melody".to_string()],
            synth_timbre: "plucked_warm".to_string(),
            verified_on_steam: false,
            icon_asset: None,
            custom_pitches_c: None,
        };

        let mixed = vec![
            stale_piano,
            legacy_synth,
            legacy_rhythm,
            custom_lyre.clone(),
        ];
        let custom_path = dir.join("custom_instruments.json");
        fs::write(&custom_path, serde_json::to_string_pretty(&mixed).unwrap()).unwrap();

        let state = SharedAppState::new(dir.clone());
        let reg = state.registry.lock().unwrap();
        assert_eq!(reg.len(), builtin_count + 1);

        // All 37 built-ins retain their embedded iconAsset and metadata
        for builtin in embedded.list() {
            let loaded = reg.get(&builtin.id).expect("built-in must exist");
            assert_eq!(
                loaded.icon_asset, builtin.icon_asset,
                "built-in `{}` must preserve embedded iconAsset",
                builtin.id
            );
            assert!(
                loaded.icon_asset.is_some(),
                "built-in `{}` must have non-empty iconAsset",
                builtin.id
            );
        }
        assert_ne!(
            reg.get("piano_standard").unwrap().name_zh,
            "旧版无图标电子琴"
        );

        // Legacy ghost aliases must not appear as standalone entries
        assert!(!reg
            .list()
            .iter()
            .any(|i| i.id == "synth_keyboard" || i.id == "piano_rhythm"));

        // Custom instrument is preserved
        let customs = reg.list_custom_only();
        assert_eq!(customs.len(), 1);
        assert_eq!(customs[0].id, custom_lyre.id);
        drop(reg);

        // Disk file was auto-sanitized to only hold custom instruments
        let sanitized_raw = fs::read_to_string(&custom_path).unwrap();
        let sanitized: Vec<InstrumentProfile> = serde_json::from_str(&sanitized_raw).unwrap();
        assert_eq!(sanitized.len(), 1);
        assert_eq!(sanitized[0].id, custom_lyre.id);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_analyze_normalizes_legacy_instrument_aliases() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_alias_norm_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let demo_bytes = build_demo_midi_bytes();
        let mut project = MidiImporter
            .import_bytes("Legacy Alias Song", &demo_bytes)
            .unwrap();
        assert!(project.tracks.len() >= 3);
        project.tracks[0].mapping.target_instrument_id = "piano_rhythm".to_string();
        project.tracks[1].mapping.target_instrument_id = "drum_large".to_string();
        project.tracks[2].mapping.target_instrument_id = "synth_keyboard".to_string();

        let res = analyze_project_for_state(project, Some("legacy_alias_case".to_string()), &state)
            .unwrap();

        assert_eq!(
            res.project.tracks[0].mapping.target_instrument_id,
            "guitar_rhythm"
        );
        assert_eq!(
            res.project.tracks[1].mapping.target_instrument_id,
            "drum_fortune"
        );
        assert_eq!(
            res.project.tracks[2].mapping.target_instrument_id,
            "piano_standard"
        );
        assert_eq!(res.mapped_tracks[0].instrument_id, "guitar_rhythm");
        assert_eq!(res.mapped_tracks[1].instrument_id, "drum_fortune");
        assert_eq!(res.mapped_tracks[2].instrument_id, "piano_standard");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_auto_sampler_post_process_never_overwrites_sustain_override() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_sampler_protect_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        // Register two custom 15-key instruments: one non-sustain, one sustain
        {
            let mut reg = state.registry.lock().unwrap();
            reg.register_custom(InstrumentProfile {
                id: "custom_pluck_15".to_string(),
                name_zh: "自定义拨弦".to_string(),
                name_en: "Custom Pluck".to_string(),
                archetype: InstrumentArchetype::Melody15KeyNonsustain,
                key_count: 15,
                base_octave: 3,
                min_midi_c: 48,
                max_midi_c: 72,
                supports_sustain: false,
                recommended_roles: vec!["melody".to_string()],
                synth_timbre: "plucked_warm".to_string(),
                verified_on_steam: false,
                icon_asset: None,
                custom_pitches_c: None,
            });
            reg.register_custom(InstrumentProfile {
                id: "custom_bow_15".to_string(),
                name_zh: "自定义拉弦".to_string(),
                name_en: "Custom Bow".to_string(),
                archetype: InstrumentArchetype::Melody15KeySustain,
                key_count: 15,
                base_octave: 3,
                min_midi_c: 48,
                max_midi_c: 72,
                supports_sustain: true,
                recommended_roles: vec!["melody".to_string()],
                synth_timbre: "bowed_warm".to_string(),
                verified_on_steam: false,
                icon_asset: None,
                custom_pitches_c: None,
            });
        }

        let make_sample =
            |id: &str, key_count: u8, detected_sustain: bool, detected_oct: Option<i32>| {
                AutoSampleResult {
                    instrument_id: id.to_string(),
                    key_count,
                    detected_key_name: Some("C".to_string()),
                    detected_octave: detected_oct,
                    detected_supports_sustain: detected_sustain,
                    sample_rate: 48_000,
                    sample_dir: dir.join("user_samples").join(id).display().to_string(),
                    sample_files: vec!["key_00.wav".to_string()],
                    total_bytes: 1024,
                    acoustic_profile: None,
                }
            };

        let piano_orig_octave = state
            .registry
            .lock()
            .unwrap()
            .get("piano_standard")
            .unwrap()
            .base_octave;

        // 1. Built-in non-sustain piano must NOT be overwritten even if detected_supports_sustain = true
        let (_, eff, updated) = apply_auto_sampler_outcome(
            &state,
            "piano_standard",
            &make_sample("piano_standard", 15, true, Some(5)),
        )
        .unwrap();
        assert!(!eff);
        assert!(!updated);
        {
            let reg = state.registry.lock().unwrap();
            let piano = reg.get("piano_standard").unwrap();
            assert!(!piano.supports_sustain);
            assert_eq!(piano.base_octave, piano_orig_octave);
        }

        // 2. Built-in sustain violin must stay true even if detected_supports_sustain = false
        let (_, eff, updated) = apply_auto_sampler_outcome(
            &state,
            "violin_triumph",
            &make_sample("violin_triumph", 15, false, Some(4)),
        )
        .unwrap();
        assert!(eff);
        assert!(!updated);
        assert!(
            state
                .registry
                .lock()
                .unwrap()
                .get("violin_triumph")
                .unwrap()
                .supports_sustain
        );

        // 3. 8-key percussion must never become sustain = true
        let (_, eff, updated) = apply_auto_sampler_outcome(
            &state,
            "drum_fortune",
            &make_sample("drum_fortune", 8, true, Some(3)),
        )
        .unwrap();
        assert!(!eff);
        assert!(!updated);
        assert!(
            !state
                .registry
                .lock()
                .unwrap()
                .get("drum_fortune")
                .unwrap()
                .supports_sustain
        );

        // 4. Custom 15-key instruments also never have supports_sustain overwritten (octave may update & persist)
        let (_, eff, updated) = apply_auto_sampler_outcome(
            &state,
            "custom_pluck_15",
            &make_sample("custom_pluck_15", 15, true, Some(4)),
        )
        .unwrap();
        assert!(!eff);
        assert!(updated);
        {
            let reg = state.registry.lock().unwrap();
            let c = reg.get("custom_pluck_15").unwrap();
            assert!(!c.supports_sustain);
            assert_eq!(c.archetype, InstrumentArchetype::Melody15KeyNonsustain);
            assert_eq!(c.base_octave, 4);
        }

        let (_, eff, updated) = apply_auto_sampler_outcome(
            &state,
            "custom_bow_15",
            &make_sample("custom_bow_15", 15, false, Some(2)),
        )
        .unwrap();
        assert!(eff);
        assert!(updated);
        {
            let reg = state.registry.lock().unwrap();
            let c = reg.get("custom_bow_15").unwrap();
            assert!(c.supports_sustain);
            assert_eq!(c.archetype, InstrumentArchetype::Melody15KeySustain);
            assert_eq!(c.base_octave, 2);
        }

        // instrument_overrides.json must NOT be created by auto-sampling
        assert!(
            !dir.join(INSTRUMENT_OVERRIDES_FILENAME).exists(),
            "auto-sampling must never write instrument_overrides.json"
        );

        // 5. Existing manual override stays intact across auto-sampling and can be cleared back to default
        let reg_for_save = state.registry.lock().unwrap().clone();
        save_instrument_sustain_override(&dir, "ocarina", true, &reg_for_save).unwrap();
        let reloaded = SharedAppState::new(dir.clone());
        let (_, eff, _) = apply_auto_sampler_outcome(
            &reloaded,
            "ocarina",
            &make_sample("ocarina", 15, false, Some(4)),
        )
        .unwrap();
        assert!(eff);
        assert_eq!(
            load_instrument_sustain_overrides(&dir).get("ocarina"),
            Some(&true)
        );

        let reg_snap = reloaded.registry.lock().unwrap().clone();
        remove_instrument_sustain_override(&dir, "ocarina", &reg_snap).unwrap();
        assert!(load_instrument_sustain_overrides(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_diagnostic_draft_and_log_read_concurrent_no_deadlock() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_concurrent_diag_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let (done_tx, done_rx) = std::sync::mpsc::channel::<Result<(), String>>();
        let rounds = 50usize;

        for worker_id in 0..2 {
            let st = state.clone();
            let tx = done_tx.clone();
            thread::spawn(move || {
                for i in 0..rounds {
                    let input = DiagnosticIssueInput {
                        title: format!("Concurrent diag worker {} round {}", worker_id, i),
                        category: "bug".to_string(),
                        module: "Overlay".to_string(),
                        description: "Concurrency stress check".to_string(),
                    };
                    if let Err(err) = build_diagnostic_draft_for_state(&input, &st) {
                        let _ = tx.send(Err(err));
                        return;
                    }
                }
                let _ = tx.send(Ok(()));
            });
        }

        {
            let st = state.clone();
            let tx = done_tx.clone();
            thread::spawn(move || {
                for i in 0..rounds {
                    st.logger.info(&format!("Concurrent log write #{}", i));
                }
                let _ = tx.send(Ok(()));
            });
        }

        {
            let st = state.clone();
            let tx = done_tx;
            thread::spawn(move || {
                for _ in 0..rounds {
                    let _ = st.logger.read_recent_lines(150);
                }
                let _ = tx.send(Ok(()));
            });
        }

        let started = Instant::now();
        for _ in 0..4 {
            let outcome = done_rx
                .recv_timeout(Duration::from_secs(15))
                .expect("concurrent diagnostic draft & log read deadlocked or timed out");
            assert!(outcome.is_ok(), "worker failed: {:?}", outcome);
        }
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "concurrent diagnostics took too long: {:?}",
            started.elapsed()
        );
        // Ensure no mutex was poisoned
        assert!(state.settings.lock().is_ok());
        assert!(state.registry.lock().is_ok());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_rename_saved_project_inactive_updates_list_without_disturbing_active() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_rename_inactive_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let demo_bytes = build_demo_midi_bytes();
        let active_proj = MidiImporter
            .import_bytes("Active Song", &demo_bytes)
            .unwrap();
        let inactive_proj = MidiImporter
            .import_bytes("Inactive Song", &demo_bytes)
            .unwrap();

        state
            .project_store
            .save_project(Some("inactive_1"), &inactive_proj, "F")
            .unwrap();
        let active_res =
            analyze_project_for_state(active_proj, Some("active_1".to_string()), &state).unwrap();
        assert_eq!(active_res.project.meta.title, "Active Song");

        let resp =
            rename_saved_project_in_state(&state, "inactive_1", "Renamed Inactive Song").unwrap();
        assert!(
            resp.active_analysis.is_none(),
            "renaming an inactive project must not emit or return active_analysis"
        );
        let renamed_meta = resp
            .projects
            .iter()
            .find(|m| m.id == "inactive_1")
            .expect("inactive_1 must remain in projects list");
        assert_eq!(renamed_meta.title, "Renamed Inactive Song");

        // Active project in memory must remain completely undisturbed
        assert_eq!(
            state.active_project_id.lock().unwrap().as_deref(),
            Some("active_1")
        );
        assert_eq!(
            state
                .active_project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .meta
                .title,
            "Active Song"
        );
        assert_eq!(
            state
                .active_analysis
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .project
                .meta
                .title,
            "Active Song"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_rename_saved_project_active_updates_list_and_active_analysis() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_rename_active_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let demo_bytes = build_demo_midi_bytes();
        let active_proj = MidiImporter
            .import_bytes("Original Active", &demo_bytes)
            .unwrap();
        analyze_project_for_state(active_proj, Some("active_song".to_string()), &state).unwrap();

        let resp = rename_saved_project_in_state(&state, "active_song", "  Renamed Active Song  ")
            .unwrap();

        let active_analysis = resp
            .active_analysis
            .as_ref()
            .expect("renaming active project must return updated active_analysis");
        assert_eq!(active_analysis.project.meta.title, "Renamed Active Song");
        assert_eq!(resp.projects.len(), 1);
        assert_eq!(resp.projects[0].id, "active_song");
        assert_eq!(resp.projects[0].title, "Renamed Active Song");

        // In-memory active_project and active_analysis must be synced
        assert_eq!(
            state
                .active_project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .meta
                .title,
            "Renamed Active Song"
        );
        assert_eq!(
            state
                .active_analysis
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .project
                .meta
                .title,
            "Renamed Active Song"
        );

        // Verify JSON camelCase contract for frontend bridge
        let json = serde_json::to_string(&resp).unwrap();
        assert!(json.contains("\"projects\""));
        assert!(json.contains("\"activeAnalysis\""));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_rename_saved_project_rejects_blank_title_without_mutating_state_or_disk() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_rename_blank_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let demo_bytes = build_demo_midi_bytes();
        let active_proj = MidiImporter
            .import_bytes("Keep Me Intact", &demo_bytes)
            .unwrap();
        analyze_project_for_state(active_proj, Some("keep_1".to_string()), &state).unwrap();

        let err = rename_saved_project_in_state(&state, "keep_1", "   \n\t  ").unwrap_err();
        assert!(err.contains("empty"));

        // Neither memory nor disk should be mutated
        assert_eq!(
            state
                .active_project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .meta
                .title,
            "Keep Me Intact"
        );
        assert_eq!(
            state
                .active_analysis
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .project
                .meta
                .title,
            "Keep Me Intact"
        );
        assert_eq!(
            state
                .project_store
                .load_project("keep_1")
                .unwrap()
                .meta
                .title,
            "Keep Me Intact"
        );
        assert_eq!(
            state.project_store.list_projects().unwrap()[0].title,
            "Keep Me Intact"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_playback_run_token_isolation_prevents_old_run_clobbering_new_run() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_run_token_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        // Start Run 1
        let (run1_id, token1) = state.begin_new_playback_run().expect("run 1 starts");
        assert_eq!(run1_id, 1);
        assert!(!token1.load(Ordering::SeqCst));
        assert!(state.is_playback_run_current(run1_id));
        *state.playback_state.lock().unwrap() = PlaybackState::Playing;
        state.live_active_keys.lock().unwrap().insert(1);
        state.set_live_status("Run 1 playing", "playing", None);

        // Immediately start Run 2 without any sleep -> Run 1's token is signalled while Run 2 stays false
        let (run2_id, token2) = state.begin_new_playback_run().expect("run 2 starts");
        assert_eq!(run2_id, 2);
        assert!(
            token1.load(Ordering::SeqCst),
            "starting Run 2 must immediately stop Run 1's isolated stop token"
        );
        assert!(
            !token2.load(Ordering::SeqCst),
            "Run 2's fresh stop token must remain false"
        );
        assert!(!state.is_playback_run_current(run1_id));
        assert!(state.is_playback_run_current(run2_id));
        *state.playback_state.lock().unwrap() = PlaybackState::Playing;
        state.live_active_keys.lock().unwrap().clear();
        state.live_active_keys.lock().unwrap().insert(7);
        state.set_live_status("Run 2 playing", "playing", None);

        // Late exit of Run 1 MUST NOT clobber Run 2's PlaybackState, active keys, or status
        let run1_finished =
            state.finish_playback_run_if_current(run1_id, "Run 1 exited late", "idle", None);
        assert!(
            !run1_finished,
            "stale Run 1 finish must be ignored once Run 2 is active"
        );
        assert_eq!(
            *state.playback_state.lock().unwrap(),
            PlaybackState::Playing
        );
        assert!(state.live_active_keys.lock().unwrap().contains(&7));
        assert_eq!(state.live_status_snapshot().0, "Run 2 playing");

        // Emergency stop must flip Run 2's active token as well as global stop_flag
        state.trigger_emergency_stop("unit test emergency stop");
        assert!(token2.load(Ordering::SeqCst));
        assert!(state.stop_flag.load(Ordering::SeqCst));
        assert_eq!(*state.playback_state.lock().unwrap(), PlaybackState::Idle);
        assert!(state.live_active_keys.lock().unwrap().is_empty());

        // Start Run 3 and finish normally while still current -> resets state cleanly
        let (run3_id, token3) = state.begin_new_playback_run().expect("run 3 starts");
        assert_eq!(run3_id, 3);
        assert!(!token3.load(Ordering::SeqCst));
        *state.playback_state.lock().unwrap() = PlaybackState::Playing;
        state.live_active_keys.lock().unwrap().insert(4);
        assert!(state.finish_playback_run_if_current(
            run3_id,
            "本轨演奏完成",
            "playback_finished",
            None
        ));
        assert_eq!(*state.playback_state.lock().unwrap(), PlaybackState::Idle);
        assert!(state.live_active_keys.lock().unwrap().is_empty());
        assert_eq!(state.live_status_snapshot().0, "本轨演奏完成");

        // Contract check: the racy 25ms sleep after stop_flag.store(true) must be gone
        let src = include_str!("lib.rs");
        let runtime_src = src.split("#[cfg(test)]").next().unwrap();
        assert!(
            !runtime_src.contains("Duration::from_millis(25)\n        st.stop_flag.store(false"),
            "legacy 25ms stop_flag reset race must not exist"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_streaming_audio_sync_scanner_multi_sample_rates() {
        let target_freq = 349.23_f64; // F4
        for &sr in &[44_100u32, 48_000u32, 96_000u32] {
            let mut scanner = StreamingAudioSyncScanner::new(target_freq, 0, 0);
            let chunk_samples = ((sr as usize) * 80) / 1000;

            // Chunk 1: pure silence -> no hit
            let silent_chunk = vec![0.0f32; chunk_samples];
            let t0 = Instant::now();
            assert!(
                scanner.push_chunk(&silent_chunk, sr, t0).is_none(),
                "silent chunk at {}Hz must not trigger",
                sr
            );

            // Chunk 2: onset starts 10ms before end of chunk 1/boundary and continues into chunk 2
            // Build a 160ms signal where silence is first 70ms and F4 tone starts at 70ms,
            // so the onset straddles the 80ms chunk boundary!
            let total_samples = chunk_samples * 2;
            let onset_sample = ((sr as usize) * 70) / 1000;
            let mut signal = vec![0.0f32; total_samples];
            for (i, sample) in signal.iter_mut().enumerate().skip(onset_sample) {
                let t = ((i - onset_sample) as f64) / (sr as f64);
                *sample = (0.55 * (2.0 * std::f64::consts::PI * target_freq * t).sin()
                    + 0.20 * (2.0 * std::f64::consts::PI * 2.0 * target_freq * t).sin())
                    as f32;
            }

            let mut boundary_scanner = StreamingAudioSyncScanner::new(target_freq, 0, 0);
            let t1 = Instant::now();
            let first = boundary_scanner.push_chunk(&signal[..chunk_samples], sr, t1);
            let matched = first.or_else(|| {
                boundary_scanner.push_chunk(
                    &signal[chunk_samples..],
                    sr,
                    t1 + Duration::from_millis(80),
                )
            });

            let matched = matched.unwrap_or_else(|| {
                panic!(
                    "expected StreamingAudioSyncScanner to detect F4 onset at {}Hz",
                    sr
                )
            });
            assert_eq!(matched.sample_rate, sr);
            assert!(
                matched.alignment_delta_ms <= 0 && matched.alignment_delta_ms >= -120,
                "expected alignment_delta_ms in [-120, 0] for zero anchor/offset at {}Hz, got {}",
                sr,
                matched.alignment_delta_ms
            );
        }

        // Dynamic sample rate change mid-stream (44.1kHz -> 96kHz) must rebuild trigger cleanly
        let mut adaptive = StreamingAudioSyncScanner::new(target_freq, 0, 50);
        let silence_44k = vec![0.0f32; 3528];
        assert!(adaptive
            .push_chunk(&silence_44k, 44_100, Instant::now())
            .is_none());

        let sr_96k = 96_000u32;
        let tone_96k: Vec<f32> = (0..7680)
            .map(|i| {
                if i < 1920 {
                    0.0
                } else {
                    let t = ((i - 1920) as f64) / (sr_96k as f64);
                    (0.6 * (2.0 * std::f64::consts::PI * target_freq * t).sin()) as f32
                }
            })
            .collect();
        let matched = adaptive
            .push_chunk(&tone_96k, sr_96k, Instant::now())
            .expect("adaptive scanner must trigger after sample-rate switch to 96kHz");
        assert_eq!(matched.sample_rate, 96_000);
    }

    #[test]
    fn test_sync_alignment_delta_and_action_skip_compensation() {
        // Window = 120ms (5760 samples @ 48kHz), hit at 90ms inside window
        let hit_delay = SyncTriggerHit {
            clock_hit_ms: 90,
            clock_origin_ms: 90 + 200, // +200ms user offset, anchor=0 -> origin at 290ms
            snr_ratio: 10.0,
        };
        assert_eq!(
            compute_sync_alignment_delta_ms(&hit_delay, 5760, 48_000),
            170
        );

        // Anchor at 500ms, hit at 90ms inside 120ms window -> origin at -410ms -> delta = -530ms
        let hit_skip = SyncTriggerHit {
            clock_hit_ms: 90,
            clock_origin_ms: 90 - 500,
            snr_ratio: 10.0,
        };
        assert_eq!(
            compute_sync_alignment_delta_ms(&hit_skip, 5760, 48_000),
            -530
        );

        // Build 3 notes:
        // Note 0: 0..300ms (key 0)
        // Note 1: 480..800ms (key 1)
        // Note 2: 1000..1400ms (key 2)
        let actions = vec![
            ScheduledAction {
                time_ms: 0,
                key_index: 0,
                key_label: "Y".to_string(),
                is_down: true,
            },
            ScheduledAction {
                time_ms: 300,
                key_index: 0,
                key_label: "Y".to_string(),
                is_down: false,
            },
            ScheduledAction {
                time_ms: 480,
                key_index: 1,
                key_label: "U".to_string(),
                is_down: true,
            },
            ScheduledAction {
                time_ms: 800,
                key_index: 1,
                key_label: "U".to_string(),
                is_down: false,
            },
            ScheduledAction {
                time_ms: 1000,
                key_index: 2,
                key_label: "I".to_string(),
                is_down: true,
            },
            ScheduledAction {
                time_ms: 1400,
                key_index: 2,
                key_label: "I".to_string(),
                is_down: false,
            },
        ];

        // Case 1: skip_ms = 530ms ->
        // - Note 0 (0..300) completely passed -> dropped (both down and up)
        // - Note 1 (480..800) is 50ms late (<= 60ms grace) with 270ms remaining -> clamped to 0..270
        // - Note 2 (1000..1400) shifted to 470..870
        let shifted = shift_actions_for_skip(&actions, 530);
        assert_eq!(shifted.len(), 4);
        assert_eq!(
            (shifted[0].key_index, shifted[0].is_down, shifted[0].time_ms),
            (1, true, 0)
        );
        assert_eq!(
            (shifted[1].key_index, shifted[1].is_down, shifted[1].time_ms),
            (1, false, 270)
        );
        assert_eq!(
            (shifted[2].key_index, shifted[2].is_down, shifted[2].time_ms),
            (2, true, 470)
        );
        assert_eq!(
            (shifted[3].key_index, shifted[3].is_down, shifted[3].time_ms),
            (2, false, 870)
        );

        // Case 2: skip_ms = 600ms -> Note 0 and Note 1 (>60ms late) both dropped cleanly with no orphan KeyUp
        let shifted_far = shift_actions_for_skip(&actions, 600);
        assert_eq!(shifted_far.len(), 2);
        assert_eq!(
            (
                shifted_far[0].key_index,
                shifted_far[0].is_down,
                shifted_far[0].time_ms
            ),
            (2, true, 400)
        );
        assert_eq!(
            (
                shifted_far[1].key_index,
                shifted_far[1].is_down,
                shifted_far[1].time_ms
            ),
            (2, false, 800)
        );
    }

    #[test]
    fn test_disk_first_commit_does_not_pollute_memory_on_write_failure() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_disk_first_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        // 1. Block settings.json with a directory so fs::write fails -> memory settings must stay intact
        fs::create_dir_all(dir.join("settings.json")).unwrap();
        let mut modified = state.settings.lock().unwrap().clone();
        let orig_proc = modified.target_process_name.clone();
        modified.target_process_name = "CorruptedWrite.exe".to_string();
        assert!(save_settings_in_state(&state, modified).is_err());
        assert_eq!(
            state.settings.lock().unwrap().target_process_name,
            orig_proc
        );

        // 2. Block custom_instruments.json with a directory -> register_custom_instrument must not pollute memory
        fs::create_dir_all(dir.join("custom_instruments.json")).unwrap();
        let custom = InstrumentProfile {
            id: "custom_fail_write_test".to_string(),
            name_zh: "写盘失败测试琴".to_string(),
            name_en: "Write Fail Test".to_string(),
            archetype: InstrumentArchetype::Melody15KeyNonsustain,
            key_count: 15,
            base_octave: 3,
            min_midi_c: 48,
            max_midi_c: 72,
            supports_sustain: false,
            recommended_roles: vec!["melody".to_string()],
            synth_timbre: "plucked_warm".to_string(),
            verified_on_steam: false,
            icon_asset: None,
            custom_pitches_c: None,
        };
        assert!(register_custom_instrument_in_state(&state, custom).is_err());
        assert!(state
            .registry
            .lock()
            .unwrap()
            .get("custom_fail_write_test")
            .is_none());

        // 3. Block instrument_overrides.json with a directory -> update_instrument_sustain must not pollute memory
        fs::create_dir_all(dir.join(INSTRUMENT_OVERRIDES_FILENAME)).unwrap();
        let orig_sustain = state
            .registry
            .lock()
            .unwrap()
            .get("ocarina")
            .unwrap()
            .supports_sustain;
        assert!(update_instrument_sustain_in_state(&state, "ocarina", !orig_sustain).is_err());
        assert_eq!(
            state
                .registry
                .lock()
                .unwrap()
                .get("ocarina")
                .unwrap()
                .supports_sustain,
            orig_sustain
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_main_window_close_and_overlay_recovery_contracts() {
        let src = include_str!("lib.rs");
        let runtime_src = src
            .split("#[cfg(test)]")
            .next()
            .expect("lib.rs must contain #[cfg(test)]");

        // Issue #49: recover_overlay_window must emit "recover_overlay", never "toggle_overlay"
        let rec_start = runtime_src
            .find("async fn recover_overlay_window(")
            .expect("recover_overlay_window must exist");
        let rec_end = runtime_src[rec_start..]
            .find("#[tauri::command]")
            .map(|off| rec_start + off)
            .unwrap_or(runtime_src.len());
        let rec_src = &runtime_src[rec_start..rec_end];
        assert!(
            rec_src.contains("\"recover_overlay\""),
            "recover_overlay_window must emit `recover_overlay` event"
        );
        assert!(
            !rec_src.contains("\"toggle_overlay\""),
            "recover_overlay_window must not emit `toggle_overlay`"
        );

        // Issue #47 & #52: CloseRequested on main window must delegate to unified
        // shutdown_runtime_before_exit (non-blocking overlay lock) and never block on AppLogger.
        let close_start = runtime_src
            .find("(\"main\", tauri::WindowEvent::CloseRequested")
            .expect("main CloseRequested handler must exist");
        let close_end = runtime_src[close_start..]
            .find("(\"main\", tauri::WindowEvent::Destroyed)")
            .map(|off| close_start + off)
            .expect("main Destroyed handler must follow CloseRequested");
        let close_src = &runtime_src[close_start..close_end];
        assert!(
            close_src.contains(
                "shutdown_runtime_before_exit(app, &state, \"Main window closing\", false)"
            ),
            "main CloseRequested must call shutdown_runtime_before_exit(..., false)"
        );
        assert!(
            !close_src.contains(".logger.warn(") && !close_src.contains(".logger.info("),
            "main CloseRequested must not synchronously block on AppLogger"
        );

        let shutdown_start = runtime_src
            .find("fn shutdown_runtime_before_exit(")
            .expect("shutdown_runtime_before_exit must exist");
        let shutdown_end = runtime_src[shutdown_start..]
            .find("fn emit_overlay_banner(")
            .map(|off| shutdown_start + off)
            .expect("emit_overlay_banner must follow shutdown_runtime_before_exit");
        let shutdown_src = &runtime_src[shutdown_start..shutdown_end];
        assert!(
            shutdown_src.contains("state.mark_shutting_down(reason)"),
            "shutdown_runtime_before_exit must invoke mark_shutting_down"
        );
        assert!(
            !shutdown_src.contains(".logger.warn(") && !shutdown_src.contains(".logger.info("),
            "shutdown_runtime_before_exit must never synchronously block on AppLogger"
        );

        let quiesce_start = runtime_src
            .find("fn quiesce_and_spawn_update_installer<")
            .expect("quiesce_and_spawn_update_installer must exist");
        let quiesce_end = runtime_src[quiesce_start..]
            .find("fn emit_overlay_banner(")
            .map(|off| quiesce_start + off)
            .expect("emit_overlay_banner must follow quiesce_and_spawn_update_installer");
        let quiesce_src = &runtime_src[quiesce_start..quiesce_end];
        let q_quiesce_pos = quiesce_src
            .find("quiesce_runtime_for_update_launch(")
            .expect("quiesce_and_spawn_update_installer must quiesce runtime");
        let q_destroy_pos = quiesce_src
            .find("destroy_overlay();")
            .expect("quiesce_and_spawn_update_installer must destroy overlay");
        let q_spawn_pos = quiesce_src
            .find("spawn_installer()?;")
            .expect("quiesce_and_spawn_update_installer must invoke spawn_installer()?");
        let q_shutdown_pos = quiesce_src
            .find("mark_shutting_down(")
            .expect("quiesce_and_spawn_update_installer must latch mark_shutting_down after spawn");
        assert!(
            q_quiesce_pos < q_destroy_pos
                && q_destroy_pos < q_spawn_pos
                && q_spawn_pos < q_shutdown_pos,
            "quiesce_and_spawn_update_installer must quiesce & destroy overlay BEFORE spawn and latch mark_shutting_down ONLY AFTER spawn succeeds"
        );

        let update_start = runtime_src
            .find("async fn download_and_install_update(")
            .expect("download_and_install_update must exist");
        let update_end = runtime_src[update_start..]
            .find("fn cancel_update_download(")
            .map(|off| update_start + off)
            .expect("cancel_update_download must follow download_and_install_update");
        let update_src = &runtime_src[update_start..update_end];
        assert!(
            update_src.contains("is_runtime_blocked_for_shutdown()"),
            "download_and_install_update must reject starting a download while shutting down or launching update"
        );
        let quiesce_call_pos = update_src
            .find("quiesce_and_spawn_update_installer(")
            .expect("download_and_install_update must call quiesce_and_spawn_update_installer");
        let overlay_destroy_pos = update_src[quiesce_call_pos..]
            .find("overlay.destroy()")
            .map(|off| quiesce_call_pos + off)
            .expect("download_and_install_update must destroy overlay before spawning installer");
        let spawn_args_pos = update_src
            .find("build_nsis_update_args()")
            .expect("build_nsis_update_args() must exist in download_and_install_update");
        let spawn_pos = update_src[spawn_args_pos..]
            .find(".spawn()")
            .map(|off| spawn_args_pos + off)
            .expect(".spawn() must follow build_nsis_update_args() in download_and_install_update");
        assert!(
            quiesce_call_pos < overlay_destroy_pos
                && overlay_destroy_pos < spawn_args_pos
                && spawn_args_pos < spawn_pos,
            "download_and_install_update must quiesce & destroy overlay BEFORE spawning NSIS installer"
        );
        assert!(
            update_src.contains("run_guarded_update_task("),
            "download_and_install_update must release update_running via run_guarded_update_task before final emit"
        );

        let ensure_start = runtime_src
            .find("fn ensure_overlay_window(")
            .expect("ensure_overlay_window must exist");
        let ensure_end = runtime_src[ensure_start..]
            .find("fn shutdown_runtime_before_exit(")
            .map(|off| ensure_start + off)
            .expect("shutdown_runtime_before_exit must follow ensure_overlay_window");
        let ensure_src = &runtime_src[ensure_start..ensure_end];
        let build_pos = ensure_src.find(".build()").expect(".build() must exist");
        assert!(
            ensure_src[..build_pos].contains("ensure_overlay_allowed("),
            "ensure_overlay_window must check shutdown/update guard BEFORE .build()"
        );
        assert!(
            ensure_src[build_pos..].contains("is_runtime_blocked_for_shutdown()")
                && ensure_src[build_pos..].contains("win.destroy()"),
            "ensure_overlay_window must re-check shutdown/update guard AFTER .build() and destroy window if shutting down"
        );
    }

    #[test]
    fn test_resolve_app_data_dir_respects_env_override_and_fallback() {
        let default_dir = PathBuf::from("/default/appdata/skyduet");

        assert_eq!(resolve_app_data_dir(None, default_dir.clone()), default_dir);
        assert_eq!(
            resolve_app_data_dir(Some(OsString::from("")), default_dir.clone()),
            default_dir
        );
        assert_eq!(
            resolve_app_data_dir(Some(OsString::from("   \t\n  ")), default_dir.clone()),
            default_dir
        );
        assert_eq!(
            resolve_app_data_dir(
                Some(OsString::from("  /tmp/skyduet_smoke_isolated  ")),
                default_dir.clone()
            ),
            PathBuf::from("/tmp/skyduet_smoke_isolated")
        );
        assert_eq!(
            resolve_app_data_dir(
                Some(OsString::from(r"C:\Temp\skyduet-smoke-data")),
                default_dir
            ),
            PathBuf::from(r"C:\Temp\skyduet-smoke-data")
        );
    }

    #[test]
    fn test_save_instrument_sustain_override_strips_stale_legacy_alias_keys() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_alias_override_cleanup_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Plant BOTH bare stale legacy alias (`drum_large`: true, which sorts AFTER `drum_fortune`
        // in BTreeMap!) AND whitespace-padded legacy alias (` drum_large `: true) alongside
        // canonical (`drum_fortune`: false).
        // Previously, single-pass BTreeMap iteration applied `drum_large` AFTER `drum_fortune` on restart!
        let stale_json = r#"{
  "drum_fortune": false,
  "drum_large": true,
  " drum_large ": true
}"#;
        fs::write(dir.join(INSTRUMENT_OVERRIDES_FILENAME), stale_json).unwrap();

        // Even before saving, startup must prioritize canonical `drum_fortune` over stale `drum_large`.
        let boot_state = SharedAppState::new(dir.clone());
        assert!(
            !boot_state
                .registry
                .lock()
                .unwrap()
                .get("drum_fortune")
                .unwrap()
                .supports_sustain,
            "canonical override must take precedence over stale legacy alias on startup"
        );

        // Saving `drum_fortune` must strip both bare `drum_large` and whitespace ` drum_large `.
        let reg_snap = boot_state.registry.lock().unwrap().clone();
        save_instrument_sustain_override(&dir, "drum_fortune", false, &reg_snap).unwrap();
        let after_save = load_instrument_sustain_overrides(&dir);
        assert_eq!(after_save.get("drum_fortune"), Some(&false));
        assert!(
            !after_save.keys().any(|k| k.trim() == "drum_large"),
            "saving canonical drum_fortune must remove stale drum_large alias keys (bare and whitespace)"
        );

        // Also test saving via legacy alias `drum_large` canonicalizes to `drum_fortune` without leaving `drum_large`
        save_instrument_sustain_override(&dir, "drum_large", true, &reg_snap).unwrap();
        let after_alias_save = load_instrument_sustain_overrides(&dir);
        assert_eq!(after_alias_save.get("drum_fortune"), Some(&true));
        assert!(!after_alias_save.contains_key("drum_large"));

        let restarted = SharedAppState::new(dir.clone());
        assert!(
            restarted
                .registry
                .lock()
                .unwrap()
                .get("drum_fortune")
                .unwrap()
                .supports_sustain
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_register_custom_instrument_rejects_builtin_alias_and_invalid_pitch_range() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_custom_inst_validation_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let base_profile = |id: &str, min_midi_c: u8, max_midi_c: u8| InstrumentProfile {
            id: id.to_string(),
            name_zh: "测试乐器".to_string(),
            name_en: "Test Instrument".to_string(),
            archetype: InstrumentArchetype::Melody15KeyNonsustain,
            key_count: 15,
            base_octave: 4,
            min_midi_c,
            max_midi_c,
            supports_sustain: false,
            recommended_roles: vec!["melody".to_string()],
            synth_timbre: "plucked_warm".to_string(),
            verified_on_steam: false,
            icon_asset: None,
            custom_pitches_c: None,
        };

        // 1. Empty / whitespace ID rejected
        assert!(register_custom_instrument_in_state(&state, base_profile("", 60, 84)).is_err());
        assert!(
            register_custom_instrument_in_state(&state, base_profile("   \t ", 60, 84)).is_err()
        );

        // 2. Built-in IDs and legacy aliases rejected (including whitespace/case variants)
        for forbidden in [
            "piano_standard",
            " piano_standard ",
            "PIANO_STANDARD",
            "drum_fortune",
            "drum_large",
            "piano_rhythm",
            "harp_bass",
            "synth_keyboard",
            "oboe",
        ] {
            let err = register_custom_instrument_in_state(&state, base_profile(forbidden, 60, 84))
                .expect_err(&format!(
                    "built-in or alias id '{}' must be rejected",
                    forbidden
                ));
            assert!(
                err.contains("内置") || err.contains("别名"),
                "unexpected error for '{}': {}",
                forbidden,
                err
            );
        }

        // 3. Invalid pitch ranges rejected (min > max, max > 127, custom_pitches_c > 127)
        assert!(register_custom_instrument_in_state(
            &state,
            base_profile("custom_inverted", 84, 60)
        )
        .is_err());
        assert!(register_custom_instrument_in_state(
            &state,
            base_profile("custom_over_127", 60, 128)
        )
        .is_err());
        let mut bad_pitches = base_profile("custom_pitches_over_127", 60, 84);
        bad_pitches.custom_pitches_c = Some(vec![60, 128]);
        assert!(register_custom_instrument_in_state(&state, bad_pitches).is_err());

        // Neither disk nor memory should have been polluted by any failed registration
        assert!(!dir.join("custom_instruments.json").exists());
        assert!(state.registry.lock().unwrap().list_custom_only().is_empty());

        // 4. Valid custom instrument succeeds (with ID trimmed)
        let all = register_custom_instrument_in_state(
            &state,
            base_profile("  custom_lyre_valid  ", 60, 84),
        )
        .expect("valid custom instrument should register");
        assert!(all.iter().any(|p| p.id == "custom_lyre_valid"));
        assert!(dir.join("custom_instruments.json").is_file());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_rename_saved_project_toctou_race_preserves_newly_switched_active_project() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_rename_toctou_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let demo_bytes = build_demo_midi_bytes();
        let proj_a = MidiImporter
            .import_bytes("Song A Original", &demo_bytes)
            .unwrap();
        let proj_b = MidiImporter
            .import_bytes("Song B Active", &demo_bytes)
            .unwrap();

        state
            .project_store
            .save_project(Some("proj_b"), &proj_b, "F")
            .unwrap();
        analyze_project_for_state(proj_a, Some("proj_a".to_string()), &state).unwrap();

        // Simulate the exact TOCTOU race: proj_a was active when rename started,
        // then BEFORE rename commits active_project/active_analysis, the user switches to proj_b.
        let state_for_hook = state.clone();
        let proj_b_for_hook = proj_b.clone();
        let resp =
            rename_saved_project_in_state_inner(&state, "proj_a", "Song A Renamed", move || {
                analyze_project_for_state(
                    proj_b_for_hook,
                    Some("proj_b".to_string()),
                    &state_for_hook,
                )
                .unwrap();
            })
            .unwrap();

        // Rename MUST NOT overwrite proj_b and MUST return active_analysis: None
        assert!(
            resp.active_analysis.is_none(),
            "stale rename must return active_analysis=None after active_project_id switched"
        );
        assert_eq!(
            state.active_project_id.lock().unwrap().as_deref(),
            Some("proj_b")
        );
        assert_eq!(
            state
                .active_project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .meta
                .title,
            "Song B Active"
        );
        assert_eq!(
            state
                .active_analysis
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .project
                .meta
                .title,
            "Song B Active"
        );

        // Meanwhile, proj_a's rename on disk and in projects list succeeded cleanly
        assert_eq!(
            state
                .project_store
                .load_project("proj_a")
                .unwrap()
                .meta
                .title,
            "Song A Renamed"
        );
        assert_eq!(
            resp.projects
                .iter()
                .find(|m| m.id == "proj_a")
                .unwrap()
                .title,
            "Song A Renamed"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_duplicate_and_merge_tracks_collision_free_ids_and_percussion_safety() {
        let demo_bytes = build_demo_midi_bytes();
        let mut proj = MidiImporter
            .import_bytes("Track Ops Test", &demo_bytes)
            .unwrap();
        // Demo has 3 tracks: [0]=Piano(Pitched), [1]=Drum(GmPercussion), [2]=Violin(Pitched)
        assert_eq!(proj.tracks.len(), 3);
        let piano_id = proj.tracks[0].id.clone();
        let drum_id = proj.tracks[1].id.clone();
        let violin_id = proj.tracks[2].id.clone();

        // 1. Duplicate -> delete another track -> duplicate again MUST NOT collide on track.id!
        duplicate_track_in_project(&mut proj, &piano_id);
        let first_copy_id = proj.tracks.last().unwrap().id.clone();
        proj.tracks.retain(|t| t.id != violin_id);
        duplicate_track_in_project(&mut proj, &piano_id);
        let second_copy_id = proj.tracks.last().unwrap().id.clone();
        assert_ne!(
            first_copy_id, second_copy_id,
            "duplicate -> delete -> duplicate must never produce duplicate track IDs"
        );
        let unique_ids: std::collections::HashSet<&str> =
            proj.tracks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(unique_ids.len(), proj.tracks.len());

        // 2. Merging a mix of Pitched and GmPercussion MUST return Err and leave tracks untouched
        let before_failed_merge = proj.tracks.clone();
        let err = merge_tracks_in_project(&mut proj, &[piano_id.clone(), drum_id.clone()])
            .expect_err("merging pitched + percussion must error");
        assert!(err.contains("打击乐"));
        assert_eq!(proj.tracks, before_failed_merge);

        // 3. Duplicate drum track and merge two GmPercussion tracks -> preserves GmPercussion & drum instrument
        duplicate_track_in_project(&mut proj, &drum_id);
        let drum_copy_id = proj.tracks.last().unwrap().id.clone();
        let orig_drum_inst = proj
            .tracks
            .iter()
            .find(|t| t.id == drum_id)
            .unwrap()
            .mapping
            .target_instrument_id
            .clone();
        let orig_drum_note_count = proj
            .tracks
            .iter()
            .find(|t| t.id == drum_id)
            .unwrap()
            .source_notes
            .len();

        merge_tracks_in_project(&mut proj, &[drum_id, drum_copy_id])
            .expect("merging two percussion tracks must succeed");
        let merged_drum = &proj.tracks[0];
        assert_eq!(
            merged_drum.source_kind,
            skyduet_core::model::SourceKind::GmPercussion
        );
        assert_eq!(merged_drum.mapping.mode, MappingMode::GmDrum8Key);
        assert_eq!(merged_drum.mapping.target_instrument_id, orig_drum_inst);
        assert_eq!(merged_drum.source_notes.len(), orig_drum_note_count * 2);

        // 4. Subsequent merge of two pitched tracks produces a distinct monotonic merged ID
        let first_merged_id = merged_drum.id.clone();
        merge_tracks_in_project(&mut proj, &[piano_id, first_copy_id])
            .expect("merging two pitched tracks must succeed");
        assert_ne!(proj.tracks[0].id, first_merged_id);
        let final_unique_ids: std::collections::HashSet<&str> =
            proj.tracks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(final_unique_ids.len(), proj.tracks.len());
    }

    #[test]
    fn test_analyze_project_for_state_atomic_commit_and_failed_save_preserves_active_state() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_active_atomicity_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let demo_bytes = build_demo_midi_bytes();
        let proj_a = MidiImporter.import_bytes("Song A", &demo_bytes).unwrap();
        let proj_b = MidiImporter.import_bytes("Song B", &demo_bytes).unwrap();

        analyze_project_for_state(proj_a, Some("proj_a".to_string()), &state).unwrap();

        // 1. Failed save_project (e.g. invalid ID or blocked target path) must return Err and leave
        // (active_project_id, active_project, active_analysis) completely untouched and consistent!
        fs::create_dir_all(dir.join("projects").join("proj_blocked.skyduet")).unwrap();
        let err =
            analyze_project_for_state(proj_b.clone(), Some("proj_blocked".to_string()), &state)
                .expect_err("failed save_project must propagate error");
        assert!(err.contains("保存工程到磁盘失败"));
        assert_eq!(
            state.active_project_id.lock().unwrap().as_deref(),
            Some("proj_a")
        );
        assert_eq!(
            state
                .active_project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .meta
                .title,
            "Song A"
        );
        assert_eq!(
            state
                .active_analysis
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .project
                .meta
                .title,
            "Song A"
        );

        // 2. Concurrent analyze_project_for_state(proj_b) and rename_saved_project_in_state(proj_a)
        // must NEVER leave (active_project_id, active_project, active_analysis) mismatched!
        let s1 = state.clone();
        let s2 = state.clone();
        let pb = proj_b.clone();
        let t1 = thread::spawn(move || {
            for i in 0..10 {
                let _ = rename_saved_project_in_state(&s1, "proj_a", &format!("Song A v{}", i));
            }
        });
        let t2 = thread::spawn(move || {
            for _ in 0..10 {
                let _ = analyze_project_for_state(pb.clone(), Some("proj_b".to_string()), &s2);
            }
        });
        t1.join().unwrap();
        t2.join().unwrap();

        // Read all three atomically under the canonical lock order and verify complete consistency
        let id = state.active_project_id.lock().unwrap().clone();
        let proj = state.active_project.lock().unwrap().clone().unwrap();
        let analysis = state.active_analysis.lock().unwrap().clone().unwrap();
        assert_eq!(proj.meta.title, analysis.project.meta.title);
        match id.as_deref() {
            Some("proj_b") => assert_eq!(proj.meta.title, "Song B"),
            Some("proj_a") => assert!(proj.meta.title.starts_with("Song A")),
            other => panic!("unexpected active_project_id: {:?}", other),
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_issue_50_sampler_alias_canonicalization_persistence_and_reentry_mutex() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_issue50_sampler_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        // 1. Legacy alias canonicalization & unpitched 8-key percussion skips pitch detection
        let (resolved_drum, drum_sustain, drum_detect_pitch) =
            resolve_sampler_target(&state, " drum_large ", 8).unwrap();
        assert_eq!(resolved_drum, "drum_fortune");
        assert!(!drum_sustain);
        assert!(
            !drum_detect_pitch,
            "unpitched 8-key drum must skip pitch detection"
        );

        // Pitched 15-key instrument runs pitch detection
        let (resolved_piano, _, piano_detect_pitch) =
            resolve_sampler_target(&state, "synth_keyboard", 15).unwrap();
        assert_eq!(resolved_piano, "piano_standard");
        assert!(piano_detect_pitch);

        // Path traversal / invalid IDs strictly rejected
        assert!(resolve_sampler_target(&state, "../escape", 15).is_err());
        assert!(resolve_sampler_target(&state, "bad/id", 15).is_err());
        assert!(resolve_sampler_target(&state, "   ", 15).is_err());

        // 2. Re-entry mutual exclusion & emergency stop cancellation
        let guard = state
            .try_acquire_sampler()
            .expect("first sampler acquisition succeeds");
        assert!(state.sampler_running.load(Ordering::SeqCst));
        assert!(!state.sampler_cancel_flag.load(Ordering::SeqCst));
        assert!(
            state.try_acquire_sampler().is_err(),
            "concurrent sampler invocation must be rejected while running"
        );
        state.trigger_emergency_stop("F10 during auto-sampler");
        assert!(
            state.sampler_cancel_flag.load(Ordering::SeqCst),
            "emergency stop must signal sampler_cancel_flag"
        );
        drop(guard);
        assert!(!state.sampler_running.load(Ordering::SeqCst));
        let guard2 = state
            .try_acquire_sampler()
            .expect("sampler can be acquired again after release");
        assert!(!state.sampler_cancel_flag.load(Ordering::SeqCst));
        drop(guard2);

        // 3. Custom 15-key detected base octave persists to custom_instruments.json and survives restart
        let custom = InstrumentProfile {
            id: "custom_persist_lyre".to_string(),
            name_zh: "持久化自定义竖琴".to_string(),
            name_en: "Persist Custom Lyre".to_string(),
            archetype: InstrumentArchetype::Melody15KeySustain,
            key_count: 15,
            base_octave: 3,
            min_midi_c: 48,
            max_midi_c: 72,
            supports_sustain: true,
            recommended_roles: vec!["melody".to_string()],
            synth_timbre: "bowed_warm".to_string(),
            verified_on_steam: false,
            icon_asset: None,
            custom_pitches_c: None,
        };
        register_custom_instrument_in_state(&state, custom).unwrap();

        let sample_res = AutoSampleResult {
            instrument_id: "custom_persist_lyre".to_string(),
            key_count: 15,
            detected_key_name: Some("C".to_string()),
            detected_octave: Some(4),
            detected_supports_sustain: false, // must NOT overwrite supports_sustain=true (INV-3)
            sample_rate: 48_000,
            sample_dir: dir
                .join("user_samples")
                .join("custom_persist_lyre")
                .display()
                .to_string(),
            sample_files: vec!["key_00.wav".to_string()],
            total_bytes: 2048,
            acoustic_profile: Some(skyduet_platform::InstrumentAcousticProfile {
                reference_peak_db: -11.5,
                keys: vec![skyduet_platform::KeyAcousticProfile {
                    key_index: 0,
                    raw_peak_db: -11.5,
                    attack_ms: Some(15.0),
                    decay_20db_ms: Some(420.0),
                    sustain_mid_dip_db: Some(-1.2),
                }],
            }),
        };
        let (final_id, eff_sustain, custom_updated) =
            apply_auto_sampler_outcome(&state, "custom_persist_lyre", &sample_res).unwrap();
        assert_eq!(final_id, "custom_persist_lyre");
        assert!(eff_sustain);
        assert!(custom_updated);
        assert!(!dir.join(INSTRUMENT_OVERRIDES_FILENAME).exists());

        // Reload from disk and verify detected base_octave / min_midi_c / max_midi_c survived restart!
        let restarted = SharedAppState::new(dir.clone());
        let reg = restarted.registry.lock().unwrap();
        let persisted = reg
            .get("custom_persist_lyre")
            .expect("custom instrument must survive restart");
        assert_eq!(persisted.base_octave, 4);
        assert_eq!(persisted.min_midi_c, 60);
        assert_eq!(persisted.max_midi_c, 84);
        assert!(
            persisted.supports_sustain,
            "supportsSustain must remain untouched across auto-sampler persistence"
        );
        assert_eq!(persisted.archetype, InstrumentArchetype::Melody15KeySustain);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_issue_52_shutdown_flags_overlay_guard_and_update_guard_release_order() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_issue52_lifecycle_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        // 1. Before shutdown, overlay creation is allowed; after mark_shutting_down, all flags set & overlay rejected
        assert!(ensure_overlay_allowed(&state).is_ok());
        *state.playback_state.lock().unwrap() = PlaybackState::Playing;
        state.live_active_keys.lock().unwrap().insert(5);

        state.mark_shutting_down("unit test unified shutdown");
        assert!(state.app_shutting_down.load(Ordering::SeqCst));
        assert!(state.hotkey_shutdown.load(Ordering::SeqCst));
        assert!(state.update_cancel.load(Ordering::SeqCst));
        assert!(state.sampler_cancel_flag.load(Ordering::SeqCst));
        assert!(state.stop_flag.load(Ordering::SeqCst));
        assert_eq!(*state.playback_state.lock().unwrap(), PlaybackState::Idle);
        assert!(state.live_active_keys.lock().unwrap().is_empty());
        assert!(
            ensure_overlay_allowed(&state).is_err(),
            "overlay creation must be refused once app_shutting_down is true"
        );
        assert!(
            state.try_acquire_sampler().is_err(),
            "auto-sampler must be refused once app_shutting_down is true"
        );

        // 2. run_guarded_update_task releases update_running BEFORE emitting terminal events
        //    across completed, failed, cancelled, AND panic paths!
        for case in ["completed", "failed", "cancelled", "panic"] {
            let running = Arc::new(AtomicBool::new(true));
            let mut running_at_emit = true;
            let mut emitted_stage = String::new();
            let flag_in_emit = Arc::clone(&running);

            let res = run_guarded_update_task(
                AtomicFlagGuard(Arc::clone(&running)),
                None,
                || match case {
                    "completed" => Ok((
                        "/tmp/pkg.zip".to_string(),
                        UpdateProgressEvent {
                            stage: "completed".to_string(),
                            percent: 100,
                            downloaded_bytes: 1024,
                            total_bytes: 1024,
                            message: "done".to_string(),
                            saved_path: Some("/tmp/pkg.zip".to_string()),
                        },
                    )),
                    "failed" => Err((
                        "network error".to_string(),
                        UpdateProgressEvent {
                            stage: "failed".to_string(),
                            percent: 0,
                            downloaded_bytes: 0,
                            total_bytes: 0,
                            message: "network error".to_string(),
                            saved_path: None,
                        },
                    )),
                    "cancelled" => Err((
                        "更新下载已取消".to_string(),
                        UpdateProgressEvent {
                            stage: "cancelled".to_string(),
                            percent: 0,
                            downloaded_bytes: 0,
                            total_bytes: 0,
                            message: "更新下载已取消".to_string(),
                            saved_path: None,
                        },
                    )),
                    _ => panic!("simulated updater panic"),
                },
                |ev| {
                    running_at_emit = flag_in_emit.load(Ordering::SeqCst);
                    emitted_stage = ev.stage;
                },
            );

            assert!(
                !running_at_emit,
                "case '{}': update_running MUST be false BEFORE terminal event is emitted",
                case
            );
            assert!(!running.load(Ordering::SeqCst));
            match case {
                "completed" => {
                    assert!(res.is_ok());
                    assert_eq!(emitted_stage, "completed");
                }
                "cancelled" => {
                    assert!(res.is_err());
                    assert_eq!(emitted_stage, "cancelled");
                }
                _ => {
                    assert!(res.is_err());
                    assert_eq!(emitted_stage, "failed");
                }
            }
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_playback_snapshot_structured_status_codes_and_banner_payloads() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_snapshot_i18n_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        // 1. Idle snapshot emits status_code = "idle" and omits empty status_params
        let idle = build_playback_snapshot(&state);
        assert_eq!(idle.status_code.as_deref(), Some("idle"));
        assert!(idle.status_params.is_none());
        let idle_json = serde_json::to_value(&idle).unwrap();
        assert_eq!(idle_json["statusCode"], "idle");
        assert!(idle_json.get("statusParams").is_none());

        // 2. Armed waiting -> Playing -> Paused -> Emergency Stopped -> Finished
        state.set_live_status("音频对拍待命（等待基准轨首音）", "armed_waiting", None);
        *state.playback_state.lock().unwrap() = PlaybackState::Armed;
        let armed = build_playback_snapshot(&state);
        assert_eq!(armed.status_code.as_deref(), Some("armed_waiting"));

        state.set_live_status("演奏中", "playing", None);
        *state.playback_state.lock().unwrap() = PlaybackState::Playing;
        let playing = build_playback_snapshot(&state);
        assert_eq!(playing.status_code.as_deref(), Some("playing"));

        state.set_live_status("已暂停", "paused", None);
        *state.playback_state.lock().unwrap() = PlaybackState::Paused;
        let paused = build_playback_snapshot(&state);
        assert_eq!(paused.status_code.as_deref(), Some("paused"));

        state.trigger_emergency_stop("structured status test");
        let stopped = build_playback_snapshot(&state);
        assert_eq!(stopped.state, PlaybackState::Idle);
        assert_eq!(stopped.status_code.as_deref(), Some("emergency_stopped"));
        assert!(stopped.status_params.is_none());

        // 3. Parameterized status (key test pressing) serializes statusParams cleanly
        let (run_id, _token) = state.begin_new_playback_run().expect("run starts");
        state.set_live_status(
            "键位测试 3/15：轻按 [I]",
            "key_test_pressing",
            status_params([
                ("current", "3".to_string()),
                ("total", "15".to_string()),
                ("key", "I".to_string()),
            ]),
        );
        let pressing = build_playback_snapshot(&state);
        let pressing_json = serde_json::to_value(&pressing).unwrap();
        assert_eq!(pressing_json["statusCode"], "key_test_pressing");
        assert_eq!(pressing_json["statusParams"]["current"], "3");
        assert_eq!(pressing_json["statusParams"]["total"], "15");
        assert_eq!(pressing_json["statusParams"]["key"], "I");

        // 4. Finishing current run updates both status_message and status_code
        assert!(state.finish_playback_run_if_current(
            run_id,
            "本轨演奏完成",
            "playback_finished",
            None
        ));
        let finished = build_playback_snapshot(&state);
        assert_eq!(finished.state, PlaybackState::Idle);
        assert_eq!(finished.status_message, "本轨演奏完成");
        assert_eq!(finished.status_code.as_deref(), Some("playback_finished"));
        assert!(finished.status_params.is_none());

        // 5. Backward compatibility: legacy snapshot JSON without statusCode/statusParams deserializes
        let legacy_json = serde_json::json!({
            "state": "idle",
            "trackName": "",
            "instrumentName": "",
            "currentMs": 0,
            "totalMs": 0,
            "speed": 1.0,
            "activeKeys": [],
            "statusMessage": "待机中"
        });
        let legacy_snap: PlaybackSnapshot = serde_json::from_value(legacy_json).unwrap();
        assert_eq!(legacy_snap.status_code, None);
        assert_eq!(legacy_snap.status_params, None);

        // 6. OverlayBannerPayload serializes structured code + params cleanly and omits empty params
        let banner = build_overlay_banner_payload(
            "采音完成：15 键 · 48000Hz（支持延音）",
            "success",
            Some("sampler_completed"),
            status_params([
                ("keyCount", "15".to_string()),
                ("sampleRate", "48000".to_string()),
                ("sustain", "true".to_string()),
            ]),
        );
        let banner_json = serde_json::to_value(&banner).unwrap();
        assert_eq!(banner_json["tone"], "success");
        assert_eq!(banner_json["code"], "sampler_completed");
        assert_eq!(banner_json["params"]["keyCount"], "15");
        assert_eq!(banner_json["params"]["sampleRate"], "48000");
        assert_eq!(banner_json["params"]["sustain"], "true");

        let simple_banner = build_overlay_banner_payload(
            "悬浮窗已恢复并解除点击穿透",
            "success",
            Some("overlay_recovered"),
            None,
        );
        let simple_json = serde_json::to_value(&simple_banner).unwrap();
        assert_eq!(simple_json["code"], "overlay_recovered");
        assert!(simple_json.get("params").is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_tauri_capabilities_default_contract() {
        let raw = include_str!("../capabilities/default.json");
        let parsed: serde_json::Value =
            serde_json::from_str(raw).expect("capabilities/default.json must be valid JSON");

        let windows: Vec<&str> = parsed["windows"]
            .as_array()
            .expect("capabilities/default.json must define a 'windows' array")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        for required_window in ["main", "overlay"] {
            assert!(
                windows.contains(&required_window),
                "capabilities/default.json must include window '{required_window}', got: {windows:?}"
            );
        }

        let permissions: Vec<&str> = parsed["permissions"]
            .as_array()
            .expect("capabilities/default.json must define a 'permissions' array")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        for required_permission in [
            "core:default",
            "core:window:allow-show",
            "core:window:allow-hide",
            "core:window:allow-set-ignore-cursor-events",
            "core:window:allow-set-size",
            "core:window:allow-start-dragging",
            "global-shortcut:default",
        ] {
            assert!(
                permissions.contains(&required_permission),
                "capabilities/default.json must include permission '{required_permission}', got: {permissions:?}"
            );
        }
    }

    #[test]
    fn test_issue_67_delete_saved_project_clears_all_three_active_fields_atomically() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_issue67_delete_active_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        let bytes = build_demo_midi_bytes();
        let proj_a = MidiImporter.import_bytes("Song A", &bytes).unwrap();
        let proj_b = MidiImporter.import_bytes("Song B", &bytes).unwrap();

        analyze_project_for_state(proj_a, Some("proj_a".to_string()), &state).unwrap();
        analyze_project_for_state(proj_b, Some("proj_b".to_string()), &state).unwrap();
        assert_eq!(
            state.active_project_id.lock().unwrap().as_deref(),
            Some("proj_b")
        );
        assert!(state.active_project.lock().unwrap().is_some());
        assert!(state.active_analysis.lock().unwrap().is_some());

        // 1. Deleting non-active proj_a leaves active proj_b completely intact
        let after_del_a = delete_saved_project_in_state(&state, "proj_a").unwrap();
        assert_eq!(after_del_a.len(), 1);
        assert_eq!(after_del_a[0].id, "proj_b");
        assert_eq!(
            state.active_project_id.lock().unwrap().as_deref(),
            Some("proj_b")
        );
        assert!(state.active_project.lock().unwrap().is_some());
        assert!(state.active_analysis.lock().unwrap().is_some());

        // 2. Deleting active proj_b clears active_project_id, active_project, AND active_analysis
        let after_del_b = delete_saved_project_in_state(&state, "proj_b").unwrap();
        assert!(after_del_b.is_empty());
        assert!(state.active_project_id.lock().unwrap().is_none());
        assert!(state.active_project.lock().unwrap().is_none());
        assert!(state.active_analysis.lock().unwrap().is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_issue_67_startup_custom_instruments_sanitization_and_save_settings_serialization() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_issue67_sanitize_settings_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Plant mixed-case/padded built-in, legacy alias, blank, and padded valid custom entries
        let make_inst = |id: &str| InstrumentProfile {
            id: id.to_string(),
            name_zh: format!("测试_{}", id.trim()),
            name_en: format!("Test {}", id.trim()),
            archetype: InstrumentArchetype::Melody15KeyNonsustain,
            key_count: 15,
            base_octave: 4,
            min_midi_c: 60,
            max_midi_c: 84,
            custom_pitches_c: None,
            supports_sustain: false,
            recommended_roles: vec!["melody".to_string()],
            synth_timbre: "harp".to_string(),
            verified_on_steam: false,
            icon_asset: None,
        };
        let dirty = vec![
            make_inst(" Piano_Standard "),
            make_inst("DRUM_LARGE"),
            make_inst("   "),
            make_inst(" custom_starlight_harp "),
            make_inst("Custom_Starlight_Harp"),
        ];
        fs::write(
            dir.join("custom_instruments.json"),
            serde_json::to_string_pretty(&dirty).unwrap(),
        )
        .unwrap();

        let state = SharedAppState::new(dir.clone());
        {
            let reg = state.registry.lock().unwrap();
            assert!(reg.get("custom_starlight_harp").is_some());
            assert!(reg.get(" custom_starlight_harp ").is_none());
            assert!(reg.get("Custom_Starlight_Harp").is_none());
            assert!(reg.get(" Piano_Standard ").is_none());
            assert!(reg.get("DRUM_LARGE").is_none());
        }
        let persisted: Vec<InstrumentProfile> =
            serde_json::from_str(&fs::read_to_string(dir.join("custom_instruments.json")).unwrap())
                .unwrap();
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[0].id, "custom_starlight_harp");

        // Concurrent save_settings_in_state calls keep disk settings.json and in-memory settings in sync
        let mut handles = Vec::new();
        for idx in 0..8usize {
            let st = state.clone();
            handles.push(thread::spawn(move || {
                let s = AppSettings {
                    target_process_name: format!("Sky_{}.exe", idx),
                    ..Default::default()
                };
                save_settings_in_state(&st, s).unwrap();
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let mem_proc = state.settings.lock().unwrap().target_process_name.clone();
        let disk_settings: AppSettings =
            serde_json::from_str(&fs::read_to_string(dir.join("settings.json")).unwrap()).unwrap();
        assert_eq!(
            mem_proc, disk_settings.target_process_name,
            "config_write_lock must keep in-memory settings and settings.json strictly consistent"
        );

        // Concurrent update_settings_in_state mutations to independent fields must both survive
        let st_a = state.clone();
        let st_b = state.clone();
        let h_a = thread::spawn(move || {
            update_settings_in_state(&st_a, |s| {
                s.sync.detected_scene_key = 7;
                s.sync.detected_scene_octave = 5;
            })
            .unwrap();
        });
        let h_b = thread::spawn(move || {
            update_settings_in_state(&st_b, |s| {
                s.developer_mode = true;
            })
            .unwrap();
        });
        h_a.join().unwrap();
        h_b.join().unwrap();
        let final_mem = state.settings.lock().unwrap().clone();
        let final_disk: AppSettings =
            serde_json::from_str(&fs::read_to_string(dir.join("settings.json")).unwrap()).unwrap();
        assert_eq!(final_mem.sync.detected_scene_key, 7);
        assert_eq!(final_mem.sync.detected_scene_octave, 5);
        assert!(final_mem.developer_mode);
        assert_eq!(final_disk.sync.detected_scene_key, 7);
        assert_eq!(final_disk.sync.detected_scene_octave, 5);
        assert!(final_disk.developer_mode);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_issue_67_nsis_spawn_failure_keeps_app_alive_and_success_latches_shutdown() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_issue67_nsis_spawn_rollback_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        // 1. Simulate active playback + failing installer spawn (e.g., Defender/SmartScreen block)
        *state.playback_state.lock().unwrap() = PlaybackState::Playing;
        state.live_active_keys.lock().unwrap().insert(3);
        let fail_events = std::cell::RefCell::new(Vec::new());
        let fail_res = quiesce_and_spawn_update_installer(
            &state,
            "simulated failed NSIS spawn",
            || {
                fail_events.borrow_mut().push("destroy_overlay");
            },
            || {
                fail_events.borrow_mut().push("spawn");
                Err("Access is denied (SmartScreen)")
            },
        );
        assert!(fail_res.is_err());
        assert_eq!(
            *fail_events.borrow(),
            vec!["destroy_overlay", "spawn"],
            "overlay must be destroyed BEFORE attempting spawn()"
        );
        // Active tasks were cleanly quiesced...
        assert_eq!(*state.playback_state.lock().unwrap(), PlaybackState::Idle);
        assert!(state.live_active_keys.lock().unwrap().is_empty());
        assert!(state.sampler_cancel_flag.load(Ordering::SeqCst));
        // ...but irreversible shutdown flags MUST remain false so the live app stays usable!
        assert!(
            !state.app_shutting_down.load(Ordering::SeqCst),
            "failed spawn() must NOT latch app_shutting_down"
        );
        assert!(
            !state.hotkey_shutdown.load(Ordering::SeqCst),
            "failed spawn() must NOT kill the global hotkey thread"
        );
        assert!(ensure_overlay_allowed(&state).is_ok());
        assert!(state.try_acquire_sampler().is_ok());

        // 2. Subsequent successful spawn() latches both app_shutting_down & hotkey_shutdown to true
        let ok_events = std::cell::RefCell::new(Vec::new());
        let ok_res: Result<(), &str> = quiesce_and_spawn_update_installer(
            &state,
            "simulated successful NSIS spawn",
            || {
                ok_events.borrow_mut().push("destroy_overlay");
            },
            || {
                ok_events.borrow_mut().push("spawn");
                Ok(())
            },
        );
        assert!(ok_res.is_ok());
        assert_eq!(*ok_events.borrow(), vec!["destroy_overlay", "spawn"]);
        assert!(state.app_shutting_down.load(Ordering::SeqCst));
        assert!(state.hotkey_shutdown.load(Ordering::SeqCst));
        assert!(ensure_overlay_allowed(&state).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_resolve_armed_sync_target_across_octaves_pitched8_custom_and_unpitched_issue_75() {
        let mut reg = InstrumentRegistry::load_embedded().expect("load embedded instruments");
        // User calibrated in F Major (key=5) holding piano_standard (Oct 4) -> scene_octave_offset = 0
        let sync = SyncConfig {
            audio_device_id: None,
            user_offset_ms: -35,
            sustain_release_gap_ms: 35,
            key_adapt_mode: skyduet_platform::config::KeyAdaptMode::LocalHarmonious,
            detected_scene_key: 5,
            detected_scene_octave: 4,
            scene_octave_offset: normalize_scene_octave_offset(4, reg.get("piano_standard")),
        };
        assert_eq!(sync.scene_octave_offset, 0);

        // 1. Anchor switched to Winter Piano (Oct 5, key 0) -> F5 (MIDI 77), NOT F4 (MIDI 65)!
        let winter_anchor = AnchorTrackSummary {
            instrument_id: "piano_winter".to_string(),
            mode: MappingMode::Melody15Key,
        };
        let winter_res =
            resolve_armed_sync_target(&reg, Some(&winter_anchor), None, Some(0), &sync);
        match winter_res {
            ArmedSyncTarget::Ready {
                target_midi,
                target_freq_hz,
                ..
            } => {
                assert_eq!(target_midi, 77);
                assert!((target_freq_hz - midi_to_freq(77)).abs() < 1e-6);
            }
            other => panic!("expected Ready for piano_winter, got {:?}", other),
        }

        // 2. Anchor switched to Harp (Oct 3, key 0) -> F3 (MIDI 53)
        let harp_res = resolve_armed_sync_target(&reg, None, Some("harp"), Some(0), &sync);
        match harp_res {
            ArmedSyncTarget::Ready { target_midi, .. } => assert_eq!(target_midi, 53),
            other => panic!("expected Ready for harp, got {:?}", other),
        }

        // 3. Anchor switched to Cello (Oct 2, key 0) -> F2 (MIDI 41)
        let cello_res = resolve_armed_sync_target(&reg, None, Some("cello"), Some(0), &sync);
        match cello_res {
            ArmedSyncTarget::Ready { target_midi, .. } => assert_eq!(target_midi, 41),
            other => panic!("expected Ready for cello, got {:?}", other),
        }

        // 4. Pitched 8-key Handpan & Bell (custom_pitches_c + scene_key)
        let handpan_res =
            resolve_armed_sync_target(&reg, None, Some("handpan_sanctuary"), Some(0), &sync);
        match handpan_res {
            ArmedSyncTarget::Ready { target_midi, .. } => assert_eq!(target_midi, 55), // D3(50)+5 = G3(55)
            other => panic!("expected Ready for handpan_sanctuary, got {:?}", other),
        }
        let bell_res = resolve_armed_sync_target(&reg, None, Some("bell_small"), Some(0), &sync);
        match bell_res {
            ArmedSyncTarget::Ready { target_midi, .. } => assert_eq!(target_midi, 77), // C5(72)+5 = F5(77)
            other => panic!("expected Ready for bell_small, got {:?}", other),
        }

        // 5. Custom instrument lookup
        reg.register_custom(InstrumentProfile {
            id: "custom_celesta".to_string(),
            name_zh: "自定义钢片琴".to_string(),
            name_en: "Custom Celesta".to_string(),
            archetype: InstrumentArchetype::Melody15KeyNonsustain,
            key_count: 15,
            base_octave: 5,
            min_midi_c: 72,
            max_midi_c: 96,
            custom_pitches_c: None,
            supports_sustain: false,
            recommended_roles: vec!["melody".to_string()],
            synth_timbre: "piano".to_string(),
            verified_on_steam: false,
            icon_asset: None,
        });
        let custom_res =
            resolve_armed_sync_target(&reg, None, Some("custom_celesta"), Some(4), &sync);
        match custom_res {
            ArmedSyncTarget::Ready { target_midi, .. } => assert_eq!(target_midi, 84), // 72+5+7 = C6
            other => panic!("expected Ready for custom_celesta, got {:?}", other),
        }

        // 6. Unpitched percussion anchor must return UnsupportedAnchor(UnpitchedPercussion)
        let drum_anchor = AnchorTrackSummary {
            instrument_id: "drum_standard".to_string(),
            mode: MappingMode::GmDrum8Key,
        };
        let drum_res = resolve_armed_sync_target(&reg, Some(&drum_anchor), None, Some(0), &sync);
        assert!(matches!(
            drum_res,
            ArmedSyncTarget::UnsupportedAnchor {
                reason: ArmedSyncUnsupportedReason::UnpitchedPercussion,
                ..
            }
        ));

        // Even if a pitched instrument is mapped in MelodyToDrum8Key mode, reject cleanly via mode check
        let pitched_as_drum_anchor = AnchorTrackSummary {
            instrument_id: "piano_standard".to_string(),
            mode: MappingMode::MelodyToDrum8Key,
        };
        assert!(matches!(
            resolve_armed_sync_target(
                &reg,
                Some(&pitched_as_drum_anchor),
                Some("piano_standard"),
                Some(0),
                &sync
            ),
            ArmedSyncTarget::UnsupportedAnchor {
                reason: ArmedSyncUnsupportedReason::UnpitchedPercussion,
                ..
            }
        ));

        // Legacy alias resolution works for both pitched ("synth_keyboard" -> piano_standard)
        // and unpitched ("drum_large" -> drum_fortune) anchors
        match resolve_armed_sync_target(&reg, None, Some("synth_keyboard"), Some(0), &sync) {
            ArmedSyncTarget::Ready {
                instrument_id,
                target_midi,
                ..
            } => {
                assert_eq!(instrument_id, "piano_standard");
                assert_eq!(target_midi, 65);
            }
            other => panic!("expected Ready for synth_keyboard alias, got {:?}", other),
        }
        assert!(matches!(
            resolve_armed_sync_target(&reg, None, Some("drum_large"), Some(0), &sync),
            ArmedSyncTarget::UnsupportedAnchor {
                reason: ArmedSyncUnsupportedReason::UnpitchedPercussion,
                ..
            }
        ));

        // Explicit pitched anchor_instrument_id overriding a stale drum anchor_track resolves cleanly
        match resolve_armed_sync_target(
            &reg,
            Some(&drum_anchor),
            Some("piano_winter"),
            Some(0),
            &sync,
        ) {
            ArmedSyncTarget::Ready {
                instrument_id,
                target_midi,
                ..
            } => {
                assert_eq!(instrument_id, "piano_winter");
                assert_eq!(target_midi, 77);
            }
            other => panic!(
                "expected explicit piano_winter to override stale drum anchor, got {:?}",
                other
            ),
        }

        // Out-of-range key on 8-key pitched instrument returns InvalidKeyOrPitch
        assert!(matches!(
            resolve_armed_sync_target(&reg, None, Some("handpan_sanctuary"), Some(12), &sync),
            ArmedSyncTarget::UnsupportedAnchor {
                reason: ArmedSyncUnsupportedReason::InvalidKeyOrPitch,
                ..
            }
        ));
    }

    #[test]
    fn test_streaming_audio_sync_scanner_cross_octave_trigger_and_mismatch_hint() {
        let sr = 48_000u32;
        let f_winter_f5 = midi_to_freq(77); // 698.46Hz
        let f_piano_f4 = midi_to_freq(65); // 349.23Hz
        let chunk_len = (sr as usize * 80) / 1000;

        // Build 480ms audio where Winter Piano plays F5 starting at 160ms
        let total = chunk_len * 6;
        let mut pcm = vec![0.0f32; total];
        let start = chunk_len * 2;
        for (idx, sample) in pcm.iter_mut().enumerate().skip(start) {
            let t = ((idx - start) as f64) / (sr as f64);
            *sample = (0.60 * (2.0 * std::f64::consts::PI * f_winter_f5 * t).sin()
                + 0.18 * (2.0 * std::f64::consts::PI * 2.0 * f_winter_f5 * t).sin())
                as f32;
        }

        // Old buggy F4 scanner must NOT falsely trigger on F5 AND must capture +1 octave diagnostic hint
        let mut wrong_oct_scanner = StreamingAudioSyncScanner::new(f_piano_f4, 0, -35);
        for chunk in pcm.chunks(chunk_len) {
            assert!(
                wrong_oct_scanner
                    .push_chunk(chunk, sr, Instant::now())
                    .is_none(),
                "F4 scanner must not falsely trigger on F5"
            );
        }
        let hint = wrong_oct_scanner
            .last_octave_mismatch()
            .expect("must record +1 octave mismatch diagnostic hint");
        assert_eq!(hint.octave_delta, 1);

        // Fixed F5 scanner triggers promptly on Winter Piano F5!
        let mut fixed_f5_scanner = StreamingAudioSyncScanner::new(f_winter_f5, 0, -35);
        let mut matched = None;
        for chunk in pcm.chunks(chunk_len) {
            if let Some(m) = fixed_f5_scanner.push_chunk(chunk, sr, Instant::now()) {
                matched = Some(m);
                break;
            }
        }
        assert!(
            matched.is_some(),
            "F5 scanner must trigger on Winter Piano F5"
        );
    }

    #[test]
    fn test_issue_81_read_and_import_score_path_validates_ext_size_and_imports_formats() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_issue81_score_pick_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // 1. Valid MIDI imports cleanly and populates optimal key + highlight clip
        let midi_path = dir.join("demo_song.mid");
        fs::write(&midi_path, build_demo_midi_bytes()).unwrap();
        let (midi_name, midi_proj) =
            read_and_import_score_path(&midi_path).expect("valid .mid should import");
        assert_eq!(midi_name, "demo_song.mid");
        assert_eq!(midi_proj.meta.source_type, "midi");
        assert!(!midi_proj.tracks.is_empty());

        // 2. Valid .skyduet round-trip imports cleanly
        let skyduet_path = dir.join("saved_piece.skyduet");
        fs::write(&skyduet_path, serde_json::to_vec(&midi_proj).unwrap()).unwrap();
        let (proj_name, proj_loaded) =
            read_and_import_score_path(&skyduet_path).expect("valid .skyduet should import");
        assert_eq!(proj_name, "saved_piece.skyduet");
        assert_eq!(proj_loaded.tracks.len(), midi_proj.tracks.len());

        // 3. Disallowed extensions (.exe, .mp3, missing ext) are rejected before parsing
        let exe_path = dir.join("malicious.exe");
        fs::write(&exe_path, b"MZfake").unwrap();
        assert!(read_and_import_score_path(&exe_path).is_err());

        let mp3_path = dir.join("audio.mp3");
        fs::write(&mp3_path, b"ID3fake").unwrap();
        assert!(read_and_import_score_path(&mp3_path).is_err());

        let no_ext_path = dir.join("noext");
        fs::write(&no_ext_path, b"123").unwrap();
        assert!(read_and_import_score_path(&no_ext_path).is_err());

        // 4. Empty file and oversized (> 16 MB) file are rejected
        let empty_path = dir.join("empty.mid");
        fs::write(&empty_path, b"").unwrap();
        assert!(read_and_import_score_path(&empty_path).is_err());

        let huge_path = dir.join("huge.mid");
        fs::write(&huge_path, vec![0u8; MAX_SCORE_IMPORT_BYTES + 1]).unwrap();
        assert!(read_and_import_score_path(&huge_path).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_issue_81_native_dialog_commands_are_async_and_never_accept_arbitrary_path_arg() {
        let src = include_str!("lib.rs");
        let runtime_src = src
            .split("#[cfg(test)]")
            .next()
            .expect("lib.rs must contain #[cfg(test)]");

        for cmd_name in [
            "pick_and_import_score_file",
            "pick_and_save_custom_instrument_icon",
            "pick_custom_instrument_icon_file",
        ] {
            let needle = format!("async fn {}(", cmd_name);
            let start = runtime_src
                .find(&needle)
                .unwrap_or_else(|| panic!("expected async command `{cmd_name}` in lib.rs"));
            let sig_slice = &runtime_src[start..];
            let sig_end = sig_slice
                .find(") ->")
                .unwrap_or_else(|| panic!("missing return type on `{cmd_name}`"));
            let signature = &sig_slice[..sig_end];
            assert!(
                !signature.to_ascii_lowercase().contains("path"),
                "native dialog command `{cmd_name}` must NEVER accept a frontend-supplied file path parameter: {signature}"
            );
            assert!(
                runtime_src.contains(&format!("{},", cmd_name)),
                "native dialog command `{cmd_name}` must be registered in generate_handler!"
            );
        }

        // Also verify RAII file dialog exclusivity guard blocks concurrent dialogs and releases on drop
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_issue81_dialog_guard_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());
        {
            let _guard = try_acquire_file_dialog(&state, true).expect("first acquire succeeds");
            assert!(
                try_acquire_file_dialog(&state, true).is_err(),
                "concurrent native file dialog must be rejected while one is open"
            );
            assert!(try_acquire_file_dialog(&state, false).is_err());
        }
        // Released cleanly on drop
        let _guard2 =
            try_acquire_file_dialog(&state, false).expect("guard must release cleanly after drop");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_build_project_analysis_drives_clipping_by_effective_scene_mode_issue_76() {
        use skyduet_core::model::{
            ClipRange, SourceKind, SourceNote, TrackMapping, TrackRole, HARMONY_HALL_LIMIT_MS,
            SHARED_MEMORY_LIMIT_MS,
        };

        let dir = std::env::temp_dir().join(format!(
            "skyduet_issue76_analysis_test_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        // Long 140s track with notes at 0ms, 50s, and 130s
        let make_track = |id: &str| Track {
            id: id.to_string(),
            name: id.to_string(),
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
            source_notes: vec![
                SourceNote {
                    time_ms: 0,
                    duration_ms: 500,
                    midi: Some(60),
                    gm_drum: None,
                    velocity: 90,
                },
                SourceNote {
                    time_ms: 50_000,
                    duration_ms: 500,
                    midi: Some(64),
                    gm_drum: None,
                    velocity: 90,
                },
                SourceNote {
                    time_ms: 130_000,
                    duration_ms: 500,
                    midi: Some(67),
                    gm_drum: None,
                    velocity: 90,
                },
            ],
        };

        // 1. Legacy v1.1 Solo JSON (playMode: "solo", scene_mode: None, stale 0..55s clip)
        //    deserializes via edge migration to FullSong and MUST NOT truncate 130s note!
        let legacy_solo_json = serde_json::json!({
            "schemaVersion": "1.1",
            "meta": { "title": "Legacy Solo Long", "sourceType": "midi", "bpm": 120.0, "durationMs": 140_000 },
            "playMode": "solo",
            "tuning": { "targetKey": 0, "accidentalPolicy": "nearest_diatonic" },
            "duetClip": {
                "maxLimitMs": 60_000, "leadBufferMs": 2_000, "tailBufferMs": 3_000,
                "startMs": 0, "endMs": 55_000
            },
            "tracks": [make_track("t1")]
        });
        let legacy_solo: SkyDuetProject = serde_json::from_value(legacy_solo_json).unwrap();
        let solo_res = build_project_analysis(legacy_solo, &state).expect("analyze legacy solo");
        assert_eq!(solo_res.project.schema_version, "1.2");
        assert_eq!(
            solo_res.project.effective_scene_mode(),
            ClipSceneMode::FullSong
        );
        assert_eq!(solo_res.mapped_tracks[0].mapped_notes, 3);
        assert_eq!(
            solo_res.mapped_tracks[0].events.last().unwrap().time_ms,
            130_000
        );

        // 2. Legacy v1.1 Duet JSON (playMode: "duet", 40s..95s) -> Custom, preserves 60s range & excludes 0ms and 130s!
        let legacy_duet_json = serde_json::json!({
            "schemaVersion": "1.1",
            "meta": { "title": "Legacy Duet 60s", "sourceType": "midi", "bpm": 120.0, "durationMs": 140_000 },
            "playMode": "duet",
            "tuning": { "targetKey": 0, "accidentalPolicy": "nearest_diatonic" },
            "duetClip": {
                "maxLimitMs": 60_000, "leadBufferMs": 2_000, "tailBufferMs": 3_000,
                "startMs": 40_000, "endMs": 95_000
            },
            "tracks": [make_track("t1"), make_track("t2")]
        });
        let legacy_duet: SkyDuetProject = serde_json::from_value(legacy_duet_json).unwrap();
        let duet_res = build_project_analysis(legacy_duet, &state).expect("analyze legacy duet");
        assert_eq!(
            duet_res.project.effective_scene_mode(),
            ClipSceneMode::Custom
        );
        assert_eq!(duet_res.project.duet_clip.max_limit_ms, 60_000);
        assert_eq!(duet_res.project.duet_clip.start_ms, 40_000);
        assert_eq!(duet_res.project.duet_clip.end_ms, 95_000);
        assert_eq!(duet_res.mapped_tracks[0].mapped_notes, 1);
        let clipped_mixdown = duet_res
            .solo_mixdown_report
            .as_ref()
            .expect("multi-track clipped project must emit clipped solo_mixdown_report");
        assert_eq!(
            clipped_mixdown.mapped_notes, 1,
            "solo_mixdown_report in clipped scene mode must respect active_tracks clip window"
        );
        assert_eq!(clipped_mixdown.events[0].time_ms, 0);

        // 3. First entry into HarmonyHall (harmony_hall_clip: None) auto-recommends 55s window & preserves shared_memory_clip
        let mut switched = duet_res.project;
        switched.duet_clip.shared_memory_clip = Some(ClipRange {
            start_ms: 5_000,
            end_ms: 120_000,
        });
        switched.duet_clip.scene_mode = Some(ClipSceneMode::HarmonyHall);
        switched.duet_clip.max_limit_ms = HARMONY_HALL_LIMIT_MS;
        let hh_res = build_project_analysis(switched, &state).expect("analyze harmony hall");
        assert_eq!(hh_res.project.duet_clip.max_limit_ms, HARMONY_HALL_LIMIT_MS);
        assert_eq!(
            hh_res.project.duet_clip.end_ms - hh_res.project.duet_clip.start_ms,
            55_000
        );
        assert!(hh_res.project.duet_clip.harmony_hall_clip.is_some());
        assert_eq!(
            hh_res.project.duet_clip.shared_memory_clip,
            Some(ClipRange {
                start_ms: 5_000,
                end_ms: 120_000
            })
        );

        // Switching back to SharedMemory restores saved 120s slot without overwriting HarmonyHall slot
        let mut back_sm = hh_res.project;
        back_sm.duet_clip.scene_mode = Some(ClipSceneMode::SharedMemory);
        back_sm.duet_clip.max_limit_ms = SHARED_MEMORY_LIMIT_MS;
        back_sm.duet_clip.start_ms = 5_000;
        back_sm.duet_clip.end_ms = 120_000;
        let sm_res = build_project_analysis(back_sm, &state).expect("analyze shared memory");
        assert_eq!(sm_res.project.duet_clip.start_ms, 5_000);
        assert_eq!(sm_res.project.duet_clip.end_ms, 120_000);
        assert!(sm_res.project.duet_clip.harmony_hall_clip.is_some());

        // Switching to FullSong unclips all 3 notes
        let mut back_full = sm_res.project;
        back_full.duet_clip.scene_mode = Some(ClipSceneMode::FullSong);
        let full_res = build_project_analysis(back_full, &state).expect("analyze full song");
        assert_eq!(
            full_res.project.effective_scene_mode(),
            ClipSceneMode::FullSong
        );
        assert_eq!(full_res.mapped_tracks[0].mapped_notes, 3);
        let full_mixdown = full_res
            .solo_mixdown_report
            .as_ref()
            .expect("multi-track full_song project must emit full-length solo_mixdown_report");
        assert_eq!(full_mixdown.mapped_notes, 3);
        assert_eq!(full_mixdown.events.last().unwrap().time_ms, 130_000);

        // 4. Song-level rename & arrangement meta update synchronize active state cleanly (#77)
        let saved_a = analyze_project_for_state(
            full_res.project.clone(),
            Some("song_ver_a".to_string()),
            &state,
        )
        .expect("save ver a");
        assert_eq!(saved_a.project.meta.title, "Legacy Duet 60s");
        let _saved_b =
            analyze_project_for_state(full_res.project, Some("song_ver_b".to_string()), &state)
                .expect("save ver b");

        // Group song_ver_b (currently active) into song_ver_a and set arrangement label
        let meta_resp = update_arrangement_meta_in_state(
            &state,
            "song_ver_b",
            ArrangementMetaUpdate {
                song_id: Some("song_ver_a".to_string()),
                song_title: None,
                arrangement_label: Some(Some("音乐厅 60s".to_string())),
            },
        )
        .expect("group active arrangement");
        assert!(meta_resp.active_analysis.is_some());
        assert_eq!(
            meta_resp
                .active_analysis
                .as_ref()
                .unwrap()
                .project
                .meta
                .arrangement_label
                .as_deref(),
            Some("音乐厅 60s")
        );

        // Rename song updates both versions on disk and synchronizes active_analysis
        let rename_resp =
            rename_song_in_state(&state, "song_ver_a", "晨岛终章").expect("rename song");
        assert!(rename_resp.active_analysis.is_some());
        assert_eq!(
            rename_resp
                .active_analysis
                .as_ref()
                .unwrap()
                .project
                .meta
                .title,
            "晨岛终章"
        );
        assert!(rename_resp
            .projects
            .iter()
            .all(|m| m.song_id == "song_ver_a" && m.song_title == "晨岛终章"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_issue_79_inventory_export_triggers_and_arranger_context_paths() {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_issue79_inventory_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());

        // 1. build_arranger_context_paths initializes inbox/ and exports inventory.json when absent
        let ctx = build_arranger_context_paths(&state).expect("build arranger context paths");
        assert!(Path::new(&ctx.inbox_dir).is_dir());
        assert!(Path::new(&ctx.inventory_path).is_file());
        assert_eq!(ctx.skill_guide_url, DEFAULT_SKILL_GUIDE_URL);

        // 2. Registering a custom instrument refreshes inventory.json automatically
        let custom_inst = InstrumentProfile {
            id: "custom_aurora_harp".to_string(),
            name_zh: "欧若拉竖琴".to_string(),
            name_en: "Aurora Harp".to_string(),
            archetype: InstrumentArchetype::Melody15KeyNonsustain,
            key_count: 15,
            base_octave: 4,
            min_midi_c: 60,
            max_midi_c: 84,
            custom_pitches_c: None,
            supports_sustain: false,
            recommended_roles: vec!["melody".to_string()],
            synth_timbre: "harp".to_string(),
            verified_on_steam: false,
            icon_asset: None,
        };
        register_custom_instrument_in_state(&state, custom_inst)
            .expect("register custom instrument");

        let inv_after_register: InstrumentInventory = serde_json::from_str(
            &fs::read_to_string(dir.join("inventory.json")).expect("read inventory.json"),
        )
        .expect("parse inventory.json");
        let custom_entry = inv_after_register
            .instruments
            .iter()
            .find(|i| i.id == "custom_aurora_harp")
            .expect("custom instrument must appear in inventory.json");
        assert!(custom_entry.is_custom);
        assert!(!custom_entry.supports_sustain);

        // 3. Updating instrument sustain refreshes inventory.json automatically
        update_instrument_sustain_in_state(&state, "custom_aurora_harp", true)
            .expect("update custom sustain");
        let inv_after_sustain: InstrumentInventory = serde_json::from_str(
            &fs::read_to_string(dir.join("inventory.json")).expect("read inventory.json"),
        )
        .expect("parse inventory.json after sustain update");
        let updated_entry = inv_after_sustain
            .instruments
            .iter()
            .find(|i| i.id == "custom_aurora_harp")
            .expect("custom instrument must remain in inventory.json");
        assert!(updated_entry.supports_sustain);

        // 4. Saving drum profile via save_drum_profile_in_state automatically refreshes inventory.json
        let mut drum_profile = state
            .drum_profile_store
            .load_profiles()
            .unwrap()
            .remove("drum_standard")
            .unwrap();
        drum_profile.pad_labels[0] = "重低鼓".to_string();
        save_drum_profile_in_state(&state, drum_profile).expect("save drum profile in state");
        let inv_after_drum: InstrumentInventory = serde_json::from_str(
            &fs::read_to_string(dir.join("inventory.json"))
                .expect("read inventory.json after drum save"),
        )
        .expect("parse inventory.json after drum save");
        assert_eq!(
            inv_after_drum.drum_profiles["drum_standard"].pad_labels[0],
            "重低鼓"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_issue_112_shutdown_and_update_launching_guards_block_runtime_actions() {
        use skyduet_platform::driver::MockPlatformDriver;

        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_issue112_shutdown_guards_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());
        let mock_driver = MockPlatformDriver::new();
        let key_guard = SafeKeyGuard::new(mock_driver.clone());

        // 1. During quiesce_and_spawn_update_installer's spawn_installer window:
        //    - update_launching is true -> is_runtime_blocked_for_shutdown() is true
        //    - overlay_window_lock is ALREADY released (narrowed to destroy_overlay only)
        //    - playback, file dialog, overlay, sampler, calibration, and non-F10 hotkeys are blocked
        //    - emergency_stop hotkey remains allowed
        let spawn_err = quiesce_and_spawn_update_installer(
            &state,
            "simulated update launch window",
            || {},
            || -> Result<(), &str> {
                assert!(state.update_launching.load(Ordering::SeqCst));
                assert!(state.is_runtime_blocked_for_shutdown());
                assert!(
                    state.overlay_window_lock.try_lock().is_ok(),
                    "overlay_window_lock must NOT be held across spawn_installer()"
                );
                assert!(state.begin_new_playback_run().is_err());
                assert!(try_acquire_file_dialog(&state, true).is_err());
                assert!(try_acquire_file_dialog(&state, false).is_err());
                assert!(ensure_overlay_allowed(&state).is_err());
                assert!(state.try_acquire_sampler().is_err());
                assert!(run_calibration_capture_with_session(
                    &state,
                    &mock_driver,
                    None,
                    &key_guard,
                    "Y",
                )
                .is_err());
                assert!(mock_driver.recorded_events().is_empty());

                assert!(should_dispatch_hotkey_action(&state, "emergency_stop"));
                assert!(!should_dispatch_hotkey_action(&state, "toggle_overlay"));
                assert!(!should_dispatch_hotkey_action(&state, "play_pause"));
                assert!(!should_dispatch_hotkey_action(&state, "next_track"));
                Err("simulated spawn failure")
            },
        );
        assert!(spawn_err.is_err());

        // 2. RAII rollback after failed spawn_installer clears update_launching -> app stays usable
        assert!(!state.update_launching.load(Ordering::SeqCst));
        assert!(!state.app_shutting_down.load(Ordering::SeqCst));
        assert!(!state.is_runtime_blocked_for_shutdown());
        assert!(state.begin_new_playback_run().is_ok());
        assert!(try_acquire_file_dialog(&state, true).is_ok());
        assert!(ensure_overlay_allowed(&state).is_ok());
        assert!(should_dispatch_hotkey_action(&state, "toggle_overlay"));

        // 3. Permanent shutdown latch blocks all runtime actions except emergency_stop
        state.mark_shutting_down("test permanent shutdown");
        assert!(state.is_runtime_blocked_for_shutdown());
        assert!(state.calibration_cancel_flag.load(Ordering::SeqCst));
        assert!(state.begin_new_playback_run().is_err());
        assert!(try_acquire_file_dialog(&state, true).is_err());
        assert!(ensure_overlay_allowed(&state).is_err());
        assert!(state.try_acquire_sampler().is_err());
        assert!(should_dispatch_hotkey_action(&state, "emergency_stop"));
        assert!(!should_dispatch_hotkey_action(&state, "play_pause"));
        assert!(!should_dispatch_hotkey_action(&state, "toggle_overlay"));

        // 4. Source contract checks for entry + post-focus shutdown guards and calibration session use
        let src = include_str!("lib.rs");
        let runtime_src = src.split("#[cfg(test)]").next().unwrap();

        for (fn_sig, next_sig, focus_call) in [
            (
                "async fn test_key_sequence(",
                "fn normalize_project_instrument_aliases(",
                "focus_game_window_before_input(",
            ),
            (
                "async fn calibrate_scene_key(",
                "fn resolve_sampler_target(",
                "focus_target_window(",
            ),
            (
                "async fn start_playback_cmd(",
                "fn build_playback_snapshot(",
                "focus_game_window_before_input(",
            ),
        ] {
            let start = runtime_src
                .find(fn_sig)
                .unwrap_or_else(|| panic!("{} must exist", fn_sig));
            let end = runtime_src[start..]
                .find(next_sig)
                .map(|off| start + off)
                .unwrap_or_else(|| panic!("{} must follow {}", next_sig, fn_sig));
            let body = &runtime_src[start..end];
            let focus_pos = body
                .find(focus_call)
                .unwrap_or_else(|| panic!("{} must call {}", fn_sig, focus_call));
            assert!(
                body[..focus_pos].contains("is_runtime_blocked_for_shutdown()"),
                "{} must check is_runtime_blocked_for_shutdown() BEFORE focusing game window",
                fn_sig
            );
            assert!(
                body[focus_pos..].contains("is_runtime_blocked_for_shutdown()"),
                "{} must re-check is_runtime_blocked_for_shutdown() AFTER focusing game window",
                fn_sig
            );
        }

        let cal_start = runtime_src
            .find("async fn calibrate_scene_key(")
            .expect("calibrate_scene_key must exist");
        let cal_end = runtime_src[cal_start..]
            .find("fn resolve_sampler_target(")
            .map(|off| cal_start + off)
            .unwrap_or(runtime_src.len());
        let cal_body = &runtime_src[cal_start..cal_end];
        assert!(
            cal_body.contains("run_calibration_capture_with_session(")
                && !cal_body.contains("capture_mono_pcm_with_action("),
            "calibrate_scene_key must use open_loopback_session via run_calibration_capture_with_session"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_issue_112_calibration_session_cancels_promptly_on_shutdown_and_releases_keys() {
        use skyduet_platform::driver::{AudioLoopbackSession, MockPlatformDriver};

        struct CancelableCalibrationSession;

        impl AudioLoopbackSession for CancelableCalibrationSession {
            fn sample_rate(&self) -> u32 {
                48_000
            }

            fn capture_window_with_action(
                &mut self,
                duration_ms: u64,
                _pre_action_delay_ms: u64,
                cancel_flag: Option<&AtomicBool>,
                on_stream_ready: &mut (dyn FnMut() -> Result<(), PlatformError> + Send),
            ) -> Result<(Vec<f32>, u32), PlatformError> {
                on_stream_ready()?;
                let deadline = Instant::now() + Duration::from_millis(duration_ms);
                while Instant::now() < deadline {
                    if cancel_flag.is_some_and(|f| f.load(Ordering::SeqCst)) {
                        return Err(PlatformError::AudioLoopback("自动识调已取消".to_string()));
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                Ok((vec![0.0; 1024], 48_000))
            }
        }

        struct CancelableCalibrationSource;

        impl AudioLoopbackSource for CancelableCalibrationSource {
            fn list_output_devices(&self) -> Result<Vec<AudioDeviceInfo>, PlatformError> {
                Ok(Vec::new())
            }

            fn capture_mono_pcm(
                &self,
                _device_id: Option<&str>,
                _duration_ms: u64,
            ) -> Result<(Vec<f32>, u32), PlatformError> {
                Err(PlatformError::AudioLoopback(
                    "unexpected single-shot capture".to_string(),
                ))
            }

            fn open_loopback_session<'a>(
                &'a self,
                _device_id: Option<&str>,
            ) -> Result<Box<dyn AudioLoopbackSession + 'a>, PlatformError> {
                Ok(Box::new(CancelableCalibrationSession))
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "skyduet_desktop_issue112_cal_cancel_{}",
            now_epoch_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let state = SharedAppState::new(dir.clone());
        let mock_driver = MockPlatformDriver::new();
        let key_guard = SafeKeyGuard::new(mock_driver.clone());

        let state_bg = state.clone();
        let killer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(35));
            state_bg.mark_shutting_down("shutdown during calibration");
        });

        let started = Instant::now();
        let res = run_calibration_capture_with_session(
            &state,
            &CancelableCalibrationSource,
            None,
            &key_guard,
            "Y",
        );
        let elapsed = started.elapsed();
        let _ = killer.join();

        assert!(
            res.is_err(),
            "calibration must abort when mark_shutting_down fires mid-capture"
        );
        assert!(
            elapsed < Duration::from_millis(300),
            "calibration cancel must respond promptly instead of waiting 750ms, took {:?}",
            elapsed
        );
        let events = mock_driver.recorded_events();
        assert!(
            events.iter().any(|(k, is_down)| k == "Y" && *is_down),
            "calibration should have pressed key Y before cancel, got {:?}",
            events
        );
        assert!(
            events.iter().any(|(k, is_down)| k == "Y" && !*is_down),
            "calibration MUST release key Y immediately upon shutdown cancel, got {:?}",
            events
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
