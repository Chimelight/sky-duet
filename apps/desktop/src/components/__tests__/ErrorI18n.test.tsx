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
import { I18nProvider } from "../../lib/i18n";
import type {
  AppSettings,
  InstrumentProfile,
  LocaleMode,
  OverlayBannerEvent,
  PlaybackSnapshot,
  ProjectAnalysisResponse,
  SamplerProgressEvent,
} from "../../types";

const CJK_RE = /[\u4e00-\u9fff]/;

const mocks = vi.hoisted(() => ({
  bannerListeners: new Set<(payload: OverlayBannerEvent) => void>(),
  samplerListeners: new Set<(ev: SamplerProgressEvent) => void>(),
  loadDemoProject: vi.fn(),
  getSettings: vi.fn(),
  listInstruments: vi.fn(),
}));

vi.mock("../../lib/bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/bridge")>();
  return {
    ...actual,
    isTauriRuntime: () => true,
    listInstruments: (...args: unknown[]) => mocks.listInstruments(...args),
    listSampledInstruments: vi.fn().mockResolvedValue([]),
    getSettings: (...args: unknown[]) => mocks.getSettings(...args),
    saveSettings: vi.fn().mockImplementation(async (s: AppSettings) => s),
    listSavedProjects: vi.fn().mockResolvedValue([]),
    getDrumProfiles: vi.fn().mockResolvedValue({}),
    getCustomRealmSpots: vi.fn().mockResolvedValue([]),
    getActiveAnalysis: vi.fn().mockResolvedValue(null),
    getActiveProjectPath: vi.fn().mockResolvedValue(null),
    getGithubTokenStatus: vi
      .fn()
      .mockResolvedValue({ configured: false, maskedPreview: null }),
    getAppVersion: vi.fn().mockResolvedValue("0.1.9"),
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
      statusMessage: "待机中",
      statusCode: "idle",
    }),
    getAiTranscriberStatus: vi.fn().mockResolvedValue(null),
    refreshAiTranscriberStatus: vi.fn().mockResolvedValue(null),
    getHotkeyStatuses: vi.fn().mockResolvedValue([]),
    isRunningAsAdmin: vi.fn().mockResolvedValue(false),
    getDataDirPath: vi.fn().mockResolvedValue("/tmp/skyduet"),
    loadDemoProject: (...args: unknown[]) => mocks.loadDemoProject(...args),
    checkForUpdates: vi.fn().mockResolvedValue({ hasUpdate: false }),
    setOverlayClickThrough: vi.fn().mockResolvedValue(undefined),
    setOverlayWindowSize: vi.fn().mockResolvedValue(undefined),
    startCurrentWindowDragging: vi.fn().mockResolvedValue(undefined),
    onProjectUpdated: vi.fn().mockResolvedValue(() => {}),
    onSettingsUpdated: vi.fn().mockResolvedValue(() => {}),
    onInstrumentsUpdated: vi.fn().mockResolvedValue(() => {}),
    onInstrumentIconsUpdated: vi.fn().mockResolvedValue(() => {}),
    onPlaybackSnapshot: vi.fn().mockResolvedValue(() => {}),
    onOverlayVisibility: vi.fn().mockResolvedValue(() => {}),
    onHotkey: vi.fn().mockResolvedValue(() => {}),
    onUpdateProgress: vi.fn().mockResolvedValue(() => {}),
    onAiProgress: vi.fn().mockResolvedValue(() => {}),
    onKeyTestDone: vi.fn().mockResolvedValue(() => {}),
    onOverlayBanner: vi
      .fn()
      .mockImplementation(async (cb: (payload: OverlayBannerEvent) => void) => {
        mocks.bannerListeners.add(cb);
        return () => {
          mocks.bannerListeners.delete(cb);
        };
      }),
    onSamplerProgress: vi
      .fn()
      .mockImplementation(async (cb: (ev: SamplerProgressEvent) => void) => {
        mocks.samplerListeners.add(cb);
        return () => {
          mocks.samplerListeners.delete(cb);
        };
      }),
  };
});

import { DesktopRuntimeRequiredError, IpcTimeoutError } from "../../lib/bridge";
import { App } from "../../App";
import { OverlayView } from "../OverlayView";
import { SettingsPage } from "../SettingsPage";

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

function makeSettings(locale: LocaleMode): AppSettings {
  return {
    theme: "dark",
    locale,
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
}

const SAMPLE_ANALYSIS: ProjectAnalysisResponse = {
  project: {
    schemaVersion: "1.1.0",
    meta: {
      title: "Prairie Sunrise",
      sourceType: "midi",
      bpm: 120,
      durationMs: 30_000,
    },
    playMode: "duet",
    tuning: {
      targetKey: 5,
      accidentalPolicy: "nearest_diatonic",
    },
    duetClip: {
      maxLimitMs: 60_000,
      leadBufferMs: 1_000,
      tailBufferMs: 1_000,
      startMs: 0,
      endMs: 30_000,
    },
    tracks: [
      {
        id: "track_1",
        name: "Lead Melody",
        sourceKind: "pitched",
        role: "melody",
        recordOrder: 1,
        isAnchorTrack: true,
        muted: false,
        mapping: {
          mode: "melody_15key",
          targetInstrumentId: "piano_standard",
          octaveShift: 0,
        },
        sourceNotes: [
          { timeMs: 0, durationMs: 500, midi: 60, velocity: 100 },
        ],
      },
    ],
  },
  bestKey: 5,
  bestKeyName: "F",
  bestHitRate: 0.98,
  highlights: [],
  trimmedLeadingSilenceMs: 0,
  anchorTrackId: "track_1",
  anchorTimeMs: 0,
  mappedTracks: [],
};

describe("Issue #57: i18n error unification and en-US overlay zero-Chinese regression", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.bannerListeners.clear();
    mocks.samplerListeners.clear();
    mocks.listInstruments.mockResolvedValue([SAMPLE_PIANO]);
    mocks.getSettings.mockResolvedValue(makeSettings("en-US"));
    window.history.pushState({}, "", "/");
  });

  afterEach(() => {
    cleanup();
  });

  it("renders OverlayView status line, backend banners, and sampler progress with zero Chinese in en-US", async () => {
    const initialSnapshot: PlaybackSnapshot = {
      state: "armed",
      trackName: "Lead Melody",
      instrumentName: "常规钢琴",
      currentMs: 0,
      totalMs: 30_000,
      speed: 1,
      activeKeys: [],
      statusMessage: "音频对拍待命（等待基准轨首音）",
      statusCode: "armed_waiting",
    };

    const { rerender } = render(
      <I18nProvider localeMode="en-US">
        <OverlayView
          analysis={SAMPLE_ANALYSIS}
          instruments={[SAMPLE_PIANO]}
          settings={makeSettings("en-US")}
          snapshot={initialSnapshot}
          isStandaloneWindow={true}
          enableGlobalHotkeys={false}
          onCloseOverlay={vi.fn()}
          onCalibrateKey={vi.fn()}
          onStartTrack={vi.fn()}
          onTogglePause={vi.fn()}
          onEmergencyStop={vi.fn()}
          onChangeOffset={vi.fn()}
        />
      </I18nProvider>
    );

    const statusLine = screen.getByTestId("overlay-status-line");
    expect(statusLine).toHaveTextContent(
      "Status: Armed for audio sync (waiting for anchor note)"
    );
    expect(statusLine.textContent).not.toMatch(CJK_RE);

    // Emit structured backend overlay banner with Chinese fallback text
    await waitFor(() => {
      expect(mocks.bannerListeners.size).toBeGreaterThan(0);
    });
    act(() => {
      for (const cb of mocks.bannerListeners) {
        cb({
          text: "采音完成：15 键 · 48000Hz（支持延音）",
          tone: "success",
          code: "sampler_completed",
          params: { keyCount: "15", sampleRate: "48000", sustain: "true" },
        });
      }
    });

    const banner = await screen.findByTestId("overlay-banner");
    expect(banner).toHaveTextContent("Sampling complete: 15-key · 48000Hz (Sustain)");
    expect(banner.textContent).not.toMatch(CJK_RE);

    // Emit sampler progress with Chinese message — must render pure English phase
    act(() => {
      for (const cb of mocks.samplerListeners) {
        cb({
          instrumentId: "piano_standard",
          currentKey: 0,
          totalKeys: 15,
          phase: "probing",
          message: "正在探测基准八度与延音特性（短按采样）...",
        });
      }
    });
    expect(screen.getByTestId("overlay-banner")).toHaveTextContent(
      "Probing base octave and sustain..."
    );
    expect(screen.getByTestId("overlay-banner").textContent).not.toMatch(CJK_RE);

    act(() => {
      for (const cb of mocks.samplerListeners) {
        cb({
          instrumentId: "piano_standard",
          currentKey: 6,
          totalKeys: 15,
          phase: "sampling",
          message: "正在采音 6/15 键 [H]",
        });
      }
    });
    expect(screen.getByTestId("overlay-banner")).toHaveTextContent(
      "Sampling key 6/15"
    );
    expect(screen.getByTestId("overlay-banner").textContent).not.toMatch(CJK_RE);

    // Legacy snapshot without statusCode and Chinese statusMessage falls back to localized state label
    rerender(
      <I18nProvider localeMode="en-US">
        <OverlayView
          analysis={SAMPLE_ANALYSIS}
          instruments={[SAMPLE_PIANO]}
          settings={makeSettings("en-US")}
          snapshot={{
            ...initialSnapshot,
            state: "idle",
            statusMessage: "待机中",
            statusCode: undefined,
          }}
          isStandaloneWindow={true}
          enableGlobalHotkeys={false}
          onCloseOverlay={vi.fn()}
          onCalibrateKey={vi.fn()}
          onStartTrack={vi.fn()}
          onTogglePause={vi.fn()}
          onEmergencyStop={vi.fn()}
          onChangeOffset={vi.fn()}
        />
      </I18nProvider>
    );
    expect(screen.getByTestId("overlay-status-line")).toHaveTextContent(
      "Status: Idle"
    );
    expect(screen.getByTestId("overlay-status-line").textContent).not.toMatch(
      CJK_RE
    );
  });

  it("formats IpcTimeoutError and DesktopRuntimeRequiredError via formatIpcError in SettingsPage calibration", async () => {
    const onCalibrateKey = vi
      .fn()
      .mockRejectedValueOnce(new IpcTimeoutError("calibrate_scene_key", 12_000))
      .mockRejectedValueOnce(new DesktopRuntimeRequiredError());

    const renderSettings = (locale: LocaleMode) =>
      render(
        <I18nProvider localeMode={locale}>
          <SettingsPage
            settings={makeSettings(locale)}
            audioDevices={[]}
            aiStatus={null}
            aiProgress={null}
            aiLastError={null}
            aiInstallOptions={{ useChinaMirror: true, enableCuda: false }}
            aiTranscribeOptions={{
              mode: "multitrack",
              minNoteMs: 65,
              minVel: 32,
            }}
            onChangeAiInstallOptions={vi.fn()}
            onChangeAiTranscribeOptions={vi.fn()}
            onInstallAi={vi.fn().mockResolvedValue(undefined)}
            onCancelAiTask={vi.fn().mockResolvedValue(undefined)}
            onRefreshAiStatus={vi.fn().mockResolvedValue(undefined)}
            onOpenAiRuntimeDir={vi.fn().mockResolvedValue(undefined)}
            onUninstallAi={vi.fn().mockResolvedValue(undefined)}
            onDismissAiError={vi.fn()}
            onSaveSettings={vi.fn().mockResolvedValue(undefined)}
            onCalibrateKey={onCalibrateKey}
            githubTokenStatus={{ configured: false, maskedPreview: null }}
            onSaveGithubToken={vi.fn().mockResolvedValue(true)}
            onOpenFeedback={vi.fn()}
            onCopyDiagnosticSummary={vi.fn().mockResolvedValue(undefined)}
            appVersion="0.1.9"
            updateInfo={null}
            updateChecking={false}
            updateError={null}
            updateProgress={null}
            focusUpdatesToken={0}
            onCheckUpdates={vi.fn().mockResolvedValue(undefined)}
            onDownloadUpdate={vi.fn().mockResolvedValue(undefined)}
            onCancelUpdate={vi.fn().mockResolvedValue(undefined)}
            onOpenExternalUrl={vi.fn().mockResolvedValue(undefined)}
          />
        </I18nProvider>
      );

    renderSettings("en-US");
    fireEvent.click(screen.getByText(/Test Pitch Calibration/));

    const timeoutMsg = await screen.findByText(
      /Request timed out \(calibrate_scene_key, waited 12s\)/
    );
    expect(timeoutMsg.textContent).not.toContain("IPC_TIMEOUT");

    fireEvent.click(screen.getByText(/Test Pitch Calibration/));
    await screen.findByText("This feature requires the Tauri desktop app");

    cleanup();
    const onCalibrateZh = vi
      .fn()
      .mockRejectedValueOnce(new IpcTimeoutError("calibrate_scene_key", 12_000))
      .mockRejectedValueOnce(new DesktopRuntimeRequiredError());
    render(
      <I18nProvider localeMode="zh-CN">
        <SettingsPage
          settings={makeSettings("zh-CN")}
          audioDevices={[]}
          aiStatus={null}
          aiProgress={null}
          aiLastError={null}
          aiInstallOptions={{ useChinaMirror: true, enableCuda: false }}
          aiTranscribeOptions={{
            mode: "multitrack",
            minNoteMs: 65,
            minVel: 32,
          }}
          onChangeAiInstallOptions={vi.fn()}
          onChangeAiTranscribeOptions={vi.fn()}
          onInstallAi={vi.fn().mockResolvedValue(undefined)}
          onCancelAiTask={vi.fn().mockResolvedValue(undefined)}
          onRefreshAiStatus={vi.fn().mockResolvedValue(undefined)}
          onOpenAiRuntimeDir={vi.fn().mockResolvedValue(undefined)}
          onUninstallAi={vi.fn().mockResolvedValue(undefined)}
          onDismissAiError={vi.fn()}
          onSaveSettings={vi.fn().mockResolvedValue(undefined)}
          onCalibrateKey={onCalibrateZh}
          githubTokenStatus={{ configured: false, maskedPreview: null }}
          onSaveGithubToken={vi.fn().mockResolvedValue(true)}
          onOpenFeedback={vi.fn()}
          onCopyDiagnosticSummary={vi.fn().mockResolvedValue(undefined)}
          appVersion="0.1.9"
          updateInfo={null}
          updateChecking={false}
          updateError={null}
          updateProgress={null}
          focusUpdatesToken={0}
          onCheckUpdates={vi.fn().mockResolvedValue(undefined)}
          onDownloadUpdate={vi.fn().mockResolvedValue(undefined)}
          onCancelUpdate={vi.fn().mockResolvedValue(undefined)}
          onOpenExternalUrl={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>
    );

    fireEvent.click(screen.getByText(/测试听音校 Key/));
    await screen.findByText(/请求超时（calibrate_scene_key，等待 12 秒）/);

    fireEvent.click(screen.getByText(/测试听音校 Key/));
    await screen.findByText("请在 Tauri 桌面客户端中运行此功能");
  });

  it("formats IpcTimeoutError and DesktopRuntimeRequiredError in App.tsx catches instead of raw String(e)", async () => {
    mocks.getSettings.mockResolvedValue(makeSettings("zh-CN"));
    mocks.loadDemoProject
      .mockRejectedValueOnce(new IpcTimeoutError("load_demo_project", 12_000))
      .mockRejectedValueOnce(new DesktopRuntimeRequiredError());

    render(<App />);
    const demoBtn = await screen.findByText("加载 F 大调三轨演示曲");

    fireEvent.click(demoBtn);
    const toastTimeout = await screen.findByTestId("app-toast");
    expect(toastTimeout).toHaveTextContent(
      "加载演示曲失败：请求超时（load_demo_project，等待 12 秒），请稍后重试"
    );
    expect(toastTimeout).not.toHaveTextContent("IPC_TIMEOUT");

    fireEvent.click(demoBtn);
    await waitFor(() => {
      expect(screen.getByTestId("app-toast")).toHaveTextContent(
        "加载演示曲失败：请在 Tauri 桌面客户端中运行此功能"
      );
    });
  });
});
