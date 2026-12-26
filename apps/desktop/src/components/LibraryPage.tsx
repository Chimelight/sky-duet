import React, { useRef, useState } from "react";
import {
  FileMusic,
  FolderUp,
  Layers,
  Music2,
  Play,
  Search,
  Sparkles,
} from "lucide-react";
import { formatTimeMs, type ProjectAnalysisResponse } from "../types";

export interface LibraryEntry {
  id: string;
  title: string;
  sourceType: string;
  durationMs: number;
  trackCount: number;
  playMode: "solo" | "duet";
  bestKeyName: string;
  analysis: ProjectAnalysisResponse;
}

interface LibraryPageProps {
  entries: LibraryEntry[];
  loading: boolean;
  onImportFile: (file: File) => Promise<void>;
  onLoadDemo: () => Promise<void>;
  onOpenStudio: (entry: LibraryEntry) => void;
  onLaunchOverlay: (entry: LibraryEntry) => void;
}

export const LibraryPage: React.FC<LibraryPageProps> = ({
  entries,
  loading,
  onImportFile,
  onLoadDemo,
  onOpenStudio,
  onLaunchOverlay,
}) => {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "solo" | "duet">("all");
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const filtered = entries.filter((e) => {
    if (filter !== "all" && e.playMode !== filter) return false;
    if (query.trim() && !e.title.toLowerCase().includes(query.trim().toLowerCase())) {
      return false;
    }
    return true;
  });

  const handleDrop = async (ev: React.DragEvent) => {
    ev.preventDefault();
    setDragging(false);
    const file = ev.dataTransfer.files?.[0];
    if (file) {
      await onImportFile(file);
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
            支持多轨 MIDI (.mid)、Sky Studio 琴谱 (.json / .txt) 与 SkyDuet 工程 (.skyduet)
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
          {(["all", "duet", "solo"] as const).map((tab) => (
            <button
              key={tab}
              onClick={() => setFilter(tab)}
              className={`px-3 py-1 rounded transition cursor-pointer ${
                filter === tab
                  ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {tab === "all" ? "全部" : tab === "duet" ? "留影合奏" : "公共独奏"}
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
        <p className="text-sm font-medium">拖拽 .mid / .json / .txt 文件到此处即可自动分轴解析</p>
        <p className="text-xs text-[var(--text-muted)] mt-1">
          自动执行 12 调最优定调、15 键与 8 键鼓轨分离，以及 55 秒留影 Highlight 推荐
        </p>
      </div>

      {/* Cards Grid */}
      {filtered.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center text-center py-12 text-[var(--text-muted)]">
          <Music2 className="w-10 h-10 mb-3 opacity-40" />
          <p className="text-sm">曲库暂无匹配曲目</p>
          <p className="text-xs mt-1">点击右上角「加载 F 大调三轨演示曲」或直接拖入一首 MIDI 开始体验</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {filtered.map((entry) => (
            <div
              key={entry.id}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 flex flex-col justify-between gap-3 hover:border-[var(--accent-primary)]/50 transition"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <h3 className="font-medium text-sm leading-snug line-clamp-1">
                    {entry.title}
                  </h3>
                  <span className="shrink-0 text-[11px] px-2 py-0.5 rounded-full bg-[var(--bg-muted)] text-[var(--text-muted)] font-medium">
                    {entry.playMode === "duet" ? `留影 ${entry.trackCount} 轴` : "公共独奏"}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] mt-2 font-mono-num">
                  <span className="uppercase">{entry.sourceType}</span>
                  <span>·</span>
                  <span>{formatTimeMs(entry.durationMs)}</span>
                  <span>·</span>
                  <span>推荐 {entry.bestKeyName} 大调</span>
                </div>
                {entry.analysis.highlights[0] && (
                  <p className="text-xs text-[var(--text-muted)] mt-2 line-clamp-1">
                    <Layers className="w-3.5 h-3.5 inline mr-1 text-[var(--accent-primary)]" />
                    推荐高潮 {formatTimeMs(entry.analysis.highlights[0].startMs)}–
                    {formatTimeMs(entry.analysis.highlights[0].endMs)}
                  </p>
                )}
              </div>

              <div className="flex items-center gap-2 pt-2 border-t border-[var(--border-subtle)]">
                <button
                  onClick={() => onOpenStudio(entry)}
                  className="flex-1 rounded-md border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer"
                >
                  进入编配台
                </button>
                <button
                  onClick={() => onLaunchOverlay(entry)}
                  className="inline-flex items-center justify-center gap-1 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3 py-1.5 text-xs font-medium hover:opacity-90 transition cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" />
                  悬浮窗开弹
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
