import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { auditionEngine } from "../../lib/auditionEngine";
import {
  SOLO_MIXDOWN_TRACK_ID,
  type AppSettings,
  type ClipSceneMode,
  type CustomRealmSpot,
  type DrumInstrumentProfile,
  type InstrumentProfile,
  type ProjectAnalysisResponse,
  type SavedProjectMeta,
  type SkyDuetProject,
  type TrackMappingReport,
} from "../../types";
import {
  SAMPLE_DRUM,
  SAMPLE_HARP,
  SAMPLE_PIANO,
  createDeferred,
  installMatchMediaMock,
  makeMockIdleSnapshot,
  makeMockSettings,
} from "./testFixtures";

const bridgeMocks = vi.hoisted(() => ({
  isTauri: true,
  projectUpdatedListeners: new Set<
    (analysis: ProjectAnalysisResponse | null) => void
  >(),
  projectsUpdatedListeners: new Set<(projects: SavedProjectMeta[]) => void>(),
  setOverlayWindowSize: vi.fn(),
  listInstruments: vi.fn(),
  listSampledInstruments: vi.fn(),
  getSettings: vi.fn(),
  getActiveAnalysis: vi.fn(),
  getActiveProjectPath: vi.fn(),
  listSavedProjects: vi.fn(),
  loadSavedProject: vi.fn(),
  analyzeProject: vi.fn(),
  splitTrack: vi.fn(),
  duplicateTrack: vi.fn(),
  mergeTracks: vi.fn(),
  renameSavedProject: vi.fn(),
  renameSong: vi.fn(),
  saveDrumProfile: vi.fn(),
  saveCustomRealmSpots: vi.fn(),
  registerCustomInstrument: vi.fn(),
  saveCustomInstrumentIcon: vi.fn(),
  runAutoSampler: vi.fn(),
}));

vi.mock("../../lib/bridge", () => ({
  isTauriRuntime: () => bridgeMocks.isTauri,
  formatIpcError: (
    err: unknown,
    formatTimeout?: (command: string, seconds: number) => string
  ) => {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "IPC_TIMEOUT" &&
      "command" in err &&
      "timeoutMs" in err
    ) {
      const e = err as { command: string; timeoutMs: number };
      const seconds = Math.max(1, Math.round(e.timeoutMs / 1000));
      return formatTimeout
        ? formatTimeout(e.command, seconds)
        : `IPC_TIMEOUT: ${e.command}`;
    }
    return err instanceof Error ? err.message : String(err);
  },
  listInstruments: (...args: unknown[]) => bridgeMocks.listInstruments(...args),
  listSampledInstruments: (...args: unknown[]) =>
    bridgeMocks.listSampledInstruments(...args),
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
  importScoreBase64: vi.fn(),
  isRunningAsAdmin: vi.fn().mockResolvedValue(false),
  pickAndImportScoreFile: vi.fn().mockResolvedValue(null),
  pickAndSaveCustomInstrumentIcon: vi.fn().mockResolvedValue(null),
  pickCustomInstrumentIconFile: vi.fn().mockResolvedValue(null),
  loadDemoProject: vi.fn(),
  loadSavedProject: (...args: unknown[]) =>
    bridgeMocks.loadSavedProject(...args),
  analyzeProject: (...args: unknown[]) => bridgeMocks.analyzeProject(...args),
  splitTrack: (...args: unknown[]) => bridgeMocks.splitTrack(...args),
  duplicateTrack: (...args: unknown[]) => bridgeMocks.duplicateTrack(...args),
  mergeTracks: (...args: unknown[]) => bridgeMocks.mergeTracks(...args),
  toggleProjectFavorite: vi.fn(),
  toggleSongFavorite: vi.fn(),
  renameSavedProject: (...args: unknown[]) =>
    bridgeMocks.renameSavedProject(...args),
  renameSong: (...args: unknown[]) => bridgeMocks.renameSong(...args),
  updateArrangementMeta: vi.fn(),
  deleteSavedProject: vi.fn(),
  reloadActiveProjectFromDisk: vi.fn(),
  exportActiveProjectJson: vi.fn(),
  saveDrumProfile: (...args: unknown[]) => bridgeMocks.saveDrumProfile(...args),
  saveCustomRealmSpots: (...args: unknown[]) =>
    bridgeMocks.saveCustomRealmSpots(...args),
  saveGithubToken: vi.fn(),
  registerCustomInstrument: (...args: unknown[]) =>
    bridgeMocks.registerCustomInstrument(...args),
  saveCustomInstrumentIcon: (...args: unknown[]) =>
    bridgeMocks.saveCustomInstrumentIcon(...args),
  deleteCustomInstrumentIcon: vi.fn(),
  updateInstrumentSustain: vi.fn(),
  calibrateSceneKey: vi.fn(),
  runAutoSampler: (...args: unknown[]) => bridgeMocks.runAutoSampler(...args),
  startPlayback: vi.fn().mockResolvedValue(undefined),
  togglePause: vi.fn().mockResolvedValue(undefined),
  emergencyStop: vi.fn().mockResolvedValue(undefined),
  setOverlayVisibility: vi.fn().mockResolvedValue(undefined),
  setOverlayClickThrough: vi.fn().mockResolvedValue(undefined),
  setOverlayWindowSize: (...args: unknown[]) =>
    bridgeMocks.setOverlayWindowSize(...args),
  startCurrentWindowDragging: vi.fn().mockResolvedValue(undefined),
  recoverOverlayWindow: vi.fn().mockResolvedValue(undefined),
  checkForUpdates: vi.fn().mockResolvedValue({ hasUpdate: false }),
  downloadAndInstallUpdate: vi.fn(),
  cancelUpdateDownload: vi.fn(),
  prepareDiagnosticIssueDraft: vi.fn(),
  submitDiagnosticIssue: vi.fn(),
  openExternalUrl: vi.fn(),
  onProjectsUpdated: vi
    .fn()
    .mockImplementation(
      async (cb: (projects: SavedProjectMeta[]) => void) => {
        bridgeMocks.projectsUpdatedListeners.add(cb);
        return () => {
          bridgeMocks.projectsUpdatedListeners.delete(cb);
        };
      }
    ),
  onProjectUpdated: vi
    .fn()
    .mockImplementation(
      async (cb: (analysis: ProjectAnalysisResponse | null) => void) => {
        bridgeMocks.projectUpdatedListeners.add(cb);
        return () => {
          bridgeMocks.projectUpdatedListeners.delete(cb);
        };
      }
    ),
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
import { OverlayView } from "../OverlayView";
import { StudioPage } from "../StudioPage";
import { FeedbackModal } from "../FeedbackModal";

const SAMPLE_INSTRUMENTS: InstrumentProfile[] = [
  SAMPLE_PIANO,
  SAMPLE_HARP,
  SAMPLE_DRUM,
];

const SAMPLE_SETTINGS = makeMockSettings();

const IDLE_SNAPSHOT = makeMockIdleSnapshot({ totalMs: 120_000 });

function makeReport(
  trackId: string,
  trackName: string,
  instrumentId: string,
  keyIndex = 0
): TrackMappingReport {
  return {
    trackId,
    trackName,
    instrumentId,
    mode: "melody_15key",
    totalSourceNotes: 2,
    mappedNotes: 2,
    accidentalCount: 0,
    foldedCount: 0,
    foldRatio: 0,
    chosenOctaveShift: 0,
    firstNoteMs: 0,
    events: [
      {
        timeMs: 0,
        durationMs: 400,
        keyIndex,
        sourceMidi: 60 + keyIndex,
        wasFolded: false,
        wasAccidental: false,
        velocity: 96,
      },
      {
        timeMs: 1000,
        durationMs: 400,
        keyIndex: keyIndex + 1,
        sourceMidi: 62 + keyIndex,
        wasFolded: false,
        wasAccidental: false,
        velocity: 92,
      },
    ],
  };
}

function makeProjectAnalysis(options?: {
  title?: string;
  sceneMode?: ClipSceneMode;
  targetKey?: number;
  durationMs?: number;
  clipStartMs?: number;
  clipEndMs?: number;
  tracks?: Array<{
    id: string;
    name: string;
    instrumentId?: string;
    muted?: boolean;
  }>;
}): ProjectAnalysisResponse {
  const title = options?.title ?? "测试曲目 A";
  const sceneMode = options?.sceneMode ?? "shared_memory";
  const targetKey = options?.targetKey ?? 0;
  const durationMs = options?.durationMs ?? 120_000;
  const clipStartMs = options?.clipStartMs ?? 0;
  const clipEndMs = options?.clipEndMs ?? 56_000;
  const trackSpecs = options?.tracks ?? [
    { id: "track_1", name: "主旋律", instrumentId: "piano_standard" },
    { id: "track_2", name: "竖琴伴奏", instrumentId: "harp_standard" },
  ];

  const tracks = trackSpecs.map((spec, idx) => ({
    id: spec.id,
    name: spec.name,
    sourceKind: "pitched" as const,
    role: idx === 0 ? ("melody" as const) : ("harmony" as const),
    recordOrder: idx + 1,
    isAnchorTrack: idx === 0,
    muted: Boolean(spec.muted),
    mapping: {
      mode: "melody_15key" as const,
      targetInstrumentId: spec.instrumentId ?? "piano_standard",
      octaveShift: 0,
    },
    sourceNotes: [{ timeMs: 0, durationMs: 400, midi: 60 + idx * 4, velocity: 96 }],
  }));

  const mappedTracks = tracks.map((tr, idx) =>
    makeReport(tr.id, tr.name, tr.mapping.targetInstrumentId, idx * 2)
  );

  return {
    project: {
      schemaVersion: "1.2",
      meta: {
        title,
        sourceType: "midi",
        bpm: 120,
        durationMs,
      },
      tuning: {
        targetKey,
        accidentalPolicy: "nearest_diatonic",
      },
      duetClip: {
        maxLimitMs: 60_000,
        leadBufferMs: 2_000,
        tailBufferMs: 2_000,
        startMs: clipStartMs,
        endMs: clipEndMs,
        sceneMode,
      },
      tracks,
    },
    bestKey: targetKey,
    bestKeyName: "C",
    bestHitRate: 0.98,
    highlights: [
      {
        rank: 1,
        startMs: 0,
        endMs: 56_000,
        totalScore: 0.96,
        densityScore: 0.9,
        chorusScore: 0.95,
        richnessScore: 0.92,
        boundaryScore: 1,
        reason: "Intro & Chorus",
      },
    ],
    trimmedLeadingSilenceMs: 0,
    anchorTrackId: tracks[0]?.id ?? null,
    anchorTimeMs: 0,
    mappedTracks,
    soloMixdownReport: makeReport(
      "solo_mixdown",
      "Solo Mixdown",
      "piano_standard",
      3
    ),
  };
}

describe("Wave 2 UI state synchronization & race guards (GitHub Issue #56)", () => {
  let restoreMatchMedia: (() => void) | null = null;

  beforeEach(() => {
    bridgeMocks.isTauri = true;
    bridgeMocks.projectUpdatedListeners.clear();
    bridgeMocks.projectsUpdatedListeners.clear();
    bridgeMocks.setOverlayWindowSize.mockReset().mockResolvedValue(undefined);
    bridgeMocks.listInstruments.mockReset().mockResolvedValue(SAMPLE_INSTRUMENTS);
    bridgeMocks.listSampledInstruments.mockReset().mockResolvedValue([]);
    bridgeMocks.getSettings.mockReset().mockResolvedValue(SAMPLE_SETTINGS);
    bridgeMocks.getActiveAnalysis.mockReset().mockResolvedValue(null);
    bridgeMocks.getActiveProjectPath.mockReset().mockResolvedValue(null);
    bridgeMocks.listSavedProjects.mockReset().mockResolvedValue([]);
    bridgeMocks.loadSavedProject.mockReset();
    bridgeMocks.analyzeProject.mockReset();
    bridgeMocks.splitTrack.mockReset();
    bridgeMocks.duplicateTrack.mockReset();
    bridgeMocks.mergeTracks.mockReset();
    bridgeMocks.renameSavedProject.mockReset();
    bridgeMocks.renameSong.mockReset();
    bridgeMocks.saveDrumProfile.mockReset();
    bridgeMocks.saveCustomRealmSpots.mockReset();
    bridgeMocks.registerCustomInstrument.mockReset();
    bridgeMocks.saveCustomInstrumentIcon.mockReset();
    bridgeMocks.runAutoSampler.mockReset();

    restoreMatchMedia = installMatchMediaMock(true);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreMatchMedia?.();
    restoreMatchMedia = null;
  });

  describe("1. No success side-effects on backend failure / timeout", () => {
    it("keeps 8-key drum wizard open with user edits when saveDrumProfile fails/times out, and closes only after genuine success", async () => {
      bridgeMocks.saveDrumProfile
        .mockRejectedValueOnce({
          code: "IPC_TIMEOUT",
          command: "save_drum_profile",
          timeoutMs: 12_000,
        })
        .mockImplementationOnce(async (profile: DrumInstrumentProfile) => ({
          [profile.instrumentId]: profile,
        }));

      render(<App />);

      fireEvent.click(await screen.findByRole("button", { name: "导航" }));
      fireEvent.click(await screen.findByRole("button", { name: "标定 8 键" }));

      expect(
        screen.getByText("8 键鼓听感标定向导 · 常规手鼓")
      ).toBeInTheDocument();

      // Edit first pad select from default to "军鼓"
      const wizardModal = screen
        .getByText("8 键鼓听感标定向导 · 常规手鼓")
        .closest(".fixed") as HTMLElement;
      const selects = within(wizardModal).getAllByRole("combobox");
      fireEvent.change(selects[0], { target: { value: "军鼓" } });
      expect(selects[0]).toHaveValue("军鼓");

      // First save attempt times out -> wizard MUST remain open and preserve user edit
      fireEvent.click(
        within(wizardModal).getByRole("button", {
          name: "保存并生成 GM 鼓件映射",
        })
      );

      await waitFor(() => {
        expect(screen.getByTestId("app-toast")).toHaveTextContent(
          "保存鼓组档案失败"
        );
      });
      expect(
        screen.getByText("8 键鼓听感标定向导 · 常规手鼓")
      ).toBeInTheDocument();
      expect(within(wizardModal).getAllByRole("combobox")[0]).toHaveValue(
        "军鼓"
      );

      // Second save attempt succeeds -> wizard closes cleanly
      fireEvent.click(
        within(wizardModal).getByRole("button", {
          name: "保存并生成 GM 鼓件映射",
        })
      );

      await waitFor(() => {
        expect(
          screen.queryByText("8 键鼓听感标定向导 · 常规手鼓")
        ).not.toBeInTheDocument();
      });
      expect(bridgeMocks.saveDrumProfile).toHaveBeenCalledTimes(2);
    });

    it("skips orphan icon upload and preserves create-instrument form when registerCustomInstrument fails", async () => {
      bridgeMocks.registerCustomInstrument
        .mockRejectedValueOnce(new Error("permission denied"))
        .mockImplementationOnce(async (profile: InstrumentProfile) => [
          ...SAMPLE_INSTRUMENTS,
          profile,
        ]);
      bridgeMocks.saveCustomInstrumentIcon.mockResolvedValueOnce(
        "data:image/png;base64,AAAA"
      );

      render(<App />);

      fireEvent.click(await screen.findByRole("button", { name: "导航" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "新增季节新乐器" })
      );

      const nameInput = screen.getByPlaceholderText(
        "例如：二重奏大钢琴 / 新季节竖琴"
      );
      fireEvent.change(nameInput, { target: { value: "星光风铃" } });

      // Attach a custom PNG icon to the form
      const fileInput = nameInput
        .closest("form")!
        .querySelector('input[type="file"]') as HTMLInputElement;
      const iconFile = new File(["pngbytes"], "bell.png", {
        type: "image/png",
      });
      fireEvent.change(fileInput, { target: { files: [iconFile] } });
      expect(screen.getByText("bell.png")).toBeInTheDocument();

      // Submit fails -> MUST NOT upload orphan icon and MUST keep form open with inputs intact
      fireEvent.click(screen.getByRole("button", { name: "保存至乐器库" }));

      await waitFor(() => {
        expect(screen.getByTestId("app-toast")).toHaveTextContent(
          "新增乐器失败"
        );
      });
      expect(bridgeMocks.saveCustomInstrumentIcon).not.toHaveBeenCalled();
      expect(
        screen.getByPlaceholderText("例如：二重奏大钢琴 / 新季节竖琴")
      ).toHaveValue("星光风铃");
      expect(screen.getByText("bell.png")).toBeInTheDocument();

      // Retry succeeds -> uploads icon once and closes form
      fireEvent.click(screen.getByRole("button", { name: "保存至乐器库" }));

      await waitFor(() => {
        expect(bridgeMocks.saveCustomInstrumentIcon).toHaveBeenCalledTimes(1);
        expect(
          screen.queryByPlaceholderText("例如：二重奏大钢琴 / 新季节竖琴")
        ).not.toBeInTheDocument();
      });
    });

    it("does NOT force-open 8-key drum calibration wizard when runAutoSampler fails, and opens it on success", async () => {
      bridgeMocks.runAutoSampler
        .mockRejectedValueOnce(new Error("WASAPI capture failed"))
        .mockResolvedValueOnce({
          instrumentId: "drum_standard",
          keyCount: 8,
          totalBytes: 32_768,
          detectedSupportsSustain: false,
        });
      bridgeMocks.listSampledInstruments
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(["drum_standard"]);

      render(<App />);

      fireEvent.click(await screen.findByRole("button", { name: "导航" }));
      const drumCard = await screen.findByTestId("atlas-card-drum_standard");
      const sampleBtn = within(drumCard).getByRole("button", {
        name: "一键自动采音",
      });

      // Failed auto-sample -> error toast, NO calibration wizard opened
      fireEvent.click(sampleBtn);

      await waitFor(() => {
        expect(screen.getByTestId("app-toast")).toHaveTextContent("自动采音失败");
      });
      expect(
        screen.queryByText("8 键鼓听感标定向导 · 常规手鼓")
      ).not.toBeInTheDocument();

      // Successful auto-sample -> opens calibration wizard for 8-key drum
      fireEvent.click(sampleBtn);

      await waitFor(() => {
        expect(
          screen.getByText("8 键鼓听感标定向导 · 常规手鼓")
        ).toBeInTheDocument();
      });
    });

    it("preserves unsaved custom spot inputs when saveCustomRealmSpots fails, and clears only on success", async () => {
      bridgeMocks.saveCustomRealmSpots
        .mockRejectedValueOnce(new Error("storage unavailable"))
        .mockImplementationOnce(async (spots: CustomRealmSpot[]) => spots);

      render(<App />);

      fireEvent.click(await screen.findByRole("button", { name: "导航" }));

      const locInput = await screen.findByPlaceholderText(/实测安静打卡点/);
      const tipInput = screen.getByPlaceholderText("备注（可选）");
      const addBtn = screen.getByRole("button", { name: "+ 收藏点位" });

      fireEvent.change(locInput, { target: { value: "雨林秘密树屋" } });
      fireEvent.change(tipInput, { target: { value: "极静无风声" } });

      // Failed save -> inputs MUST NOT be cleared
      fireEvent.click(addBtn);

      await waitFor(() => {
        expect(screen.getByTestId("app-toast")).toHaveTextContent(
          "保存自定义打卡点失败"
        );
      });
      expect(locInput).toHaveValue("雨林秘密树屋");
      expect(tipInput).toHaveValue("极静无风声");

      // Retry succeeds -> inputs cleared and custom spot rendered
      fireEvent.click(addBtn);

      await waitFor(() => {
        expect(locInput).toHaveValue("");
        expect(tipInput).toHaveValue("");
      });
      expect(screen.getByText("雨林秘密树屋")).toBeInTheDocument();
    });
  });

  describe("2. Stale track state on project switch / deletion & solo audition M/S consistency", () => {
    it("OverlayView resets selectedTrackId to default solo mixdown on project switch even with identical track IDs, while preserving selection on mid-session rename", () => {
      const projA = makeProjectAnalysis({
        title: "工程 A",
        sceneMode: "full_song",
      });
      const projARenamed = makeProjectAnalysis({
        title: "工程 A（已重命名）",
        sceneMode: "full_song",
      });
      const projB = makeProjectAnalysis({
        title: "工程 B",
        sceneMode: "full_song",
      });
      const projBDuet = makeProjectAnalysis({
        title: "工程 C（合奏）",
        sceneMode: "shared_memory",
      });

      const baseProps = {
        instruments: SAMPLE_INSTRUMENTS,
        settings: SAMPLE_SETTINGS,
        snapshot: IDLE_SNAPSHOT,
        isStandaloneWindow: false,
        enableGlobalHotkeys: false,
        onCloseOverlay: vi.fn(),
        onCalibrateKey: vi.fn(),
        onStartTrack: vi.fn().mockResolvedValue(undefined),
        onTogglePause: vi.fn().mockResolvedValue(undefined),
        onEmergencyStop: vi.fn().mockResolvedValue(undefined),
        onChangeOffset: vi.fn().mockResolvedValue(undefined),
      };

      const { rerender } = render(
        <I18nProvider localeMode="zh-CN">
          <OverlayView
            {...baseProps}
            analysis={projA}
            activeProjectId="proj_a"
          />
        </I18nProvider>
      );

      // Starts on default SOLO_MIXDOWN_TRACK_ID
      expect(screen.getByTestId("overlay-track-solo-mixdown")).toHaveAttribute(
        "aria-pressed",
        "true"
      );

      // User selects track_2 in Project A
      fireEvent.click(screen.getByTestId("overlay-track-track_2"));
      expect(screen.getByTestId("overlay-track-track_2")).toHaveAttribute(
        "aria-pressed",
        "true"
      );

      // Mid-session rename of Project A -> keeps track_2 selected
      rerender(
        <I18nProvider localeMode="zh-CN">
          <OverlayView
            {...baseProps}
            analysis={projARenamed}
            activeProjectId="proj_a"
          />
        </I18nProvider>
      );
      expect(screen.getByTestId("overlay-track-track_2")).toHaveAttribute(
        "aria-pressed",
        "true"
      );

      // Switch to Project B (also has track_1 & track_2 in solo mode) -> MUST reset to SOLO_MIXDOWN_TRACK_ID
      rerender(
        <I18nProvider localeMode="zh-CN">
          <OverlayView
            {...baseProps}
            analysis={projB}
            activeProjectId="proj_b"
          />
        </I18nProvider>
      );
      expect(screen.getByTestId("overlay-track-solo-mixdown")).toHaveAttribute(
        "aria-pressed",
        "true"
      );
      expect(screen.getByTestId("overlay-track-track_2")).toHaveAttribute(
        "aria-pressed",
        "false"
      );
      fireEvent.click(screen.getByTestId("overlay-primary-play-btn"));
      expect(baseProps.onStartTrack).toHaveBeenLastCalledWith({
        trackId: SOLO_MIXDOWN_TRACK_ID,
        speed: 1.0,
        armedAudioSync: false,
      });

      // Select track_2 in Project B, then switch to Duet Project C (also has track_1 & track_2) -> resets to track_1
      fireEvent.click(screen.getByTestId("overlay-track-track_2"));
      expect(screen.getByTestId("overlay-track-track_2")).toHaveAttribute(
        "aria-pressed",
        "true"
      );

      rerender(
        <I18nProvider localeMode="zh-CN">
          <OverlayView
            {...baseProps}
            analysis={projBDuet}
            activeProjectId="proj_c"
          />
        </I18nProvider>
      );
      expect(screen.getByTestId("overlay-track-track_1")).toHaveAttribute(
        "aria-pressed",
        "true"
      );
      expect(screen.getByTestId("overlay-track-track_2")).toHaveAttribute(
        "aria-pressed",
        "false"
      );

      // Delete currently selected track_2 within Project C -> falls back to track_1
      fireEvent.click(screen.getByTestId("overlay-track-track_2"));
      const projCDeletedTrack2 = makeProjectAnalysis({
        title: "工程 C（合奏）",
        sceneMode: "shared_memory",
        tracks: [{ id: "track_1", name: "主旋律", instrumentId: "piano_standard" }],
      });
      rerender(
        <I18nProvider localeMode="zh-CN">
          <OverlayView
            {...baseProps}
            analysis={projCDeletedTrack2}
            activeProjectId="proj_c"
          />
        </I18nProvider>
      );
      expect(screen.getByTestId("overlay-track-track_1")).toHaveAttribute(
        "aria-pressed",
        "true"
      );
    });

    it("StudioPage prunes soloTrackId and checkedMergeIds on track deletion and resets them on project switch", () => {
      const threeTrackProj = makeProjectAnalysis({
        title: "三轨工程 A",
        sceneMode: "shared_memory",
        tracks: [
          { id: "track_1", name: "旋律轨", instrumentId: "piano_standard" },
          { id: "track_2", name: "和声轨", instrumentId: "harp_standard" },
          { id: "track_3", name: "低音轨", instrumentId: "piano_standard" },
        ],
      });

      const studioBaseProps = {
        instruments: SAMPLE_INSTRUMENTS,
        customInstrumentIcons: {},
        sampledIds: new Set<string>(),
        drumProfiles: {},
        onUpdateProject: vi.fn().mockResolvedValue(true),
        onSplitTrack: vi.fn().mockResolvedValue(undefined),
        onDuplicateTrack: vi.fn().mockResolvedValue(undefined),
        onMergeTracks: vi.fn().mockResolvedValue(undefined),
        onExportProject: vi.fn().mockResolvedValue(undefined),
        onCopyProjectPath: vi.fn().mockResolvedValue(undefined),
        onReloadFromDisk: vi.fn().mockResolvedValue(undefined),
        onSaveDrumProfile: vi.fn().mockResolvedValue(true),
        onOpenOverlay: vi.fn(),
      };

      const { rerender } = render(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            {...studioBaseProps}
            analysis={threeTrackProj}
            activeProjectId="proj_a"
          />
        </I18nProvider>
      );

      // Solo track_2 and check merge on track_2 & track_3
      const soloButtons = screen.getAllByTitle("独奏试听 (S)");
      fireEvent.click(soloButtons[1]);
      expect(soloButtons[1]).toHaveClass("font-semibold");

      const checkboxes = screen.getAllByRole("checkbox");
      fireEvent.click(checkboxes[1]);
      fireEvent.click(checkboxes[2]);
      expect(
        screen.getByRole("button", { name: /合并已选 \(2\)/ })
      ).toBeInTheDocument();

      // Delete track_2 within proj_a -> soloTrackId pruned, checkedMergeIds pruned to [track_3] (merge btn disappears)
      const afterDeleteProj = makeProjectAnalysis({
        title: "三轨工程 A",
        sceneMode: "shared_memory",
        tracks: [
          { id: "track_1", name: "旋律轨", instrumentId: "piano_standard" },
          { id: "track_3", name: "低音轨", instrumentId: "piano_standard" },
        ],
      });
      rerender(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            {...studioBaseProps}
            analysis={afterDeleteProj}
            activeProjectId="proj_a"
          />
        </I18nProvider>
      );

      for (const btn of screen.getAllByTitle("独奏试听 (S)")) {
        expect(btn).not.toHaveClass("font-semibold");
      }
      expect(
        screen.queryByRole("button", { name: /合并已选/ })
      ).not.toBeInTheDocument();
      const remainingCheckboxes = screen.getAllByRole("checkbox");
      expect(remainingCheckboxes[0]).not.toBeChecked();
      expect(remainingCheckboxes[1]).toBeChecked();

      // Check track_1 as well and solo track_3, then switch to proj_b with identical track IDs
      fireEvent.click(remainingCheckboxes[0]);
      fireEvent.click(screen.getAllByTitle("独奏试听 (S)")[1]);
      expect(
        screen.getByRole("button", { name: /合并已选 \(2\)/ })
      ).toBeInTheDocument();
      expect(screen.getAllByTitle("独奏试听 (S)")[1]).toHaveClass(
        "font-semibold"
      );

      const projB = makeProjectAnalysis({
        title: "两轨工程 B",
        sceneMode: "shared_memory",
        tracks: [
          { id: "track_1", name: "B-旋律", instrumentId: "piano_standard" },
          { id: "track_3", name: "B-伴奏", instrumentId: "harp_standard" },
        ],
      });
      rerender(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            {...studioBaseProps}
            analysis={projB}
            activeProjectId="proj_b"
          />
        </I18nProvider>
      );

      // Both soloTrackId and checkedMergeIds must be cleanly reset for proj_b
      for (const btn of screen.getAllByTitle("独奏试听 (S)")) {
        expect(btn).not.toHaveClass("font-semibold");
      }
      for (const cb of screen.getAllByRole("checkbox")) {
        expect(cb).not.toBeChecked();
      }
      expect(
        screen.queryByRole("button", { name: /合并已选/ })
      ).not.toBeInTheDocument();
    });

    it("StudioPage public solo mode reflects M/S buttons in AuditionEngine without restarting playback, and plays solo mixdown when no M/S override is active", () => {
      const loadSpy = vi.spyOn(auditionEngine, "load");
      const setTrackMixSpy = vi.spyOn(auditionEngine, "setTrackMix");

      const soloAnalysis = makeProjectAnalysis({
        title: "公共独奏曲",
        sceneMode: "full_song",
        tracks: [
          { id: "track_1", name: "主旋律", instrumentId: "piano_standard" },
          { id: "track_2", name: "竖琴伴奏", instrumentId: "harp_standard" },
        ],
      });

      const studioBaseProps = {
        instruments: SAMPLE_INSTRUMENTS,
        customInstrumentIcons: {},
        sampledIds: new Set<string>(),
        drumProfiles: {},
        onUpdateProject: vi.fn().mockResolvedValue(true),
        onSplitTrack: vi.fn().mockResolvedValue(undefined),
        onDuplicateTrack: vi.fn().mockResolvedValue(undefined),
        onMergeTracks: vi.fn().mockResolvedValue(undefined),
        onExportProject: vi.fn().mockResolvedValue(undefined),
        onCopyProjectPath: vi.fn().mockResolvedValue(undefined),
        onReloadFromDisk: vi.fn().mockResolvedValue(undefined),
        onSaveDrumProfile: vi.fn().mockResolvedValue(true),
        onOpenOverlay: vi.fn(),
      };

      const { rerender } = render(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            {...studioBaseProps}
            analysis={soloAnalysis}
            activeProjectId="proj_solo"
          />
        </I18nProvider>
      );

      // Default in solo mode (all unmuted, no solo): plays solo_mixdown, individual tracks muted
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(auditionEngine.getTrackGain("solo_mixdown")).toBe(1);
      expect(auditionEngine.getTrackGain("track_1")).toBe(0);
      expect(auditionEngine.getTrackGain("track_2")).toBe(0);

      // Click Solo (S) on track_2 -> solo_mixdown muted, ONLY track_2 audible, NO engine reload!
      const soloButtons = screen.getAllByTitle("独奏试听 (S)");
      fireEvent.click(soloButtons[1]);

      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(setTrackMixSpy).toHaveBeenLastCalledWith({
        solo_mixdown: { muted: true, solo: false },
        track_1: { muted: false, solo: false },
        track_2: { muted: false, solo: true },
      });
      expect(auditionEngine.getTrackGain("solo_mixdown")).toBe(0);
      expect(auditionEngine.getTrackGain("track_1")).toBe(0);
      expect(auditionEngine.getTrackGain("track_2")).toBe(1);

      // Toggle Solo (S) off -> returns cleanly to solo_mixdown
      fireEvent.click(soloButtons[1]);
      expect(auditionEngine.getTrackGain("solo_mixdown")).toBe(1);
      expect(auditionEngine.getTrackGain("track_1")).toBe(0);
      expect(auditionEngine.getTrackGain("track_2")).toBe(0);

      // Mute track_1 -> solo_mixdown muted, track_1 muted, track_2 audible
      const mutedTrack1Analysis = makeProjectAnalysis({
        title: "公共独奏曲",
        sceneMode: "full_song",
        tracks: [
          {
            id: "track_1",
            name: "主旋律",
            instrumentId: "piano_standard",
            muted: true,
          },
          { id: "track_2", name: "竖琴伴奏", instrumentId: "harp_standard" },
        ],
      });
      rerender(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            {...studioBaseProps}
            analysis={mutedTrack1Analysis}
            activeProjectId="proj_solo"
          />
        </I18nProvider>
      );

      expect(auditionEngine.getTrackGain("solo_mixdown")).toBe(0);
      expect(auditionEngine.getTrackGain("track_1")).toBe(0);
      expect(auditionEngine.getTrackGain("track_2")).toBe(1);
    });
  });

  describe("3. High-frequency editing out-of-order race & debouncing", () => {
    it("App handleUpdateProject discards out-of-order stale analyzeProject responses and stale errors", async () => {
      const initialAnalysis = makeProjectAnalysis({
        title: "竞态测试曲",
        sceneMode: "shared_memory",
        targetKey: 0,
      });
      bridgeMocks.getActiveAnalysis.mockResolvedValue(initialAnalysis);
      bridgeMocks.getActiveProjectPath.mockResolvedValue(
        "/mock/race_proj.skyduet"
      );

      const firstReq = createDeferred<ProjectAnalysisResponse>();
      const secondReq = createDeferred<ProjectAnalysisResponse>();
      bridgeMocks.analyzeProject
        .mockReturnValueOnce(firstReq.promise)
        .mockReturnValueOnce(secondReq.promise);

      render(<App />);

      // Navigate to Studio tab
      fireEvent.click(await screen.findByRole("button", { name: "编配" }));
      const keySelect = (await screen.findByDisplayValue(
        /C 大调/
      )) as HTMLSelectElement;
      expect(keySelect.value).toBe("0");

      // Fire request #1 (targetKey = 2 -> D major) then immediately request #2 (targetKey = 5 -> F major)
      fireEvent.change(keySelect, { target: { value: "2" } });
      fireEvent.change(keySelect, { target: { value: "5" } });
      expect(bridgeMocks.analyzeProject).toHaveBeenCalledTimes(2);

      // Resolve #2 (newer) FIRST -> UI updates to F major (5)
      await act(async () => {
        secondReq.resolve(
          makeProjectAnalysis({
            title: "竞态测试曲",
            sceneMode: "shared_memory",
            targetKey: 5,
          })
        );
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(keySelect.value).toBe("5");
      });

      // Now resolve #1 (older, stale targetKey = 2) -> MUST be discarded, keeping F major (5)
      await act(async () => {
        firstReq.resolve(
          makeProjectAnalysis({
            title: "竞态测试曲",
            sceneMode: "shared_memory",
            targetKey: 2,
          })
        );
        await Promise.resolve();
      });

      expect(keySelect.value).toBe("5");

      // Also verify a stale rejection does NOT trigger a misleading error toast after a newer request succeeds
      const thirdReq = createDeferred<ProjectAnalysisResponse>();
      const fourthReq = createDeferred<ProjectAnalysisResponse>();
      bridgeMocks.analyzeProject
        .mockReturnValueOnce(thirdReq.promise)
        .mockReturnValueOnce(fourthReq.promise);

      fireEvent.change(keySelect, { target: { value: "7" } });
      fireEvent.change(keySelect, { target: { value: "9" } });

      await act(async () => {
        fourthReq.resolve(
          makeProjectAnalysis({
            title: "竞态测试曲",
            sceneMode: "shared_memory",
            targetKey: 9,
          })
        );
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(keySelect.value).toBe("9");
      });

      await act(async () => {
        thirdReq.reject(new Error("stale timeout"));
        await Promise.resolve();
      });

      expect(keySelect.value).toBe("9");
      expect(screen.queryByTestId("app-toast")).not.toBeInTheDocument();
    });

    it("App ignores stale skyduet://project-updated broadcast while a newer handleUpdateProject is in flight, and accepts external broadcasts when idle", async () => {
      const initialAnalysis = makeProjectAnalysis({
        title: "广播竞态测试曲",
        sceneMode: "shared_memory",
        targetKey: 0,
      });
      bridgeMocks.getActiveAnalysis.mockResolvedValue(initialAnalysis);
      bridgeMocks.getActiveProjectPath.mockResolvedValue(
        "/mock/broadcast_race.skyduet"
      );

      const firstReq = createDeferred<ProjectAnalysisResponse>();
      const secondReq = createDeferred<ProjectAnalysisResponse>();
      bridgeMocks.analyzeProject
        .mockReturnValueOnce(firstReq.promise)
        .mockReturnValueOnce(secondReq.promise);

      render(<App />);

      fireEvent.click(await screen.findByRole("button", { name: "编配" }));
      const keySelect = (await screen.findByDisplayValue(
        /C 大调/
      )) as HTMLSelectElement;
      await waitFor(() => {
        expect(bridgeMocks.projectUpdatedListeners.size).toBeGreaterThan(0);
      });

      // Fire overlapping #1 (key=2) and #2 (key=5)
      fireEvent.change(keySelect, { target: { value: "2" } });
      fireEvent.change(keySelect, { target: { value: "5" } });
      expect(bridgeMocks.analyzeProject).toHaveBeenCalledTimes(2);

      // Resolve #2 (key=5) first -> UI reflects key=5, while #1 is still in flight
      await act(async () => {
        secondReq.resolve(
          makeProjectAnalysis({
            title: "广播竞态测试曲",
            sceneMode: "shared_memory",
            targetKey: 5,
          })
        );
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(keySelect.value).toBe("5");
      });

      // Backend now finishes slower #1 (key=2) and emits skyduet://project-updated BEFORE #1 resolves -> MUST NOT clobber key=5!
      act(() => {
        const staleAnalysis = makeProjectAnalysis({
          title: "广播竞态测试曲",
          sceneMode: "shared_memory",
          targetKey: 2,
        });
        for (const cb of bridgeMocks.projectUpdatedListeners) {
          cb(staleAnalysis);
        }
      });
      expect(keySelect.value).toBe("5");

      // Settle #1 promise -> still stays at key=5, in-flight counter returns to 0
      await act(async () => {
        firstReq.resolve(
          makeProjectAnalysis({
            title: "广播竞态测试曲",
            sceneMode: "shared_memory",
            targetKey: 2,
          })
        );
        await Promise.resolve();
      });
      expect(keySelect.value).toBe("5");

      // Once all in-flight handleUpdateProject calls settled, an external skyduet://project-updated (key=7) IS accepted
      act(() => {
        const externalAnalysis = makeProjectAnalysis({
          title: "广播竞态测试曲",
          sceneMode: "shared_memory",
          targetKey: 7,
        });
        for (const cb of bridgeMocks.projectUpdatedListeners) {
          cb(externalAnalysis);
        }
      });
      expect(keySelect.value).toBe("7");
    });

    it("StudioPage track name input commits on Enter/Blur (not per keystroke), ignores IME Enter, and allows retrying after a failed commit", async () => {
      const onUpdateProject = vi
        .fn<(project: SkyDuetProject) => Promise<boolean>>()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      const analysis = makeProjectAnalysis({
        title: "音轨命名测试",
        sceneMode: "shared_memory",
      });

      render(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            analysis={analysis}
            activeProjectId="proj_track_name"
            instruments={SAMPLE_INSTRUMENTS}
            customInstrumentIcons={{}}
            sampledIds={new Set()}
            drumProfiles={{}}
            onUpdateProject={onUpdateProject}
            onSplitTrack={vi.fn().mockResolvedValue(undefined)}
            onDuplicateTrack={vi.fn().mockResolvedValue(undefined)}
            onMergeTracks={vi.fn().mockResolvedValue(undefined)}
            onExportProject={vi.fn().mockResolvedValue(undefined)}
            onCopyProjectPath={vi.fn().mockResolvedValue(undefined)}
            onReloadFromDisk={vi.fn().mockResolvedValue(undefined)}
            onSaveDrumProfile={vi.fn().mockResolvedValue(true)}
            onOpenOverlay={vi.fn()}
          />
        </I18nProvider>
      );

      const input = screen.getByTestId("studio-track-name-input");
      expect(input).toHaveValue("主旋律");

      // Typing keystrokes updates draft locally without firing backend analysis
      fireEvent.change(input, { target: { value: "副" } });
      fireEvent.change(input, { target: { value: "副歌" } });
      fireEvent.change(input, { target: { value: "副歌主奏" } });
      expect(input).toHaveValue("副歌主奏");
      expect(onUpdateProject).not.toHaveBeenCalled();

      // Enter during IME composition must be ignored
      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
      expect(onUpdateProject).not.toHaveBeenCalled();

      // Normal Enter commits once; immediate blur with same value does NOT fire a duplicate commit
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.blur(input);
      await waitFor(() => {
        expect(onUpdateProject).toHaveBeenCalledTimes(1);
      });
      const committedProj1 = onUpdateProject.mock.calls[0][0];
      expect(committedProj1.tracks[0].name).toBe("副歌主奏");

      // Edit to a new name whose first commit FAILS (returns false) -> must allow immediate retry on Enter/Blur
      fireEvent.change(input, { target: { value: "尾声钢琴" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => {
        expect(onUpdateProject).toHaveBeenCalledTimes(2);
      });
      // Wait a microtask tick so the failed promise clears lastCommittedTrackNameRef
      await act(async () => {
        await Promise.resolve();
      });
      expect(input).toHaveValue("尾声钢琴");

      // Retry via blur with identical draft -> MUST retry (call #3) instead of getting locked out
      fireEvent.blur(input);
      await waitFor(() => {
        expect(onUpdateProject).toHaveBeenCalledTimes(3);
      });
      const committedProj3 = onUpdateProject.mock.calls[2][0];
      expect(committedProj3.tracks[0].name).toBe("尾声钢琴");
    });

    it("StudioPage highlight start slider updates preview immediately, debounces onUpdateProject, snaps back on failure, and cancels cleanly on mode switch / project switch / unmount", async () => {
      vi.useFakeTimers();
      const onUpdateProject = vi
        .fn<(project: SkyDuetProject) => Promise<boolean>>()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      const analysisA = makeProjectAnalysis({
        title: "留影滑块测试 A",
        sceneMode: "shared_memory",
        durationMs: 120_000,
        clipStartMs: 0,
        clipEndMs: 56_000,
      });
      const analysisASolo = makeProjectAnalysis({
        title: "留影滑块测试 A",
        sceneMode: "full_song",
        durationMs: 120_000,
        clipStartMs: 0,
        clipEndMs: 56_000,
      });
      const analysisB = makeProjectAnalysis({
        title: "留影滑块测试 B",
        sceneMode: "shared_memory",
        durationMs: 120_000,
        clipStartMs: 0,
        clipEndMs: 56_000,
      });

      const studioBaseProps = {
        instruments: SAMPLE_INSTRUMENTS,
        customInstrumentIcons: {},
        sampledIds: new Set<string>(),
        drumProfiles: {},
        onUpdateProject,
        onSplitTrack: vi.fn().mockResolvedValue(undefined),
        onDuplicateTrack: vi.fn().mockResolvedValue(undefined),
        onMergeTracks: vi.fn().mockResolvedValue(undefined),
        onExportProject: vi.fn().mockResolvedValue(undefined),
        onCopyProjectPath: vi.fn().mockResolvedValue(undefined),
        onReloadFromDisk: vi.fn().mockResolvedValue(undefined),
        onSaveDrumProfile: vi.fn().mockResolvedValue(true),
        onOpenOverlay: vi.fn(),
      };

      const { rerender, unmount } = render(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            {...studioBaseProps}
            analysis={analysisA}
            activeProjectId="proj_slider_a"
          />
        </I18nProvider>
      );

      const slider = screen.getByTestId(
        "studio-clip-start-slider"
      ) as HTMLInputElement;
      expect(slider.value).toBe("0");

      // Rapid drags: preview updates immediately, backend call debounced
      fireEvent.change(slider, { target: { value: "5000" } });
      act(() => {
        vi.advanceTimersByTime(60);
      });
      fireEvent.change(slider, { target: { value: "10000" } });
      act(() => {
        vi.advanceTimersByTime(60);
      });
      fireEvent.change(slider, { target: { value: "15000" } });

      expect(slider.value).toBe("15000");
      expect(onUpdateProject).not.toHaveBeenCalled();

      // Advance past debounce window -> fires ONCE with final value 15000
      await act(async () => {
        vi.advanceTimersByTime(220);
        await Promise.resolve();
      });
      expect(onUpdateProject).toHaveBeenCalledTimes(1);
      const updatedProj = onUpdateProject.mock.calls[0][0];
      expect(updatedProj.duetClip.startMs).toBe(15_000);
      expect(updatedProj.duetClip.endMs).toBe(71_000);

      // Drag to 22000 when backend save FAILS (returns false) -> snaps back cleanly to real backend 0
      fireEvent.change(slider, { target: { value: "22000" } });
      expect(slider.value).toBe("22000");
      await act(async () => {
        vi.advanceTimersByTime(220);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onUpdateProject).toHaveBeenCalledTimes(2);
      expect(slider.value).toBe("0");

      // Drag again, then switch from duet to solo before debounce fires -> pending timer cancelled
      fireEvent.change(slider, { target: { value: "24000" } });
      rerender(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            {...studioBaseProps}
            analysis={analysisASolo}
            activeProjectId="proj_slider_a"
          />
        </I18nProvider>
      );
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(onUpdateProject).toHaveBeenCalledTimes(2);

      // Back to duet, drag again, then switch project before debounce fires -> pending timer cancelled
      rerender(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            {...studioBaseProps}
            analysis={analysisA}
            activeProjectId="proj_slider_a"
          />
        </I18nProvider>
      );
      const sliderAgain = screen.getByTestId(
        "studio-clip-start-slider"
      ) as HTMLInputElement;
      fireEvent.change(sliderAgain, { target: { value: "25000" } });
      rerender(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            {...studioBaseProps}
            analysis={analysisB}
            activeProjectId="proj_slider_b"
          />
        </I18nProvider>
      );

      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(onUpdateProject).toHaveBeenCalledTimes(2);
      expect(sliderAgain.value).toBe("0");

      // Drag again, then unmount before debounce fires -> ZERO timer leak / late callback
      fireEvent.change(sliderAgain, { target: { value: "30000" } });
      unmount();
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(onUpdateProject).toHaveBeenCalledTimes(2);
    });
  });

  describe("4. FeedbackModal Escape IME protection", () => {
    it("ignores Escape during IME composition (isComposing or keyCode 229) and closes on normal Escape with clean listener removal", () => {
      const addSpy = vi.spyOn(window, "addEventListener");
      const removeSpy = vi.spyOn(window, "removeEventListener");
      const onClose = vi.fn();

      const { unmount } = render(
        <I18nProvider localeMode="zh-CN">
          <FeedbackModal
            open={true}
            githubTokenStatus={{ configured: false, maskedPreview: null }}
            onClose={onClose}
            onOpenSettings={vi.fn()}
          />
        </I18nProvider>
      );

      // IME composing Escape -> must NOT close modal
      const composingEsc = new KeyboardEvent("keydown", {
        key: "Escape",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(composingEsc);
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(composingEsc.defaultPrevented).toBe(false);

      // Legacy CJK IME keyCode 229 Escape -> must NOT close modal
      const keyCode229Esc = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(keyCode229Esc, "keyCode", { value: 229 });
      act(() => {
        window.dispatchEvent(keyCode229Esc);
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(keyCode229Esc.defaultPrevented).toBe(false);

      // Normal Escape -> closes modal and prevents default
      const normalEsc = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(normalEsc);
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(normalEsc.defaultPrevented).toBe(true);

      // Unmount removes exact keydown listener
      unmount();
      const added = addSpy.mock.calls
        .filter(([ev]) => ev === "keydown")
        .map(([, fn]) => fn);
      const removed = removeSpy.mock.calls
        .filter(([ev]) => ev === "keydown")
        .map(([, fn]) => fn);
      expect(added.length).toBeGreaterThan(0);
      expect(removed).toEqual(added);
    });
  });

  describe("5. Issue #66 race guards, drum profile ref freshness, deferred external resync, and UI consistency", () => {
    it("App discards stale out-of-order handleOpenSavedProject response during rapid project switching", async () => {
      const projA = makeProjectAnalysis({ title: "慢速工程 A", targetKey: 2 });
      const projB = makeProjectAnalysis({ title: "快速工程 B", targetKey: 7 });

      bridgeMocks.listSavedProjects.mockResolvedValue([
        {
          id: "proj_a",
          title: "慢速工程 A",
          sceneMode: "shared_memory",
          trackCount: 2,
          durationMs: 120_000,
          favorite: false,
          updatedAt: 1000,
        },
        {
          id: "proj_b",
          title: "快速工程 B",
          sceneMode: "shared_memory",
          trackCount: 2,
          durationMs: 120_000,
          favorite: false,
          updatedAt: 2000,
        },
      ]);

      const deferredA = createDeferred<ProjectAnalysisResponse>();
      const deferredB = createDeferred<ProjectAnalysisResponse>();
      bridgeMocks.loadSavedProject
        .mockReturnValueOnce(deferredA.promise)
        .mockReturnValueOnce(deferredB.promise);

      render(<App />);

      const openButtons = await screen.findAllByRole("button", { name: /编配/ });
      // Library project cards have "进入编配" buttons; find by exact card title scope
      const cardA = (await screen.findByText("慢速工程 A")).closest(
        ".rounded-lg"
      ) as HTMLElement;
      const cardB = (await screen.findByText("快速工程 B")).closest(
        ".rounded-lg"
      ) as HTMLElement;
      const btnA = within(cardA).getByRole("button", { name: "进入编配台" });
      const btnB = within(cardB).getByRole("button", { name: "进入编配台" });
      expect(openButtons.length).toBeGreaterThan(0);

      // Simulate rapid consecutive clicks before disabled={loading} re-renders
      act(() => {
        btnA.click();
        btnB.click();
      });
      expect(bridgeMocks.loadSavedProject).toHaveBeenCalledTimes(2);

      // B resolves FIRST -> enters Studio with Project B
      await act(async () => {
        deferredB.resolve(projB);
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(screen.getByText("快速工程 B")).toBeInTheDocument();
      });

      // A resolves LATE -> MUST be discarded, keeping Project B active
      await act(async () => {
        deferredA.resolve(projA);
        await Promise.resolve();
      });

      expect(screen.getByText("快速工程 B")).toBeInTheDocument();
      expect(screen.queryByText("慢速工程 A")).not.toBeInTheDocument();
    });

    it("App discards stale out-of-order onSplitTrack, onDuplicateTrack, and onMergeTracks responses", async () => {
      const baseProj = makeProjectAnalysis({
        title: "轨操作竞态工程",
        sceneMode: "shared_memory",
        tracks: [
          { id: "track_1", name: "主旋律", instrumentId: "piano_standard" },
          { id: "track_2", name: "伴奏轨", instrumentId: "harp_standard" },
        ],
      });
      bridgeMocks.getActiveAnalysis.mockResolvedValue(baseProj);
      bridgeMocks.getActiveProjectPath.mockResolvedValue(
        "/mock/track_ops.skyduet"
      );

      const splitDeferred = createDeferred<ProjectAnalysisResponse>();
      const dupDeferred = createDeferred<ProjectAnalysisResponse>();
      const mergeDeferred = createDeferred<ProjectAnalysisResponse>();
      const newerAnalyzeDeferred = createDeferred<ProjectAnalysisResponse>();

      bridgeMocks.splitTrack.mockReturnValueOnce(splitDeferred.promise);
      bridgeMocks.duplicateTrack.mockReturnValueOnce(dupDeferred.promise);
      bridgeMocks.mergeTracks.mockReturnValueOnce(mergeDeferred.promise);
      bridgeMocks.analyzeProject.mockReturnValueOnce(
        newerAnalyzeDeferred.promise
      );

      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "编配" }));
      await screen.findByText("轨操作竞态工程");

      // Fire splitTrack, then immediately duplicateTrack -> duplicate resolves first, late split MUST be discarded
      fireEvent.click(screen.getByRole("button", { name: "智能拆轴" }));
      fireEvent.click(screen.getByRole("button", { name: "复制轴" }));
      expect(bridgeMocks.splitTrack).toHaveBeenCalledTimes(1);
      expect(bridgeMocks.duplicateTrack).toHaveBeenCalledTimes(1);

      const dupResult = makeProjectAnalysis({
        title: "轨操作竞态工程",
        tracks: [
          { id: "track_1", name: "主旋律", instrumentId: "piano_standard" },
          { id: "track_2", name: "伴奏轨", instrumentId: "harp_standard" },
          { id: "track_dup", name: "复制后的新轨", instrumentId: "piano_standard" },
        ],
      });
      await act(async () => {
        dupDeferred.resolve(dupResult);
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(screen.getByText("复制后的新轨")).toBeInTheDocument();
      });

      const staleSplitResult = makeProjectAnalysis({
        title: "轨操作竞态工程",
        tracks: [
          { id: "track_stale", name: "过期拆轴轨", instrumentId: "piano_standard" },
        ],
      });
      await act(async () => {
        splitDeferred.resolve(staleSplitResult);
        await Promise.resolve();
      });
      expect(screen.getByText("复制后的新轨")).toBeInTheDocument();
      expect(screen.queryByText("过期拆轴轨")).not.toBeInTheDocument();

      // Now select two tracks and click Merge, then immediately change targetKey so merge becomes stale
      const checkboxes = screen.getAllByRole("checkbox");
      fireEvent.click(checkboxes[0]);
      fireEvent.click(checkboxes[1]);
      fireEvent.click(screen.getByRole("button", { name: /合并已选 \(2\)/ }));
      expect(bridgeMocks.mergeTracks).toHaveBeenCalledTimes(1);

      const keySelect = screen.getByDisplayValue(/C 大调/) as HTMLSelectElement;
      fireEvent.change(keySelect, { target: { value: "5" } });
      expect(bridgeMocks.analyzeProject).toHaveBeenCalledTimes(1);

      const newerKeyResult = makeProjectAnalysis({
        title: "轨操作竞态工程",
        targetKey: 5,
        tracks: [
          { id: "track_1", name: "主旋律", instrumentId: "piano_standard" },
          { id: "track_2", name: "伴奏轨", instrumentId: "harp_standard" },
          { id: "track_dup", name: "复制后的新轨", instrumentId: "piano_standard" },
        ],
      });
      await act(async () => {
        newerAnalyzeDeferred.resolve(newerKeyResult);
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(keySelect.value).toBe("5");
      });

      const staleMergeResult = makeProjectAnalysis({
        title: "轨操作竞态工程",
        targetKey: 0,
        tracks: [
          { id: "track_merged_stale", name: "过期合并轨", instrumentId: "piano_standard" },
        ],
      });
      await act(async () => {
        mergeDeferred.resolve(staleMergeResult);
        await Promise.resolve();
      });
      expect(keySelect.value).toBe("5");
      expect(screen.queryByText("过期合并轨")).not.toBeInTheDocument();
    });

    it("handleSaveDrumProfile reads latest activeAnalysisRef after await and distinguishes follow-up refresh failure", async () => {
      const projWithDrum = makeProjectAnalysis({
        title: "旧工程（含鼓）",
        tracks: [
          { id: "track_drum_old", name: "旧鼓轨", instrumentId: "drum_standard" },
        ],
      });
      const projNewWithDrum = makeProjectAnalysis({
        title: "新工程（含鼓）",
        tracks: [
          { id: "track_drum_new", name: "新鼓轨", instrumentId: "drum_standard" },
        ],
      });

      bridgeMocks.getActiveAnalysis.mockResolvedValue(projWithDrum);
      bridgeMocks.getActiveProjectPath.mockResolvedValue(
        "/mock/proj_old.skyduet"
      );

      const saveDrumDeferred = createDeferred<
        Record<string, DrumInstrumentProfile>
      >();
      bridgeMocks.saveDrumProfile.mockReturnValueOnce(saveDrumDeferred.promise);
      bridgeMocks.analyzeProject.mockRejectedValueOnce(
        new Error("backend busy")
      );

      render(<App />);
      await waitFor(() => {
        expect(bridgeMocks.projectUpdatedListeners.size).toBeGreaterThan(0);
      });

      // Open Atlas drum wizard and click Save (in flight while projWithDrum was active)
      fireEvent.click(await screen.findByRole("button", { name: "导航" }));
      fireEvent.click(await screen.findByRole("button", { name: "标定 8 键" }));
      const wizardModal = screen
        .getByText("8 键鼓听感标定向导 · 常规手鼓")
        .closest(".fixed") as HTMLElement;
      const saveBtn = within(wizardModal).getByRole("button", {
        name: "保存并生成 GM 鼓件映射",
      });

      // Double-clicking Save in wizard MUST only invoke saveDrumProfile once
      fireEvent.click(saveBtn);
      fireEvent.click(saveBtn);
      expect(bridgeMocks.saveDrumProfile).toHaveBeenCalledTimes(1);

      // While saveDrumProfile is in flight, project switches to projNewWithDrum via broadcast
      act(() => {
        for (const cb of bridgeMocks.projectUpdatedListeners) {
          cb(projNewWithDrum);
        }
      });

      // Now saveDrumProfile resolves -> follow-up analyzeProject MUST use projNewWithDrum (NOT stale projWithDrum!)
      await act(async () => {
        const savedProfile = bridgeMocks.saveDrumProfile.mock
          .calls[0][0] as DrumInstrumentProfile;
        saveDrumDeferred.resolve({
          [savedProfile.instrumentId]: savedProfile,
        });
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(bridgeMocks.analyzeProject).toHaveBeenCalledTimes(1);
      });
      const analyzedProject = bridgeMocks.analyzeProject.mock
        .calls[0][0] as SkyDuetProject;
      expect(analyzedProject.meta.title).toBe("新工程（含鼓）");
      expect(analyzedProject.tracks[0].id).toBe("track_drum_new");

      // Follow-up analyzeProject failed -> wizard still closes (profile saved!) AND toast clearly notes profile saved + refresh failed
      await waitFor(() => {
        expect(
          screen.queryByText("8 键鼓听感标定向导 · 常规手鼓")
        ).not.toBeInTheDocument();
        expect(screen.getByTestId("app-toast")).toHaveTextContent(
          "鼓组档案已保存，但刷新当前工程编配失败：backend busy"
        );
      });
    });

    it("re-fetches latest backend analysis when an external project-updated broadcast arrived during a failed local update", async () => {
      const initialAnalysis = makeProjectAnalysis({
        title: "初始工程",
        targetKey: 0,
      });
      const externalAnalysis = makeProjectAnalysis({
        title: "外部已更新工程",
        targetKey: 9,
      });

      bridgeMocks.getActiveAnalysis
        .mockResolvedValueOnce(initialAnalysis)
        .mockResolvedValueOnce(externalAnalysis);
      bridgeMocks.getActiveProjectPath
        .mockResolvedValueOnce("/mock/init.skyduet")
        .mockResolvedValueOnce("/mock/external.skyduet");

      const failingUpdate = createDeferred<ProjectAnalysisResponse>();
      bridgeMocks.analyzeProject.mockReturnValueOnce(failingUpdate.promise);

      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "编配" }));
      const keySelect = (await screen.findByDisplayValue(
        /C 大调/
      )) as HTMLSelectElement;
      await waitFor(() => {
        expect(bridgeMocks.projectUpdatedListeners.size).toBeGreaterThan(0);
      });

      // Start local update (in flight)
      fireEvent.change(keySelect, { target: { value: "2" } });
      expect(bridgeMocks.analyzeProject).toHaveBeenCalledTimes(1);

      // External project-updated broadcast arrives while local update is in flight -> deferred
      act(() => {
        for (const cb of bridgeMocks.projectUpdatedListeners) {
          cb(externalAnalysis);
        }
      });
      expect(keySelect.value).toBe("0");

      // Local update FAILS -> triggers deferred resync via getActiveAnalysis() + syncActiveProjectId()
      await act(async () => {
        failingUpdate.reject(new Error("validation failed"));
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(screen.getByText("外部已更新工程")).toBeInTheDocument();
        expect(keySelect.value).toBe("9");
      });
    });

    it("clears active project when deferred external sync returns null (active project deleted externally during failed local update)", async () => {
      const initialAnalysis = makeProjectAnalysis({
        title: "即将被外部删除的工程",
        targetKey: 0,
      });
      const externalBroadcast = makeProjectAnalysis({
        title: "过渡广播",
        targetKey: 0,
      });

      bridgeMocks.getActiveAnalysis
        .mockResolvedValueOnce(initialAnalysis)
        .mockResolvedValueOnce(null);
      bridgeMocks.getActiveProjectPath.mockResolvedValueOnce(
        "/mock/proj_deleted.skyduet"
      );

      const failingUpdate = createDeferred<ProjectAnalysisResponse>();
      bridgeMocks.analyzeProject.mockReturnValueOnce(failingUpdate.promise);

      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "编配" }));
      const keySelect = (await screen.findByDisplayValue(
        /C 大调/
      )) as HTMLSelectElement;
      await waitFor(() => {
        expect(bridgeMocks.projectUpdatedListeners.size).toBeGreaterThan(0);
      });

      fireEvent.change(keySelect, { target: { value: "2" } });
      act(() => {
        for (const cb of bridgeMocks.projectUpdatedListeners) {
          cb(externalBroadcast);
        }
      });

      await act(async () => {
        failingUpdate.reject(new Error("project not found"));
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(
          screen.queryByText("即将被外部删除的工程")
        ).not.toBeInTheDocument();
      });
    });

    it("re-fetches latest backend analysis when renaming an inactive project (activeAnalysis: null) overlaps with an external project-updated broadcast", async () => {
      const activeBefore = makeProjectAnalysis({
        title: "当前活跃工程",
        targetKey: 0,
      });
      const externalUpdate = makeProjectAnalysis({
        title: "后台同步的新活跃工程",
        targetKey: 5,
      });

      bridgeMocks.listSavedProjects.mockResolvedValue([
        {
          id: "proj_active",
          title: "当前活跃工程",
          songId: "proj_active",
          songTitle: "当前活跃工程",
          primaryInstruments: ["piano_standard", "harp_standard"],
          sourceType: "midi",
          trackCount: 2,
          durationMs: 120_000,
          bestKeyName: "C",
          favorite: false,
          updatedAtMs: 2000,
        },
        {
          id: "proj_inactive",
          title: "非活跃工程",
          songId: "proj_inactive",
          songTitle: "非活跃工程",
          primaryInstruments: ["piano_standard", "harp_standard"],
          sourceType: "midi",
          trackCount: 2,
          durationMs: 120_000,
          bestKeyName: "C",
          favorite: false,
          updatedAtMs: 1000,
        },
      ]);
      bridgeMocks.getActiveAnalysis
        .mockResolvedValueOnce(activeBefore)
        .mockResolvedValueOnce(externalUpdate);
      bridgeMocks.getActiveProjectPath
        .mockResolvedValueOnce("/mock/proj_active.skyduet")
        .mockResolvedValueOnce("/mock/proj_external.skyduet");

      const renameDeferred = createDeferred<{
        projects: SavedProjectMeta[];
        activeAnalysis: ProjectAnalysisResponse | null;
      }>();
      bridgeMocks.renameSong.mockReturnValueOnce(renameDeferred.promise);

      render(<App />);
      await waitFor(() => {
        expect(bridgeMocks.projectUpdatedListeners.size).toBeGreaterThan(0);
      });

      const inactiveCard = (await screen.findByText("非活跃工程")).closest(
        ".rounded-lg"
      ) as HTMLElement;
      fireEvent.click(within(inactiveCard).getByTitle("重命名歌曲"));
      const renameInput = within(inactiveCard).getByPlaceholderText(
        "输入曲目名称..."
      );
      fireEvent.change(renameInput, { target: { value: "非活跃工程（已改名）" } });
      fireEvent.keyDown(renameInput, { key: "Enter" });
      expect(bridgeMocks.renameSong).toHaveBeenCalledWith(
        "proj_inactive",
        "非活跃工程（已改名）"
      );

      // External project-updated broadcast arrives while inactive rename is in flight
      act(() => {
        for (const cb of bridgeMocks.projectUpdatedListeners) {
          cb(externalUpdate);
        }
      });

      // Inactive rename succeeds with activeAnalysis: null -> MUST trigger deferred resync!
      await act(async () => {
        renameDeferred.resolve({
          projects: [
            {
              id: "proj_active",
              title: "当前活跃工程",
              songId: "proj_active",
              songTitle: "当前活跃工程",
              primaryInstruments: ["piano_standard", "harp_standard"],
              sourceType: "midi",
              trackCount: 2,
              durationMs: 120_000,
              bestKeyName: "C",
              favorite: false,
              updatedAtMs: 2000,
            },
            {
              id: "proj_inactive",
              title: "非活跃工程（已改名）",
              songId: "proj_inactive",
              songTitle: "非活跃工程（已改名）",
              primaryInstruments: ["piano_standard", "harp_standard"],
              sourceType: "midi",
              trackCount: 2,
              durationMs: 120_000,
              bestKeyName: "C",
              favorite: false,
              updatedAtMs: 3000,
            },
          ],
          activeAnalysis: null,
        });
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(bridgeMocks.getActiveAnalysis).toHaveBeenCalledTimes(2);
      });

      // Navigating to Studio shows the externally synced active project (not stale activeBefore)
      fireEvent.click(screen.getByRole("button", { name: "编配" }));
      expect(
        await screen.findByText("后台同步的新活跃工程")
      ).toBeInTheDocument();
    });

    it("StudioPage anonymous projectSignature includes track IDs, slider avoids snap-back flicker on success, and track name marks save failure visually", async () => {
      vi.useFakeTimers();
      const onUpdateProject = vi
        .fn<(project: SkyDuetProject) => Promise<boolean>>()
        .mockResolvedValueOnce(true) // clip slider success
        .mockResolvedValueOnce(false); // track name failure

      const anonProjA = makeProjectAnalysis({
        title: "匿名工程 A",
        sceneMode: "shared_memory",
        durationMs: 120_000,
        clipStartMs: 0,
        clipEndMs: 56_000,
        tracks: [
          { id: "anon_a_1", name: "A轨1", instrumentId: "piano_standard" },
          { id: "anon_a_2", name: "A轨2", instrumentId: "harp_standard" },
        ],
      });
      // Identical sourceType, durationMs, bpm — ONLY track IDs differ!
      const anonProjB = makeProjectAnalysis({
        title: "匿名工程 B",
        sceneMode: "shared_memory",
        durationMs: 120_000,
        clipStartMs: 0,
        clipEndMs: 56_000,
        tracks: [
          { id: "anon_b_1", name: "B轨1", instrumentId: "piano_standard" },
          { id: "anon_b_2", name: "B轨2", instrumentId: "harp_standard" },
        ],
      });

      const studioBaseProps = {
        instruments: SAMPLE_INSTRUMENTS,
        customInstrumentIcons: {},
        sampledIds: new Set<string>(),
        drumProfiles: {},
        onUpdateProject,
        onSplitTrack: vi.fn().mockResolvedValue(undefined),
        onDuplicateTrack: vi.fn().mockResolvedValue(undefined),
        onMergeTracks: vi.fn().mockResolvedValue(undefined),
        onExportProject: vi.fn().mockResolvedValue(undefined),
        onCopyProjectPath: vi.fn().mockResolvedValue(undefined),
        onReloadFromDisk: vi.fn().mockResolvedValue(undefined),
        onSaveDrumProfile: vi.fn().mockResolvedValue(true),
        onOpenOverlay: vi.fn(),
      };

      const { rerender } = render(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            {...studioBaseProps}
            analysis={anonProjA}
            activeProjectId={null}
          />
        </I18nProvider>
      );

      // 1. Highlight slider keeps 15000 after successful save (no snap-back flicker before parent updates props)
      const slider = screen.getByTestId(
        "studio-clip-start-slider"
      ) as HTMLInputElement;
      fireEvent.change(slider, { target: { value: "15000" } });
      await act(async () => {
        vi.advanceTimersByTime(220);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onUpdateProject).toHaveBeenCalledTimes(1);
      expect(slider.value).toBe("15000");

      // 2. Track name save failure marks input aria-invalid & data-save-failed="true" while keeping draft editable
      const nameInput = screen.getByTestId("studio-track-name-input");
      fireEvent.change(nameInput, { target: { value: "失败的轨名" } });
      fireEvent.keyDown(nameInput, { key: "Enter" });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onUpdateProject).toHaveBeenCalledTimes(2);
      expect(nameInput).toHaveValue("失败的轨名");
      expect(nameInput).toHaveAttribute("aria-invalid", "true");
      expect(nameInput).toHaveAttribute("data-save-failed", "true");

      // 3. Switch to anonymous project B (same duration/bpm/sourceType, different track IDs) -> resets solo/slider/trackName cleanly
      rerender(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            {...studioBaseProps}
            analysis={anonProjB}
            activeProjectId={null}
          />
        </I18nProvider>
      );
      expect(slider.value).toBe("0");
      expect(nameInput).toHaveValue("B轨1");
      expect(nameInput).not.toHaveAttribute("aria-invalid");
      expect(nameInput).not.toHaveAttribute("data-save-failed");
    });

    it("standalone Overlay refreshes sibling arrangement switcher via skyduet://projects-updated and clears active project on null skyduet://project-updated (#77)", async () => {
      const originalSearch = window.location.search;
      try {
        const activeProj = makeProjectAnalysis({
          title: "起风了",
          sceneMode: "shared_memory",
        });
        activeProj.project.meta.songId = "song_wind";
        activeProj.project.meta.songTitle = "起风了";
        activeProj.project.meta.arrangementLabel = "3人留影 120s";

        const singleMeta: SavedProjectMeta = {
          id: "ver_1",
          title: "起风了",
          songId: "song_wind",
          songTitle: "起风了",
          arrangementLabel: "3人留影 120s",
          primaryInstruments: ["piano_standard"],
          sourceType: "midi",
          durationMs: 120_000,
          trackCount: 2,
          bestKeyName: "C",
          favorite: false,
          updatedAtMs: 2000,
        };
        const siblingMeta: SavedProjectMeta = {
          id: "ver_2",
          title: "起风了",
          songId: "song_wind",
          songTitle: "起风了",
          arrangementLabel: "音乐厅 60s",
          primaryInstruments: ["harp_standard"],
          sourceType: "midi",
          durationMs: 120_000,
          trackCount: 2,
          bestKeyName: "C",
          favorite: false,
          updatedAtMs: 1000,
        };

        bridgeMocks.getActiveAnalysis.mockResolvedValue(activeProj);
        bridgeMocks.getActiveProjectPath.mockResolvedValue(
          "/mock/projects/ver_1.skyduet"
        );
        bridgeMocks.listSavedProjects.mockResolvedValue([singleMeta]);

        window.history.replaceState({}, "", "/?window=overlay");
        render(<App />);

        // Initially only 1 version -> switcher hidden, height 354
        await screen.findByText("起风了");
        await waitFor(() => {
          expect(bridgeMocks.projectsUpdatedListeners.size).toBeGreaterThan(0);
        });
        expect(
          screen.queryByTestId("overlay-arrangement-switcher")
        ).not.toBeInTheDocument();

        // Main window groups sibling ver_2 into song_wind -> pushes skyduet://projects-updated
        act(() => {
          for (const cb of bridgeMocks.projectsUpdatedListeners) {
            cb([singleMeta, siblingMeta]);
          }
        });

        expect(
          await screen.findByTestId("overlay-arrangement-switcher")
        ).toBeInTheDocument();
        expect(
          screen.getByTestId("overlay-arrangement-ver_2")
        ).toHaveTextContent("音乐厅 60s");
        await waitFor(() => {
          expect(bridgeMocks.setOverlayWindowSize).toHaveBeenLastCalledWith(
            436,
            404
          );
        });

        // Main window deletes sibling ver_2 -> switcher disappears immediately
        act(() => {
          for (const cb of bridgeMocks.projectsUpdatedListeners) {
            cb([singleMeta]);
          }
        });
        await waitFor(() => {
          expect(
            screen.queryByTestId("overlay-arrangement-switcher")
          ).not.toBeInTheDocument();
        });

        // Main window deletes active ver_1 -> pushes null on skyduet://project-updated -> Overlay clears
        act(() => {
          for (const cb of bridgeMocks.projectsUpdatedListeners) {
            cb([]);
          }
          for (const cb of bridgeMocks.projectUpdatedListeners) {
            cb(null);
          }
        });
        expect(await screen.findByText("未加载曲目")).toBeInTheDocument();
      } finally {
        window.history.replaceState({}, "", `/${originalSearch}`);
      }
    });
  });
});
