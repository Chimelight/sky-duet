import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  AudioLines,
  Check,
  CheckCircle2,
  Cpu,
  Download,
  FileMusic,
  FolderUp,
  Loader2,
  Music2,
  Pencil,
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
import { useI18n, type TranslationKey } from "../lib/i18n";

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
  onRenameProject: (projectId: string, newTitle: string) => Promise<boolean>;
  onDeleteProject: (projectId: string) => Promise<void>;
}

const STAGE_KEYS: Record<string, TranslationKey> = {
  starting: "library.aiStage.starting",
  checking: "library.aiStage.checking",
  downloading: "library.aiStage.downloading",
  installing: "library.aiStage.installing",
  verifying: "library.aiStage.verifying",
  decoding: "library.aiStage.decoding",
  separating: "library.aiStage.separating",
  transcribing: "library.aiStage.transcribing",
  postprocess: "library.aiStage.postprocess",
  importing: "library.aiStage.importing",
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
  onRenameProject,
  onDeleteProject,
}) => {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "favorite" | "duet" | "solo">(
    "all"
  );
  const [dragging, setDragging] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [cancellingAi, setCancellingAi] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const aiRunning = Boolean(aiProgress && !aiProgress.done);
  const aiProgressPercent = aiProgress ? clampPercent(aiProgress.progress) : 0;
  const aiStageLabel = aiProgress
    ? STAGE_KEYS[aiProgress.stage]
      ? t(STAGE_KEYS[aiProgress.stage])
      : aiProgress.stage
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

  // Clear inline rename state if the edited project is removed or filtered out
  useEffect(() => {
    if (editingId === null) return;
    const stillVisible =
      projects.some((p) => p.id === editingId) &&
      filtered.some((p) => p.id === editingId);
    if (!stillVisible) {
      setEditingId(null);
      setDraftTitle("");
      setRenameError(null);
    }
  }, [editingId, projects, filtered]);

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

  const startRename = (entry: SavedProjectMeta) => {
    if (renamingId !== null) return;
    setConfirmDeleteId(null);
    setEditingId(entry.id);
    setDraftTitle(entry.title);
    setRenameError(null);
  };

  const cancelRename = () => {
    if (renamingId !== null) return;
    setEditingId(null);
    setDraftTitle("");
    setRenameError(null);
  };

  const submitRename = async (entry: SavedProjectMeta) => {
    if (renamingId !== null) return;
    const trimmed = draftTitle.trim();
    if (!trimmed) {
      setRenameError(t("library.card.renameEmptyError"));
      return;
    }
    if (trimmed === entry.title) {
      setEditingId(null);
      setDraftTitle("");
      setRenameError(null);
      return;
    }
    setRenameError(null);
    setRenamingId(entry.id);
    try {
      const ok = await onRenameProject(entry.id, trimmed);
      if (ok) {
        setEditingId((cur) => (cur === entry.id ? null : cur));
        setDraftTitle("");
        setRenameError(null);
      }
    } catch {
      // Caller surfaces toast; keep inline editor open for retry or cancel
    } finally {
      setRenamingId((cur) => (cur === entry.id ? null : cur));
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
          <h1 className="text-xl font-semibold tracking-tight">
            {t("library.title")}
          </h1>
          <p className="text-xs text-[var(--text-muted)] mt-0.5">
            {t("library.subtitle")}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => void onLoadDemo()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 text-sm font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
          >
            <Sparkles className="w-4 h-4 text-[var(--accent-primary)]" />
            {t("library.loadDemo")}
          </button>

          <button
            onClick={() => fileRef.current?.click()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3.5 py-1.5 text-sm font-medium hover:opacity-90 transition cursor-pointer disabled:opacity-50"
          >
            <FolderUp className="w-4 h-4" />
            {t("library.importButton")}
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
                  ? t("library.aiProgress.installingTitle")
                  : t("library.aiProgress.transcribingTitle")}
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
                {cancellingAi ? t("common.cancelling") : t("common.cancel")}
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
                {t("library.aiPrompt.title", {
                  filename: aiInstallPrompt.filename,
                })}
              </div>
              <p className="text-[var(--text-muted)]">
                {t("library.aiPrompt.desc")}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              onClick={() => void onInstallAiQuick()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3 py-1.5 text-xs font-medium hover:opacity-90 transition cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              {t("library.aiPrompt.installQuick")}
            </button>
            <button
              onClick={onOpenAiSettings}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer"
            >
              <Settings2 className="w-3.5 h-3.5" />
              {t("library.aiPrompt.configure")}
            </button>
            <button
              onClick={onDismissAiPrompt}
              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer"
              title={t("library.aiPrompt.dismiss")}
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
                {t("library.aiError.title")}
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
              {t("library.aiError.openSettings")}
            </button>
            <button
              onClick={onDismissAiError}
              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              title={t("common.close")}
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
            placeholder={t("library.searchPlaceholder")}
            className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] pl-9 pr-3 py-1.5 text-sm outline-none focus:border-[var(--accent-primary)]"
          />
        </div>

        <div className="inline-flex rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] p-0.5 text-xs">
          {(
            [
              {
                id: "all",
                label: t("library.filter.all", { count: projects.length }),
              },
              {
                id: "favorite",
                label: t("library.filter.favorite", {
                  count: projects.filter((p) => p.favorite).length,
                }),
              },
              { id: "duet", label: t("library.filter.duet") },
              { id: "solo", label: t("library.filter.solo") },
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
          <p className="text-sm font-medium">{t("library.dropzone.title")}</p>
          <p className="text-xs text-[var(--text-muted)] mt-1">
            {t("library.dropzone.subtitle")}
          </p>
        </div>

        {/* AI Audio Transcription Control Strip */}
        <div className="px-4 py-2.5 bg-[var(--bg-surface)]/70 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[var(--text-muted)] font-medium">
              {t("library.aiStrip.modeLabel")}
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
                {t("library.aiStrip.modeMultitrack")}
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
                {t("library.aiStrip.modeFast")}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {aiStatus?.installed ? (
              <>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 px-2.5 py-1 font-medium">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {t("library.aiStrip.statusReady")}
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
                      {t("library.aiStrip.gpuAccel")}
                    </>
                  ) : (
                    <>
                      <Cpu className="w-3 h-3" />
                      {t("library.aiStrip.cpuMode")}
                    </>
                  )}
                </span>
                <button
                  type="button"
                  onClick={onOpenAiSettings}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer"
                  title={t("library.aiStrip.paramsTooltip")}
                >
                  <Settings2 className="w-3 h-3" />
                  {t("library.aiStrip.params")}
                </button>
              </>
            ) : (
              <>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/12 text-amber-600 dark:text-amber-400 border border-amber-500/35 px-2.5 py-1 font-medium">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  {aiRunning
                    ? t("library.aiStrip.statusInstalling")
                    : t("library.aiStrip.statusNotInstalled")}
                </span>
                <button
                  type="button"
                  disabled={aiRunning}
                  onClick={() => void onInstallAiQuick()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-2.5 py-1 font-medium hover:opacity-90 transition cursor-pointer disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" />
                  {t("library.aiStrip.enableQuick")}
                </button>
                <button
                  type="button"
                  onClick={onOpenAiSettings}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer"
                  title={t("library.aiStrip.installOptionsTooltip")}
                >
                  <Settings2 className="w-3 h-3" />
                  {t("library.aiStrip.installOptions")}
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
          <p className="text-sm">{t("library.empty.title")}</p>
          <p className="text-xs mt-1">{t("library.empty.desc")}</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {filtered.map((entry) => {
            const isEditing = editingId === entry.id;
            const isRenaming = renamingId === entry.id;
            const isBusy = busyId === entry.id || isRenaming;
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
                  {isEditing ? (
                    <div className="space-y-1">
                      <div className="flex items-center gap-1">
                        <input
                          type="text"
                          value={draftTitle}
                          maxLength={120}
                          autoFocus
                          disabled={isRenaming}
                          placeholder={t("library.card.renamePlaceholder")}
                          data-testid={`library-rename-input-${entry.id}`}
                          onChange={(e) => {
                            setDraftTitle(e.target.value);
                            if (renameError) setRenameError(null);
                          }}
                          onKeyDown={(e) => {
                            if (
                              e.nativeEvent.isComposing ||
                              e.keyCode === 229 ||
                              e.nativeEvent.keyCode === 229
                            ) {
                              return;
                            }
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void submitRename(entry);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              cancelRename();
                            }
                          }}
                          className="flex-1 min-w-0 rounded border border-[var(--accent-primary)] bg-[var(--bg-surface)] px-2 py-0.5 text-sm outline-none disabled:opacity-60"
                        />
                        <button
                          type="button"
                          disabled={isRenaming}
                          onClick={() => void submitRename(entry)}
                          data-testid={`library-rename-save-${entry.id}`}
                          title={t("library.card.renameSaveTooltip")}
                          className="p-1 rounded text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10 transition cursor-pointer disabled:opacity-50"
                        >
                          {isRenaming ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Check className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={isRenaming}
                          onClick={cancelRename}
                          data-testid={`library-rename-cancel-${entry.id}`}
                          title={t("library.card.renameCancelTooltip")}
                          className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      {renameError && (
                        <p
                          data-testid={`library-rename-error-${entry.id}`}
                          className="text-[11px] text-red-500"
                        >
                          {renameError}
                        </p>
                      )}
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-2">
                      <h3
                        className="font-medium text-sm leading-snug line-clamp-1 flex-1"
                        title={entry.title}
                        data-testid={`library-card-title-${entry.id}`}
                      >
                        {entry.title}
                      </h3>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={isBusy || renamingId !== null}
                          onClick={() => startRename(entry)}
                          data-testid={`library-rename-btn-${entry.id}`}
                          className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                          title={t("library.card.renameTooltip")}
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>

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
                          title={
                            entry.favorite
                              ? t("library.card.unfavoriteTooltip")
                              : t("library.card.favoriteTooltip")
                          }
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
                            title={t("library.card.confirmDeleteTooltip")}
                          >
                            {t("library.card.confirmDelete")}
                          </button>
                        ) : (
                          <button
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteId(entry.id)}
                            className="p-1 rounded text-[var(--text-muted)] hover:text-red-500 hover:bg-red-500/10 transition cursor-pointer"
                            title={t("library.card.deleteTooltip")}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5 mt-2">
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--bg-muted)] text-[var(--text-muted)] font-medium">
                      {entry.playMode === "duet"
                        ? t("library.card.badgeDuet", {
                            count: entry.trackCount,
                          })
                        : t("library.card.badgeSolo")}
                    </span>
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--accent-primary)]/10 text-[var(--accent-primary)] font-mono-num font-medium">
                      {t("library.card.recommendedKey", {
                        key: entry.bestKeyName,
                      })}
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
                    {t("library.card.openStudio")}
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
                    {t("library.card.launchOverlay")}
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
