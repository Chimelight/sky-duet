import React, { useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  AudioLines,
  CheckCircle2,
  Cpu,
  Download,
  FileMusic,
  FolderUp,
  Loader2,
  Music2,
  Play,
  Search,
  Settings2,
  Sparkles,
  Star,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import {
  formatTimeMs,
  type AiProgressEvent,
  type AiTranscribeOptions,
  type AiTranscriberStatus,
  type SavedProjectMeta,
} from "../types";

interface LibraryPageProps {
  projects: SavedProjectMeta[];
  loading: boolean;
  aiStatus: AiTranscriberStatus | null;
  aiProgress: AiProgressEvent | null;
  aiLastError: string | null;
  aiInstallPrompt: { filename: string } | null;
  aiTranscribeOptions: AiTranscribeOptions;
  onChangeAiTranscribeOptions: (next: AiTranscribeOptions) => void;
  onInstallAiQuick: () => Promise<void>;
  onCancelAiTask: () => Promise<void>;
  onDismissAiPrompt: () => void;
  onDismissAiError: () => void;
  onOpenAiSettings: () => void;
  onImportFile: (file: File) => Promise<void>;
  onLoadDemo: () => Promise<void>;
  onOpenStudio: (projectId: string) => Promise<void>;
  onLaunchOverlay: (projectId: string) => Promise<void>;
  onToggleFavorite: (projectId: string) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
}

const STAGE_LABELS: Record<string, string> = {
  starting: "启动中",
  checking: "检查环境",
  downloading: "下载组件",
  installing: "安装依赖",
  verifying: "校验组件",
  decoding: "解码音频",
  separating: "AI 分轨",
  transcribing: "AI 扒谱",
  postprocess: "光遇过滤",
  importing: "入库分析",
};

function clampPercent(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(100, Math.round(val)));
}

function formatUpdatedAt(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const LibraryPage: React.FC<LibraryPageProps> = ({
  projects,
  loading,
  aiStatus,
  aiProgress,
  aiLastError,
  aiInstallPrompt,
  aiTranscribeOptions,
  onChangeAiTranscribeOptions,
  onInstallAiQuick,
  onCancelAiTask,
  onDismissAiPrompt,
  onDismissAiError,
  onOpenAiSettings,
  onImportFile,
  onLoadDemo,
  onOpenStudio,
  onLaunchOverlay,
  onToggleFavorite,
  onDeleteProject,
}) => {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "favorite" | "duet" | "solo">("all");
  const [dragging, setDragging] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [cancellingAi, setCancellingAi] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const aiRunning = Boolean(aiProgress && !aiProgress.done);
  const aiProgressPercent = aiProgress ? clampPercent(aiProgress.progress) : 0;
  const aiStageLabel = aiProgress
    ? STAGE_LABELS[aiProgress.stage] ?? aiProgress.stage
    : "";

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...projects]
      .filter((p) => {
        if (filter === "favorite" && !p.favorite) return false;
        if ((filter === "duet" || filter === "solo") && p.playMode !== filter) {
          return false;
        }
        if (q && !p.title.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
        return b.updatedAtMs - a.updatedAtMs;
      });
  }, [projects, filter, query]);

  const handleDrop = async (ev: React.DragEvent) => {
    ev.preventDefault();
    setDragging(false);
    const file = ev.dataTransfer.files?.[0];
    if (file) {
      await onImportFile(file);
    }
  };

  const handleAction = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    try {
      await fn();
    } finally {
      setBusyId((cur) => (cur === id ? null : cur));
    }
  };

  return (
    <div
      className="flex flex-col h-full gap-5 p-6 overflow-y-auto"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">曲库</h1>
          <p className="text-xs text-[var(--text-muted)] mt-0.5">
            支持直接拖入 MP3 / WAV / FLAC / M4A 歌曲（本地离线 AI 自动分轨转乐谱），以及 MIDI / Sky Studio 琴谱与 .skyduet 工程
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => void onLoadDemo()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 text-sm font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
          >
            <Sparkles className="w-4 h-4 text-[var(--accent-primary)]" />
            加载 F 大调三轨演示曲
          </button>

          <button
            onClick={() => fileRef.current?.click()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3.5 py-1.5 text-sm font-medium hover:opacity-90 transition cursor-pointer disabled:opacity-50"
          >
            <FolderUp className="w-4 h-4" />
            导入音频 / 曲谱
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".mp3,.wav,.flac,.m4a,.ogg,.mid,.midi,.json,.txt,.skyduet"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onImportFile(f);
              e.target.value = "";
            }}
          />
        </div>
      </div>

      {/* Live AI Progress Card */}
      {aiRunning && aiProgress && (
        <div className="rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-primary)]/5 p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Loader2 className="w-4 h-4 text-[var(--accent-primary)] animate-spin shrink-0" />
              <span className="text-sm font-semibold">
                {aiProgress.task === "install"
                  ? "正在初始化离线 AI 环境"
                  : "正在 AI 分轨转谱"}
              </span>
              {aiStageLabel && (
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--accent-primary)]/12 text-[var(--accent-primary)] font-medium">
                  {aiStageLabel}
                </span>
              )}
            </div>

            <div className="flex items-center gap-3">
              <span className="text-sm font-semibold font-mono-num text-[var(--accent-primary)]">
                {aiProgressPercent}%
              </span>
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
                className="inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-[var(--bg-card)] px-2.5 py-1 text-xs font-medium text-red-500 hover:bg-red-500/10 transition cursor-pointer disabled:opacity-50"
              >
                <X className="w-3.5 h-3.5" />
                {cancellingAi ? "取消中..." : "取消"}
              </button>
            </div>
          </div>

          <div className="h-2 w-full rounded-full bg-[var(--bg-muted)] overflow-hidden">
            <div
              className="h-full rounded-full bg-[var(--accent-primary)] transition-all duration-300"
              style={{ width: `${aiProgressPercent}%` }}
            />
          </div>

          <p className="text-xs text-[var(--text-muted)] leading-relaxed">
            {aiProgress.message}
          </p>
        </div>
      )}

      {/* Friendly Inline Prompt when dropping audio before AI setup */}
      {aiInstallPrompt && !aiRunning && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
            <div className="text-xs space-y-1 min-w-0">
              <div className="font-semibold text-[var(--text-primary)]">
                需要先启用本地离线 AI 扒谱模型，才能解析音频「{aiInstallPrompt.filename}」
              </div>
              <p className="text-[var(--text-muted)]">
                仅需初始化一次独立隔离环境（默认启用国内清华镜像源加速），完成后全程本地离线分轨转多轨乐谱，不上传任何音频。
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              onClick={() => void onInstallAiQuick()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3 py-1.5 text-xs font-medium hover:opacity-90 transition cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              一键开始安装
            </button>
            <button
              onClick={onOpenAiSettings}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer"
            >
              <Settings2 className="w-3.5 h-3.5" />
              调整安装选项
            </button>
            <button
              onClick={onDismissAiPrompt}
              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer"
              title="关闭提示"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Recent AI Task Error Banner */}
      {aiLastError && !aiRunning && (
        <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-4 py-3 flex items-start justify-between gap-3 text-xs">
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
            <div className="space-y-0.5 min-w-0">
              <div className="font-medium text-red-600 dark:text-red-400">
                离线 AI 任务提示
              </div>
              <div className="text-[var(--text-primary)]/90 break-words">
                {aiLastError}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={onOpenAiSettings}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[11px] font-medium hover:bg-[var(--bg-muted)] cursor-pointer"
            >
              查看 AI 设置
            </button>
            <button
              onClick={onDismissAiError}
              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              title="关闭"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Search & Mode Filter */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px] max-w-md">
          <Search className="w-4 h-4 text-[var(--text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索曲名..."
            className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] pl-9 pr-3 py-1.5 text-sm outline-none focus:border-[var(--accent-primary)]"
          />
        </div>

        <div className="inline-flex rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] p-0.5 text-xs">
          {(
            [
              { id: "all", label: `全部 (${projects.length})` },
              {
                id: "favorite",
                label: `已收藏 (${projects.filter((p) => p.favorite).length})`,
              },
              { id: "duet", label: "留影合奏" },
              { id: "solo", label: "公共独奏" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              onClick={() => setFilter(tab.id)}
              className={`px-3 py-1 rounded transition cursor-pointer ${
                filter === tab.id
                  ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Drag & Drop Banner + AI Audio Control Strip */}
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 overflow-hidden">
        <div
          onClick={() => fileRef.current?.click()}
          className={`p-5 text-center transition cursor-pointer border-b border-[var(--border-subtle)] ${
            dragging
              ? "bg-[var(--accent-primary)]/12 ring-2 ring-inset ring-[var(--accent-primary)]"
              : "hover:bg-[var(--bg-muted)]/40"
          }`}
        >
          <div className="flex items-center justify-center gap-2 text-[var(--accent-primary)] mb-1.5">
            <AudioLines className="w-5 h-5" />
            <FileMusic className="w-5 h-5 text-[var(--text-muted)]" />
          </div>
          <p className="text-sm font-medium">
            直接拖入 MP3 / WAV / FLAC / M4A 歌曲（本地离线 AI 自动分轨转乐谱），或 MIDI / Sky 琴谱
          </p>
          <p className="text-xs text-[var(--text-muted)] mt-1">
            支持 .mp3 / .wav / .flac / .m4a / .ogg 与 .mid / .json / .txt / .skyduet · 自动完成最优定调、多轨编配与 55 秒 Highlight 推荐
          </p>
        </div>

        {/* AI Audio Transcription Control Strip */}
        <div className="px-4 py-2.5 bg-[var(--bg-surface)]/70 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[var(--text-muted)] font-medium">
              AI 音频扒谱模式:
            </span>
            <div className="inline-flex rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] p-0.5">
              <button
                type="button"
                disabled={aiRunning}
                onClick={() =>
                  onChangeAiTranscribeOptions({
                    ...aiTranscribeOptions,
                    mode: "multitrack",
                  })
                }
                className={`px-2.5 py-1 rounded transition cursor-pointer disabled:opacity-60 ${
                  aiTranscribeOptions.mode === "multitrack"
                    ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                多轨分轴（人声+鼓+贝斯+伴奏，推荐）
              </button>
              <button
                type="button"
                disabled={aiRunning}
                onClick={() =>
                  onChangeAiTranscribeOptions({
                    ...aiTranscribeOptions,
                    mode: "fast",
                  })
                }
                className={`px-2.5 py-1 rounded transition cursor-pointer disabled:opacity-60 ${
                  aiTranscribeOptions.mode === "fast"
                    ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                极速单轨
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {aiStatus?.installed ? (
              <>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 px-2.5 py-1 font-medium">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  离线 AI 已就绪
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium border ${
                    aiStatus.gpuAvailable
                      ? "bg-[var(--accent-primary)]/10 text-[var(--accent-primary)] border-[var(--accent-primary)]/30"
                      : "bg-[var(--bg-muted)] text-[var(--text-muted)] border-[var(--border-subtle)]"
                  }`}
                >
                  {aiStatus.gpuAvailable ? (
                    <>
                      <Zap className="w-3 h-3" />
                      GPU 加速
                    </>
                  ) : (
                    <>
                      <Cpu className="w-3 h-3" />
                      CPU 模式
                    </>
                  )}
                </span>
                <button
                  type="button"
                  onClick={onOpenAiSettings}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer"
                  title="管理离线 AI 参数与组件"
                >
                  <Settings2 className="w-3 h-3" />
                  参数
                </button>
              </>
            ) : (
              <>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/12 text-amber-600 dark:text-amber-400 border border-amber-500/35 px-2.5 py-1 font-medium">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  {aiRunning ? "离线 AI 安装中" : "离线 AI 未安装"}
                </span>
                <button
                  type="button"
                  disabled={aiRunning}
                  onClick={() => void onInstallAiQuick()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-2.5 py-1 font-medium hover:opacity-90 transition cursor-pointer disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" />
                  一键启用本地 AI 模型
                </button>
                <button
                  type="button"
                  onClick={onOpenAiSettings}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer"
                  title="前往设置页调整镜像源或 CUDA 加速选项"
                >
                  <Settings2 className="w-3 h-3" />
                  安装选项
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Cards Grid */}
      {filtered.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center text-center py-12 text-[var(--text-muted)]">
          <Music2 className="w-10 h-10 mb-3 opacity-40" />
          <p className="text-sm">曲库暂无匹配曲目</p>
          <p className="text-xs mt-1">
            点击右上角「加载 F 大调三轨演示曲」或直接拖入一首 MIDI 开始体验
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {filtered.map((entry) => {
            const isBusy = busyId === entry.id;
            const confirmingDelete = confirmDeleteId === entry.id;
            return (
              <div
                key={entry.id}
                className={`rounded-lg border bg-[var(--bg-card)] p-4 flex flex-col justify-between gap-3 transition ${
                  entry.favorite
                    ? "border-amber-500/40 hover:border-amber-500/70"
                    : "border-[var(--border-subtle)] hover:border-[var(--accent-primary)]/50"
                }`}
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <h3
                      className="font-medium text-sm leading-snug line-clamp-1 flex-1"
                      title={entry.title}
                    >
                      {entry.title}
                    </h3>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        disabled={isBusy}
                        onClick={() =>
                          void handleAction(entry.id, () =>
                            onToggleFavorite(entry.id)
                          )
                        }
                        className={`p-1 rounded transition cursor-pointer ${
                          entry.favorite
                            ? "text-amber-500 hover:bg-amber-500/10"
                            : "text-[var(--text-muted)] hover:text-amber-500 hover:bg-[var(--bg-muted)]"
                        }`}
                        title={entry.favorite ? "取消收藏" : "收藏并置顶"}
                      >
                        <Star
                          className="w-3.5 h-3.5"
                          fill={entry.favorite ? "currentColor" : "none"}
                        />
                      </button>

                      {confirmingDelete ? (
                        <button
                          disabled={isBusy}
                          onClick={() => {
                            setConfirmDeleteId(null);
                            void handleAction(entry.id, () =>
                              onDeleteProject(entry.id)
                            );
                          }}
                          onMouseLeave={() => setConfirmDeleteId(null)}
                          className="px-1.5 py-0.5 rounded bg-red-500 text-white text-[10px] font-medium cursor-pointer"
                          title="再次点击确认删除"
                        >
                          确认删除
                        </button>
                      ) : (
                        <button
                          disabled={isBusy}
                          onClick={() => setConfirmDeleteId(entry.id)}
                          className="p-1 rounded text-[var(--text-muted)] hover:text-red-500 hover:bg-red-500/10 transition cursor-pointer"
                          title="删除工程"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 mt-2">
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--bg-muted)] text-[var(--text-muted)] font-medium">
                      {entry.playMode === "duet"
                        ? `留影 ${entry.trackCount} 轴`
                        : "公共独奏"}
                    </span>
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--accent-primary)]/10 text-[var(--accent-primary)] font-mono-num font-medium">
                      推荐 {entry.bestKeyName} 大调
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2 text-xs text-[var(--text-muted)] mt-2.5 font-mono-num">
                    <div className="flex items-center gap-1.5">
                      <span className="uppercase">{entry.sourceType}</span>
                      <span>·</span>
                      <span>{formatTimeMs(entry.durationMs)}</span>
                    </div>
                    {entry.updatedAtMs > 0 && (
                      <span className="text-[11px] opacity-80">
                        {formatUpdatedAt(entry.updatedAtMs)}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 pt-2 border-t border-[var(--border-subtle)]">
                  <button
                    disabled={isBusy || loading}
                    onClick={() =>
                      void handleAction(entry.id, () => onOpenStudio(entry.id))
                    }
                    className="flex-1 rounded-md border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                  >
                    进入编配台
                  </button>
                  <button
                    disabled={isBusy || loading}
                    onClick={() =>
                      void handleAction(entry.id, () =>
                        onLaunchOverlay(entry.id)
                      )
                    }
                    className="inline-flex items-center justify-center gap-1 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3 py-1.5 text-xs font-medium hover:opacity-90 transition cursor-pointer disabled:opacity-50"
                  >
                    <Play className="w-3.5 h-3.5" />
                    悬浮窗开弹
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
