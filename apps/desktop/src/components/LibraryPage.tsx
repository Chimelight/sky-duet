import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  FileMusic,
  FolderUp,
  Loader2,
  Music2,
  Pencil,
  Play,
  Search,
  ShieldAlert,
  Sparkles,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { formatTimeMs, type SavedProjectMeta } from "../types";
import { useI18n } from "../lib/i18n";

interface LibraryPageProps {
  projects: SavedProjectMeta[];
  loading: boolean;
  isRunningAsAdmin?: boolean;
  onImportFile: (file: File) => Promise<void>;
  onImportNative?: () => Promise<void>;
  onLoadDemo: () => Promise<void>;
  onOpenStudio: (projectId: string) => Promise<void>;
  onLaunchOverlay: (projectId: string) => Promise<void>;
  onToggleFavorite: (projectId: string) => Promise<void>;
  onRenameProject: (projectId: string, newTitle: string) => Promise<boolean>;
  onDeleteProject: (projectId: string) => Promise<void>;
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
  isRunningAsAdmin = false,
  onImportFile,
  onImportNative,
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
  const fileRef = useRef<HTMLInputElement>(null);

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

  const triggerImportPicker = () => {
    if (loading) return;
    if (onImportNative) {
      void onImportNative();
      return;
    }
    fileRef.current?.click();
  };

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
            onClick={triggerImportPicker}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3.5 py-1.5 text-sm font-medium hover:opacity-90 transition cursor-pointer disabled:opacity-50"
          >
            <FolderUp className="w-4 h-4" />
            {t("library.importButton")}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".mid,.midi,.json,.txt,.skyduet"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onImportFile(f);
              e.target.value = "";
            }}
          />
        </div>
      </div>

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

      {/* Drag & Drop Score Import Banner */}
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 overflow-hidden">
        <div
          onClick={triggerImportPicker}
          className={`p-5 text-center transition ${
            loading ? "opacity-60 cursor-not-allowed" : "cursor-pointer"
          } ${
            dragging
              ? "bg-[var(--accent-primary)]/12 ring-2 ring-inset ring-[var(--accent-primary)]"
              : "hover:bg-[var(--bg-muted)]/40"
          }`}
        >
          <div className="flex items-center justify-center gap-2 text-[var(--accent-primary)] mb-1.5">
            <FileMusic className="w-5 h-5" />
          </div>
          <p className="text-sm font-medium">
            {isRunningAsAdmin
              ? t("library.dropzone.adminTitle")
              : t("library.dropzone.title")}
          </p>
          <p className="text-xs text-[var(--text-muted)] mt-1">
            {t("library.dropzone.subtitle")}
          </p>
          {isRunningAsAdmin && (
            <div
              data-testid="library-admin-uipi-hint"
              className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-300"
            >
              <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
              <span>{t("library.dropzone.adminHint")}</span>
            </div>
          )}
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
