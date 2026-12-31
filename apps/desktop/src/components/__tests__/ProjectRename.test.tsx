import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import type {
  AppSettings,
  InstrumentProfile,
  PlaybackSnapshot,
  ProjectAnalysisResponse,
  SavedProjectMeta,
} from "../../types";
import { LibraryPage } from "../LibraryPage";
import { OverlayView } from "../OverlayView";
import { StudioPage } from "../StudioPage";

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

const SAMPLE_PROJECTS: SavedProjectMeta[] = [
  {
    id: "proj_alpha",
    title: "晨岛初遇",
    songId: "proj_alpha",
    songTitle: "晨岛初遇",
    primaryInstruments: ["piano_standard"],
    sourceType: "midi",
    durationMs: 42_000,
    trackCount: 2,
    bestKeyName: "F",
    favorite: false,
    updatedAtMs: 1_700_000_000_000,
  },
  {
    id: "proj_beta",
    title: "雨林小调",
    songId: "proj_beta",
    songTitle: "雨林小调",
    primaryInstruments: ["piano_standard"],
    sourceType: "audio",
    durationMs: 65_000,
    trackCount: 3,
    bestKeyName: "C",
    favorite: true,
    updatedAtMs: 1_700_000_100_000,
  },
];

function makeAnalysis(title: string): ProjectAnalysisResponse {
  return {
    project: {
      schemaVersion: "1.2",
      meta: {
        title,
        sourceType: "midi",
        bpm: 120,
        durationMs: 42_000,
      },
      tuning: {
        targetKey: 5,
        accidentalPolicy: "nearest_diatonic",
      },
      duetClip: {
        maxLimitMs: 60_000,
        leadBufferMs: 2_000,
        tailBufferMs: 3_000,
        startMs: 0,
        endMs: 42_000,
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
        {
          id: "track_2",
          name: "伴奏和声",
          sourceKind: "pitched",
          role: "harmony",
          recordOrder: 2,
          isAnchorTrack: false,
          muted: false,
          mapping: {
            mode: "melody_15key",
            targetInstrumentId: "piano_standard",
            octaveShift: 0,
          },
          sourceNotes: [
            {
              timeMs: 500,
              durationMs: 500,
              midi: 64,
              velocity: 92,
            },
          ],
        },
      ],
    },
    bestKey: 5,
    bestKeyName: "F",
    bestHitRate: 0.98,
    highlights: [
      {
        rank: 1,
        startMs: 0,
        endMs: 42_000,
        totalScore: 0.95,
        densityScore: 0.9,
        chorusScore: 0.95,
        richnessScore: 0.9,
        boundaryScore: 1,
        reason: "Main section",
      },
    ],
    trimmedLeadingSilenceMs: 0,
    anchorTrackId: "track_1",
    anchorTimeMs: 0,
    mappedTracks: [
      {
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
      },
    ],
  };
}

function renderLibrary(
  onRenameProject: (projectId: string, newTitle: string) => Promise<boolean> = vi
    .fn()
    .mockResolvedValue(true)
) {
  return render(
    <I18nProvider localeMode="zh-CN">
      <LibraryPage
        projects={SAMPLE_PROJECTS}
        loading={false}
        onImportFile={vi.fn().mockResolvedValue(undefined)}
        onLoadDemo={vi.fn().mockResolvedValue(undefined)}
        onOpenStudio={vi.fn().mockResolvedValue(undefined)}
        onLaunchOverlay={vi.fn().mockResolvedValue(undefined)}
        onToggleFavorite={vi.fn().mockResolvedValue(undefined)}
        onRenameProject={onRenameProject}
        onDeleteProject={vi.fn().mockResolvedValue(undefined)}
      />
    </I18nProvider>
  );
}

function renderStudio(options?: {
  activeProjectId?: string | null;
  title?: string;
  onRenameProject?: (projectId: string, newTitle: string) => Promise<boolean>;
}) {
  const activeProjectId =
    options && "activeProjectId" in options
      ? options.activeProjectId
      : "proj_alpha";
  const title = options?.title ?? "晨岛初遇";
  const onRenameProject =
    options?.onRenameProject ?? vi.fn().mockResolvedValue(true);

  return {
    onRenameProject,
    ...render(
      <I18nProvider localeMode="zh-CN">
        <StudioPage
          analysis={makeAnalysis(title)}
          activeProjectId={activeProjectId}
          instruments={[SAMPLE_PIANO]}
          customInstrumentIcons={{}}
          sampledIds={new Set()}
          drumProfiles={{}}
          onUpdateProject={vi.fn().mockResolvedValue(true)}
          onRenameProject={onRenameProject}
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
    ),
  };
}

describe("Project Rename UI (GitHub Issue #28)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe("LibraryPage inline card rename", () => {
    it("submits trimmed title on Enter and closes editor after backend confirms", async () => {
      const onRenameProject = vi.fn().mockResolvedValue(true);
      renderLibrary(onRenameProject);

      fireEvent.click(screen.getByTestId("library-rename-btn-proj_alpha"));

      const input = screen.getByTestId("library-rename-input-proj_alpha");
      expect(input).toHaveValue("晨岛初遇");
      expect(input).toHaveAttribute("maxLength", "120");

      fireEvent.change(input, { target: { value: "  云野重逢  " } });
      fireEvent.keyDown(input, { key: "Enter" });

      await waitFor(() => {
        expect(onRenameProject).toHaveBeenCalledTimes(1);
        expect(onRenameProject).toHaveBeenCalledWith("proj_alpha", "云野重逢");
        expect(
          screen.queryByTestId("library-rename-input-proj_alpha")
        ).not.toBeInTheDocument();
      });
    });

    it("rejects blank or whitespace-only title without invoking onRenameProject", () => {
      const onRenameProject = vi.fn().mockResolvedValue(true);
      renderLibrary(onRenameProject);

      fireEvent.click(screen.getByTestId("library-rename-btn-proj_alpha"));
      const input = screen.getByTestId("library-rename-input-proj_alpha");
      fireEvent.change(input, { target: { value: "   \t  " } });
      fireEvent.click(screen.getByTestId("library-rename-save-proj_alpha"));

      expect(onRenameProject).not.toHaveBeenCalled();
      expect(
        screen.getByTestId("library-rename-error-proj_alpha")
      ).toHaveTextContent("曲目名称不能为空");
      expect(input).toBeInTheDocument();

      // Typing clears validation error
      fireEvent.change(input, { target: { value: "有效名称" } });
      expect(
        screen.queryByTestId("library-rename-error-proj_alpha")
      ).not.toBeInTheDocument();
    });

    it("short-circuits unchanged title without firing IPC", () => {
      const onRenameProject = vi.fn().mockResolvedValue(true);
      renderLibrary(onRenameProject);

      fireEvent.click(screen.getByTestId("library-rename-btn-proj_alpha"));
      const input = screen.getByTestId("library-rename-input-proj_alpha");
      fireEvent.change(input, { target: { value: "  晨岛初遇  " } });
      fireEvent.keyDown(input, { key: "Enter" });

      expect(onRenameProject).not.toHaveBeenCalled();
      expect(
        screen.queryByTestId("library-rename-input-proj_alpha")
      ).not.toBeInTheDocument();
    });

    it("ignores IME composing Escape/Enter and cancels cleanly on normal Escape", () => {
      const onRenameProject = vi.fn().mockResolvedValue(true);
      renderLibrary(onRenameProject);

      fireEvent.click(screen.getByTestId("library-rename-btn-proj_alpha"));
      const input = screen.getByTestId("library-rename-input-proj_alpha");
      fireEvent.change(input, { target: { value: "半成品" } });

      // IME composing Enter (keyCode 229) must NOT submit
      fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
      expect(onRenameProject).not.toHaveBeenCalled();
      expect(input).toBeInTheDocument();

      // IME composing Escape (isComposing: true) must NOT cancel
      const composingEsc = new KeyboardEvent("keydown", {
        key: "Escape",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        input.dispatchEvent(composingEsc);
      });
      expect(composingEsc.defaultPrevented).toBe(false);
      expect(input).toBeInTheDocument();

      // Normal Escape cancels cleanly without invoking IPC
      const normalEsc = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        input.dispatchEvent(normalEsc);
      });
      expect(normalEsc.defaultPrevented).toBe(true);
      expect(onRenameProject).not.toHaveBeenCalled();
      expect(
        screen.queryByTestId("library-rename-input-proj_alpha")
      ).not.toBeInTheDocument();
    });

    it("releases saving lock on failure so user can retry or cancel", async () => {
      let resolveFirst!: (ok: boolean) => void;
      const onRenameProject = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              resolveFirst = resolve;
            })
        )
        .mockResolvedValueOnce(true);

      renderLibrary(onRenameProject);

      fireEvent.click(screen.getByTestId("library-rename-btn-proj_alpha"));
      const input = screen.getByTestId("library-rename-input-proj_alpha");
      fireEvent.change(input, { target: { value: "第一次尝试" } });
      fireEvent.click(screen.getByTestId("library-rename-save-proj_alpha"));

      // Controls are disabled while in-flight
      expect(input).toBeDisabled();
      expect(
        screen.getByTestId("library-rename-save-proj_alpha")
      ).toBeDisabled();
      expect(
        screen.getByTestId("library-rename-cancel-proj_alpha")
      ).toBeDisabled();

      // Backend reports failure (returns false) -> editor stays open and controls unlock
      act(() => {
        resolveFirst(false);
      });
      await waitFor(() => {
        expect(input).not.toBeDisabled();
        expect(
          screen.getByTestId("library-rename-save-proj_alpha")
        ).not.toBeDisabled();
        expect(
          screen.getByTestId("library-rename-cancel-proj_alpha")
        ).not.toBeDisabled();
      });

      // Retry succeeds and closes editor
      fireEvent.change(input, { target: { value: "重试成功" } });
      fireEvent.click(screen.getByTestId("library-rename-save-proj_alpha"));

      await waitFor(() => {
        expect(onRenameProject).toHaveBeenLastCalledWith(
          "proj_alpha",
          "重试成功"
        );
        expect(
          screen.queryByTestId("library-rename-input-proj_alpha")
        ).not.toBeInTheDocument();
      });
    });

    it("recovers cleanly if onRenameProject rejects unexpectedly", async () => {
      const onRenameProject = vi
        .fn()
        .mockRejectedValueOnce(new Error("IPC_TIMEOUT"));
      renderLibrary(onRenameProject);

      fireEvent.click(screen.getByTestId("library-rename-btn-proj_alpha"));
      const input = screen.getByTestId("library-rename-input-proj_alpha");
      fireEvent.change(input, { target: { value: "超时测试" } });
      fireEvent.click(screen.getByTestId("library-rename-save-proj_alpha"));

      await waitFor(() => {
        expect(onRenameProject).toHaveBeenCalledTimes(1);
        expect(input).not.toBeDisabled();
      });

      // User can cancel cleanly after error
      fireEvent.click(screen.getByTestId("library-rename-cancel-proj_alpha"));
      expect(
        screen.queryByTestId("library-rename-input-proj_alpha")
      ).not.toBeInTheDocument();
    });

    it("clears inline rename state when the edited project is filtered out", () => {
      const onRenameProject = vi.fn().mockResolvedValue(true);
      renderLibrary(onRenameProject);

      fireEvent.click(screen.getByTestId("library-rename-btn-proj_alpha"));
      expect(
        screen.getByTestId("library-rename-input-proj_alpha")
      ).toBeInTheDocument();

      // Filter search so proj_alpha is no longer visible
      const searchInput = screen.getByPlaceholderText(/搜索曲名/);
      fireEvent.change(searchInput, { target: { value: "雨林" } });
      expect(
        screen.queryByTestId("library-rename-input-proj_alpha")
      ).not.toBeInTheDocument();

      // Clear search -> proj_alpha returns in non-editing state
      fireEvent.change(searchInput, { target: { value: "" } });
      expect(
        screen.queryByTestId("library-rename-input-proj_alpha")
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId("library-card-title-proj_alpha")
      ).toHaveTextContent("晨岛初遇");
    });
  });

  describe("StudioPage header inline rename", () => {
    it("hides rename button when activeProjectId is null and renames cleanly when present", async () => {
      const { unmount } = renderStudio({ activeProjectId: null });
      expect(screen.queryByTestId("studio-rename-btn")).not.toBeInTheDocument();
      unmount();

      const onRenameProject = vi.fn().mockResolvedValue(true);
      renderStudio({ activeProjectId: "proj_alpha", onRenameProject });

      expect(screen.getByTestId("studio-project-title")).toHaveTextContent(
        "晨岛初遇"
      );
      fireEvent.click(screen.getByTestId("studio-rename-btn"));

      const input = screen.getByTestId("studio-rename-input");
      expect(input).toHaveValue("晨岛初遇");
      expect(input).toHaveAttribute("maxLength", "120");

      fireEvent.change(input, { target: { value: "  霞谷二重奏  " } });
      fireEvent.click(screen.getByTestId("studio-rename-save"));

      await waitFor(() => {
        expect(onRenameProject).toHaveBeenCalledTimes(1);
        expect(onRenameProject).toHaveBeenCalledWith(
          "proj_alpha",
          "霞谷二重奏"
        );
        expect(
          screen.queryByTestId("studio-rename-input")
        ).not.toBeInTheDocument();
      });
    });

    it("rejects blank title in Studio header without calling onRenameProject", () => {
      const onRenameProject = vi.fn().mockResolvedValue(true);
      renderStudio({ activeProjectId: "proj_alpha", onRenameProject });

      fireEvent.click(screen.getByTestId("studio-rename-btn"));
      const input = screen.getByTestId("studio-rename-input");
      fireEvent.change(input, { target: { value: "    " } });
      fireEvent.keyDown(input, { key: "Enter" });

      expect(onRenameProject).not.toHaveBeenCalled();
      expect(screen.getByTestId("studio-rename-error")).toHaveTextContent(
        "曲目名称不能为空"
      );
      expect(input).toBeInTheDocument();
    });

    it("cancels on Escape while respecting IME composition guard", () => {
      const onRenameProject = vi.fn().mockResolvedValue(true);
      renderStudio({ activeProjectId: "proj_alpha", onRenameProject });

      fireEvent.click(screen.getByTestId("studio-rename-btn"));
      const input = screen.getByTestId("studio-rename-input");
      fireEvent.change(input, { target: { value: "临时标题" } });

      // IME composing Escape must be ignored
      const composingEsc = new KeyboardEvent("keydown", {
        key: "Escape",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        input.dispatchEvent(composingEsc);
      });
      expect(composingEsc.defaultPrevented).toBe(false);
      expect(input).toBeInTheDocument();

      // Normal Escape closes inline editor
      const normalEsc = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        input.dispatchEvent(normalEsc);
      });
      expect(normalEsc.defaultPrevented).toBe(true);
      expect(onRenameProject).not.toHaveBeenCalled();
      expect(
        screen.queryByTestId("studio-rename-input")
      ).not.toBeInTheDocument();
    });

    it("short-circuits unchanged title and recovers cleanly on rename failure in Studio header", async () => {
      const onRenameProject = vi
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      renderStudio({ activeProjectId: "proj_alpha", onRenameProject });

      // Unchanged title short-circuits without IPC
      fireEvent.click(screen.getByTestId("studio-rename-btn"));
      const firstInput = screen.getByTestId("studio-rename-input");
      fireEvent.change(firstInput, { target: { value: "  晨岛初遇  " } });
      fireEvent.keyDown(firstInput, { key: "Enter" });
      expect(onRenameProject).not.toHaveBeenCalled();
      expect(
        screen.queryByTestId("studio-rename-input")
      ).not.toBeInTheDocument();

      // Failed rename keeps editor open and releases lock for retry
      fireEvent.click(screen.getByTestId("studio-rename-btn"));
      const retryInput = screen.getByTestId("studio-rename-input");
      fireEvent.change(retryInput, { target: { value: "失败测试" } });
      fireEvent.click(screen.getByTestId("studio-rename-save"));

      await waitFor(() => {
        expect(onRenameProject).toHaveBeenCalledTimes(1);
        expect(retryInput).not.toBeDisabled();
        expect(screen.getByTestId("studio-rename-save")).not.toBeDisabled();
      });

      // Retry succeeds and closes editor
      fireEvent.change(retryInput, { target: { value: "二次成功" } });
      fireEvent.keyDown(retryInput, { key: "Enter" });
      await waitFor(() => {
        expect(onRenameProject).toHaveBeenLastCalledWith(
          "proj_alpha",
          "二次成功"
        );
        expect(
          screen.queryByTestId("studio-rename-input")
        ).not.toBeInTheDocument();
      });
    });

    it("resets inline editing state when activeProjectId switches", () => {
      const onRenameProject = vi.fn().mockResolvedValue(true);
      const { rerender } = render(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            analysis={makeAnalysis("晨岛初遇")}
            activeProjectId="proj_alpha"
            instruments={[SAMPLE_PIANO]}
            customInstrumentIcons={{}}
            sampledIds={new Set()}
            drumProfiles={{}}
            onUpdateProject={vi.fn().mockResolvedValue(true)}
            onRenameProject={onRenameProject}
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

      // Open editor and type draft text
      fireEvent.click(screen.getByTestId("studio-rename-btn"));
      const input = screen.getByTestId("studio-rename-input");
      fireEvent.change(input, { target: { value: "未保存草稿" } });
      expect(input).toBeInTheDocument();

      // Switch to another project -> inline editor must reset cleanly
      rerender(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            analysis={makeAnalysis("雨林小调")}
            activeProjectId="proj_beta"
            instruments={[SAMPLE_PIANO]}
            customInstrumentIcons={{}}
            sampledIds={new Set()}
            drumProfiles={{}}
            onUpdateProject={vi.fn().mockResolvedValue(true)}
            onRenameProject={onRenameProject}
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
        screen.queryByTestId("studio-rename-input")
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("studio-project-title")).toHaveTextContent(
        "雨林小调"
      );
      expect(onRenameProject).not.toHaveBeenCalled();
    });

    it("ignores stale in-flight rename resolution after switching to another project", async () => {
      let resolveFirst!: (ok: boolean) => void;
      const onRenameProject = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              resolveFirst = resolve;
            })
        );

      const { rerender } = render(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            analysis={makeAnalysis("晨岛初遇")}
            activeProjectId="proj_alpha"
            instruments={[SAMPLE_PIANO]}
            customInstrumentIcons={{}}
            sampledIds={new Set()}
            drumProfiles={{}}
            onUpdateProject={vi.fn().mockResolvedValue(true)}
            onRenameProject={onRenameProject}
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

      // Start renaming proj_alpha (stays in-flight)
      fireEvent.click(screen.getByTestId("studio-rename-btn"));
      const firstInput = screen.getByTestId("studio-rename-input");
      fireEvent.change(firstInput, { target: { value: "晨岛新版" } });
      fireEvent.click(screen.getByTestId("studio-rename-save"));
      expect(onRenameProject).toHaveBeenCalledWith("proj_alpha", "晨岛新版");

      // Switch to proj_beta while proj_alpha's IPC is still pending
      rerender(
        <I18nProvider localeMode="zh-CN">
          <StudioPage
            analysis={makeAnalysis("雨林小调")}
            activeProjectId="proj_beta"
            instruments={[SAMPLE_PIANO]}
            customInstrumentIcons={{}}
            sampledIds={new Set()}
            drumProfiles={{}}
            onUpdateProject={vi.fn().mockResolvedValue(true)}
            onRenameProject={onRenameProject}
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

      // Open proj_beta's inline rename editor
      fireEvent.click(screen.getByTestId("studio-rename-btn"));
      const betaInput = screen.getByTestId("studio-rename-input");
      fireEvent.change(betaInput, { target: { value: "雨林协奏" } });

      // Now stale proj_alpha promise resolves -> must NOT close or mutate proj_beta's editor
      act(() => {
        resolveFirst(true);
      });
      await waitFor(() => {
        expect(screen.getByTestId("studio-rename-input")).toHaveValue(
          "雨林协奏"
        );
      });
      expect(screen.getByTestId("studio-rename-input")).not.toBeDisabled();
    });
  });

  describe("OverlayView recordedIds persistence across rename", () => {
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

    const IDLE_SNAPSHOT: PlaybackSnapshot = {
      state: "idle",
      trackName: "",
      instrumentName: "",
      currentMs: 0,
      totalMs: 0,
      speed: 1.0,
      activeKeys: [],
      statusMessage: "",
    };

    it("preserves recordedIds when active project is renamed and resets when switching to another project", async () => {
      const onStartTrack = vi.fn().mockResolvedValue(undefined);
      const initialAnalysis = makeAnalysis("晨岛初遇");

      const { rerender } = render(
        <I18nProvider localeMode="zh-CN">
          <OverlayView
            analysis={initialAnalysis}
            activeProjectId="proj_alpha"
            instruments={[SAMPLE_PIANO]}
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
            onStartTrack={onStartTrack}
            onTogglePause={vi.fn().mockResolvedValue(undefined)}
            onEmergencyStop={vi.fn().mockResolvedValue(undefined)}
            onChangeOffset={vi.fn().mockResolvedValue(undefined)}
          />
        </I18nProvider>
      );

      // Start anchor track -> marks track as recorded ("已录 ✓")
      fireEvent.click(screen.getByRole("button", { name: "开始演奏 (F9)" }));
      await waitFor(() => {
        expect(onStartTrack).toHaveBeenCalledTimes(1);
        expect(screen.getByText("已录 ✓")).toBeInTheDocument();
      });

      // Rename the same project -> recordedIds must remain intact
      const renamedAnalysis = makeAnalysis("星光重逢");
      rerender(
        <I18nProvider localeMode="zh-CN">
          <OverlayView
            analysis={renamedAnalysis}
            activeProjectId="proj_alpha"
            instruments={[SAMPLE_PIANO]}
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
            onStartTrack={onStartTrack}
            onTogglePause={vi.fn().mockResolvedValue(undefined)}
            onEmergencyStop={vi.fn().mockResolvedValue(undefined)}
            onChangeOffset={vi.fn().mockResolvedValue(undefined)}
          />
        </I18nProvider>
      );

      expect(screen.getByText("星光重逢")).toBeInTheDocument();
      expect(screen.getByText("已录 ✓")).toBeInTheDocument();

      // Switch to a different project -> recordedIds must reset
      const otherAnalysis = makeAnalysis("雨林小调");
      otherAnalysis.project.meta.durationMs = 58_000;
      rerender(
        <I18nProvider localeMode="zh-CN">
          <OverlayView
            analysis={otherAnalysis}
            activeProjectId="proj_beta"
            instruments={[SAMPLE_PIANO]}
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
            onStartTrack={onStartTrack}
            onTogglePause={vi.fn().mockResolvedValue(undefined)}
            onEmergencyStop={vi.fn().mockResolvedValue(undefined)}
            onChangeOffset={vi.fn().mockResolvedValue(undefined)}
          />
        </I18nProvider>
      );

      expect(screen.getByText("雨林小调")).toBeInTheDocument();
      expect(screen.queryByText("已录 ✓")).not.toBeInTheDocument();
    });
  });
});
