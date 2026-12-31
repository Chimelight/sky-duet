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
import {
  SOLO_MIXDOWN_TRACK_ID,
  type ClipSceneMode,
  type HotkeyAction,
  type InstrumentProfile,
  type ProjectAnalysisResponse,
  type TrackMappingReport,
} from "../../types";
import {
  SAMPLE_DRUM,
  SAMPLE_HARP,
  SAMPLE_PIANO,
  installMatchMediaMock,
  makeMockIdleSnapshot,
  makeMockSettings,
} from "./testFixtures";

const bridgeMocks = vi.hoisted(() => ({
  hotkeyListeners: new Set<(action: HotkeyAction) => void>(),
  listInstruments: vi.fn(),
  getSettings: vi.fn(),
  getActiveAnalysis: vi.fn(),
  getActiveProjectPath: vi.fn(),
  startPlayback: vi.fn(),
  setOverlayClickThrough: vi.fn(),
  setOverlayWindowSize: vi.fn(),
  setOverlayVisibility: vi.fn(),
  startCurrentWindowDragging: vi.fn(),
}));

vi.mock("../../lib/bridge", () => ({
  isTauriRuntime: () => true,
  formatIpcError: (err: unknown) =>
    err instanceof Error ? err.message : String(err),
  listInstruments: (...args: unknown[]) => bridgeMocks.listInstruments(...args),
  listSampledInstruments: vi.fn().mockResolvedValue([]),
  getSettings: (...args: unknown[]) => bridgeMocks.getSettings(...args),
  listSavedProjects: vi.fn().mockResolvedValue([]),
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
  startPlayback: (...args: unknown[]) => bridgeMocks.startPlayback(...args),
  togglePause: vi.fn().mockResolvedValue(undefined),
  emergencyStop: vi.fn().mockResolvedValue(undefined),
  setOverlayVisibility: (...args: unknown[]) =>
    bridgeMocks.setOverlayVisibility(...args),
  setOverlayClickThrough: (...args: unknown[]) =>
    bridgeMocks.setOverlayClickThrough(...args),
  setOverlayWindowSize: (...args: unknown[]) =>
    bridgeMocks.setOverlayWindowSize(...args),
  startCurrentWindowDragging: (...args: unknown[]) =>
    bridgeMocks.startCurrentWindowDragging(...args),
  recoverOverlayWindow: vi.fn().mockResolvedValue(undefined),
  checkForUpdates: vi.fn().mockResolvedValue({ hasUpdate: false }),
  downloadAndInstallUpdate: vi.fn(),
  cancelUpdateDownload: vi.fn(),
  prepareDiagnosticIssueDraft: vi.fn(),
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
  onHotkey: vi.fn().mockImplementation(async (cb: (action: HotkeyAction) => void) => {
    bridgeMocks.hotkeyListeners.add(cb);
    return () => {
      bridgeMocks.hotkeyListeners.delete(cb);
    };
  }),
}));

import { App } from "../../App";
import { OverlayView } from "../OverlayView";

const SAMPLE_INSTRUMENTS: InstrumentProfile[] = [
  SAMPLE_PIANO,
  SAMPLE_HARP,
  SAMPLE_DRUM,
];

const OVERLAY_SETTINGS = makeMockSettings();

const IDLE_SNAPSHOT = makeMockIdleSnapshot({ totalMs: 180_000 });

function makeReport(
  trackId: string,
  trackName: string,
  instrumentId: string,
  mode: TrackMappingReport["mode"],
  noteTimeMs: number,
  keyIndex: number
): TrackMappingReport {
  return {
    trackId,
    trackName,
    instrumentId,
    mode,
    totalSourceNotes: 2,
    mappedNotes: 2,
    accidentalCount: 0,
    foldedCount: 0,
    foldRatio: 0,
    chosenOctaveShift: 0,
    firstNoteMs: noteTimeMs,
    events: [
      {
        timeMs: noteTimeMs,
        durationMs: 400,
        keyIndex,
        sourceMidi: 60 + keyIndex,
        wasFolded: false,
        wasAccidental: false,
        velocity: 96,
      },
      {
        timeMs: 120_000,
        durationMs: 500,
        keyIndex: (keyIndex + 2) % 8,
        sourceMidi: 64 + keyIndex,
        wasFolded: false,
        wasAccidental: false,
        velocity: 92,
      },
    ],
  };
}

function makeThreeTrackAnalysis(
  sceneMode: ClipSceneMode
): ProjectAnalysisResponse {
  const track1Report = makeReport(
    "track_1",
    "Vocals Melody",
    "piano_standard",
    "melody_15key",
    0,
    0
  );
  const track2Report = makeReport(
    "track_2",
    "Harp Harmony",
    "harp_standard",
    "melody_15key",
    500,
    4
  );
  const track3Report = makeReport(
    "track_3",
    "Percussion Drums",
    "drum_standard",
    "gm_drum_8key",
    250,
    1
  );
  const soloMixdownReport = makeReport(
    "solo_mixdown",
    "Solo Mixdown",
    "piano_standard",
    "melody_15key",
    0,
    2
  );

  return {
    project: {
      schemaVersion: "1.2",
      meta: {
        title: "星河三轨独奏曲",
        sourceType: "midi",
        bpm: 118,
        durationMs: 180_000,
      },
      tuning: {
        targetKey: 5,
        accidentalPolicy: "nearest_diatonic",
      },
      duetClip: {
        maxLimitMs: 120_000,
        leadBufferMs: 1_000,
        tailBufferMs: 1_000,
        startMs: 0,
        endMs: sceneMode === "full_song" ? 180_000 : 118_000,
        sceneMode,
      },
      tracks: [
        {
          id: "track_1",
          name: "Vocals Melody",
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
          sourceNotes: [],
        },
        {
          id: "track_2",
          name: "Harp Harmony",
          sourceKind: "pitched",
          role: "harmony",
          recordOrder: 2,
          isAnchorTrack: false,
          muted: false,
          mapping: {
            mode: "melody_15key",
            targetInstrumentId: "harp_standard",
            octaveShift: 0,
          },
          sourceNotes: [],
        },
        {
          id: "track_3",
          name: "Percussion Drums",
          sourceKind: "gm_percussion",
          role: "percussion",
          recordOrder: 3,
          isAnchorTrack: false,
          muted: false,
          mapping: {
            mode: "gm_drum_8key",
            targetInstrumentId: "drum_standard",
            octaveShift: 0,
          },
          sourceNotes: [],
        },
      ],
    },
    bestKey: 5,
    bestKeyName: "F",
    bestHitRate: 0.97,
    highlights: [],
    trimmedLeadingSilenceMs: 0,
    anchorTrackId: "track_1",
    anchorTimeMs: 0,
    mappedTracks: [track1Report, track2Report, track3Report],
    soloMixdownReport,
  };
}

function makeSingleTrackSoloAnalysis(): ProjectAnalysisResponse {
  const full = makeThreeTrackAnalysis("full_song");
  return {
    ...full,
    project: {
      ...full.project,
      tracks: [full.project.tracks[0]],
    },
    mappedTracks: [full.mappedTracks[0]],
    soloMixdownReport: undefined,
  };
}

function emitHotkey(action: HotkeyAction) {
  act(() => {
    for (const listener of bridgeMocks.hotkeyListeners) {
      listener(action);
    }
  });
}

describe("Public Solo mode track selection (GitHub Issue #37)", () => {
  const originalSearch = window.location.search;
  let restoreMatchMedia: (() => void) | null = null;

  beforeEach(() => {
    bridgeMocks.hotkeyListeners.clear();
    bridgeMocks.listInstruments.mockResolvedValue(SAMPLE_INSTRUMENTS);
    bridgeMocks.getSettings.mockResolvedValue(OVERLAY_SETTINGS);
    bridgeMocks.getActiveAnalysis.mockResolvedValue(null);
    bridgeMocks.getActiveProjectPath.mockResolvedValue(null);
    bridgeMocks.startPlayback.mockResolvedValue(undefined);
    bridgeMocks.setOverlayClickThrough.mockResolvedValue(undefined);
    bridgeMocks.setOverlayWindowSize.mockResolvedValue(undefined);
    bridgeMocks.setOverlayVisibility.mockResolvedValue(undefined);
    bridgeMocks.startCurrentWindowDragging.mockResolvedValue(undefined);

    restoreMatchMedia = installMatchMediaMock(true);
  });

  afterEach(() => {
    cleanup();
    restoreMatchMedia?.();
    restoreMatchMedia = null;
    vi.clearAllMocks();
    window.history.replaceState({}, "", `/${originalSearch}`);
  });

  it("renders Full-Track Mixdown plus all individual multi-track controls orthogonally in full_song mode and keeps Offset controls", () => {
    const analysis = makeThreeTrackAnalysis("full_song");

    render(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={analysis}
          activeProjectId="proj_solo"
          instruments={SAMPLE_INSTRUMENTS}
          settings={OVERLAY_SETTINGS}
          snapshot={IDLE_SNAPSHOT}
          isStandaloneWindow={false}
          enableGlobalHotkeys={false}
          onCloseOverlay={vi.fn()}
          onCalibrateKey={vi.fn().mockResolvedValue({
            f0Hz: 261.63,
            confidence: 0.99,
            keyIndex: 0,
            keyName: "C",
            octave: 4,
          })}
          onStartTrack={vi.fn().mockResolvedValue(undefined)}
          onTogglePause={vi.fn().mockResolvedValue(undefined)}
          onEmergencyStop={vi.fn().mockResolvedValue(undefined)}
          onChangeOffset={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>
    );

    // (a) Mixdown option rendered first with [合轴], 全轨合轴独奏, 合轴 and selected by default in full_song
    const mixdownBtn = screen.getByTestId("overlay-track-solo-mixdown");
    expect(mixdownBtn).toHaveTextContent("[合轴]");
    expect(mixdownBtn).toHaveTextContent("全轨合轴独奏");
    expect(mixdownBtn).toHaveTextContent("合轴");
    expect(mixdownBtn).toHaveAttribute("aria-pressed", "true");

    // All 3 individual tracks remain available for orthogonal overdubbing (no playMode wall)
    const track1Btn = screen.getByTestId("overlay-track-track_1");
    const track2Btn = screen.getByTestId("overlay-track-track_2");
    const track3Btn = screen.getByTestId("overlay-track-track_3");

    expect(track1Btn).toHaveTextContent("[基准1]");
    expect(track1Btn).toHaveTextContent("Vocals Melody");
    expect(track1Btn).toHaveTextContent("常规钢琴");
    expect(track2Btn).toHaveTextContent("[录2]");
    expect(track2Btn).toHaveTextContent("Harp Harmony");
    expect(track2Btn).toHaveTextContent("竖琴");
    expect(track3Btn).toHaveTextContent("[录3]");
    expect(track3Btn).toHaveTextContent("Percussion Drums");
    expect(track3Btn).toHaveTextContent("常规手鼓");

    // Multi-track projects always expose overdub audio sync option regardless of sceneMode
    expect(
      screen.getByTestId("overlay-arm-checkbox-label")
    ).toBeInTheDocument();

    // Offset -5 / +5 controls stay visible
    expect(screen.getByText("-5")).toBeInTheDocument();
    expect(screen.getByText("+5")).toBeInTheDocument();
  });

  it("omits redundant mixdown entry and audio sync checkbox when project has only 1 track", () => {
    render(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={makeSingleTrackSoloAnalysis()}
          activeProjectId="proj_solo_1"
          instruments={SAMPLE_INSTRUMENTS}
          settings={OVERLAY_SETTINGS}
          snapshot={IDLE_SNAPSHOT}
          isStandaloneWindow={false}
          enableGlobalHotkeys={false}
          onCloseOverlay={vi.fn()}
          onCalibrateKey={vi.fn()}
          onStartTrack={vi.fn().mockResolvedValue(undefined)}
          onTogglePause={vi.fn().mockResolvedValue(undefined)}
          onEmergencyStop={vi.fn().mockResolvedValue(undefined)}
          onChangeOffset={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>
    );

    expect(
      screen.queryByTestId("overlay-track-solo-mixdown")
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("overlay-arm-checkbox-label")
    ).not.toBeInTheDocument();
    const onlyTrack = screen.getByTestId("overlay-track-track_1");
    expect(onlyTrack).toHaveTextContent("[单轨]");
    expect(onlyTrack).toHaveTextContent("Vocals Melody");
    expect(onlyTrack).toHaveAttribute("aria-pressed", "true");
  });

  it("starts with SOLO_MIXDOWN_TRACK_ID by default in full_song and switches to individual tracks with updated mini-bar subtitle", async () => {
    const onStartTrack = vi.fn().mockResolvedValue(undefined);

    render(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={makeThreeTrackAnalysis("full_song")}
          activeProjectId="proj_solo"
          instruments={SAMPLE_INSTRUMENTS}
          settings={OVERLAY_SETTINGS}
          snapshot={IDLE_SNAPSHOT}
          isStandaloneWindow={false}
          enableGlobalHotkeys={false}
          onCloseOverlay={vi.fn()}
          onCalibrateKey={vi.fn()}
          onStartTrack={onStartTrack}
          onTogglePause={vi.fn().mockResolvedValue(undefined)}
          onEmergencyStop={vi.fn().mockResolvedValue(undefined)}
          onChangeOffset={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>
    );

    // (b) Default selection is SOLO_MIXDOWN_TRACK_ID; Play buttons enabled
    expect(screen.getByTestId("overlay-mini-subtitle")).toHaveTextContent(
      "全轨合轴独奏 · 常规钢琴"
    );
    const primaryPlayBtn = screen.getByTestId("overlay-primary-play-btn");
    const miniPlayBtn = screen.getByTestId("overlay-mini-play-btn");
    expect(primaryPlayBtn).not.toBeDisabled();
    expect(miniPlayBtn).not.toBeDisabled();

    fireEvent.click(primaryPlayBtn);
    await waitFor(() => {
      expect(onStartTrack).toHaveBeenCalledTimes(1);
      expect(onStartTrack).toHaveBeenLastCalledWith({
        trackId: SOLO_MIXDOWN_TRACK_ID,
        speed: 1.0,
        armedAudioSync: false,
      });
    });

    // (c) Clicking anchor track Vocals Melody updates mini-bar and plays track_1 immediately
    fireEvent.click(screen.getByTestId("overlay-track-track_1"));
    expect(screen.getByTestId("overlay-mini-subtitle")).toHaveTextContent(
      "Vocals Melody · 常规钢琴"
    );
    expect(screen.getByTestId("overlay-track-track_1")).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.getByTestId("overlay-track-solo-mixdown")).toHaveAttribute(
      "aria-pressed",
      "false"
    );

    fireEvent.click(primaryPlayBtn);
    await waitFor(() => {
      expect(onStartTrack).toHaveBeenCalledTimes(2);
      expect(onStartTrack).toHaveBeenLastCalledWith({
        trackId: "track_1",
        speed: 1.0,
        armedAudioSync: false,
      });
    });

    // Selecting non-anchor Percussion Drums (track_3) arms audio sync when checkbox is enabled
    fireEvent.click(screen.getByTestId("overlay-track-track_3"));
    expect(screen.getByTestId("overlay-mini-subtitle")).toHaveTextContent(
      "Percussion Drums · 常规手鼓"
    );
    fireEvent.click(miniPlayBtn);
    await waitFor(() => {
      expect(onStartTrack).toHaveBeenCalledTimes(3);
      expect(onStartTrack).toHaveBeenLastCalledWith({
        trackId: "track_3",
        speed: 1.0,
        armedAudioSync: true,
      });
    });
  });

  it("cycles prev_track and next_track hotkeys cleanly across SOLO_MIXDOWN_TRACK_ID and all individual tracks", async () => {
    render(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={makeThreeTrackAnalysis("full_song")}
          activeProjectId="proj_solo"
          instruments={SAMPLE_INSTRUMENTS}
          settings={OVERLAY_SETTINGS}
          snapshot={IDLE_SNAPSHOT}
          isStandaloneWindow={false}
          enableGlobalHotkeys={true}
          onCloseOverlay={vi.fn()}
          onCalibrateKey={vi.fn()}
          onStartTrack={vi.fn().mockResolvedValue(undefined)}
          onTogglePause={vi.fn().mockResolvedValue(undefined)}
          onEmergencyStop={vi.fn().mockResolvedValue(undefined)}
          onChangeOffset={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>
    );

    await waitFor(() => {
      expect(bridgeMocks.hotkeyListeners.size).toBe(1);
    });

    // Starts on Full-Track Mixdown
    expect(screen.getByTestId("overlay-mini-subtitle")).toHaveTextContent(
      "全轨合轴独奏"
    );

    // next_track -> track_1
    emitHotkey("next_track");
    expect(screen.getByTestId("overlay-mini-subtitle")).toHaveTextContent(
      "Vocals Melody"
    );
    expect(screen.getByText(/已切至下一轴：Vocals Melody/)).toBeInTheDocument();

    // next_track -> track_2
    emitHotkey("next_track");
    expect(screen.getByTestId("overlay-mini-subtitle")).toHaveTextContent(
      "Harp Harmony"
    );

    // next_track -> track_3
    emitHotkey("next_track");
    expect(screen.getByTestId("overlay-mini-subtitle")).toHaveTextContent(
      "Percussion Drums"
    );

    // next_track wraps -> Full-Track Mixdown
    emitHotkey("next_track");
    expect(screen.getByTestId("overlay-mini-subtitle")).toHaveTextContent(
      "全轨合轴独奏"
    );
    expect(screen.getByText(/已切至下一轴：全轨合轴独奏/)).toBeInTheDocument();

    // prev_track wraps -> track_3
    emitHotkey("prev_track");
    expect(screen.getByTestId("overlay-mini-subtitle")).toHaveTextContent(
      "Percussion Drums"
    );
    expect(
      screen.getByText(/已切至上一轴：Percussion Drums/)
    ).toBeInTheDocument();

    // prev_track -> track_2
    emitHotkey("prev_track");
    expect(screen.getByTestId("overlay-mini-subtitle")).toHaveTextContent(
      "Harp Harmony"
    );
  });

  it("defaults to track_1 on shared_memory project load while keeping solo mixdown orthogonally available, and preserves explicit track across sceneMode edits", async () => {
    const onStartTrack = vi.fn().mockResolvedValue(undefined);
    const fullSongAnalysis = makeThreeTrackAnalysis("full_song");
    const clipAnalysis = makeThreeTrackAnalysis("shared_memory");

    // Opening a shared_memory multi-track project defaults to anchor track_1
    const { rerender } = render(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={clipAnalysis}
          activeProjectId="proj_clip"
          instruments={SAMPLE_INSTRUMENTS}
          settings={OVERLAY_SETTINGS}
          snapshot={IDLE_SNAPSHOT}
          isStandaloneWindow={false}
          enableGlobalHotkeys={false}
          onCloseOverlay={vi.fn()}
          onCalibrateKey={vi.fn()}
          onStartTrack={onStartTrack}
          onTogglePause={vi.fn().mockResolvedValue(undefined)}
          onEmergencyStop={vi.fn().mockResolvedValue(undefined)}
          onChangeOffset={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>
    );

    expect(screen.getByTestId("overlay-track-solo-mixdown")).toHaveAttribute(
      "aria-pressed",
      "false"
    );
    expect(screen.getByTestId("overlay-track-track_1")).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.getByTestId("overlay-track-track_1")).toHaveTextContent(
      "[基准1]"
    );
    expect(screen.getByTestId("overlay-track-track_2")).toHaveTextContent(
      "音频对拍"
    );
    expect(screen.getByTestId("overlay-arm-checkbox-label")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("overlay-primary-play-btn"));
    await waitFor(() => {
      expect(onStartTrack).toHaveBeenLastCalledWith({
        trackId: "track_1",
        speed: 1.0,
        armedAudioSync: false,
      });
    });

    // User selects track_2, then switches sceneMode to full_song on same project -> preserves track_2
    fireEvent.click(screen.getByTestId("overlay-track-track_2"));
    expect(screen.getByTestId("overlay-track-track_2")).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    rerender(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={fullSongAnalysis}
          activeProjectId="proj_clip"
          instruments={SAMPLE_INSTRUMENTS}
          settings={OVERLAY_SETTINGS}
          snapshot={IDLE_SNAPSHOT}
          isStandaloneWindow={false}
          enableGlobalHotkeys={false}
          onCloseOverlay={vi.fn()}
          onCalibrateKey={vi.fn()}
          onStartTrack={onStartTrack}
          onTogglePause={vi.fn().mockResolvedValue(undefined)}
          onEmergencyStop={vi.fn().mockResolvedValue(undefined)}
          onChangeOffset={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>
    );

    expect(screen.getByTestId("overlay-track-solo-mixdown")).toHaveAttribute(
      "aria-pressed",
      "false"
    );
    expect(screen.getByTestId("overlay-track-track_2")).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.getByTestId("overlay-mini-subtitle")).toHaveTextContent(
      "Harp Harmony · 竖琴"
    );
  });

  it("routes App handleStartTrack to soloMixdownReport for SOLO_MIXDOWN_TRACK_ID and mappedTracks[i] for individual tracks", async () => {
    const soloAnalysis = makeThreeTrackAnalysis("full_song");
    bridgeMocks.getActiveAnalysis.mockResolvedValue(soloAnalysis);
    bridgeMocks.getActiveProjectPath.mockResolvedValue(
      "C:/skyduet/projects/proj_solo.skyduet"
    );

    // Mount App as standalone overlay window (`?window=overlay`)
    window.history.replaceState({}, "", "/?window=overlay");
    render(<App />);

    // Wait for bootstrap to render mixdown and individual track buttons
    const mixdownBtn = await screen.findByTestId("overlay-track-solo-mixdown");
    expect(mixdownBtn).toHaveAttribute("aria-pressed", "true");

    // 1. Play default (SOLO_MIXDOWN_TRACK_ID) -> sends soloMixdownReport to startPlayback
    fireEvent.click(screen.getByTestId("overlay-primary-play-btn"));
    await waitFor(() => {
      expect(bridgeMocks.startPlayback).toHaveBeenCalledTimes(1);
    });
    expect(bridgeMocks.startPlayback.mock.calls[0][0]).toMatchObject({
      report: soloAnalysis.soloMixdownReport,
      speed: 1.0,
      armedAudioSync: false,
    });

    // 2. Select Vocals Melody (track_1 anchor) -> sends mappedTracks[0] with armedAudioSync: false
    fireEvent.click(screen.getByTestId("overlay-track-track_1"));
    fireEvent.click(screen.getByTestId("overlay-primary-play-btn"));
    await waitFor(() => {
      expect(bridgeMocks.startPlayback).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMocks.startPlayback.mock.calls[1][0]).toMatchObject({
      report: soloAnalysis.mappedTracks[0],
      speed: 1.0,
      armedAudioSync: false,
    });

    // 3. Select Percussion Drums (track_3 non-anchor) -> sends mappedTracks[2] with armedAudioSync: true
    fireEvent.click(screen.getByTestId("overlay-track-track_3"));
    fireEvent.click(screen.getByTestId("overlay-primary-play-btn"));
    await waitFor(() => {
      expect(bridgeMocks.startPlayback).toHaveBeenCalledTimes(3);
    });
    expect(bridgeMocks.startPlayback.mock.calls[2][0]).toMatchObject({
      report: soloAnalysis.mappedTracks[2],
      speed: 1.0,
      armedAudioSync: true,
    });
  });
});
