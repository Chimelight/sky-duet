import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Grid,
  Mic,
  Pause,
  Play,
  Radio,
  Square,
  X,
} from "lucide-react";
import {
  KEY_NAMES,
  formatTimeMs,
  type AppSettings,
  type CalibrationResponse,
  type InstrumentProfile,
  type PlaybackSnapshot,
  type ProjectAnalysisResponse,
} from "../types";
import {
  listCustomInstrumentIcons,
  onHotkey,
  onInstrumentIconsUpdated,
  onSettingsUpdated,
  setOverlayClickThrough,
} from "../lib/bridge";
import { useI18n } from "../lib/i18n";
import { InstrumentIcon } from "./InstrumentIcon";

interface OverlayViewProps {
  analysis: ProjectAnalysisResponse | null;
  instruments: InstrumentProfile[];
  customInstrumentIcons?: Record<string, string>;
  settings: AppSettings;
  snapshot: PlaybackSnapshot;
  isStandaloneWindow: boolean;
  enableGlobalHotkeys: boolean;
  onCloseOverlay: () => void;
  onCalibrateKey: () => Promise<CalibrationResponse>;
  onStartTrack: (params: {
    trackId: string;
    speed: number;
    armedAudioSync: boolean;
  }) => Promise<void>;
  onTogglePause: () => Promise<void>;
  onEmergencyStop: () => Promise<void>;
  onChangeOffset: (deltaMs: number) => Promise<void>;
  onRefreshSnapshot?: () => Promise<void>;
}

export const OverlayView: React.FC<OverlayViewProps> = ({
  analysis,
  instruments,
  customInstrumentIcons,
  settings,
  snapshot,
  isStandaloneWindow,
  enableGlobalHotkeys,
  onCloseOverlay,
  onCalibrateKey,
  onStartTrack,
  onTogglePause,
  onEmergencyStop,
  onChangeOffset,
  onRefreshSnapshot,
}) => {
  const { t, instrumentName } = useI18n();
  const [expanded, setExpanded] = useState(true);
  const [showGuide, setShowGuide] = useState(false);
  const [selectedTrackId, setSelectedTrackId] = useState<string>("");
  const [recordedIds, setRecordedIds] = useState<Set<string>>(new Set());
  const [useAudioSync, setUseAudioSync] = useState(true);
  const [speed, setSpeed] = useState(1.0);
  const [calibrating, setCalibrating] = useState(false);
  const [localCustomIcons, setLocalCustomIcons] = useState<
    Record<string, string>
  >({});
  const [hotkeyNotice, setHotkeyNotice] = useState<{
    text: string;
    tone: "info" | "danger";
  } | null>(null);

  const noticeTimerRef = useRef<number | null>(null);
  const lastProjectTitleRef = useRef<string | null>(null);

  const flashNotice = useCallback(
    (text: string, tone: "info" | "danger" = "info") => {
      setHotkeyNotice({ text, tone });
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
      noticeTimerRef.current = window.setTimeout(() => {
        setHotkeyNotice(null);
        noticeTimerRef.current = null;
      }, 2800);
    },
    []
  );

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const project = analysis?.project ?? null;
  const tracks = project?.tracks ?? [];
  const activeTrack =
    tracks.find((tr) => tr.id === selectedTrackId) ?? tracks[0] ?? null;
  const instMap = new Map(instruments.map((i) => [i.id, i]));
  const activeInst = activeTrack
    ? instMap.get(activeTrack.mapping.targetInstrumentId)
    : null;

  // Keep selected track valid whenever project updates from Main Window
  useEffect(() => {
    if (tracks.length === 0) {
      if (selectedTrackId) setSelectedTrackId("");
      return;
    }
    const stillExists = tracks.some((tr) => tr.id === selectedTrackId);
    if (!stillExists) {
      setSelectedTrackId(tracks[0].id);
    }
    const titleKey = project
      ? `${project.meta.title}_${project.meta.durationMs}`
      : null;
    if (titleKey !== lastProjectTitleRef.current) {
      lastProjectTitleRef.current = titleKey;
      setRecordedIds(new Set());
    }
  }, [tracks, selectedTrackId, project]);

  useEffect(() => {
    let cancelled = false;
    const loadIcons = () => {
      void listCustomInstrumentIcons()
        .then((icons) => {
          if (!cancelled) setLocalCustomIcons(icons);
        })
        .catch(() => {});
    };
    loadIcons();

    const unlisteners: Array<() => void> = [];
    void (async () => {
      const uIcons = await onInstrumentIconsUpdated(loadIcons);
      if (cancelled) {
        uIcons();
      } else {
        unlisteners.push(uIcons);
      }
      const uSettings = await onSettingsUpdated(() => {
        loadIcons();
      });
      if (cancelled) {
        uSettings();
      } else {
        unlisteners.push(uSettings);
      }
    })();

    return () => {
      cancelled = true;
      for (const fn of unlisteners) fn();
    };
  }, []);

  const effectiveCustomIcons = customInstrumentIcons
    ? { ...localCustomIcons, ...customInstrumentIcons }
    : localCustomIcons;

  useEffect(() => {
    if (!isStandaloneWindow) return;
    // Enable click-through automatically when collapsed into Mini Capsule in standalone Tauri overlay
    void setOverlayClickThrough(!expanded).catch(() => {});
  }, [expanded, isStandaloneWindow]);

  const statusColor =
    snapshot.state === "playing"
      ? "bg-emerald-400"
      : snapshot.state === "armed"
        ? "bg-blue-400 animate-pulse"
        : snapshot.state === "paused"
          ? "bg-amber-400"
          : snapshot.state === "calibrating"
            ? "bg-cyan-400 animate-pulse"
            : "bg-slate-400";

  const statusLabel =
    snapshot.state === "playing"
      ? t("overlay.status.playing")
      : snapshot.state === "armed"
        ? t("overlay.status.armed")
        : snapshot.state === "paused"
          ? t("overlay.status.paused")
          : snapshot.state === "calibrating"
            ? t("overlay.status.calibrating")
            : t("overlay.status.idle");

  const is8Key =
    activeTrack?.mapping.mode === "gm_drum_8key" ||
    activeTrack?.mapping.mode === "melody_to_drum_8key" ||
    activeTrack?.mapping.mode === "pitched_8key";

  const handleCalibrate = async () => {
    if (calibrating) return;
    setCalibrating(true);
    try {
      const res = await onCalibrateKey();
      flashNotice(
        t("overlay.notice.calibrated", {
          key: res.keyName,
          octave: res.octave,
        })
      );
    } catch (err) {
      flashNotice(
        t("overlay.notice.calibrateFailed", { error: String(err) }),
        "danger"
      );
    } finally {
      setCalibrating(false);
    }
  };

  const handlePrimaryAction = async () => {
    if (snapshot.state === "playing" || snapshot.state === "paused") {
      await onTogglePause();
      return;
    }
    if (!activeTrack) {
      flashNotice(t("overlay.notice.noProject"), "danger");
      return;
    }
    const isDuetOverdub =
      project?.playMode === "duet" && !activeTrack.isAnchorTrack && useAudioSync;
    await onStartTrack({
      trackId: activeTrack.id,
      speed,
      armedAudioSync: isDuetOverdub,
    });
    if (isDuetOverdub) {
      setExpanded(false);
      flashNotice(t("overlay.notice.armed", { track: activeTrack.name }));
    } else {
      flashNotice(t("overlay.notice.started", { track: activeTrack.name }));
    }
    setRecordedIds((prev) => new Set(prev).add(activeTrack.id));
  };

  // Ref always holds latest state & handlers so global hotkey callbacks never read stale closures
  const latestRef = useRef({
    tracks,
    activeTrack,
    handleCalibrate,
    handlePrimaryAction,
    onRefreshSnapshot,
    flashNotice,
    t,
  });
  latestRef.current = {
    tracks,
    activeTrack,
    handleCalibrate,
    handlePrimaryAction,
    onRefreshSnapshot,
    flashNotice,
    t,
  };

  useEffect(() => {
    if (!enableGlobalHotkeys) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    void onHotkey((action) => {
      const cur = latestRef.current;
      switch (action) {
        case "calibrate_key":
          void cur.handleCalibrate();
          break;
        case "toggle_overlay":
          setExpanded((v) => !v);
          break;
        case "play_or_arm":
          void cur.handlePrimaryAction();
          break;
        case "emergency_stop":
          cur.flashNotice(cur.t("overlay.notice.emergencyStop"), "danger");
          if (cur.onRefreshSnapshot) {
            void cur.onRefreshSnapshot();
          }
          break;
        case "prev_track": {
          if (cur.tracks.length === 0) break;
          const idx = cur.tracks.findIndex((tr) => tr.id === cur.activeTrack?.id);
          const nextIdx = idx <= 0 ? cur.tracks.length - 1 : idx - 1;
          const nextTrack = cur.tracks[nextIdx];
          if (nextTrack) {
            setSelectedTrackId(nextTrack.id);
            cur.flashNotice(
              cur.t("overlay.notice.prevTrack", { track: nextTrack.name })
            );
          }
          break;
        }
        case "next_track": {
          if (cur.tracks.length === 0) break;
          const idx = cur.tracks.findIndex((tr) => tr.id === cur.activeTrack?.id);
          const nextIdx =
            idx < 0 || idx >= cur.tracks.length - 1 ? 0 : idx + 1;
          const nextTrack = cur.tracks[nextIdx];
          if (nextTrack) {
            setSelectedTrackId(nextTrack.id);
            cur.flashNotice(
              cur.t("overlay.notice.nextTrack", { track: nextTrack.name })
            );
          }
          break;
        }
        case "toggle_guide":
          setShowGuide((v) => !v);
          break;
      }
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
  }, [enableGlobalHotkeys]);

  const bgStyle: React.CSSProperties = {
    backgroundColor: `rgba(15, 20, 32, ${settings.overlayOpacity})`,
  };

  return (
    <div
      className={`${
        isStandaloneWindow ? "w-full p-2" : "w-full max-w-[600px]"
      } text-slate-100 select-none`}
    >
      {/* State 1: Mini Capsule Bar (Always visible header) */}
      <div
        style={bgStyle}
        data-tauri-drag-region
        className="h-9 px-3 rounded-lg border border-white/15 backdrop-blur-md flex items-center justify-between gap-3 shadow-lg text-xs"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-2 h-2 rounded-full shrink-0 ${statusColor}`} />
          <span className="font-medium shrink-0">{statusLabel}</span>
          <span className="text-white/40">|</span>
          <span className="truncate font-medium">
            {project?.meta.title ?? t("overlay.noProject")}
          </span>
          {activeTrack && (
            <span className="shrink-0 text-[11px] px-1.5 py-0.5 rounded bg-white/10 text-slate-200">
              {activeTrack.name} · {instrumentName(activeInst)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0 font-mono-num">
          <span className="text-[11px] text-slate-300">
            {formatTimeMs(snapshot.currentMs)}/{formatTimeMs(snapshot.totalMs)}
          </span>
          <span className="text-[11px] px-1.5 py-0.5 rounded bg-white/10">
            {t("overlay.keyTag", {
              key: KEY_NAMES[settings.sync.detectedSceneKey],
            })}
          </span>
          <button
            onClick={() => setExpanded((v) => !v)}
            className="p-1 rounded hover:bg-white/10 cursor-pointer"
            title={t("overlay.toggleConsoleTooltip")}
          >
            {expanded ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            onClick={onCloseOverlay}
            className="p-1 rounded hover:bg-white/10 cursor-pointer"
            title={t("overlay.closeTooltip")}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Hotkey Live Feedback Strip (visible even in Mini Capsule mode) */}
      {hotkeyNotice && (
        <div
          className={`mt-1 px-3 py-1 rounded-md border text-[11px] backdrop-blur-md shadow ${
            hotkeyNotice.tone === "danger"
              ? "bg-red-950/85 border-red-400/50 text-red-200"
              : "bg-slate-900/85 border-blue-400/40 text-blue-200"
          }`}
        >
          {hotkeyNotice.text}
        </div>
      )}

      {/* State 2: Expanded Console */}
      {expanded && (
        <div
          style={bgStyle}
          className="mt-1.5 rounded-lg border border-white/15 backdrop-blur-md p-3.5 shadow-xl space-y-3 text-xs"
        >
          {/* Scene Key Row */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-white/10">
            <div className="flex items-center gap-2">
              <span className="text-slate-400">
                {t("overlay.sceneKeyLabel")}
              </span>
              <span className="font-mono-num font-semibold text-white">
                {t("overlay.sceneKeyValue", {
                  key: KEY_NAMES[settings.sync.detectedSceneKey],
                  octave: settings.sync.detectedSceneOctave,
                })}
              </span>
            </div>
            <button
              disabled={calibrating}
              onClick={() => void handleCalibrate()}
              className="inline-flex items-center gap-1 rounded bg-white/10 hover:bg-white/15 px-2.5 py-1 font-medium cursor-pointer disabled:opacity-50"
            >
              <Mic className="w-3.5 h-3.5 text-blue-400" />
              {calibrating
                ? t("overlay.calibrating")
                : t("overlay.calibrateBtn")}
            </button>
          </div>

          {/* Track Picker for Duet Overdubbing */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>
                {project?.playMode === "duet"
                  ? t("overlay.trackHintDuet")
                  : t("overlay.trackHintSolo")}
              </span>
              <span className="font-mono-num text-[10px] opacity-80">
                {t("overlay.switchTrackHotkey")}
              </span>
            </div>
            <div className="space-y-1 max-h-36 overflow-y-auto">
              {tracks.map((tr) => {
                const inst = instMap.get(tr.mapping.targetInstrumentId);
                const selected = activeTrack?.id === tr.id;
                const done = recordedIds.has(tr.id);
                return (
                  <button
                    key={tr.id}
                    onClick={() => setSelectedTrackId(tr.id)}
                    className={`w-full text-left px-2.5 py-1.5 rounded border flex items-center justify-between cursor-pointer transition ${
                      selected
                        ? "border-blue-400 bg-blue-500/20"
                        : "border-white/10 bg-white/5 hover:bg-white/10"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <InstrumentIcon
                        instrument={inst}
                        customIconUrl={
                          inst ? effectiveCustomIcons[inst.id] : undefined
                        }
                        size="xs"
                      />
                      <span className="font-mono-num text-[11px] text-blue-300 shrink-0">
                        {tr.isAnchorTrack
                          ? t("overlay.trackAnchorTag")
                          : t("overlay.trackOrderTag", {
                              order: tr.recordOrder,
                            })}
                      </span>
                      <span className="truncate font-medium">{tr.name}</span>
                      <span className="text-[11px] text-slate-400 truncate">
                        {instrumentName(inst)}
                      </span>
                    </div>
                    <span className="text-[11px] text-emerald-400 shrink-0">
                      {done
                        ? t("overlay.trackDone")
                        : tr.isAnchorTrack
                          ? t("overlay.trackFirst")
                          : t("overlay.trackAudioSync")}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Sync Mode & Offset Controls */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px]">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={useAudioSync}
                onChange={(e) => setUseAudioSync(e.target.checked)}
              />
              {t("overlay.armCheckbox")}
            </label>

            <div className="flex items-center gap-1 font-mono-num">
              <span className="text-slate-400">{t("overlay.offsetLabel")}</span>
              <button
                onClick={() => void onChangeOffset(-5)}
                className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-white/20 cursor-pointer"
              >
                -5
              </button>
              <span className="w-12 text-center">
                {settings.sync.userOffsetMs > 0 ? "+" : ""}
                {settings.sync.userOffsetMs}ms
              </span>
              <button
                onClick={() => void onChangeOffset(5)}
                className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-white/20 cursor-pointer"
              >
                +5
              </button>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10">
            <div className="flex items-center gap-2">
              <button
                onClick={() => void handlePrimaryAction()}
                disabled={!activeTrack}
                className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 hover:bg-blue-500 text-white px-3 py-1.5 font-medium cursor-pointer disabled:opacity-40"
              >
                {snapshot.state === "playing" ? (
                  <>
                    <Pause className="w-3.5 h-3.5" />
                    {t("overlay.btnPause")}
                  </>
                ) : snapshot.state === "paused" ? (
                  <>
                    <Play className="w-3.5 h-3.5" />
                    {t("overlay.btnResume")}
                  </>
                ) : project?.playMode === "duet" &&
                  activeTrack &&
                  !activeTrack.isAnchorTrack &&
                  useAudioSync ? (
                  <>
                    <Radio className="w-3.5 h-3.5" />
                    {t("overlay.btnArm")}
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5" />
                    {t("overlay.btnPlay")}
                  </>
                )}
              </button>

              <button
                onClick={() => {
                  void onEmergencyStop();
                  flashNotice(t("overlay.notice.stoppedManual"), "danger");
                }}
                className="inline-flex items-center gap-1 rounded-md bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-300 px-2.5 py-1.5 font-medium cursor-pointer"
              >
                <Square className="w-3 h-3" />
                {t("overlay.btnStop")}
              </button>
            </div>

            <div className="flex items-center gap-2">
              <select
                value={speed}
                onChange={(e) => setSpeed(Number(e.target.value))}
                className="rounded bg-white/10 border border-white/15 px-1.5 py-1 text-[11px] font-mono-num"
              >
                {[0.75, 0.9, 1.0, 1.1, 1.25].map((s) => (
                  <option key={s} value={s} className="bg-slate-900">
                    {s.toFixed(2)}x
                  </option>
                ))}
              </select>

              <button
                onClick={() => setShowGuide((v) => !v)}
                className={`inline-flex items-center gap-1 rounded px-2 py-1 border cursor-pointer ${
                  showGuide
                    ? "border-blue-400 bg-blue-500/20 text-blue-300"
                    : "border-white/15 bg-white/5 text-slate-300"
                }`}
                title={t("overlay.guideTooltip")}
              >
                <Grid className="w-3.5 h-3.5" />
                {t("overlay.guideBtn")}
              </button>
            </div>
          </div>

          <div className="text-[11px] text-slate-400 truncate">
            {t("overlay.statusLine", {
              message: snapshot.statusMessage || statusLabel,
            })}
          </div>
        </div>
      )}

      {/* State 3: Optional Semi-Transparent Follow-Along Key Grid */}
      {showGuide && (
        <div
          style={bgStyle}
          className="mt-1.5 rounded-lg border border-white/15 backdrop-blur-md p-3 shadow-lg"
        >
          <div className="text-[11px] text-slate-400 mb-2">
            {t("overlay.guideHeader", {
              layout: is8Key
                ? t("overlay.guideLayout8")
                : t("overlay.guideLayout15"),
            })}
          </div>
          <div
            className={`grid gap-1.5 ${is8Key ? "grid-cols-4" : "grid-cols-5"}`}
          >
            {(is8Key ? settings.keys8 : settings.keys15).map((label, idx) => {
              const lit = snapshot.activeKeys.includes(idx);
              return (
                <div
                  key={idx}
                  className={`h-10 rounded border flex items-center justify-center font-mono-num text-xs font-semibold transition ${
                    lit
                      ? "bg-blue-500 text-white border-blue-300 scale-95"
                      : "bg-white/5 text-slate-300 border-white/10"
                  }`}
                >
                  {label}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
