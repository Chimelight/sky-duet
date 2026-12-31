import "@testing-library/jest-dom/vitest";
import {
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
  PickedIconFile,
  ProjectAnalysisResponse,
} from "../../types";
import { LibraryPage } from "../LibraryPage";
import { AtlasPage } from "../AtlasPage";
import {
  SAMPLE_DRUM,
  SAMPLE_HARP,
  SAMPLE_PIANO,
  installMatchMediaMock,
  makeMockSettings,
} from "./testFixtures";

const bridgeMocks = vi.hoisted(() => ({
  isTauri: true,
  isRunningAsAdmin: vi.fn<() => Promise<boolean>>(),
  pickAndImportScoreFile: vi.fn<() => Promise<ProjectAnalysisResponse | null>>(),
  pickAndSaveCustomInstrumentIcon: vi.fn<
    (instrumentId: string) => Promise<string | null>
  >(),
  pickCustomInstrumentIconFile: vi.fn<() => Promise<PickedIconFile | null>>(),
  saveCustomInstrumentIcon: vi.fn(),
  registerCustomInstrument: vi.fn(),
  listInstruments: vi.fn(),
  getSettings: vi.fn(),
  listSavedProjects: vi.fn(),
  getActiveAnalysis: vi.fn(),
  getActiveProjectPath: vi.fn(),
}));

vi.mock("../../lib/bridge", () => ({
  isTauriRuntime: () => bridgeMocks.isTauri,
  formatIpcError: (err: unknown) =>
    err instanceof Error ? err.message : String(err),
  listInstruments: (...args: unknown[]) => bridgeMocks.listInstruments(...args),
  listSampledInstruments: vi.fn().mockResolvedValue([]),
  getSettings: (...args: unknown[]) => bridgeMocks.getSettings(...args),
  saveSettings: vi.fn().mockImplementation(async (s: AppSettings) => s),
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
    statusMessage: "",
  }),
  isRunningAsAdmin: () => bridgeMocks.isRunningAsAdmin(),
  importScoreBase64: vi.fn(),
  pickAndImportScoreFile: () => bridgeMocks.pickAndImportScoreFile(),
  loadDemoProject: vi.fn(),
  loadSavedProject: vi.fn(),
  analyzeProject: vi.fn(),
  splitTrack: vi.fn(),
  duplicateTrack: vi.fn(),
  mergeTracks: vi.fn(),
  toggleProjectFavorite: vi.fn(),
  toggleSongFavorite: vi.fn(),
  renameSavedProject: vi.fn(),
  renameSong: vi.fn(),
  updateArrangementMeta: vi.fn(),
  deleteSavedProject: vi.fn(),
  reloadActiveProjectFromDisk: vi.fn(),
  exportActiveProjectJson: vi.fn(),
  saveDrumProfile: vi.fn(),
  saveCustomRealmSpots: vi.fn(),
  saveGithubToken: vi.fn(),
  registerCustomInstrument: (...args: unknown[]) =>
    bridgeMocks.registerCustomInstrument(...args),
  saveCustomInstrumentIcon: (...args: unknown[]) =>
    bridgeMocks.saveCustomInstrumentIcon(...args),
  pickAndSaveCustomInstrumentIcon: (instrumentId: string) =>
    bridgeMocks.pickAndSaveCustomInstrumentIcon(instrumentId),
  pickCustomInstrumentIconFile: () =>
    bridgeMocks.pickCustomInstrumentIconFile(),
  deleteCustomInstrumentIcon: vi.fn(),
  updateInstrumentSustain: vi.fn(),
  calibrateSceneKey: vi.fn(),
  runAutoSampler: vi.fn(),
  startPlayback: vi.fn().mockResolvedValue(undefined),
  togglePause: vi.fn().mockResolvedValue(undefined),
  emergencyStop: vi.fn().mockResolvedValue(undefined),
  setOverlayVisibility: vi.fn().mockResolvedValue(undefined),
  setOverlayClickThrough: vi.fn().mockResolvedValue(undefined),
  setOverlayWindowSize: vi.fn().mockResolvedValue(undefined),
  startCurrentWindowDragging: vi.fn().mockResolvedValue(undefined),
  recoverOverlayWindow: vi.fn().mockResolvedValue(undefined),
  checkForUpdates: vi.fn().mockResolvedValue({ hasUpdate: false }),
  downloadAndInstallUpdate: vi.fn(),
  cancelUpdateDownload: vi.fn(),
  prepareDiagnosticIssueDraft: vi.fn(),
  submitDiagnosticIssue: vi.fn(),
  openExternalUrl: vi.fn(),
  onProjectUpdated: vi.fn().mockResolvedValue(() => {}),
  onProjectsUpdated: vi.fn().mockResolvedValue(() => {}),
  onSettingsUpdated: vi.fn().mockResolvedValue(() => {}),
  onInstrumentsUpdated: vi.fn().mockResolvedValue(() => {}),
  onInstrumentIconsUpdated: vi.fn().mockResolvedValue(() => {}),
  onPlaybackSnapshot: vi.fn().mockResolvedValue(() => {}),
  onOverlayVisibility: vi.fn().mockResolvedValue(() => {}),
  onOverlayBanner: vi.fn().mockResolvedValue(() => {}),
  onSamplerProgress: vi.fn().mockResolvedValue(() => {}),
  onUpdateProgress: vi.fn().mockResolvedValue(() => {}),
  onHotkey: vi.fn().mockResolvedValue(() => {}),
}));

import { App } from "../../App";

const SAMPLE_INSTRUMENTS: InstrumentProfile[] = [
  SAMPLE_PIANO,
  SAMPLE_HARP,
  SAMPLE_DRUM,
];

function makeImportedAnalysis(title: string): ProjectAnalysisResponse {
  return {
    project: {
      schemaVersion: "1.1.0",
      meta: {
        title,
        sourceType: "midi",
        bpm: 120,
        durationMs: 36_000,
      },
      tuning: {
        targetKey: 0,
        accidentalPolicy: "nearest_diatonic",
      },
      duetClip: {
        maxLimitMs: 120_000,
        leadBufferMs: 1_000,
        tailBufferMs: 1_000,
        startMs: 0,
        endMs: 36_000,
      },
      tracks: [
        {
          id: "track_1",
          name: "主旋律",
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
          sourceNotes: [{ timeMs: 0, durationMs: 400, midi: 60, velocity: 96 }],
        },
      ],
    },
    bestKey: 0,
    bestKeyName: "C",
    bestHitRate: 1,
    highlights: [],
    trimmedLeadingSilenceMs: 0,
    anchorTrackId: "track_1",
    anchorTimeMs: 0,
    mappedTracks: [
      {
        trackId: "track_1",
        trackName: "主旋律",
        instrumentId: "piano_standard",
        mode: "melody_15key",
        totalSourceNotes: 1,
        mappedNotes: 1,
        accidentalCount: 0,
        foldedCount: 0,
        foldRatio: 0,
        chosenOctaveShift: 0,
        firstNoteMs: 0,
        events: [
          {
            timeMs: 0,
            durationMs: 400,
            keyIndex: 0,
            sourceMidi: 60,
            wasFolded: false,
            wasAccidental: false,
            velocity: 96,
          },
        ],
      },
    ],
  };
}

describe("Native file dialog flows & admin UIPI hint (Issue #81)", () => {
  let restoreMatchMedia: (() => void) | null = null;

  beforeEach(() => {
    bridgeMocks.isTauri = true;
    bridgeMocks.isRunningAsAdmin.mockReset().mockResolvedValue(false);
    bridgeMocks.pickAndImportScoreFile.mockReset().mockResolvedValue(null);
    bridgeMocks.pickAndSaveCustomInstrumentIcon
      .mockReset()
      .mockResolvedValue(null);
    bridgeMocks.pickCustomInstrumentIconFile.mockReset().mockResolvedValue(null);
    bridgeMocks.saveCustomInstrumentIcon.mockReset();
    bridgeMocks.registerCustomInstrument.mockReset();
    bridgeMocks.listInstruments
      .mockReset()
      .mockResolvedValue(SAMPLE_INSTRUMENTS);
    bridgeMocks.getSettings.mockReset().mockResolvedValue(makeMockSettings());
    bridgeMocks.listSavedProjects.mockReset().mockResolvedValue([]);
    bridgeMocks.getActiveAnalysis.mockReset().mockResolvedValue(null);
    bridgeMocks.getActiveProjectPath.mockReset().mockResolvedValue(null);
    restoreMatchMedia = installMatchMediaMock(false);
  });

  afterEach(() => {
    cleanup();
    restoreMatchMedia?.();
    restoreMatchMedia = null;
  });

  it("shows Windows UIPI drag-and-drop guidance in LibraryPage when elevated (zh-CN & en-US) and hides it when not elevated", () => {
    const baseProps = {
      projects: [],
      loading: false,
      onImportFile: vi.fn().mockResolvedValue(undefined),
      onImportNative: vi.fn().mockResolvedValue(undefined),
      onLoadDemo: vi.fn().mockResolvedValue(undefined),
      onOpenStudio: vi.fn().mockResolvedValue(undefined),
      onLaunchOverlay: vi.fn().mockResolvedValue(undefined),
      onToggleFavorite: vi.fn().mockResolvedValue(undefined),
      onRenameProject: vi.fn().mockResolvedValue(true),
      onDeleteProject: vi.fn().mockResolvedValue(undefined),
    };

    const { rerender } = render(
      <I18nProvider localeMode="zh-CN">
        <LibraryPage {...baseProps} isRunningAsAdmin={false} />
      </I18nProvider>
    );
    expect(screen.queryByTestId("library-admin-uipi-hint")).not.toBeInTheDocument();

    rerender(
      <I18nProvider localeMode="zh-CN">
        <LibraryPage {...baseProps} isRunningAsAdmin={true} />
      </I18nProvider>
    );
    expect(screen.getByTestId("library-admin-uipi-hint")).toHaveTextContent(
      "请点击导入按钮选择文件"
    );

    rerender(
      <I18nProvider localeMode="en-US">
        <LibraryPage {...baseProps} isRunningAsAdmin={true} />
      </I18nProvider>
    );
    expect(screen.getByTestId("library-admin-uipi-hint")).toHaveTextContent(
      "Running as Administrator"
    );
  });

  it("routes all 3 file-picking entry points through native dialogs in Tauri runtime and handles cancel/errors cleanly", async () => {
    bridgeMocks.isRunningAsAdmin.mockResolvedValue(true);
    const imported = makeImportedAnalysis("遇境星空");
    bridgeMocks.pickAndImportScoreFile
      .mockResolvedValueOnce(null) // 1a. cancel silently
      .mockRejectedValueOnce(new Error("格式不受支持")) // 1b. backend error shows toast & recovers
      .mockResolvedValueOnce(imported); // 1c. import succeeds
    bridgeMocks.pickAndSaveCustomInstrumentIcon
      .mockResolvedValueOnce(null) // 2a. cancel silently
      .mockRejectedValueOnce(new Error("图标超过 2 MB")) // 2b. error shows toast & recovers button
      .mockResolvedValueOnce("data:image/png;base64,CARDICON"); // 2c. save succeeds
    bridgeMocks.pickCustomInstrumentIconFile
      .mockRejectedValueOnce(new Error("无法读取图标")) // 3a. error shows toast & recovers button
      .mockResolvedValueOnce({
        fileName: "native_bell.png",
        dataUrl: "data:image/png;base64,FORMICON",
      }) // 3b. pick succeeds
      .mockResolvedValueOnce(null); // 3c. subsequent cancel preserves existing preview
    bridgeMocks.registerCustomInstrument.mockImplementationOnce(
      async (profile: InstrumentProfile) => [...SAMPLE_INSTRUMENTS, profile]
    );
    bridgeMocks.saveCustomInstrumentIcon.mockResolvedValueOnce(
      "data:image/png;base64,FORMICON"
    );

    render(<App />);

    // Admin UIPI hint appears automatically after startup check
    await waitFor(() => {
      expect(screen.getByTestId("library-admin-uipi-hint")).toBeInTheDocument();
    });

    // Entry 1a: Library import button -> cancel does not show error or switch tab
    const importBtn = await screen.findByRole("button", {
      name: "导入曲谱 / 工程",
    });
    fireEvent.click(importBtn);
    await waitFor(() => {
      expect(bridgeMocks.pickAndImportScoreFile).toHaveBeenCalledTimes(1);
      expect(importBtn).toBeEnabled();
    });
    expect(screen.queryByTestId("app-toast")).not.toBeInTheDocument();

    // Entry 1b: Library import button -> backend failure shows toast & releases loading state
    fireEvent.click(importBtn);
    await waitFor(() => {
      expect(screen.getByTestId("app-toast")).toHaveTextContent("导入失败");
      expect(screen.getByTestId("app-toast")).toHaveTextContent("格式不受支持");
      expect(importBtn).toBeEnabled();
    });

    // Entry 1c: Library import button -> select file imports and switches to Studio
    fireEvent.click(importBtn);
    await waitFor(() => {
      expect(screen.getByTestId("studio-project-title")).toHaveTextContent(
        "遇境星空"
      );
    });
    expect(screen.getByTestId("app-toast")).toHaveTextContent("已导入 遇境星空");

    // Navigate to Atlas for Entries 2 & 3
    fireEvent.click(screen.getByRole("button", { name: "导航" }));

    // Entry 2a: Instrument card "更换图标" cancelled -> silent (no iconSaved/iconSaveFailed toast) & button re-enabled
    const changeIconButtons = await screen.findAllByRole("button", {
      name: "更换图标",
    });
    fireEvent.click(changeIconButtons[0]);
    await waitFor(() => {
      expect(bridgeMocks.pickAndSaveCustomInstrumentIcon).toHaveBeenCalledWith(
        "piano_standard"
      );
      expect(changeIconButtons[0]).toBeEnabled();
    });
    expect(screen.getByTestId("app-toast")).not.toHaveTextContent("自定义图标");

    // Entry 2b: Instrument card icon pick error -> shows failure toast & recovers button
    fireEvent.click(changeIconButtons[0]);
    await waitFor(() => {
      expect(screen.getByTestId("app-toast")).toHaveTextContent(
        "保存自定义图标失败"
      );
      expect(screen.getByTestId("app-toast")).toHaveTextContent("图标超过 2 MB");
      expect(changeIconButtons[0]).toBeEnabled();
    });

    // Entry 2c: Instrument card icon pick succeeds -> updates state + toast
    fireEvent.click(changeIconButtons[0]);
    await waitFor(() => {
      expect(bridgeMocks.pickAndSaveCustomInstrumentIcon).toHaveBeenCalledTimes(
        3
      );
      expect(screen.getByTestId("app-toast")).toHaveTextContent("已更新");
    });

    // Entry 3a: New instrument form icon picker error -> shows toast & keeps form button usable
    fireEvent.click(screen.getByRole("button", { name: "新增季节新乐器" }));
    fireEvent.change(
      screen.getByPlaceholderText("例如：二重奏大钢琴 / 新季节竖琴"),
      { target: { value: "云野风铃" } }
    );
    const chooseFormIconBtn = screen.getByRole("button", {
      name: "选择本地图标",
    });
    fireEvent.click(chooseFormIconBtn);
    await waitFor(() => {
      expect(screen.getByTestId("app-toast")).toHaveTextContent(
        "选择自定义图标失败"
      );
      expect(screen.getByTestId("app-toast")).toHaveTextContent("无法读取图标");
      expect(chooseFormIconBtn).toBeEnabled();
    });

    // Entry 3b: New instrument form two-stage native icon picker succeeds -> previews before submit
    fireEvent.click(chooseFormIconBtn);
    await waitFor(() => {
      expect(bridgeMocks.pickCustomInstrumentIconFile).toHaveBeenCalledTimes(2);
      expect(screen.getByText("native_bell.png")).toBeInTheDocument();
    });
    // Must NOT persist before submitting the form
    expect(bridgeMocks.saveCustomInstrumentIcon).not.toHaveBeenCalled();

    // Entry 3c: Subsequent cancel on form picker preserves existing selected preview
    fireEvent.click(chooseFormIconBtn);
    await waitFor(() => {
      expect(bridgeMocks.pickCustomInstrumentIconFile).toHaveBeenCalledTimes(3);
      expect(chooseFormIconBtn).toBeEnabled();
    });
    expect(screen.getByText("native_bell.png")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "保存至乐器库" }));
    await waitFor(() => {
      expect(bridgeMocks.registerCustomInstrument).toHaveBeenCalledTimes(1);
      expect(bridgeMocks.saveCustomInstrumentIcon).toHaveBeenCalledWith(
        expect.objectContaining({
          fileName: "native_bell.png",
          dataBase64: "data:image/png;base64,FORMICON",
        })
      );
    });
  });

  it("keeps hidden <input type='file'> fallback working outside Tauri runtime for all 3 entry points", () => {
    const clickSpy = vi
      .spyOn(HTMLInputElement.prototype, "click")
      .mockImplementation(() => {});

    try {
      const { unmount } = render(
        <I18nProvider localeMode="zh-CN">
          <LibraryPage
            projects={[]}
            loading={false}
            onImportFile={vi.fn().mockResolvedValue(undefined)}
            onLoadDemo={vi.fn().mockResolvedValue(undefined)}
            onOpenStudio={vi.fn().mockResolvedValue(undefined)}
            onLaunchOverlay={vi.fn().mockResolvedValue(undefined)}
            onToggleFavorite={vi.fn().mockResolvedValue(undefined)}
            onRenameProject={vi.fn().mockResolvedValue(true)}
            onDeleteProject={vi.fn().mockResolvedValue(undefined)}
          />
        </I18nProvider>
      );
      fireEvent.click(screen.getByRole("button", { name: "导入曲谱 / 工程" }));
      expect(clickSpy).toHaveBeenCalledTimes(1);
      unmount();

      render(
        <I18nProvider localeMode="zh-CN">
          <AtlasPage
            instruments={[SAMPLE_PIANO]}
            customInstrumentIcons={{}}
            sampledIds={new Set()}
            drumProfiles={{}}
            customSpots={[]}
            keys15Labels={makeMockSettings().keys15}
            keys8Labels={makeMockSettings().keys8}
            onRegisterInstrument={vi.fn().mockResolvedValue(true)}
            onToggleInstrumentSustain={vi.fn().mockResolvedValue(undefined)}
            onUploadInstrumentIcon={vi.fn().mockResolvedValue(true)}
            onResetInstrumentIcon={vi.fn().mockResolvedValue(undefined)}
            onAutoSampleInstrument={vi.fn().mockResolvedValue(true)}
            onSaveDrumProfile={vi.fn().mockResolvedValue(true)}
            onSaveCustomSpots={vi.fn().mockResolvedValue(true)}
          />
        </I18nProvider>
      );

      fireEvent.click(screen.getByRole("button", { name: "更换图标" }));
      expect(clickSpy).toHaveBeenCalledTimes(2);

      fireEvent.click(screen.getByRole("button", { name: "新增季节新乐器" }));
      fireEvent.click(screen.getByRole("button", { name: "选择本地图标" }));
      expect(clickSpy).toHaveBeenCalledTimes(3);
    } finally {
      clickSpy.mockRestore();
    }
  });
});
