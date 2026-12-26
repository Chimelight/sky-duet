import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AiProgressEvent,
  AiTranscriberStatus,
  AppSettings,
  InstrumentProfile,
} from "../../types";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SAMPLE_SETTINGS: AppSettings = {
  theme: "dark",
  locale: "zh-CN",
  overlayOpacity: 0.86,
  keybindPresetName: "standard_right_hand",
  keys15: [
    "Y",
    "U",
    "I",
    "O",
    "P",
    "H",
    "J",
    "K",
    "L",
    ";",
    "N",
    "M",
    ",",
    ".",
    "/",
  ],
  keys8: ["Y", "U", "I", "O", "P", "H", "J", "K"],
  humanize: {
    enabled: true,
    onsetJitterMs: 8,
    durationJitterMs: 5,
    chordSpreadMs: 3,
  },
  sync: {
    userOffsetMs: -35,
    sustainReleaseGapMs: 35,
    keyAdaptMode: "local_harmonious",
    detectedSceneKey: 0,
    detectedSceneOctave: 4,
  },
  hotkeys: {
    calibrateKey: "F7",
    toggleOverlay: "F8",
    playOrArm: "F9",
    emergencyStop: "F10",
    prevTrack: "Alt+[",
    nextTrack: "Alt+]",
    toggleGuide: "Alt+V",
  },
  targetProcessName: "Sky.exe",
  enforceFocusGuard: true,
  autoCheckUpdates: false,
};

const SAMPLE_PIANO: InstrumentProfile = {
  id: "piano_standard",
  nameZh: "常规钢琴",
  nameEn: "Piano Keyboard",
  archetype: "melody_15key_nonsustain",
  keyCount: 15,
  baseOctave: 4,
  minMidiC: 60,
  maxMidiC: 84,
  supportsSustain: false,
  recommendedRoles: ["melody", "harmony"],
  synthTimbre: "piano",
  verifiedOnSteam: true,
  iconAsset: "piano_standard.webp",
};

function makeAiStatus(
  overrides: Partial<AiTranscriberStatus> = {}
): AiTranscriberStatus {
  return {
    installed: true,
    installing: false,
    busy: false,
    pythonPath: "C:/ai/.venv/Scripts/python.exe",
    uvPath: "C:/ai/bin/uv.exe",
    scriptDir: "C:/ai",
    runtimeDir: "C:/ai",
    hasDemucs: true,
    hasBasicPitch: true,
    hasOnnx: true,
    hasFfmpeg: true,
    gpuAvailable: false,
    message: "AI 运行环境就绪",
    ...overrides,
  };
}

const bridgeMocks = vi.hoisted(() => ({
  aiProgressListener: null as ((ev: AiProgressEvent) => void) | null,
  listInstruments: vi.fn(),
  getSettings: vi.fn(),
  getAiTranscriberStatus: vi.fn(),
  refreshAiTranscriberStatus: vi.fn(),
  importAudioBase64: vi.fn(),
  installAiTranscriber: vi.fn(),
  listSavedProjects: vi.fn(),
  getActiveAnalysis: vi.fn(),
  getActiveProjectPath: vi.fn(),
}));

vi.mock("../../lib/bridge", () => ({
  isTauriRuntime: () => true,
  formatIpcError: (e: unknown) => String(e),
  listInstruments: (...args: unknown[]) => bridgeMocks.listInstruments(...args),
  listSampledInstruments: vi.fn().mockResolvedValue([]),
  getSettings: (...args: unknown[]) => bridgeMocks.getSettings(...args),
  listSavedProjects: (...args: unknown[]) =>
    bridgeMocks.listSavedProjects(...args),
  getDrumProfiles: vi.fn().mockResolvedValue({}),
  getCustomRealmSpots: vi.fn().mockResolvedValue([]),
  getActiveAnalysis: (...args: unknown[]) =>
    bridgeMocks.getActiveAnalysis(...args),
  getActiveProjectPath: (...args: unknown[]) =>
    bridgeMocks.getActiveProjectPath(...args),
  getGithubTokenStatus: vi
    .fn()
    .mockResolvedValue({ configured: false, maskedPreview: null }),
  getAppVersion: vi.fn().mockResolvedValue("0.1.8"),
  listCustomInstrumentIcons: vi.fn().mockResolvedValue({}),
  listAudioDevices: vi.fn().mockResolvedValue([]),
  getPlaybackSnapshot: vi.fn().mockResolvedValue({
    state: "idle",
    trackName: "",
    instrumentName: "",
    currentMs: 0,
    totalMs: 0,
    speed: 1,
    activeKeys: [],
    statusMessage: "",
  }),
  getAiTranscriberStatus: (...args: unknown[]) =>
    bridgeMocks.getAiTranscriberStatus(...args),
  refreshAiTranscriberStatus: (...args: unknown[]) =>
    bridgeMocks.refreshAiTranscriberStatus(...args),
  importAudioBase64: (...args: unknown[]) =>
    bridgeMocks.importAudioBase64(...args),
  installAiTranscriber: (...args: unknown[]) =>
    bridgeMocks.installAiTranscriber(...args),
  cancelAiTask: vi.fn().mockResolvedValue(undefined),
  uninstallAiTranscriber: vi.fn(),
  openAiRuntimeDir: vi.fn().mockResolvedValue(undefined),
  importScoreBase64: vi.fn(),
  loadDemoProject: vi.fn(),
  loadSavedProject: vi.fn(),
  analyzeProject: vi.fn(),
  splitTrack: vi.fn(),
  duplicateTrack: vi.fn(),
  mergeTracks: vi.fn(),
  toggleProjectFavorite: vi.fn(),
  renameSavedProject: vi.fn(),
  deleteSavedProject: vi.fn(),
  reloadActiveProjectFromDisk: vi.fn(),
  exportActiveProjectJson: vi.fn(),
  saveSettings: vi.fn(),
  saveDrumProfile: vi.fn(),
  saveCustomRealmSpots: vi.fn(),
  saveGithubToken: vi.fn(),
  registerCustomInstrument: vi.fn(),
  saveCustomInstrumentIcon: vi.fn(),
  deleteCustomInstrumentIcon: vi.fn(),
  updateInstrumentSustain: vi.fn(),
  calibrateSceneKey: vi.fn(),
  runAutoSampler: vi.fn(),
  startPlayback: vi.fn(),
  togglePause: vi.fn(),
  emergencyStop: vi.fn(),
  setOverlayVisibility: vi.fn().mockResolvedValue(undefined),
  recoverOverlayWindow: vi.fn().mockResolvedValue(undefined),
  checkForUpdates: vi.fn().mockResolvedValue({ hasUpdate: false }),
  downloadAndInstallUpdate: vi.fn(),
  cancelUpdateDownload: vi.fn(),
  prepareDiagnosticIssueDraft: vi.fn(),
  openExternalUrl: vi.fn(),
  onProjectUpdated: vi.fn().mockResolvedValue(() => {}),
  onSettingsUpdated: vi.fn().mockResolvedValue(() => {}),
  onInstrumentsUpdated: vi.fn().mockResolvedValue(() => {}),
  onInstrumentIconsUpdated: vi.fn().mockResolvedValue(() => {}),
  onPlaybackSnapshot: vi.fn().mockResolvedValue(() => {}),
  onOverlayVisibility: vi.fn().mockResolvedValue(() => {}),
  onHotkey: vi.fn().mockResolvedValue(() => {}),
  onSamplerProgress: vi.fn().mockResolvedValue(() => {}),
  onUpdateProgress: vi.fn().mockResolvedValue(() => {}),
  onAiProgress: vi.fn().mockImplementation(async (cb: (ev: AiProgressEvent) => void) => {
    bridgeMocks.aiProgressListener = cb;
    return () => {
      if (bridgeMocks.aiProgressListener === cb) {
        bridgeMocks.aiProgressListener = null;
      }
    };
  }),
}));

import { App } from "../../App";

function getAudioFileInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector(
    'input[type="file"][accept*=".mp3"]'
  ) as HTMLInputElement | null;
  if (!input) {
    throw new Error("Could not find audio file input in LibraryPage");
  }
  return input;
}

function selectAudioFile(input: HTMLInputElement, filename: string) {
  const file = new File(["fake-mp3-audio-bytes"], filename, {
    type: "audio/mpeg",
  });
  fireEvent.change(input, { target: { files: [file] } });
}

describe("AI audio second-import lifecycle (GitHub Issue #38)", () => {
  beforeEach(() => {
    bridgeMocks.aiProgressListener = null;
    bridgeMocks.listInstruments.mockResolvedValue([SAMPLE_PIANO]);
    bridgeMocks.getSettings.mockResolvedValue(SAMPLE_SETTINGS);
    bridgeMocks.listSavedProjects.mockResolvedValue([]);
    bridgeMocks.getActiveAnalysis.mockResolvedValue(null);
    bridgeMocks.getActiveProjectPath.mockResolvedValue(null);
    bridgeMocks.importAudioBase64.mockImplementation(async (filename: string) => {
      return `已开始 AI 音频扒谱：${filename}`;
    });

    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("ignores a stale in-flight busy:true status response after done:true and allows immediate second MP3 import", async () => {
    const staleStatusAfterFirstStart = createDeferred<AiTranscriberStatus>();
    const postDoneStatus = createDeferred<AiTranscriberStatus>();

    bridgeMocks.getAiTranscriberStatus
      // 1. Initial app bootstrap status: installed and idle
      .mockResolvedValueOnce(makeAiStatus({ busy: false, installing: false }))
      // 2. Triggered right after first importAudioBase64 returns -> will resolve LATE with busy: true!
      .mockReturnValueOnce(staleStatusAfterFirstStart.promise)
      // 3. Triggered by onAiProgress(done: true) -> resolves with busy: false
      .mockReturnValueOnce(postDoneStatus.promise)
      // 4. Triggered after second importAudioBase64 returns
      .mockResolvedValue(makeAiStatus({ busy: true, installing: false }));

    const { container } = render(<App />);

    // Wait for initial bootstrap + event listener registration
    await waitFor(() => {
      expect(bridgeMocks.getAiTranscriberStatus).toHaveBeenCalledTimes(1);
      expect(bridgeMocks.aiProgressListener).not.toBeNull();
    });

    // Import FIRST MP3
    selectAudioFile(getAudioFileInput(container), "song_one.mp3");

    await waitFor(() => {
      expect(bridgeMocks.importAudioBase64).toHaveBeenCalledTimes(1);
      expect(bridgeMocks.importAudioBase64.mock.calls[0][0]).toBe("song_one.mp3");
      // The post-start refreshAiStatus() is now in-flight (call #2)
      expect(bridgeMocks.getAiTranscriberStatus).toHaveBeenCalledTimes(2);
    });

    // Backend finishes first transcription and emits done: true
    act(() => {
      bridgeMocks.aiProgressListener?.({
        task: "transcribe",
        stage: "done",
        progress: 100,
        message: "AI 扒谱完成：共导入 2 轨（推荐 F 大调）",
        done: true,
        error: null,
      });
    });

    // Wait for onAiProgress(done: true) to fire post-done refreshAiStatus() (call #3)
    await waitFor(() => {
      expect(bridgeMocks.getAiTranscriberStatus).toHaveBeenCalledTimes(3);
    });

    // Now the post-done status resolves cleanly, AND THEN the stale busy:true
    // response from step 2 arrives LATE!
    await act(async () => {
      postDoneStatus.resolve(makeAiStatus({ busy: false, installing: false }));
      await Promise.resolve();
      staleStatusAfterFirstStart.resolve(
        makeAiStatus({ busy: true, installing: false })
      );
      await Promise.resolve();
    });

    // Navigate back to Library tab (onAiProgress done switches tab to studio)
    const libraryNavBtn = screen.getByRole("button", { name: /曲库/ });
    fireEvent.click(libraryNavBtn);

    // Import SECOND MP3 immediately -> must NOT be blocked by stale busy:true!
    selectAudioFile(getAudioFileInput(container), "song_two.mp3");

    await waitFor(() => {
      expect(bridgeMocks.importAudioBase64).toHaveBeenCalledTimes(2);
      expect(bridgeMocks.importAudioBase64.mock.calls[1][0]).toBe("song_two.mp3");
    });

    expect(
      screen.queryByText(/当前已有 AI 任务正在运行/)
    ).not.toBeInTheDocument();
  });

  it("allows immediate second MP3 import even before post-done refreshAiStatus resolves and after error/cancel done:true", async () => {
    const staleBusyAfterStart = createDeferred<AiTranscriberStatus>();
    const pendingPostErrorRefresh = createDeferred<AiTranscriberStatus>();

    bridgeMocks.getAiTranscriberStatus
      // 1. Initial bootstrap: installed & idle
      .mockResolvedValueOnce(makeAiStatus({ busy: false, installing: false }))
      // 2. Post-start status resolves immediately with busy: true so local aiStatus.busy becomes true!
      .mockResolvedValueOnce(makeAiStatus({ busy: true, installing: false }))
      // 3. Post-error refresh stays pending while user immediately retries
      .mockReturnValueOnce(pendingPostErrorRefresh.promise)
      // 4. Subsequent refresh after second import
      .mockReturnValueOnce(staleBusyAfterStart.promise);

    const { container } = render(<App />);

    await waitFor(() => {
      expect(bridgeMocks.getAiTranscriberStatus).toHaveBeenCalledTimes(1);
      expect(bridgeMocks.aiProgressListener).not.toBeNull();
    });

    // Import FIRST MP3
    selectAudioFile(getAudioFileInput(container), "cancelled_song.mp3");

    await waitFor(() => {
      expect(bridgeMocks.importAudioBase64).toHaveBeenCalledTimes(1);
      expect(bridgeMocks.getAiTranscriberStatus).toHaveBeenCalledTimes(2);
    });

    // Ensure local aiStatus.busy = true has settled from call #2
    await act(async () => {
      await Promise.resolve();
    });

    // Backend emits error/cancel terminal event (`done: true`)
    act(() => {
      bridgeMocks.aiProgressListener?.({
        task: "transcribe",
        stage: "error",
        progress: 0,
        message: "已取消 AI 音频扒谱任务",
        done: true,
        error: "已取消 AI 音频扒谱任务",
      });
    });

    // Even BEFORE call #3 (`pendingPostErrorRefresh`) resolves, local aiStatus.busy
    // must already be cleared to false so the user can immediately import a second MP3!
    selectAudioFile(getAudioFileInput(container), "retry_song.mp3");

    await waitFor(() => {
      expect(bridgeMocks.importAudioBase64).toHaveBeenCalledTimes(2);
      expect(bridgeMocks.importAudioBase64.mock.calls[1][0]).toBe(
        "retry_song.mp3"
      );
    });

    expect(
      screen.queryByText(/当前已有 AI 任务正在运行/)
    ).not.toBeInTheDocument();

    // Clean up deferreds
    await act(async () => {
      pendingPostErrorRefresh.resolve(makeAiStatus({ busy: false }));
      staleBusyAfterStart.resolve(makeAiStatus({ busy: false }));
      await Promise.resolve();
    });
  });

  it("clears installing flag immediately on install done:true and ignores late installing:true status", async () => {
    const staleInstallingStatus = createDeferred<AiTranscriberStatus>();
    const postInstallDoneStatus = createDeferred<AiTranscriberStatus>();

    bridgeMocks.getAiTranscriberStatus
      // 1. Initial bootstrap is slow and will resolve LATE with installing: true!
      .mockReturnValueOnce(staleInstallingStatus.promise)
      // 2. Post-install-done refresh returns ready & idle
      .mockReturnValueOnce(postInstallDoneStatus.promise)
      // 3. Subsequent refresh after MP3 import
      .mockResolvedValue(
        makeAiStatus({ installed: true, installing: false, busy: true })
      );

    const { container } = render(<App />);

    await waitFor(() => {
      expect(bridgeMocks.getAiTranscriberStatus).toHaveBeenCalledTimes(1);
      expect(bridgeMocks.aiProgressListener).not.toBeNull();
    });

    // Install completes with done: true while call #1 is still in-flight
    act(() => {
      bridgeMocks.aiProgressListener?.({
        task: "install",
        stage: "done",
        progress: 100,
        message: "AI 运行环境安装完成",
        done: true,
        error: null,
      });
    });

    await waitFor(() => {
      expect(bridgeMocks.getAiTranscriberStatus).toHaveBeenCalledTimes(2);
    });

    // Post-done status resolves cleanly, then stale installing:true arrives LATE
    await act(async () => {
      postInstallDoneStatus.resolve(
        makeAiStatus({ installed: true, installing: false, busy: false })
      );
      await Promise.resolve();
      staleInstallingStatus.resolve(
        makeAiStatus({ installed: true, installing: true, busy: false })
      );
      await Promise.resolve();
    });

    // User immediately imports an MP3 -> must succeed without aiTaskBusy!
    selectAudioFile(getAudioFileInput(container), "after_install.mp3");

    await waitFor(() => {
      expect(bridgeMocks.importAudioBase64).toHaveBeenCalledTimes(1);
      expect(bridgeMocks.importAudioBase64.mock.calls[0][0]).toBe(
        "after_install.mp3"
      );
    });

    expect(
      screen.queryByText(/当前已有 AI 任务正在运行/)
    ).not.toBeInTheDocument();
  });
});
