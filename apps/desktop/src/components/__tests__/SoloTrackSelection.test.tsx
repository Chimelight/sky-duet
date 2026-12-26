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
  type AppSettings,
  type HotkeyAction,
  type InstrumentProfile,
  type PlayMode,
  type PlaybackSnapshot,
  type ProjectAnalysisResponse,
  type TrackMappingReport,
} from "../../types";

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
  getAiTranscriberStatus: vi.fn().mockResolvedValue(null),
  refreshAiTranscriberStatus: vi.fn().mockResolvedValue(null),
  importAudioBase64: vi.fn(),
  installAiTranscriber: vi.fn(),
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
  onSettingsUpdated: vi.fn().mockResolvedValue(() => {}),
  onInstrumentsUpdated: vi.fn().mockResolvedValue(() => {}),
  onInstrumentIconsUpdated: vi.fn().mockResolvedValue(() => {}),
  onPlaybackSnapshot: vi.fn().mockResolvedValue(() => {}),
  onOverlayVisibility: vi.fn().mockResolvedValue(() => {}),
  onOverlayBanner: vi.fn().mockResolvedValue(() => {}),
  onSamplerProgress: vi.fn().mockResolvedValue(() => {}),
  onUpdateProgress: vi.fn().mockResolvedValue(() => {}),
  onAiProgress: vi.fn().mockResolvedValue(() => {}),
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
  {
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
  },
  {
    id: "harp_standard",
    nameZh: "竖琴",
    nameEn: "Harp",
    archetype: "melody_15key_nonsustain",
    keyCount: 15,
    baseOctave: 4,
    minMidiC: 60,
    maxMidiC: 84,
    supportsSustain: false,
    recommendedRoles: ["harmony", "bass"],
    synthTimbre: "harp",
    verifiedOnSteam: true,
    iconAsset: "harp_standard.webp",
  },
  {
    id: "drum_standard",
    nameZh: "常规手鼓",
    nameEn: "Drum",
    archetype: "unpitched_8key_percussion",
    keyCount: 8,
    baseOctave: 3,
    minMidiC: 36,
    maxMidiC: 60,
    supportsSustain: false,
    recommendedRoles: ["percussion"],
    synthTimbre: "drum",
    verifiedOnSteam: true,
    iconAsset: "drum_standard.webp",
  },
];

const OVERLAY_SETTINGS: AppSettings = {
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

const IDLE_SNAPSHOT: PlaybackSnapshot = {
  state: "idle",
  trackName: "",
  instrumentName: "",
  currentMs: 0,
  totalMs: 180_000,
  speed: 1.0,
  activeKeys: [],
  statusMessage: "",
};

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

function makeThreeTrackAnalysis(playMode: PlayMode): ProjectAnalysisResponse {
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
      schemaVersion: "1.0.0",
      meta: {
        title: "星河三轨独奏曲",
        sourceType: "midi",
        bpm: 118,
        durationMs: 180_000,
      },
      playMode,
      tuning: {
        targetKey: 5,
        accidentalPolicy: "nearest_diatonic",
      },
      duetClip: {
        maxLimitMs: 60_000,
        leadBufferMs: 1_000,
        tailBufferMs: 1_000,
        startMs: 0,
        endMs: 58_000,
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
  const full = makeThreeTrackAnalysis("solo");
  return {
    ...full,
    project: {
      ...full.project,
      tracks: [full.project.tracks[0]],
    },
    mappedTracks: [full.mappedTracks[0]],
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
    window.history.replaceState({}, "", `/${originalSearch}`);
  });

  it("renders Full-Track Mixdown plus all individual tracks with Solo tags, hides Duet tags and overdub checkbox, and keeps Offset controls", () => {
    const analysis = makeThreeTrackAnalysis("solo");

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

    // (a) Mixdown option rendered first with [合轴], 全轨合轴独奏, 合轴
    const mixdownBtn = screen.getByTestId("overlay-track-solo-mixdown");
    expect(mixdownBtn).toHaveTextContent("[合轴]");
    expect(mixdownBtn).toHaveTextContent("全轨合轴独奏");
    expect(mixdownBtn).toHaveTextContent("合轴");
    expect(mixdownBtn).toHaveAttribute("aria-pressed", "true");

    // All 3 individual tracks rendered with [单轨] and 完整单轨
    const track1Btn = screen.getByTestId("overlay-track-track_1");
    const track2Btn = screen.getByTestId("overlay-track-track_2");
    const track3Btn = screen.getByTestId("overlay-track-track_3");

    for (const [btn, name, instName] of [
      [track1Btn, "Vocals Melody", "常规钢琴"],
      [track2Btn, "Harp Harmony", "竖琴"],
      [track3Btn, "Percussion Drums", "常规手鼓"],
    ] as const) {
      expect(btn).toHaveTextContent("[单轨]");
      expect(btn).toHaveTextContent(name);
      expect(btn).toHaveTextContent(instName);
      expect(btn).toHaveTextContent("完整单轨");
    }

    // No Duet-specific tags or armCheckbox in Solo mode
    expect(screen.queryByText("[基准1]")).not.toBeInTheDocument();
    expect(screen.queryByText("[录2]")).not.toBeInTheDocument();
    expect(screen.queryByText("音频对拍")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("overlay-arm-checkbox-label")
    ).not.toBeInTheDocument();

    // Offset -5 / +5 controls stay visible
    expect(screen.getByText("-5")).toBeInTheDocument();
    expect(screen.getByText("+5")).toBeInTheDocument();
  });

  it("omits redundant mixdown entry when Solo mode project has only 1 track", () => {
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
    const onlyTrack = screen.getByTestId("overlay-track-track_1");
    expect(onlyTrack).toHaveTextContent("[单轨]");
    expect(onlyTrack).toHaveTextContent("Vocals Melody");
    expect(onlyTrack).toHaveAttribute("aria-pressed", "true");
  });

  it("starts with SOLO_MIXDOWN_TRACK_ID by default and switches to individual full-length tracks with updated mini-bar subtitle", async () => {
    const onStartTrack = vi.fn().mockResolvedValue(undefined);

    render(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={makeThreeTrackAnalysis("solo")}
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

    // (c) Clicking individual track Vocals Melody updates mini-bar and plays track_1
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

    // Selecting Percussion Drums (track_3) also works and keeps armedAudioSync false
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
        armedAudioSync: false,
      });
    });
  });

  it("cycles prev_track and next_track hotkeys cleanly across SOLO_MIXDOWN_TRACK_ID and all individual tracks", async () => {
    render(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={makeThreeTrackAnalysis("solo")}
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

  it("falls back to tracks[0] when switching from Solo (with mixdown selected) to Duet, and preserves explicit track when switching Duet to Solo", async () => {
    const onStartTrack = vi.fn().mockResolvedValue(undefined);
    const soloAnalysis = makeThreeTrackAnalysis("solo");
    const duetAnalysis = makeThreeTrackAnalysis("duet");

    const { rerender } = render(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={soloAnalysis}
          activeProjectId="proj_mode_switch"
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

    // Selected SOLO_MIXDOWN_TRACK_ID in Solo mode
    expect(screen.getByTestId("overlay-track-solo-mixdown")).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    // Switch to Duet mode -> mixdown hidden, falls back to tracks[0] (track_1), Duet controls appear
    rerender(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={duetAnalysis}
          activeProjectId="proj_mode_switch"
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

    expect(
      screen.queryByTestId("overlay-track-solo-mixdown")
    ).not.toBeInTheDocument();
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

    // User selects track_2 in Duet, then switches back to Solo -> keeps track_2 selected
    fireEvent.click(screen.getByTestId("overlay-track-track_2"));
    expect(screen.getByTestId("overlay-track-track_2")).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    rerender(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={soloAnalysis}
          activeProjectId="proj_mode_switch"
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

  it("routes App handleStartTrack to soloMixdownReport for SOLO_MIXDOWN_TRACK_ID and mappedTracks[i] for individual tracks in Solo mode", async () => {
    const soloAnalysis = makeThreeTrackAnalysis("solo");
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

    // 2. Select Vocals Melody (track_1) -> sends mappedTracks[0] (full-length Vocals Melody report)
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

    // 3. Select Percussion Drums (track_3) -> sends mappedTracks[2] (full-length 8-key drum report)
    fireEvent.click(screen.getByTestId("overlay-track-track_3"));
    fireEvent.click(screen.getByTestId("overlay-primary-play-btn"));
    await waitFor(() => {
      expect(bridgeMocks.startPlayback).toHaveBeenCalledTimes(3);
    });
    expect(bridgeMocks.startPlayback.mock.calls[2][0]).toMatchObject({
      report: soloAnalysis.mappedTracks[2],
      speed: 1.0,
      armedAudioSync: false,
    });
  });
});
