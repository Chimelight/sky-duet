import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  AudioLines,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleDashed,
  Download,
  FolderOpen,
  Keyboard,
  Loader2,
  Mic,
  Play,
  RefreshCw,
  Sliders,
  SunMoon,
  Terminal,
  X,
} from "lucide-react";
import {
  KEY_NAMES,
  type AiInstallOptions,
  type AiProgressEvent,
  type AiTranscribeOptions,
  type AiTranscriberStatus,
  type AppSettings,
  type AudioDeviceInfo,
  type CalibrationResponse,
  type ThemeMode,
} from "../types";
import {
  getDataDirPath,
  isTauriRuntime,
  openDataDir,
  readRecentLogs,
  testKeySequence,
} from "../lib/bridge";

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
  onDismissAiError: () => void;
  onSaveSettings: (next: AppSettings) => Promise<void>;
  onCalibrateKey: () => Promise<CalibrationResponse>;
}

const PRESETS_15: Record<string, { label: string; keys: string[] }> = {
  standard_right_hand: {
    label: "标准右手区 (Y-P / H-; / N-/)",
    keys: [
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
  },
  compact_left_hand: {
    label: "紧凑左手区 (Q-T / A-G / Z-B)",
    keys: [
      "Q",
      "W",
      "E",
      "R",
      "T",
      "A",
      "S",
      "D",
      "F",
      "G",
      "Z",
      "X",
      "C",
      "V",
      "B",
    ],
  },
  number_row_hybrid: {
    label: "数字混排 (1-5 / Q-T / A-G)",
    keys: [
      "1",
      "2",
      "3",
      "4",
      "5",
      "Q",
      "W",
      "E",
      "R",
      "T",
      "A",
      "S",
      "D",
      "F",
      "G",
    ],
  },
};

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
  onDismissAiError,
  onSaveSettings,
  onCalibrateKey,
}) => {
  const [rebinding, setRebinding] = useState<{
    grid: "15" | "8";
    idx: number;
  } | null>(null);
  const [calibrating, setCalibrating] = useState(false);
  const [calibMsg, setCalibMsg] = useState<string | null>(null);

  // AI Transcriber local UI state
  const [refreshingAi, setRefreshingAi] = useState(false);
  const [cancellingAi, setCancellingAi] = useState(false);

  // Key sequence self-test state
  const [testingGrid, setTestingGrid] = useState<"15" | "8" | null>(null);
  const [keyTestMsg, setKeyTestMsg] = useState<string | null>(null);

  // Diagnostics logs & data dir state
  const [dataDirPath, setDataDirPath] = useState<string>("");
  const [logs, setLogs] = useState<string[]>([]);
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [diagMsg, setDiagMsg] = useState<string | null>(null);

  const aiInstalling = Boolean(
    aiStatus?.installing ||
      (aiProgress && !aiProgress.done && aiProgress.task === "install")
  );
  const aiBusy = Boolean(
    aiStatus?.busy ||
      (aiProgress && !aiProgress.done && aiProgress.task === "transcribe")
  );
  const aiRunning = aiInstalling || aiBusy;
  const aiProgressPercent = aiProgress
    ? Math.max(0, Math.min(100, Math.round(aiProgress.progress || 0)))
    : 0;

  const aiHealthItems = [
    { label: "ONNX Runtime", ok: Boolean(aiStatus?.hasOnnx) },
    { label: "Basic Pitch", ok: Boolean(aiStatus?.hasBasicPitch) },
    { label: "Demucs", ok: Boolean(aiStatus?.hasDemucs) },
    { label: "FFmpeg", ok: Boolean(aiStatus?.hasFfmpeg) },
    { label: "NVIDIA GPU", ok: Boolean(aiStatus?.gpuAvailable) },
  ];

  useEffect(() => {
    if (!isTauriRuntime()) return;
    void getDataDirPath()
      .then(setDataDirPath)
      .catch(() => {});
  }, []);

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
        d.keybindPresetName = "custom";
      } else {
        d.keys8[rebinding.idx] = key;
      }
    });
    setRebinding(null);
  };

  const handleRunKeyTest = async (grid: "15" | "8") => {
    if (!isTauriRuntime()) {
      setKeyTestMsg("请在 Tauri 桌面客户端中执行实机键位自检。");
      return;
    }
    setTestingGrid(grid);
    setKeyTestMsg(null);
    try {
      const msg = await testKeySequence(grid, 3);
      setKeyTestMsg(
        `${msg} — 请立即切回光遇 Steam 窗口核对每个琴键是否依次亮起（随时可按 F10 急停）。`
      );
    } catch (err) {
      setKeyTestMsg(`键位自检启动失败: ${String(err)}`);
    } finally {
      setTestingGrid(null);
    }
  };

  const handleRefreshLogs = async () => {
    if (!isTauriRuntime()) {
      setDiagMsg("当前处于浏览器预览环境，暂无本地运行时日志。");
      return;
    }
    setLoadingLogs(true);
    setDiagMsg(null);
    try {
      const lines = await readRecentLogs(60);
      setLogs(lines);
      setLogsExpanded(true);
    } catch (err) {
      setDiagMsg(`读取日志失败: ${String(err)}`);
    } finally {
      setLoadingLogs(false);
    }
  };

  const handleOpenDataDir = async () => {
    if (!isTauriRuntime()) {
      setDiagMsg("请在 Tauri 桌面客户端中打开本地数据目录。");
      return;
    }
    setDiagMsg(null);
    try {
      await openDataDir();
    } catch (err) {
      setDiagMsg(`打开数据目录失败: ${String(err)}`);
    }
  };

  return (
    <div
      className="h-full overflow-y-auto p-6 space-y-6 outline-none"
      tabIndex={0}
      onKeyDown={handleKeyCapture}
    >
      <div>
        <h1 className="text-xl font-semibold tracking-tight">设置与实机校准</h1>
        <p className="text-xs text-[var(--text-muted)] mt-0.5">
          配置 Steam 物理键位、WASAPI 音频回环与延迟偏移、拟人化演奏参数、界面主题及诊断日志
        </p>
      </div>

      {/* Section 1: Theme & Overlay Appearance */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <SunMoon className="w-4 h-4 text-[var(--accent-primary)]" />
          外观与悬浮窗透明度
        </div>
        <div className="flex flex-wrap items-center justify-between gap-4 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-[var(--text-muted)]">主工作台主题:</span>
            <div className="inline-flex rounded border border-[var(--border-subtle)] p-0.5 bg-[var(--bg-surface)]">
              {(
                [
                  { id: "system", label: "跟随系统" },
                  { id: "light", label: "浅色" },
                  { id: "dark", label: "深色" },
                ] as Array<{ id: ThemeMode; label: string }>
              ).map((t) => (
                <button
                  key={t.id}
                  onClick={() => patchSettings((d) => (d.theme = t.id))}
                  className={`px-2.5 py-1 rounded cursor-pointer ${
                    settings.theme === t.id
                      ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
                      : "text-[var(--text-muted)]"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[var(--text-muted)]">悬浮窗底色不透明度:</span>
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
            离线 AI 音频扒谱扩展（MP3 → 多轨乐谱）
          </div>

          {aiRunning ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent-primary)]/12 text-[var(--accent-primary)] border border-[var(--accent-primary)]/30 px-2.5 py-0.5 text-xs font-medium">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              {aiInstalling ? "正在安装环境" : "正在执行音频扒谱"}
            </span>
          ) : aiStatus?.installed ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 px-2.5 py-0.5 text-xs font-medium">
              <CheckCircle2 className="w-3.5 h-3.5" />
              已就绪（离线可用）
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/12 text-amber-600 dark:text-amber-400 border border-amber-500/35 px-2.5 py-0.5 text-xs font-medium">
              <AlertTriangle className="w-3.5 h-3.5" />
              尚未初始化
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

          <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--text-muted)] shrink-0">隔离目录:</span>
              <span className="font-mono-num truncate text-[var(--text-primary)]">
                {aiStatus?.scriptDir || "（仅 Tauri 桌面运行时可探测）"}
              </span>
            </div>
            {aiStatus?.message && (
              <div className="text-[11px] text-[var(--text-muted)]">
                状态说明：{aiStatus.message}
              </div>
            )}
          </div>
        </div>

        {/* Install Switches & Default Sky Note Filter Parameters */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs pt-2 border-t border-[var(--border-subtle)]">
          <div className="space-y-2.5">
            <div className="font-medium text-[var(--text-primary)]">
              环境安装选项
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
              <span>使用国内清华镜像源加速（推荐）</span>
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
                启用 NVIDIA CUDA 显卡加速
                {aiStatus?.gpuAvailable && (
                  <span className="ml-1.5 text-emerald-600 dark:text-emerald-400">
                    （已检测到 GPU）
                  </span>
                )}
              </span>
            </label>
            <p className="text-[11px] text-[var(--text-muted)]">
              扩展以独立 Python 虚拟环境安装至本地数据目录，不会污染系统环境；开启 CUDA 将下载更大的 GPU 推理包。
            </p>
          </div>

          <div className="space-y-3">
            <div className="font-medium text-[var(--text-primary)]">
              默认光遇碎音过滤参数
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--text-muted)]">
                  最小音符时长 (minNoteMs)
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
                  <span className="text-[var(--text-muted)] font-mono-num">ms</span>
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
                  最小力度阈值 (minVel)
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
              disabled={aiRunning}
              onClick={() => void onInstallAi()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3.5 py-1.5 font-medium hover:opacity-90 transition cursor-pointer disabled:opacity-50"
            >
              {aiInstalling ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Download className="w-3.5 h-3.5" />
              )}
              {aiStatus?.installed ? "重新安装" : "一键初始化安装"}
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
                {cancellingAi ? "取消中..." : "取消任务"}
              </button>
            )}
          </div>

          <button
            disabled={refreshingAi}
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
            刷新检测状态
          </button>
        </div>

        {/* Real-time AI Progress Bar */}
        {aiProgress && !aiProgress.done && (
          <div className="rounded-md border border-[var(--accent-primary)]/35 bg-[var(--accent-primary)]/5 p-3 space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--text-primary)]">
                {aiProgress.task === "install"
                  ? "正在初始化离线 AI 环境..."
                  : "正在执行离线 AI 分轨转谱..."}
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
                最近错误：{aiLastError}
              </span>
            </div>
            <button
              onClick={onDismissAiError}
              className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
              title="关闭错误提示"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </section>

      {/* Section 2: Steam PC 15-Key & 8-Key Binding Matrix + Self-Test */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Keyboard className="w-4 h-4 text-[var(--accent-primary)]" />
            Steam PC 物理键位映射（点击任意格子后按键盘即可重绑）
          </div>
          <select
            value={settings.keybindPresetName}
            onChange={(e) => {
              const preset = PRESETS_15[e.target.value];
              if (!preset) return;
              patchSettings((d) => {
                d.keybindPresetName = e.target.value;
                d.keys15 = [...preset.keys];
              });
            }}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs"
          >
            {Object.entries(PRESETS_15).map(([id, p]) => (
              <option key={id} value={id}>
                {p.label}
              </option>
            ))}
            <option value="custom">自定义键位</option>
          </select>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div>
            <div className="text-xs text-[var(--text-muted)] mb-2">
              15 键旋律乐器网格（3 × 5）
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
                      {active ? "按键..." : k}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <div className="text-xs text-[var(--text-muted)] mb-2">
              8 键打击乐 / 手碟网格（2 × 4）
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
                      鼓{idx}
                    </span>
                    <span className="text-xs font-semibold font-mono-num">
                      {active ? "按键..." : k}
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
              实机核对：点击后 3 秒内切回 Steam 光遇乐器界面，依次轻按各键验证映射无错位
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                disabled={testingGrid !== null}
                onClick={() => void handleRunKeyTest("15")}
                className="inline-flex items-center gap-1.5 rounded border border-[var(--accent-primary)] text-[var(--accent-primary)] px-3 py-1.5 font-medium hover:bg-[var(--accent-primary)]/10 transition cursor-pointer disabled:opacity-50"
              >
                <Play className="w-3.5 h-3.5" />
                3 秒后向游戏发送 15 键自检
              </button>
              <button
                disabled={testingGrid !== null}
                onClick={() => void handleRunKeyTest("8")}
                className="inline-flex items-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
              >
                <Play className="w-3.5 h-3.5" />
                3 秒后向游戏发送 8 键自检
              </button>
            </div>
          </div>

          {keyTestMsg && (
            <div className="rounded bg-[var(--bg-surface)] border border-[var(--accent-primary)]/30 px-3 py-2 text-xs text-[var(--text-primary)]">
              {keyTestMsg}
            </div>
          )}
        </div>
      </section>

      {/* Section 3: Audio Loopback, Offset & Humanize */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-4">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Sliders className="w-4 h-4 text-[var(--accent-primary)]" />
          WASAPI 音频回环、延迟偏移与拟人化配置
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          <div className="space-y-1.5">
            <label className="text-[var(--text-muted)] block">
              系统音频回环设备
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
              <option value="">默认系统输出设备</option>
              {audioDevices.map((dev) => (
                <option key={dev.id} value={dev.id}>
                  {dev.name} {dev.isDefault ? "(默认)" : ""}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <div className="flex justify-between">
              <span className="text-[var(--text-muted)]">
                留影音频对拍延迟偏移 (Offset)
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
              负值代表提前发键以抵消游戏音频与输入缓冲延迟（默认 -35ms）。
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
              开启拟人化微抖动（±{settings.humanize.onsetJitterMs}ms 起音 / ±
              {settings.humanize.durationJitterMs}ms 时长）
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
              仅在 {settings.targetProcessName} 前台激活时发键（防误打字）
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
                  `识别成功：${res.keyName} 大调 · 第 ${res.octave} 八度 (${res.f0Hz} Hz, 置信度 ${(res.confidence * 100).toFixed(1)}%)`
                );
              } catch (err) {
                setCalibMsg(String(err));
              } finally {
                setCalibrating(false);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded border border-[var(--accent-primary)] text-[var(--accent-primary)] px-3 py-1.5 font-medium hover:bg-[var(--accent-primary)]/10 cursor-pointer disabled:opacity-50"
          >
            <Mic className="w-3.5 h-3.5" />
            {calibrating
              ? "听音检测中..."
              : `测试听音校 Key (当前 ${KEY_NAMES[settings.sync.detectedSceneKey]})`}
          </button>
        </div>

        {calibMsg && (
          <div className="rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3 py-2 text-xs font-mono-num">
            {calibMsg}
          </div>
        )}
      </section>

      {/* Section 4: Global Hotkeys Reference */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-2">
        <div className="text-sm font-medium">全局热键规划</div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
          {[
            { label: "一键听音校 Key", key: settings.hotkeys.calibrateKey },
            { label: "展开 / 收起悬浮窗", key: settings.hotkeys.toggleOverlay },
            {
              label: "开始 / 暂停 / 待命监听",
              key: settings.hotkeys.playOrArm,
            },
            { label: "全局紧急停止", key: settings.hotkeys.emergencyStop },
            {
              label: "上一轴 / 下一轴",
              key: `${settings.hotkeys.prevTrack} / ${settings.hotkeys.nextTrack}`,
            },
            {
              label: "切换可视化跟练网格",
              key: settings.hotkeys.toggleGuide,
            },
          ].map((h) => (
            <div
              key={h.label}
              className="flex items-center justify-between rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
            >
              <span className="text-[var(--text-muted)]">{h.label}</span>
              <kbd className="font-mono-num font-semibold text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-muted)]">
                {h.key}
              </kbd>
            </div>
          ))}
        </div>
      </section>

      {/* Section 5: Diagnostics Logs & Data Directory */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Terminal className="w-4 h-4 text-[var(--accent-primary)]" />
            诊断日志与数据目录
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              onClick={() => void handleOpenDataDir()}
              className="inline-flex items-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
              打开数据目录（日志与采音）
            </button>
            <button
              disabled={loadingLogs}
              onClick={() => void handleRefreshLogs()}
              className="inline-flex items-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${loadingLogs ? "animate-spin" : ""}`}
              />
              刷新最近日志
            </button>
            <button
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
                  收起日志
                  <ChevronUp className="w-3.5 h-3.5" />
                </>
              ) : (
                <>
                  展开日志
                  <ChevronDown className="w-3.5 h-3.5" />
                </>
              )}
            </button>
          </div>
        </div>

        <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs flex items-center justify-between gap-2">
          <span className="text-[var(--text-muted)] shrink-0">本地数据目录:</span>
          <span className="font-mono-num truncate text-[var(--text-primary)]">
            {dataDirPath || "（仅 Tauri 桌面运行时可用）"}
          </span>
        </div>

        {diagMsg && (
          <div className="rounded bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
            {diagMsg}
          </div>
        )}

        {logsExpanded && (
          <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 max-h-64 overflow-y-auto font-mono-num text-[11px] leading-relaxed space-y-0.5">
            {logs.length === 0 ? (
              <div className="text-[var(--text-muted)]">
                暂无日志记录，点击「刷新最近日志」拉取最近 60 条运行日志。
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
    </div>
  );
};
