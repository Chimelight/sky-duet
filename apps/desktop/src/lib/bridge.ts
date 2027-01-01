import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type {
  AppSettings,
  ArrangementMetaUpdate,
  ArrangerContextPaths,
  AudioDeviceInfo,
  AutoSampleResult,
  CalibrationResponse,
  CustomRealmSpot,
  DiagnosticDraft,
  DiagnosticIssueInput,
  DrumInstrumentProfile,
  GithubTokenStatus,
  HotkeyAction,
  HotkeyRegistrationStatus,
  InboxScanSummary,
  InstrumentInventory,
  InstrumentProfile,
  InstrumentSamplePackResponse,
  KeyTestDoneEvent,
  OverlayBannerEvent,
  PickedIconFile,
  PlaybackSnapshot,
  ProjectAnalysisResponse,
  RenameProjectResponse,
  SamplerProgressEvent,
  SavedProjectMeta,
  SkyDuetProject,
  SubmittedIssueResult,
  TrackMappingReport,
  UpdateCheckResult,
  UpdateProgressEvent,
} from "../types";

export const DEFAULT_IPC_TIMEOUT_MS = 12_000;
export const EXTENDED_IPC_TIMEOUT_MS = 25_000;

const EXTENDED_TIMEOUT_COMMANDS = new Set<string>([
  "prepare_diagnostic_issue_draft",
  "submit_diagnostic_issue",
  "check_for_updates",
]);

const LONG_RUNNING_NO_TIMEOUT_COMMANDS = new Set<string>([
  "run_auto_sampler_cmd",
  "calibrate_scene_key",
  "download_and_install_update",
  "test_key_sequence",
  "pick_and_import_score_file",
  "pick_and_save_custom_instrument_icon",
  "pick_custom_instrument_icon_file",
]);

let ipcTimeoutOverrideForTest: number | null = null;

export class IpcTimeoutError extends Error {
  readonly code = "IPC_TIMEOUT";
  readonly command: string;
  readonly timeoutMs: number;

  constructor(command: string, timeoutMs: number) {
    super(`IPC_TIMEOUT: command "${command}" timed out after ${timeoutMs}ms`);
    this.name = "IpcTimeoutError";
    this.command = command;
    this.timeoutMs = timeoutMs;
  }
}

export function isIpcTimeoutError(err: unknown): err is IpcTimeoutError {
  if (err instanceof IpcTimeoutError) return true;
  if (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "IPC_TIMEOUT"
  ) {
    return true;
  }
  return false;
}

export class DesktopRuntimeRequiredError extends Error {
  readonly code = "DESKTOP_RUNTIME_REQUIRED";

  constructor(message = "Tauri desktop runtime required") {
    super(message);
    this.name = "DesktopRuntimeRequiredError";
  }
}

export function isDesktopRuntimeRequiredError(
  err: unknown
): err is DesktopRuntimeRequiredError {
  if (err instanceof DesktopRuntimeRequiredError) return true;
  if (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "DESKTOP_RUNTIME_REQUIRED"
  ) {
    return true;
  }
  return false;
}

export function formatIpcError(
  err: unknown,
  formatTimeout?: (command: string, seconds: number) => string,
  formatDesktopRuntimeRequired?: () => string
): string {
  if (isIpcTimeoutError(err)) {
    const seconds = Math.max(1, Math.round(err.timeoutMs / 1000));
    if (formatTimeout) {
      return formatTimeout(err.command, seconds);
    }
    return err.message;
  }
  if (isDesktopRuntimeRequiredError(err)) {
    if (formatDesktopRuntimeRequired) {
      return formatDesktopRuntimeRequired();
    }
    return err.message;
  }
  if (err instanceof Error) {
    return err.message || String(err);
  }
  return String(err);
}

export function setIpcTimeoutOverrideForTest(ms: number | null): void {
  ipcTimeoutOverrideForTest = ms;
}

function resolveIpcTimeoutMs(cmd: string, timeoutMs?: number): number | null {
  if (timeoutMs !== undefined) {
    return timeoutMs > 0 && Number.isFinite(timeoutMs) ? timeoutMs : null;
  }
  if (LONG_RUNNING_NO_TIMEOUT_COMMANDS.has(cmd)) {
    return null;
  }
  if (ipcTimeoutOverrideForTest !== null) {
    return ipcTimeoutOverrideForTest > 0 &&
      Number.isFinite(ipcTimeoutOverrideForTest)
      ? ipcTimeoutOverrideForTest
      : null;
  }
  if (EXTENDED_TIMEOUT_COMMANDS.has(cmd)) {
    return EXTENDED_IPC_TIMEOUT_MS;
  }
  return DEFAULT_IPC_TIMEOUT_MS;
}

export async function invokeWithTimeout<T>(
  cmd: string,
  args?: Record<string, unknown>,
  timeoutMs?: number
): Promise<T> {
  const effectiveTimeout = resolveIpcTimeoutMs(cmd, timeoutMs);
  if (effectiveTimeout === null) {
    return args === undefined ? invoke<T>(cmd) : invoke<T>(cmd, args);
  }

  let timerId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => {
      timerId = null;
      reject(new IpcTimeoutError(cmd, effectiveTimeout));
    }, effectiveTimeout);
  });

  const invokePromise =
    args === undefined ? invoke<T>(cmd) : invoke<T>(cmd, args);
  // Prevent unhandled rejection if invoke rejects after timeoutPromise already settled
  void invokePromise.catch(() => {});

  try {
    return await Promise.race([invokePromise, timeoutPromise]);
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const previewCustomInstrumentIcons: Record<string, string> = {};

export async function listInstruments(): Promise<InstrumentProfile[]> {
  return invokeWithTimeout("list_instruments");
}

export async function listCustomInstrumentIcons(): Promise<
  Record<string, string>
> {
  if (!isTauriRuntime()) {
    return { ...previewCustomInstrumentIcons };
  }
  return invokeWithTimeout("list_custom_instrument_icons");
}

export async function saveCustomInstrumentIcon(payload: {
  instrumentId: string;
  fileName: string;
  dataBase64: string;
}): Promise<string> {
  if (!isTauriRuntime()) {
    previewCustomInstrumentIcons[payload.instrumentId] = payload.dataBase64;
    return payload.dataBase64;
  }
  return invokeWithTimeout("save_custom_instrument_icon", payload);
}

export async function pickAndSaveCustomInstrumentIcon(
  instrumentId: string
): Promise<string | null> {
  if (!isTauriRuntime()) {
    throw new DesktopRuntimeRequiredError();
  }
  return invokeWithTimeout<string | null>(
    "pick_and_save_custom_instrument_icon",
    { instrumentId }
  );
}

export async function pickCustomInstrumentIconFile(): Promise<PickedIconFile | null> {
  if (!isTauriRuntime()) {
    throw new DesktopRuntimeRequiredError();
  }
  return invokeWithTimeout<PickedIconFile | null>(
    "pick_custom_instrument_icon_file"
  );
}

export async function deleteCustomInstrumentIcon(
  instrumentId: string
): Promise<void> {
  if (!isTauriRuntime()) {
    delete previewCustomInstrumentIcons[instrumentId];
    return;
  }
  return invokeWithTimeout("delete_custom_instrument_icon", { instrumentId });
}

export async function registerCustomInstrument(
  profile: InstrumentProfile
): Promise<InstrumentProfile[]> {
  return invokeWithTimeout("register_custom_instrument", { profile });
}

export async function listSampledInstruments(): Promise<string[]> {
  return invokeWithTimeout("list_sampled_instruments");
}

export async function readSampleWavBase64(
  instrumentId: string,
  keyIndex: number
): Promise<string | null> {
  return invokeWithTimeout("read_sample_wav_base64", {
    instrumentId,
    keyIndex,
  });
}

export async function getSettings(): Promise<AppSettings> {
  return invokeWithTimeout("get_settings");
}

export async function saveSettings(settings: AppSettings): Promise<AppSettings> {
  return invokeWithTimeout("save_settings", { settings });
}

export async function listAudioDevices(): Promise<AudioDeviceInfo[]> {
  return invokeWithTimeout("list_audio_devices");
}

export async function loadDemoProject(): Promise<ProjectAnalysisResponse> {
  return invokeWithTimeout("load_demo_project");
}

export async function importScoreBase64(
  filename: string,
  contentBase64: string
): Promise<ProjectAnalysisResponse> {
  return invokeWithTimeout("import_score_base64", { filename, contentBase64 });
}

export async function pickAndImportScoreFile(): Promise<ProjectAnalysisResponse | null> {
  if (!isTauriRuntime()) {
    throw new DesktopRuntimeRequiredError();
  }
  return invokeWithTimeout<ProjectAnalysisResponse | null>(
    "pick_and_import_score_file"
  );
}

export async function analyzeProject(
  project: SkyDuetProject
): Promise<ProjectAnalysisResponse> {
  return invokeWithTimeout("analyze_project", { project });
}

export async function splitTrack(
  project: SkyDuetProject,
  trackId: string
): Promise<ProjectAnalysisResponse> {
  return invokeWithTimeout("split_track_cmd", { project, trackId });
}

export async function duplicateTrack(
  project: SkyDuetProject,
  trackId: string
): Promise<ProjectAnalysisResponse> {
  return invokeWithTimeout("duplicate_track_cmd", { project, trackId });
}

export async function mergeTracks(
  project: SkyDuetProject,
  trackIds: string[]
): Promise<ProjectAnalysisResponse> {
  return invokeWithTimeout("merge_tracks_cmd", { project, trackIds });
}

export async function getActiveAnalysis(): Promise<ProjectAnalysisResponse | null> {
  return invokeWithTimeout("get_active_analysis");
}

export async function listSavedProjects(): Promise<SavedProjectMeta[]> {
  return invokeWithTimeout("list_saved_projects");
}

export async function loadSavedProject(
  projectId: string
): Promise<ProjectAnalysisResponse> {
  return invokeWithTimeout("load_saved_project", { projectId });
}

export async function deleteSavedProject(
  projectId: string
): Promise<SavedProjectMeta[]> {
  return invokeWithTimeout("delete_saved_project", { projectId });
}

export async function toggleProjectFavorite(
  projectId: string
): Promise<SavedProjectMeta[]> {
  return invokeWithTimeout("toggle_project_favorite", { projectId });
}

export async function toggleSongFavorite(
  songId: string
): Promise<SavedProjectMeta[]> {
  return invokeWithTimeout("toggle_song_favorite", { songId });
}

export async function renameSavedProject(
  projectId: string,
  newTitle: string
): Promise<RenameProjectResponse> {
  return invokeWithTimeout<RenameProjectResponse>("rename_saved_project", {
    projectId,
    newTitle,
  });
}

export async function renameSong(
  songId: string,
  newSongTitle: string
): Promise<RenameProjectResponse> {
  return invokeWithTimeout<RenameProjectResponse>("rename_song", {
    songId,
    newSongTitle,
  });
}

export async function updateArrangementMeta(
  projectId: string,
  update: ArrangementMetaUpdate
): Promise<RenameProjectResponse> {
  return invokeWithTimeout<RenameProjectResponse>("update_arrangement_meta", {
    projectId,
    update,
  });
}

export async function exportActiveProjectJson(): Promise<string> {
  return invokeWithTimeout("export_active_project_json");
}

export async function getActiveProjectPath(): Promise<string | null> {
  return invokeWithTimeout("get_active_project_path");
}

export async function reloadActiveProjectFromDisk(): Promise<ProjectAnalysisResponse> {
  return invokeWithTimeout("reload_active_project_from_disk");
}

export async function refreshInstrumentInventory(): Promise<InstrumentInventory> {
  return invokeWithTimeout("refresh_instrument_inventory");
}

export async function getArrangerContextPaths(): Promise<ArrangerContextPaths> {
  return invokeWithTimeout("get_arranger_context_paths");
}

export async function scanInboxProjects(): Promise<InboxScanSummary> {
  return invokeWithTimeout("scan_inbox_projects");
}

export async function getGithubTokenStatus(): Promise<GithubTokenStatus> {
  return invokeWithTimeout("get_github_token_status");
}

export async function saveGithubToken(
  token: string
): Promise<GithubTokenStatus> {
  return invokeWithTimeout("save_github_token_cmd", { token });
}

export async function prepareDiagnosticIssueDraft(
  input: DiagnosticIssueInput
): Promise<DiagnosticDraft> {
  return invokeWithTimeout("prepare_diagnostic_issue_draft", { input });
}

export async function submitDiagnosticIssue(
  input: DiagnosticIssueInput
): Promise<SubmittedIssueResult> {
  return invokeWithTimeout("submit_diagnostic_issue", { input });
}

export async function openExternalUrl(url: string): Promise<void> {
  return invokeWithTimeout("open_external_url", { url });
}

export async function getDrumProfiles(): Promise<
  Record<string, DrumInstrumentProfile>
> {
  return invokeWithTimeout("get_drum_profiles");
}

export async function saveDrumProfile(
  profile: DrumInstrumentProfile
): Promise<Record<string, DrumInstrumentProfile>> {
  return invokeWithTimeout("save_drum_profile", { profile });
}

export async function getCustomRealmSpots(): Promise<CustomRealmSpot[]> {
  return invokeWithTimeout("get_custom_realm_spots");
}

export async function saveCustomRealmSpots(
  spots: CustomRealmSpot[]
): Promise<CustomRealmSpot[]> {
  return invokeWithTimeout("save_custom_realm_spots", { spots });
}

export async function readRecentLogs(maxLines: number): Promise<string[]> {
  return invokeWithTimeout("read_recent_logs", { maxLines });
}

export async function getDataDirPath(): Promise<string> {
  return invokeWithTimeout("get_data_dir_path");
}

export async function openDataDir(): Promise<void> {
  return invokeWithTimeout("open_data_dir");
}

export async function testKeySequence(
  grid: "15" | "8",
  delaySec: number
): Promise<string> {
  return invokeWithTimeout("test_key_sequence", { grid, delaySec });
}

export async function calibrateSceneKey(): Promise<CalibrationResponse> {
  return invokeWithTimeout("calibrate_scene_key");
}

export async function runAutoSampler(
  instrumentId: string,
  keyCount: number
): Promise<AutoSampleResult> {
  return invokeWithTimeout("run_auto_sampler_cmd", { instrumentId, keyCount });
}

export async function startPlayback(params: {
  report: TrackMappingReport;
  speed: number;
  armedAudioSync: boolean;
  anchorFirstKey?: number;
  anchorTimeMs?: number;
  anchorInstrumentId?: string;
}): Promise<void> {
  return invokeWithTimeout("start_playback_cmd", {
    report: params.report,
    speed: params.speed,
    armedAudioSync: params.armedAudioSync,
    anchorFirstKey: params.anchorFirstKey ?? null,
    anchorTimeMs: params.anchorTimeMs ?? null,
    anchorInstrumentId: params.anchorInstrumentId ?? null,
  });
}

export async function togglePause(): Promise<string> {
  return invokeWithTimeout("toggle_pause_cmd");
}

export async function emergencyStop(): Promise<void> {
  return invokeWithTimeout("emergency_stop_cmd");
}

export async function getPlaybackSnapshot(): Promise<PlaybackSnapshot> {
  return invokeWithTimeout("get_playback_snapshot");
}

export async function setOverlayVisibility(visible: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  return invokeWithTimeout("set_overlay_visibility", { visible });
}

export async function setOverlayClickThrough(ignore: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  return invokeWithTimeout("set_overlay_click_through", { ignore });
}

export async function setOverlayWindowSize(
  width: number,
  height: number
): Promise<void> {
  if (!isTauriRuntime()) return;
  return invokeWithTimeout("set_overlay_window_size", { width, height });
}

export async function recoverOverlayWindow(): Promise<void> {
  if (!isTauriRuntime()) return;
  return invokeWithTimeout("recover_overlay_window");
}

export async function startCurrentWindowDragging(): Promise<void> {
  if (!isTauriRuntime()) return;
  await getCurrentWindow().startDragging();
}

export async function getHotkeyStatuses(): Promise<HotkeyRegistrationStatus[]> {
  if (!isTauriRuntime()) {
    return [
      { action: "calibrate_key", shortcut: "F7", nativeRegistered: true, fallbackActive: false },
      { action: "toggle_overlay", shortcut: "F8", nativeRegistered: true, fallbackActive: false },
      { action: "toggle_click_through", shortcut: "Alt+L", nativeRegistered: true, fallbackActive: false },
      { action: "play_or_arm", shortcut: "F9", nativeRegistered: true, fallbackActive: false },
      { action: "emergency_stop", shortcut: "F10", nativeRegistered: true, fallbackActive: false },
      { action: "prev_track", shortcut: "Alt+[", nativeRegistered: true, fallbackActive: false },
      { action: "next_track", shortcut: "Alt+]", nativeRegistered: true, fallbackActive: false },
    ];
  }
  return invokeWithTimeout("get_hotkey_statuses");
}

export async function isRunningAsAdmin(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invokeWithTimeout("is_running_as_admin");
}

export async function updateInstrumentSustain(
  instrumentId: string,
  supportsSustain: boolean
): Promise<InstrumentProfile[]> {
  if (!isTauriRuntime()) return [];
  return invokeWithTimeout("update_instrument_sustain", {
    instrumentId,
    supportsSustain,
  });
}

export async function loadInstrumentSamplePack(
  instrumentId: string
): Promise<InstrumentSamplePackResponse | null> {
  if (!isTauriRuntime()) return null;
  return invokeWithTimeout("load_instrument_sample_pack", { instrumentId });
}

export async function onSamplerProgress(
  cb: (ev: SamplerProgressEvent) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    return await listen<SamplerProgressEvent>(
      "skyduet://sampler-progress",
      (event) => {
        cb(event.payload);
      }
    );
  } catch {
    return () => {};
  }
}

export async function onKeyTestDone(
  cb: (ev: KeyTestDoneEvent) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    return await listen<KeyTestDoneEvent>(
      "skyduet://key-test-done",
      (event) => {
        cb(event.payload);
      }
    );
  } catch {
    return () => {};
  }
}

export async function onOverlayBanner(
  cb: (payload: OverlayBannerEvent) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    return await listen<OverlayBannerEvent>(
      "skyduet://overlay-banner",
      (event) => {
        cb(event.payload);
      }
    );
  } catch {
    return () => {};
  }
}

export async function getPlatformInfo(): Promise<{
  os: string;
  isWindows: boolean;
  keyNames: string[];
}> {
  return invokeWithTimeout("get_platform_info");
}

export async function onHotkey(
  handler: (action: HotkeyAction) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    return await listen<HotkeyAction>("skyduet://hotkey", (event) => {
      handler(event.payload);
    });
  } catch {
    return () => {};
  }
}

export async function onProjectUpdated(
  handler: (analysis: ProjectAnalysisResponse | null) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    return await listen<ProjectAnalysisResponse | null>(
      "skyduet://project-updated",
      (event) => {
        handler(event.payload ?? null);
      }
    );
  } catch {
    return () => {};
  }
}

export async function onProjectsUpdated(
  handler: (projects: SavedProjectMeta[]) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    return await listen<SavedProjectMeta[]>(
      "skyduet://projects-updated",
      (event) => {
        if (Array.isArray(event.payload)) {
          handler(event.payload);
        }
      }
    );
  } catch {
    return () => {};
  }
}

export async function onSettingsUpdated(
  handler: (settings: AppSettings) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    return await listen<AppSettings>("skyduet://settings-updated", (event) => {
      handler(event.payload);
    });
  } catch {
    return () => {};
  }
}

export async function onInstrumentsUpdated(
  handler: () => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    return await listen("skyduet://instruments-updated", () => {
      handler();
    });
  } catch {
    return () => {};
  }
}

export async function onInstrumentIconsUpdated(
  handler: () => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    return await listen("skyduet://instrument-icons-updated", () => {
      handler();
    });
  } catch {
    return () => {};
  }
}

export async function onPlaybackSnapshot(
  cb: (snap: PlaybackSnapshot) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    return await listen<PlaybackSnapshot>(
      "skyduet://playback-snapshot",
      (event) => {
        cb(event.payload);
      }
    );
  } catch {
    return () => {};
  }
}

export async function onOverlayVisibility(
  cb: (visible: boolean) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    return await listen<boolean>(
      "skyduet://overlay-visibility",
      (event) => {
        cb(Boolean(event.payload));
      }
    );
  } catch {
    return () => {};
  }
}

export async function getAppVersion(): Promise<string> {
  if (!isTauriRuntime()) {
    return "0.1.0-preview";
  }
  return invokeWithTimeout("get_app_version");
}

export async function checkForUpdates(
  includePrereleases?: boolean
): Promise<UpdateCheckResult> {
  if (!isTauriRuntime()) {
    return {
      currentVersion: "0.1.0-preview",
      latestVersion: "0.1.0-preview",
      hasUpdate: false,
      isPrerelease: false,
      releaseName: "v0.1.0-preview",
      releaseNotes: "",
      releaseUrl: "https://github.com/Chimelight/sky-duet/releases",
      publishedAt: "",
      installerAsset: null,
      portableAsset: null,
      sha256sumsUrl: null,
      checkedAt: new Date().toISOString(),
    };
  }
  return invokeWithTimeout("check_for_updates", {
    includePrereleases: includePrereleases ?? true,
  });
}

export async function downloadAndInstallUpdate(payload: {
  assetName: string;
  downloadUrl: string;
  sha256sumsUrl: string;
  autoLaunch: boolean;
}): Promise<string> {
  if (!isTauriRuntime()) {
    throw new DesktopRuntimeRequiredError();
  }
  return invokeWithTimeout("download_and_install_update", payload);
}

export async function cancelUpdateDownload(): Promise<void> {
  if (!isTauriRuntime()) return;
  return invokeWithTimeout("cancel_update_download");
}

export async function onUpdateProgress(
  handler: (event: UpdateProgressEvent) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    return await listen<UpdateProgressEvent>(
      "skyduet://update-progress",
      (event) => {
        handler(event.payload);
      }
    );
  } catch {
    return () => {};
  }
}
