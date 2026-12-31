import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import {
  getSiblingArrangements,
  groupProjectsBySong,
  resolveActiveSongId,
} from "../../lib/songLibrary";
import type { SavedProjectMeta } from "../../types";
import { LibraryPage } from "../LibraryPage";
import { OverlayView } from "../OverlayView";
import { StudioPage } from "../StudioPage";
import {
  SAMPLE_DRUM,
  SAMPLE_HARP,
  SAMPLE_PIANO,
  makeMockAnalysis,
  makeMockIdleSnapshot,
  makeMockProject,
  makeMockSettings,
} from "./testFixtures";

const INSTRUMENTS = [SAMPLE_PIANO, SAMPLE_HARP, SAMPLE_DRUM];

function makeMeta(
  overrides: Partial<SavedProjectMeta> & { id: string; title: string }
): SavedProjectMeta {
  return {
    songId: overrides.songId ?? overrides.id,
    songTitle: overrides.songTitle ?? overrides.title,
    primaryInstruments: overrides.primaryInstruments ?? ["piano_standard"],
    sourceType: "midi",
    durationMs: 120_000,
    trackCount: 2,
    bestKeyName: "F",
    favorite: false,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe("Song aggregation, manual grouping & version switching (GitHub Issue #77)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("groups arrangements by songId, computes song-level favorite, and resolves sibling arrangements", () => {
    const list: SavedProjectMeta[] = [
      makeMeta({
        id: "arr_1",
        title: "起风了",
        songId: "song_wind",
        songTitle: "起风了",
        arrangementLabel: "3人留影 120s",
        primaryInstruments: ["piano_standard", "harp_standard"],
        favorite: false,
        updatedAtMs: 2000,
      }),
      makeMeta({
        id: "arr_2",
        title: "起风了",
        songId: "song_wind",
        songTitle: "起风了",
        arrangementLabel: undefined,
        primaryInstruments: ["piano_standard"],
        trackCount: 1,
        favorite: true, // any version starred -> song starred
        updatedAtMs: 1000,
      }),
      makeMeta({
        id: "legacy_single",
        title: "星光",
        songId: "",
        songTitle: "",
        favorite: false,
        updatedAtMs: 3000,
      }),
    ];

    const groups = groupProjectsBySong(list);
    expect(groups).toHaveLength(2);
    // Starred song sorts first even if updatedAtMs is older
    expect(groups[0].songId).toBe("song_wind");
    expect(groups[0].favorite).toBe(true);
    expect(groups[0].arrangements.map((a) => a.id)).toEqual(["arr_1", "arr_2"]);

    // Legacy empty songId/songTitle falls back to id/title cleanly
    expect(groups[1].songId).toBe("legacy_single");
    expect(groups[1].songTitle).toBe("星光");

    expect(resolveActiveSongId(list, "arr_2", null)).toBe("song_wind");
    expect(getSiblingArrangements(list, "arr_2", null).map((a) => a.id)).toEqual(
      ["arr_1", "arr_2"]
    );
  });

  it("renders 1 aggregated card per song with dynamic localized default label, instrumentation, song favorite, manual grouping, and zero solo/duet filters", async () => {
    const projects: SavedProjectMeta[] = [
      makeMeta({
        id: "arr_duet",
        title: "起风了",
        songId: "song_wind",
        songTitle: "起风了",
        artist: "买辣椒也用券",
        arrangementLabel: "3人留影 120s",
        primaryInstruments: ["piano_standard", "harp_standard"],
        trackCount: 3,
        bestKeyName: "F",
        favorite: false,
        updatedAtMs: 5000,
      }),
      makeMeta({
        id: "arr_solo",
        title: "起风了",
        songId: "song_wind",
        songTitle: "起风了",
        arrangementLabel: undefined,
        primaryInstruments: ["drum_standard"],
        trackCount: 1,
        bestKeyName: "C",
        favorite: true,
        updatedAtMs: 4000,
      }),
      makeMeta({
        id: "proj_other",
        title: "晨岛序曲",
        songId: "proj_other",
        songTitle: "晨岛序曲",
        primaryInstruments: ["piano_standard"],
        trackCount: 2,
        bestKeyName: "G",
        favorite: false,
        updatedAtMs: 3000,
      }),
    ];

    const onOpenStudio = vi.fn().mockResolvedValue(undefined);
    const onLaunchOverlay = vi.fn().mockResolvedValue(undefined);
    const onToggleSongFavorite = vi.fn().mockResolvedValue(undefined);
    const onRenameSong = vi.fn().mockResolvedValue(true);
    const onUpdateArrangementMeta = vi.fn().mockResolvedValue(true);
    const onDeleteProject = vi.fn().mockResolvedValue(undefined);

    const { rerender } = render(
      <I18nProvider localeMode="zh-CN">
        <LibraryPage
          projects={projects}
          instruments={INSTRUMENTS}
          loading={false}
          onImportFile={vi.fn().mockResolvedValue(undefined)}
          onLoadDemo={vi.fn().mockResolvedValue(undefined)}
          onOpenStudio={onOpenStudio}
          onLaunchOverlay={onLaunchOverlay}
          onToggleFavorite={vi.fn().mockResolvedValue(undefined)}
          onToggleSongFavorite={onToggleSongFavorite}
          onRenameProject={vi.fn().mockResolvedValue(true)}
          onRenameSong={onRenameSong}
          onUpdateArrangementMeta={onUpdateArrangementMeta}
          onDeleteProject={onDeleteProject}
        />
      </I18nProvider>
    );

    // Zero solo/duet split filter tabs; counts Songs (2), not flat files (3)
    expect(screen.getByRole("button", { name: "全部 (2)" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "已收藏 (1)" })
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "留影合奏" })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "公共独奏" })
    ).not.toBeInTheDocument();

    // 1 aggregated card for song_wind with 2 version pills
    expect(
      screen.getByTestId("library-song-card-song_wind")
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("library-version-count-song_wind")
    ).toHaveTextContent("2 个版本");
    expect(
      screen.getByTestId("library-version-pill-arr_duet")
    ).toHaveTextContent("3人留影 120s");
    // Empty arrangementLabel renders dynamic localized zh-CN default label
    expect(
      screen.getByTestId("library-version-pill-arr_solo")
    ).toHaveTextContent("默认编配");
    expect(
      screen.getByTestId("library-card-instruments-arr_duet")
    ).toHaveTextContent("常规钢琴");
    expect(
      screen.getByTestId("library-card-instruments-arr_duet")
    ).toHaveTextContent("竖琴");

    // Switching pill inside song card selects arr_solo and opens arr_solo in Studio
    fireEvent.click(screen.getByTestId("library-version-pill-arr_solo"));
    expect(
      screen.getByTestId("library-card-instruments-arr_solo")
    ).toHaveTextContent("常规手鼓");
    const openButtons = screen.getAllByRole("button", { name: "进入编配台" });
    fireEvent.click(openButtons[0]);
    await waitFor(() => {
      expect(onOpenStudio).toHaveBeenCalledWith("arr_solo");
    });

    // Song-level favorite toggles entire song_wind
    fireEvent.click(screen.getByTestId("library-favorite-btn-song_wind"));
    await waitFor(() => {
      expect(onToggleSongFavorite).toHaveBeenCalledWith("song_wind");
    });

    // Manual grouping: group proj_other into song_wind with an arrangement label
    fireEvent.click(screen.getByTestId("library-arrange-meta-btn-proj_other"));
    fireEvent.change(
      screen.getByTestId("library-arrange-label-input-proj_other"),
      { target: { value: "音乐厅 60s" } }
    );
    fireEvent.change(
      screen.getByTestId("library-arrange-song-select-proj_other"),
      { target: { value: "song_wind" } }
    );
    fireEvent.click(screen.getByTestId("library-arrange-meta-save-proj_other"));
    await waitFor(() => {
      expect(onUpdateArrangementMeta).toHaveBeenCalledWith("proj_other", {
        songId: "song_wind",
        arrangementLabel: "音乐厅 60s",
      });
    });

    // Deleting a single version calls onDeleteProject with that version ID only
    fireEvent.click(screen.getByTestId("library-delete-btn-arr_solo"));
    fireEvent.click(screen.getByTestId("library-confirm-delete-btn-arr_solo"));
    await waitFor(() => {
      expect(onDeleteProject).toHaveBeenCalledWith("arr_solo");
    });

    // Switching language to en-US dynamically translates empty arrangementLabel without hardcoded Chinese
    rerender(
      <I18nProvider localeMode="en-US">
        <LibraryPage
          projects={projects}
          instruments={INSTRUMENTS}
          loading={false}
          onImportFile={vi.fn().mockResolvedValue(undefined)}
          onLoadDemo={vi.fn().mockResolvedValue(undefined)}
          onOpenStudio={onOpenStudio}
          onLaunchOverlay={onLaunchOverlay}
          onToggleFavorite={vi.fn().mockResolvedValue(undefined)}
          onToggleSongFavorite={onToggleSongFavorite}
          onRenameProject={vi.fn().mockResolvedValue(true)}
          onRenameSong={onRenameSong}
          onUpdateArrangementMeta={onUpdateArrangementMeta}
          onDeleteProject={onDeleteProject}
        />
      </I18nProvider>
    );
    expect(
      screen.getByTestId("library-version-pill-arr_solo")
    ).toHaveTextContent("Default Arrangement");
  });

  it("supports 1-click same-song arrangement switching in both StudioPage and OverlayView", async () => {
    const siblings: SavedProjectMeta[] = [
      makeMeta({
        id: "ver_1",
        title: "起风了",
        songId: "song_wind",
        songTitle: "起风了",
        arrangementLabel: "3人留影 120s",
      }),
      makeMeta({
        id: "ver_2",
        title: "起风了",
        songId: "song_wind",
        songTitle: "起风了",
        arrangementLabel: undefined,
      }),
    ];
    const analysis = makeMockAnalysis({
      project: makeMockProject({
        meta: {
          title: "起风了",
          songId: "song_wind",
          songTitle: "起风了",
          arrangementLabel: "3人留影 120s",
          sourceType: "midi",
          bpm: 120,
          durationMs: 120_000,
        },
      }),
    });

    // 1. StudioPage switcher
    const onSwitchStudio = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(
      <I18nProvider localeMode="zh-CN">
        <StudioPage
          analysis={analysis}
          activeProjectId="ver_1"
          activeSongId="song_wind"
          siblingArrangements={siblings}
          instruments={INSTRUMENTS}
          customInstrumentIcons={{}}
          sampledIds={new Set()}
          drumProfiles={{}}
          onUpdateProject={vi.fn().mockResolvedValue(true)}
          onSwitchArrangement={onSwitchStudio}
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

    expect(
      screen.getByTestId("studio-arrangement-switcher")
    ).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("studio-arrangement-select"), {
      target: { value: "ver_2" },
    });
    await waitFor(() => {
      expect(onSwitchStudio).toHaveBeenCalledWith("ver_2");
    });
    unmount();

    // 2. OverlayView switcher
    const onSwitchOverlay = vi.fn().mockResolvedValue(undefined);
    render(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={analysis}
          activeProjectId="ver_1"
          siblingArrangements={siblings}
          instruments={INSTRUMENTS}
          settings={makeMockSettings()}
          snapshot={makeMockIdleSnapshot()}
          isStandaloneWindow={false}
          enableGlobalHotkeys={false}
          onCloseOverlay={vi.fn()}
          onSwitchArrangement={onSwitchOverlay}
          onCalibrateKey={vi.fn()}
          onStartTrack={vi.fn().mockResolvedValue(undefined)}
          onTogglePause={vi.fn().mockResolvedValue(undefined)}
          onEmergencyStop={vi.fn().mockResolvedValue(undefined)}
          onChangeOffset={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>
    );

    expect(
      screen.getByTestId("overlay-arrangement-switcher")
    ).toBeInTheDocument();
    expect(screen.getByTestId("overlay-arrangement-ver_1")).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.getByTestId("overlay-arrangement-ver_2")).toHaveTextContent(
      "默认编配"
    );
    fireEvent.click(screen.getByTestId("overlay-arrangement-ver_2"));
    await waitFor(() => {
      expect(onSwitchOverlay).toHaveBeenCalledWith("ver_2");
    });
  });

  it("supports splitting multi-version arrangement into standalone song, keeps panel open on save failure, and recovers OverlayView switcher on error", async () => {
    const siblings: SavedProjectMeta[] = [
      makeMeta({
        id: "song_wind",
        title: "起风了",
        songId: "song_wind",
        songTitle: "起风了",
        arrangementLabel: "3人留影 120s",
        updatedAtMs: 5000,
      }),
      makeMeta({
        id: "arr_solo",
        title: "起风了",
        songId: "song_wind",
        songTitle: "起风了",
        arrangementLabel: "独奏版",
        updatedAtMs: 4000,
      }),
    ];

    const onUpdateArrangementMeta = vi
      .fn()
      .mockResolvedValueOnce(false) // first save fails -> panel stays open for retry
      .mockResolvedValueOnce(true); // second save succeeds -> panel closes

    const { unmount } = render(
      <I18nProvider localeMode="zh-CN">
        <LibraryPage
          projects={siblings}
          instruments={INSTRUMENTS}
          loading={false}
          onImportFile={vi.fn().mockResolvedValue(undefined)}
          onLoadDemo={vi.fn().mockResolvedValue(undefined)}
          onOpenStudio={vi.fn().mockResolvedValue(undefined)}
          onLaunchOverlay={vi.fn().mockResolvedValue(undefined)}
          onToggleFavorite={vi.fn().mockResolvedValue(undefined)}
          onRenameProject={vi.fn().mockResolvedValue(true)}
          onUpdateArrangementMeta={onUpdateArrangementMeta}
          onDeleteProject={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>
    );

    // Open organize panel on the arrangement whose id === songId ("song_wind")
    fireEvent.click(screen.getByTestId("library-arrange-meta-btn-song_wind"));
    const select = screen.getByTestId(
      "library-arrange-song-select-song_wind"
    ) as HTMLSelectElement;
    // Split option allocates a collision-free standalone songId ("song_wind_song")
    fireEvent.change(select, { target: { value: "song_wind_song" } });
    fireEvent.click(screen.getByTestId("library-arrange-meta-save-song_wind"));

    // First call returned false -> panel stays open for retry
    await waitFor(() => {
      expect(onUpdateArrangementMeta).toHaveBeenCalledTimes(1);
    });
    expect(onUpdateArrangementMeta).toHaveBeenLastCalledWith("song_wind", {
      songId: "song_wind_song",
    });
    expect(
      screen.getByTestId("library-arrange-meta-panel-song_wind")
    ).toBeInTheDocument();

    // Retry succeeds -> panel closes
    fireEvent.click(screen.getByTestId("library-arrange-meta-save-song_wind"));
    await waitFor(() => {
      expect(onUpdateArrangementMeta).toHaveBeenCalledTimes(2);
      expect(
        screen.queryByTestId("library-arrange-meta-panel-song_wind")
      ).not.toBeInTheDocument();
    });
    unmount();

    // OverlayView switcher failure shows danger banner and re-enables switcher button
    const onSwitchReject = vi
      .fn()
      .mockRejectedValueOnce(new Error("disk read failed"));
    const analysis = makeMockAnalysis({
      project: makeMockProject({
        meta: {
          title: "起风了",
          songId: "song_wind",
          songTitle: "起风了",
          sourceType: "midi",
          bpm: 120,
          durationMs: 120_000,
        },
      }),
    });

    render(
      <I18nProvider localeMode="zh-CN">
        <OverlayView
          analysis={analysis}
          activeProjectId="song_wind"
          siblingArrangements={siblings}
          instruments={INSTRUMENTS}
          settings={makeMockSettings()}
          snapshot={makeMockIdleSnapshot()}
          isStandaloneWindow={false}
          enableGlobalHotkeys={false}
          onCloseOverlay={vi.fn()}
          onSwitchArrangement={onSwitchReject}
          onCalibrateKey={vi.fn()}
          onStartTrack={vi.fn().mockResolvedValue(undefined)}
          onTogglePause={vi.fn().mockResolvedValue(undefined)}
          onEmergencyStop={vi.fn().mockResolvedValue(undefined)}
          onChangeOffset={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>
    );

    const otherBtn = screen.getByTestId("overlay-arrangement-arr_solo");
    fireEvent.click(otherBtn);

    const banner = await screen.findByTestId("overlay-banner");
    expect(banner).toHaveAttribute("data-tone", "danger");
    expect(banner).toHaveTextContent("disk read failed");
    await waitFor(() => {
      expect(otherBtn).not.toBeDisabled();
    });
  });
});
