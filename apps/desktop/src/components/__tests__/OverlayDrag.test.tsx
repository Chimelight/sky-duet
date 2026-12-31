import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import type {
  AppSettings,
  InstrumentProfile,
  PlaybackSnapshot,
  ProjectAnalysisResponse,
} from "../../types";
import { OverlayView } from "../OverlayView";

const mockStartCurrentWindowDragging = vi.fn<() => Promise<void>>();
const mockSetOverlayClickThrough = vi.fn<(ignore: boolean) => Promise<void>>();
const mockSetOverlayWindowSize = vi.fn<
  (width: number, height: number) => Promise<void>
>();

vi.mock("../../lib/bridge", () => ({
  formatIpcError: (err: unknown) =>
    err instanceof Error ? err.message : String(err),
  onHotkey: vi.fn(async () => () => {}),
  onOverlayBanner: vi.fn(async () => () => {}),
  onOverlayVisibility: vi.fn(async () => () => {}),
  onSamplerProgress: vi.fn(async () => () => {}),
  setOverlayClickThrough: (ignore: boolean) =>
    mockSetOverlayClickThrough(ignore),
  setOverlayWindowSize: (width: number, height: number) =>
    mockSetOverlayWindowSize(width, height),
  startCurrentWindowDragging: () => mockStartCurrentWindowDragging(),
}));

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
    toggleClickThrough: "Alt+L",
    playOrArm: "F9",
    emergencyStop: "F10",
    prevTrack: "Alt+[",
    nextTrack: "Alt+]",
  },
  targetProcessName: "Sky.exe",
  enforceFocusGuard: true,
};

const SAMPLE_ANALYSIS: ProjectAnalysisResponse = {
  project: {
    schemaVersion: "1.0.0",
    meta: {
      title: "云野测试曲",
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
        sourceNotes: [
          {
            timeMs: 0,
            durationMs: 500,
            midi: 60,
            velocity: 100,
          },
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

const IDLE_SNAPSHOT: PlaybackSnapshot = {
  state: "idle",
  trackName: "",
  instrumentName: "",
  currentMs: 0,
  totalMs: 30_000,
  speed: 1.0,
  activeKeys: [],
  statusMessage: "",
};

function renderOverlay(options?: {
  isStandaloneWindow?: boolean;
  snapshot?: PlaybackSnapshot;
}) {
  const onCloseOverlay = vi.fn();
  const onStartTrack = vi.fn().mockResolvedValue(undefined);
  const onEmergencyStop = vi.fn().mockResolvedValue(undefined);

  const view = render(
    <I18nProvider localeMode="zh-CN">
      <OverlayView
        analysis={SAMPLE_ANALYSIS}
        activeProjectId="proj_drag"
        instruments={[SAMPLE_PIANO]}
        settings={OVERLAY_SETTINGS}
        snapshot={options?.snapshot ?? IDLE_SNAPSHOT}
        isStandaloneWindow={options?.isStandaloneWindow ?? true}
        enableGlobalHotkeys={false}
        onCloseOverlay={onCloseOverlay}
        onCalibrateKey={vi.fn().mockResolvedValue({
          f0Hz: 261.63,
          confidence: 0.99,
          keyIndex: 0,
          keyName: "C",
          octave: 4,
        })}
        onStartTrack={onStartTrack}
        onTogglePause={vi.fn().mockResolvedValue(undefined)}
        onEmergencyStop={onEmergencyStop}
        onChangeOffset={vi.fn().mockResolvedValue(undefined)}
      />
    </I18nProvider>
  );

  return {
    ...view,
    onCloseOverlay,
    onStartTrack,
    onEmergencyStop,
  };
}

describe("OverlayView standalone window dragging (GitHub Issue #40)", () => {
  beforeEach(() => {
    mockStartCurrentWindowDragging.mockReset().mockResolvedValue(undefined);
    mockSetOverlayClickThrough.mockReset().mockResolvedValue(undefined);
    mockSetOverlayWindowSize.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("triggers startCurrentWindowDragging once on left mousedown on drag region or song title and prevents duplicate document drag propagation", () => {
    renderOverlay({ isStandaloneWindow: true });

    const docMouseDownSpy = vi.fn();
    document.addEventListener("mousedown", docMouseDownSpy);

    try {
      const dragRegion = screen.getByTestId("overlay-drag-region");
      fireEvent.mouseDown(dragRegion, { button: 0, detail: 1 });
      expect(mockStartCurrentWindowDragging).toHaveBeenCalledTimes(1);
      // Event must not bubble to document where Tauri's drag.js would double-call start_dragging
      expect(docMouseDownSpy).not.toHaveBeenCalled();

      // Dragging directly on the song title text inside the drag region also works
      const titleEl = screen.getByText("云野测试曲");
      fireEvent.mouseDown(titleEl, { button: 0, detail: 1 });
      expect(mockStartCurrentWindowDragging).toHaveBeenCalledTimes(2);
      expect(docMouseDownSpy).not.toHaveBeenCalled();

      // Double-click (detail >= 2) must NOT initiate dragging or bubble to document maximize handler
      fireEvent.mouseDown(dragRegion, { button: 0, detail: 2 });
      expect(mockStartCurrentWindowDragging).toHaveBeenCalledTimes(2);
      expect(docMouseDownSpy).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("mousedown", docMouseDownSpy);
    }
  });

  it("does not trigger startCurrentWindowDragging when clicking Play, Stop, Lock, or Expand buttons", () => {
    renderOverlay({ isStandaloneWindow: true });

    const playBtn = screen.getByTestId("overlay-mini-play-btn");
    const stopBtn = screen.getByTestId("overlay-mini-stop-btn");
    const lockBtn = screen.getByTestId("overlay-lock-btn");
    const expandBtn = screen.getByTestId("overlay-expand-btn");

    for (const btn of [playBtn, stopBtn, expandBtn, lockBtn]) {
      fireEvent.mouseDown(btn, { button: 0, detail: 1 });
      fireEvent.click(btn);
    }

    expect(mockStartCurrentWindowDragging).not.toHaveBeenCalled();
  });

  it("disables dragging when clickThroughLocked is enabled via overlay-lock-btn", () => {
    renderOverlay({ isStandaloneWindow: true });

    const dragRegion = screen.getByTestId("overlay-drag-region");
    expect(dragRegion).toHaveAttribute("data-tauri-drag-region");
    expect(dragRegion).toHaveClass("cursor-grab");

    // Lock overlay click-through
    fireEvent.click(screen.getByTestId("overlay-lock-btn"));

    expect(dragRegion).not.toHaveAttribute("data-tauri-drag-region");
    expect(dragRegion).not.toHaveClass("cursor-grab");

    fireEvent.mouseDown(dragRegion, { button: 0, detail: 1 });
    fireEvent.mouseDown(screen.getByText("云野测试曲"), {
      button: 0,
      detail: 1,
    });
    expect(mockStartCurrentWindowDragging).not.toHaveBeenCalled();
  });

  it("does not trigger dragging on right-click or in non-standalone preview mode", () => {
    const { unmount } = renderOverlay({ isStandaloneWindow: true });
    const dragRegion = screen.getByTestId("overlay-drag-region");

    // Right-click (button: 2) and middle-click (button: 1) are ignored
    fireEvent.mouseDown(dragRegion, { button: 2, detail: 1 });
    fireEvent.mouseDown(dragRegion, { button: 1, detail: 1 });
    expect(mockStartCurrentWindowDragging).not.toHaveBeenCalled();

    unmount();

    // Non-standalone preview mode (isStandaloneWindow={false}) never initiates native dragging
    renderOverlay({ isStandaloneWindow: false });
    const previewDragRegion = screen.getByTestId("overlay-drag-region");
    expect(previewDragRegion).not.toHaveAttribute("data-tauri-drag-region");
    expect(previewDragRegion).not.toHaveClass("cursor-grab");

    fireEvent.mouseDown(previewDragRegion, { button: 0, detail: 1 });
    fireEvent.mouseDown(screen.getByText("云野测试曲"), {
      button: 0,
      detail: 1,
    });
    expect(mockStartCurrentWindowDragging).not.toHaveBeenCalled();
  });

  it("marks every decorative child inside overlay-drag-region with pointer-events-none for native data-tauri-drag-region hit-testing", () => {
    renderOverlay({
      isStandaloneWindow: true,
      snapshot: {
        ...IDLE_SNAPSHOT,
        state: "armed",
      },
    });

    const dragRegion = screen.getByTestId("overlay-drag-region");
    expect(dragRegion).toHaveAttribute("data-tauri-drag-region");
    expect(dragRegion).toHaveClass("cursor-grab", "active:cursor-grabbing");

    const children = Array.from(dragRegion.children);
    // GripVertical SVG + status dot + armed badge + title/subtitle wrapper
    expect(children.length).toBe(4);
    for (const child of children) {
      expect(child).toHaveClass("pointer-events-none");
    }
  });
});
