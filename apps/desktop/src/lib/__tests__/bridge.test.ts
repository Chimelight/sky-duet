import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type {
  AppSettings,
  CustomRealmSpot,
  DrumInstrumentProfile,
  InstrumentProfile,
  SkyDuetProject,
  TrackMappingReport,
} from "../../types";
import {
  DEFAULT_IPC_TIMEOUT_MS,
  DesktopRuntimeRequiredError,
  EXTENDED_IPC_TIMEOUT_MS,
  IpcTimeoutError,
  analyzeProject,
  calibrateSceneKey,
  cancelUpdateDownload,
  checkForUpdates,
  deleteCustomInstrumentIcon,
  deleteSavedProject,
  downloadAndInstallUpdate,
  duplicateTrack,
  emergencyStop,
  exportActiveProjectJson,
  formatIpcError,
  getActiveAnalysis,
  getActiveProjectPath,
  getAppVersion,
  getArrangerContextPaths,
  getCustomRealmSpots,
  getDataDirPath,
  getDrumProfiles,
  getGithubTokenStatus,
  getHotkeyStatuses,
  getPlatformInfo,
  getPlaybackSnapshot,
  getSettings,
  importScoreBase64,
  invokeWithTimeout,
  isDesktopRuntimeRequiredError,
  isIpcTimeoutError,
  isRunningAsAdmin,
  isTauriRuntime,
  listAudioDevices,
  listCustomInstrumentIcons,
  listInstruments,
  listSampledInstruments,
  listSavedProjects,
  loadDemoProject,
  loadInstrumentSamplePack,
  loadSavedProject,
  mergeTracks,
  onHotkey,
  onInstrumentIconsUpdated,
  onInstrumentsUpdated,
  onKeyTestDone,
  onOverlayBanner,
  onOverlayVisibility,
  onPlaybackSnapshot,
  onProjectUpdated,
  onProjectsUpdated,
  onSamplerProgress,
  onSettingsUpdated,
  onUpdateProgress,
  openDataDir,
  openExternalUrl,
  pickAndImportScoreFile,
  pickAndSaveCustomInstrumentIcon,
  pickCustomInstrumentIconFile,
  prepareDiagnosticIssueDraft,
  readRecentLogs,
  readSampleWavBase64,
  recoverOverlayWindow,
  refreshInstrumentInventory,
  registerCustomInstrument,
  reloadActiveProjectFromDisk,
  renameSavedProject,
  renameSong,
  runAutoSampler,
  saveCustomInstrumentIcon,
  saveCustomRealmSpots,
  saveDrumProfile,
  saveGithubToken,
  saveSettings,
  scanInboxProjects,
  setIpcTimeoutOverrideForTest,
  setOverlayClickThrough,
  setOverlayVisibility,
  setOverlayWindowSize,
  splitTrack,
  startCurrentWindowDragging,
  startPlayback,
  submitDiagnosticIssue,
  testKeySequence,
  togglePause,
  toggleProjectFavorite,
  toggleSongFavorite,
  updateArrangementMeta,
  updateInstrumentSustain,
} from "../bridge";

const startDraggingMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: vi.fn(() => ({
    startDragging: startDraggingMock,
  })),
}));

const mockedInvoke = vi.mocked(invoke);
const mockedListen = vi.mocked(listen);
const mockedGetCurrentWindow = vi.mocked(getCurrentWindow);

describe("bridge invokeWithTimeout (Issues #29 & #33)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockedInvoke.mockReset();
    mockedListen.mockReset().mockResolvedValue(() => {});
    startDraggingMock.mockReset().mockResolvedValue(undefined);
    mockedGetCurrentWindow.mockClear();
    setIpcTimeoutOverrideForTest(null);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  });

  afterEach(() => {
    setIpcTimeoutOverrideForTest(null);
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.useRealTimers();
  });

  it("rejects readRecentLogs with IPC_TIMEOUT after 12s when invoke hangs", async () => {
    mockedInvoke.mockReturnValue(new Promise(() => {}));

    const promise = readRecentLogs(60);
    const assertion = expect(promise).rejects.toThrow(/IPC_TIMEOUT.*read_recent_logs/);

    await vi.advanceTimersByTimeAsync(DEFAULT_IPC_TIMEOUT_MS - 1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects setOverlayVisibility with IPC_TIMEOUT after 12s when invoke hangs", async () => {
    mockedInvoke.mockReturnValue(new Promise(() => {}));

    const promise = setOverlayVisibility(true);
    let caught: unknown = null;
    const handled = promise.catch((err) => {
      caught = err;
    });

    await vi.advanceTimersByTimeAsync(DEFAULT_IPC_TIMEOUT_MS);
    await handled;

    expect(isIpcTimeoutError(caught)).toBe(true);
    expect(caught).toBeInstanceOf(IpcTimeoutError);
    expect((caught as IpcTimeoutError).command).toBe("set_overlay_visibility");
    expect((caught as IpcTimeoutError).timeoutMs).toBe(DEFAULT_IPC_TIMEOUT_MS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses 25s extended timeout for prepareDiagnosticIssueDraft", async () => {
    mockedInvoke.mockReturnValue(new Promise(() => {}));

    const promise = prepareDiagnosticIssueDraft({
      title: "Test",
      category: "bug",
      module: "UI",
      description: "Repro",
    });
    const assertion = expect(promise).rejects.toThrow(
      /IPC_TIMEOUT.*prepare_diagnostic_issue_draft/
    );

    // Still pending after default 12s
    await vi.advanceTimersByTimeAsync(DEFAULT_IPC_TIMEOUT_MS + 5_000);
    expect(vi.getTimerCount()).toBe(1);

    // Rejects once 25s elapses
    await vi.advanceTimersByTimeAsync(
      EXTENDED_IPC_TIMEOUT_MS - (DEFAULT_IPC_TIMEOUT_MS + 5_000)
    );
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not apply short timeouts to long-running progress commands", async () => {
    let resolveSampler!: (value: unknown) => void;
    mockedInvoke.mockReturnValue(
      new Promise((resolve) => {
        resolveSampler = resolve;
      })
    );

    const samplerPromise = runAutoSampler("piano_standard", 15);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(120_000);
    resolveSampler({
      instrumentId: "piano_standard",
      keyCount: 15,
      detectedSupportsSustain: false,
      sampleDir: "/tmp/samples",
      sampleFiles: [],
      totalBytes: 1024,
    });

    const result = await samplerPromise;
    expect(result.instrumentId).toBe("piano_standard");

    // Also verify calibrate_scene_key is exempt from short timeout
    mockedInvoke.mockResolvedValueOnce({
      f0Hz: 261.63,
      confidence: 0.99,
      keyIndex: 0,
      keyName: "C",
      octave: 4,
    });
    const calib = await calibrateSceneKey();
    expect(calib.keyName).toBe("C");
    expect(vi.getTimerCount()).toBe(0);

    // Issue #81: native file dialog commands MUST be exempt from short 12s IPC timeout
    let resolveScorePick!: (value: unknown) => void;
    mockedInvoke.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveScorePick = resolve;
      })
    );
    const scorePickPromise = pickAndImportScoreFile();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    resolveScorePick(null);
    await expect(scorePickPromise).resolves.toBeNull();

    let resolveCardIconPick!: (value: unknown) => void;
    mockedInvoke.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCardIconPick = resolve;
      })
    );
    const cardIconPickPromise = pickAndSaveCustomInstrumentIcon("piano_standard");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    resolveCardIconPick("data:image/png;base64,AAAA");
    await expect(cardIconPickPromise).resolves.toBe("data:image/png;base64,AAAA");

    let resolveFormIconPick!: (value: unknown) => void;
    mockedInvoke.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFormIconPick = resolve;
      })
    );
    const formIconPickPromise = pickCustomInstrumentIconFile();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    resolveFormIconPick({
      fileName: "bell.png",
      dataUrl: "data:image/png;base64,BBBB",
    });
    await expect(formIconPickPromise).resolves.toEqual({
      fileName: "bell.png",
      dataUrl: "data:image/png;base64,BBBB",
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timeout timer immediately when invoke resolves or rejects normally", async () => {
    mockedInvoke.mockResolvedValueOnce(["line 1", "line 2"]);
    const lines = await readRecentLogs(10);
    expect(lines).toEqual(["line 1", "line 2"]);
    expect(vi.getTimerCount()).toBe(0);

    mockedInvoke.mockRejectedValueOnce(new Error("backend disk error"));
    await expect(readRecentLogs(10)).rejects.toThrow("backend disk error");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("supports test timeout override and explicit timeoutMs parameter", async () => {
    mockedInvoke.mockReturnValue(new Promise(() => {}));
    setIpcTimeoutOverrideForTest(50);

    const p1 = readRecentLogs(5);
    const a1 = expect(p1).rejects.toThrow(/IPC_TIMEOUT.*50ms/);
    await vi.advanceTimersByTimeAsync(50);
    await a1;

    const p2 = invokeWithTimeout("custom_cmd", { foo: 1 }, 200);
    const a2 = expect(p2).rejects.toThrow(/IPC_TIMEOUT.*custom_cmd.*200ms/);
    await vi.advanceTimersByTimeAsync(200);
    await a2;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("formats timeout, desktop-runtime, and generic errors cleanly via formatIpcError", () => {
    const timeoutErr = new IpcTimeoutError("read_recent_logs", 12_000);
    expect(
      formatIpcError(timeoutErr, (cmd, secs) => `timeout:${cmd}:${secs}s`)
    ).toBe("timeout:read_recent_logs:12s");
    expect(formatIpcError(timeoutErr)).toContain("IPC_TIMEOUT");

    const desktopErr = new DesktopRuntimeRequiredError();
    expect(isDesktopRuntimeRequiredError(desktopErr)).toBe(true);
    expect(
      isDesktopRuntimeRequiredError({ code: "DESKTOP_RUNTIME_REQUIRED" })
    ).toBe(true);
    expect(isDesktopRuntimeRequiredError(new Error("other"))).toBe(false);
    expect(
      formatIpcError(
        desktopErr,
        (cmd, secs) => `timeout:${cmd}:${secs}s`,
        () => "需要在桌面端运行"
      )
    ).toBe("需要在桌面端运行");
    expect(formatIpcError(desktopErr)).toBe("Tauri desktop runtime required");

    expect(formatIpcError(new Error("boom"))).toBe("boom");
    expect(formatIpcError("raw failure")).toBe("raw failure");
  });

  it("throws typed DesktopRuntimeRequiredError outside Tauri runtime for desktop-only actions", async () => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;

    await expect(
      downloadAndInstallUpdate({
        assetName: "SkyDuet.exe",
        downloadUrl: "https://example.com/SkyDuet.exe",
        sha256sumsUrl: "https://example.com/SHA256SUMS.txt",
        autoLaunch: true,
      })
    ).rejects.toBeInstanceOf(DesktopRuntimeRequiredError);

    await expect(pickAndImportScoreFile()).rejects.toBeInstanceOf(
      DesktopRuntimeRequiredError
    );
    await expect(
      pickAndSaveCustomInstrumentIcon("piano_standard")
    ).rejects.toBeInstanceOf(DesktopRuntimeRequiredError);
    await expect(pickCustomInstrumentIconFile()).rejects.toBeInstanceOf(
      DesktopRuntimeRequiredError
    );
  });

  it("handles timeout error guards, disabled timeouts, and late invoke rejections cleanly", async () => {
    expect(isIpcTimeoutError({ code: "IPC_TIMEOUT" })).toBe(true);
    expect(isIpcTimeoutError(null)).toBe(false);
    expect(isIpcTimeoutError(new Error("other"))).toBe(false);
    expect(formatIpcError(new Error(""))).toBe("Error");

    // Explicit non-positive timeoutMs and override=0 bypass timer creation
    mockedInvoke.mockResolvedValueOnce("ok-zero");
    expect(await invokeWithTimeout("no_timer_cmd", undefined, 0)).toBe("ok-zero");
    expect(vi.getTimerCount()).toBe(0);

    setIpcTimeoutOverrideForTest(0);
    mockedInvoke.mockResolvedValueOnce("ok-override-off");
    expect(await invokeWithTimeout("override_off_cmd", { a: 1 })).toBe(
      "ok-override-off"
    );
    expect(vi.getTimerCount()).toBe(0);
    setIpcTimeoutOverrideForTest(null);

    // Late rejection after timeout must not cause an unhandled rejection
    let rejectLate!: (err: unknown) => void;
    mockedInvoke.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectLate = reject;
      })
    );
    const p = invokeWithTimeout("late_fail", undefined, 50);
    const expectation = expect(p).rejects.toThrow(/IPC_TIMEOUT.*late_fail/);
    await vi.advanceTimersByTimeAsync(50);
    await expectation;
    rejectLate(new Error("too late"));
    await Promise.resolve();
  });

  it("provides safe browser-preview fallbacks outside Tauri runtime", async () => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    expect(isTauriRuntime()).toBe(false);

    // Preview custom instrument icon CRUD
    expect(
      await saveCustomInstrumentIcon({
        instrumentId: "preview_piano",
        fileName: "icon.png",
        dataBase64: "data:image/png;base64,AAAA",
      })
    ).toBe("data:image/png;base64,AAAA");
    expect(await listCustomInstrumentIcons()).toEqual({
      preview_piano: "data:image/png;base64,AAAA",
    });
    await deleteCustomInstrumentIcon("preview_piano");
    expect(await listCustomInstrumentIcons()).toEqual({});

    // Overlay & updater no-ops
    await setOverlayVisibility(true);
    await setOverlayClickThrough(true);
    await setOverlayWindowSize(320, 240);
    await recoverOverlayWindow();
    await startCurrentWindowDragging();
    await cancelUpdateDownload();
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(startDraggingMock).not.toHaveBeenCalled();

    // Preview metadata defaults
    const hotkeys = await getHotkeyStatuses();
    expect(hotkeys).toHaveLength(7);
    expect(hotkeys.map((h) => h.action)).toContain("toggle_overlay");
    expect(hotkeys.map((h) => h.action)).toContain("toggle_click_through");
    expect(hotkeys.map((h) => h.action)).not.toContain("toggle_guide");
    expect(await isRunningAsAdmin()).toBe(false);
    expect(await updateInstrumentSustain("piano_standard", true)).toEqual([]);
    expect(await loadInstrumentSamplePack("piano_standard")).toBeNull();

    expect(await getAppVersion()).toBe("0.1.0-preview");
    const updatePreview = await checkForUpdates();
    expect(updatePreview.hasUpdate).toBe(false);
    expect(updatePreview.currentVersion).toBe("0.1.0-preview");

    // All event listeners return callable no-op unsubscribers outside Tauri
    const unsubscribers = await Promise.all([
      onSamplerProgress(vi.fn()),
      onKeyTestDone(vi.fn()),
      onOverlayBanner(vi.fn()),
      onHotkey(vi.fn()),
      onProjectUpdated(vi.fn()),
      onProjectsUpdated(vi.fn()),
      onSettingsUpdated(vi.fn()),
      onInstrumentsUpdated(vi.fn()),
      onInstrumentIconsUpdated(vi.fn()),
      onPlaybackSnapshot(vi.fn()),
      onOverlayVisibility(vi.fn()),
      onUpdateProgress(vi.fn()),
    ]);
    for (const unsub of unsubscribers) {
      expect(() => unsub()).not.toThrow();
    }
    expect(mockedListen).not.toHaveBeenCalled();
  });

  it("subscribes to Tauri event channels, forwards payloads, and degrades safely when listen rejects", async () => {
    const channelHandlers = new Map<string, (ev: { payload: unknown }) => void>();
    const unlistenSpies = new Map<string, ReturnType<typeof vi.fn>>();

    mockedListen.mockImplementation(async (eventName, handler) => {
      channelHandlers.set(eventName, handler as (ev: { payload: unknown }) => void);
      const unlisten = vi.fn();
      unlistenSpies.set(eventName, unlisten);
      return unlisten;
    });

    const samplerCb = vi.fn();
    const keyTestCb = vi.fn();
    const bannerCb = vi.fn();
    const hotkeyCb = vi.fn();
    const projectCb = vi.fn();
    const projectsCb = vi.fn();
    const settingsCb = vi.fn();
    const instCb = vi.fn();
    const iconsCb = vi.fn();
    const snapshotCb = vi.fn();
    const visibilityCb = vi.fn();
    const updateCb = vi.fn();

    const unsubs = await Promise.all([
      onSamplerProgress(samplerCb),
      onKeyTestDone(keyTestCb),
      onOverlayBanner(bannerCb),
      onHotkey(hotkeyCb),
      onProjectUpdated(projectCb),
      onProjectsUpdated(projectsCb),
      onSettingsUpdated(settingsCb),
      onInstrumentsUpdated(instCb),
      onInstrumentIconsUpdated(iconsCb),
      onPlaybackSnapshot(snapshotCb),
      onOverlayVisibility(visibilityCb),
      onUpdateProgress(updateCb),
    ]);

    channelHandlers.get("skyduet://sampler-progress")?.({ payload: { key: 1 } });
    channelHandlers.get("skyduet://key-test-done")?.({ payload: { ok: true } });
    channelHandlers.get("skyduet://overlay-banner")?.({ payload: { tone: "info" } });
    channelHandlers.get("skyduet://hotkey")?.({ payload: "toggle_overlay" });
    channelHandlers.get("skyduet://project-updated")?.({ payload: { bestKey: 5 } });
    channelHandlers.get("skyduet://project-updated")?.({ payload: null });
    channelHandlers.get("skyduet://projects-updated")?.({ payload: [{ id: "p1" }] });
    channelHandlers.get("skyduet://projects-updated")?.({ payload: "ignored" });
    channelHandlers.get("skyduet://settings-updated")?.({ payload: { theme: "dark" } });
    channelHandlers.get("skyduet://instruments-updated")?.({ payload: null });
    channelHandlers.get("skyduet://instrument-icons-updated")?.({ payload: null });
    channelHandlers.get("skyduet://playback-snapshot")?.({ payload: { state: "idle" } });
    channelHandlers.get("skyduet://overlay-visibility")?.({ payload: 1 });
    channelHandlers.get("skyduet://update-progress")?.({ payload: { stage: "done" } });

    expect(samplerCb).toHaveBeenCalledWith({ key: 1 });
    expect(keyTestCb).toHaveBeenCalledWith({ ok: true });
    expect(bannerCb).toHaveBeenCalledWith({ tone: "info" });
    expect(hotkeyCb).toHaveBeenCalledWith("toggle_overlay");
    expect(projectCb).toHaveBeenCalledWith({ bestKey: 5 });
    expect(projectCb).toHaveBeenCalledWith(null);
    expect(projectsCb).toHaveBeenCalledTimes(1);
    expect(projectsCb).toHaveBeenCalledWith([{ id: "p1" }]);
    expect(settingsCb).toHaveBeenCalledWith({ theme: "dark" });
    expect(instCb).toHaveBeenCalledTimes(1);
    expect(iconsCb).toHaveBeenCalledTimes(1);
    expect(snapshotCb).toHaveBeenCalledWith({ state: "idle" });
    expect(visibilityCb).toHaveBeenCalledWith(true);
    expect(updateCb).toHaveBeenCalledWith({ stage: "done" });

    unsubs.forEach((u) => u());
    for (const spy of unlistenSpies.values()) {
      expect(spy).toHaveBeenCalledTimes(1);
    }

    // Listen rejection degrades cleanly to callable no-op unsubscribe
    mockedListen.mockRejectedValue(new Error("event bus unavailable"));
    const fallbackUnsubs = await Promise.all([
      onSamplerProgress(vi.fn()),
      onKeyTestDone(vi.fn()),
      onOverlayBanner(vi.fn()),
      onHotkey(vi.fn()),
      onProjectUpdated(vi.fn()),
      onProjectsUpdated(vi.fn()),
      onSettingsUpdated(vi.fn()),
      onInstrumentsUpdated(vi.fn()),
      onInstrumentIconsUpdated(vi.fn()),
      onPlaybackSnapshot(vi.fn()),
      onOverlayVisibility(vi.fn()),
      onUpdateProgress(vi.fn()),
    ]);
    for (const unsub of fallbackUnsubs) {
      expect(() => unsub()).not.toThrow();
    }
  });

  it("delegates Tauri runtime command wrappers with exact command names and payloads", async () => {
    mockedInvoke.mockResolvedValue({ ok: true });

    const dummyInstrument = { id: "custom_1" } as InstrumentProfile;
    const dummySettings = { theme: "dark" } as AppSettings;
    const dummyProject = { schemaVersion: "1.1.0" } as SkyDuetProject;
    const dummyReport = { trackId: "t1" } as TrackMappingReport;
    const dummyDrum = { instrumentId: "drum_1" } as DrumInstrumentProfile;
    const dummySpots = [{ id: "spot_1" }] as CustomRealmSpot[];

    await listInstruments();
    await listCustomInstrumentIcons();
    await saveCustomInstrumentIcon({
      instrumentId: "piano",
      fileName: "a.png",
      dataBase64: "AAA",
    });
    await pickAndSaveCustomInstrumentIcon("piano");
    await pickCustomInstrumentIconFile();
    await deleteCustomInstrumentIcon("piano");
    await registerCustomInstrument(dummyInstrument);
    await listSampledInstruments();
    await readSampleWavBase64("piano", 3);
    await getSettings();
    await saveSettings(dummySettings);
    await listAudioDevices();
    await loadDemoProject();
    await importScoreBase64("demo.mid", "BASE64");
    await pickAndImportScoreFile();
    await analyzeProject(dummyProject);
    await splitTrack(dummyProject, "t1");
    await duplicateTrack(dummyProject, "t1");
    await mergeTracks(dummyProject, ["t1", "t2"]);
    await getActiveAnalysis();
    await listSavedProjects();
    await loadSavedProject("p1");
    await deleteSavedProject("p1");
    await toggleProjectFavorite("p1");
    await toggleSongFavorite("song_1");
    await renameSavedProject("p1", "New Title");
    await renameSong("song_1", "New Song Title");
    await updateArrangementMeta("p1", {
      songId: "song_1",
      arrangementLabel: "3-Track 120s",
    });
    await exportActiveProjectJson();
    await getActiveProjectPath();
    await reloadActiveProjectFromDisk();
    await refreshInstrumentInventory();
    await getArrangerContextPaths();
    await scanInboxProjects();
    await getGithubTokenStatus();
    await saveGithubToken("ghp_dummy");
    await submitDiagnosticIssue({
      title: "Bug",
      category: "bug",
      module: "UI",
      description: "Details",
    });
    await openExternalUrl("https://github.com/Chimelight/sky-duet");
    await getDrumProfiles();
    await saveDrumProfile(dummyDrum);
    await getCustomRealmSpots();
    await saveCustomRealmSpots(dummySpots);
    await getDataDirPath();
    await openDataDir();
    await testKeySequence("15", 2);
    await startPlayback({
      report: dummyReport,
      speed: 1.0,
      armedAudioSync: false,
    });
    await startPlayback({
      report: dummyReport,
      speed: 1.25,
      armedAudioSync: true,
      anchorFirstKey: 4,
      anchorTimeMs: 1200,
      anchorInstrumentId: "piano_winter",
    });
    await togglePause();
    await emergencyStop();
    await getPlaybackSnapshot();
    await setOverlayClickThrough(true);
    await setOverlayWindowSize(400, 300);
    await recoverOverlayWindow();
    await startCurrentWindowDragging();
    await getHotkeyStatuses();
    await isRunningAsAdmin();
    await updateInstrumentSustain("piano_standard", true);
    await loadInstrumentSamplePack("piano_standard");
    await getPlatformInfo();
    await getAppVersion();
    await checkForUpdates();
    await checkForUpdates(false);
    await downloadAndInstallUpdate({
      assetName: "SkyDuet.exe",
      downloadUrl: "https://example.com/SkyDuet.exe",
      sha256sumsUrl: "https://example.com/SHA256SUMS.txt",
      autoLaunch: false,
    });
    await cancelUpdateDownload();

    expect(startDraggingMock).toHaveBeenCalledTimes(1);
    expect(mockedInvoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "list_instruments",
      "list_custom_instrument_icons",
      "save_custom_instrument_icon",
      "pick_and_save_custom_instrument_icon",
      "pick_custom_instrument_icon_file",
      "delete_custom_instrument_icon",
      "register_custom_instrument",
      "list_sampled_instruments",
      "read_sample_wav_base64",
      "get_settings",
      "save_settings",
      "list_audio_devices",
      "load_demo_project",
      "import_score_base64",
      "pick_and_import_score_file",
      "analyze_project",
      "split_track_cmd",
      "duplicate_track_cmd",
      "merge_tracks_cmd",
      "get_active_analysis",
      "list_saved_projects",
      "load_saved_project",
      "delete_saved_project",
      "toggle_project_favorite",
      "toggle_song_favorite",
      "rename_saved_project",
      "rename_song",
      "update_arrangement_meta",
      "export_active_project_json",
      "get_active_project_path",
      "reload_active_project_from_disk",
      "refresh_instrument_inventory",
      "get_arranger_context_paths",
      "scan_inbox_projects",
      "get_github_token_status",
      "save_github_token_cmd",
      "submit_diagnostic_issue",
      "open_external_url",
      "get_drum_profiles",
      "save_drum_profile",
      "get_custom_realm_spots",
      "save_custom_realm_spots",
      "get_data_dir_path",
      "open_data_dir",
      "test_key_sequence",
      "start_playback_cmd",
      "start_playback_cmd",
      "toggle_pause_cmd",
      "emergency_stop_cmd",
      "get_playback_snapshot",
      "set_overlay_click_through",
      "set_overlay_window_size",
      "recover_overlay_window",
      "get_hotkey_statuses",
      "is_running_as_admin",
      "update_instrument_sustain",
      "load_instrument_sample_pack",
      "get_platform_info",
      "get_app_version",
      "check_for_updates",
      "check_for_updates",
      "download_and_install_update",
      "cancel_update_download",
    ]);
    expect(mockedInvoke).toHaveBeenCalledWith("start_playback_cmd", {
      report: dummyReport,
      speed: 1.0,
      armedAudioSync: false,
      anchorFirstKey: null,
      anchorTimeMs: null,
      anchorInstrumentId: null,
    });
    expect(mockedInvoke).toHaveBeenCalledWith("start_playback_cmd", {
      report: dummyReport,
      speed: 1.25,
      armedAudioSync: true,
      anchorFirstKey: 4,
      anchorTimeMs: 1200,
      anchorInstrumentId: "piano_winter",
    });
    expect(mockedInvoke).toHaveBeenCalledWith("check_for_updates", {
      includePrereleases: true,
    });
    expect(mockedInvoke).toHaveBeenCalledWith("check_for_updates", {
      includePrereleases: false,
    });
    expect(mockedInvoke).toHaveBeenCalledWith("rename_saved_project", {
      projectId: "p1",
      newTitle: "New Title",
    });
    expect(mockedInvoke).toHaveBeenCalledWith("cancel_update_download");
  });
});
