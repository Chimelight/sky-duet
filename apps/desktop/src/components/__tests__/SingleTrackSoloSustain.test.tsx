import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditionEngine } from "../../lib/auditionEngine";
import { I18nProvider } from "../../lib/i18n";
import type {
  InstrumentProfile,
  ProjectAnalysisResponse,
  TrackMappingReport,
} from "../../types";
import { StudioPage } from "../StudioPage";
import { SAMPLE_PIANO } from "./testFixtures";

const SAMPLE_VIOLIN: InstrumentProfile = {
  id: "violin_triumph",
  nameZh: "凯旋小提琴",
  nameEn: "Triumph Violin",
  archetype: "melody_15key_sustain",
  keyCount: 15,
  baseOctave: 4,
  minMidiC: 60,
  maxMidiC: 84,
  supportsSustain: true,
  recommendedRoles: ["melody"],
  synthTimbre: "bowed_high",
  verifiedOnSteam: true,
  iconAsset: "violin_triumph.webp",
};

function makeViolinReport(): TrackMappingReport {
  return {
    trackId: "track_violin",
    trackName: "小提琴主旋律",
    instrumentId: "violin_triumph",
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
        durationMs: 900,
        keyIndex: 0,
        sourceMidi: 60,
        wasFolded: false,
        wasAccidental: false,
        velocity: 100,
      },
      {
        timeMs: 1000,
        durationMs: 1200,
        keyIndex: 2,
        sourceMidi: 64,
        wasFolded: false,
        wasAccidental: false,
        velocity: 96,
      },
    ],
  };
}

function makeFakePianoMixdown(): TrackMappingReport {
  return {
    trackId: "solo_mixdown",
    trackName: "Solo Mixdown",
    instrumentId: "piano_standard",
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
        durationMs: 40,
        keyIndex: 0,
        sourceMidi: 60,
        wasFolded: false,
        wasAccidental: false,
        velocity: 100,
      },
      {
        timeMs: 1000,
        durationMs: 40,
        keyIndex: 2,
        sourceMidi: 64,
        wasFolded: false,
        wasAccidental: false,
        velocity: 96,
      },
    ],
  };
}

function makeSingleTrackViolinSoloAnalysis(
  includeStaleMixdown = false
): ProjectAnalysisResponse {
  const violinReport = makeViolinReport();
  return {
    project: {
      schemaVersion: "1.1",
      meta: {
        title: "独奏小提琴长音测试",
        sourceType: "midi",
        bpm: 120,
        durationMs: 3000,
      },
      tuning: {
        targetKey: 0,
        accidentalPolicy: "nearest_diatonic",
      },
      duetClip: {
        maxLimitMs: 120_000,
        leadBufferMs: 2_000,
        tailBufferMs: 3_000,
        startMs: 0,
        endMs: 3000,
        sceneMode: "full_song",
      },
      tracks: [
        {
          id: "track_violin",
          name: "小提琴主旋律",
          sourceKind: "pitched",
          role: "melody",
          recordOrder: 1,
          isAnchorTrack: true,
          muted: false,
          mapping: {
            mode: "melody_15key",
            targetInstrumentId: "violin_triumph",
            octaveShift: 0,
          },
          sourceNotes: [
            { timeMs: 0, durationMs: 900, midi: 60, velocity: 100 },
            { timeMs: 1000, durationMs: 1200, midi: 64, velocity: 96 },
          ],
        },
      ],
    },
    bestKey: 0,
    bestKeyName: "C",
    bestHitRate: 1.0,
    highlights: [],
    trimmedLeadingSilenceMs: 0,
    anchorTrackId: "track_violin",
    anchorTimeMs: 0,
    mappedTracks: [violinReport],
    soloMixdownReport: includeStaleMixdown ? makeFakePianoMixdown() : undefined,
  };
}

function renderStudio(
  analysis: ProjectAnalysisResponse,
  locale: "zh-CN" | "en-US" = "zh-CN"
) {
  return render(
    <I18nProvider localeMode={locale}>
      <StudioPage
        analysis={analysis}
        activeProjectId="proj_violin_solo"
        instruments={[SAMPLE_PIANO, SAMPLE_VIOLIN]}
        customInstrumentIcons={{}}
        sampledIds={new Set()}
        drumProfiles={{}}
        onUpdateProject={vi.fn().mockResolvedValue(true)}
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

describe("Single-track sustain solo audition in Studio (GitHub Issue #90)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("loads single-track violin solo directly with full sustain durationMs and shows single-track banner", () => {
    const loadSpy = vi.spyOn(auditionEngine, "load").mockImplementation(() => {});
    const mixSpy = vi
      .spyOn(auditionEngine, "setTrackMix")
      .mockImplementation(() => {});

    renderStudio(makeSingleTrackViolinSoloAnalysis(false), "zh-CN");

    expect(loadSpy).toHaveBeenCalledTimes(1);
    const loaded = loadSpy.mock.calls[0][0];
    expect(loaded.tracks).toHaveLength(1);
    expect(loaded.tracks[0].id).toBe("track_violin");
    expect(loaded.tracks[0].instrumentId).toBe("violin_triumph");
    expect(loaded.tracks[0].instrument?.supportsSustain).toBe(true);
    expect(loaded.tracks[0].muted).toBe(false);
    expect(loaded.tracks[0].events.map((e) => e.durationMs)).toEqual([900, 1200]);

    expect(mixSpy).toHaveBeenCalled();
    const lastMix = mixSpy.mock.calls[mixSpy.mock.calls.length - 1][0];
    expect(lastMix.solo_mixdown).toBeUndefined();
    expect(lastMix.track_violin).toEqual({ muted: false, solo: false });

    const banner = screen.getByTestId("studio-solo-banner");
    expect(banner).toHaveTextContent("凯旋小提琴");
    expect(banner).toHaveTextContent("2 音符");
    expect(banner).not.toHaveTextContent("全轨合轴");
  });

  it("defensively ignores a stale piano soloMixdownReport on a 1-track solo project in both zh-CN and en-US", () => {
    const loadSpy = vi.spyOn(auditionEngine, "load").mockImplementation(() => {});
    const mixSpy = vi
      .spyOn(auditionEngine, "setTrackMix")
      .mockImplementation(() => {});

    renderStudio(makeSingleTrackViolinSoloAnalysis(true), "en-US");

    expect(loadSpy).toHaveBeenCalledTimes(1);
    const loaded = loadSpy.mock.calls[0][0];
    expect(loaded.tracks.map((t) => t.id)).toEqual(["track_violin"]);
    expect(loaded.tracks[0].instrumentId).toBe("violin_triumph");
    expect(loaded.tracks[0].muted).toBe(false);
    expect(loaded.tracks[0].events.map((e) => e.durationMs)).toEqual([900, 1200]);

    const lastMix = mixSpy.mock.calls[mixSpy.mock.calls.length - 1][0];
    expect(lastMix.solo_mixdown).toBeUndefined();
    expect(lastMix.track_violin).toEqual({ muted: false, solo: false });

    const banner = screen.getByTestId("studio-solo-banner");
    expect(banner).toHaveTextContent("Triumph Violin");
    expect(banner).toHaveTextContent("2 notes total");
    expect(banner).not.toHaveTextContent("Full-Track Mixdown");
  });

  it("keeps multi-track solo mixdown audition and banner intact when tracks.length > 1", () => {
    const loadSpy = vi.spyOn(auditionEngine, "load").mockImplementation(() => {});
    const mixSpy = vi
      .spyOn(auditionEngine, "setTrackMix")
      .mockImplementation(() => {});

    const base = makeSingleTrackViolinSoloAnalysis(true);
    const secondTrack = {
      ...base.project.tracks[0],
      id: "track_piano",
      name: "钢琴伴奏",
      isAnchorTrack: false,
      recordOrder: 2,
      mapping: {
        mode: "melody_15key" as const,
        targetInstrumentId: "piano_standard",
        octaveShift: 0,
      },
    };
    const multiAnalysis: ProjectAnalysisResponse = {
      ...base,
      project: {
        ...base.project,
        tracks: [...base.project.tracks, secondTrack],
      },
      mappedTracks: [
        ...base.mappedTracks,
        {
          ...makeFakePianoMixdown(),
          trackId: "track_piano",
          trackName: "钢琴伴奏",
        },
      ],
    };

    renderStudio(multiAnalysis, "zh-CN");

    expect(loadSpy).toHaveBeenCalledTimes(1);
    const loaded = loadSpy.mock.calls[0][0];
    expect(loaded.tracks.map((t) => t.id)).toEqual([
      "solo_mixdown",
      "track_violin",
      "track_piano",
    ]);
    expect(loaded.tracks[0].muted).toBe(false);
    expect(loaded.tracks[1].muted).toBe(true);

    const lastMix = mixSpy.mock.calls[mixSpy.mock.calls.length - 1][0];
    expect(lastMix.solo_mixdown).toEqual({ muted: false, solo: false });
    expect(lastMix.track_violin).toEqual({ muted: true, solo: false });

    const banner = screen.getByTestId("studio-solo-banner");
    expect(banner).toHaveTextContent("全轨合轴独奏");
  });
});
