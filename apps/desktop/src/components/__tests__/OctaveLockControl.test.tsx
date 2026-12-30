import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import type {
  InstrumentProfile,
  ProjectAnalysisResponse,
  SkyDuetProject,
} from "../../types";
import { StudioPage } from "../StudioPage";

const SAMPLE_CONTRABASS: InstrumentProfile = {
  id: "contrabass",
  nameZh: "低音提琴",
  nameEn: "Contrabass",
  archetype: "melody_15key_nonsustain",
  keyCount: 15,
  baseOctave: 1,
  minMidiC: 24,
  maxMidiC: 48,
  supportsSustain: false,
  recommendedRoles: ["bass"],
  synthTimbre: "bass_pluck",
  verifiedOnSteam: false,
  iconAsset: "contrabass.webp",
};

function makeContrabassAnalysis(options: {
  octaveShift: number;
  lockOctaveShift?: boolean;
  chosenOctaveShift: number;
}): ProjectAnalysisResponse {
  return {
    project: {
      schemaVersion: "1.1",
      meta: {
        title: "低音提琴原八度测试",
        sourceType: "midi",
        bpm: 120,
        durationMs: 4000,
      },
      playMode: "duet",
      tuning: {
        targetKey: 8,
        accidentalPolicy: "nearest_diatonic",
      },
      duetClip: {
        maxLimitMs: 60_000,
        leadBufferMs: 2_000,
        tailBufferMs: 3_000,
        startMs: 0,
        endMs: 4000,
      },
      tracks: [
        {
          id: "track_bass",
          name: "低音提琴轨",
          sourceKind: "pitched",
          role: "bass",
          recordOrder: 1,
          isAnchorTrack: true,
          muted: false,
          mapping: {
            mode: "melody_15key",
            targetInstrumentId: "contrabass",
            octaveShift: options.octaveShift,
            ...(options.lockOctaveShift !== undefined
              ? { lockOctaveShift: options.lockOctaveShift }
              : {}),
          },
          sourceNotes: [
            { timeMs: 0, durationMs: 300, midi: 32, velocity: 96 },
            { timeMs: 500, durationMs: 300, midi: 39, velocity: 96 },
          ],
        },
      ],
    },
    bestKey: 8,
    bestKeyName: "Ab",
    bestHitRate: 1.0,
    highlights: [],
    trimmedLeadingSilenceMs: 0,
    anchorTrackId: "track_bass",
    anchorTimeMs: 0,
    mappedTracks: [
      {
        trackId: "track_bass",
        trackName: "低音提琴轨",
        instrumentId: "contrabass",
        mode: "melody_15key",
        totalSourceNotes: 2,
        mappedNotes: 2,
        accidentalCount: 0,
        foldedCount: 0,
        foldRatio: 0,
        chosenOctaveShift: options.chosenOctaveShift,
        firstNoteMs: 0,
        events: [
          {
            timeMs: 0,
            durationMs: 40,
            keyIndex: options.chosenOctaveShift === 0 ? 0 : 7,
            sourceMidi: 32,
            wasFolded: false,
            wasAccidental: false,
            velocity: 96,
          },
        ],
      },
    ],
  };
}

function renderStudio(
  analysis: ProjectAnalysisResponse,
  onUpdateProject: (next: SkyDuetProject) => Promise<boolean>,
  locale: "zh-CN" | "en-US" = "zh-CN"
) {
  return render(
    <I18nProvider localeMode={locale}>
      <StudioPage
        analysis={analysis}
        activeProjectId="proj_contrabass"
        instruments={[SAMPLE_CONTRABASS]}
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
}

describe("Studio explicit original-octave lock control (GitHub Issue #74)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("splits Auto and manual 0 lock buttons and updates octaveShift / lockOctaveShift accurately", () => {
    const onUpdateProject = vi.fn().mockResolvedValue(true);

    // 1. Legacy/default auto state (`octaveShift: 0`, missing `lockOctaveShift`)
    const { rerender } = renderStudio(
      makeContrabassAnalysis({ octaveShift: 0, chosenOctaveShift: 1 }),
      onUpdateProject,
      "zh-CN"
    );

    const autoBtn = screen.getByTestId("studio-octave-auto-btn");
    const zeroBtn = screen.getByTestId("studio-octave-shift-0");
    const minusOneBtn = screen.getByTestId("studio-octave-shift--1");

    expect(autoBtn).toHaveTextContent("自动");
    expect(autoBtn).toHaveAttribute("aria-pressed", "true");
    expect(zeroBtn).toHaveTextContent("0");
    expect(zeroBtn).toHaveAttribute("aria-pressed", "false");

    // 2. Click `0` -> locks original octave `{ octaveShift: 0, lockOctaveShift: true }`
    fireEvent.click(zeroBtn);
    expect(onUpdateProject).toHaveBeenCalledTimes(1);
    const lockedDraft = onUpdateProject.mock.calls[0][0] as SkyDuetProject;
    expect(lockedDraft.tracks[0].mapping.octaveShift).toBe(0);
    expect(lockedDraft.tracks[0].mapping.lockOctaveShift).toBe(true);

    // 3. Re-render with locked original octave -> `0` is pressed, `Auto` is not
    rerender(
      <I18nProvider localeMode="en-US">
        <StudioPage
          analysis={makeContrabassAnalysis({
            octaveShift: 0,
            lockOctaveShift: true,
            chosenOctaveShift: 0,
          })}
          activeProjectId="proj_contrabass"
          instruments={[SAMPLE_CONTRABASS]}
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

    expect(screen.getByTestId("studio-octave-auto-btn")).toHaveTextContent(
      "Auto"
    );
    expect(screen.getByTestId("studio-octave-auto-btn")).toHaveAttribute(
      "aria-pressed",
      "false"
    );
    expect(screen.getByTestId("studio-octave-shift-0")).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    // 4. Click `Auto` -> writes `{ octaveShift: 0, lockOctaveShift: false }`
    fireEvent.click(screen.getByTestId("studio-octave-auto-btn"));
    expect(onUpdateProject).toHaveBeenCalledTimes(2);
    const autoDraft = onUpdateProject.mock.calls[1][0] as SkyDuetProject;
    expect(autoDraft.tracks[0].mapping.octaveShift).toBe(0);
    expect(autoDraft.tracks[0].mapping.lockOctaveShift).toBe(false);

    // 5. Click `-1` -> writes `{ octaveShift: -1, lockOctaveShift: true }`
    fireEvent.click(minusOneBtn);
    expect(onUpdateProject).toHaveBeenCalledTimes(3);
    const minusOneDraft = onUpdateProject.mock.calls[2][0] as SkyDuetProject;
    expect(minusOneDraft.tracks[0].mapping.octaveShift).toBe(-1);
    expect(minusOneDraft.tracks[0].mapping.lockOctaveShift).toBe(true);
  });

  it("highlights legacy non-zero octaveShift without lockOctaveShift as manual rather than Auto", () => {
    const onUpdateProject = vi.fn().mockResolvedValue(true);
    renderStudio(
      makeContrabassAnalysis({ octaveShift: -1, chosenOctaveShift: -1 }),
      onUpdateProject,
      "zh-CN"
    );

    expect(screen.getByTestId("studio-octave-auto-btn")).toHaveAttribute(
      "aria-pressed",
      "false"
    );
    expect(screen.getByTestId("studio-octave-shift--1")).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.getByTestId("studio-octave-shift-0")).toHaveAttribute(
      "aria-pressed",
      "false"
    );
  });
});
