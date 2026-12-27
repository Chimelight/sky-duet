import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  DEFAULT_IPC_TIMEOUT_MS,
  DesktopRuntimeRequiredError,
  EXTENDED_IPC_TIMEOUT_MS,
  IpcTimeoutError,
  calibrateSceneKey,
  downloadAndInstallUpdate,
  formatIpcError,
  invokeWithTimeout,
  isDesktopRuntimeRequiredError,
  isIpcTimeoutError,
  openAiRuntimeDir,
  prepareDiagnosticIssueDraft,
  readRecentLogs,
  runAutoSampler,
  setIpcTimeoutOverrideForTest,
  setOverlayVisibility,
  uninstallAiTranscriber,
} from "../bridge";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

const mockedInvoke = vi.mocked(invoke);

describe("bridge invokeWithTimeout (Issues #29 & #33)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockedInvoke.mockReset();
    setIpcTimeoutOverrideForTest(null);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  });

  afterEach(() => {
    setIpcTimeoutOverrideForTest(null);
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.useRealTimers();
  });

  it("rejects readRecentLogs with IPC_TIMEOUT after 12s when invoke hangs", async () => {
    mockedInvoke.mockReturnValue(new Promise(() => {}));

    const promise = readRecentLogs(60);
    const assertion = expect(promise).rejects.toThrow(/IPC_TIMEOUT.*read_recent_logs/);

    await vi.advanceTimersByTimeAsync(DEFAULT_IPC_TIMEOUT_MS - 1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects setOverlayVisibility with IPC_TIMEOUT after 12s when invoke hangs", async () => {
    mockedInvoke.mockReturnValue(new Promise(() => {}));

    const promise = setOverlayVisibility(true);
    let caught: unknown = null;
    const handled = promise.catch((err) => {
      caught = err;
    });

    await vi.advanceTimersByTimeAsync(DEFAULT_IPC_TIMEOUT_MS);
    await handled;

    expect(isIpcTimeoutError(caught)).toBe(true);
    expect(caught).toBeInstanceOf(IpcTimeoutError);
    expect((caught as IpcTimeoutError).command).toBe("set_overlay_visibility");
    expect((caught as IpcTimeoutError).timeoutMs).toBe(DEFAULT_IPC_TIMEOUT_MS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses 25s extended timeout for prepareDiagnosticIssueDraft", async () => {
    mockedInvoke.mockReturnValue(new Promise(() => {}));

    const promise = prepareDiagnosticIssueDraft({
      title: "Test",
      category: "bug",
      module: "UI",
      description: "Repro",
    });
    const assertion = expect(promise).rejects.toThrow(
      /IPC_TIMEOUT.*prepare_diagnostic_issue_draft/
    );

    // Still pending after default 12s
    await vi.advanceTimersByTimeAsync(DEFAULT_IPC_TIMEOUT_MS + 5_000);
    expect(vi.getTimerCount()).toBe(1);

    // Rejects once 25s elapses
    await vi.advanceTimersByTimeAsync(
      EXTENDED_IPC_TIMEOUT_MS - (DEFAULT_IPC_TIMEOUT_MS + 5_000)
    );
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not apply short timeouts to long-running progress commands", async () => {
    let resolveSampler!: (value: unknown) => void;
    mockedInvoke.mockReturnValue(
      new Promise((resolve) => {
        resolveSampler = resolve;
      })
    );

    const samplerPromise = runAutoSampler("piano_standard", 15);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(120_000);
    resolveSampler({
      instrumentId: "piano_standard",
      keyCount: 15,
      detectedSupportsSustain: false,
      sampleDir: "/tmp/samples",
      sampleFiles: [],
      totalBytes: 1024,
    });

    const result = await samplerPromise;
    expect(result.instrumentId).toBe("piano_standard");

    // Also verify calibrate_scene_key is exempt from short timeout
    mockedInvoke.mockResolvedValueOnce({
      f0Hz: 261.63,
      confidence: 0.99,
      keyIndex: 0,
      keyName: "C",
      octave: 4,
    });
    const calib = await calibrateSceneKey();
    expect(calib.keyName).toBe("C");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timeout timer immediately when invoke resolves or rejects normally", async () => {
    mockedInvoke.mockResolvedValueOnce(["line 1", "line 2"]);
    const lines = await readRecentLogs(10);
    expect(lines).toEqual(["line 1", "line 2"]);
    expect(vi.getTimerCount()).toBe(0);

    mockedInvoke.mockRejectedValueOnce(new Error("backend disk error"));
    await expect(readRecentLogs(10)).rejects.toThrow("backend disk error");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("supports test timeout override and explicit timeoutMs parameter", async () => {
    mockedInvoke.mockReturnValue(new Promise(() => {}));
    setIpcTimeoutOverrideForTest(50);

    const p1 = readRecentLogs(5);
    const a1 = expect(p1).rejects.toThrow(/IPC_TIMEOUT.*50ms/);
    await vi.advanceTimersByTimeAsync(50);
    await a1;

    const p2 = invokeWithTimeout("custom_cmd", { foo: 1 }, 200);
    const a2 = expect(p2).rejects.toThrow(/IPC_TIMEOUT.*custom_cmd.*200ms/);
    await vi.advanceTimersByTimeAsync(200);
    await a2;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("formats timeout, desktop-runtime, and generic errors cleanly via formatIpcError", () => {
    const timeoutErr = new IpcTimeoutError("read_recent_logs", 12_000);
    expect(
      formatIpcError(timeoutErr, (cmd, secs) => `timeout:${cmd}:${secs}s`)
    ).toBe("timeout:read_recent_logs:12s");
    expect(formatIpcError(timeoutErr)).toContain("IPC_TIMEOUT");

    const desktopErr = new DesktopRuntimeRequiredError();
    expect(isDesktopRuntimeRequiredError(desktopErr)).toBe(true);
    expect(
      isDesktopRuntimeRequiredError({ code: "DESKTOP_RUNTIME_REQUIRED" })
    ).toBe(true);
    expect(isDesktopRuntimeRequiredError(new Error("other"))).toBe(false);
    expect(
      formatIpcError(
        desktopErr,
        (cmd, secs) => `timeout:${cmd}:${secs}s`,
        () => "需要在桌面端运行"
      )
    ).toBe("需要在桌面端运行");
    expect(formatIpcError(desktopErr)).toBe("Tauri desktop runtime required");

    expect(formatIpcError(new Error("boom"))).toBe("boom");
    expect(formatIpcError("raw failure")).toBe("raw failure");
  });

  it("throws typed DesktopRuntimeRequiredError outside Tauri runtime for desktop-only actions", async () => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;

    await expect(uninstallAiTranscriber()).rejects.toBeInstanceOf(
      DesktopRuntimeRequiredError
    );
    await expect(openAiRuntimeDir()).rejects.toBeInstanceOf(
      DesktopRuntimeRequiredError
    );
    await expect(
      downloadAndInstallUpdate({
        assetName: "SkyDuet.exe",
        downloadUrl: "https://example.com/SkyDuet.exe",
        sha256sumsUrl: "https://example.com/SHA256SUMS.txt",
        autoLaunch: true,
      })
    ).rejects.toBeInstanceOf(DesktopRuntimeRequiredError);
  });
});
