import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Copy,
  Download,
  Drum,
  ExternalLink,
  Layers,
  Merge,
  Play,
  Save,
  Scissors,
  Square,
  Trash2,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  DEFAULT_DRUM_PAD_LABELS,
  DEFAULT_GM_DRUM_MAP,
  KEY_NAMES,
  formatTimeMs,
  type DrumInstrumentProfile,
  type DrumSimplifyLevel,
  type InstrumentProfile,
  type MappedEvent,
  type MappingMode,
  type MelodyToDrumStrategy,
  type ProjectAnalysisResponse,
  type SkyDuetProject,
  type Track,
} from "../types";
import { auditionEngine } from "../lib/audioEngine";

interface StudioPageProps {
  analysis: ProjectAnalysisResponse | null;
  instruments: InstrumentProfile[];
  sampledIds: Set<string>;
  drumProfiles: Record<string, DrumInstrumentProfile>;
  onUpdateProject: (project: SkyDuetProject) => Promise<void>;
  onSplitTrack: (trackId: string) => Promise<void>;
  onDuplicateTrack: (trackId: string) => Promise<void>;
  onMergeTracks: (trackIds: string[]) => Promise<void>;
  onExportProject: () => Promise<void>;
  onSaveDrumProfile: (profile: DrumInstrumentProfile) => Promise<void>;
  onOpenOverlay: () => void;
}

const GM_DRUM_LABELS: Array<{ gm: number; label: string }> = [
  { gm: 36, label: "底鼓 (Kick)" },
  { gm: 38, label: "军鼓 (Snare)" },
  { gm: 37, label: "鼓边 (Rim)" },
  { gm: 41, label: "低通鼓 (Low Tom)" },
  { gm: 42, label: "闭镲 (Closed Hat)" },
  { gm: 46, label: "开镲 / 吊镲" },
  { gm: 45, label: "中通鼓 (Mid Tom)" },
  { gm: 48, label: "高通鼓 (High Tom)" },
];

interface MiniPianoRollSvgProps {
  events: MappedEvent[];
  totalMs: number;
  maxKeyIndex: number;
  isDrum: boolean;
  muted: boolean;
}

const MiniPianoRollSvg: React.FC<MiniPianoRollSvgProps> = React.memo(
  ({ events, totalMs, maxKeyIndex, isDrum, muted }) => {
    const safeTotal = Math.max(1000, totalMs);
    const keySpan = Math.max(1, maxKeyIndex);
    const noteHeight = maxKeyIndex <= 7 ? 3.4 : 2.2;

    return (
      <svg
        viewBox="0 0 1000 36"
        preserveAspectRatio="none"
        className={`w-full h-full block ${muted ? "opacity-35" : "opacity-100"}`}
      >
        {/* Subtle quarter-grid vertical guides */}
        <line
          x1="250"
          y1="0"
          x2="250"
          y2="36"
          stroke="currentColor"
          strokeOpacity="0.08"
          strokeWidth="1"
        />
        <line
          x1="500"
          y1="0"
          x2="500"
          y2="36"
          stroke="currentColor"
          strokeOpacity="0.1"
          strokeWidth="1"
        />
        <line
          x1="750"
          y1="0"
          x2="750"
          y2="36"
          stroke="currentColor"
          strokeOpacity="0.08"
          strokeWidth="1"
        />

        {events.map((ev, idx) => {
          const x = (ev.timeMs / safeTotal) * 1000;
          const w = Math.max(
            2.4,
            (Math.max(50, ev.durationMs) / safeTotal) * 1000
          );
          const clampedKey = Math.max(0, Math.min(keySpan, ev.keyIndex));
          const y = 31 - (clampedKey / keySpan) * 28;
          const fill =
            ev.wasFolded || ev.wasAccidental
              ? "#f59e0b"
              : isDrum
                ? "#10b981"
                : "var(--accent-primary)";
          return (
            <rect
              key={idx}
              x={x}
              y={y}
              width={w}
              height={noteHeight}
              rx={0.8}
              fill={fill}
              fillOpacity={0.88}
            />
          );
        })}
      </svg>
    );
  }
);

MiniPianoRollSvg.displayName = "MiniPianoRollSvg";

export const StudioPage: React.FC<StudioPageProps> = ({
  analysis,
  instruments,
  sampledIds,
  drumProfiles,
  onUpdateProject,
  onSplitTrack,
  onDuplicateTrack,
  onMergeTracks,
  onExportProject,
  onSaveDrumProfile,
  onOpenOverlay,
}) => {
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const [checkedMergeIds, setCheckedMergeIds] = useState<string[]>([]);
  const [soloTrackId, setSoloTrackId] = useState<string | null>(null);
  const [auditionPlaying, setAuditionPlaying] = useState(false);
  const [auditionMs, setAuditionMs] = useState(0);
  const [speed, setSpeed] = useState(1.0);
  const [exporting, setExporting] = useState(false);
  const [savingDrumProfile, setSavingDrumProfile] = useState(false);

  const project = analysis?.project ?? null;

  const activeTrack: Track | null = useMemo(() => {
    if (!project || project.tracks.length === 0) return null;
    return (
      project.tracks.find((t) => t.id === selectedTrackId) ?? project.tracks[0]
    );
  }, [project, selectedTrackId]);

  const activeReport = useMemo(() => {
    if (!analysis || !activeTrack) return null;
    return (
      analysis.mappedTracks.find((r) => r.trackId === activeTrack.id) ?? null
    );
  }, [analysis, activeTrack]);

  useEffect(() => {
    return () => {
      auditionEngine.stop();
    };
  }, []);

  if (!analysis || !project) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-[var(--text-muted)] p-8 text-center">
        <Layers className="w-10 h-10 mb-3 opacity-40" />
        <p className="text-sm font-medium text-[var(--text-primary)]">
          尚未打开工程
        </p>
        <p className="text-xs mt-1">
          请先前往左侧「曲库」导入 MIDI/琴谱，或加载内置演示曲。
        </p>
      </div>
    );
  }

  const instMap = new Map(instruments.map((i) => [i.id, i]));
  const totalDuration = Math.max(1, project.meta.durationMs);
  const clipDuration = Math.max(
    1000,
    project.duetClip.endMs - project.duetClip.startMs
  );
  const stripWindowMs = Math.max(
    1000,
    project.playMode === "duet" ? clipDuration : project.meta.durationMs
  );
  const playheadScoreMs = auditionMs * speed;

  const mutateProject = (fn: (draft: SkyDuetProject) => void) => {
    const draft: SkyDuetProject = JSON.parse(JSON.stringify(project));
    fn(draft);
    void onUpdateProject(draft);
  };

  const handleToggleAudition = async () => {
    if (auditionPlaying) {
      auditionEngine.stop();
      setAuditionPlaying(false);
      setAuditionMs(0);
      return;
    }

    if (project.playMode === "solo" && analysis.soloMixdownReport) {
      const piano = instMap.get("piano_standard") ?? instruments[0];
      await auditionEngine.startMixdown(
        [{ report: analysis.soloMixdownReport, inst: piano, muted: false }],
        project.tuning.targetKey,
        speed,
        (ms, isPlaying) => {
          setAuditionMs(ms);
          setAuditionPlaying(isPlaying);
        }
      );
      return;
    }

    const items = analysis.mappedTracks.map((rep) => {
      const tr = project.tracks.find((t) => t.id === rep.trackId);
      const inst = instMap.get(rep.instrumentId) ?? instruments[0];
      const muted = soloTrackId
        ? rep.trackId !== soloTrackId
        : Boolean(tr?.muted);
      return { report: rep, inst, muted };
    });

    await auditionEngine.startMixdown(
      items,
      project.tuning.targetKey,
      speed,
      (ms, isPlaying) => {
        setAuditionMs(ms);
        setAuditionPlaying(isPlaying);
      }
    );
  };

  const updateTrackMapping = (patch: Partial<Track["mapping"]>) => {
    if (!activeTrack) return;
    mutateProject((draft) => {
      const tr = draft.tracks.find((t) => t.id === activeTrack.id);
      if (!tr) return;
      tr.mapping = { ...tr.mapping, ...patch };
    });
  };

  const handleInstrumentChange = (newInstId: string) => {
    const inst = instMap.get(newInstId);
    if (!inst || !activeTrack) return;
    let nextMode: MappingMode = activeTrack.mapping.mode;
    if (inst.archetype === "unpitched_8key_percussion") {
      nextMode =
        activeTrack.sourceKind === "gm_percussion"
          ? "gm_drum_8key"
          : "melody_to_drum_8key";
    } else if (inst.archetype === "pitched_8key") {
      nextMode = "pitched_8key";
    } else {
      nextMode = "melody_15key";
    }

    const savedDrum = drumProfiles[newInstId];
    updateTrackMapping({
      targetInstrumentId: newInstId,
      mode: nextMode,
      drumMap:
        nextMode === "gm_drum_8key" && savedDrum
          ? { ...savedDrum.gmDrumMap }
          : activeTrack.mapping.drumMap,
      melodyToDrumStrategy:
        nextMode === "melody_to_drum_8key"
          ? activeTrack.mapping.melodyToDrumStrategy ?? "pitch_buckets"
          : activeTrack.mapping.melodyToDrumStrategy,
    });
  };

  const activeDrumProfile = activeTrack
    ? drumProfiles[activeTrack.mapping.targetInstrumentId]
    : undefined;
  const activeDrumPadLabels: [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ] = activeDrumProfile?.padLabels ?? DEFAULT_DRUM_PAD_LABELS;

  const resolveEffectiveDrumMap = (tr: Track): Record<number, number> => ({
    ...DEFAULT_GM_DRUM_MAP,
    ...(drumProfiles[tr.mapping.targetInstrumentId]?.gmDrumMap ?? {}),
    ...(tr.mapping.drumMap ?? {}),
  });

  const handleSaveCurrentDrumProfile = async () => {
    if (!activeTrack) return;
    setSavingDrumProfile(true);
    try {
      const effectiveMap = resolveEffectiveDrumMap(activeTrack);
      await onSaveDrumProfile({
        instrumentId: activeTrack.mapping.targetInstrumentId,
        padLabels: [...activeDrumPadLabels] as [
          string,
          string,
          string,
          string,
          string,
          string,
          string,
          string,
        ],
        gmDrumMap: effectiveMap,
      });
    } finally {
      setSavingDrumProfile(false);
    }
  };

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* Top Project Bar */}
      <header className="shrink-0 flex flex-wrap items-center justify-between gap-3 px-5 py-3 border-b border-[var(--border-subtle)] bg-[var(--bg-card)]">
        <div className="flex items-center gap-3 min-w-0">
          <h2 className="font-semibold text-sm truncate">{project.meta.title}</h2>
          <span className="text-xs text-[var(--text-muted)] font-mono-num shrink-0">
            {project.meta.bpm} BPM · {formatTimeMs(project.meta.durationMs)}
          </span>
        </div>

        {/* Mode Switcher */}
        <div className="inline-flex rounded-md border border-[var(--border-subtle)] bg-[var(--bg-muted)] p-0.5 text-xs">
          <button
            onClick={() => mutateProject((d) => (d.playMode = "solo"))}
            className={`px-3 py-1 rounded transition cursor-pointer ${
              project.playMode === "solo"
                ? "bg-[var(--bg-card)] text-[var(--text-primary)] shadow-xs font-medium"
                : "text-[var(--text-muted)]"
            }`}
          >
            公共独奏（无时长上限）
          </button>
          <button
            onClick={() => mutateProject((d) => (d.playMode = "duet"))}
            className={`px-3 py-1 rounded transition cursor-pointer ${
              project.playMode === "duet"
                ? "bg-[var(--bg-card)] text-[var(--text-primary)] shadow-xs font-medium"
                : "text-[var(--text-muted)]"
            }`}
          >
            留影合奏（{Math.round(project.duetClip.maxLimitMs / 1000)}s 窗）
          </button>
        </div>

        {/* Key Tuning & Export */}
        <div className="flex items-center gap-2 text-xs">
          <span className="text-[var(--text-muted)]">目标大调:</span>
          <select
            value={project.tuning.targetKey}
            onChange={(e) =>
              mutateProject(
                (d) => (d.tuning.targetKey = Number(e.target.value))
              )
            }
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs font-mono-num"
          >
            {KEY_NAMES.map((k, idx) => (
              <option key={k} value={idx}>
                {k} 大调
                {idx === analysis.bestKey
                  ? ` (推荐 ${Math.round(analysis.bestHitRate * 100)}%)`
                  : ""}
              </option>
            ))}
          </select>

          <button
            disabled={exporting}
            onClick={async () => {
              setExporting(true);
              try {
                await onExportProject();
              } finally {
                setExporting(false);
              }
            }}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
            title="导出当前完整分轴与映射工程为 .skyduet 文件"
          >
            <Download className="w-3.5 h-3.5" />
            导出 .skyduet
          </button>
        </div>
      </header>

      {/* Main Split Workspace */}
      <div className="flex-1 flex overflow-hidden">
        {/* Left: Highlight Slicer + Multi-Track Timeline */}
        <div className="flex-1 flex flex-col overflow-hidden border-r border-[var(--border-subtle)]">
          {/* Duet Highlight Slicer Panel */}
          {project.playMode === "duet" ? (
            <div className="shrink-0 p-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-medium">
                  <span>留影时间窗 & 自动 Highlight 推荐</span>
                  <span className="text-[var(--text-muted)] font-mono-num">
                    ({formatTimeMs(project.duetClip.startMs)} –{" "}
                    {formatTimeMs(project.duetClip.endMs)}, 有效{" "}
                    {Math.round(clipDuration / 1000)}s)
                  </span>
                </div>
                <div className="flex items-center gap-1.5 text-xs">
                  <span className="text-[var(--text-muted)]">留影上限:</span>
                  {[60_000, 30_000].map((lim) => (
                    <button
                      key={lim}
                      onClick={() =>
                        mutateProject((d) => {
                          d.duetClip.maxLimitMs = lim;
                          const win =
                            lim -
                            d.duetClip.leadBufferMs -
                            d.duetClip.tailBufferMs;
                          d.duetClip.endMs = Math.min(
                            d.meta.durationMs,
                            d.duetClip.startMs + win
                          );
                        })
                      }
                      className={`px-2 py-0.5 rounded border text-xs cursor-pointer ${
                        project.duetClip.maxLimitMs === lim
                          ? "border-[var(--accent-primary)] text-[var(--accent-primary)] bg-[var(--accent-primary)]/10"
                          : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                      }`}
                    >
                      {lim / 1000}s
                    </button>
                  ))}
                </div>
              </div>

              {/* Top 3 Highlight Pills */}
              <div className="flex flex-wrap gap-2">
                {analysis.highlights.map((h) => {
                  const isActive =
                    h.startMs === project.duetClip.startMs &&
                    h.endMs === project.duetClip.endMs;
                  return (
                    <button
                      key={h.rank}
                      onClick={() =>
                        mutateProject((d) => {
                          d.duetClip.startMs = h.startMs;
                          d.duetClip.endMs = h.endMs;
                        })
                      }
                      className={`text-left rounded-md border px-2.5 py-1.5 text-xs transition cursor-pointer ${
                        isActive
                          ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/10"
                          : "border-[var(--border-subtle)] bg-[var(--bg-card)] hover:bg-[var(--bg-muted)]"
                      }`}
                    >
                      <div className="font-medium font-mono-num">
                        #{h.rank} {formatTimeMs(h.startMs)}–
                        {formatTimeMs(h.endMs)}{" "}
                        <span className="text-[var(--accent-primary)]">
                          ({Math.round(h.totalScore * 100)}分)
                        </span>
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)] line-clamp-1">
                        {h.reason}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Visual Clip Range Bar */}
              <div className="space-y-1.5">
                <div className="relative h-6 rounded bg-[var(--bg-muted)] overflow-hidden border border-[var(--border-subtle)]">
                  <div
                    className="absolute top-0 bottom-0 bg-[var(--accent-primary)]/25 border-x-2 border-[var(--accent-primary)]"
                    style={{
                      left: `${(project.duetClip.startMs / totalDuration) * 100}%`,
                      width: `${Math.max(4, (clipDuration / totalDuration) * 100)}%`,
                    }}
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-mono-num">
                  <span>起点调整:</span>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(0, project.meta.durationMs - clipDuration)}
                    step={1000}
                    value={project.duetClip.startMs}
                    onChange={(e) => {
                      const s = Number(e.target.value);
                      mutateProject((d) => {
                        d.duetClip.startMs = s;
                        d.duetClip.endMs = Math.min(
                          d.meta.durationMs,
                          s + clipDuration
                        );
                      });
                    }}
                    className="flex-1 mx-3 accent-[var(--accent-primary)]"
                  />
                  <span>
                    {formatTimeMs(project.duetClip.startMs)} /{" "}
                    {formatTimeMs(project.meta.durationMs)}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div className="shrink-0 px-4 py-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-between text-xs">
              <span>
                <strong>公共现场完整独奏模式</strong>
                ：已自动将选中的旋律轨按主旋律优先合并为单条 15 键独奏轨（上限 4
                并发键，共{" "}
                <span className="font-mono-num font-semibold">
                  {analysis.soloMixdownReport?.mappedNotes ?? 0}
                </span>{" "}
                音符）。
              </span>
            </div>
          )}

          {/* Track List Toolbar */}
          <div className="shrink-0 flex items-center justify-between px-4 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-card)] text-xs">
            <span className="font-medium">
              演奏轴列表（共 {project.tracks.length} 轨，含迷你音符卷帘预览）
            </span>
            <div className="flex items-center gap-1.5">
              {activeTrack && activeTrack.sourceKind === "pitched" && (
                <button
                  onClick={() => void onSplitTrack(activeTrack.id)}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 hover:bg-[var(--bg-muted)] cursor-pointer"
                  title="将单轨钢琴谱智能拆为主旋律 / 低音 / 和声"
                >
                  <Scissors className="w-3.5 h-3.5" />
                  智能拆轴
                </button>
              )}
              {activeTrack && (
                <button
                  onClick={() => void onDuplicateTrack(activeTrack.id)}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 hover:bg-[var(--bg-muted)] cursor-pointer"
                  title="无损复制当前轨道（例如复制主旋律改绑鼓或小提琴）"
                >
                  <Copy className="w-3.5 h-3.5" />
                  复制轴
                </button>
              )}
              {checkedMergeIds.length >= 2 && (
                <button
                  onClick={async () => {
                    await onMergeTracks(checkedMergeIds);
                    setCheckedMergeIds([]);
                  }}
                  className="inline-flex items-center gap-1 rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-2 py-1 cursor-pointer"
                >
                  <Merge className="w-3.5 h-3.5" />
                  合并已选 ({checkedMergeIds.length})
                </button>
              )}
            </div>
          </div>

          {/* Tracks Rows with Mini Piano Roll Strip */}
          <div className="flex-1 overflow-y-auto divide-y divide-[var(--border-subtle)]">
            {project.tracks.map((tr) => {
              const rep = analysis.mappedTracks.find((r) => r.trackId === tr.id);
              const inst = instMap.get(tr.mapping.targetInstrumentId);
              const isSelected = activeTrack?.id === tr.id;
              const isSampled = sampledIds.has(tr.mapping.targetInstrumentId);
              const isDrumMode =
                tr.mapping.mode === "gm_drum_8key" ||
                tr.mapping.mode === "melody_to_drum_8key";
              const is8Key = isDrumMode || tr.mapping.mode === "pitched_8key";
              const events = rep?.events ?? [];
              const maxEventEnd =
                events.length > 0
                  ? Math.max(...events.map((e) => e.timeMs + e.durationMs))
                  : 0;
              const rowTotalMs = Math.max(stripWindowMs, maxEventEnd);
              const isEffectivelyMuted = soloTrackId
                ? tr.id !== soloTrackId
                : tr.muted;
              const playheadPct = Math.max(
                0,
                Math.min(100, (playheadScoreMs / rowTotalMs) * 100)
              );

              return (
                <div
                  key={tr.id}
                  onClick={() => setSelectedTrackId(tr.id)}
                  className={`px-4 py-3 cursor-pointer transition space-y-2 ${
                    isSelected
                      ? "bg-[var(--accent-primary)]/8 border-l-2 border-l-[var(--accent-primary)]"
                      : "hover:bg-[var(--bg-muted)]/50"
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      checked={checkedMergeIds.includes(tr.id)}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        setCheckedMergeIds((prev) =>
                          e.target.checked
                            ? [...prev, tr.id]
                            : prev.filter((id) => id !== tr.id)
                        );
                      }}
                      className="accent-[var(--accent-primary)]"
                    />

                    <div className="w-16 shrink-0">
                      <span
                        className={`inline-block text-[11px] px-1.5 py-0.5 rounded font-mono-num font-medium ${
                          tr.isAnchorTrack
                            ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)]"
                            : "bg-[var(--bg-muted)] text-[var(--text-muted)]"
                        }`}
                      >
                        {tr.isAnchorTrack ? "录1基准" : `录${tr.recordOrder}`}
                      </span>
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium truncate">
                          {tr.name}
                        </span>
                        <span className="text-[11px] px-1.5 py-0.5 rounded border border-[var(--border-subtle)] text-[var(--text-muted)]">
                          {inst?.nameZh ?? tr.mapping.targetInstrumentId}
                        </span>
                        {isDrumMode && (
                          <span className="inline-flex items-center gap-0.5 text-[11px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                            <Drum className="w-3 h-3" />
                            {tr.mapping.mode === "melody_to_drum_8key"
                              ? "旋律转8键鼓"
                              : "8键鼓"}
                          </span>
                        )}
                        {isSampled && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-500">
                            实机真音
                          </span>
                        )}
                      </div>

                      <div className="mt-1 flex items-center gap-3 text-[11px] text-[var(--text-muted)] font-mono-num">
                        <span>有效音符: {rep?.mappedNotes ?? 0}</span>
                        {rep && rep.foldRatio > 0 && (
                          <span className="text-amber-500">
                            折叠: {Math.round(rep.foldRatio * 100)}%
                          </span>
                        )}
                        <span>首音: {rep?.firstNoteMs ?? 0}ms</span>
                      </div>
                    </div>

                    {/* Mute / Solo / Delete */}
                    <div
                      className="flex items-center gap-1 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        onClick={() =>
                          mutateProject((d) => {
                            const target = d.tracks.find((x) => x.id === tr.id);
                            if (target) target.muted = !target.muted;
                          })
                        }
                        className={`p-1.5 rounded border text-xs cursor-pointer ${
                          tr.muted
                            ? "border-red-500/40 bg-red-500/10 text-red-500"
                            : "border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                        title="静音 (M)"
                      >
                        {tr.muted ? (
                          <VolumeX className="w-3.5 h-3.5" />
                        ) : (
                          <Volume2 className="w-3.5 h-3.5" />
                        )}
                      </button>
                      <button
                        onClick={() =>
                          setSoloTrackId((prev) => (prev === tr.id ? null : tr.id))
                        }
                        className={`px-2 py-1 rounded border text-xs font-mono-num cursor-pointer ${
                          soloTrackId === tr.id
                            ? "border-amber-500 bg-amber-500/15 text-amber-500 font-semibold"
                            : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                        }`}
                        title="独奏试听 (S)"
                      >
                        S
                      </button>
                      {project.tracks.length > 1 && (
                        <button
                          onClick={() =>
                            mutateProject((d) => {
                              d.tracks = d.tracks.filter((x) => x.id !== tr.id);
                            })
                          }
                          className="p-1.5 rounded border border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-red-500 cursor-pointer"
                          title="删除此轴"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Mini Piano Roll Strip */}
                  <div className="relative h-9 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
                    {events.length > 0 ? (
                      <MiniPianoRollSvg
                        events={events}
                        totalMs={rowTotalMs}
                        maxKeyIndex={is8Key ? 7 : 14}
                        isDrum={isDrumMode}
                        muted={isEffectivelyMuted}
                      />
                    ) : (
                      <div className="h-full flex items-center justify-center text-[10px] text-[var(--text-muted)]">
                        {project.playMode === "duet"
                          ? "当前留影切片内无音符"
                          : "暂无已映射音符"}
                      </div>
                    )}

                    {/* Live Red Audition Playhead */}
                    {(auditionPlaying || auditionMs > 0) &&
                      !isEffectivelyMuted && (
                        <div
                          className="pointer-events-none absolute top-0 bottom-0 w-[1.5px] bg-red-500 shadow-[0_0_6px_rgba(239,68,68,0.85)]"
                          style={{ left: `${playheadPct}%` }}
                        />
                      )}

                    <span className="pointer-events-none absolute right-1.5 bottom-0.5 text-[9px] font-mono-num text-[var(--text-muted)]/75">
                      {project.playMode === "duet"
                        ? `切片 ${formatTimeMs(clipDuration)}`
                        : formatTimeMs(rowTotalMs)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Bottom Audition & Launch Overlay Bar */}
          <footer className="shrink-0 flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-card)]">
            <div className="flex items-center gap-3">
              <button
                onClick={() => void handleToggleAudition()}
                className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3.5 py-1.5 text-xs font-medium hover:opacity-90 cursor-pointer"
              >
                {auditionPlaying ? (
                  <>
                    <Square className="w-3.5 h-3.5" />
                    停止试听
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5" />
                    本地混音试听
                  </>
                )}
              </button>
              <span className="text-xs font-mono-num text-[var(--text-muted)]">
                {formatTimeMs(playheadScoreMs)} /{" "}
                {formatTimeMs(
                  project.playMode === "duet"
                    ? clipDuration
                    : project.meta.durationMs
                )}
              </span>
              <select
                value={speed}
                onChange={(e) => setSpeed(Number(e.target.value))}
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs font-mono-num"
              >
                {[0.75, 0.9, 1.0, 1.1, 1.25].map((s) => (
                  <option key={s} value={s}>
                    {s.toFixed(2)}x
                  </option>
                ))}
              </select>
            </div>

            <button
              onClick={onOpenOverlay}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--accent-primary)] text-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-medium hover:bg-[var(--accent-primary)]/10 cursor-pointer"
            >
              切入游戏悬浮窗录制
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
          </footer>
        </div>

        {/* Right: Single-Track Dynamic Inspector */}
        <aside className="w-80 shrink-0 bg-[var(--bg-card)] p-4 overflow-y-auto space-y-4">
          {activeTrack && activeReport ? (
            <>
              <div>
                <div className="text-xs text-[var(--text-muted)]">
                  当前选中轴
                </div>
                <input
                  value={activeTrack.name}
                  onChange={(e) => {
                    const val = e.target.value;
                    mutateProject((d) => {
                      const tr = d.tracks.find((x) => x.id === activeTrack.id);
                      if (tr) tr.name = val;
                    });
                  }}
                  className="mt-1 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-sm font-medium outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              {/* Target Instrument Selector */}
              <div className="space-y-1.5">
                <label className="text-xs font-medium block">
                  绑定光遇乐器
                </label>
                <select
                  value={activeTrack.mapping.targetInstrumentId}
                  onChange={(e) => handleInstrumentChange(e.target.value)}
                  className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs"
                >
                  {instruments.map((inst) => (
                    <option key={inst.id} value={inst.id}>
                      {inst.nameZh} ({inst.keyCount}键
                      {inst.supportsSustain ? "·延音" : ""}
                      {sampledIds.has(inst.id) ? "·已自采" : ""})
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-[var(--text-muted)]">
                  可随时将任意主旋律轴改绑为「预言鼓 / 常规手鼓」实现全鼓敲主旋律，原始音符无损保留。
                </p>
              </div>

              {/* Dynamic Mode Controls */}
              {activeTrack.mapping.mode === "gm_drum_8key" ||
              activeTrack.mapping.mode === "melody_to_drum_8key" ? (
                <div className="space-y-3 pt-2 border-t border-[var(--border-subtle)]">
                  {/* Bound Drum 8-Key Pad Labels Preview */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium">当前鼓 8 键听感档案</span>
                      <span className="text-[10px] text-[var(--text-muted)]">
                        {activeDrumProfile ? "已标定" : "默认档案"}
                      </span>
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {activeDrumPadLabels.map((lbl, idx) => {
                        const drumInst = instMap.get(
                          activeTrack.mapping.targetInstrumentId
                        );
                        return (
                          <button
                            key={idx}
                            onClick={() => {
                              if (drumInst) {
                                void auditionEngine.previewKey(drumInst, idx, 0);
                              }
                            }}
                            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-muted)] px-1 py-1 text-center cursor-pointer transition"
                            title={`点击试听 键 ${idx}（${lbl}）`}
                          >
                            <div className="text-[9px] font-mono-num text-[var(--text-muted)]">
                              键{idx}
                            </div>
                            <div className="text-[11px] font-medium truncate">
                              {lbl}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-medium block">
                      8 键鼓映射模式
                    </label>
                    <select
                      value={activeTrack.mapping.mode}
                      onChange={(e) =>
                        updateTrackMapping({
                          mode: e.target.value as MappingMode,
                          melodyToDrumStrategy:
                            e.target.value === "melody_to_drum_8key"
                              ? activeTrack.mapping.melodyToDrumStrategy ??
                                "pitch_buckets"
                              : undefined,
                        })
                      }
                      className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs"
                    >
                      {activeTrack.sourceKind === "gm_percussion" && (
                        <option value="gm_drum_8key">GM 标准鼓轨映射</option>
                      )}
                      <option value="melody_to_drum_8key">
                        旋律转 8 键鼓（全鼓打主旋律）
                      </option>
                    </select>
                  </div>

                  {activeTrack.mapping.mode === "melody_to_drum_8key" ? (
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium block">
                        旋律转鼓策略
                      </label>
                      {(
                        [
                          {
                            id: "pitch_buckets",
                            label: "按音高轮廓分桶（低沉→清脆 0–7）",
                          },
                          {
                            id: "beat_accent",
                            label: "按节拍强弱（强拍底鼓 / 反拍军鼓）",
                          },
                        ] as Array<{ id: MelodyToDrumStrategy; label: string }>
                      ).map((opt) => (
                        <label
                          key={opt.id}
                          className="flex items-center gap-2 text-xs p-2 rounded border border-[var(--border-subtle)] cursor-pointer"
                        >
                          <input
                            type="radio"
                            name="m2d_strategy"
                            checked={
                              (activeTrack.mapping.melodyToDrumStrategy ??
                                "pitch_buckets") === opt.id
                            }
                            onChange={() =>
                              updateTrackMapping({
                                melodyToDrumStrategy: opt.id,
                              })
                            }
                          />
                          <span>{opt.label}</span>
                        </label>
                      ))}
                    </div>
                  ) : (
                    <>
                      <div className="space-y-1.5">
                        <label className="text-xs font-medium block">
                          节奏密度简化
                        </label>
                        <div className="grid grid-cols-3 gap-1.5 text-xs">
                          {(
                            [
                              { id: "full", label: "完整" },
                              { id: "medium", label: "适中" },
                              { id: "backbone", label: "骨架" },
                            ] as Array<{ id: DrumSimplifyLevel; label: string }>
                          ).map((lvl) => (
                            <button
                              key={lvl.id}
                              onClick={() =>
                                updateTrackMapping({
                                  drumSimplifyLevel: lvl.id,
                                })
                              }
                              className={`py-1 rounded border cursor-pointer ${
                                (activeTrack.mapping.drumSimplifyLevel ??
                                  "medium") === lvl.id
                                  ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/10 text-[var(--accent-primary)] font-medium"
                                  : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                              }`}
                            >
                              {lvl.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <label className="text-xs font-medium block">
                          GM 鼓件 → 光遇 8 键
                        </label>
                        <div className="space-y-1.5">
                          {GM_DRUM_LABELS.map(({ gm, label }) => {
                            const effectiveMap =
                              resolveEffectiveDrumMap(activeTrack);
                            const currentPad = effectiveMap[gm] ?? 0;
                            const drumInst = instMap.get(
                              activeTrack.mapping.targetInstrumentId
                            );
                            return (
                              <div
                                key={gm}
                                className="flex items-center justify-between text-xs gap-2"
                              >
                                <span className="text-[var(--text-muted)] truncate">
                                  {label}
                                </span>
                                <div className="flex items-center gap-1 shrink-0">
                                  <select
                                    value={currentPad}
                                    onChange={(e) => {
                                      const nextMap = {
                                        ...effectiveMap,
                                        [gm]: Number(e.target.value),
                                      };
                                      updateTrackMapping({ drumMap: nextMap });
                                    }}
                                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-xs font-mono-num"
                                  >
                                    {[0, 1, 2, 3, 4, 5, 6, 7].map((k) => (
                                      <option key={k} value={k}>
                                        键{k}·{activeDrumPadLabels[k]}
                                      </option>
                                    ))}
                                  </select>
                                  {drumInst && (
                                    <button
                                      onClick={() =>
                                        void auditionEngine.previewKey(
                                          drumInst,
                                          currentPad,
                                          0
                                        )
                                      }
                                      className="px-1.5 py-0.5 rounded border border-[var(--border-subtle)] hover:bg-[var(--bg-muted)] cursor-pointer"
                                    >
                                      听
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>

                        <button
                          disabled={savingDrumProfile}
                          onClick={() => void handleSaveCurrentDrumProfile()}
                          className="mt-2 w-full inline-flex items-center justify-center gap-1.5 rounded border border-[var(--accent-primary)]/50 text-[var(--accent-primary)] px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--accent-primary)]/10 transition cursor-pointer disabled:opacity-50"
                        >
                          <Save className="w-3.5 h-3.5" />
                          {savingDrumProfile
                            ? "保存中..."
                            : "保存为该鼓默认映射"}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <div className="space-y-3 pt-2 border-t border-[var(--border-subtle)]">
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-xs">
                      <span className="font-medium">八度微调</span>
                      <span className="font-mono-num text-[var(--text-muted)]">
                        当前生效:{" "}
                        {activeReport.chosenOctaveShift >= 0 ? "+" : ""}
                        {activeReport.chosenOctaveShift} 八度
                      </span>
                    </div>
                    <div className="grid grid-cols-5 gap-1 text-xs font-mono-num">
                      {[-2, -1, 0, 1, 2].map((shift) => (
                        <button
                          key={shift}
                          onClick={() =>
                            updateTrackMapping({ octaveShift: shift })
                          }
                          className={`py-1 rounded border cursor-pointer ${
                            activeTrack.mapping.octaveShift === shift
                              ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/10 text-[var(--accent-primary)] font-medium"
                              : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                          }`}
                        >
                          {shift === 0
                            ? "自动"
                            : shift > 0
                              ? `+${shift}`
                              : shift}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2.5 text-xs space-y-1 font-mono-num">
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">映射命中</span>
                      <span>
                        {activeReport.mappedNotes} /{" "}
                        {activeReport.totalSourceNotes}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">离调半音</span>
                      <span>{activeReport.accidentalCount}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">
                        越界折叠率
                      </span>
                      <span
                        className={
                          activeReport.foldRatio > 0.25
                            ? "text-amber-500 font-semibold"
                            : ""
                        }
                      >
                        {(activeReport.foldRatio * 100).toFixed(1)}%
                      </span>
                    </div>
                  </div>

                  {activeReport.foldRatio > 0.25 && (
                    <div className="flex items-start gap-2 rounded-md bg-amber-500/10 border border-amber-500/30 p-2.5 text-xs text-amber-600 dark:text-amber-400">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>
                        越界折叠音超过
                        25%，建议换绑更高或更低八度档位的光遇乐器，或拆分一条低音轴。
                      </span>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <p className="text-xs text-[var(--text-muted)]">
              选择左侧轨道以查看编配参数
            </p>
          )}
        </aside>
      </div>
    </div>
  );
};
