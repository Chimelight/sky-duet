import { vi } from "vitest";
import type {
  AppSettings,
  InstrumentProfile,
  PlayMode,
  PlaybackSnapshot,
  ProjectAnalysisResponse,
  SkyDuetProject,
  TrackMappingReport,
} from "../../types";

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Installs a configurable mock for `window.matchMedia` and returns a `restore`
 * callback that restores the exact original property descriptor (or deletes
 * `window.matchMedia` if it was not originally defined on `window`).
 */
export function installMatchMediaMock(matches = false): () => void {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    window,
    "matchMedia"
  );

  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    if (originalDescriptor) {
      Object.defineProperty(window, "matchMedia", originalDescriptor);
    } else {
      delete (window as { matchMedia?: unknown }).matchMedia;
    }
  };
}

export function makeMockInstrument(
  overrides: Partial<InstrumentProfile> = {}
): InstrumentProfile {
  return {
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
    ...overrides,
  };
}

export const SAMPLE_PIANO: InstrumentProfile = makeMockInstrument();

export const SAMPLE_HARP: InstrumentProfile = makeMockInstrument({
  id: "harp_standard",
  nameZh: "竖琴",
  nameEn: "Harp",
  recommendedRoles: ["harmony", "bass"],
  synthTimbre: "harp",
  iconAsset: "harp_standard.webp",
});

export const SAMPLE_DRUM: InstrumentProfile = makeMockInstrument({
  id: "drum_standard",
  nameZh: "常规手鼓",
  nameEn: "Drum",
  archetype: "unpitched_8key_percussion",
  keyCount: 8,
  baseOctave: 3,
  minMidiC: 36,
  maxMidiC: 60,
  recommendedRoles: ["percussion"],
  synthTimbre: "drum_kit",
  iconAsset: "drum_standard.webp",
});

export function makeMockSettings(
  overrides: Partial<AppSettings> = {}
): AppSettings {
  const { humanize, sync, hotkeys, ...rest } = overrides;
  return {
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
    targetProcessName: "Sky.exe",
    enforceFocusGuard: true,
    autoCheckUpdates: false,
    ...rest,
    humanize: {
      enabled: true,
      onsetJitterMs: 8,
      durationJitterMs: 5,
      chordSpreadMs: 3,
      ...(humanize ?? {}),
    },
    sync: {
      userOffsetMs: -35,
      sustainReleaseGapMs: 35,
      keyAdaptMode: "local_harmonious",
      detectedSceneKey: 0,
      detectedSceneOctave: 4,
      ...(sync ?? {}),
    },
    hotkeys: {
      calibrateKey: "F7",
      toggleOverlay: "F8",
      toggleClickThrough: "Alt+L",
      playOrArm: "F9",
      emergencyStop: "F10",
      prevTrack: "Alt+[",
      nextTrack: "Alt+]",
      ...(hotkeys ?? {}),
    },
  };
}

export function makeMockIdleSnapshot(
  overrides: Partial<PlaybackSnapshot> = {}
): PlaybackSnapshot {
  return {
    state: "idle",
    trackName: "",
    instrumentName: "",
    currentMs: 0,
    totalMs: 30_000,
    speed: 1.0,
    activeKeys: [],
    statusMessage: "",
    ...overrides,
  };
}

export function makeMockTrackReport(
  overrides: Partial<TrackMappingReport> = {}
): TrackMappingReport {
  return {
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
        durationMs: 500,
        keyIndex: 0,
        sourceMidi: 60,
        wasFolded: false,
        wasAccidental: false,
        velocity: 100,
      },
    ],
    ...overrides,
  };
}

export function makeMockProject(
  overrides: Partial<SkyDuetProject> & { playMode?: PlayMode } = {}
): SkyDuetProject {
  const { meta, tuning, duetClip, tracks, playMode, ...rest } = overrides;
  return {
    schemaVersion: "1.1.0",
    ...rest,
    playMode: playMode ?? "duet",
    meta: {
      title: "测试乐曲",
      sourceType: "midi",
      bpm: 120,
      durationMs: 30_000,
      ...(meta ?? {}),
    },
    tuning: {
      targetKey: 5,
      accidentalPolicy: "nearest_diatonic",
      ...(tuning ?? {}),
    },
    duetClip: {
      maxLimitMs: 60_000,
      leadBufferMs: 1_000,
      tailBufferMs: 1_000,
      startMs: 0,
      endMs: 30_000,
      ...(duetClip ?? {}),
    },
    tracks: tracks ?? [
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
        sourceNotes: [{ timeMs: 0, durationMs: 500, midi: 60, velocity: 100 }],
      },
    ],
  };
}

export function makeMockAnalysis(
  overrides: Partial<ProjectAnalysisResponse> = {}
): ProjectAnalysisResponse {
  const project = overrides.project ?? makeMockProject();
  return {
    project,
    bestKey: 5,
    bestKeyName: "F",
    bestHitRate: 0.98,
    highlights: [],
    trimmedLeadingSilenceMs: 0,
    anchorTrackId: project.tracks[0]?.id ?? null,
    anchorTimeMs: 0,
    mappedTracks: [],
    ...overrides,
  };
}
