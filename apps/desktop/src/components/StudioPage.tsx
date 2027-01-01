import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ClipboardCopy,
  Copy,
  Download,
  Drum,
  ExternalLink,
  Layers,
  LayoutGrid,
  Loader2,
  Merge,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Save,
  Scissors,
  Search,
  Square,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  CUSTOM_SHORT_LIMIT_MS,
  HARMONY_HALL_LIMIT_MS,
  MIN_EFFECTIVE_CLIP_WINDOW_MS,
  SHARED_MEMORY_LIMIT_MS,
  SHARED_MEMORY_MAX_ACTIVE_TRACKS,
  fitClipRangeForWindow,
  getDefaultDrumPadLabels,
  getDefaultGmDrumMap,
  getEffectiveSceneMode,
  KEY_NAMES,
  formatTimeMs,
  type ClipSceneMode,
  type DrumInstrumentProfile,
  type DrumSimplifyLevel,
  type InstrumentProfile,
  type MappedEvent,
  type MappingMode,
  type MelodyToDrumStrategy,
  type ProjectAnalysisResponse,
  type SavedProjectMeta,
  type SkyDuetProject,
  type Track,
} from "../types";
import { auditionEngine, type AuditionTrack } from "../lib/auditionEngine";
import {
  resolveCanonicalInstrumentId,
  resolveInstrument,
} from "../lib/instrumentResolve";
import { formatHighlightReason, useI18n, type TranslationKey } from "../lib/i18n";
import { InstrumentIcon } from "./InstrumentIcon";

type PickerFilter = "all" | "15key" | "8key" | "sustain" | "sampled";

const SPEED_PRESETS = [0.5, 0.75, 0.85, 1.0, 1.15, 1.25, 1.5] as const;
const HIGHLIGHT_SLIDER_DEBOUNCE_MS = 180;

interface StudioPageProps {
  analysis: ProjectAnalysisResponse | null;
  activeProjectId?: string | null;
  activeSongId?: string | null;
  siblingArrangements?: SavedProjectMeta[];
  instruments: InstrumentProfile[];
  customInstrumentIcons: Record<string, string>;
  sampledIds: Set<string>;
  drumProfiles: Record<string, DrumInstrumentProfile>;
  developerMode?: boolean;
  onUpdateProject: (project: SkyDuetProject) => Promise<boolean>;
  onRenameProject?: (projectId: string, newTitle: string) => Promise<boolean>;
  onRenameSong?: (songId: string, newTitle: string) => Promise<boolean>;
  onSwitchArrangement?: (projectId: string) => Promise<void>;
  onSplitTrack: (trackId: string) => Promise<void>;
  onDuplicateTrack: (trackId: string) => Promise<void>;
  onMergeTracks: (trackIds: string[]) => Promise<void>;
  onExportProject: () => Promise<void>;
  onCopyProjectPath: () => Promise<void>;
  onReloadFromDisk: () => Promise<void>;
  onSaveDrumProfile: (profile: DrumInstrumentProfile) => Promise<boolean>;
  onOpenOverlay: () => void;
}

const GM_DRUM_ITEMS: Array<{ gm: number; labelKey: TranslationKey }> = [
  { gm: 36, labelKey: "drum.gm.kick" },
  { gm: 38, labelKey: "drum.gm.snare" },
  { gm: 37, labelKey: "drum.gm.rim" },
  { gm: 41, labelKey: "drum.gm.lowTom" },
  { gm: 42, labelKey: "drum.gm.closedHat" },
  { gm: 46, labelKey: "drum.gm.openHat" },
  { gm: 45, labelKey: "drum.gm.midTom" },
  { gm: 48, labelKey: "drum.gm.highTom" },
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
  activeProjectId = null,
  activeSongId = null,
  siblingArrangements = [],
  instruments,
  customInstrumentIcons,
  sampledIds,
  drumProfiles,
  developerMode = false,
  onUpdateProject,
  onRenameProject,
  onRenameSong,
  onSwitchArrangement,
  onSplitTrack,
  onDuplicateTrack,
  onMergeTracks,
  onExportProject,
  onCopyProjectPath,
  onReloadFromDisk,
  onSaveDrumProfile,
  onOpenOverlay,
}) => {
  const { lang, t, instrumentName, drumPadLabel } = useI18n();
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const [checkedMergeIds, setCheckedMergeIds] = useState<string[]>([]);
  const [soloTrackId, setSoloTrackId] = useState<string | null>(null);
  const [auditionPlaying, setAuditionPlaying] = useState(false);
  const [auditionMs, setAuditionMs] = useState(0);
  const [auditionDurationMs, setAuditionDurationMs] = useState(1000);
  const [speed, setSpeed] = useState(1.0);
  const [exporting, setExporting] = useState(false);
  const [copyingPath, setCopyingPath] = useState(false);
  const [reloadingDisk, setReloadingDisk] = useState(false);
  const [savingDrumProfile, setSavingDrumProfile] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [pickerFilter, setPickerFilter] = useState<PickerFilter>("all");
  const [editingTitle, setEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState(false);
  const [switchingArrangement, setSwitchingArrangement] = useState(false);
  const [trackNameDraft, setTrackNameDraft] = useState("");
  const [trackNameSaveFailed, setTrackNameSaveFailed] = useState(false);
  const [draftClipStartMs, setDraftClipStartMs] = useState<number | null>(null);
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const activeTrackIdRef = useRef<string | null>(null);
  const lastProjectSignatureRef = useRef<string | null>(null);
  const lastCommittedTrackNameRef = useRef<{
    trackId: string;
    name: string;
  } | null>(null);
  const clipDebounceTimerRef = useRef<number | null>(null);
  const clipCommitSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const project = analysis?.project ?? null;
  const latestProjectRef = useRef<SkyDuetProject | null>(project);
  latestProjectRef.current = project;
  const onUpdateProjectRef = useRef(onUpdateProject);
  onUpdateProjectRef.current = onUpdateProject;

  const cancelClipDebounce = useCallback(() => {
    clipCommitSeqRef.current += 1;
    if (clipDebounceTimerRef.current !== null) {
      window.clearTimeout(clipDebounceTimerRef.current);
      clipDebounceTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelClipDebounce();
    };
  }, [cancelClipDebounce]);

  const projectSignature = useMemo(() => {
    if (!project) return null;
    if (activeProjectId) return `id:${activeProjectId}`;
    return `anon:${project.meta.sourceType}_${project.meta.durationMs}_${project.meta.bpm}_${project.tracks
      .map((tr) => tr.id)
      .join(",")}`;
  }, [activeProjectId, project]);

  // Reset per-project UI state cleanly on genuine project switches (preserving state across title/track edits)
  useEffect(() => {
    if (projectSignature === lastProjectSignatureRef.current) return;
    lastProjectSignatureRef.current = projectSignature;
    auditionEngine.stop();
    setEditingTitle(false);
    setDraftTitle("");
    setRenameError(null);
    setRenamingTitle(false);
    setSoloTrackId(null);
    setCheckedMergeIds([]);
    setSelectedTrackId(null);
    lastCommittedTrackNameRef.current = null;
    cancelClipDebounce();
    setDraftClipStartMs(null);
  }, [projectSignature, cancelClipDebounce]);

  // Prune stale track references whenever tracks are deleted or merged
  useEffect(() => {
    const validIds = new Set((project?.tracks ?? []).map((tr) => tr.id));
    setSoloTrackId((prev) => (prev && !validIds.has(prev) ? null : prev));
    setCheckedMergeIds((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
    setSelectedTrackId((prev) => (prev && !validIds.has(prev) ? null : prev));
  }, [project?.tracks]);

  // Clear local clip preview when backend clip range updates and no debounce is pending
  useEffect(() => {
    if (clipDebounceTimerRef.current === null) {
      setDraftClipStartMs(null);
    }
  }, [project?.duetClip.startMs, project?.duetClip.endMs]);

  // Cancel any pending clip slider debounce when switching to Full Song mode
  const currentSceneMode: ClipSceneMode | null = project
    ? getEffectiveSceneMode(project)
    : null;
  useEffect(() => {
    if (currentSceneMode === "full_song") {
      cancelClipDebounce();
      setDraftClipStartMs(null);
    }
  }, [currentSceneMode, cancelClipDebounce]);

  const instMap = useMemo(
    () => new Map(instruments.map((i) => [i.id, i])),
    [instruments]
  );

  const pickerCounts = useMemo(
    () => ({
      all: instruments.length,
      "15key": instruments.filter((i) => i.keyCount === 15).length,
      "8key": instruments.filter((i) => i.keyCount === 8).length,
      sustain: instruments.filter((i) => i.supportsSustain).length,
      sampled: instruments.filter((i) => sampledIds.has(i.id)).length,
    }),
    [instruments, sampledIds]
  );

  const pickerInstruments = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    return instruments.filter((inst) => {
      if (pickerFilter === "15key" && inst.keyCount !== 15) return false;
      if (pickerFilter === "8key" && inst.keyCount !== 8) return false;
      if (pickerFilter === "sustain" && !inst.supportsSustain) return false;
      if (pickerFilter === "sampled" && !sampledIds.has(inst.id)) return false;
      if (q) {
        const hay =
          `${inst.nameZh} ${inst.nameEn} ${inst.id} ${inst.recommendedRoles.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [instruments, pickerFilter, pickerQuery, sampledIds]);

  const activeTrack: Track | null = useMemo(() => {
    if (!project || project.tracks.length === 0) return null;
    return (
      project.tracks.find((tr) => tr.id === selectedTrackId) ?? project.tracks[0]
    );
  }, [project, selectedTrackId]);
  activeTrackIdRef.current = activeTrack?.id ?? null;

  useEffect(() => {
    setTrackNameDraft(activeTrack?.name ?? "");
    setTrackNameSaveFailed(false);
    lastCommittedTrackNameRef.current = null;
  }, [activeTrack?.id, activeTrack?.name, projectSignature]);

  const activeReport = useMemo(() => {
    if (!analysis || !activeTrack) return null;
    return (
      analysis.mappedTracks.find((r) => r.trackId === activeTrack.id) ?? null
    );
  }, [analysis, activeTrack]);

  const closePicker = useCallback(() => {
    setPickerOpen(false);
    setPickerQuery("");
    setPickerFilter("all");
  }, []);

  const isPickerVisible = pickerOpen && Boolean(activeTrack);

  // Close visual instrument picker modal on Escape
  useEffect(() => {
    if (!isPickerVisible) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closePicker();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isPickerVisible, closePicker]);

  // Subscribe to real-time AuditionEngine state
  useEffect(() => {
    const unsub = auditionEngine.subscribe((st) => {
      setAuditionPlaying(st.playing);
      setAuditionMs(st.currentTimeMs);
      if (st.durationMs > 0) {
        setAuditionDurationMs(st.durationMs);
      }
    });
    return () => {
      unsub();
      auditionEngine.stop();
    };
  }, []);

  // Build structural fingerprint excluding mute/solo so toggling M/S mid-playback never restarts engine
  const auditionContentSignature = useMemo(() => {
    if (!analysis || !project) return "";
    const sceneMode = getEffectiveSceneMode(project);
    const parts = [
      activeProjectId ?? "",
      project.meta.sourceType,
      String(project.meta.durationMs),
      sceneMode,
      String(project.tuning.targetKey),
      String(project.duetClip.startMs),
      String(project.duetClip.endMs),
    ];
    if (
      sceneMode === "full_song" &&
      project.tracks.length > 1 &&
      analysis.soloMixdownReport
    ) {
      parts.push(
        `solo:${analysis.soloMixdownReport.instrumentId}:${analysis.soloMixdownReport.events.length}`
      );
    }
    for (const rep of analysis.mappedTracks) {
      parts.push(
        `${rep.trackId}:${rep.instrumentId}:${rep.events.length}:${rep.chosenOctaveShift}`
      );
    }
    return parts.join("|");
  }, [activeProjectId, analysis, project]);

  // Sync tracks into AuditionEngine when song structure / instrument / key changes
  useEffect(() => {
    if (!analysis || !project) {
      auditionEngine.stop();
      return;
    }
    const isClipWindow = getEffectiveSceneMode(project) !== "full_song";
    const clipDur = Math.max(
      1000,
      project.duetClip.endMs - project.duetClip.startMs
    );
    const windowMs = Math.max(
      1000,
      isClipWindow ? clipDur : project.meta.durationMs
    );
    const hasSoloMixdown =
      !isClipWindow &&
      project.tracks.length > 1 &&
      Boolean(analysis.soloMixdownReport);
    const effectiveSoloId =
      soloTrackId && project.tracks.some((tr) => tr.id === soloTrackId)
        ? soloTrackId
        : null;
    const hasTrackOverride =
      Boolean(effectiveSoloId) || project.tracks.some((tr) => tr.muted);

    const multiTracks: AuditionTrack[] = analysis.mappedTracks.map((rep) => {
      const tr = project.tracks.find((x) => x.id === rep.trackId);
      const inst = resolveInstrument(instMap, rep.instrumentId) ?? instruments[0];
      return {
        id: rep.trackId,
        muted: hasSoloMixdown && !hasTrackOverride ? true : Boolean(tr?.muted),
        solo:
          hasSoloMixdown && !hasTrackOverride
            ? false
            : effectiveSoloId === rep.trackId,
        instrumentId: rep.instrumentId,
        instrument: inst,
        events: rep.events.map((e) => ({
          timeMs: e.timeMs,
          durationMs: e.durationMs,
          keyIndex: e.keyIndex,
          sourceMidi: e.sourceMidi,
          velocity: e.velocity,
        })),
      };
    });

    const tracksToLoad: AuditionTrack[] =
      hasSoloMixdown && analysis.soloMixdownReport
        ? [
            {
              id: "solo_mixdown",
              muted: hasTrackOverride,
              solo: false,
              instrumentId:
                resolveInstrument(
                  instMap,
                  analysis.soloMixdownReport.instrumentId || "piano_standard"
                )?.id ??
                analysis.soloMixdownReport.instrumentId ??
                "piano_standard",
              instrument:
                resolveInstrument(
                  instMap,
                  analysis.soloMixdownReport.instrumentId || "piano_standard"
                ) ?? instruments[0],
              events: analysis.soloMixdownReport.events.map((e) => ({
                timeMs: e.timeMs,
                durationMs: e.durationMs,
                keyIndex: e.keyIndex,
                sourceMidi: e.sourceMidi,
                velocity: e.velocity,
              })),
            },
            ...multiTracks,
          ]
        : multiTracks;

    auditionEngine.load({
      tracks: tracksToLoad,
      durationMs: windowMs,
      targetKey: project.tuning.targetKey,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auditionContentSignature, instMap]);

  // Real-time Mute / Solo synchronization without interrupting playback
  useEffect(() => {
    if (!project) return;
    const hasSoloMixdown =
      getEffectiveSceneMode(project) === "full_song" &&
      project.tracks.length > 1 &&
      Boolean(analysis?.soloMixdownReport);
    const effectiveSoloId =
      soloTrackId && project.tracks.some((tr) => tr.id === soloTrackId)
        ? soloTrackId
        : null;
    const hasTrackOverride =
      Boolean(effectiveSoloId) || project.tracks.some((tr) => tr.muted);

    const mix: Record<string, { muted: boolean; solo: boolean }> = {};
    if (hasSoloMixdown) {
      mix.solo_mixdown = { muted: hasTrackOverride, solo: false };
    }
    for (const tr of project.tracks) {
      mix[tr.id] = {
        muted: hasSoloMixdown && !hasTrackOverride ? true : Boolean(tr.muted),
        solo:
          hasSoloMixdown && !hasTrackOverride
            ? false
            : effectiveSoloId === tr.id,
      };
    }
    auditionEngine.setTrackMix(mix);
  }, [analysis?.soloMixdownReport, project, soloTrackId]);

  if (!analysis || !project) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-[var(--text-muted)] p-8 text-center">
        <Layers className="w-10 h-10 mb-3 opacity-40" />
        <p className="text-sm font-medium text-[var(--text-primary)]">
          {t("studio.empty.title")}
        </p>
        <p className="text-xs mt-1">{t("studio.empty.desc")}</p>
      </div>
    );
  }

  const totalDuration = Math.max(1, project.meta.durationMs);
  const clipDuration = Math.max(
    1000,
    project.duetClip.endMs - project.duetClip.startMs
  );
  const effectiveClipStartMs = draftClipStartMs ?? project.duetClip.startMs;
  const effectiveClipEndMs =
    draftClipStartMs !== null
      ? Math.min(project.meta.durationMs, draftClipStartMs + clipDuration)
      : project.duetClip.endMs;
  const effectiveSoloTrackId =
    soloTrackId && project.tracks.some((tr) => tr.id === soloTrackId)
      ? soloTrackId
      : null;
  const isClipSceneActive = getEffectiveSceneMode(project) !== "full_song";
  const stripWindowMs = Math.max(
    1000,
    isClipSceneActive ? clipDuration : project.meta.durationMs
  );
  const playheadScoreMs = auditionMs;

  const mutateProject = (
    fn: (draft: SkyDuetProject) => void
  ): Promise<boolean> => {
    const draft: SkyDuetProject = JSON.parse(JSON.stringify(project));
    fn(draft);
    return Promise.resolve(onUpdateProject(draft)).catch(() => false);
  };

  const handleClipStartSliderChange = (nextStartMs: number) => {
    setDraftClipStartMs(nextStartMs);
    cancelClipDebounce();
    clipDebounceTimerRef.current = window.setTimeout(() => {
      clipDebounceTimerRef.current = null;
      const curProject = latestProjectRef.current;
      if (!curProject || getEffectiveSceneMode(curProject) === "full_song") {
        if (mountedRef.current) {
          setDraftClipStartMs(null);
        }
        return;
      }
      const curClipDur = Math.max(
        1000,
        curProject.duetClip.endMs - curProject.duetClip.startMs
      );
      const draft: SkyDuetProject = JSON.parse(JSON.stringify(curProject));
      draft.duetClip.startMs = nextStartMs;
      draft.duetClip.endMs = Math.min(
        draft.meta.durationMs,
        nextStartMs + curClipDur
      );
      const curMode = getEffectiveSceneMode(draft);
      if (curMode === "shared_memory") {
        draft.duetClip.sharedMemoryClip = {
          startMs: draft.duetClip.startMs,
          endMs: draft.duetClip.endMs,
        };
      } else if (curMode === "harmony_hall") {
        draft.duetClip.harmonyHallClip = {
          startMs: draft.duetClip.startMs,
          endMs: draft.duetClip.endMs,
        };
      }
      const seq = ++clipCommitSeqRef.current;
      void Promise.resolve(onUpdateProjectRef.current(draft))
        .catch(() => false)
        .then((ok) => {
          if (
            !mountedRef.current ||
            clipDebounceTimerRef.current !== null ||
            seq !== clipCommitSeqRef.current
          ) {
            return;
          }
          const latestStart = latestProjectRef.current?.duetClip.startMs;
          if (!ok || latestStart === nextStartMs) {
            setDraftClipStartMs(null);
          }
        });
    }, HIGHLIGHT_SLIDER_DEBOUNCE_MS);
  };

  const commitTrackNameDraft = async (rawValue: string) => {
    if (!activeTrack) return;
    const trimmed = rawValue.trim();
    if (!trimmed) {
      setTrackNameDraft(activeTrack.name);
      setTrackNameSaveFailed(false);
      return;
    }
    if (
      trimmed === activeTrack.name ||
      (lastCommittedTrackNameRef.current?.trackId === activeTrack.id &&
        lastCommittedTrackNameRef.current.name === trimmed)
    ) {
      setTrackNameDraft(trimmed);
      return;
    }
    const targetTrackId = activeTrack.id;
    const targetSignature = projectSignature;
    const commitToken = {
      trackId: targetTrackId,
      name: trimmed,
    };
    lastCommittedTrackNameRef.current = commitToken;
    setTrackNameDraft(trimmed);
    setTrackNameSaveFailed(false);
    const ok = await mutateProject((d) => {
      const tr = d.tracks.find((x) => x.id === targetTrackId);
      if (tr) tr.name = trimmed;
    });
    if (!mountedRef.current) return;
    if (!ok && lastCommittedTrackNameRef.current === commitToken) {
      lastCommittedTrackNameRef.current = null;
      if (
        activeTrackIdRef.current === targetTrackId &&
        lastProjectSignatureRef.current === targetSignature
      ) {
        setTrackNameSaveFailed(true);
      }
    }
  };

  const handleToggleAudition = async () => {
    if (auditionPlaying) {
      auditionEngine.pause();
      return;
    }
    await auditionEngine.play();
  };

  const handleStopAudition = () => {
    auditionEngine.stop();
  };

  const handleSeekAudition = (targetMs: number) => {
    auditionEngine.seek(targetMs);
  };

  const handleSpeedChange = (nextRate: number) => {
    const clamped = Math.max(0.5, Math.min(2.0, Math.round(nextRate * 100) / 100));
    setSpeed(clamped);
    auditionEngine.setSpeed(clamped);
  };

  const updateTrackMapping = (patch: Partial<Track["mapping"]>) => {
    if (!activeTrack) return;
    mutateProject((draft) => {
      const tr = draft.tracks.find((x) => x.id === activeTrack.id);
      if (!tr) return;
      tr.mapping = { ...tr.mapping, ...patch };
    });
  };

  const handleInstrumentChange = (newInstId: string) => {
    const inst = resolveInstrument(instMap, newInstId);
    if (!inst || !activeTrack) return;
    const canonicalId = inst.id;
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

    const savedDrum = drumProfiles[canonicalId] ?? drumProfiles[newInstId];
    updateTrackMapping({
      targetInstrumentId: canonicalId,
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

  const activeCanonicalInstId = activeTrack
    ? resolveCanonicalInstrumentId(activeTrack.mapping.targetInstrumentId)
    : "";
  const activeDrumProfile = activeTrack
    ? drumProfiles[activeCanonicalInstId] ??
      drumProfiles[activeTrack.mapping.targetInstrumentId]
    : undefined;
  const activeInst = activeTrack
    ? resolveInstrument(instMap, activeTrack.mapping.targetInstrumentId)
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
  ] =
    activeDrumProfile?.padLabels ??
    getDefaultDrumPadLabels(activeTrack?.mapping.targetInstrumentId);

  const resolveEffectiveDrumMap = (tr: Track): Record<number, number> => ({
    ...getDefaultGmDrumMap(tr.mapping.targetInstrumentId),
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

  const effectiveSongTitle =
    project.meta.songTitle?.trim() || project.meta.title;
  const canRename = Boolean(
    (activeSongId && onRenameSong) || (activeProjectId && onRenameProject)
  );

  const startStudioRename = () => {
    if (!canRename || renamingTitle) return;
    setEditingTitle(true);
    setDraftTitle(effectiveSongTitle);
    setRenameError(null);
  };

  const cancelStudioRename = () => {
    if (renamingTitle) return;
    setEditingTitle(false);
    setDraftTitle("");
    setRenameError(null);
  };

  const submitStudioRename = async () => {
    if (!canRename || renamingTitle) return;
    const trimmed = draftTitle.trim();
    if (!trimmed) {
      setRenameError(t("studio.rename.emptyError"));
      return;
    }
    if (trimmed === effectiveSongTitle) {
      setEditingTitle(false);
      setDraftTitle("");
      setRenameError(null);
      return;
    }
    const submittedProjectId = activeProjectId;
    setRenameError(null);
    setRenamingTitle(true);
    try {
      const ok =
        activeSongId && onRenameSong
          ? await onRenameSong(activeSongId, trimmed)
          : activeProjectId && onRenameProject
            ? await onRenameProject(activeProjectId, trimmed)
            : false;
      if (activeProjectIdRef.current !== submittedProjectId) return;
      if (ok) {
        setEditingTitle(false);
        setDraftTitle("");
        setRenameError(null);
      }
    } catch {
      // Caller surfaces toast; keep editor open so user can retry or cancel
    } finally {
      if (activeProjectIdRef.current === submittedProjectId) {
        setRenamingTitle(false);
      }
    }
  };

  const handleSwitchArrangement = async (targetProjectId: string) => {
    if (
      !onSwitchArrangement ||
      switchingArrangement ||
      targetProjectId === activeProjectId
    ) {
      return;
    }
    cancelClipDebounce();
    setDraftClipStartMs(null);
    setSwitchingArrangement(true);
    try {
      await onSwitchArrangement(targetProjectId);
    } finally {
      if (mountedRef.current) {
        setSwitchingArrangement(false);
      }
    }
  };

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* Top Project Bar */}
      <header className="shrink-0 flex flex-wrap items-center justify-between gap-3 px-5 py-3 border-b border-[var(--border-subtle)] bg-[var(--bg-card)]">
        <div className="flex items-center gap-2 min-w-0">
          {editingTitle && canRename ? (
            <div className="flex flex-col gap-0.5 min-w-0">
              <div className="flex items-center gap-1">
                <input
                  type="text"
                  value={draftTitle}
                  maxLength={120}
                  autoFocus
                  disabled={renamingTitle}
                  placeholder={t("studio.rename.placeholder")}
                  data-testid="studio-rename-input"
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
                      void submitStudioRename();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      cancelStudioRename();
                    }
                  }}
                  className="w-56 max-w-full rounded border border-[var(--accent-primary)] bg-[var(--bg-surface)] px-2 py-0.5 text-sm font-medium outline-none disabled:opacity-60"
                />
                <button
                  type="button"
                  disabled={renamingTitle}
                  onClick={() => void submitStudioRename()}
                  data-testid="studio-rename-save"
                  title={t("studio.rename.saveTooltip")}
                  className="p-1 rounded text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10 transition cursor-pointer disabled:opacity-50"
                >
                  {renamingTitle ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Check className="w-3.5 h-3.5" />
                  )}
                </button>
                <button
                  type="button"
                  disabled={renamingTitle}
                  onClick={cancelStudioRename}
                  data-testid="studio-rename-cancel"
                  title={t("studio.rename.cancelTooltip")}
                  className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              {renameError && (
                <p
                  data-testid="studio-rename-error"
                  className="text-[11px] text-red-500"
                >
                  {renameError}
                </p>
              )}
            </div>
          ) : (
            <>
              <h2
                className="font-semibold text-sm truncate"
                data-testid="studio-project-title"
                title={effectiveSongTitle}
              >
                {effectiveSongTitle}
              </h2>
              {canRename && (
                <button
                  type="button"
                  onClick={startStudioRename}
                  data-testid="studio-rename-btn"
                  title={t("studio.rename.tooltip")}
                  className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer shrink-0"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
              )}
            </>
          )}
          {siblingArrangements.length > 1 && onSwitchArrangement ? (
            <div
              data-testid="studio-arrangement-switcher"
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-xs shrink-0"
            >
              <span className="text-[11px] text-[var(--text-muted)]">
                {t("studio.arrangement.switcherLabel")}
              </span>
              <select
                value={activeProjectId ?? ""}
                disabled={switchingArrangement}
                data-testid="studio-arrangement-select"
                onChange={(e) => void handleSwitchArrangement(e.target.value)}
                className="bg-transparent text-xs font-medium text-[var(--accent-primary)] outline-none cursor-pointer disabled:opacity-50 max-w-[160px]"
              >
                {siblingArrangements.map((arr) => (
                  <option key={arr.id} value={arr.id}>
                    {arr.arrangementLabel?.trim() ||
                      t("studio.arrangement.defaultLabel")}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            project.meta.arrangementLabel?.trim() && (
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--accent-primary)]/12 text-[var(--accent-primary)] font-medium shrink-0">
                {project.meta.arrangementLabel.trim()}
              </span>
            )
          )}
          <span className="text-xs text-[var(--text-muted)] font-mono-num shrink-0 ml-1">
            {project.meta.bpm} BPM · {formatTimeMs(project.meta.durationMs)}
          </span>
        </div>

        {/* Scene Mode Switcher (Full Song / 120s Shared Memory / 60s Harmony Hall / 30s) */}
        {(() => {
          const activeSceneMode = getEffectiveSceneMode(project);
          const isCustom30s =
            activeSceneMode === "custom" &&
            project.duetClip.maxLimitMs === CUSTOM_SHORT_LIMIT_MS;

          const switchSceneMode = (
            target:
              | "full_song"
              | "shared_memory"
              | "harmony_hall"
              | "custom_30s"
          ) => {
            cancelClipDebounce();
            setDraftClipStartMs(null);
            void mutateProject((d) => {
              const prevMode = getEffectiveSceneMode(d);
              const targetScene: ClipSceneMode =
                target === "custom_30s" ? "custom" : target;

              // Save active range back into previous scene slot before leaving it
              if (prevMode !== targetScene) {
                if (prevMode === "shared_memory") {
                  d.duetClip.sharedMemoryClip = {
                    startMs: d.duetClip.startMs,
                    endMs: d.duetClip.endMs,
                  };
                } else if (prevMode === "harmony_hall") {
                  d.duetClip.harmonyHallClip = {
                    startMs: d.duetClip.startMs,
                    endMs: d.duetClip.endMs,
                  };
                }
              }

              const buffers =
                d.duetClip.leadBufferMs + d.duetClip.tailBufferMs;

              if (target === "full_song") {
                d.duetClip.sceneMode = "full_song";
                d.duetClip.startMs = 0;
                d.duetClip.endMs = d.meta.durationMs;
                return;
              }

              if (target === "shared_memory") {
                d.duetClip.sceneMode = "shared_memory";
                d.duetClip.maxLimitMs = SHARED_MEMORY_LIMIT_MS;
                const effWin = Math.max(
                  MIN_EFFECTIVE_CLIP_WINDOW_MS,
                  SHARED_MEMORY_LIMIT_MS - buffers
                );
                if (d.duetClip.sharedMemoryClip) {
                  const restored = fitClipRangeForWindow(
                    d.duetClip.sharedMemoryClip.startMs,
                    d.meta.durationMs,
                    effWin
                  );
                  d.duetClip.startMs = restored.startMs;
                  d.duetClip.endMs = restored.endMs;
                  d.duetClip.sharedMemoryClip = restored;
                } else {
                  // First entry: leave slot undefined so backend auto-recommends 115s highlight
                  const provisional = fitClipRangeForWindow(
                    d.duetClip.startMs,
                    d.meta.durationMs,
                    effWin
                  );
                  d.duetClip.startMs = provisional.startMs;
                  d.duetClip.endMs = provisional.endMs;
                }
                return;
              }

              if (target === "harmony_hall") {
                d.duetClip.sceneMode = "harmony_hall";
                d.duetClip.maxLimitMs = HARMONY_HALL_LIMIT_MS;
                const effWin = Math.max(
                  MIN_EFFECTIVE_CLIP_WINDOW_MS,
                  HARMONY_HALL_LIMIT_MS - buffers
                );
                if (d.duetClip.harmonyHallClip) {
                  const restored = fitClipRangeForWindow(
                    d.duetClip.harmonyHallClip.startMs,
                    d.meta.durationMs,
                    effWin
                  );
                  d.duetClip.startMs = restored.startMs;
                  d.duetClip.endMs = restored.endMs;
                  d.duetClip.harmonyHallClip = restored;
                } else {
                  // First entry: leave slot undefined so backend auto-recommends 55s highlight
                  const provisional = fitClipRangeForWindow(
                    d.duetClip.startMs,
                    d.meta.durationMs,
                    effWin
                  );
                  d.duetClip.startMs = provisional.startMs;
                  d.duetClip.endMs = provisional.endMs;
                }
                return;
              }

              // custom_30s
              d.duetClip.sceneMode = "custom";
              d.duetClip.maxLimitMs = CUSTOM_SHORT_LIMIT_MS;
              const effWin = Math.max(
                MIN_EFFECTIVE_CLIP_WINDOW_MS,
                CUSTOM_SHORT_LIMIT_MS - buffers
              );
              const fitted = fitClipRangeForWindow(
                d.duetClip.startMs,
                d.meta.durationMs,
                effWin
              );
              d.duetClip.startMs = fitted.startMs;
              d.duetClip.endMs = fitted.endMs;
            });
          };

          const sceneOptions: Array<{
            id: "full_song" | "shared_memory" | "harmony_hall" | "custom_30s";
            label: string;
            active: boolean;
          }> = [
            {
              id: "full_song",
              label: t("studio.scene.fullSong"),
              active: activeSceneMode === "full_song",
            },
            {
              id: "shared_memory",
              label: t("studio.scene.sharedMemory"),
              active: activeSceneMode === "shared_memory",
            },
            {
              id: "harmony_hall",
              label: t("studio.scene.harmonyHall"),
              active: activeSceneMode === "harmony_hall",
            },
            {
              id: "custom_30s",
              label: t("studio.scene.custom30s"),
              active: isCustom30s,
            },
          ];

          return (
            <div
              role="group"
              aria-label={t("studio.clip.limitLabel")}
              className="inline-flex flex-wrap rounded-md border border-[var(--border-subtle)] bg-[var(--bg-muted)] p-0.5 text-xs"
            >
              {sceneOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`studio-scene-${opt.id}`}
                  aria-pressed={opt.active}
                  onClick={() => switchSceneMode(opt.id)}
                  className={`px-2.5 py-1 rounded transition cursor-pointer ${
                    opt.active
                      ? "bg-[var(--bg-card)] text-[var(--text-primary)] shadow-xs font-medium"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          );
        })()}

        {/* Key Tuning & Export */}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-[var(--text-muted)]">
            {t("studio.targetKey")}
          </span>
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
                {t("common.majorKey", { key: k })}
                {idx === analysis.bestKey
                  ? ` ${t("studio.keyRecommended", {
                      rate: Math.round(analysis.bestHitRate * 100),
                    })}`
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
            title={t("studio.exportTooltip")}
          >
            <Download className="w-3.5 h-3.5" />
            {t("studio.exportButton")}
          </button>

          {developerMode && (
            <>
              <button
                disabled={copyingPath}
                onClick={async () => {
                  setCopyingPath(true);
                  try {
                    await onCopyProjectPath();
                  } finally {
                    setCopyingPath(false);
                  }
                }}
                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                title={t("studio.copyPathTooltip")}
                data-testid="studio-copy-path-btn"
              >
                <ClipboardCopy className="w-3.5 h-3.5" />
                {t("studio.copyPathButton")}
              </button>

              <button
                disabled={reloadingDisk}
                onClick={async () => {
                  setReloadingDisk(true);
                  try {
                    await onReloadFromDisk();
                  } finally {
                    setReloadingDisk(false);
                  }
                }}
                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                title={t("studio.reloadDiskTooltip")}
                data-testid="studio-reload-disk-btn"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${reloadingDisk ? "animate-spin" : ""}`}
                />
                {t("studio.reloadDiskButton")}
              </button>
            </>
          )}
        </div>
      </header>

      {/* Main Split Workspace */}
      <div className="flex-1 flex overflow-hidden">
        {/* Left: Highlight Slicer + Multi-Track Timeline */}
        <div className="flex-1 flex flex-col overflow-hidden border-r border-[var(--border-subtle)]">
          {/* Clip Highlight Slicer Panel (driven by effectiveSceneMode) */}
          {(() => {
            const activeSceneMode = getEffectiveSceneMode(project);
            const activeUnmutedTracks = project.tracks.filter((tr) => !tr.muted);
            const showTrackLimitWarning =
              activeSceneMode !== "full_song" &&
              activeUnmutedTracks.length > SHARED_MEMORY_MAX_ACTIVE_TRACKS;

            const handleKeepFirstThreeTracks = () => {
              void mutateProject((d) => {
                const unmutedRanked = d.tracks
                  .map((tr, idx) => ({ tr, idx }))
                  .filter(({ tr }) => !tr.muted)
                  .sort((a, b) => {
                    const anchorDiff =
                      Number(b.tr.isAnchorTrack) - Number(a.tr.isAnchorTrack);
                    if (anchorDiff !== 0) return anchorDiff;
                    if (a.tr.recordOrder !== b.tr.recordOrder) {
                      return a.tr.recordOrder - b.tr.recordOrder;
                    }
                    return a.idx - b.idx;
                  });
                const keepIds = new Set(
                  unmutedRanked
                    .slice(0, SHARED_MEMORY_MAX_ACTIVE_TRACKS)
                    .map(({ tr }) => tr.id)
                );
                for (const tr of d.tracks) {
                  if (!tr.muted && !keepIds.has(tr.id)) {
                    tr.muted = true;
                  }
                }
              });
            };

            if (activeSceneMode === "full_song") {
              return (
                <div
                  data-testid="studio-solo-banner"
                  className="shrink-0 px-4 py-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-between text-xs"
                >
                  <span>
                    <strong>{t("studio.soloBanner.title")}</strong>
                    {project.tracks.length > 1 && analysis.soloMixdownReport
                      ? t("studio.soloBanner.desc", {
                          notes: analysis.soloMixdownReport.mappedNotes,
                        })
                      : t("studio.soloBanner.descSingle", {
                          instrument: (() => {
                            const firstTrack = project.tracks[0];
                            if (!firstTrack) return "";
                            const firstInst = resolveInstrument(
                              instMap,
                              firstTrack.mapping.targetInstrumentId
                            );
                            return instrumentName(
                              firstInst,
                              firstTrack.mapping.targetInstrumentId
                            );
                          })(),
                          notes: analysis.mappedTracks[0]?.mappedNotes ?? 0,
                        })}
                  </span>
                </div>
              );
            }

            const sceneBadgeText =
              activeSceneMode === "shared_memory"
                ? t("studio.scene.sharedMemory")
                : activeSceneMode === "harmony_hall"
                  ? t("studio.scene.harmonyHall")
                  : t("studio.scene.customBadge", {
                      seconds: Math.round(project.duetClip.maxLimitMs / 1000),
                    });

            return (
              <div
                data-testid="studio-clip-panel"
                className="shrink-0 p-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-medium">
                    <span>{t("studio.clip.title")}</span>
                    <span
                      data-testid="studio-clip-scene-badge"
                      className="rounded border border-[var(--accent-primary)]/40 bg-[var(--accent-primary)]/10 text-[var(--accent-primary)] px-1.5 py-0.5 text-[11px] font-medium"
                    >
                      {sceneBadgeText}
                    </span>
                    <span className="text-[var(--text-muted)] font-mono-num">
                      ({formatTimeMs(effectiveClipStartMs)} –{" "}
                      {formatTimeMs(effectiveClipEndMs)},{" "}
                      {t("studio.clip.effectiveDuration", {
                        seconds: Math.round(clipDuration / 1000),
                      })}
                      )
                    </span>
                  </div>
                </div>

                {/* Non-blocking Shared Memory >3 Active Tracks Guidance */}
                {showTrackLimitWarning && (
                  <div
                    role="status"
                    data-testid="studio-track-limit-banner"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
                  >
                    <span className="leading-snug">
                      {t("studio.clip.trackLimitWarning", {
                        count: activeUnmutedTracks.length,
                        limit: SHARED_MEMORY_MAX_ACTIVE_TRACKS,
                      })}
                    </span>
                    <button
                      type="button"
                      data-testid="studio-mute-extra-tracks-btn"
                      onClick={handleKeepFirstThreeTracks}
                      className="shrink-0 rounded border border-amber-500/50 bg-[var(--bg-card)] px-2.5 py-1 text-[11px] font-medium text-amber-700 dark:text-amber-200 hover:bg-amber-500/15 transition cursor-pointer"
                    >
                      {t("studio.clip.keepFirstThreeBtn")}
                    </button>
                  </div>
                )}

                {/* Top 3 Highlight Pills */}
                <div className="flex flex-wrap gap-2">
                  {analysis.highlights.map((h) => {
                    const isActive =
                      h.startMs === effectiveClipStartMs &&
                      h.endMs === effectiveClipEndMs;
                    return (
                      <button
                        key={h.rank}
                        onClick={() => {
                          cancelClipDebounce();
                          setDraftClipStartMs(null);
                          void mutateProject((d) => {
                            d.duetClip.startMs = h.startMs;
                            d.duetClip.endMs = h.endMs;
                            const curMode = getEffectiveSceneMode(d);
                            if (curMode === "shared_memory") {
                              d.duetClip.sharedMemoryClip = {
                                startMs: h.startMs,
                                endMs: h.endMs,
                              };
                            } else if (curMode === "harmony_hall") {
                              d.duetClip.harmonyHallClip = {
                                startMs: h.startMs,
                                endMs: h.endMs,
                              };
                            }
                          });
                        }}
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
                            (
                            {t("studio.clip.score", {
                              score: Math.round(h.totalScore * 100),
                            })}
                            )
                          </span>
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)] line-clamp-1">
                          {formatHighlightReason(h.reason, t, lang)}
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
                        left: `${(effectiveClipStartMs / totalDuration) * 100}%`,
                        width: `${Math.max(4, (clipDuration / totalDuration) * 100)}%`,
                      }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-mono-num">
                    <span>{t("studio.clip.startOffset")}</span>
                    <input
                      type="range"
                      data-testid="studio-clip-start-slider"
                      min={0}
                      max={Math.max(0, project.meta.durationMs - clipDuration)}
                      step={1000}
                      value={effectiveClipStartMs}
                      onChange={(e) =>
                        handleClipStartSliderChange(Number(e.target.value))
                      }
                      className="flex-1 mx-3 accent-[var(--accent-primary)]"
                    />
                    <span>
                      {formatTimeMs(effectiveClipStartMs)} /{" "}
                      {formatTimeMs(project.meta.durationMs)}
                    </span>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Track List Toolbar */}
          <div className="shrink-0 flex items-center justify-between px-4 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-card)] text-xs">
            <span className="font-medium">
              {t("studio.tracks.header", { count: project.tracks.length })}
            </span>
            <div className="flex items-center gap-1.5">
              {activeTrack && activeTrack.sourceKind === "pitched" && (
                <button
                  onClick={() => void onSplitTrack(activeTrack.id)}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 hover:bg-[var(--bg-muted)] cursor-pointer"
                  title={t("studio.tracks.splitTooltip")}
                >
                  <Scissors className="w-3.5 h-3.5" />
                  {t("studio.tracks.split")}
                </button>
              )}
              {activeTrack && (
                <button
                  onClick={() => void onDuplicateTrack(activeTrack.id)}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 hover:bg-[var(--bg-muted)] cursor-pointer"
                  title={t("studio.tracks.duplicateTooltip")}
                >
                  <Copy className="w-3.5 h-3.5" />
                  {t("studio.tracks.duplicate")}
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
                  {t("studio.tracks.mergeSelected", {
                    count: checkedMergeIds.length,
                  })}
                </button>
              )}
            </div>
          </div>

          {/* Tracks Rows with Mini Piano Roll Strip */}
          <div className="flex-1 overflow-y-auto divide-y divide-[var(--border-subtle)]">
            {project.tracks.map((tr) => {
              const rep = analysis.mappedTracks.find((r) => r.trackId === tr.id);
              const inst = resolveInstrument(
                instMap,
                tr.mapping.targetInstrumentId
              );
              const isSelected = activeTrack?.id === tr.id;
              const isSampled = sampledIds.has(
                inst?.id ??
                  resolveCanonicalInstrumentId(tr.mapping.targetInstrumentId)
              );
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
              const isEffectivelyMuted =
                tr.muted ||
                (Boolean(effectiveSoloTrackId) && tr.id !== effectiveSoloTrackId);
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

                    <div className="w-20 shrink-0">
                      <span
                        className={`inline-block text-[11px] px-1.5 py-0.5 rounded font-mono-num font-medium ${
                          tr.isAnchorTrack
                            ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)]"
                            : "bg-[var(--bg-muted)] text-[var(--text-muted)]"
                        }`}
                      >
                        {tr.isAnchorTrack
                          ? t("studio.track.anchorBadge")
                          : t("studio.track.orderBadge", {
                              order: tr.recordOrder,
                            })}
                      </span>
                    </div>

                    <InstrumentIcon
                      instrument={inst}
                      customIconUrl={
                        inst ? customInstrumentIcons[inst.id] : undefined
                      }
                      size="md"
                    />

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium truncate">
                          {tr.name}
                        </span>
                        <span className="text-[11px] px-1.5 py-0.5 rounded border border-[var(--border-subtle)] text-[var(--text-muted)]">
                          {instrumentName(inst, tr.mapping.targetInstrumentId)}
                        </span>
                        {isDrumMode && (
                          <span className="inline-flex items-center gap-0.5 text-[11px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                            <Drum className="w-3 h-3" />
                            {tr.mapping.mode === "melody_to_drum_8key"
                              ? t("studio.track.modeMelodyToDrum")
                              : t("studio.track.modeDrum8")}
                          </span>
                        )}
                        {isSampled && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-500">
                            {t("studio.track.sampledBadge")}
                          </span>
                        )}
                      </div>

                      <div className="mt-1 flex items-center gap-3 text-[11px] text-[var(--text-muted)] font-mono-num">
                        <span>
                          {t("studio.track.mappedNotes", {
                            count: rep?.mappedNotes ?? 0,
                          })}
                        </span>
                        {rep && rep.foldRatio > 0 && (
                          <span className="text-amber-500">
                            {t("studio.track.foldedRatio", {
                              percent: Math.round(rep.foldRatio * 100),
                            })}
                          </span>
                        )}
                        <span>
                          {t("studio.track.firstNote", {
                            ms: rep?.firstNoteMs ?? 0,
                          })}
                        </span>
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
                        title={t("studio.track.muteTooltip")}
                      >
                        {tr.muted ? (
                          <VolumeX className="w-3.5 h-3.5" />
                        ) : (
                          <Volume2 className="w-3.5 h-3.5" />
                        )}
                      </button>
                      <button
                        onClick={() =>
                          setSoloTrackId((prev) =>
                            prev === tr.id ? null : tr.id
                          )
                        }
                        className={`px-2 py-1 rounded border text-xs font-mono-num cursor-pointer ${
                          effectiveSoloTrackId === tr.id
                            ? "border-amber-500 bg-amber-500/15 text-amber-500 font-semibold"
                            : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                        }`}
                        title={t("studio.track.soloTooltip")}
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
                          title={t("studio.track.deleteTooltip")}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Mini Piano Roll Strip (click anywhere to seek) */}
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      if (rect.width <= 0) return;
                      const ratio = Math.max(
                        0,
                        Math.min(1, (e.clientX - rect.left) / rect.width)
                      );
                      handleSeekAudition(ratio * rowTotalMs);
                    }}
                    title={t("studio.track.clickSeekHint")}
                    className="relative h-9 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden cursor-pointer hover:border-[var(--accent-primary)]/50 transition"
                  >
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
                        {isClipSceneActive
                          ? t("studio.track.emptyClip")
                          : t("studio.track.emptyNotes")}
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
                      {isClipSceneActive
                        ? t("studio.track.clipTag", {
                            duration: formatTimeMs(clipDuration),
                          })
                        : formatTimeMs(rowTotalMs)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Bottom Audition & Launch Overlay Bar */}
          <footer className="shrink-0 px-4 py-2.5 border-t border-[var(--border-subtle)] bg-[var(--bg-card)] space-y-2">
            {/* Row 1: Play/Pause/Stop + Seekable Progress Slider + Launch Overlay */}
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleToggleAudition()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3 py-1.5 text-xs font-medium hover:opacity-90 cursor-pointer"
                >
                  {auditionPlaying ? (
                    <>
                      <Pause className="w-3.5 h-3.5" />
                      {t("studio.footer.pauseAudition")}
                    </>
                  ) : auditionMs > 0 ? (
                    <>
                      <Play className="w-3.5 h-3.5" />
                      {t("studio.footer.resumeAudition")}
                    </>
                  ) : (
                    <>
                      <Play className="w-3.5 h-3.5" />
                      {t("studio.footer.startAudition")}
                    </>
                  )}
                </button>

                {(auditionPlaying || auditionMs > 0) && (
                  <button
                    type="button"
                    onClick={handleStopAudition}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-muted)] px-2.5 py-1.5 text-xs font-medium cursor-pointer"
                    title={t("studio.footer.stopAudition")}
                  >
                    <Square className="w-3 h-3" />
                    {t("studio.footer.stopAudition")}
                  </button>
                )}
              </div>

              {/* Seekable Progress Slider */}
              <div
                className="flex items-center gap-2 flex-1 min-w-[180px]"
                title={t("studio.footer.seekTooltip")}
              >
                <span
                  data-testid="audition-current-time"
                  className="text-xs font-mono-num text-[var(--text-primary)] w-11 text-right shrink-0"
                >
                  {formatTimeMs(playheadScoreMs)}
                </span>
                <input
                  type="range"
                  data-testid="audition-seek-slider"
                  min={0}
                  max={Math.max(1000, auditionDurationMs)}
                  step={50}
                  value={Math.min(Math.max(1000, auditionDurationMs), Math.round(playheadScoreMs))}
                  onChange={(e) => handleSeekAudition(Number(e.target.value))}
                  className="flex-1 h-1.5 accent-[var(--accent-primary)] cursor-pointer"
                />
                <span className="text-xs font-mono-num text-[var(--text-muted)] w-11 shrink-0">
                  {formatTimeMs(auditionDurationMs)}
                </span>
              </div>

              <button
                type="button"
                onClick={onOpenOverlay}
                className="shrink-0 inline-flex items-center gap-1.5 rounded-md border border-[var(--accent-primary)] text-[var(--accent-primary)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--accent-primary)]/10 cursor-pointer"
              >
                {t("studio.footer.openOverlay")}
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Row 2: Stepless Speed Slider (0.50x-2.00x) + 7 Quick Presets */}
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-[var(--text-muted)] shrink-0">
                {t("studio.footer.speedLabel")}
              </span>
              <input
                type="range"
                data-testid="audition-speed-slider"
                min={0.5}
                max={2.0}
                step={0.05}
                value={speed}
                onChange={(e) => handleSpeedChange(Number(e.target.value))}
                className="w-28 h-1.5 accent-[var(--accent-primary)] cursor-pointer"
              />
              <span
                data-testid="audition-speed-value"
                className="font-mono-num font-semibold text-[var(--text-primary)] w-11 shrink-0"
              >
                {speed.toFixed(2)}x
              </span>

              <div className="flex flex-wrap items-center gap-1">
                {SPEED_PRESETS.map((preset) => {
                  const active = Math.abs(speed - preset) < 0.005;
                  return (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => handleSpeedChange(preset)}
                      className={`px-2 py-0.5 rounded-full border font-mono-num text-[11px] transition cursor-pointer ${
                        active
                          ? "border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
                          : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)]"
                      }`}
                    >
                      {preset}x
                    </button>
                  );
                })}
              </div>
            </div>
          </footer>
        </div>

        {/* Right: Single-Track Dynamic Inspector */}
        <aside className="w-80 shrink-0 bg-[var(--bg-card)] p-4 overflow-y-auto space-y-4">
          {activeTrack && activeReport ? (
            <>
              <div>
                <div className="text-xs text-[var(--text-muted)]">
                  {t("studio.inspector.selectedTrack")}
                </div>
                <input
                  data-testid="studio-track-name-input"
                  aria-invalid={trackNameSaveFailed || undefined}
                  data-save-failed={trackNameSaveFailed ? "true" : undefined}
                  value={trackNameDraft}
                  onChange={(e) => {
                    setTrackNameDraft(e.target.value);
                    if (trackNameSaveFailed) setTrackNameSaveFailed(false);
                  }}
                  onBlur={() => void commitTrackNameDraft(trackNameDraft)}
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
                      void commitTrackNameDraft(trackNameDraft);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setTrackNameDraft(activeTrack.name);
                      setTrackNameSaveFailed(false);
                      lastCommittedTrackNameRef.current = null;
                    }
                  }}
                  className={`mt-1 w-full rounded border bg-[var(--bg-surface)] px-2.5 py-1.5 text-sm font-medium outline-none ${
                    trackNameSaveFailed
                      ? "border-red-500/70 focus:border-red-500"
                      : "border-[var(--border-subtle)] focus:border-[var(--accent-primary)]"
                  }`}
                />
              </div>

              {/* Target Instrument Selector */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium block">
                    {t("studio.inspector.instrumentLabel")}
                  </label>
                  <button
                    type="button"
                    onClick={() => setPickerOpen(true)}
                    className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer"
                    title={t("studio.inspector.openPickerTooltip")}
                  >
                    <LayoutGrid className="w-3 h-3" />
                    {t("studio.inspector.openPickerBtn")}
                  </button>
                </div>

                {/* Selected Instrument Preview Card */}
                <button
                  type="button"
                  onClick={() => setPickerOpen(true)}
                  className="w-full text-left rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-muted)]/70 p-2.5 flex items-center gap-2.5 transition cursor-pointer"
                  title={t("studio.inspector.openPickerTooltip")}
                >
                  <InstrumentIcon
                    instrument={activeInst}
                    customIconUrl={
                      activeInst
                        ? customInstrumentIcons[activeInst.id]
                        : undefined
                    }
                    size="md"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium truncate text-[var(--text-primary)]">
                      {instrumentName(
                        activeInst,
                        activeTrack.mapping.targetInstrumentId
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10px] font-mono-num text-[var(--text-muted)]">
                      {activeInst && (
                        <span>
                          {t("common.keyCount", { count: activeInst.keyCount })}
                        </span>
                      )}
                      {activeInst && activeInst.keyCount === 15 && (
                        <span>
                          · C{activeInst.baseOctave}–C{activeInst.baseOctave + 2}
                        </span>
                      )}
                      {activeInst?.supportsSustain && (
                        <span className="text-blue-500">
                          {t("studio.inspector.instrumentSustainTag")}
                        </span>
                      )}
                      {activeInst && sampledIds.has(activeInst.id) && (
                        <span className="text-emerald-500">
                          {t("studio.inspector.instrumentSampledTag")}
                        </span>
                      )}
                    </div>
                  </div>
                </button>

                <select
                  value={activeInst?.id ?? activeTrack.mapping.targetInstrumentId}
                  onChange={(e) => handleInstrumentChange(e.target.value)}
                  className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs"
                >
                  {instruments.map((inst) => (
                    <option key={inst.id} value={inst.id}>
                      {instrumentName(inst)} (
                      {t("common.keyCount", { count: inst.keyCount })}
                      {inst.supportsSustain
                        ? t("studio.inspector.instrumentSustainTag")
                        : ""}
                      {sampledIds.has(inst.id)
                        ? t("studio.inspector.instrumentSampledTag")
                        : ""}
                      )
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-[var(--text-muted)]">
                  {t("studio.inspector.instrumentHint")}
                </p>
              </div>

              {/* Dynamic Mode Controls */}
              {activeTrack.mapping.mode === "gm_drum_8key" ||
              activeTrack.mapping.mode === "melody_to_drum_8key" ? (
                <div className="space-y-3 pt-2 border-t border-[var(--border-subtle)]">
                  {/* Bound Drum 8-Key Pad Labels Preview */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium">
                        {t("studio.inspector.drumProfileTitle")}
                      </span>
                      <span className="text-[10px] text-[var(--text-muted)]">
                        {activeDrumProfile
                          ? t("studio.inspector.drumProfileCalibrated")
                          : t("studio.inspector.drumProfileDefault")}
                      </span>
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {activeDrumPadLabels.map((lbl, idx) => {
                        const drumInst = resolveInstrument(
                          instMap,
                          activeTrack.mapping.targetInstrumentId
                        );
                        const displayLbl = drumPadLabel(lbl);
                        return (
                          <button
                            key={idx}
                            onClick={() => {
                              if (drumInst) {
                                void auditionEngine.previewKey(
                                  drumInst,
                                  idx,
                                  0
                                );
                              }
                            }}
                            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-muted)] px-1 py-1 text-center cursor-pointer transition"
                            title={t("studio.inspector.drumPadPreviewTooltip", {
                              index: idx,
                              label: displayLbl,
                            })}
                          >
                            <div className="text-[9px] font-mono-num text-[var(--text-muted)]">
                              {t("studio.inspector.drumPadTitle", {
                                index: idx,
                              })}
                            </div>
                            <div className="text-[11px] font-medium truncate">
                              {displayLbl}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-medium block">
                      {t("studio.inspector.drumModeLabel")}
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
                        <option value="gm_drum_8key">
                          {t("studio.inspector.drumModeGm")}
                        </option>
                      )}
                      <option value="melody_to_drum_8key">
                        {t("studio.inspector.drumModeMelody")}
                      </option>
                    </select>
                  </div>

                  {activeTrack.mapping.mode === "melody_to_drum_8key" ? (
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium block">
                        {t("studio.inspector.m2dStrategyLabel")}
                      </label>
                      {(
                        [
                          {
                            id: "pitch_buckets",
                            label: t("studio.inspector.m2dPitchBuckets"),
                          },
                          {
                            id: "beat_accent",
                            label: t("studio.inspector.m2dBeatAccent"),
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
                          {t("studio.inspector.drumSimplifyLabel")}
                        </label>
                        <div className="grid grid-cols-3 gap-1.5 text-xs">
                          {(
                            [
                              {
                                id: "full",
                                label: t("studio.inspector.drumSimplifyFull"),
                              },
                              {
                                id: "medium",
                                label: t("studio.inspector.drumSimplifyMedium"),
                              },
                              {
                                id: "backbone",
                                label: t(
                                  "studio.inspector.drumSimplifyBackbone"
                                ),
                              },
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
                          {t("studio.inspector.gmMapLabel")}
                        </label>
                        <div className="space-y-1.5">
                          {GM_DRUM_ITEMS.map(({ gm, labelKey }) => {
                            const effectiveMap =
                              resolveEffectiveDrumMap(activeTrack);
                            const currentPad = effectiveMap[gm] ?? 0;
                            const drumInst = resolveInstrument(
                              instMap,
                              activeTrack.mapping.targetInstrumentId
                            );
                            return (
                              <div
                                key={gm}
                                className="flex items-center justify-between text-xs gap-2"
                              >
                                <span className="text-[var(--text-muted)] truncate">
                                  {t(labelKey)}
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
                                        {t("studio.inspector.drumPadTitle", {
                                          index: k,
                                        })}
                                        ·{drumPadLabel(activeDrumPadLabels[k])}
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
                                      {t("studio.inspector.previewBtn")}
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
                            ? t("common.saving")
                            : t("studio.inspector.saveDrumDefault")}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <div className="space-y-3 pt-2 border-t border-[var(--border-subtle)]">
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-xs">
                      <span className="font-medium">
                        {t("studio.inspector.octaveShiftLabel")}
                      </span>
                      <span className="font-mono-num text-[var(--text-muted)]">
                        {t("studio.inspector.octaveEffective", {
                          shift: `${activeReport.chosenOctaveShift >= 0 ? "+" : ""}${activeReport.chosenOctaveShift}`,
                        })}
                      </span>
                    </div>
                    {(() => {
                      const isOctaveAuto =
                        !activeTrack.mapping.lockOctaveShift &&
                        activeTrack.mapping.octaveShift === 0;
                      return (
                        <div className="grid grid-cols-6 gap-1 text-xs font-mono-num">
                          <button
                            type="button"
                            data-testid="studio-octave-auto-btn"
                            aria-pressed={isOctaveAuto}
                            title={t("studio.inspector.octaveAutoTooltip")}
                            onClick={() =>
                              updateTrackMapping({
                                octaveShift: 0,
                                lockOctaveShift: false,
                              })
                            }
                            className={`py-1 rounded border cursor-pointer ${
                              isOctaveAuto
                                ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/10 text-[var(--accent-primary)] font-medium"
                                : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                            }`}
                          >
                            {t("studio.inspector.octaveAuto")}
                          </button>
                          {[-2, -1, 0, 1, 2].map((shift) => {
                            const selected =
                              !isOctaveAuto &&
                              activeTrack.mapping.octaveShift === shift;
                            return (
                              <button
                                key={shift}
                                type="button"
                                data-testid={`studio-octave-shift-${shift}`}
                                aria-pressed={selected}
                                title={
                                  shift === 0
                                    ? t("studio.inspector.octaveLockZeroTooltip")
                                    : undefined
                                }
                                onClick={() =>
                                  updateTrackMapping({
                                    octaveShift: shift,
                                    lockOctaveShift: true,
                                  })
                                }
                                className={`py-1 rounded border cursor-pointer ${
                                  selected
                                    ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/10 text-[var(--accent-primary)] font-medium"
                                    : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                                }`}
                              >
                                {shift > 0 ? `+${shift}` : shift}
                              </button>
                            );
                          })}
                        </div>
                      );
                    })()}
                  </div>

                  <div className="rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2.5 text-xs space-y-1 font-mono-num">
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">
                        {t("studio.inspector.statMapped")}
                      </span>
                      <span>
                        {activeReport.mappedNotes} /{" "}
                        {activeReport.totalSourceNotes}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">
                        {t("studio.inspector.statAccidentals")}
                      </span>
                      <span>{activeReport.accidentalCount}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">
                        {t("studio.inspector.statFoldRatio")}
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
                      <span>{t("studio.inspector.foldWarning")}</span>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <p className="text-xs text-[var(--text-muted)]">
              {t("studio.inspector.empty")}
            </p>
          )}
        </aside>
      </div>

      {/* Visual Instrument Closet Picker Modal */}
      {pickerOpen && activeTrack && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={closePicker}
        >
          <div
            className="w-full max-w-3xl max-h-[82vh] flex flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--text-primary)] shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 flex items-center justify-between px-5 py-3.5 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2.5 min-w-0">
                <LayoutGrid className="w-4 h-4 text-[var(--accent-primary)] shrink-0" />
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold truncate">
                    {t("studio.inspector.pickerTitle")}
                  </h3>
                  <p className="text-[11px] text-[var(--text-muted)] truncate">
                    {t("studio.inspector.pickerSubtitle", {
                      track: activeTrack.name,
                    })}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closePicker}
                className="p-1.5 rounded hover:bg-[var(--bg-muted)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                title={t("common.close")}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="shrink-0 px-5 py-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] space-y-2.5">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.target.value)}
                  placeholder={t("studio.inspector.pickerSearch")}
                  autoFocus
                  className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] pl-8 pr-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    {
                      id: "all",
                      label: t("atlas.filter.all", { count: pickerCounts.all }),
                    },
                    {
                      id: "15key",
                      label: t("atlas.filter.key15", {
                        count: pickerCounts["15key"],
                      }),
                    },
                    {
                      id: "8key",
                      label: t("atlas.filter.key8", {
                        count: pickerCounts["8key"],
                      }),
                    },
                    {
                      id: "sustain",
                      label: t("atlas.filter.sustain", {
                        count: pickerCounts.sustain,
                      }),
                    },
                    {
                      id: "sampled",
                      label: t("atlas.filter.sampled", {
                        count: pickerCounts.sampled,
                      }),
                    },
                  ] as Array<{ id: PickerFilter; label: string }>
                ).map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setPickerFilter(pill.id)}
                    className={`px-2.5 py-1 rounded-full text-[11px] border transition cursor-pointer ${
                      pickerFilter === pill.id
                        ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] border-[var(--accent-primary)] font-medium"
                        : "bg-[var(--bg-card)] border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4">
              {pickerInstruments.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                  {t("studio.inspector.pickerEmpty")}
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
                  {pickerInstruments.map((inst) => {
                    const isCurrent =
                      inst.id ===
                      (activeInst?.id ?? activeTrack.mapping.targetInstrumentId);
                    const isSampled = sampledIds.has(inst.id);
                    return (
                      <button
                        key={inst.id}
                        type="button"
                        onClick={() => {
                          handleInstrumentChange(inst.id);
                          closePicker();
                        }}
                        className={`text-left rounded-lg border p-2.5 flex items-center gap-2.5 transition cursor-pointer ${
                          isCurrent
                            ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/12 ring-1 ring-[var(--accent-primary)]/40"
                            : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-muted)]"
                        }`}
                      >
                        <InstrumentIcon
                          instrument={inst}
                          customIconUrl={customInstrumentIcons[inst.id]}
                          size="md"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-medium truncate text-[var(--text-primary)]">
                            {instrumentName(inst)}
                          </div>
                          <div className="mt-0.5 text-[10px] font-mono-num text-[var(--text-muted)] truncate">
                            {inst.keyCount === 15
                              ? `C${inst.baseOctave}–C${inst.baseOctave + 2}`
                              : t("common.keyCount", { count: inst.keyCount })}
                            {inst.supportsSustain
                              ? t("studio.inspector.instrumentSustainTag")
                              : ""}
                          </div>
                          {isSampled && (
                            <div className="mt-0.5 text-[10px] text-emerald-500 font-medium truncate">
                              {t("studio.track.sampledBadge")}
                            </div>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
