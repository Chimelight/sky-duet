import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  FileMusic,
  FolderInput,
  FolderUp,
  Layers,
  Loader2,
  Music2,
  Pencil,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  Star,
  Trash2,
  X,
} from "lucide-react";
import {
  formatTimeMs,
  type ArrangementMetaUpdate,
  type InstrumentProfile,
  type SavedProjectMeta,
} from "../types";
import { groupProjectsBySong, type SongGroup } from "../lib/songLibrary";
import { resolveInstrument } from "../lib/instrumentResolve";
import { useI18n } from "../lib/i18n";
import { InstrumentIcon } from "./InstrumentIcon";

interface LibraryPageProps {
  projects: SavedProjectMeta[];
  instruments?: InstrumentProfile[];
  customInstrumentIcons?: Record<string, string>;
  loading: boolean;
  refreshing?: boolean;
  isRunningAsAdmin?: boolean;
  onRefreshLibrary?: () => Promise<void>;
  onImportFile: (file: File) => Promise<void>;
  onImportNative?: () => Promise<void>;
  onLoadDemo: () => Promise<void>;
  onOpenStudio: (projectId: string) => Promise<void>;
  onLaunchOverlay: (projectId: string) => Promise<void>;
  onToggleFavorite: (projectId: string) => Promise<void>;
  onToggleSongFavorite?: (songId: string) => Promise<void>;
  onRenameProject: (projectId: string, newTitle: string) => Promise<boolean>;
  onRenameSong?: (songId: string, newTitle: string) => Promise<boolean>;
  onUpdateArrangementMeta?: (
    projectId: string,
    update: ArrangementMetaUpdate
  ) => Promise<boolean>;
  onDeleteProject: (projectId: string) => Promise<void>;
}

const EMPTY_INSTRUMENTS: InstrumentProfile[] = [];
const EMPTY_CUSTOM_ICONS: Record<string, string> = {};

function formatUpdatedAt(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function allocateStandaloneSongId(
  arrangementId: string,
  currentSongId: string,
  existingSongIds: Set<string>
): string {
  if (arrangementId !== currentSongId && !existingSongIds.has(arrangementId)) {
    return arrangementId;
  }
  const base = `${arrangementId}_song`;
  if (!existingSongIds.has(base)) return base;
  let seq = 2;
  while (existingSongIds.has(`${base}_${seq}`)) {
    seq += 1;
  }
  return `${base}_${seq}`;
}

export const LibraryPage: React.FC<LibraryPageProps> = ({
  projects,
  instruments = EMPTY_INSTRUMENTS,
  customInstrumentIcons = EMPTY_CUSTOM_ICONS,
  loading,
  refreshing = false,
  isRunningAsAdmin = false,
  onRefreshLibrary,
  onImportFile,
  onImportNative,
  onLoadDemo,
  onOpenStudio,
  onLaunchOverlay,
  onToggleFavorite,
  onToggleSongFavorite,
  onRenameProject,
  onRenameSong,
  onUpdateArrangementMeta,
  onDeleteProject,
}) => {
  const { t, instrumentName } = useI18n();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "favorite">("all");
  const [dragging, setDragging] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [editingSongId, setEditingSongId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renamingSongId, setRenamingSongId] = useState<string | null>(null);
  const [selectedArrBySong, setSelectedArrBySong] = useState<
    Record<string, string>
  >({});
  const [organizingArrId, setOrganizingArrId] = useState<string | null>(null);
  const [draftArrLabel, setDraftArrLabel] = useState("");
  const [draftTargetSongId, setDraftTargetSongId] = useState("");
  const [savingArrMeta, setSavingArrMeta] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const instMap = useMemo(
    () => new Map(instruments.map((inst) => [inst.id, inst])),
    [instruments]
  );

  const songGroups = useMemo(() => groupProjectsBySong(projects), [projects]);

  const existingSongIds = useMemo(
    () => new Set(songGroups.map((g) => g.songId)),
    [songGroups]
  );

  const filteredSongs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return songGroups.filter((song) => {
      if (filter === "favorite" && !song.favorite) return false;
      if (!q) return true;
      if (song.songTitle.toLowerCase().includes(q)) return true;
      if (song.artist && song.artist.toLowerCase().includes(q)) return true;
      return song.arrangements.some((arr) => {
        if (arr.title.toLowerCase().includes(q)) return true;
        if (arr.arrangementLabel?.toLowerCase().includes(q)) return true;
        if (arr.bestKeyName.toLowerCase().includes(q)) return true;
        return (arr.primaryInstruments ?? []).some((instId) => {
          const inst = resolveInstrument(instMap, instId);
          return (
            instId.toLowerCase().includes(q) ||
            instrumentName(inst, instId).toLowerCase().includes(q)
          );
        });
      });
    });
  }, [songGroups, filter, query, instMap, instrumentName]);

  // Clear inline rename state if the edited song is removed or filtered out
  useEffect(() => {
    if (editingSongId === null) return;
    const stillVisible =
      songGroups.some((s) => s.songId === editingSongId) &&
      filteredSongs.some((s) => s.songId === editingSongId);
    if (!stillVisible) {
      setEditingSongId(null);
      setDraftTitle("");
      setRenameError(null);
    }
  }, [editingSongId, songGroups, filteredSongs]);

  // Clear inline arrangement organizer if that arrangement disappears
  useEffect(() => {
    if (organizingArrId === null) return;
    if (!projects.some((p) => p.id === organizingArrId)) {
      setOrganizingArrId(null);
      setDraftArrLabel("");
      setDraftTargetSongId("");
    }
  }, [organizingArrId, projects]);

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

  const handleAction = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key);
    try {
      await fn();
    } finally {
      setBusyKey((cur) => (cur === key ? null : cur));
    }
  };

  const startRename = (song: SongGroup) => {
    if (renamingSongId !== null) return;
    setConfirmDeleteId(null);
    setOrganizingArrId(null);
    setEditingSongId(song.songId);
    setDraftTitle(song.songTitle);
    setRenameError(null);
  };

  const cancelRename = () => {
    if (renamingSongId !== null) return;
    setEditingSongId(null);
    setDraftTitle("");
    setRenameError(null);
  };

  const submitRename = async (song: SongGroup) => {
    if (renamingSongId !== null) return;
    const trimmed = draftTitle.trim();
    if (!trimmed) {
      setRenameError(t("library.card.renameEmptyError"));
      return;
    }
    if (trimmed === song.songTitle) {
      setEditingSongId(null);
      setDraftTitle("");
      setRenameError(null);
      return;
    }
    setRenameError(null);
    setRenamingSongId(song.songId);
    try {
      const ok = onRenameSong
        ? await onRenameSong(song.songId, trimmed)
        : await onRenameProject(song.arrangements[0].id, trimmed);
      if (ok) {
        setEditingSongId((cur) => (cur === song.songId ? null : cur));
        setDraftTitle("");
        setRenameError(null);
      }
    } catch {
      // Caller surfaces toast; keep inline editor open for retry or cancel
    } finally {
      setRenamingSongId((cur) => (cur === song.songId ? null : cur));
    }
  };

  const openOrganizePanel = (song: SongGroup, arr: SavedProjectMeta) => {
    if (savingArrMeta) return;
    setConfirmDeleteId(null);
    setEditingSongId(null);
    if (organizingArrId === arr.id) {
      setOrganizingArrId(null);
      return;
    }
    setOrganizingArrId(arr.id);
    setDraftArrLabel(arr.arrangementLabel ?? "");
    setDraftTargetSongId(song.songId);
  };

  const cancelOrganizePanel = () => {
    if (savingArrMeta) return;
    setOrganizingArrId(null);
    setDraftArrLabel("");
    setDraftTargetSongId("");
  };

  const submitOrganizePanel = async (
    song: SongGroup,
    arr: SavedProjectMeta
  ) => {
    if (!onUpdateArrangementMeta || savingArrMeta) return;
    const trimmedLabel = draftArrLabel.trim();
    const currentLabel = (arr.arrangementLabel ?? "").trim();
    const update: ArrangementMetaUpdate = {};

    if (draftTargetSongId && draftTargetSongId !== song.songId) {
      update.songId = draftTargetSongId;
    }
    if (trimmedLabel !== currentLabel) {
      update.arrangementLabel = trimmedLabel.length > 0 ? trimmedLabel : null;
    }

    if (update.songId === undefined && update.arrangementLabel === undefined) {
      setOrganizingArrId(null);
      return;
    }

    setSavingArrMeta(true);
    try {
      const ok = await onUpdateArrangementMeta(arr.id, update);
      if (ok) {
        setOrganizingArrId(null);
        setDraftArrLabel("");
        setDraftTargetSongId("");
      }
    } finally {
      setSavingArrMeta(false);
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
          {onRefreshLibrary && (
            <button
              type="button"
              data-testid="library-refresh-btn"
              onClick={() => void onRefreshLibrary()}
              disabled={loading || refreshing}
              title={t("library.refreshTooltip")}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 text-sm font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
            >
              <RefreshCw
                className={`w-4 h-4 text-[var(--accent-primary)] ${
                  refreshing ? "animate-spin" : ""
                }`}
              />
              {t("library.refreshButton")}
            </button>
          )}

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

      {/* Search & Favorite Filter (Song-level, no solo/duet wall) */}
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
                label: t("library.filter.all", { count: songGroups.length }),
              },
              {
                id: "favorite",
                label: t("library.filter.favorite", {
                  count: songGroups.filter((s) => s.favorite).length,
                }),
              },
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

      {/* Song-Aggregated Cards Grid */}
      {filteredSongs.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center text-center py-12 text-[var(--text-muted)]">
          <Music2 className="w-10 h-10 mb-3 opacity-40" />
          <p className="text-sm">{t("library.empty.title")}</p>
          <p className="text-xs mt-1">{t("library.empty.desc")}</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {filteredSongs.map((song) => {
            const isEditing = editingSongId === song.songId;
            const isRenaming = renamingSongId === song.songId;
            const selectedArr =
              song.arrangements.find(
                (a) => a.id === selectedArrBySong[song.songId]
              ) ?? song.arrangements[0];
            const isBusy =
              busyKey === song.songId ||
              busyKey === selectedArr.id ||
              isRenaming ||
              (savingArrMeta && organizingArrId === selectedArr.id);
            const confirmingDelete = confirmDeleteId === selectedArr.id;
            const isOrganizing = organizingArrId === selectedArr.id;
            const hasMultipleVersions = song.arrangements.length > 1;
            const primaryInsts = selectedArr.primaryInstruments ?? [];
            const otherSongs = songGroups.filter(
              (g) => g.songId !== song.songId
            );
            const standaloneSplitId = hasMultipleVersions
              ? allocateStandaloneSongId(
                  selectedArr.id,
                  song.songId,
                  existingSongIds
                )
              : null;

            return (
              <div
                key={song.songId}
                data-testid={`library-song-card-${song.songId}`}
                className={`rounded-lg border bg-[var(--bg-card)] p-4 flex flex-col justify-between gap-3 transition ${
                  song.favorite
                    ? "border-amber-500/40 hover:border-amber-500/70"
                    : "border-[var(--border-subtle)] hover:border-[var(--accent-primary)]/50"
                }`}
              >
                <div className="space-y-2.5">
                  {/* Song Title & Song-Level Actions */}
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
                          data-testid={`library-rename-input-${song.songId}`}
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
                              void submitRename(song);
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
                          onClick={() => void submitRename(song)}
                          data-testid={`library-rename-save-${song.songId}`}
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
                          data-testid={`library-rename-cancel-${song.songId}`}
                          title={t("library.card.renameCancelTooltip")}
                          className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      {renameError && (
                        <p
                          data-testid={`library-rename-error-${song.songId}`}
                          className="text-[11px] text-red-500"
                        >
                          {renameError}
                        </p>
                      )}
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <h3
                            className="font-medium text-sm leading-snug line-clamp-1"
                            title={song.songTitle}
                            data-testid={`library-card-title-${song.songId}`}
                          >
                            {song.songTitle}
                          </h3>
                          {hasMultipleVersions && (
                            <span
                              data-testid={`library-version-count-${song.songId}`}
                              className="shrink-0 inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded-full bg-[var(--accent-primary)]/12 text-[var(--accent-primary)] font-medium"
                            >
                              <Layers className="w-2.5 h-2.5" />
                              {t("library.card.versionCount", {
                                count: song.arrangements.length,
                              })}
                            </span>
                          )}
                        </div>
                        {song.artist && (
                          <p className="text-[11px] text-[var(--text-muted)] truncate mt-0.5">
                            {song.artist}
                          </p>
                        )}
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={isBusy || renamingSongId !== null}
                          onClick={() => startRename(song)}
                          data-testid={`library-rename-btn-${song.songId}`}
                          className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                          title={t("library.card.renameTooltip")}
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>

                        {onUpdateArrangementMeta && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => openOrganizePanel(song, selectedArr)}
                            data-testid={`library-arrange-meta-btn-${selectedArr.id}`}
                            className={`p-1 rounded transition cursor-pointer disabled:opacity-50 ${
                              isOrganizing
                                ? "text-[var(--accent-primary)] bg-[var(--accent-primary)]/12"
                                : "text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--bg-muted)]"
                            }`}
                            title={t("library.arrangement.manageTooltip")}
                          >
                            <FolderInput className="w-3.5 h-3.5" />
                          </button>
                        )}

                        <button
                          type="button"
                          disabled={isBusy}
                          data-testid={`library-favorite-btn-${song.songId}`}
                          onClick={() =>
                            void handleAction(song.songId, () =>
                              onToggleSongFavorite
                                ? onToggleSongFavorite(song.songId)
                                : onToggleFavorite(selectedArr.id)
                            )
                          }
                          className={`p-1 rounded transition cursor-pointer ${
                            song.favorite
                              ? "text-amber-500 hover:bg-amber-500/10"
                              : "text-[var(--text-muted)] hover:text-amber-500 hover:bg-[var(--bg-muted)]"
                          }`}
                          title={
                            song.favorite
                              ? t("library.card.unfavoriteTooltip")
                              : t("library.card.favoriteTooltip")
                          }
                        >
                          <Star
                            className="w-3.5 h-3.5"
                            fill={song.favorite ? "currentColor" : "none"}
                          />
                        </button>

                        {confirmingDelete ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            data-testid={`library-confirm-delete-btn-${selectedArr.id}`}
                            onClick={() => {
                              setConfirmDeleteId(null);
                              void handleAction(selectedArr.id, () =>
                                onDeleteProject(selectedArr.id)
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
                            type="button"
                            disabled={isBusy}
                            data-testid={`library-delete-btn-${selectedArr.id}`}
                            onClick={() => setConfirmDeleteId(selectedArr.id)}
                            className="p-1 rounded text-[var(--text-muted)] hover:text-red-500 hover:bg-red-500/10 transition cursor-pointer"
                            title={
                              hasMultipleVersions
                                ? t("library.arrangement.deleteVersionTooltip")
                                : t("library.card.deleteTooltip")
                            }
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Multi-Arrangement Switcher Pills inside Song Card */}
                  {hasMultipleVersions && (
                    <div
                      data-testid={`library-song-versions-${song.songId}`}
                      className="flex flex-wrap gap-1"
                    >
                      {song.arrangements.map((arr) => {
                        const isSelected = arr.id === selectedArr.id;
                        const label =
                          arr.arrangementLabel?.trim() ||
                          t("library.arrangement.defaultLabel");
                        return (
                          <button
                            key={arr.id}
                            type="button"
                            data-testid={`library-version-pill-${arr.id}`}
                            aria-pressed={isSelected}
                            onClick={() => {
                              setConfirmDeleteId(null);
                              setSelectedArrBySong((prev) => ({
                                ...prev,
                                [song.songId]: arr.id,
                              }));
                            }}
                            className={`text-[11px] px-2 py-0.5 rounded-md border transition cursor-pointer max-w-full truncate ${
                              isSelected
                                ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/12 text-[var(--accent-primary)] font-medium"
                                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            }`}
                            title={label}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {/* Selected Arrangement Metadata Badges & Instrumentation */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {!hasMultipleVersions &&
                      selectedArr.arrangementLabel?.trim() && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--accent-primary)]/12 text-[var(--accent-primary)] font-medium">
                          {selectedArr.arrangementLabel.trim()}
                        </span>
                      )}
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--bg-muted)] text-[var(--text-muted)] font-medium">
                      {selectedArr.trackCount <= 1
                        ? t("library.card.trackCountSingle")
                        : t("library.card.trackCountMulti", {
                            count: selectedArr.trackCount,
                          })}
                    </span>
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--accent-primary)]/10 text-[var(--accent-primary)] font-mono-num font-medium">
                      {t("library.card.recommendedKey", {
                        key: selectedArr.bestKeyName,
                      })}
                    </span>
                  </div>

                  {primaryInsts.length > 0 && (
                    <div
                      data-testid={`library-card-instruments-${selectedArr.id}`}
                      className="flex flex-wrap items-center gap-1.5"
                    >
                      {primaryInsts.slice(0, 3).map((instId) => {
                        const inst = resolveInstrument(instMap, instId);
                        return (
                          <span
                            key={instId}
                            className="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-secondary)] max-w-[140px]"
                            title={instrumentName(inst, instId)}
                          >
                            <InstrumentIcon
                              instrument={inst}
                              customIconUrl={
                                inst ? customInstrumentIcons[inst.id] : undefined
                              }
                              size="xs"
                            />
                            <span className="truncate">
                              {instrumentName(inst, instId)}
                            </span>
                          </span>
                        );
                      })}
                    </div>
                  )}

                  {/* Lightweight Inline Group / Arrangement Label Editor */}
                  {isOrganizing && onUpdateArrangementMeta && (
                    <div
                      data-testid={`library-arrange-meta-panel-${selectedArr.id}`}
                      className="rounded-md border border-[var(--accent-primary)]/40 bg-[var(--bg-surface)] p-2.5 space-y-2 text-xs"
                    >
                      <div className="space-y-1">
                        <label className="block text-[11px] text-[var(--text-muted)]">
                          {t("library.arrangement.labelTitle")}
                        </label>
                        <input
                          type="text"
                          value={draftArrLabel}
                          maxLength={60}
                          disabled={savingArrMeta}
                          placeholder={t(
                            "library.arrangement.labelPlaceholder"
                          )}
                          data-testid={`library-arrange-label-input-${selectedArr.id}`}
                          onChange={(e) => setDraftArrLabel(e.target.value)}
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
                              void submitOrganizePanel(song, selectedArr);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              cancelOrganizePanel();
                            }
                          }}
                          className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-xs outline-none focus:border-[var(--accent-primary)]"
                        />
                      </div>

                      {(otherSongs.length > 0 || standaloneSplitId) && (
                        <div className="space-y-1">
                          <label className="block text-[11px] text-[var(--text-muted)]">
                            {t("library.arrangement.songGroupTitle")}
                          </label>
                          <select
                            value={draftTargetSongId}
                            disabled={savingArrMeta}
                            data-testid={`library-arrange-song-select-${selectedArr.id}`}
                            onChange={(e) =>
                              setDraftTargetSongId(e.target.value)
                            }
                            className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-xs outline-none focus:border-[var(--accent-primary)]"
                          >
                            <option value={song.songId}>
                              {t("library.arrangement.keepCurrentSong", {
                                title: song.songTitle,
                              })}
                            </option>
                            {standaloneSplitId && (
                              <option value={standaloneSplitId}>
                                {t("library.arrangement.splitStandalone")}
                              </option>
                            )}
                            {otherSongs.map((other) => (
                              <option key={other.songId} value={other.songId}>
                                {other.songTitle}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      <div className="flex items-center justify-end gap-1.5 pt-0.5">
                        <button
                          type="button"
                          disabled={savingArrMeta}
                          onClick={cancelOrganizePanel}
                          data-testid={`library-arrange-meta-cancel-${selectedArr.id}`}
                          className="px-2 py-1 rounded border border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-50"
                        >
                          {t("library.arrangement.cancel")}
                        </button>
                        <button
                          type="button"
                          disabled={savingArrMeta}
                          onClick={() =>
                            void submitOrganizePanel(song, selectedArr)
                          }
                          data-testid={`library-arrange-meta-save-${selectedArr.id}`}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] text-[11px] font-medium hover:opacity-90 cursor-pointer disabled:opacity-50"
                        >
                          {savingArrMeta && (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          )}
                          {t("library.arrangement.save")}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 text-xs text-[var(--text-muted)] font-mono-num">
                    <div className="flex items-center gap-1.5">
                      <span className="uppercase">
                        {selectedArr.sourceType}
                      </span>
                      <span>·</span>
                      <span>{formatTimeMs(selectedArr.durationMs)}</span>
                    </div>
                    {selectedArr.updatedAtMs > 0 && (
                      <span className="text-[11px] opacity-80">
                        {formatUpdatedAt(selectedArr.updatedAtMs)}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 pt-2 border-t border-[var(--border-subtle)]">
                  <button
                    disabled={isBusy || loading}
                    onClick={() =>
                      void handleAction(selectedArr.id, () =>
                        onOpenStudio(selectedArr.id)
                      )
                    }
                    className="flex-1 rounded-md border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                  >
                    {t("library.card.openStudio")}
                  </button>
                  <button
                    disabled={isBusy || loading}
                    onClick={() =>
                      void handleAction(selectedArr.id, () =>
                        onLaunchOverlay(selectedArr.id)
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
