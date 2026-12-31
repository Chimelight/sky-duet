import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import {
  fitClipRangeForWindow,
  getEffectiveSceneMode,
  type SkyDuetProject,
  type Track,
} from "../../types";
import { StudioPage } from "../StudioPage";
import {
  SAMPLE_HARP,
  SAMPLE_PIANO,
  makeMockAnalysis,
  makeMockProject,
  makeMockTrackReport,
} from "./testFixtures";

vi.mock("../../lib/auditionEngine", () => ({
  auditionEngine: {
    subscribe: vi.fn(() => () => {}),
    load: vi.fn(),
    setTrackMix: vi.fn(),
    setSpeed: vi.fn(),
    play: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn(),
    stop: vi.fn(),
    seek: vi.fn(),
  },
}));

function makeTrack(
  id: string,
  name: string,
  recordOrder: number,
  isAnchorTrack = false,
  muted = false
): Track {
  return {
    id,
    name,
    sourceKind: "pitched",
    role: recordOrder === 1 ? "melody" : "harmony",
    recordOrder,
    isAnchorTrack,
    muted,
    mapping: {
      mode: "melody_15key",
      targetInstrumentId: recordOrder === 1 ? "piano_standard" : "harp",
      octaveShift: 0,
      lockOctaveShift: false,
    },
    sourceNotes: [{ timeMs: 0, durationMs: 500, midi: 60, velocity: 96 }],
  };
}

function renderStudio(
  project: SkyDuetProject,
  onUpdateProject: (next: SkyDuetProject) => Promise<boolean>,
  localeMode: "zh-CN" | "en-US" = "zh-CN"
) {
  const analysis = makeMockAnalysis({
    project,
    mappedTracks: project.tracks.map((tr) =>
      makeMockTrackReport({
        trackId: tr.id,
        trackName: tr.name,
        instrumentId: tr.mapping.targetInstrumentId,
      })
    ),
  });
  return render(
    <I18nProvider localeMode={localeMode}>
      <StudioPage
        analysis={analysis}
        activeProjectId="proj_dual_scene"
        instruments={[SAMPLE_PIANO, SAMPLE_HARP]}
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
        onSaveDrumProfile={vi.fn().mockResolvedValue(undefined)}
        onOpenOverlay={vi.fn()}
      />
    </I18nProvider>
  );
}

describe("Dual-scene Shared Memory / Harmony Hall clip & >3-track guidance (Issue #76)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("preserves 120s Shared Memory and 60s Harmony Hall slots across switches without overwriting", () => {
    let latestProject: SkyDuetProject | null = null;
    const onUpdateProject = vi.fn((next: SkyDuetProject) => {
      latestProject = next;
      return Promise.resolve(true);
    });

    const initial = makeMockProject({
      schemaVersion: "1.2",
      playMode: "duet",
      meta: {
        title: "长曲双场景测试",
        sourceType: "midi",
        bpm: 120,
        durationMs: 180_000,
      },
      duetClip: {
        maxLimitMs: 120_000,
        leadBufferMs: 2_000,
        tailBufferMs: 3_000,
        startMs: 12_000,
        endMs: 127_000,
        sceneMode: "shared_memory",
        sharedMemoryClip: { startMs: 12_000, endMs: 127_000 },
        harmonyHallClip: { startMs: 65_000, endMs: 120_000 },
      },
      tracks: [makeTrack("t1", "主旋律", 1, true), makeTrack("t2", "伴奏", 2)],
    });

    const { rerender } = renderStudio(initial, onUpdateProject);
    expect(screen.getByTestId("studio-scene-shared_memory")).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    // 1. Switch 120s -> 60s Harmony Hall: saves 120s slot and restores 60s slot verbatim
    fireEvent.click(screen.getByTestId("studio-scene-harmony_hall"));
    expect(onUpdateProject).toHaveBeenCalledTimes(1);
    expect(latestProject!.duetClip.sceneMode).toBe("harmony_hall");
    expect(latestProject!.duetClip.maxLimitMs).toBe(60_000);
    expect(latestProject!.duetClip.startMs).toBe(65_000);
    expect(latestProject!.duetClip.endMs).toBe(120_000);
    expect(latestProject!.duetClip.sharedMemoryClip).toEqual({
      startMs: 12_000,
      endMs: 127_000,
    });

    // Re-render with updated Harmony Hall project, then switch back to 120s Shared Memory
    const hhProject = latestProject!;
    rerender(
      <I18nProvider localeMode="zh-CN">
        <StudioPage
          analysis={makeMockAnalysis({
            project: hhProject,
            mappedTracks: hhProject.tracks.map((tr) =>
              makeMockTrackReport({ trackId: tr.id, trackName: tr.name })
            ),
          })}
          activeProjectId="proj_dual_scene"
          instruments={[SAMPLE_PIANO, SAMPLE_HARP]}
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
          onSaveDrumProfile={vi.fn().mockResolvedValue(undefined)}
          onOpenOverlay={vi.fn()}
        />
      </I18nProvider>
    );

    fireEvent.click(screen.getByTestId("studio-scene-shared_memory"));
    expect(latestProject!.duetClip.sceneMode).toBe("shared_memory");
    expect(latestProject!.duetClip.maxLimitMs).toBe(120_000);
    expect(latestProject!.duetClip.startMs).toBe(12_000);
    expect(latestProject!.duetClip.endMs).toBe(127_000);
    expect(latestProject!.duetClip.harmonyHallClip).toEqual({
      startMs: 65_000,
      endMs: 120_000,
    });
  });

  it("shifts startMs backward when expanding clip window near song tail and preserves legacy v1.1 semantics", () => {
    // Near song tail (150s on 180s song) expanding to 115s window -> shifts startMs left to 65s
    expect(fitClipRangeForWindow(150_000, 180_000, 115_000)).toEqual({
      startMs: 65_000,
      endMs: 180_000,
    });
    // Short song fits full duration without negative start
    expect(fitClipRangeForWindow(10_000, 45_000, 115_000)).toEqual({
      startMs: 0,
      endMs: 45_000,
    });

    // Legacy v1.1 Solo without sceneMode -> derives full_song
    const legacySolo = makeMockProject({
      schemaVersion: "1.1",
      playMode: "solo",
      duetClip: {
        maxLimitMs: 60_000,
        leadBufferMs: 2_000,
        tailBufferMs: 3_000,
        startMs: 0,
        endMs: 55_000,
      },
    });
    expect(getEffectiveSceneMode(legacySolo)).toBe("full_song");

    // Legacy v1.1 Duet without sceneMode -> derives custom preserving 60s
    const legacyDuet = makeMockProject({
      schemaVersion: "1.1",
      playMode: "duet",
      duetClip: {
        maxLimitMs: 60_000,
        leadBufferMs: 2_000,
        tailBufferMs: 3_000,
        startMs: 20_000,
        endMs: 75_000,
      },
    });
    expect(getEffectiveSceneMode(legacyDuet)).toBe("custom");
    renderStudio(legacyDuet, vi.fn().mockResolvedValue(true));
    expect(screen.getByTestId("studio-clip-scene-badge")).toHaveTextContent(
      "自定义 60s"
    );
  });

  it("shows non-blocking >3 active track warning in Shared Memory scenes and quick-mutes extra tracks without deleting", () => {
    let latestProject: SkyDuetProject | null = null;
    const onUpdateProject = vi.fn((next: SkyDuetProject) => {
      latestProject = next;
      return Promise.resolve(true);
    });

    const fiveTrackProj = makeMockProject({
      schemaVersion: "1.2",
      playMode: "duet",
      duetClip: {
        maxLimitMs: 120_000,
        leadBufferMs: 2_000,
        tailBufferMs: 3_000,
        startMs: 0,
        endMs: 30_000,
        sceneMode: "shared_memory",
      },
      tracks: [
        makeTrack("t1", "主旋律", 1, true, false),
        makeTrack("t2", "和声1", 2, false, false),
        makeTrack("t3", "低音", 3, false, false),
        makeTrack("t4", "副旋律", 4, false, false),
        makeTrack("t5", "打击乐", 5, false, false),
      ],
    });

    const { unmount } = renderStudio(fiveTrackProj, onUpdateProject, "zh-CN");
    const bannerZh = screen.getByTestId("studio-track-limit-banner");
    expect(bannerZh).toHaveTextContent("当前激活 5 轨");
    expect(bannerZh).toHaveTextContent("上限 3 轨");

    // Clicking quick-mute keeps first 3 active tracks (anchor + order 2 + order 3) and mutes t4/t5 without deleting
    fireEvent.click(screen.getByTestId("studio-mute-extra-tracks-btn"));
    expect(latestProject).not.toBeNull();
    expect(latestProject!.tracks).toHaveLength(5);
    expect(latestProject!.tracks.map((tr) => tr.muted)).toEqual([
      false,
      false,
      false,
      true,
      true,
    ]);
    unmount();

    // English rendering is clean and hides warning when in full_song mode
    const { unmount: unmountEn } = renderStudio(
      fiveTrackProj,
      vi.fn().mockResolvedValue(true),
      "en-US"
    );
    expect(screen.getByTestId("studio-track-limit-banner")).toHaveTextContent(
      "5 active tracks"
    );
    unmountEn();

    const fullSongFiveTrack = {
      ...fiveTrackProj,
      playMode: "solo" as const,
      duetClip: { ...fiveTrackProj.duetClip, sceneMode: "full_song" as const },
    };
    renderStudio(fullSongFiveTrack, vi.fn().mockResolvedValue(true), "zh-CN");
    expect(
      screen.queryByTestId("studio-track-limit-banner")
    ).not.toBeInTheDocument();
  });

  it("handles custom_30s, first-time Harmony Hall entry, tail expansion, and sceneMode/playMode mismatch slider edits", async () => {
    vi.useFakeTimers();
    try {
      let latestProject: SkyDuetProject | null = null;
      const onUpdateProject = vi.fn((next: SkyDuetProject) => {
        latestProject = next;
        return Promise.resolve(true);
      });

      // Start near song tail in 30s custom clip (150s..175s on 180s song) with no Harmony Hall slot yet
      const tailCustom = makeMockProject({
        schemaVersion: "1.2",
        playMode: "duet",
        meta: {
          title: "曲尾扩展测试",
          sourceType: "midi",
          bpm: 120,
          durationMs: 180_000,
        },
        duetClip: {
          maxLimitMs: 30_000,
          leadBufferMs: 2_000,
          tailBufferMs: 3_000,
          startMs: 150_000,
          endMs: 175_000,
          sceneMode: "custom",
        },
        tracks: [makeTrack("t1", "主旋律", 1, true), makeTrack("t2", "伴奏", 2)],
      });

      const { unmount } = renderStudio(tailCustom, onUpdateProject);
      expect(screen.getByTestId("studio-scene-custom_30s")).toHaveAttribute(
        "aria-pressed",
        "true"
      );

      // 1. First-time switch to Harmony Hall (60s) near tail -> shifts startMs left to 125s and leaves slot undefined for backend highlight
      fireEvent.click(screen.getByTestId("studio-scene-harmony_hall"));
      expect(latestProject!.duetClip.sceneMode).toBe("harmony_hall");
      expect(latestProject!.duetClip.maxLimitMs).toBe(60_000);
      expect(latestProject!.duetClip.startMs).toBe(125_000);
      expect(latestProject!.duetClip.endMs).toBe(180_000);
      expect(latestProject!.duetClip.harmonyHallClip).toBeUndefined();

      // 2. Click custom_30s -> switches to custom 30s cleanly
      fireEvent.click(screen.getByTestId("studio-scene-custom_30s"));
      expect(latestProject!.duetClip.sceneMode).toBe("custom");
      expect(latestProject!.duetClip.maxLimitMs).toBe(30_000);
      expect(
        latestProject!.duetClip.endMs - latestProject!.duetClip.startMs
      ).toBe(25_000);
      unmount();

      // 3. Externally edited v1.2 file with sceneMode="shared_memory" but stale playMode="solo":
      //    clip slider must STILL work because StudioPage is driven by getEffectiveSceneMode()!
      onUpdateProject.mockClear();
      latestProject = null;
      const mismatchedProj = makeMockProject({
        schemaVersion: "1.2",
        playMode: "solo",
        meta: {
          title: "外部编辑失配测试",
          sourceType: "midi",
          bpm: 120,
          durationMs: 180_000,
        },
        duetClip: {
          maxLimitMs: 120_000,
          leadBufferMs: 2_000,
          tailBufferMs: 3_000,
          startMs: 0,
          endMs: 115_000,
          sceneMode: "shared_memory",
          sharedMemoryClip: { startMs: 0, endMs: 115_000 },
        },
        tracks: [makeTrack("t1", "主旋律", 1, true), makeTrack("t2", "伴奏", 2)],
      });

      renderStudio(mismatchedProj, onUpdateProject);
      const slider = screen.getByTestId("studio-clip-start-slider");
      fireEvent.change(slider, { target: { value: "20000" } });
      await vi.advanceTimersByTimeAsync(250);

      expect(onUpdateProject).toHaveBeenCalledTimes(1);
      expect(latestProject!.duetClip.startMs).toBe(20_000);
      expect(latestProject!.duetClip.endMs).toBe(135_000);
      expect(latestProject!.duetClip.sharedMemoryClip).toEqual({
        startMs: 20_000,
        endMs: 135_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
