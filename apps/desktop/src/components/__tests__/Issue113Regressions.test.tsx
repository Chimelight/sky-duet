import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { auditionEngine } from "../../lib/auditionEngine";
import { StudioPage } from "../StudioPage";
import { AtlasPage } from "../AtlasPage";
import {
  DEFAULT_DRUM_STANDARD_PAD_LABELS,
  getDefaultGmDrumMap,
  type InstrumentProfile,
} from "../../types";
import { makeMockAnalysis, makeMockProject, SAMPLE_PIANO } from "./testFixtures";

const SAMPLE_DRUM_STANDARD: InstrumentProfile = {
  id: "drum_standard",
  nameZh: "常规手鼓",
  nameEn: "Drum",
  archetype: "unpitched_8key_percussion",
  keyCount: 8,
  baseOctave: 0,
  minMidiC: 0,
  maxMidiC: 0,
  supportsSustain: false,
  recommendedRoles: ["percussion"],
  synthTimbre: "drum",
  verifiedOnSteam: true,
};

describe("Issue #113 regressions: Studio audition stop on version switch / empty state & en-US zero-CJK", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("stops auditionEngine on sibling arrangement switch and when active project is cleared, and localizes highlight reason in en-US", () => {
    const stopSpy = vi.spyOn(auditionEngine, "stop").mockImplementation(() => {});
    vi.spyOn(auditionEngine, "load").mockImplementation(() => {});
    vi.spyOn(auditionEngine, "subscribe").mockImplementation(() => () => {});

    const analysisA = makeMockAnalysis({
      project: makeMockProject({
        meta: {
          title: "Starlight",
          songId: "song_starlight",
          songTitle: "Starlight",
          arrangementLabel: "Version A",
          sourceType: "midi",
          bpm: 100,
          durationMs: 180_000,
        },
        duetClip: {
          maxLimitMs: 120_000,
          leadBufferMs: 2_000,
          tailBufferMs: 3_000,
          startMs: 0,
          endMs: 115_000,
          sceneMode: "shared_memory",
        },
        tracks: [
          {
            id: "t1",
            name: "Lead Piano",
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
        ],
      }),
      highlights: [
        {
          rank: 1,
          startMs: 0,
          endMs: 115_000,
          totalScore: 0.92,
          densityScore: 0.9,
          chorusScore: 0.85,
          richnessScore: 0.8,
          boundaryScore: 0.9,
          reason: "高复现副歌段落，多轨合奏层次丰满",
        },
      ],
    });

    const analysisB = makeMockAnalysis({
      project: makeMockProject({
        meta: {
          title: "Starlight",
          songId: "song_starlight",
          songTitle: "Starlight",
          arrangementLabel: "Version B",
          sourceType: "midi",
          bpm: 100,
          durationMs: 60_000,
        },
      }),
    });

    const commonProps = {
      activeSongId: "song_starlight",
      siblingArrangements: [],
      instruments: [SAMPLE_PIANO],
      customInstrumentIcons: {},
      sampledIds: new Set<string>(),
      drumProfiles: {},
      onUpdateProject: vi.fn().mockResolvedValue(undefined),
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
      <I18nProvider localeMode="en-US">
        <StudioPage
          {...commonProps}
          analysis={analysisA}
          activeProjectId="arr_a"
        />
      </I18nProvider>
    );

    // Highlight reason in en-US must be localized English with zero CJK characters
    expect(
      screen.getByText("High-recurrence chorus, Rich multi-track harmony")
    ).toBeInTheDocument();
    expect(screen.queryByText(/[\u4e00-\u9fff]/)).not.toBeInTheDocument();

    stopSpy.mockClear();

    // Switching sibling arrangement (arr_a -> arr_b) must call auditionEngine.stop()
    rerender(
      <I18nProvider localeMode="en-US">
        <StudioPage
          {...commonProps}
          analysis={analysisB}
          activeProjectId="arr_b"
        />
      </I18nProvider>
    );
    expect(stopSpy).toHaveBeenCalledTimes(1);

    stopSpy.mockClear();

    // Clearing active project (analysis=null) must call auditionEngine.stop()
    rerender(
      <I18nProvider localeMode="en-US">
        <StudioPage {...commonProps} analysis={null} activeProjectId={null} />
      </I18nProvider>
    );
    expect(stopSpy).toHaveBeenCalled();
  });

  it("recognizes all calibrated drum_standard default pad labels as presets in Atlas drum wizard with zero CJK in en-US", () => {
    render(
      <I18nProvider localeMode="en-US">
        <AtlasPage
          instruments={[SAMPLE_DRUM_STANDARD]}
          customInstrumentIcons={{}}
          sampledIds={new Set<string>()}
          drumProfiles={{
            drum_standard: {
              instrumentId: "drum_standard",
              padLabels: [...DEFAULT_DRUM_STANDARD_PAD_LABELS],
              gmDrumMap: getDefaultGmDrumMap("drum_standard"),
            },
          }}
          customSpots={[]}
          keys15Labels={["Y", "U", "I", "O", "P", "H", "J", "K", "L", ";", "N", "M", ",", ".", "/"]}
          keys8Labels={["Y", "U", "I", "O", "P", "H", "J", "K"]}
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

    // Open the 8-key drum calibration wizard for drum_standard
    const drumCard = screen.getByTestId("atlas-card-drum_standard");
    const calibrateBtn = within(drumCard).getByTitle(
      "Preview and label each drum pad (0–7)"
    );
    fireEvent.click(calibrateBtn);

    // Scope strictly to the opened 8-key drum wizard dialog
    const dialogHeading = screen.getByText(/8-Key/i, { selector: "h3, div" });
    const dialog = dialogHeading.closest("div.fixed") as HTMLElement;
    expect(dialog).toBeTruthy();

    // Every single select in the wizard must match a preset (NOT "__custom__")
    const wizardSelects = within(dialog).getAllByRole("combobox");
    expect(wizardSelects).toHaveLength(8);
    for (const sel of wizardSelects) {
      expect((sel as HTMLSelectElement).value).not.toBe("__custom__");
    }

    // Rendered wizard dialog selects display localized English labels with zero Chinese characters
    expect(
      (wizardSelects[3] as HTMLSelectElement).selectedOptions[0]?.textContent
    ).toBe("Snare / Rim");
    expect(
      (wizardSelects[4] as HTMLSelectElement).selectedOptions[0]?.textContent
    ).toBe("High Click");
    expect(
      (wizardSelects[7] as HTMLSelectElement).selectedOptions[0]?.textContent
    ).toBe("Bell Crash");
    expect(dialog.textContent ?? "").not.toMatch(/[\u4e00-\u9fff]/);
  });
});
