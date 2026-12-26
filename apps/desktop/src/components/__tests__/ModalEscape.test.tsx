import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import type {
  InstrumentProfile,
  ProjectAnalysisResponse,
} from "../../types";
import { AtlasPage } from "../AtlasPage";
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

const SAMPLE_DRUM: InstrumentProfile = {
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
  synthTimbre: "drum_kit",
  verifiedOnSteam: true,
  iconAsset: "drum_standard.webp",
};

const SAMPLE_INSTRUMENTS: InstrumentProfile[] = [SAMPLE_PIANO, SAMPLE_DRUM];

const SAMPLE_ANALYSIS: ProjectAnalysisResponse = {
  project: {
    schemaVersion: "1.0.0",
    meta: {
      title: "Esc Test Song",
      sourceType: "midi",
      bpm: 120,
      durationMs: 30_000,
    },
    playMode: "duet",
    tuning: {
      targetKey: 0,
      accidentalPolicy: "nearest_diatonic",
    },
    duetClip: {
      maxLimitMs: 60_000,
      leadBufferMs: 2_000,
      tailBufferMs: 3_000,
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
  bestKey: 0,
  bestKeyName: "C",
  bestHitRate: 1,
  highlights: [
    {
      rank: 1,
      startMs: 0,
      endMs: 30_000,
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

function getKeydownHandlers(spy: { mock: { calls: unknown[][] } }): unknown[] {
  return spy.mock.calls
    .filter(([eventName]) => eventName === "keydown")
    .map(([, handler]) => handler);
}

function expectAllKeydownHandlersRemoved(
  addSpy: { mock: { calls: unknown[][] } },
  removeSpy: { mock: { calls: unknown[][] } }
) {
  const added = getKeydownHandlers(addSpy);
  const removed = getKeydownHandlers(removeSpy);
  expect(added.length).toBeGreaterThan(0);
  expect(removed).toEqual(added);
}

function renderStudio() {
  return render(
    <I18nProvider localeMode="zh-CN">
      <StudioPage
        analysis={SAMPLE_ANALYSIS}
        instruments={SAMPLE_INSTRUMENTS}
        customInstrumentIcons={{}}
        sampledIds={new Set()}
        drumProfiles={{}}
        onUpdateProject={vi.fn().mockResolvedValue(undefined)}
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

function renderAtlas(
  onSaveDrumProfile: (
    profile: Parameters<
      React.ComponentProps<typeof AtlasPage>["onSaveDrumProfile"]
    >[0]
  ) => Promise<void> = vi.fn().mockResolvedValue(undefined)
) {
  return render(
    <I18nProvider localeMode="zh-CN">
      <AtlasPage
        instruments={SAMPLE_INSTRUMENTS}
        customInstrumentIcons={{}}
        sampledIds={new Set()}
        drumProfiles={{}}
        customSpots={[]}
        keys15Labels={[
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
        ]}
        keys8Labels={["Y", "U", "I", "O", "P", "H", "J", "K"]}
        onRegisterInstrument={vi.fn().mockResolvedValue(undefined)}
        onToggleInstrumentSustain={vi.fn().mockResolvedValue(undefined)}
        onUploadInstrumentIcon={vi.fn().mockResolvedValue(true)}
        onResetInstrumentIcon={vi.fn().mockResolvedValue(undefined)}
        onAutoSampleInstrument={vi.fn().mockResolvedValue(undefined)}
        onSaveDrumProfile={onSaveDrumProfile}
        onSaveCustomSpots={vi.fn().mockResolvedValue(undefined)}
      />
    </I18nProvider>
  );
}

describe("Modal Escape key handling & listener cleanup (Issue #34)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("closes Studio instrument picker on Escape, resets query and filter on reopen, and cleans up exact keydown handler references", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    const { unmount } = renderStudio();

    // Picker closed initially -> zero keydown listeners attached
    expect(screen.queryByText("选择光遇乐器")).not.toBeInTheDocument();
    expect(getKeydownHandlers(addSpy)).toHaveLength(0);

    // Open instrument picker modal
    fireEvent.click(screen.getByRole("button", { name: "看图选乐器" }));
    const pickerHeading = screen.getByText("选择光遇乐器");
    const pickerModal = pickerHeading.closest(".fixed") as HTMLElement;
    expect(pickerModal).not.toBeNull();
    expect(getKeydownHandlers(addSpy)).toHaveLength(1);

    // Change filter pill and type a search query into the picker search box
    fireEvent.click(within(pickerModal).getByRole("button", { name: "8 键 (1)" }));
    const searchInput = within(pickerModal).getByPlaceholderText(
      "搜索乐器中英文名..."
    );
    fireEvent.change(searchInput, { target: { value: "手鼓" } });
    expect(searchInput).toHaveValue("手鼓");
    expect(
      within(pickerModal).queryByRole("button", { name: /常规钢琴/ })
    ).not.toBeInTheDocument();

    // Press Escape -> prevents default, closes picker, removes exact keydown handler
    const escEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(escEvent);
    });
    expect(escEvent.defaultPrevented).toBe(true);
    expect(screen.queryByText("选择光遇乐器")).not.toBeInTheDocument();
    expectAllKeydownHandlersRemoved(addSpy, removeSpy);

    // Reopen picker -> search query cleared AND filter reset to "all"
    fireEvent.click(screen.getByRole("button", { name: "看图选乐器" }));
    const reopenedModal = screen
      .getByText("选择光遇乐器")
      .closest(".fixed") as HTMLElement;
    expect(reopenedModal).not.toBeNull();
    expect(
      within(reopenedModal).getByPlaceholderText("搜索乐器中英文名...")
    ).toHaveValue("");
    expect(
      within(reopenedModal).getByRole("button", { name: /常规钢琴/ })
    ).toBeInTheDocument();
    expect(getKeydownHandlers(addSpy)).toHaveLength(2);

    // Unmount while picker is open -> every added handler reference is removed
    unmount();
    expectAllKeydownHandlersRemoved(addSpy, removeSpy);
  });

  it("ignores Escape during IME composition in Studio instrument picker", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    renderStudio();

    fireEvent.click(screen.getByRole("button", { name: "看图选乐器" }));
    expect(screen.getByText("选择光遇乐器")).toBeInTheDocument();
    expect(getKeydownHandlers(addSpy)).toHaveLength(1);

    // IME composing Escape must NOT close the picker
    const composingEsc = new KeyboardEvent("keydown", {
      key: "Escape",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(composingEsc);
    });
    expect(composingEsc.defaultPrevented).toBe(false);
    expect(screen.getByText("选择光遇乐器")).toBeInTheDocument();

    // Normal Escape afterwards closes cleanly and removes exact handler
    const normalEsc = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(normalEsc);
    });
    expect(normalEsc.defaultPrevented).toBe(true);
    expect(screen.queryByText("选择光遇乐器")).not.toBeInTheDocument();
    expectAllKeydownHandlersRemoved(addSpy, removeSpy);
  });

  it("closes Atlas 8-key drum calibration wizard on Escape and cleans up exact keydown handler references", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    const { unmount } = renderAtlas();

    // Wizard closed initially -> zero keydown listeners attached
    expect(
      screen.queryByText(/8 键鼓听感标定向导/)
    ).not.toBeInTheDocument();
    expect(getKeydownHandlers(addSpy)).toHaveLength(0);

    // Open 8-key drum calibration wizard
    fireEvent.click(screen.getByRole("button", { name: "标定 8 键" }));
    expect(
      screen.getByText("8 键鼓听感标定向导 · 常规手鼓")
    ).toBeInTheDocument();
    expect(getKeydownHandlers(addSpy)).toHaveLength(1);

    // Press Escape -> prevents default, closes wizard, removes exact keydown handler
    const escEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(escEvent);
    });
    expect(escEvent.defaultPrevented).toBe(true);
    expect(
      screen.queryByText("8 键鼓听感标定向导 · 常规手鼓")
    ).not.toBeInTheDocument();
    expectAllKeydownHandlersRemoved(addSpy, removeSpy);

    // Reopen and unmount while open -> every added handler reference is removed
    fireEvent.click(screen.getByRole("button", { name: "标定 8 键" }));
    expect(
      screen.getByText("8 键鼓听感标定向导 · 常规手鼓")
    ).toBeInTheDocument();
    expect(getKeydownHandlers(addSpy)).toHaveLength(2);
    unmount();
    expectAllKeydownHandlersRemoved(addSpy, removeSpy);
  });

  it("ignores Escape while Atlas drum wizard is saving and removes exact listeners after save resolves", async () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    let resolveSave!: () => void;
    const deferredSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        })
    );

    renderAtlas(deferredSave);

    // Open wizard and verify listener registration
    fireEvent.click(screen.getByRole("button", { name: "标定 8 键" }));
    expect(
      screen.getByText("8 键鼓听感标定向导 · 常规手鼓")
    ).toBeInTheDocument();
    expect(getKeydownHandlers(addSpy).length).toBeGreaterThan(0);

    // Trigger save
    fireEvent.click(
      screen.getByRole("button", { name: "保存并生成 GM 鼓件映射" })
    );
    expect(deferredSave).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "保存中..." })).toBeDisabled();

    // Press Escape while saving -> must NOT close the wizard prematurely
    const escDuringSave = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(escDuringSave);
    });
    expect(escDuringSave.defaultPrevented).toBe(true);
    expect(
      screen.getByText("8 键鼓听感标定向导 · 常规手鼓")
    ).toBeInTheDocument();

    // Finish save -> wizard closes and all exact keydown handler references are removed
    act(() => {
      resolveSave();
    });
    await waitFor(() => {
      expect(
        screen.queryByText("8 键鼓听感标定向导 · 常规手鼓")
      ).not.toBeInTheDocument();
    });
    expectAllKeydownHandlersRemoved(addSpy, removeSpy);
  });

  it("recovers from save rejection in Atlas drum wizard so Escape closes cleanly afterwards", async () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    let rejectSave!: (reason?: unknown) => void;
    const failingSave = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectSave = reject;
        })
    );

    renderAtlas(failingSave);

    // Open wizard and trigger failing save
    fireEvent.click(screen.getByRole("button", { name: "标定 8 键" }));
    expect(
      screen.getByText("8 键鼓听感标定向导 · 常规手鼓")
    ).toBeInTheDocument();
    expect(getKeydownHandlers(addSpy).length).toBeGreaterThan(0);

    fireEvent.click(
      screen.getByRole("button", { name: "保存并生成 GM 鼓件映射" })
    );
    expect(screen.getByRole("button", { name: "保存中..." })).toBeDisabled();

    // Reject save -> savingWizard resets, wizard stays open (no deadlock)
    act(() => {
      rejectSave(new Error("IPC timeout"));
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "保存并生成 GM 鼓件映射" })
      ).not.toBeDisabled();
    });
    expect(
      screen.getByText("8 键鼓听感标定向导 · 常规手鼓")
    ).toBeInTheDocument();

    // Escape now closes the wizard cleanly with zero leaked listeners
    const escAfterFail = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(escAfterFail);
    });
    expect(escAfterFail.defaultPrevented).toBe(true);
    expect(
      screen.queryByText("8 键鼓听感标定向导 · 常规手鼓")
    ).not.toBeInTheDocument();
    expectAllKeydownHandlersRemoved(addSpy, removeSpy);
  });
});
