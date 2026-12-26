import React, { useMemo, useRef, useState } from "react";
import {
  FileMusic,
  FolderUp,
  Music2,
  Play,
  Search,
  Sparkles,
  Star,
  Trash2,
} from "lucide-react";
import { formatTimeMs, type SavedProjectMeta } from "../types";

interface LibraryPageProps {
  projects: SavedProjectMeta[];
  loading: boolean;
  onImportFile: (file: File) => Promise<void>;
  onLoadDemo: () => Promise<void>;
  onOpenStudio: (projectId: string) => Promise<void>;
  onLaunchOverlay: (projectId: string) => Promise<void>;
  onToggleFavorite: (projectId: string) => Promise<void>;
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
            工程自动持久化至本地曲库；支持多轨 MIDI (.mid)、Sky Studio 琴谱 (.json / .txt) 与 SkyDuet 工程 (.skyduet)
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
            导入曲谱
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

      {/* Drag & Drop Banner */}
      <div
        className={`rounded-lg border-2 border-dashed p-5 text-center transition ${
          dragging
            ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/10"
            : "border-[var(--border-subtle)] bg-[var(--bg-card)]/60"
        }`}
      >
        <FileMusic className="w-6 h-6 mx-auto text-[var(--text-muted)] mb-1.5" />
        <p className="text-sm font-medium">
          拖拽 .mid / .json / .txt / .skyduet 文件到此处即可自动分轴解析并入库
        </p>
        <p className="text-xs text-[var(--text-muted)] mt-1">
          自动执行 12 调最优定调、15 键与 8 键鼓轨分离，以及 55 秒留影 Highlight 推荐
        </p>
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
