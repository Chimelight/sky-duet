import { invoke } from "@tauri-apps/api/core";
import type {
  AppSettings,
  AudioDeviceInfo,
  AutoSampleResult,
  CalibrationResponse,
  InstrumentProfile,
  PlaybackSnapshot,
  ProjectAnalysisResponse,
  SkyDuetProject,
  TrackMappingReport,
} from "../types";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function listInstruments(): Promise<InstrumentProfile[]> {
  return invoke("list_instruments");
}

export async function registerCustomInstrument(
  profile: InstrumentProfile
): Promise<InstrumentProfile[]> {
  return invoke("register_custom_instrument", { profile });
}

export async function listSampledInstruments(): Promise<string[]> {
  return invoke("list_sampled_instruments");
}

export async function readSampleWavBase64(
  instrumentId: string,
  keyIndex: number
): Promise<string | null> {
  return invoke("read_sample_wav_base64", { instrumentId, keyIndex });
}

export async function getSettings(): Promise<AppSettings> {
  return invoke("get_settings");
}

export async function saveSettings(settings: AppSettings): Promise<AppSettings> {
  return invoke("save_settings", { settings });
}

export async function listAudioDevices(): Promise<AudioDeviceInfo[]> {
  return invoke("list_audio_devices");
}

export async function loadDemoProject(): Promise<ProjectAnalysisResponse> {
  return invoke("load_demo_project");
}

export async function importScoreBase64(
  filename: string,
  contentBase64: string
): Promise<ProjectAnalysisResponse> {
  return invoke("import_score_base64", { filename, contentBase64 });
}

export async function analyzeProject(
  project: SkyDuetProject
): Promise<ProjectAnalysisResponse> {
  return invoke("analyze_project", { project });
}

export async function splitTrack(
  project: SkyDuetProject,
  trackId: string
): Promise<ProjectAnalysisResponse> {
  return invoke("split_track_cmd", { project, trackId });
}

export async function duplicateTrack(
  project: SkyDuetProject,
  trackId: string
): Promise<ProjectAnalysisResponse> {
  return invoke("duplicate_track_cmd", { project, trackId });
}

export async function mergeTracks(
  project: SkyDuetProject,
  trackIds: string[]
): Promise<ProjectAnalysisResponse> {
  return invoke("merge_tracks_cmd", { project, trackIds });
}

export async function calibrateSceneKey(): Promise<CalibrationResponse> {
  return invoke("calibrate_scene_key");
}

export async function runAutoSampler(
  instrumentId: string,
  keyCount: number
): Promise<AutoSampleResult> {
  return invoke("run_auto_sampler_cmd", { instrumentId, keyCount });
}

export async function startPlayback(params: {
  report: TrackMappingReport;
  speed: number;
  armedAudioSync: boolean;
  anchorFirstKey?: number;
  anchorTimeMs?: number;
}): Promise<void> {
  return invoke("start_playback_cmd", {
    report: params.report,
    speed: params.speed,
    armedAudioSync: params.armedAudioSync,
    anchorFirstKey: params.anchorFirstKey ?? null,
    anchorTimeMs: params.anchorTimeMs ?? null,
  });
}

export async function togglePause(): Promise<string> {
  return invoke("toggle_pause_cmd");
}

export async function emergencyStop(): Promise<void> {
  return invoke("emergency_stop_cmd");
}

export async function getPlaybackSnapshot(): Promise<PlaybackSnapshot> {
  return invoke("get_playback_snapshot");
}

export async function setOverlayVisibility(visible: boolean): Promise<void> {
  return invoke("set_overlay_visibility", { visible });
}

export async function setOverlayClickThrough(ignore: boolean): Promise<void> {
  return invoke("set_overlay_click_through", { ignore });
}

export async function getPlatformInfo(): Promise<{
  os: string;
  isWindows: boolean;
  keyNames: string[];
}> {
  return invoke("get_platform_info");
}
