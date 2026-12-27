import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  AudioLines,
  Bug,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleDashed,
  ClipboardCopy,
  Code2,
  Download,
  ExternalLink,
  FolderOpen,
  HardDrive,
  KeyRound,
  Keyboard,
  Loader2,
  MessageSquarePlus,
  Mic,
  Package,
  Play,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  SunMoon,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  formatBytes,
  KEY_NAMES,
  type AiInstallOptions,
  type AiProgressEvent,
  type AiTranscribeOptions,
  type AiTranscriberStatus,
  type AppSettings,
  type AudioDeviceInfo,
  type CalibrationResponse,
  type GithubTokenStatus,
  type HotkeyRegistrationStatus,
  type KeyTestDoneEvent,
  type LocaleMode,
  type ThemeMode,
  type UpdateCheckResult,
  type UpdateProgressEvent,
  type UpdateProgressStage,
} from "../types";
import {
  formatIpcError,
  getDataDirPath,
  getHotkeyStatuses,
  isRunningAsAdmin,
  isTauriRuntime,
  onKeyTestDone,
  openDataDir,
  readRecentLogs,
  testKeySequence,
} from "../lib/bridge";
import { useI18n, type TranslationKey } from "../lib/i18n";
import { ReleaseNotesView } from "./ReleaseNotesView";

interface SettingsPageProps {
  settings: AppSettings;
  audioDevices: AudioDeviceInfo[];
  aiStatus: AiTranscriberStatus | null;
  aiProgress: AiProgressEvent | null;
  aiLastError: string | null;
  aiInstallOptions: AiInstallOptions;
  aiTranscribeOptions: AiTranscribeOptions;
  onChangeAiInstallOptions: (next: AiInstallOptions) => void;
  onChangeAiTranscribeOptions: (next: AiTranscribeOptions) => void;
  onInstallAi: () => Promise<void>;
  onCancelAiTask: () => Promise<void>;
  onRefreshAiStatus: () => Promise<void>;
  onOpenAiRuntimeDir: () => Promise<void>;
  onUninstallAi: () => Promise<void>;
  onDismissAiError: () => void;
  onSaveSettings: (next: AppSettings) => Promise<void>;
  onCalibrateKey: () => Promise<CalibrationResponse>;
  githubTokenStatus: GithubTokenStatus;
  onSaveGithubToken: (token: string) => Promise<boolean>;
  onOpenFeedback: () => void;
  onCopyDiagnosticSummary: () => Promise<void>;
  appVersion: string;
  updateInfo: UpdateCheckResult | null;
  updateChecking: boolean;
  updateError: string | null;
  updateProgress: UpdateProgressEvent | null;
  focusUpdatesToken?: number;
  onCheckUpdates: (includePrereleases?: boolean) => Promise<void>;
  onDownloadUpdate: (payload: {
    assetName: string;
    downloadUrl: string;
    sha256sumsUrl: string;
    autoLaunch: boolean;
  }) => Promise<void>;
  onCancelUpdate: () => Promise<void>;
  onOpenExternalUrl: (url: string) => Promise<void>;
}

const GITHUB_REPO_URL = "https://github.com/Chimelight/sky-duet";
const RELEASES_FALLBACK_URL =
  "https://github.com/Chimelight/sky-duet/releases";

const UPDATE_STAGE_KEYS: Record<UpdateProgressStage, TranslationKey> = {
  fetching_checksums: "settings.updates.stage.fetching_checksums",
  downloading: "settings.updates.stage.downloading",
  verifying: "settings.updates.stage.verifying",
  launching: "settings.updates.stage.launching",
  completed: "settings.updates.stage.completed",
  cancelled: "settings.updates.stage.cancelled",
  failed: "settings.updates.stage.failed",
};

function cleanVersion(version: string): string {
  return version.trim().replace(/^v/i, "");
}

function formatReleaseDate(iso: string, lang: string): string {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(lang, {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(parsed);
  } catch {
    return iso.slice(0, 10);
  }
}

const STEAM_DEFAULT_KEYS_15 = [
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
];

const STEAM_DEFAULT_KEYS_8 = ["Y", "U", "I", "O", "P", "H", "J", "K"];

export const SettingsPage: React.FC<SettingsPageProps> = ({
  settings,
  audioDevices,
  aiStatus,
  aiProgress,
  aiLastError,
  aiInstallOptions,
  aiTranscribeOptions,
  onChangeAiInstallOptions,
  onChangeAiTranscribeOptions,
  onInstallAi,
  onCancelAiTask,
  onRefreshAiStatus,
  onOpenAiRuntimeDir,
  onUninstallAi,
  onDismissAiError,
  onSaveSettings,
  onCalibrateKey,
  githubTokenStatus,
  onSaveGithubToken,
  onOpenFeedback,
  onCopyDiagnosticSummary,
  appVersion,
  updateInfo,
  updateChecking,
  updateError,
  updateProgress,
  focusUpdatesToken,
  onCheckUpdates,
  onDownloadUpdate,
  onCancelUpdate,
  onOpenExternalUrl,
}) => {
  const { t, lang } = useI18n();
  const updatesSectionRef = useRef<HTMLElement | null>(null);
  const [cancellingUpdate, setCancellingUpdate] = useState(false);
  const [rebinding, setRebinding] = useState<{
    grid: "15" | "8";
    idx: number;
  } | null>(null);
  const [calibrating, setCalibrating] = useState(false);
  const [calibMsg, setCalibMsg] = useState<string | null>(null);

  // AI Transcriber local UI state
  const [refreshingAi, setRefreshingAi] = useState(false);
  const [cancellingAi, setCancellingAi] = useState(false);
  const [confirmUninstallAi, setConfirmUninstallAi] = useState(false);
  const [uninstallingAi, setUninstallingAi] = useState(false);

  // Key sequence self-test state
  const [testingGrid, setTestingGrid] = useState<"15" | "8" | null>(null);
  const [keyTestMsg, setKeyTestMsg] = useState<string | null>(null);
  const [keyTestDone, setKeyTestDone] = useState<KeyTestDoneEvent | null>(null);

  // Hotkey statuses & admin check state
  const [hotkeyStatuses, setHotkeyStatuses] = useState<
    HotkeyRegistrationStatus[]
  >([]);
  const [runningAsAdmin, setRunningAsAdmin] = useState<boolean | null>(null);
  const [refreshingHotkeys, setRefreshingHotkeys] = useState(false);

  // Diagnostics logs & data dir state
  const [dataDirPath, setDataDirPath] = useState<string>("");
  const [logs, setLogs] = useState<string[]>([]);
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [copyingDiag, setCopyingDiag] = useState(false);
  const [diagMsg, setDiagMsg] = useState<string | null>(null);
  const [githubTokenInput, setGithubTokenInput] = useState("");
  const [savingGithubToken, setSavingGithubToken] = useState(false);

  const developerMode = Boolean(settings.developerMode);

  const aiInstalling = Boolean(
    aiStatus?.installing ||
      (aiProgress && !aiProgress.done && aiProgress.task === "install")
  );
  const aiBusy = Boolean(
    aiStatus?.busy ||
      (aiProgress && !aiProgress.done && aiProgress.task === "transcribe")
  );
  const aiRunning = aiInstalling || aiBusy;
  const aiDiskUsageBytes = aiStatus?.diskUsageBytes ?? 0;
  const aiRuntimeDirDisplay =
    aiStatus?.runtimeDir || aiStatus?.scriptDir || "";
  const canUninstallAi = Boolean(
    aiStatus && (aiStatus.installed || aiDiskUsageBytes > 0)
  );
  const aiProgressPercent = aiProgress
    ? Math.max(0, Math.min(100, Math.round(aiProgress.progress || 0)))
    : 0;

  useEffect(() => {
    if (aiRunning || !canUninstallAi) {
      setConfirmUninstallAi(false);
    }
  }, [aiRunning, canUninstallAi]);

  const aiHealthItems = [
    { label: "ONNX Runtime", ok: Boolean(aiStatus?.hasOnnx) },
    { label: "Basic Pitch", ok: Boolean(aiStatus?.hasBasicPitch) },
    { label: "Demucs", ok: Boolean(aiStatus?.hasDemucs) },
    { label: "FFmpeg", ok: Boolean(aiStatus?.hasFfmpeg) },
    { label: "NVIDIA GPU", ok: Boolean(aiStatus?.gpuAvailable) },
  ];

  const refreshHotkeyDiagnostics = async () => {
    setRefreshingHotkeys(true);
    try {
      const [statuses, isAdmin] = await Promise.all([
        getHotkeyStatuses().catch(() => []),
        isRunningAsAdmin().catch(() => false),
      ]);
      setHotkeyStatuses(statuses);
      setRunningAsAdmin(isAdmin);
    } finally {
      setRefreshingHotkeys(false);
    }
  };

  useEffect(() => {
    void refreshHotkeyDiagnostics();
    if (!isTauriRuntime()) return;
    void getDataDirPath()
      .then(setDataDirPath)
      .catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void onKeyTestDone((ev) => {
      if (cancelled) return;
      setKeyTestDone(ev);
      setTestingGrid(null);
    }).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

  useEffect(() => {
    if (focusUpdatesToken && focusUpdatesToken > 0) {
      updatesSectionRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    }
  }, [focusUpdatesToken]);

  const isUpdateActive = Boolean(
    updateProgress &&
      (updateProgress.stage === "fetching_checksums" ||
        updateProgress.stage === "downloading" ||
        updateProgress.stage === "verifying" ||
        updateProgress.stage === "launching")
  );
  const canCancelUpdate = Boolean(
    updateProgress &&
      (updateProgress.stage === "fetching_checksums" ||
        updateProgress.stage === "downloading" ||
        updateProgress.stage === "verifying")
  );
  const updatePercent = updateProgress
    ? Math.max(0, Math.min(100, Math.round(updateProgress.percent || 0)))
    : 0;

  const patchSettings = (fn: (draft: AppSettings) => void) => {
    const draft: AppSettings = JSON.parse(JSON.stringify(settings));
    fn(draft);
    void onSaveSettings(draft);
  };

  const handleKeyCapture = (e: React.KeyboardEvent) => {
    if (!rebinding) return;
    e.preventDefault();
    const key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
    patchSettings((d) => {
      if (rebinding.grid === "15") {
        d.keys15[rebinding.idx] = key;
      } else {
        d.keys8[rebinding.idx] = key;
      }
      d.keybindPresetName = "custom";
    });
    setRebinding(null);
  };

  const formatError = (err: unknown) =>
    formatIpcError(
      err,
      (command, seconds) => t("common.ipcTimeout", { command, seconds }),
      () => t("common.desktopRuntimeRequired")
    );

  const handleRunKeyTest = async (grid: "15" | "8") => {
    if (!isTauriRuntime()) {
      setKeyTestMsg(t("settings.keybinds.testDesktopOnly"));
      return;
    }
    setTestingGrid(grid);
    setKeyTestMsg(null);
    setKeyTestDone(null);
    try {
      const msg = await testKeySequence(grid, 3);
      setKeyTestMsg(t("settings.keybinds.testStarted", { msg }));
    } catch (err) {
      setKeyTestMsg(
        t("settings.keybinds.testFailed", { error: formatError(err) })
      );
    } finally {
      setTestingGrid(null);
    }
  };

  const handleRefreshLogs = async () => {
    if (!isTauriRuntime()) {
      setDiagMsg(t("settings.diag.logsDesktopOnly"));
      return;
    }
    setLoadingLogs(true);
    setDiagMsg(null);
    try {
      const lines = await readRecentLogs(60);
      setLogs(lines);
      setLogsExpanded(true);
    } catch (err) {
      setDiagMsg(
        t("settings.diag.logsReadFailed", { error: formatError(err) })
      );
    } finally {
      setLoadingLogs(false);
    }
  };

  const handleOpenDataDir = async () => {
    if (!isTauriRuntime()) {
      setDiagMsg(t("settings.diag.openDirDesktopOnly"));
      return;
    }
    setDiagMsg(null);
    try {
      await openDataDir();
    } catch (err) {
      setDiagMsg(
        t("settings.diag.openDirFailed", { error: formatError(err) })
      );
    }
  };

  return (
    <div
      className="h-full overflow-y-auto p-6 space-y-6 outline-none"
      tabIndex={0}
      onKeyDown={handleKeyCapture}
    >
      <div>
        <h1 className="text-xl font-semibold tracking-tight">
          {t("settings.title")}
        </h1>
        <p className="text-xs text-[var(--text-muted)] mt-0.5">
          {t("settings.subtitle")}
        </p>
      </div>

      {/* Section 1: Theme, Language & Overlay Appearance */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <SunMoon className="w-4 h-4 text-[var(--accent-primary)]" />
          {t("settings.appearance.title")}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-4 text-xs">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <span className="text-[var(--text-muted)]">
                {t("settings.appearance.themeLabel")}
              </span>
              <div className="inline-flex rounded border border-[var(--border-subtle)] p-0.5 bg-[var(--bg-surface)]">
                {(
                  [
                    { id: "system", label: t("settings.appearance.themeSystem") },
                    { id: "light", label: t("settings.appearance.themeLight") },
                    { id: "dark", label: t("settings.appearance.themeDark") },
                  ] as Array<{ id: ThemeMode; label: string }>
                ).map((item) => (
                  <button
                    key={item.id}
                    onClick={() => patchSettings((d) => (d.theme = item.id))}
                    className={`px-2.5 py-1 rounded cursor-pointer ${
                      settings.theme === item.id
                        ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
                        : "text-[var(--text-muted)]"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-[var(--text-muted)]">
                {t("settings.language.label")}
              </span>
              <div className="inline-flex rounded border border-[var(--border-subtle)] p-0.5 bg-[var(--bg-surface)]">
                {(
                  [
                    { id: "system", label: t("settings.language.system") },
                    { id: "zh-CN", label: t("settings.language.zhCN") },
                    { id: "en-US", label: t("settings.language.enUS") },
                  ] as Array<{ id: LocaleMode; label: string }>
                ).map((item) => (
                  <button
                    key={item.id}
                    onClick={() => patchSettings((d) => (d.locale = item.id))}
                    className={`px-2.5 py-1 rounded cursor-pointer ${
                      (settings.locale ?? "system") === item.id
                        ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
                        : "text-[var(--text-muted)]"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[var(--text-muted)]">
              {t("settings.appearance.overlayOpacity")}
            </span>
            <input
              type="range"
              min={0.45}
              max={0.98}
              step={0.02}
              value={settings.overlayOpacity}
              onChange={(e) =>
                patchSettings((d) => (d.overlayOpacity = Number(e.target.value)))
              }
              className="w-32 accent-[var(--accent-primary)]"
            />
            <span className="font-mono-num w-10">
              {Math.round(settings.overlayOpacity * 100)}%
            </span>
          </div>
        </div>
      </section>

      {/* Section 2: Offline AI Audio Transcriber Extension */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-medium">
            <AudioLines className="w-4 h-4 text-[var(--accent-primary)]" />
            {t("settings.ai.title")}
          </div>

          {aiRunning ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent-primary)]/12 text-[var(--accent-primary)] border border-[var(--accent-primary)]/30 px-2.5 py-0.5 text-xs font-medium">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              {aiInstalling
                ? t("settings.ai.badgeInstalling")
                : t("settings.ai.badgeTranscribing")}
            </span>
          ) : aiStatus?.installed ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 px-2.5 py-0.5 text-xs font-medium">
              <CheckCircle2 className="w-3.5 h-3.5" />
              {t("settings.ai.badgeReady")}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/12 text-amber-600 dark:text-amber-400 border border-amber-500/35 px-2.5 py-0.5 text-xs font-medium">
              <AlertTriangle className="w-3.5 h-3.5" />
              {t("settings.ai.badgeNotInstalled")}
            </span>
          )}
        </div>

        {/* Component Health Capsules */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {aiHealthItems.map((item) => (
              <span
                key={item.label}
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 border font-medium ${
                  item.ok
                    ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30"
                    : "bg-[var(--bg-surface)] text-[var(--text-muted)] border-[var(--border-subtle)]"
                }`}
              >
                {item.ok ? (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                ) : (
                  <CircleDashed className="w-3.5 h-3.5 opacity-60" />
                )}
                <span>{item.label}</span>
              </span>
            ))}
          </div>

          <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <HardDrive className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                <span>{t("settings.ai.storageTitle")}</span>
              </div>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-0.5 text-[11px] font-mono-num text-[var(--text-primary)]">
                <span className="text-[var(--text-muted)]">
                  {t("settings.ai.diskUsageLabel")}
                </span>
                <span className="font-semibold">
                  {formatBytes(aiDiskUsageBytes)}
                </span>
              </span>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--text-muted)] shrink-0">
                {t("settings.ai.dirLabel")}
              </span>
              <span
                className="font-mono-num truncate text-[var(--text-primary)]"
                title={aiRuntimeDirDisplay || undefined}
              >
                {aiRuntimeDirDisplay || t("settings.ai.dirDesktopOnly")}
              </span>
            </div>

            {aiStatus?.message && (
              <div className="text-[11px] text-[var(--text-muted)]">
                {t("settings.ai.statusNote", { message: aiStatus.message })}
              </div>
            )}

            <p className="text-[11px] text-[var(--text-muted)]">
              {t("settings.ai.persistenceHint")}
            </p>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-subtle)]">
              <button
                type="button"
                onClick={() => void onOpenAiRuntimeDir()}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                {t("settings.ai.openDirBtn")}
              </button>

              {canUninstallAi && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {confirmUninstallAi ? (
                    <>
                      <button
                        type="button"
                        disabled={aiRunning || uninstallingAi}
                        onClick={async () => {
                          setUninstallingAi(true);
                          try {
                            await onUninstallAi();
                            setConfirmUninstallAi(false);
                          } finally {
                            setUninstallingAi(false);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 rounded-md bg-red-600 text-white px-2.5 py-1 font-medium hover:bg-red-700 transition cursor-pointer disabled:opacity-50"
                      >
                        {uninstallingAi ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="w-3.5 h-3.5" />
                        )}
                        {uninstallingAi
                          ? t("settings.ai.uninstallingBtn")
                          : t("settings.ai.confirmUninstallBtn", {
                              size: formatBytes(aiDiskUsageBytes),
                            })}
                      </button>
                      <button
                        type="button"
                        disabled={uninstallingAi}
                        onClick={() => setConfirmUninstallAi(false)}
                        className="inline-flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1 font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                      >
                        {t("common.cancel")}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={aiRunning || uninstallingAi}
                      onClick={() => setConfirmUninstallAi(true)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-red-500/40 bg-[var(--bg-card)] px-2.5 py-1 font-medium text-red-600 dark:text-red-400 hover:bg-red-500/10 transition cursor-pointer disabled:opacity-50"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      {t("settings.ai.uninstallBtn")}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Install Switches & Default Sky Note Filter Parameters */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs pt-2 border-t border-[var(--border-subtle)]">
          <div className="space-y-2.5">
            <div className="font-medium text-[var(--text-primary)]">
              {t("settings.ai.installOptionsTitle")}
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                disabled={aiRunning}
                checked={aiInstallOptions.useChinaMirror}
                onChange={(e) =>
                  onChangeAiInstallOptions({
                    ...aiInstallOptions,
                    useChinaMirror: e.target.checked,
                  })
                }
              />
              <span>{t("settings.ai.chinaMirror")}</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                disabled={aiRunning}
                checked={aiInstallOptions.enableCuda}
                onChange={(e) =>
                  onChangeAiInstallOptions({
                    ...aiInstallOptions,
                    enableCuda: e.target.checked,
                  })
                }
              />
              <span>
                {t("settings.ai.enableCuda")}
                {aiStatus?.gpuAvailable && (
                  <span className="ml-1.5 text-emerald-600 dark:text-emerald-400">
                    {t("settings.ai.gpuDetected")}
                  </span>
                )}
              </span>
            </label>
            <p className="text-[11px] text-[var(--text-muted)]">
              {t("settings.ai.installHint")}
            </p>
          </div>

          <div className="space-y-3">
            <div className="font-medium text-[var(--text-primary)]">
              {t("settings.ai.filterTitle")}
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--text-muted)]">
                  {t("settings.ai.minNoteMs")}
                </span>
                <div className="flex items-center gap-1">
                  <input
                    type="number"
                    min={30}
                    max={150}
                    step={5}
                    value={aiTranscribeOptions.minNoteMs}
                    onChange={(e) => {
                      const raw = Number(e.target.value);
                      const clamped = Math.max(
                        30,
                        Math.min(150, Number.isFinite(raw) ? raw : 65)
                      );
                      onChangeAiTranscribeOptions({
                        ...aiTranscribeOptions,
                        minNoteMs: clamped,
                      });
                    }}
                    className="w-16 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-right font-mono-num"
                  />
                  <span className="text-[var(--text-muted)] font-mono-num">
                    ms
                  </span>
                </div>
              </div>
              <input
                type="range"
                min={30}
                max={150}
                step={5}
                value={aiTranscribeOptions.minNoteMs}
                onChange={(e) =>
                  onChangeAiTranscribeOptions({
                    ...aiTranscribeOptions,
                    minNoteMs: Number(e.target.value),
                  })
                }
                className="w-full accent-[var(--accent-primary)]"
              />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--text-muted)]">
                  {t("settings.ai.minVel")}
                </span>
                <input
                  type="number"
                  min={10}
                  max={80}
                  step={1}
                  value={aiTranscribeOptions.minVel}
                  onChange={(e) => {
                    const raw = Number(e.target.value);
                    const clamped = Math.max(
                      10,
                      Math.min(80, Number.isFinite(raw) ? raw : 32)
                    );
                    onChangeAiTranscribeOptions({
                      ...aiTranscribeOptions,
                      minVel: clamped,
                    });
                  }}
                  className="w-16 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-right font-mono-num"
                />
              </div>
              <input
                type="range"
                min={10}
                max={80}
                step={1}
                value={aiTranscribeOptions.minVel}
                onChange={(e) =>
                  onChangeAiTranscribeOptions({
                    ...aiTranscribeOptions,
                    minVel: Number(e.target.value),
                  })
                }
                className="w-full accent-[var(--accent-primary)]"
              />
            </div>
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-subtle)] text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <button
              disabled={aiRunning || uninstallingAi}
              onClick={() => void onInstallAi()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3.5 py-1.5 font-medium hover:opacity-90 transition cursor-pointer disabled:opacity-50"
            >
              {aiInstalling ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Download className="w-3.5 h-3.5" />
              )}
              {aiStatus?.installed
                ? t("settings.ai.reinstallBtn")
                : t("settings.ai.installBtn")}
            </button>

            {aiRunning && (
              <button
                disabled={cancellingAi}
                onClick={async () => {
                  setCancellingAi(true);
                  try {
                    await onCancelAiTask();
                  } finally {
                    setCancellingAi(false);
                  }
                }}
                className="inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-[var(--bg-surface)] px-3 py-1.5 font-medium text-red-500 hover:bg-red-500/10 transition cursor-pointer disabled:opacity-50"
              >
                <X className="w-3.5 h-3.5" />
                {cancellingAi
                  ? t("common.cancelling")
                  : t("settings.ai.cancelBtn")}
              </button>
            )}
          </div>

          <button
            disabled={refreshingAi || uninstallingAi}
            onClick={async () => {
              setRefreshingAi(true);
              try {
                await onRefreshAiStatus();
              } finally {
                setRefreshingAi(false);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${refreshingAi ? "animate-spin" : ""}`}
            />
            {t("settings.ai.refreshBtn")}
          </button>
        </div>

        {/* Real-time AI Progress Bar */}
        {aiProgress && !aiProgress.done && (
          <div className="rounded-md border border-[var(--accent-primary)]/35 bg-[var(--accent-primary)]/5 p-3 space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--text-primary)]">
                {aiProgress.task === "install"
                  ? t("settings.ai.progressInstall")
                  : t("settings.ai.progressTranscribe")}
              </span>
              <span className="font-mono-num font-semibold text-[var(--accent-primary)]">
                {aiProgressPercent}%
              </span>
            </div>
            <div className="h-2 w-full rounded-full bg-[var(--bg-muted)] overflow-hidden">
              <div
                className="h-full rounded-full bg-[var(--accent-primary)] transition-all duration-300"
                style={{ width: `${aiProgressPercent}%` }}
              />
            </div>
            <div className="text-[11px] text-[var(--text-muted)]">
              {aiProgress.message}
            </div>
          </div>
        )}

        {/* Recent AI Error Alert */}
        {aiLastError && !aiRunning && (
          <div className="rounded-md border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs flex items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
              <span className="text-red-600 dark:text-red-400 break-words">
                {t("settings.ai.lastError", { error: aiLastError })}
              </span>
            </div>
            <button
              onClick={onDismissAiError}
              className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
              title={t("settings.ai.dismissErrorTooltip")}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </section>

      {/* Section 3: Steam PC 15-Key & 8-Key Binding Matrix + Self-Test */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Keyboard className="w-4 h-4 text-[var(--accent-primary)]" />
            {t("settings.keybinds.title")}
          </div>
          <div className="inline-flex rounded border border-[var(--border-subtle)] p-0.5 bg-[var(--bg-surface)] text-xs">
            <button
              type="button"
              onClick={() =>
                patchSettings((d) => {
                  d.keybindPresetName = "standard_right_hand";
                  d.keys15 = [...STEAM_DEFAULT_KEYS_15];
                  d.keys8 = [...STEAM_DEFAULT_KEYS_8];
                })
              }
              className={`px-2.5 py-1 rounded cursor-pointer transition ${
                settings.keybindPresetName !== "custom"
                  ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {t("settings.keybinds.presetStandard")}
            </button>
            <button
              type="button"
              onClick={() =>
                patchSettings((d) => {
                  d.keybindPresetName = "custom";
                })
              }
              className={`px-2.5 py-1 rounded cursor-pointer transition ${
                settings.keybindPresetName === "custom"
                  ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {t("settings.keybinds.presetCustom")}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div>
            <div className="text-xs text-[var(--text-muted)] mb-2">
              {t("settings.keybinds.grid15Title")}
            </div>
            <div className="grid grid-cols-5 gap-1.5">
              {settings.keys15.map((k, idx) => {
                const active =
                  rebinding?.grid === "15" && rebinding.idx === idx;
                return (
                  <button
                    key={idx}
                    onClick={() => setRebinding({ grid: "15", idx })}
                    className={`h-11 rounded border flex flex-col items-center justify-center cursor-pointer transition ${
                      active
                        ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-muted)]"
                    }`}
                  >
                    <span className="text-[10px] text-[var(--text-muted)] font-mono-num">
                      #{idx}
                    </span>
                    <span className="text-xs font-semibold font-mono-num">
                      {active ? t("settings.keybinds.pressKey") : k}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <div className="text-xs text-[var(--text-muted)] mb-2">
              {t("settings.keybinds.grid8Title")}
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {settings.keys8.map((k, idx) => {
                const active = rebinding?.grid === "8" && rebinding.idx === idx;
                return (
                  <button
                    key={idx}
                    onClick={() => setRebinding({ grid: "8", idx })}
                    className={`h-11 rounded border flex flex-col items-center justify-center cursor-pointer transition ${
                      active
                        ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-muted)]"
                    }`}
                  >
                    <span className="text-[10px] text-[var(--text-muted)] font-mono-num">
                      {t("settings.keybinds.drumCell", { index: idx })}
                    </span>
                    <span className="text-xs font-semibold font-mono-num">
                      {active ? t("settings.keybinds.pressKey") : k}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Live Key Sequence Self-Test Controls */}
        <div className="pt-3 border-t border-[var(--border-subtle)] space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-[var(--text-muted)]">
              {t("settings.keybinds.selfTestHint")}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                disabled={testingGrid !== null}
                onClick={() => void handleRunKeyTest("15")}
                className="inline-flex items-center gap-1.5 rounded border border-[var(--accent-primary)] text-[var(--accent-primary)] px-3 py-1.5 font-medium hover:bg-[var(--accent-primary)]/10 transition cursor-pointer disabled:opacity-50"
              >
                <Play className="w-3.5 h-3.5" />
                {t("settings.keybinds.test15Btn")}
              </button>
              <button
                disabled={testingGrid !== null}
                onClick={() => void handleRunKeyTest("8")}
                className="inline-flex items-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
              >
                <Play className="w-3.5 h-3.5" />
                {t("settings.keybinds.test8Btn")}
              </button>
            </div>
          </div>

          {keyTestMsg && !keyTestDone && (
            <div className="rounded bg-[var(--bg-surface)] border border-[var(--accent-primary)]/30 px-3 py-2 text-xs text-[var(--text-primary)]">
              {keyTestMsg}
            </div>
          )}

          {keyTestDone && (
            <div
              data-testid="key-test-done-banner"
              className={`rounded-md border px-3 py-2.5 text-xs space-y-1 ${
                keyTestDone.completed
                  ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300"
              }`}
            >
              <div className="flex items-center justify-between gap-2 font-medium">
                <span className="inline-flex items-center gap-1.5">
                  {keyTestDone.completed ? (
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>
                    {keyTestDone.completed
                      ? t("settings.keybinds.testDoneTitle", {
                          count: keyTestDone.keyCount,
                        })
                      : t("settings.keybinds.testStoppedTitle")}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setKeyTestDone(null)}
                  className="p-0.5 rounded hover:bg-black/10 cursor-pointer"
                  title={t("common.close")}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              {keyTestDone.message && (
                <div className="text-[11px] opacity-90">
                  {keyTestDone.message}
                </div>
              )}
              <div className="text-[11px] opacity-90">
                {t("settings.keybinds.testDoneHint")}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Section 4: Audio Loopback, Offset & Humanize */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-4">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Sliders className="w-4 h-4 text-[var(--accent-primary)]" />
          {t("settings.audio.title")}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          <div className="space-y-1.5">
            <label className="text-[var(--text-muted)] block">
              {t("settings.audio.deviceLabel")}
            </label>
            <select
              value={settings.sync.audioDeviceId ?? ""}
              onChange={(e) =>
                patchSettings(
                  (d) => (d.sync.audioDeviceId = e.target.value || undefined)
                )
              }
              className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
            >
              <option value="">{t("settings.audio.deviceDefault")}</option>
              {audioDevices.map((dev) => (
                <option key={dev.id} value={dev.id}>
                  {dev.name}{" "}
                  {dev.isDefault ? t("settings.audio.deviceDefaultTag") : ""}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <div className="flex justify-between">
              <span className="text-[var(--text-muted)]">
                {t("settings.audio.offsetLabel")}
              </span>
              <span className="font-mono-num font-semibold">
                {settings.sync.userOffsetMs > 0 ? "+" : ""}
                {settings.sync.userOffsetMs} ms
              </span>
            </div>
            <input
              type="range"
              min={-200}
              max={200}
              step={5}
              value={settings.sync.userOffsetMs}
              onChange={(e) =>
                patchSettings(
                  (d) => (d.sync.userOffsetMs = Number(e.target.value))
                )
              }
              className="w-full accent-[var(--accent-primary)]"
            />
            <p className="text-[11px] text-[var(--text-muted)]">
              {t("settings.audio.offsetHint")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--border-subtle)] text-xs">
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.humanize.enabled}
                onChange={(e) =>
                  patchSettings((d) => (d.humanize.enabled = e.target.checked))
                }
              />
              {t("settings.audio.humanizeLabel", {
                onset: settings.humanize.onsetJitterMs,
                duration: settings.humanize.durationJitterMs,
              })}
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.enforceFocusGuard}
                onChange={(e) =>
                  patchSettings(
                    (d) => (d.enforceFocusGuard = e.target.checked)
                  )
                }
              />
              {t("settings.audio.focusGuardLabel", {
                process: settings.targetProcessName,
              })}
            </label>
          </div>

          <button
            disabled={calibrating}
            onClick={async () => {
              setCalibrating(true);
              setCalibMsg(null);
              try {
                const res = await onCalibrateKey();
                setCalibMsg(
                  t("settings.audio.calibrateResult", {
                    key: res.keyName,
                    octave: res.octave,
                    hz: res.f0Hz,
                    confidence: (res.confidence * 100).toFixed(1),
                  })
                );
              } catch (err) {
                setCalibMsg(formatError(err));
              } finally {
                setCalibrating(false);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded border border-[var(--accent-primary)] text-[var(--accent-primary)] px-3 py-1.5 font-medium hover:bg-[var(--accent-primary)]/10 cursor-pointer disabled:opacity-50"
          >
            <Mic className="w-3.5 h-3.5" />
            {calibrating
              ? t("settings.audio.calibrating")
              : t("settings.audio.calibrateBtn", {
                  key: KEY_NAMES[settings.sync.detectedSceneKey],
                })}
          </button>
        </div>

        {calibMsg && (
          <div className="rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3 py-2 text-xs font-mono-num">
            {calibMsg}
          </div>
        )}
      </section>

      {/* Section 5: Global Hotkeys Status & Admin Check */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">
              {t("settings.hotkeys.title")}
            </span>
            {runningAsAdmin === true && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 px-2 py-0.5 text-[11px] font-medium">
                <Shield className="w-3 h-3" />
                {t("settings.hotkeys.adminActive")}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={refreshingHotkeys}
            onClick={() => void refreshHotkeyDiagnostics()}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-50"
          >
            <RefreshCw
              className={`w-3 h-3 ${refreshingHotkeys ? "animate-spin" : ""}`}
            />
            {t("settings.hotkeys.refreshBtn")}
          </button>
        </div>

        {runningAsAdmin === false && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/8 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300 flex items-start gap-2">
            <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>{t("settings.hotkeys.adminHint")}</span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 text-xs">
          {[
            {
              action: "calibrate_key",
              label: t("settings.hotkeys.calibrateKey"),
              key: settings.hotkeys.calibrateKey,
            },
            {
              action: "toggle_overlay",
              label: t("settings.hotkeys.toggleOverlay"),
              key: settings.hotkeys.toggleOverlay,
            },
            {
              action: "play_or_arm",
              label: t("settings.hotkeys.playOrArm"),
              key: settings.hotkeys.playOrArm,
            },
            {
              action: "emergency_stop",
              label: t("settings.hotkeys.emergencyStop"),
              key: settings.hotkeys.emergencyStop,
            },
            {
              action: "prev_track",
              label: t("settings.hotkeys.prevTrack"),
              key: settings.hotkeys.prevTrack,
            },
            {
              action: "next_track",
              label: t("settings.hotkeys.nextTrack"),
              key: settings.hotkeys.nextTrack,
            },
            {
              action: "toggle_guide",
              label: t("settings.hotkeys.toggleGuide"),
              key: settings.hotkeys.toggleGuide,
            },
          ].map((h) => {
            const st = hotkeyStatuses.find((s) => s.action === h.action);
            const isNative = st?.nativeRegistered ?? true;
            const isFallback = !isNative && Boolean(st?.fallbackActive);
            const isConflict = st !== undefined && !isNative && !isFallback;

            const badgeClass = isConflict
              ? "bg-red-500/12 text-red-600 dark:text-red-400 border-red-500/30"
              : isFallback
                ? "bg-blue-500/12 text-blue-600 dark:text-blue-400 border-blue-500/30"
                : "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border-emerald-500/30";
            const badgeText = isConflict
              ? t("settings.hotkeys.statusConflict")
              : isFallback
                ? t("settings.hotkeys.statusFallback")
                : t("settings.hotkeys.statusNative");
            const channelText = isNative
              ? t("settings.hotkeys.channelNative")
              : isFallback
                ? t("settings.hotkeys.channelFallback")
                : t("settings.hotkeys.channelNone");

            return (
              <div
                key={h.action}
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--text-muted)] truncate">
                    {h.label}
                  </span>
                  <kbd className="font-mono-num font-semibold text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-muted)] shrink-0">
                    {st?.shortcut || h.key}
                  </kbd>
                </div>
                <div className="flex items-center justify-between gap-2 text-[10px]">
                  <span
                    className={`inline-flex items-center px-1.5 py-0.5 rounded-full border font-medium ${badgeClass}`}
                  >
                    {badgeText}
                  </span>
                  {developerMode && (
                    <span className="text-[var(--text-muted)] font-mono-num truncate">
                      {t("settings.hotkeys.channelDetail", {
                        channel: channelText,
                      })}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Section 6: Software Updates */}
      <section
        ref={updatesSectionRef}
        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2 text-sm font-medium">
              <ArrowUpCircle className="w-4 h-4 text-[var(--accent-primary)]" />
              {t("settings.updates.title")}
            </div>
            <span className="inline-flex items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-[11px] font-mono-num text-[var(--text-muted)]">
              {t("settings.updates.versionBadge", {
                version: cleanVersion(appVersion),
              })}
            </span>
          </div>

          <button
            type="button"
            disabled={updateChecking || isUpdateActive}
            onClick={() => void onCheckUpdates(settings.includePrereleases ?? true)}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${updateChecking ? "animate-spin" : ""}`}
            />
            {updateChecking
              ? t("settings.updates.checkingBtn")
              : t("settings.updates.checkBtn")}
          </button>
        </div>

        {/* Update Preference Switches */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
          <label className="flex items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.autoCheckUpdates !== false}
              onChange={(e) =>
                patchSettings((d) => {
                  d.autoCheckUpdates = e.target.checked;
                })
              }
            />
            <span>{t("settings.updates.autoCheckLabel")}</span>
          </label>

          <label className="flex items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.includePrereleases !== false}
              onChange={(e) =>
                patchSettings((d) => {
                  d.includePrereleases = e.target.checked;
                })
              }
            />
            <span>{t("settings.updates.includePrereleasesLabel")}</span>
          </label>
        </div>

        {/* Check Error Feedback */}
        {updateError && !updateChecking && (
          <div className="rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-start gap-2 min-w-0 flex-1">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <span className="text-amber-700 dark:text-amber-300 break-words">
                {t("settings.updates.checkError", { error: updateError })}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void onOpenExternalUrl(RELEASES_FALLBACK_URL)}
              className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-[var(--bg-card)] px-2.5 py-1 font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-500/10 transition cursor-pointer shrink-0"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              {t("settings.updates.openReleasesFallback")}
            </button>
          </div>
        )}

        {/* Up-to-date Status */}
        {updateInfo && !updateInfo.hasUpdate && !updateChecking && !updateError && (
          <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs flex items-center gap-2 text-emerald-700 dark:text-emerald-400">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>
              {t("settings.updates.upToDate", {
                version: cleanVersion(updateInfo.currentVersion || appVersion),
              })}
            </span>
          </div>
        )}

        {/* New Version Available Card */}
        {updateInfo && updateInfo.hasUpdate && (
          <div className="rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-primary)]/5 p-3.5 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-[var(--text-primary)]">
                  {t("settings.updates.newVersionFound", {
                    version: cleanVersion(updateInfo.latestVersion),
                  })}
                </span>
                {updateInfo.isPrerelease && (
                  <span className="inline-flex items-center rounded-full border border-amber-500/35 bg-amber-500/12 text-amber-600 dark:text-amber-400 px-2 py-0.5 text-[10px] font-medium">
                    {t("settings.updates.prereleaseBadge")}
                  </span>
                )}
              </div>
              {updateInfo.publishedAt && (
                <span className="text-[11px] text-[var(--text-muted)] font-mono-num">
                  {t("settings.updates.publishedAt", {
                    date: formatReleaseDate(updateInfo.publishedAt, lang),
                  })}
                </span>
              )}
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                {t("settings.updates.releaseNotesLabel")}
              </div>
              <ReleaseNotesView
                content={updateInfo.releaseNotes}
                emptyText={t("settings.updates.noReleaseNotes")}
                onOpenExternalUrl={onOpenExternalUrl}
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {updateInfo.installerAsset && updateInfo.sha256sumsUrl && (
                <button
                  type="button"
                  disabled={isUpdateActive}
                  onClick={() => {
                    if (!updateInfo.installerAsset || !updateInfo.sha256sumsUrl) {
                      return;
                    }
                    void onDownloadUpdate({
                      assetName: updateInfo.installerAsset.name,
                      downloadUrl: updateInfo.installerAsset.downloadUrl,
                      sha256sumsUrl: updateInfo.sha256sumsUrl,
                      autoLaunch: true,
                    });
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3.5 py-1.5 font-medium hover:opacity-90 transition cursor-pointer disabled:opacity-50"
                >
                  {isUpdateActive ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5" />
                  )}
                  {t("settings.updates.downloadInstallBtn", {
                    size: formatBytes(updateInfo.installerAsset.sizeBytes),
                  })}
                </button>
              )}

              {updateInfo.portableAsset && updateInfo.sha256sumsUrl && (
                <button
                  type="button"
                  disabled={isUpdateActive}
                  onClick={() => {
                    if (!updateInfo.portableAsset || !updateInfo.sha256sumsUrl) {
                      return;
                    }
                    void onDownloadUpdate({
                      assetName: updateInfo.portableAsset.name,
                      downloadUrl: updateInfo.portableAsset.downloadUrl,
                      sha256sumsUrl: updateInfo.sha256sumsUrl,
                      autoLaunch: false,
                    });
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                >
                  <Package className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                  {t("settings.updates.downloadPortableBtn", {
                    size: formatBytes(updateInfo.portableAsset.sizeBytes),
                  })}
                </button>
              )}

              <button
                type="button"
                onClick={() =>
                  void onOpenExternalUrl(
                    updateInfo.releaseUrl || RELEASES_FALLBACK_URL
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                {t("settings.updates.openReleasePageBtn")}
              </button>
            </div>

            <div className="flex items-start gap-1.5 text-[11px] text-[var(--text-muted)]">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0 mt-0.5" />
              <span>{t("settings.updates.integrityNote")}</span>
            </div>
          </div>
        )}

        {/* Streaming Download & Verification Progress */}
        {updateProgress && (
          <div
            className={`rounded-md border p-3 space-y-2 text-xs ${
              updateProgress.stage === "failed"
                ? "border-red-500/35 bg-red-500/10"
                : updateProgress.stage === "completed"
                  ? "border-emerald-500/35 bg-emerald-500/10"
                  : updateProgress.stage === "cancelled"
                    ? "border-amber-500/35 bg-amber-500/10"
                    : "border-[var(--accent-primary)]/35 bg-[var(--accent-primary)]/5"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                {isUpdateActive && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-primary)]" />
                )}
                {updateProgress.stage === "completed" && (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                )}
                {updateProgress.stage === "failed" && (
                  <AlertTriangle className="w-3.5 h-3.5 text-red-500" />
                )}
                <span>{t(UPDATE_STAGE_KEYS[updateProgress.stage])}</span>
              </div>

              <div className="flex items-center gap-2">
                <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                  {updateProgress.totalBytes > 0
                    ? t("settings.updates.progressBytes", {
                        downloaded: formatBytes(updateProgress.downloadedBytes),
                        total: formatBytes(updateProgress.totalBytes),
                        percent: updatePercent,
                      })
                    : `${updatePercent}%`}
                </span>

                {canCancelUpdate && (
                  <button
                    type="button"
                    disabled={cancellingUpdate}
                    onClick={async () => {
                      setCancellingUpdate(true);
                      try {
                        await onCancelUpdate();
                      } finally {
                        setCancellingUpdate(false);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-red-500 hover:bg-red-500/10 transition cursor-pointer disabled:opacity-50"
                  >
                    <X className="w-3 h-3" />
                    {cancellingUpdate
                      ? t("common.cancelling")
                      : t("settings.updates.cancelBtn")}
                  </button>
                )}
              </div>
            </div>

            <div className="h-2 w-full rounded-full bg-[var(--bg-muted)] overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-200 ${
                  updateProgress.stage === "failed"
                    ? "bg-red-500"
                    : updateProgress.stage === "completed"
                      ? "bg-emerald-500"
                      : updateProgress.stage === "cancelled"
                        ? "bg-amber-500"
                        : "bg-[var(--accent-primary)]"
                }`}
                style={{ width: `${updatePercent}%` }}
              />
            </div>

            {updateProgress.message && (
              <div className="text-[11px] text-[var(--text-muted)] break-words">
                {updateProgress.message}
              </div>
            )}

            {updateProgress.savedPath && (
              <div className="text-[11px] font-mono-num text-[var(--text-muted)] break-all">
                {t("settings.updates.savedPath", {
                  path: updateProgress.savedPath,
                })}
              </div>
            )}
          </div>
        )}

        {/* Quick Links Footer: GitHub Repository & Releases */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-[var(--border-subtle)] text-xs">
          <span className="text-[var(--text-muted)]">
            {t("settings.updates.linksLabel")}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void onOpenExternalUrl(GITHUB_REPO_URL)}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer"
            >
              <svg
                viewBox="0 0 24 24"
                fill="currentColor"
                className="w-3.5 h-3.5"
                aria-hidden="true"
              >
                <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z" />
              </svg>
              <span>{t("settings.updates.githubRepoBtn")}</span>
              <ExternalLink className="w-3 h-3 text-[var(--text-muted)]" />
            </button>
            <button
              type="button"
              onClick={() => void onOpenExternalUrl(RELEASES_FALLBACK_URL)}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer"
            >
              <Package className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
              <span>{t("settings.updates.releasesPageBtn")}</span>
              <ExternalLink className="w-3 h-3 text-[var(--text-muted)]" />
            </button>
          </div>
        </div>
      </section>

      {/* Section 7: Lightweight Feedback & Developer Mode Toggle */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5 min-w-0 flex-1">
            <div className="text-sm font-medium flex items-center gap-2 text-[var(--text-primary)]">
              <MessageSquarePlus className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
              <span>{t("settings.feedbackCard.title")}</span>
            </div>
            <p className="text-[11px] text-[var(--text-muted)]">
              {t("settings.feedbackCard.desc")}
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenFeedback}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer shrink-0"
          >
            <Bug className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            {t("settings.feedbackCard.btn")}
          </button>
        </div>

        <div className="pt-3 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5 min-w-0 flex-1">
            <div className="font-medium text-[var(--text-primary)] flex items-center gap-1.5">
              <Code2 className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
              <span>{t("settings.devMode.title")}</span>
            </div>
            <p className="text-[11px] text-[var(--text-muted)]">
              {t("settings.devMode.desc")}
            </p>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={developerMode}
            data-testid="developer-mode-toggle"
            onClick={() =>
              patchSettings((d) => {
                d.developerMode = !Boolean(d.developerMode);
              })
            }
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition cursor-pointer ${
              developerMode
                ? "bg-[var(--accent-primary)] border-[var(--accent-primary)]"
                : "bg-[var(--bg-muted)] border-[var(--border-subtle)]"
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${
                developerMode ? "translate-x-5" : "translate-x-1"
              }`}
            />
          </button>
        </div>
      </section>

      {/* Section 8: Developer & Diagnostics Toolbox (Developer Mode only) */}
      {developerMode && (
        <section
          data-testid="developer-toolbox"
          className="rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--bg-card)] p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Terminal className="w-4 h-4 text-[var(--accent-primary)]" />
              {t("settings.devMode.toolboxTitle")}
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <button
                type="button"
                disabled={copyingDiag}
                onClick={async () => {
                  setCopyingDiag(true);
                  try {
                    await onCopyDiagnosticSummary();
                  } finally {
                    setCopyingDiag(false);
                  }
                }}
                className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3 py-1.5 font-medium hover:opacity-90 transition cursor-pointer disabled:opacity-50"
              >
                {copyingDiag ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ClipboardCopy className="w-3.5 h-3.5" />
                )}
                {copyingDiag
                  ? t("settings.devMode.copyingDiagBtn")
                  : t("settings.devMode.copyDiagBtn")}
              </button>
              <button
                type="button"
                onClick={() => void handleOpenDataDir()}
                className="inline-flex items-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                {t("settings.diag.openDirBtn")}
              </button>
              <button
                type="button"
                disabled={loadingLogs}
                data-testid="refresh-logs-btn"
                onClick={() => void handleRefreshLogs()}
                className="inline-flex items-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${loadingLogs ? "animate-spin" : ""}`}
                />
                {t("settings.diag.refreshLogsBtn")}
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = !logsExpanded;
                  setLogsExpanded(next);
                  if (next && logs.length === 0 && isTauriRuntime()) {
                    void handleRefreshLogs();
                  }
                }}
                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2.5 py-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer"
              >
                {logsExpanded ? (
                  <>
                    {t("settings.diag.collapseLogs")}
                    <ChevronUp className="w-3.5 h-3.5" />
                  </>
                ) : (
                  <>
                    {t("settings.diag.expandLogs")}
                    <ChevronDown className="w-3.5 h-3.5" />
                  </>
                )}
              </button>
            </div>
          </div>

          <p className="text-[11px] text-[var(--text-muted)]">
            {t("settings.devMode.copyDiagHint")}
          </p>

          <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs flex items-center justify-between gap-2">
            <span className="text-[var(--text-muted)] shrink-0">
              {t("settings.diag.dirLabel")}
            </span>
            <span className="font-mono-num truncate text-[var(--text-primary)]">
              {dataDirPath || t("settings.diag.dirDesktopOnly")}
            </span>
          </div>

          {/* Full GitHub Issue Direct Submit Entry */}
          <div className="rounded-lg border border-[var(--accent-primary)]/30 bg-[var(--accent-primary)]/6 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="space-y-0.5 min-w-0 flex-1">
              <div className="font-medium text-[var(--text-primary)] flex items-center gap-1.5">
                <Bug className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                <span>{t("settings.diag.reportIssueBtn")}</span>
              </div>
              <p className="text-[11px] text-[var(--text-muted)]">
                {t("settings.diag.reportIssueHint")}
              </p>
            </div>
            <button
              type="button"
              onClick={onOpenFeedback}
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3.5 py-1.5 font-medium hover:opacity-90 transition cursor-pointer shrink-0"
            >
              <Bug className="w-3.5 h-3.5" />
              {t("settings.diag.reportIssueBtn")}
            </button>
          </div>

          {/* Optional GitHub Fine-grained PAT Config Row */}
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <KeyRound className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                <span>{t("settings.diag.tokenTitle")}</span>
              </div>
              {githubTokenStatus.configured ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 px-2.5 py-0.5 text-[11px] font-mono-num font-medium">
                  <CheckCircle2 className="w-3 h-3" />
                  {t("settings.diag.tokenConfigured", {
                    preview: githubTokenStatus.maskedPreview ?? "****",
                  })}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-muted)] text-[var(--text-muted)] border border-[var(--border-subtle)] px-2.5 py-0.5 text-[11px]">
                  {t("settings.diag.tokenNotConfigured")}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="password"
                autoComplete="off"
                spellCheck={false}
                disabled={savingGithubToken}
                value={githubTokenInput}
                onChange={(e) => setGithubTokenInput(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    githubTokenInput.trim() &&
                    !savingGithubToken
                  ) {
                    e.preventDefault();
                    void (async () => {
                      setSavingGithubToken(true);
                      try {
                        const ok = await onSaveGithubToken(
                          githubTokenInput.trim()
                        );
                        if (ok) setGithubTokenInput("");
                      } finally {
                        setSavingGithubToken(false);
                      }
                    })();
                  }
                }}
                placeholder={t("settings.diag.tokenPlaceholder")}
                className="flex-1 min-w-[220px] rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 text-xs font-mono-num outline-none focus:border-[var(--accent-primary)]"
              />
              <button
                type="button"
                disabled={savingGithubToken || !githubTokenInput.trim()}
                onClick={async () => {
                  const trimmed = githubTokenInput.trim();
                  if (!trimmed) return;
                  setSavingGithubToken(true);
                  try {
                    const ok = await onSaveGithubToken(trimmed);
                    if (ok) setGithubTokenInput("");
                  } finally {
                    setSavingGithubToken(false);
                  }
                }}
                className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3 py-1.5 font-medium hover:opacity-90 transition cursor-pointer disabled:opacity-50"
              >
                {savingGithubToken && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                {t("settings.diag.tokenSaveBtn")}
              </button>
              <button
                type="button"
                disabled={
                  savingGithubToken ||
                  (!githubTokenStatus.configured && !githubTokenInput)
                }
                onClick={async () => {
                  setSavingGithubToken(true);
                  try {
                    const ok = await onSaveGithubToken("");
                    if (ok) setGithubTokenInput("");
                  } finally {
                    setSavingGithubToken(false);
                  }
                }}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 font-medium text-[var(--text-muted)] hover:text-red-500 hover:border-red-500/40 transition cursor-pointer disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {t("settings.diag.tokenClearBtn")}
              </button>
            </div>

            <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
              <span>{t("settings.diag.tokenPrivacyNote")}</span>
            </div>
          </div>

          {diagMsg && (
            <div
              data-testid="diag-error-banner"
              className="rounded bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-xs text-amber-600 dark:text-amber-400"
            >
              {diagMsg}
            </div>
          )}

          {logsExpanded && (
            <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 max-h-64 overflow-y-auto font-mono-num text-[11px] leading-relaxed space-y-0.5">
              {logs.length === 0 ? (
                <div className="text-[var(--text-muted)]">
                  {t("settings.diag.emptyLogs")}
                </div>
              ) : (
                logs.map((line, i) => (
                  <div
                    key={i}
                    className="whitespace-pre-wrap break-all text-[var(--text-primary)]/90"
                  >
                    {line}
                  </div>
                ))
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
};
