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
import type { AppSettings, HotkeyAction } from "../../types";
import {
  SAMPLE_PIANO,
  createDeferred,
  installMatchMediaMock,
  makeMockAnalysis,
  makeMockIdleSnapshot,
  makeMockProject,
  makeMockSettings,
} from "./testFixtures";

const bridgeMocks = vi.hoisted(() => ({
  hotkeyListeners: new Set<(action: HotkeyAction) => void>(),
  visibilityListeners: new Set<(visible: boolean) => void>(),
  bannerListeners: new Set<(payload: { message: string; tone?: "info" | "success" | "danger"; code?: string }) => void>(),
  listInstruments: vi.fn(),
  getSettings: vi.fn(),
  saveSettings: vi.fn(),
  getActiveAnalysis: vi.fn(),
  getActiveProjectPath: vi.fn(),
  startPlayback: vi.fn(),
  emergencyStop: vi.fn(),
  setOverlayVisibility: vi.fn(),
  setOverlayClickThrough: vi.fn(),
  setOverlayWindowSize: vi.fn(),
  startCurrentWindowDragging: vi.fn(),
  recoverOverlayWindow: vi.fn(),
}));

vi.mock("../../lib/bridge", () => ({
  isTauriRuntime: () => true,
  formatIpcError: (
    err: unknown,
    formatTimeout?: (command: string, seconds: number) => string
  ) => {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "IPC_TIMEOUT" &&
      "command" in err &&
      "timeoutMs" in err
    ) {
      const e = err as { command: string; timeoutMs: number };
      const seconds = Math.max(1, Math.round(e.timeoutMs / 1000));
      return formatTimeout
        ? formatTimeout(e.command, seconds)
        : `IPC_TIMEOUT: ${e.command}`;
    }
    return err instanceof Error ? err.message : String(err);
  },
  listInstruments: (...args: unknown[]) => bridgeMocks.listInstruments(...args),
  listSampledInstruments: vi.fn().mockResolvedValue([]),
  getSettings: (...args: unknown[]) => bridgeMocks.getSettings(...args),
  saveSettings: (...args: unknown[]) => bridgeMocks.saveSettings(...args),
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
  importScoreBase64: vi.fn(),
  isRunningAsAdmin: vi.fn().mockResolvedValue(false),
  pickAndImportScoreFile: vi.fn().mockResolvedValue(null),
  pickAndSaveCustomInstrumentIcon: vi.fn().mockResolvedValue(null),
  pickCustomInstrumentIconFile: vi.fn().mockResolvedValue(null),
  loadDemoProject: vi.fn(),
  loadSavedProject: vi.fn(),
  analyzeProject: vi.fn(),
  splitTrack: vi.fn(),
  duplicateTrack: vi.fn(),
  mergeTracks: vi.fn(),
  toggleProjectFavorite: vi.fn(),
  toggleSongFavorite: vi.fn(),
  renameSavedProject: vi.fn(),
  renameSong: vi.fn(),
  updateArrangementMeta: vi.fn(),
  deleteSavedProject: vi.fn(),
  reloadActiveProjectFromDisk: vi.fn(),
  exportActiveProjectJson: vi.fn(),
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
  emergencyStop: (...args: unknown[]) => bridgeMocks.emergencyStop(...args),
  setOverlayVisibility: (...args: unknown[]) =>
    bridgeMocks.setOverlayVisibility(...args),
  setOverlayClickThrough: (...args: unknown[]) =>
    bridgeMocks.setOverlayClickThrough(...args),
  setOverlayWindowSize: (...args: unknown[]) =>
    bridgeMocks.setOverlayWindowSize(...args),
  startCurrentWindowDragging: (...args: unknown[]) =>
    bridgeMocks.startCurrentWindowDragging(...args),
  recoverOverlayWindow: (...args: unknown[]) =>
    bridgeMocks.recoverOverlayWindow(...args),
  checkForUpdates: vi.fn().mockResolvedValue({ hasUpdate: false }),
  downloadAndInstallUpdate: vi.fn(),
  cancelUpdateDownload: vi.fn(),
  prepareDiagnosticIssueDraft: vi.fn(),
  openExternalUrl: vi.fn(),
  onProjectUpdated: vi.fn().mockResolvedValue(() => {}),
  onProjectsUpdated: vi.fn().mockResolvedValue(() => {}),
  onSettingsUpdated: vi.fn().mockResolvedValue(() => {}),
  onInstrumentsUpdated: vi.fn().mockResolvedValue(() => {}),
  onInstrumentIconsUpdated: vi.fn().mockResolvedValue(() => {}),
  onPlaybackSnapshot: vi.fn().mockResolvedValue(() => {}),
  onOverlayBanner: vi
    .fn()
    .mockImplementation(
      async (
        cb: (payload: {
          message: string;
          tone?: "info" | "success" | "danger";
          code?: string;
        }) => void
      ) => {
        bridgeMocks.bannerListeners.add(cb);
        return () => {
          bridgeMocks.bannerListeners.delete(cb);
        };
      }
    ),
  onSamplerProgress: vi.fn().mockResolvedValue(() => {}),
  onUpdateProgress: vi.fn().mockResolvedValue(() => {}),
  onOverlayVisibility: vi
    .fn()
    .mockImplementation(async (cb: (visible: boolean) => void) => {
      bridgeMocks.visibilityListeners.add(cb);
      return () => {
        bridgeMocks.visibilityListeners.delete(cb);
      };
    }),
  onHotkey: vi
    .fn()
    .mockImplementation(async (cb: (action: HotkeyAction) => void) => {
      bridgeMocks.hotkeyListeners.add(cb);
      return () => {
        bridgeMocks.hotkeyListeners.delete(cb);
      };
    }),
}));

import { App } from "../../App";
import { OverlayView } from "../OverlayView";

const SAMPLE_SETTINGS = makeMockSettings();

const SAMPLE_ANALYSIS = makeMockAnalysis({
  project: makeMockProject({
    meta: {
      title: "云野状态同步测试曲",
      sourceType: "midi",
      bpm: 120,
      durationMs: 30_000,
    },
  }),
});

const IDLE_SNAPSHOT = makeMockIdleSnapshot();

function trackUnhandledRejections() {
  const unhandled: unknown[] = [];
  const onNodeUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  const onWindowUnhandled = (ev: PromiseRejectionEvent) => {
    unhandled.push(ev.reason);
  };
  const nodeProc = (
    globalThis as {
      process?: {
        on?: (event: string, listener: (reason: unknown) => void) => void;
        off?: (event: string, listener: (reason: unknown) => void) => void;
      };
    }
  ).process;

  nodeProc?.on?.("unhandledRejection", onNodeUnhandled);
  window.addEventListener("unhandledrejection", onWindowUnhandled);

  return {
    unhandled,
    dispose() {
      nodeProc?.off?.("unhandledRejection", onNodeUnhandled);
      window.removeEventListener("unhandledrejection", onWindowUnhandled);
    },
  };
}

function emitOverlayVisibility(visible: boolean) {
  for (const cb of bridgeMocks.visibilityListeners) {
    cb(visible);
  }
}

function emitHotkey(action: HotkeyAction) {
  for (const cb of bridgeMocks.hotkeyListeners) {
    cb(action);
  }
}

function emitOverlayBanner(payload: {
  message: string;
  tone?: "info" | "success" | "danger";
  code?: string;
}) {
  for (const cb of bridgeMocks.bannerListeners) {
    cb(payload);
  }
}

function renderStandaloneOverlayView(overrides?: {
  enableGlobalHotkeys?: boolean;
  onEmergencyStop?: () => Promise<void>;
}) {
  const onEmergencyStop =
    overrides?.onEmergencyStop ?? vi.fn().mockResolvedValue(undefined);
  const view = render(
    <I18nProvider localeMode="zh-CN">
      <OverlayView
        analysis={SAMPLE_ANALYSIS}
        activeProjectId="proj_sync"
        instruments={[SAMPLE_PIANO]}
        settings={SAMPLE_SETTINGS}
        snapshot={IDLE_SNAPSHOT}
        isStandaloneWindow={true}
        enableGlobalHotkeys={overrides?.enableGlobalHotkeys ?? true}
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
        onEmergencyStop={onEmergencyStop}
        onChangeOffset={vi.fn().mockResolvedValue(undefined)}
      />
    </I18nProvider>
  );
  return { ...view, onEmergencyStop };
}

describe("Overlay cross-window state sync & error handling (GitHub Issue #49)", () => {
  let restoreMatchMedia: (() => void) | null = null;

  beforeEach(() => {
    window.history.pushState({}, "", "/");
    bridgeMocks.hotkeyListeners.clear();
    bridgeMocks.visibilityListeners.clear();
    bridgeMocks.bannerListeners.clear();
    bridgeMocks.startPlayback.mockReset().mockResolvedValue(undefined);
    bridgeMocks.listInstruments.mockReset().mockResolvedValue([SAMPLE_PIANO]);
    bridgeMocks.getSettings.mockReset().mockResolvedValue(SAMPLE_SETTINGS);
    bridgeMocks.saveSettings
      .mockReset()
      .mockImplementation(async (next: AppSettings) => next);
    bridgeMocks.getActiveAnalysis
      .mockReset()
      .mockResolvedValue(SAMPLE_ANALYSIS);
    bridgeMocks.getActiveProjectPath
      .mockReset()
      .mockResolvedValue("/mock/proj_sync.skyduet");
    bridgeMocks.emergencyStop.mockReset().mockResolvedValue(undefined);
    bridgeMocks.setOverlayVisibility.mockReset().mockResolvedValue(undefined);
    bridgeMocks.setOverlayClickThrough.mockReset().mockResolvedValue(undefined);
    bridgeMocks.setOverlayWindowSize.mockReset().mockResolvedValue(undefined);
    bridgeMocks.startCurrentWindowDragging
      .mockReset()
      .mockResolvedValue(undefined);
    bridgeMocks.recoverOverlayWindow.mockReset().mockResolvedValue(undefined);

    restoreMatchMedia = installMatchMediaMock(true);
  });

  afterEach(() => {
    cleanup();
    restoreMatchMedia?.();
    restoreMatchMedia = null;
    window.history.pushState({}, "", "/");
    vi.restoreAllMocks();
  });

  it("resets clickThroughLocked on overlay-visibility(false) so reopening restores dragging immediately (#40)", async () => {
    renderStandaloneOverlayView();

    await waitFor(() => {
      expect(bridgeMocks.visibilityListeners.size).toBeGreaterThan(0);
    });

    const dragRegion = screen.getByTestId("overlay-drag-region");
    expect(dragRegion).toHaveAttribute("data-tauri-drag-region");

    // Lock click-through: dragging is disabled
    fireEvent.click(screen.getByTestId("overlay-lock-btn"));
    expect(screen.getByTestId("overlay-lock-hint")).toBeInTheDocument();
    expect(dragRegion).not.toHaveAttribute("data-tauri-drag-region");
    expect(bridgeMocks.setOverlayClickThrough).toHaveBeenLastCalledWith(true);

    fireEvent.mouseDown(dragRegion, { button: 0, detail: 1 });
    expect(bridgeMocks.startCurrentWindowDragging).not.toHaveBeenCalled();

    // Backend hides/closes overlay and emits overlay-visibility(false)
    act(() => {
      emitOverlayVisibility(false);
    });

    expect(screen.queryByTestId("overlay-lock-hint")).not.toBeInTheDocument();
    expect(dragRegion).toHaveAttribute("data-tauri-drag-region");
    expect(dragRegion).toHaveClass("cursor-grab");
    expect(bridgeMocks.setOverlayClickThrough).toHaveBeenLastCalledWith(false);

    // Reopen overlay: drag works immediately without needing to unlock again
    act(() => {
      emitOverlayVisibility(true);
    });

    fireEvent.mouseDown(dragRegion, { button: 0, detail: 1 });
    expect(bridgeMocks.startCurrentWindowDragging).toHaveBeenCalledTimes(1);
  });

  it("keeps expanded console open and unlocks click-through on recover_overlay without collapsing", async () => {
    renderStandaloneOverlayView({ enableGlobalHotkeys: true });

    await waitFor(() => {
      expect(bridgeMocks.hotkeyListeners.size).toBeGreaterThan(0);
    });

    // Already expanded & unlocked: recover_overlay must NOT collapse it
    expect(screen.getByTestId("overlay-expanded-console")).toBeInTheDocument();
    act(() => {
      emitHotkey("recover_overlay");
    });
    expect(screen.getByTestId("overlay-expanded-console")).toBeInTheDocument();

    // Expanded & locked: recover_overlay unlocks and keeps expanded
    fireEvent.click(screen.getByTestId("overlay-lock-btn"));
    expect(screen.getByTestId("overlay-lock-hint")).toBeInTheDocument();
    act(() => {
      emitHotkey("recover_overlay");
    });
    expect(screen.getByTestId("overlay-expanded-console")).toBeInTheDocument();
    expect(screen.queryByTestId("overlay-lock-hint")).not.toBeInTheDocument();

    // Collapsed & locked: recover_overlay expands and unlocks
    fireEvent.click(screen.getByTestId("overlay-expand-btn"));
    expect(
      screen.queryByTestId("overlay-expanded-console")
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("overlay-lock-btn"));
    expect(screen.getByTestId("overlay-lock-hint")).toBeInTheDocument();

    act(() => {
      emitHotkey("recover_overlay");
    });
    expect(screen.getByTestId("overlay-expanded-console")).toBeInTheDocument();
    expect(screen.queryByTestId("overlay-lock-hint")).not.toBeInTheDocument();

    // Normal toggle_overlay while unlocked still folds and unfolds
    act(() => {
      emitHotkey("toggle_overlay");
    });
    expect(
      screen.queryByTestId("overlay-expanded-console")
    ).not.toBeInTheDocument();
    act(() => {
      emitHotkey("toggle_overlay");
    });
    expect(screen.getByTestId("overlay-expanded-console")).toBeInTheDocument();
  });

  it("keeps main window standaloneOverlayOpen synced to overlay-visibility and never inverts it on toggle_overlay", async () => {
    render(<App />);

    const navOverlayBtn = await screen.findByTestId("nav-overlay-btn");
    await waitFor(() => {
      expect(bridgeMocks.hotkeyListeners.size).toBeGreaterThan(0);
      expect(bridgeMocks.visibilityListeners.size).toBeGreaterThan(0);
    });

    // Initially closed
    expect(navOverlayBtn).not.toHaveClass("font-medium");

    // Backend reports overlay opened
    act(() => {
      emitOverlayVisibility(true);
    });
    expect(navOverlayBtn).toHaveClass("font-medium");

    // Pressing F8 (toggle_overlay) collapses/expands inside overlay; main window must NOT invert standaloneOverlayOpen
    act(() => {
      emitHotkey("toggle_overlay");
    });
    expect(navOverlayBtn).toHaveClass("font-medium");

    // Backend reports overlay hidden
    act(() => {
      emitOverlayVisibility(false);
    });
    expect(navOverlayBtn).not.toHaveClass("font-medium");

    // toggle_overlay while closed must NOT blindly invert standaloneOverlayOpen to true
    act(() => {
      emitHotkey("toggle_overlay");
    });
    expect(navOverlayBtn).not.toHaveClass("font-medium");

    // recover_overlay ensures standaloneOverlayOpen = true
    act(() => {
      emitHotkey("recover_overlay");
    });
    expect(navOverlayBtn).toHaveClass("font-medium");
  });

  it("toggles overlay open and closed via sidebar nav-overlay-btn, guards re-entry, and rolls back with error toast on failure (#94)", async () => {
    const tracker = trackUnhandledRejections();

    try {
      const openDeferred = createDeferred<void>();
      bridgeMocks.setOverlayVisibility
        .mockReturnValueOnce(openDeferred.promise)
        .mockRejectedValueOnce(new Error("close handle busy"))
        .mockResolvedValueOnce(undefined);

      render(<App />);

      const navOverlayBtn = await screen.findByTestId("nav-overlay-btn");
      expect(navOverlayBtn).toHaveAttribute("aria-pressed", "false");
      expect(navOverlayBtn).not.toHaveClass("font-medium");

      // 1. Click to open while IPC is pending; rapid second click must be ignored by re-entry guard
      fireEvent.click(navOverlayBtn);
      fireEvent.click(navOverlayBtn);
      expect(bridgeMocks.setOverlayVisibility).toHaveBeenCalledTimes(1);
      expect(bridgeMocks.setOverlayVisibility).toHaveBeenLastCalledWith(true);
      // Only switches highlighted state AFTER real IPC success (not optimistically)
      expect(navOverlayBtn).toHaveAttribute("aria-pressed", "false");

      await act(async () => {
        openDeferred.resolve(undefined);
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(navOverlayBtn).toHaveAttribute("aria-pressed", "true");
        expect(navOverlayBtn).toHaveClass("font-medium");
      });

      // 2. Click again to close, but setOverlayVisibility(false) rejects -> stays open & shows error toast
      fireEvent.click(navOverlayBtn);
      expect(bridgeMocks.setOverlayVisibility).toHaveBeenCalledTimes(2);
      expect(bridgeMocks.setOverlayVisibility).toHaveBeenLastCalledWith(false);

      const closeErrToast = await screen.findByTestId("app-toast");
      expect(closeErrToast).toHaveTextContent("关闭悬浮窗失败");
      expect(closeErrToast).toHaveTextContent("close handle busy");
      expect(navOverlayBtn).toHaveAttribute("aria-pressed", "true");
      expect(navOverlayBtn).toHaveClass("font-medium");

      // 3. Retry close succeeds -> state updates cleanly to closed
      fireEvent.click(navOverlayBtn);
      expect(bridgeMocks.setOverlayVisibility).toHaveBeenCalledTimes(3);
      expect(bridgeMocks.setOverlayVisibility).toHaveBeenLastCalledWith(false);

      await waitFor(() => {
        expect(navOverlayBtn).toHaveAttribute("aria-pressed", "false");
        expect(navOverlayBtn).not.toHaveClass("font-medium");
      });

      // 4. If backend emits overlay-visibility(true) while an open IPC later rejects,
      // catch must NOT clobber the newer event state back to false
      const staleRejectDeferred = createDeferred<void>();
      bridgeMocks.setOverlayVisibility.mockReturnValueOnce(
        staleRejectDeferred.promise
      );
      fireEvent.click(navOverlayBtn);
      act(() => {
        emitOverlayVisibility(true);
      });
      expect(navOverlayBtn).toHaveAttribute("aria-pressed", "true");

      await act(async () => {
        staleRejectDeferred.reject(new Error("late timeout"));
        await Promise.resolve();
      });
      expect(navOverlayBtn).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByTestId("app-toast")).toHaveTextContent("打开悬浮窗失败");

      await new Promise((r) => setTimeout(r, 10));
      expect(tracker.unhandled).toEqual([]);
    } finally {
      tracker.dispose();
    }
  });

  it("does not optimistically show success banner or leak unhandled rejections when emergency stop rejects (expanded & mini bar)", async () => {
    const tracker = trackUnhandledRejections();

    try {
      const expandedDeferred = createDeferred<void>();
      const miniDeferred = createDeferred<void>();
      const successDeferred = createDeferred<void>();

      const onEmergencyStop = vi
        .fn<() => Promise<void>>()
        .mockReturnValueOnce(expandedDeferred.promise)
        .mockReturnValueOnce(miniDeferred.promise)
        .mockReturnValueOnce(successDeferred.promise);

      renderStandaloneOverlayView({ onEmergencyStop });

      // 1) Expanded console stop button: rejects
      fireEvent.click(screen.getByTestId("overlay-expanded-stop-btn"));
      // Must NOT optimistically show "已急停" before IPC resolves
      expect(screen.queryByTestId("overlay-banner")).not.toBeInTheDocument();

      await act(async () => {
        expandedDeferred.reject(new Error("stop IPC failed"));
        await Promise.resolve();
      });

      const expandedErrBanner = await screen.findByTestId("overlay-banner");
      expect(expandedErrBanner).toHaveAttribute("data-tone", "danger");
      expect(expandedErrBanner).toHaveTextContent("急停失败");
      expect(expandedErrBanner).toHaveTextContent("stop IPC failed");
      expect(expandedErrBanner).not.toHaveTextContent("已急停");

      // 2) Mini bar stop button: rejects with timeout error
      fireEvent.click(screen.getByTestId("overlay-expand-btn"));
      expect(
        screen.queryByTestId("overlay-expanded-console")
      ).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("overlay-mini-stop-btn"));
      // Banner should NOT switch to "已急停" while pending
      expect(screen.getByTestId("overlay-banner")).not.toHaveTextContent(
        "已急停"
      );

      await act(async () => {
        miniDeferred.reject({
          code: "IPC_TIMEOUT",
          command: "emergency_stop_cmd",
          timeoutMs: 12000,
        });
        await Promise.resolve();
      });

      const miniErrBanner = await screen.findByTestId("overlay-banner");
      expect(miniErrBanner).toHaveAttribute("data-tone", "danger");
      expect(miniErrBanner).toHaveTextContent("急停失败");
      expect(miniErrBanner).toHaveTextContent("emergency_stop_cmd");
      expect(miniErrBanner).not.toHaveTextContent("已急停");

      // 3) Succeeding emergency stop only shows success banner AFTER IPC resolves
      fireEvent.click(screen.getByTestId("overlay-mini-stop-btn"));
      expect(screen.getByTestId("overlay-banner")).not.toHaveTextContent(
        "已急停"
      );

      await act(async () => {
        successDeferred.resolve(undefined);
        await Promise.resolve();
      });

      const successBanner = await screen.findByTestId("overlay-banner");
      expect(successBanner).toHaveAttribute("data-tone", "success");
      expect(successBanner).toHaveTextContent("已急停并释放全部按键 (F10)");

      // Flush microtasks/macrotask tick to confirm zero unhandled rejections
      await new Promise((r) => setTimeout(r, 10));
      expect(tracker.unhandled).toEqual([]);
    } finally {
      tracker.dispose();
    }
  });

  it("shows visible non-blocking error toast and rolls back offset in standalone overlay window when saveSettings or close fails", async () => {
    const tracker = trackUnhandledRejections();

    try {
      window.history.pushState({}, "", "/?window=overlay");
      bridgeMocks.saveSettings.mockRejectedValueOnce(new Error("disk readonly"));
      bridgeMocks.setOverlayVisibility.mockRejectedValueOnce(
        new Error("window handle busy")
      );

      render(<App />);

      const offsetVal = await screen.findByTestId("overlay-offset-value");
      expect(offsetVal).toHaveTextContent("-35ms");

      // Clicking +5 fails saveSettings -> toast visible in standalone overlay + value rolled back to -35ms
      fireEvent.click(screen.getByTestId("overlay-offset-plus-btn"));

      const saveToast = await screen.findByTestId("app-toast");
      expect(saveToast).toHaveClass("pointer-events-none");
      expect(saveToast).toHaveTextContent("保存设置失败");
      expect(saveToast).toHaveTextContent("disk readonly");
      expect(screen.getByTestId("overlay-offset-value")).toHaveTextContent(
        "-35ms"
      );

      // Clicking close button fails setOverlayVisibility(false) -> toast visible, no unhandled rejection
      fireEvent.click(screen.getByTestId("overlay-close-btn"));

      await waitFor(() => {
        expect(screen.getByTestId("app-toast")).toHaveTextContent(
          "关闭悬浮窗失败"
        );
        expect(screen.getByTestId("app-toast")).toHaveTextContent(
          "window handle busy"
        );
      });

      await new Promise((r) => setTimeout(r, 10));
      expect(tracker.unhandled).toEqual([]);
    } finally {
      tracker.dispose();
    }
  });

  it("shows visible error toast in standalone overlay window when bootstrap initialization fails", async () => {
    window.history.pushState({}, "", "/?window=overlay");
    bridgeMocks.getSettings.mockRejectedValueOnce(
      new Error("settings corrupt")
    );

    render(<App />);

    const initToast = await screen.findByTestId("app-toast");
    expect(initToast).toHaveClass("pointer-events-none");
    expect(initToast).toHaveTextContent(/(初始化失败|Initialization failed)/);
    expect(initToast).toHaveTextContent("settings corrupt");
  });
});

describe("Overlay click-through dual-lock & hotkey decoupling (GitHub Issue #96)", () => {
  let restoreMatchMedia: (() => void) | null = null;

  const DUET_ANALYSIS = makeMockAnalysis({
    project: makeMockProject({
      meta: {
        title: "合奏双锁测试曲",
        sourceType: "midi",
        bpm: 120,
        durationMs: 30_000,
      },
      tracks: [
        {
          id: "t1",
          name: "基准轨",
          sourceKind: "pitched",
          role: "melody",
          recordOrder: 1,
          isAnchorTrack: true,
          muted: false,
          mapping: {
            mode: "melody_15key",
            targetInstrumentId: "piano_standard",
            octaveShift: 0,
            lockOctaveShift: false,
          },
          sourceNotes: [{ timeMs: 0, durationMs: 400, midi: 60, velocity: 100 }],
        },
        {
          id: "t2",
          name: "对拍副轨",
          sourceKind: "pitched",
          role: "harmony",
          recordOrder: 2,
          isAnchorTrack: false,
          muted: false,
          mapping: {
            mode: "melody_15key",
            targetInstrumentId: "piano_standard",
            octaveShift: 0,
            lockOctaveShift: false,
          },
          sourceNotes: [{ timeMs: 500, durationMs: 400, midi: 64, velocity: 100 }],
        },
      ],
    }),
  });

  function renderDuetOverlay(props?: {
    snapshot?: ReturnType<typeof makeMockIdleSnapshot>;
    settings?: AppSettings;
    onStartTrack?: (params: {
      trackId: string;
      speed: number;
      armedAudioSync: boolean;
    }) => Promise<void>;
    onEmergencyStop?: () => Promise<void>;
    localeMode?: "zh-CN" | "en-US";
  }) {
    const onStartTrack =
      props?.onStartTrack ??
      vi.fn<
        (params: {
          trackId: string;
          speed: number;
          armedAudioSync: boolean;
        }) => Promise<void>
      >().mockResolvedValue(undefined);
    const onEmergencyStop =
      props?.onEmergencyStop ??
      vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const initialSnapshot = props?.snapshot ?? makeMockIdleSnapshot();
    const effectiveSettings = props?.settings ?? SAMPLE_SETTINGS;
    const localeMode = props?.localeMode ?? "zh-CN";

    const buildTree = (snap: ReturnType<typeof makeMockIdleSnapshot>) => (
      <I18nProvider localeMode={localeMode}>
        <OverlayView
          analysis={DUET_ANALYSIS}
          activeProjectId="proj_duet_lock"
          instruments={[SAMPLE_PIANO]}
          settings={effectiveSettings}
          snapshot={snap}
          isStandaloneWindow={true}
          enableGlobalHotkeys={true}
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
          onEmergencyStop={onEmergencyStop}
          onChangeOffset={vi.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>
    );

    const view = render(buildTree(initialSnapshot));
    return {
      ...view,
      onStartTrack,
      onEmergencyStop,
      rerenderSnapshot(nextSnap: ReturnType<typeof makeMockIdleSnapshot>) {
        view.rerender(buildTree(nextSnap));
      },
    };
  }

  beforeEach(() => {
    bridgeMocks.hotkeyListeners.clear();
    bridgeMocks.visibilityListeners.clear();
    bridgeMocks.setOverlayClickThrough.mockReset().mockResolvedValue(undefined);
    bridgeMocks.setOverlayWindowSize.mockReset().mockResolvedValue(undefined);
    bridgeMocks.startCurrentWindowDragging
      .mockReset()
      .mockResolvedValue(undefined);
    restoreMatchMedia = installMatchMediaMock(true);
  });

  afterEach(() => {
    cleanup();
    restoreMatchMedia?.();
    restoreMatchMedia = null;
    vi.restoreAllMocks();
  });

  it("sets autoLocked on duet overdub without collapsing console, renders non-clickable badge, and auto-releases when returning to idle", async () => {
    const { onStartTrack, rerenderSnapshot } = renderDuetOverlay();

    await waitFor(() => {
      expect(bridgeMocks.hotkeyListeners.size).toBeGreaterThan(0);
    });

    // Switch to non-anchor track (t2) for duet overdub
    fireEvent.click(screen.getByText("对拍副轨"));
    expect(screen.getByTestId("overlay-expanded-console")).toBeInTheDocument();
    expect(screen.getByTestId("overlay-lock-btn")).toBeInTheDocument();
    expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();

    // Start duet overdub
    fireEvent.click(screen.getByTestId("overlay-mini-play-btn"));
    await waitFor(() => {
      expect(onStartTrack).toHaveBeenCalledWith({
        trackId: "t2",
        speed: 1.0,
        armedAudioSync: true,
      });
    });

    // Must auto-lock click-through WITHOUT force-collapsing expanded console
    expect(screen.getByTestId("overlay-expanded-console")).toBeInTheDocument();
    expect(screen.queryByTestId("overlay-lock-btn")).not.toBeInTheDocument();

    const badge = screen.getByTestId("overlay-lock-badge");
    expect(badge.tagName).toBe("SPAN");
    expect(badge).toHaveAttribute("role", "status");
    expect(badge).toHaveAttribute("data-lock-source", "auto");
    expect(badge).toHaveClass("pointer-events-none");
    expect(badge).not.toHaveClass("cursor-pointer");

    const hint = screen.getByTestId("overlay-lock-hint");
    expect(hint).toHaveAttribute("data-lock-source", "auto");
    expect(hint).toHaveTextContent("自动穿透中");
    expect(hint).toHaveTextContent("Alt+L");
    expect(bridgeMocks.setOverlayClickThrough).toHaveBeenLastCalledWith(true);

    // Clicking the read-only badge must NOT unlock click-through
    fireEvent.click(badge);
    expect(screen.getByTestId("overlay-lock-badge")).toBeInTheDocument();

    // Playback transitions idle -> armed -> playing -> idle: autoLocked releases automatically
    rerenderSnapshot({ ...makeMockIdleSnapshot(), state: "armed" });
    expect(screen.getByTestId("overlay-lock-badge")).toBeInTheDocument();

    rerenderSnapshot({ ...makeMockIdleSnapshot(), state: "playing" });
    expect(screen.getByTestId("overlay-lock-badge")).toBeInTheDocument();

    rerenderSnapshot({ ...makeMockIdleSnapshot(), state: "idle" });
    await waitFor(() => {
      expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();
      expect(screen.getByTestId("overlay-lock-btn")).toBeInTheDocument();
      expect(bridgeMocks.setOverlayClickThrough).toHaveBeenLastCalledWith(false);
    });
  });

  it("preserves manualLocked across duet overdub start, natural finish, and emergency_stop", async () => {
    const { onStartTrack, rerenderSnapshot } = renderDuetOverlay();

    await waitFor(() => {
      expect(bridgeMocks.hotkeyListeners.size).toBeGreaterThan(0);
    });

    // Select non-anchor track and manually lock click-through
    fireEvent.click(screen.getByText("对拍副轨"));
    fireEvent.click(screen.getByTestId("overlay-lock-btn"));

    const badge = screen.getByTestId("overlay-lock-badge");
    expect(badge).toHaveAttribute("data-lock-source", "manual");
    const hint = screen.getByTestId("overlay-lock-hint");
    expect(hint).toHaveAttribute("data-lock-source", "manual");
    expect(hint).toHaveTextContent("穿透已手动锁定");
    expect(hint).toHaveTextContent("Alt+L");

    // Trigger duet overdub via F9 hotkey while manually locked
    act(() => {
      emitHotkey("play_or_arm");
    });
    await waitFor(() => {
      expect(onStartTrack).toHaveBeenCalledTimes(1);
    });

    // Manual lock source must remain manual (not overwritten by autoLocked)
    expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
      "data-lock-source",
      "manual"
    );
    expect(screen.getByTestId("overlay-lock-hint")).toHaveAttribute(
      "data-lock-source",
      "manual"
    );

    // Transition armed -> playing -> idle must NOT release manualLocked
    rerenderSnapshot({ ...makeMockIdleSnapshot(), state: "armed" });
    rerenderSnapshot({ ...makeMockIdleSnapshot(), state: "playing" });
    rerenderSnapshot({ ...makeMockIdleSnapshot(), state: "idle" });

    expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
      "data-lock-source",
      "manual"
    );
    expect(screen.getByTestId("overlay-lock-hint")).toHaveTextContent(
      "穿透已手动锁定"
    );

    // Global emergency_stop (F10) also must NOT clear manualLocked
    act(() => {
      emitHotkey("emergency_stop");
    });
    expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
      "data-lock-source",
      "manual"
    );
    expect(bridgeMocks.setOverlayClickThrough).toHaveBeenLastCalledWith(true);
  });

  it("decouples F8 (toggle_overlay) from Alt+L (toggle_click_through) and ignores Alt+L while overlay is hidden", async () => {
    const { onStartTrack } = renderDuetOverlay();

    await waitFor(() => {
      expect(bridgeMocks.hotkeyListeners.size).toBeGreaterThan(0);
      expect(bridgeMocks.visibilityListeners.size).toBeGreaterThan(0);
    });

    // 1. Unlocked -> Alt+L enables manualLocked
    act(() => {
      emitHotkey("toggle_click_through");
    });
    expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
      "data-lock-source",
      "manual"
    );
    expect(bridgeMocks.setOverlayClickThrough).toHaveBeenLastCalledWith(true);

    // 2. F8 purely toggles expanded/collapsed WITHOUT modifying manualLocked
    expect(screen.getByTestId("overlay-expanded-console")).toBeInTheDocument();
    act(() => {
      emitHotkey("toggle_overlay");
    });
    expect(
      screen.queryByTestId("overlay-expanded-console")
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
      "data-lock-source",
      "manual"
    );

    act(() => {
      emitHotkey("toggle_overlay");
    });
    expect(screen.getByTestId("overlay-expanded-console")).toBeInTheDocument();
    expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
      "data-lock-source",
      "manual"
    );

    // 3. Alt+L while locked unlocks immediately
    act(() => {
      emitHotkey("toggle_click_through");
    });
    expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();
    expect(screen.getByTestId("overlay-lock-btn")).toBeInTheDocument();
    expect(bridgeMocks.setOverlayClickThrough).toHaveBeenLastCalledWith(false);

    // 4. Alt+L also unlocks autoLocked in one press (even when F8 collapsed the console)
    fireEvent.click(screen.getByText("对拍副轨"));
    fireEvent.click(screen.getByTestId("overlay-mini-play-btn"));
    await waitFor(() => {
      expect(onStartTrack).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
      "data-lock-source",
      "auto"
    );

    // F8 collapses without clearing autoLocked
    act(() => {
      emitHotkey("toggle_overlay");
    });
    expect(
      screen.queryByTestId("overlay-expanded-console")
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
      "data-lock-source",
      "auto"
    );

    // Alt+L clears autoLocked in a single press without forcing expand
    act(() => {
      emitHotkey("toggle_click_through");
    });
    expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();
    expect(screen.getByTestId("overlay-lock-btn")).toBeInTheDocument();
    expect(
      screen.queryByTestId("overlay-expanded-console")
    ).not.toBeInTheDocument();
    expect(bridgeMocks.setOverlayClickThrough).toHaveBeenLastCalledWith(false);

    // 5. While overlay is hidden (overlay-visibility(false)), Alt+L must be ignored
    act(() => {
      emitOverlayVisibility(false);
    });
    act(() => {
      emitHotkey("toggle_click_through");
    });
    expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();
    expect(screen.getByTestId("overlay-lock-btn")).toBeInTheDocument();

    // After overlay becomes visible again, Alt+L works normally
    act(() => {
      emitOverlayVisibility(true);
    });
    act(() => {
      emitHotkey("toggle_click_through");
    });
    expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
      "data-lock-source",
      "manual"
    );
  });

  it("clears autoLocked on recover_overlay and emergency_stop, and renders English hints cleanly", async () => {
    const { onStartTrack } = renderDuetOverlay({ localeMode: "en-US" });

    await waitFor(() => {
      expect(bridgeMocks.hotkeyListeners.size).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getByText("对拍副轨"));
    fireEvent.click(screen.getByTestId("overlay-mini-play-btn"));
    await waitFor(() => {
      expect(onStartTrack).toHaveBeenCalledTimes(1);
    });

    expect(screen.getByTestId("overlay-lock-hint")).toHaveTextContent(
      "Auto click-through active · Releases after playback (press Alt+L to unlock early)"
    );

    // Global emergency_stop releases autoLocked
    act(() => {
      emitHotkey("emergency_stop");
    });
    expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();

    // Re-enter autoLocked and collapse, then recover_overlay clears lock and expands
    fireEvent.click(screen.getByTestId("overlay-mini-play-btn"));
    await waitFor(() => {
      expect(onStartTrack).toHaveBeenCalledTimes(2);
    });
    act(() => {
      emitHotkey("toggle_overlay");
    });
    expect(
      screen.queryByTestId("overlay-expanded-console")
    ).not.toBeInTheDocument();

    act(() => {
      emitHotkey("recover_overlay");
    });
    expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();
    expect(screen.getByTestId("overlay-expanded-console")).toBeInTheDocument();
  });

  it("interpolates custom toggleClickThrough hotkey and guards stale onStartTrack resolution against hide/emergency_stop races", async () => {
    const customSettings = makeMockSettings({
      hotkeys: {
        ...SAMPLE_SETTINGS.hotkeys,
        toggleClickThrough: "Ctrl+Shift+L",
      },
    });
    const firstDeferred = createDeferred<void>();
    const secondDeferred = createDeferred<void>();
    const onStartTrack = vi
      .fn<
        (params: {
          trackId: string;
          speed: number;
          armedAudioSync: boolean;
        }) => Promise<void>
      >()
      .mockReturnValueOnce(firstDeferred.promise)
      .mockReturnValueOnce(secondDeferred.promise);

    renderDuetOverlay({ settings: customSettings, onStartTrack });

    await waitFor(() => {
      expect(bridgeMocks.hotkeyListeners.size).toBeGreaterThan(0);
      expect(bridgeMocks.visibilityListeners.size).toBeGreaterThan(0);
    });

    // Unlocked button tooltip interpolates custom hotkey
    expect(screen.getByTestId("overlay-lock-btn")).toHaveAttribute(
      "title",
      expect.stringContaining("Ctrl+Shift+L")
    );

    // Manual lock badge & hint interpolate custom hotkey
    fireEvent.click(screen.getByTestId("overlay-lock-btn"));
    expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
      "aria-label",
      expect.stringContaining("Ctrl+Shift+L")
    );
    expect(screen.getByTestId("overlay-lock-hint")).toHaveTextContent(
      "Ctrl+Shift+L"
    );

    act(() => {
      emitHotkey("toggle_click_through");
    });
    expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();

    // Race 1: overlay hides while duet overdub start IPC is still pending -> late resolve must NOT re-lock
    fireEvent.click(screen.getByText("对拍副轨"));
    fireEvent.click(screen.getByTestId("overlay-mini-play-btn"));
    act(() => {
      emitOverlayVisibility(false);
    });
    await act(async () => {
      firstDeferred.resolve(undefined);
      await Promise.resolve();
    });
    expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();
    expect(bridgeMocks.setOverlayClickThrough).toHaveBeenLastCalledWith(false);

    // Race 2: emergency_stop fires while duet overdub start IPC is still pending -> late resolve must NOT re-lock
    act(() => {
      emitOverlayVisibility(true);
    });
    fireEvent.click(screen.getByTestId("overlay-mini-play-btn"));
    act(() => {
      emitHotkey("emergency_stop");
    });
    await act(async () => {
      secondDeferred.resolve(undefined);
      await Promise.resolve();
    });
    expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();
    expect(bridgeMocks.setOverlayClickThrough).toHaveBeenLastCalledWith(false);
  });

  it("renders restrained bilingual calibration instrument guidance in overlay (#91)", () => {
    const { unmount } = renderDuetOverlay({ localeMode: "zh-CN" });
    const zhHint = screen.getByTestId("overlay-calibrate-hint");
    expect(zhHint).toHaveTextContent("15 键乐器");
    expect(zhHint).toHaveAttribute(
      "title",
      expect.stringContaining("低音提琴低音区与打击乐器不适用")
    );
    unmount();

    renderDuetOverlay({ localeMode: "en-US" });
    const enHint = screen.getByTestId("overlay-calibrate-hint");
    expect(enHint).toHaveTextContent("Piano/Harp (mid-range 15-key)");
    expect(enHint).toHaveTextContent("percussion");
    expect(enHint).toHaveAttribute(
      "title",
      expect.stringContaining("mid-range 15-key melodic instrument")
    );
  });

  it("does not enable autoLocked when armed audio sync fast-fails on unpitched percussion anchor (#75)", async () => {
    const onStartTrack = vi
      .fn<
        (params: {
          trackId: string;
          speed: number;
          armedAudioSync: boolean;
        }) => Promise<void>
      >()
      .mockRejectedValueOnce(new Error("unpitched percussion anchor"));

    renderDuetOverlay({ onStartTrack, localeMode: "en-US" });
    fireEvent.click(screen.getByText("对拍副轨"));
    fireEvent.click(screen.getByTestId("overlay-mini-play-btn"));

    await waitFor(() => {
      expect(onStartTrack).toHaveBeenCalledWith({
        trackId: "t2",
        speed: 1.0,
        armedAudioSync: true,
      });
    });

    // Must NOT auto-lock click-through when armed sync rejects before entering Armed state
    expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();
    expect(screen.getByTestId("overlay-lock-btn")).toBeInTheDocument();
    expect(screen.getByTestId("overlay-banner")).toHaveAttribute(
      "data-tone",
      "danger"
    );
  });

  it("releases autoLocked on fast armed failure banner or idle fallback without touching manualLocked (#113)", async () => {
    const onStartTrack = vi.fn().mockResolvedValue(undefined);
    const { rerenderSnapshot } = renderDuetOverlay({ onStartTrack });

    await waitFor(() => {
      expect(bridgeMocks.bannerListeners.size).toBeGreaterThan(0);
    });

    // 1. Arm overdub track -> enters autoLocked, then immediate armed_stream_failed banner arrives while still idle
    fireEvent.click(screen.getByText("对拍副轨"));
    fireEvent.click(screen.getByTestId("overlay-mini-play-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
        "data-lock-source",
        "auto"
      );
    });

    act(() => {
      emitOverlayBanner({
        message: "audio loopback failed",
        tone: "danger",
        code: "armed_stream_failed",
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();
      expect(screen.getByTestId("overlay-lock-btn")).toBeInTheDocument();
      expect(bridgeMocks.setOverlayClickThrough).toHaveBeenLastCalledWith(false);
    });

    // 2. If backend fast-fails back into idle without a separate armed render or banner,
    // the bounded idle fallback clears autoLocked while preserving manualLocked when set
    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(screen.getByTestId("overlay-mini-play-btn"));
        await Promise.resolve();
      });
      expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
        "data-lock-source",
        "auto"
      );

      act(() => {
        vi.advanceTimersByTime(1250);
      });
      expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();
      expect(screen.getByTestId("overlay-lock-btn")).toBeInTheDocument();

      // Manual lock must remain untouched across armed banner failure and idle fallback
      fireEvent.click(screen.getByTestId("overlay-lock-btn"));
      expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
        "data-lock-source",
        "manual"
      );
      act(() => {
        emitOverlayBanner({
          message: "audio loopback failed",
          tone: "danger",
          code: "armed_stream_failed",
        });
        rerenderSnapshot({ ...makeMockIdleSnapshot(), state: "idle" });
        vi.advanceTimersByTime(1500);
      });
      expect(screen.getByTestId("overlay-lock-badge")).toHaveAttribute(
        "data-lock-source",
        "manual"
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws when App::handleStartTrack cannot find target track report so overlay never sticks in autoLocked (#113)", async () => {
    window.history.pushState({}, "", "/?window=overlay");
    const missingReportAnalysis = makeMockAnalysis({
      project: makeMockProject({
        tracks: [
          {
            id: "t1",
            name: "基准主轨",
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
            id: "t2_missing_report",
            name: "缺失映射轨",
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
            sourceNotes: [],
          },
        ],
      }),
      // Intentionally omit t2_missing_report from mappedTracks
      mappedTracks: [
        {
          trackId: "t1",
          trackName: "基准主轨",
          instrumentId: "piano_standard",
          mode: "melody_15key",
          totalSourceNotes: 1,
          mappedNotes: 1,
          accidentalCount: 0,
          foldedCount: 0,
          foldRatio: 0,
          chosenOctaveShift: 0,
          events: [
            {
              timeMs: 0,
              durationMs: 300,
              keyIndex: 0,
              sourceMidi: 60,
              wasFolded: false,
              wasAccidental: false,
              velocity: 100,
            },
          ],
        },
      ],
    });
    bridgeMocks.getActiveAnalysis.mockResolvedValue(missingReportAnalysis);

    render(<App />);
    const missingTrackBtn = await screen.findByText("缺失映射轨");
    fireEvent.click(missingTrackBtn);
    fireEvent.click(screen.getByTestId("overlay-mini-play-btn"));

    const errBanner = await screen.findByTestId("overlay-banner");
    expect(errBanner).toHaveAttribute("data-tone", "danger");
    expect(bridgeMocks.startPlayback).not.toHaveBeenCalled();
    expect(screen.queryByTestId("overlay-lock-badge")).not.toBeInTheDocument();
    expect(screen.getByTestId("overlay-lock-btn")).toBeInTheDocument();
  });
});
