import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  GripVertical,
  Lock,
  Mic,
  Pause,
  Play,
  Radio,
  Square,
  Unlock,
  X,
} from "lucide-react";
import {
  KEY_NAMES,
  SOLO_MIXDOWN_TRACK_ID,
  formatTimeMs,
  getEffectiveSceneMode,
  type AppSettings,
  type CalibrationResponse,
  type InstrumentProfile,
  type OverlayBannerEvent,
  type OverlayBannerTone,
  type PlaybackSnapshot,
  type ProjectAnalysisResponse,
  type SamplerProgressEvent,
  type SavedProjectMeta,
} from "../types";
import {
  formatIpcError,
  isDesktopRuntimeRequiredError,
  isIpcTimeoutError,
  onHotkey,
  onOverlayBanner,
  onOverlayVisibility,
  onSamplerProgress,
  setOverlayClickThrough,
  setOverlayWindowSize,
  startCurrentWindowDragging,
} from "../lib/bridge";
import {
  containsCjk,
  formatOverlayBanner,
  formatPlaybackSnapshotStatus,
  formatPlaybackStateLabel,
  formatSamplerProgress,
} from "../lib/playbackSnapshot";
import { resolveInstrument } from "../lib/instrumentResolve";
import { useI18n } from "../lib/i18n";
import { InstrumentIcon } from "./InstrumentIcon";

interface OverlayViewProps {
  analysis: ProjectAnalysisResponse | null;
  activeProjectId?: string | null;
  siblingArrangements?: SavedProjectMeta[];
  instruments: InstrumentProfile[];
  customInstrumentIcons?: Record<string, string>;
  settings: AppSettings;
  snapshot: PlaybackSnapshot;
  isStandaloneWindow: boolean;
  enableGlobalHotkeys: boolean;
  onCloseOverlay: () => void;
  onSwitchArrangement?: (projectId: string) => Promise<void>;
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

type BannerTone = OverlayBannerTone;

type BannerNoticeState = {
  tone: BannerTone;
  text?: string;
  event?: OverlayBannerEvent;
};

const EMPTY_CUSTOM_ICONS: Record<string, string> = {};

const CALIBRATE_BANNER_CODES = new Set<string>([
  "calibrate_audio_capture_failed",
  "calibrate_silent_audio",
  "calibrate_noisy_audio",
  "calibrate_success",
  "focus_target_failed",
]);

const PLAYBACK_BANNER_CODES = new Set<string>([
  "focus_target_failed",
  "armed_stream_failed",
  "armed_anchor_unpitched",
  "armed_anchor_invalid_pitch",
  "armed_timeout_octave_mismatch",
  "armed_timeout",
  "armed_cancelled",
]);

function isClientIpcTransportError(err: unknown): boolean {
  if (typeof isIpcTimeoutError === "function" && isIpcTimeoutError(err)) {
    return true;
  }
  if (
    typeof isDesktopRuntimeRequiredError === "function" &&
    isDesktopRuntimeRequiredError(err)
  ) {
    return true;
  }
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return code === "IPC_TIMEOUT" || code === "DESKTOP_RUNTIME_REQUIRED";
  }
  return false;
}

function isTerminalSamplerProgress(ev: SamplerProgressEvent): boolean {
  return (
    ev.phase === "done" || ev.phase === "completed" || ev.phase === "error"
  );
}

export const OverlayView: React.FC<OverlayViewProps> = ({
  analysis,
  activeProjectId = null,
  siblingArrangements = [],
  instruments,
  customInstrumentIcons,
  settings,
  snapshot,
  isStandaloneWindow,
  enableGlobalHotkeys,
  onCloseOverlay,
  onSwitchArrangement,
  onCalibrateKey,
  onStartTrack,
  onTogglePause,
  onEmergencyStop,
  onChangeOffset,
  onRefreshSnapshot,
}) => {
  const { lang, t, instrumentName } = useI18n();
  const [expanded, setExpanded] = useState(true);
  const [manualLocked, setManualLocked] = useState(false);
  const [autoLocked, setAutoLocked] = useState(false);
  const effectiveClickThrough = manualLocked || autoLocked;
  const clickThroughHotkey = settings.hotkeys.toggleClickThrough || "Alt+L";
  const [selectedTrackId, setSelectedTrackId] = useState<string>("");
  const [recordedIds, setRecordedIds] = useState<Set<string>>(new Set());
  const [useAudioSync, setUseAudioSync] = useState(true);
  const [speed, setSpeed] = useState(1.0);
  const [calibrating, setCalibrating] = useState(false);
  const [switchingArrangement, setSwitchingArrangement] = useState(false);
  const [bannerNotice, setBannerNotice] = useState<BannerNoticeState | null>(
    null
  );
  const [samplerProgress, setSamplerProgress] =
    useState<SamplerProgressEvent | null>(null);

  const isMountedRef = useRef(true);
  const isOverlayVisibleRef = useRef(true);
  const autoLockSessionEpochRef = useRef(0);
  const autoLockObservedActiveRef = useRef(false);
  const autoLockIdleFallbackTimerRef = useRef<number | null>(null);
  const prevSnapshotStateRef = useRef<PlaybackSnapshot["state"]>(snapshot.state);
  const snapshotStateRef = useRef<PlaybackSnapshot["state"]>(snapshot.state);
  snapshotStateRef.current = snapshot.state;
  const noticeTimerRef = useRef<number | null>(null);
  const samplerClearTimerRef = useRef<number | null>(null);
  const structuredBannerSeqRef = useRef(0);
  const activeBannerCodeRef = useRef<string | null>(null);
  const lastProjectSignatureRef = useRef<string | null>(null);
  const lastWindowSizeRef = useRef<{ width: number; height: number } | null>(
    null
  );

  const formatError = useCallback(
    (err: unknown) =>
      formatIpcError(
        err,
        (command, seconds) => t("common.ipcTimeout", { command, seconds }),
        () => t("common.desktopRuntimeRequired")
      ),
    [t]
  );

  const clearAutoLockFallbackTimer = useCallback(() => {
    if (autoLockIdleFallbackTimerRef.current !== null) {
      window.clearTimeout(autoLockIdleFallbackTimerRef.current);
      autoLockIdleFallbackTimerRef.current = null;
    }
  }, []);

  const releaseAutoLock = useCallback(() => {
    clearAutoLockFallbackTimer();
    autoLockObservedActiveRef.current = false;
    autoLockSessionEpochRef.current += 1;
    setAutoLocked(false);
  }, [clearAutoLockFallbackTimer]);

  const clearSamplerProgress = useCallback(() => {
    if (samplerClearTimerRef.current !== null) {
      window.clearTimeout(samplerClearTimerRef.current);
      samplerClearTimerRef.current = null;
    }
    setSamplerProgress(null);
  }, []);

  const clearBannerNotice = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    activeBannerCodeRef.current = null;
    setBannerNotice(null);
  }, []);

  const showBannerNotice = useCallback(
    (notice: BannerNoticeState, durationMs = 3600) => {
      if (!isMountedRef.current) return;
      activeBannerCodeRef.current = notice.event?.code ?? null;
      setBannerNotice(notice);
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
      noticeTimerRef.current = window.setTimeout(() => {
        activeBannerCodeRef.current = null;
        setBannerNotice(null);
        noticeTimerRef.current = null;
      }, durationMs);
    },
    []
  );

  const flashNotice = useCallback(
    (text: string, tone: BannerTone = "info", durationMs = 3600) => {
      showBannerNotice({ text, tone }, durationMs);
    },
    [showBannerNotice]
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
      if (samplerClearTimerRef.current !== null) {
        window.clearTimeout(samplerClearTimerRef.current);
        samplerClearTimerRef.current = null;
      }
      clearAutoLockFallbackTimer();
    };
  }, [clearAutoLockFallbackTimer]);

  const project = analysis?.project ?? null;
  const tracks = project?.tracks ?? [];
  const isMultiTrack = tracks.length > 1;
  const effectiveSceneMode = project
    ? getEffectiveSceneMode(project)
    : "full_song";
  const hasSoloMixdownOption =
    isMultiTrack && Boolean(analysis?.soloMixdownReport);
  const isSoloMixdownSelected =
    hasSoloMixdownOption &&
    (selectedTrackId === SOLO_MIXDOWN_TRACK_ID ||
      !tracks.some((tr) => tr.id === selectedTrackId));
  const activeTrack = isSoloMixdownSelected
    ? null
    : (tracks.find((tr) => tr.id === selectedTrackId) ?? tracks[0] ?? null);
  const hasActiveSelection = isSoloMixdownSelected || Boolean(activeTrack);
  const activeSelectionId = isSoloMixdownSelected
    ? SOLO_MIXDOWN_TRACK_ID
    : (activeTrack?.id ?? null);
  const activeSelectionName = isSoloMixdownSelected
    ? t("overlay.soloMixdownName")
    : (activeTrack?.name ?? "");

  const instMap = useMemo(
    () => new Map(instruments.map((i) => [i.id, i])),
    [instruments]
  );
  const mixdownInstId =
    analysis?.soloMixdownReport?.instrumentId ?? "piano_standard";
  const mixdownInst = resolveInstrument(instMap, mixdownInstId);
  const activeInst = isSoloMixdownSelected
    ? mixdownInst
    : activeTrack
      ? resolveInstrument(instMap, activeTrack.mapping.targetInstrumentId)
      : undefined;

  const selectableItems = useMemo(() => {
    const items: Array<{ id: string; name: string }> = [];
    if (hasSoloMixdownOption) {
      items.push({
        id: SOLO_MIXDOWN_TRACK_ID,
        name: t("overlay.soloMixdownName"),
      });
    }
    for (const tr of tracks) {
      items.push({ id: tr.id, name: tr.name });
    }
    return items;
  }, [hasSoloMixdownOption, tracks, t]);

  // Keep selected track valid whenever project or scene mode updates from Main Window.
  // Use a title-independent project signature so renaming mid-session never wipes selectedTrackId/recordedIds.
  useEffect(() => {
    if (tracks.length === 0) {
      if (selectedTrackId) setSelectedTrackId("");
      if (!project) {
        lastProjectSignatureRef.current = null;
        setRecordedIds((prev) => (prev.size === 0 ? prev : new Set()));
      }
      return;
    }
    const defaultTrackId =
      effectiveSceneMode === "full_song" && hasSoloMixdownOption
        ? SOLO_MIXDOWN_TRACK_ID
        : tracks[0].id;
    const projectKey =
      activeProjectId ??
      (project
        ? `${project.meta.sourceType}_${project.meta.durationMs}_${project.tracks
            .map((tr) => tr.id)
            .join(",")}`
        : null);
    if (projectKey !== lastProjectSignatureRef.current) {
      lastProjectSignatureRef.current = projectKey;
      setRecordedIds((prev) => (prev.size === 0 ? prev : new Set()));
      if (selectedTrackId !== defaultTrackId) {
        setSelectedTrackId(defaultTrackId);
      }
      return;
    }
    const validIds = hasSoloMixdownOption
      ? [SOLO_MIXDOWN_TRACK_ID, ...tracks.map((tr) => tr.id)]
      : tracks.map((tr) => tr.id);
    if (!validIds.includes(selectedTrackId)) {
      setSelectedTrackId(defaultTrackId);
    }
    const trackIdSet = new Set(tracks.map((tr) => tr.id));
    setRecordedIds((prev) => {
      let changed = false;
      for (const id of prev) {
        if (!trackIdSet.has(id)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      return new Set(Array.from(prev).filter((id) => trackIdSet.has(id)));
    });
  }, [
    tracks,
    selectedTrackId,
    project,
    activeProjectId,
    effectiveSceneMode,
    hasSoloMixdownOption,
  ]);

  // Subscribe to sampler progress and non-focus-stealing overlay banners
  useEffect(() => {
    let cancelled = false;
    const unlisteners: Array<() => void> = [];
    void (async () => {
      const uSampler = await onSamplerProgress((ev) => {
        if (cancelled) return;
        const isTerminal = isTerminalSamplerProgress(ev);
        if (
          isTerminal &&
          activeBannerCodeRef.current?.startsWith("sampler_")
        ) {
          clearSamplerProgress();
          return;
        }
        if (
          !isTerminal &&
          activeBannerCodeRef.current?.startsWith("sampler_")
        ) {
          clearBannerNotice();
        }
        setSamplerProgress(ev);
        if (samplerClearTimerRef.current !== null) {
          window.clearTimeout(samplerClearTimerRef.current);
          samplerClearTimerRef.current = null;
        }
        const finished =
          isTerminal ||
          (ev.totalKeys > 0 && ev.currentKey >= ev.totalKeys);
        if (finished) {
          samplerClearTimerRef.current = window.setTimeout(() => {
            setSamplerProgress(null);
            samplerClearTimerRef.current = null;
          }, 4000);
        }
      });
      if (cancelled) {
        uSampler();
      } else {
        unlisteners.push(uSampler);
      }

      const uBanner = await onOverlayBanner((payload) => {
        if (cancelled) return;
        if (payload.code) {
          structuredBannerSeqRef.current += 1;
          if (PLAYBACK_BANNER_CODES.has(payload.code)) {
            releaseAutoLock();
          }
        }
        if (payload.code?.startsWith("sampler_")) {
          clearSamplerProgress();
        }
        showBannerNotice(
          { event: payload, tone: payload.tone ?? "info" },
          4000
        );
      });
      if (cancelled) {
        uBanner();
      } else {
        unlisteners.push(uBanner);
      }

      const uVisibility = await onOverlayVisibility((visible) => {
        if (cancelled) return;
        isOverlayVisibleRef.current = visible;
        if (!visible) {
          releaseAutoLock();
          setManualLocked(false);
        }
      });
      if (cancelled) {
        uVisibility();
      } else {
        unlisteners.push(uVisibility);
      }
    })();

    return () => {
      cancelled = true;
      for (const fn of unlisteners) fn();
    };
  }, [
    clearBannerNotice,
    clearSamplerProgress,
    releaseAutoLock,
    showBannerNotice,
  ]);

  const effectiveCustomIcons = customInstrumentIcons ?? EMPTY_CUSTOM_ICONS;

  // Auto-release temporary overdub click-through when returning to idle or when an armed start
  // fast-fails back into idle without a separately observed active snapshot (never touches manualLocked)
  useEffect(() => {
    const prev = prevSnapshotStateRef.current;
    prevSnapshotStateRef.current = snapshot.state;
    const isActive =
      snapshot.state === "armed" ||
      snapshot.state === "playing" ||
      snapshot.state === "paused";
    const wasActive =
      prev === "armed" || prev === "playing" || prev === "paused";

    if (isActive) {
      autoLockObservedActiveRef.current = true;
      clearAutoLockFallbackTimer();
      return;
    }

    if (snapshot.state === "idle") {
      if (wasActive || autoLockObservedActiveRef.current) {
        releaseAutoLock();
        return;
      }
      if (autoLocked && autoLockIdleFallbackTimerRef.current === null) {
        const sessionEpoch = autoLockSessionEpochRef.current;
        autoLockIdleFallbackTimerRef.current = window.setTimeout(() => {
          autoLockIdleFallbackTimerRef.current = null;
          if (
            !isMountedRef.current ||
            autoLockSessionEpochRef.current !== sessionEpoch
          ) {
            return;
          }
          if (
            snapshotStateRef.current === "idle" &&
            !autoLockObservedActiveRef.current
          ) {
            releaseAutoLock();
          }
        }, 1200);
      }
    }
  }, [snapshot.state, autoLocked, clearAutoLockFallbackTimer, releaseAutoLock]);

  // Only enable OS click-through when manually locked or temporarily auto-locked for overdub sync
  useEffect(() => {
    if (!isStandaloneWindow) return;
    void setOverlayClickThrough(effectiveClickThrough).catch(() => {});
  }, [effectiveClickThrough, isStandaloneWindow]);

  const hasSamplerResultBanner = Boolean(
    bannerNotice?.event?.code?.startsWith("sampler_")
  );
  const showSamplerProgress =
    samplerProgress !== null &&
    !(hasSamplerResultBanner && isTerminalSamplerProgress(samplerProgress));
  const hasArrangementSwitcher = Boolean(
    siblingArrangements.length > 1 && onSwitchArrangement
  );

  // Dynamically resize native overlay window to match visible content tightly
  useEffect(() => {
    if (!isStandaloneWindow) return;
    const hasBanner = Boolean(showSamplerProgress || bannerNotice);
    const hasLockHint = effectiveClickThrough;

    const width = expanded ? 436 : 408;
    let height = expanded ? (hasArrangementSwitcher ? 404 : 354) : 68;
    if (hasBanner) height += showSamplerProgress ? 34 : 48;
    if (hasLockHint) height += 24;

    const prev = lastWindowSizeRef.current;
    if (prev && prev.width === width && prev.height === height) {
      return;
    }
    lastWindowSizeRef.current = { width, height };
    void setOverlayWindowSize(width, height).catch(() => {});
  }, [
    isStandaloneWindow,
    expanded,
    effectiveClickThrough,
    bannerNotice,
    showSamplerProgress,
    hasArrangementSwitcher,
  ]);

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

  const statusLabel = formatPlaybackStateLabel(snapshot.state, t);
  const resolvedStatusMessage = formatPlaybackSnapshotStatus(
    snapshot,
    t,
    lang
  );
  const resolvedBannerText = bannerNotice
    ? bannerNotice.event
      ? formatOverlayBanner(bannerNotice.event, t, lang)
      : (bannerNotice.text ?? "")
    : "";

  const progressPct =
    snapshot.totalMs > 0
      ? Math.max(0, Math.min(100, (snapshot.currentMs / snapshot.totalMs) * 100))
      : 0;

  const handleCalibrate = async () => {
    if (calibrating) return;
    setCalibrating(true);
    const bannerSeqBefore = structuredBannerSeqRef.current;
    try {
      const res = await onCalibrateKey();
      const hasCalibrationSuccessBanner =
        structuredBannerSeqRef.current !== bannerSeqBefore &&
        activeBannerCodeRef.current === "calibrate_success";
      if (!hasCalibrationSuccessBanner) {
        flashNotice(
          t("overlay.notice.calibrated", {
            key: res.keyName,
            octave: res.octave,
          }),
          "success",
          4000
        );
      }
    } catch (err) {
      const hasCalibrationBanner =
        structuredBannerSeqRef.current !== bannerSeqBefore &&
        activeBannerCodeRef.current !== null &&
        CALIBRATE_BANNER_CODES.has(activeBannerCodeRef.current);
      if (hasCalibrationBanner && !isClientIpcTransportError(err)) {
        return;
      }
      const errText = formatError(err);
      flashNotice(
        lang === "en-US" && containsCjk(errText)
          ? t("overlay.notice.calibrateFailedGeneric")
          : t("overlay.notice.calibrateFailed", { error: errText }),
        "danger",
        4000
      );
    } finally {
      setCalibrating(false);
    }
  };

  const handlePrimaryAction = async () => {
    const bannerSeqBefore = structuredBannerSeqRef.current;
    try {
      if (snapshot.state === "playing" || snapshot.state === "paused") {
        await onTogglePause();
        return;
      }
      if (!activeSelectionId) {
        flashNotice(t("overlay.notice.noProject"), "danger");
        return;
      }
      const isDuetOverdub =
        isMultiTrack &&
        Boolean(activeTrack) &&
        !activeTrack?.isAnchorTrack &&
        useAudioSync;
      const lockEpochBefore = autoLockSessionEpochRef.current;
      await onStartTrack({
        trackId: activeSelectionId,
        speed,
        armedAudioSync: isDuetOverdub,
      });
      let markRecorded = true;
      if (isDuetOverdub) {
        const hadFastFailureBanner =
          structuredBannerSeqRef.current !== bannerSeqBefore &&
          activeBannerCodeRef.current !== null &&
          PLAYBACK_BANNER_CODES.has(activeBannerCodeRef.current);
        if (hadFastFailureBanner) {
          markRecorded = false;
        }
        if (
          !hadFastFailureBanner &&
          isMountedRef.current &&
          isOverlayVisibleRef.current &&
          autoLockSessionEpochRef.current === lockEpochBefore &&
          !latestRef.current.manualLocked
        ) {
          const curState = snapshotStateRef.current;
          autoLockObservedActiveRef.current =
            curState === "armed" ||
            curState === "playing" ||
            curState === "paused";
          setAutoLocked(true);
        }
        if (!hadFastFailureBanner) {
          flashNotice(
            t("overlay.notice.armed", { track: activeSelectionName }),
            "info"
          );
        }
      } else {
        flashNotice(
          t("overlay.notice.started", { track: activeSelectionName }),
          "success"
        );
      }
      if (markRecorded && isMultiTrack && activeTrack) {
        setRecordedIds((prev) => new Set(prev).add(activeTrack.id));
      }
    } catch (err) {
      const hasPlaybackBanner =
        structuredBannerSeqRef.current !== bannerSeqBefore &&
        activeBannerCodeRef.current !== null &&
        PLAYBACK_BANNER_CODES.has(activeBannerCodeRef.current);
      if (hasPlaybackBanner && !isClientIpcTransportError(err)) {
        return;
      }
      const errText = formatError(err);
      flashNotice(
        lang === "en-US" && containsCjk(errText)
          ? t("overlay.notice.playbackFailedGeneric")
          : t("overlay.notice.playbackFailed", { error: errText }),
        "danger",
        4000
      );
    }
  };

  const handleEmergencyStop = async () => {
    try {
      await onEmergencyStop();
      releaseAutoLock();
      flashNotice(t("overlay.notice.stoppedManual"), "success");
    } catch (err) {
      const errText = formatError(err);
      flashNotice(
        lang === "en-US" && containsCjk(errText)
          ? t("overlay.notice.emergencyStopFailedGeneric")
          : t("overlay.notice.emergencyStopFailed", { error: errText }),
        "danger",
        4000
      );
    }
  };

  const handleChangeOffset = async (deltaMs: number) => {
    try {
      await onChangeOffset(deltaMs);
    } catch (err) {
      const errText = formatError(err);
      flashNotice(
        lang === "en-US" && containsCjk(errText)
          ? t("overlay.notice.saveSettingsFailedGeneric")
          : t("toast.saveSettingsFailed", { error: errText }),
        "danger",
        4000
      );
    }
  };

  // Ref always holds latest state & handlers so global hotkey callbacks never read stale closures
  const latestRef = useRef({
    selectableItems,
    activeSelectionId,
    manualLocked,
    autoLocked,
    handleCalibrate,
    handlePrimaryAction,
    onRefreshSnapshot,
    flashNotice,
    t,
  });
  latestRef.current = {
    selectableItems,
    activeSelectionId,
    manualLocked,
    autoLocked,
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
        case "recover_overlay":
          isOverlayVisibleRef.current = true;
          releaseAutoLock();
          setManualLocked(false);
          setExpanded(true);
          break;
        case "toggle_overlay":
          setExpanded((v) => !v);
          break;
        case "toggle_click_through":
          if (!isOverlayVisibleRef.current) break;
          if (cur.manualLocked || cur.autoLocked) {
            releaseAutoLock();
            setManualLocked(false);
          } else {
            setManualLocked(true);
          }
          break;
        case "play_or_arm":
          void cur.handlePrimaryAction();
          break;
        case "emergency_stop":
          releaseAutoLock();
          cur.flashNotice(cur.t("overlay.notice.emergencyStop"), "danger");
          if (cur.onRefreshSnapshot) {
            void cur.onRefreshSnapshot();
          }
          break;
        case "prev_track": {
          if (cur.selectableItems.length === 0) break;
          const idx = cur.selectableItems.findIndex(
            (item) => item.id === cur.activeSelectionId
          );
          const nextIdx =
            idx <= 0 ? cur.selectableItems.length - 1 : idx - 1;
          const nextItem = cur.selectableItems[nextIdx];
          if (nextItem) {
            setSelectedTrackId(nextItem.id);
            cur.flashNotice(
              cur.t("overlay.notice.prevTrack", { track: nextItem.name })
            );
          }
          break;
        }
        case "next_track": {
          if (cur.selectableItems.length === 0) break;
          const idx = cur.selectableItems.findIndex(
            (item) => item.id === cur.activeSelectionId
          );
          const nextIdx =
            idx < 0 || idx >= cur.selectableItems.length - 1 ? 0 : idx + 1;
          const nextItem = cur.selectableItems[nextIdx];
          if (nextItem) {
            setSelectedTrackId(nextItem.id);
            cur.flashNotice(
              cur.t("overlay.notice.nextTrack", { track: nextItem.name })
            );
          }
          break;
        }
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

  const isArmed = snapshot.state === "armed";
  const canDragWindow = isStandaloneWindow && !effectiveClickThrough;

  const handleDragMouseDown = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (!canDragWindow) return;
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest("button, input, select, textarea, a, [role='button']")
      ) {
        return;
      }
      // Prevent Tauri's document-level drag.js listener from double-calling
      // start_dragging or triggering maximize on double-click.
      e.preventDefault();
      e.stopPropagation();
      if (e.detail >= 2) return;
      void startCurrentWindowDragging().catch(() => {});
    },
    [canDragWindow]
  );

  return (
    <div
      className={`${
        isStandaloneWindow
          ? "w-full p-1.5"
          : expanded
            ? "w-[430px] max-w-[92vw]"
            : "w-[400px] max-w-[92vw]"
      } text-slate-100 select-none`}
    >
      {/* State 1: Modern Mini Player Bar (Always clickable & draggable unless locked) */}
      <div
        style={bgStyle}
        data-testid="overlay-mini-bar"
        className="rounded-lg border border-white/15 backdrop-blur-md shadow-lg overflow-hidden"
      >
        <div className="h-11 pr-2.5 flex items-center justify-between gap-2 text-xs">
          {/* Left: Drag Handle + Status dot + Armed badge + Title / Active Track */}
          <div
            data-testid="overlay-drag-region"
            data-tauri-drag-region={canDragWindow ? "" : undefined}
            onMouseDown={handleDragMouseDown}
            className={`h-full pl-2.5 flex items-center gap-2 min-w-0 flex-1 ${
              canDragWindow ? "cursor-grab active:cursor-grabbing" : ""
            }`}
          >
            {canDragWindow && (
              <GripVertical
                className="w-3.5 h-3.5 text-slate-400/75 shrink-0 pointer-events-none"
                aria-hidden="true"
              />
            )}
            <span
              className={`w-2 h-2 rounded-full shrink-0 pointer-events-none ${statusColor}`}
            />
            {isArmed && (
              <span className="shrink-0 pointer-events-none px-1.5 py-0.5 rounded bg-blue-500/25 border border-blue-400/50 text-blue-200 text-[10px] font-semibold tracking-wide">
                {t("overlay.armedBadge")}
              </span>
            )}
            <div className="min-w-0 flex-1 leading-tight pointer-events-none">
              <div className="truncate font-medium text-[12px] text-white">
                {project?.meta.title ?? t("overlay.noProject")}
              </div>
              <div
                data-testid="overlay-mini-subtitle"
                className="truncate text-[10px] text-slate-300/85 font-mono-num"
              >
                {isSoloMixdownSelected
                  ? `${t("overlay.soloMixdownName")} · ${
                      instrumentName(mixdownInst, mixdownInstId) ||
                      t("overlay.unknownInstrument")
                    }`
                  : activeTrack
                    ? `${activeTrack.name} · ${
                        instrumentName(
                          activeInst,
                          activeTrack.mapping.targetInstrumentId
                        ) || t("overlay.unknownInstrument")
                      }`
                    : statusLabel}
              </div>
            </div>
          </div>

          {/* Right: Inline Play/Pause + Stop + Spaced Lock Toggle + Expand + Close */}
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => void handlePrimaryAction()}
              disabled={!hasActiveSelection && snapshot.state === "idle"}
              className="p-1.5 rounded-md bg-blue-600/85 hover:bg-blue-500 text-white cursor-pointer disabled:opacity-40 transition"
              title={t("overlay.miniPlayTooltip", {
                hotkey: settings.hotkeys.playOrArm,
              })}
              data-testid="overlay-mini-play-btn"
            >
              {snapshot.state === "playing" ? (
                <Pause className="w-3.5 h-3.5" />
              ) : (
                <Play className="w-3.5 h-3.5" />
              )}
            </button>

            <button
              type="button"
              onClick={() => void handleEmergencyStop()}
              className="p-1.5 rounded-md bg-red-500/20 hover:bg-red-500/35 text-red-300 cursor-pointer transition"
              title={t("overlay.miniStopTooltip", {
                hotkey: settings.hotkeys.emergencyStop,
              })}
              data-testid="overlay-mini-stop-btn"
            >
              <Square className="w-3 h-3" />
            </button>

            <span className="w-px h-4 bg-white/15 mx-1" aria-hidden="true" />

            {effectiveClickThrough ? (
              <span
                role="status"
                aria-label={
                  manualLocked
                    ? t("overlay.lockedManualBadgeTitle", {
                        hotkey: clickThroughHotkey,
                      })
                    : t("overlay.lockedAutoBadgeTitle", {
                        hotkey: clickThroughHotkey,
                      })
                }
                title={
                  manualLocked
                    ? t("overlay.lockedManualBadgeTitle", {
                        hotkey: clickThroughHotkey,
                      })
                    : t("overlay.lockedAutoBadgeTitle", {
                        hotkey: clickThroughHotkey,
                      })
                }
                className="p-1.5 rounded-md bg-amber-500/25 text-amber-300 border border-amber-400/40 select-none pointer-events-none"
                data-testid="overlay-lock-badge"
                data-lock-source={manualLocked ? "manual" : "auto"}
              >
                <Lock className="w-3.5 h-3.5" aria-hidden="true" />
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setManualLocked(true)}
                className="p-1.5 rounded-md hover:bg-white/10 text-slate-300 cursor-pointer transition"
                title={t("overlay.lockTooltip", { hotkey: clickThroughHotkey })}
                data-testid="overlay-lock-btn"
              >
                <Unlock className="w-3.5 h-3.5" />
              </button>
            )}

            <span className="w-px h-4 bg-white/15 mx-0.5" aria-hidden="true" />

            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="p-1.5 rounded-md hover:bg-white/10 text-slate-200 cursor-pointer transition"
              title={t("overlay.toggleConsoleTooltip")}
              data-testid="overlay-expand-btn"
            >
              {expanded ? (
                <ChevronUp className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
            </button>

            <button
              type="button"
              onClick={onCloseOverlay}
              className="p-1.5 rounded-md hover:bg-white/10 text-slate-300 hover:text-white cursor-pointer transition"
              title={t("overlay.closeTooltip")}
              data-testid="overlay-close-btn"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Ultra-thin Mini Music Player Progress Bar */}
        <div className="h-[3px] w-full bg-white/10">
          <div
            className="h-full bg-blue-400 transition-all duration-150"
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </div>

      {/* Live Sampler Progress / Non-intrusive Result Banner */}
      {(showSamplerProgress || bannerNotice) && (
        <div
          data-testid="overlay-banner"
          data-tone={showSamplerProgress ? "info" : bannerNotice?.tone}
          className={`mt-1 px-2.5 py-1 rounded-md border text-[11px] backdrop-blur-md shadow flex items-center justify-between gap-2 ${
            showSamplerProgress
              ? "bg-slate-900/90 border-blue-400/40 text-blue-200"
              : bannerNotice?.tone === "danger"
                ? "bg-red-950/90 border-red-400/50 text-red-200"
                : bannerNotice?.tone === "success"
                  ? "bg-emerald-950/90 border-emerald-400/45 text-emerald-200"
                  : "bg-slate-900/90 border-blue-400/40 text-blue-200"
          }`}
        >
          <span
            className={
              showSamplerProgress
                ? "truncate"
                : "leading-snug break-words line-clamp-2"
            }
            title={
              showSamplerProgress && samplerProgress
                ? formatSamplerProgress(samplerProgress, t)
                : resolvedBannerText
            }
          >
            {showSamplerProgress && samplerProgress
              ? formatSamplerProgress(samplerProgress, t)
              : resolvedBannerText}
          </span>
          {showSamplerProgress && samplerProgress && samplerProgress.totalKeys > 0 && (
            <span className="shrink-0 font-mono-num text-[10px]">
              {Math.min(
                100,
                Math.round(
                  (samplerProgress.currentKey / samplerProgress.totalKeys) * 100
                )
              )}
              %
            </span>
          )}
        </div>
      )}

      {/* State 2: Compact Expanded Console (~436x354) */}
      {expanded && (
        <div
          style={bgStyle}
          data-testid="overlay-expanded-console"
          className="mt-1.5 rounded-lg border border-white/15 backdrop-blur-md p-3 shadow-xl space-y-2.5 text-xs"
        >
          {/* Scene Key Row */}
          <div className="space-y-1 pb-2 border-b border-white/10">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-slate-400 shrink-0">
                  {t("overlay.sceneKeyLabel")}
                </span>
                <span className="font-mono-num font-semibold text-white truncate">
                  {t("overlay.sceneKeyValue", {
                    key: KEY_NAMES[settings.sync.detectedSceneKey],
                    octave: settings.sync.detectedSceneOctave,
                  })}
                </span>
              </div>
              <button
                type="button"
                disabled={calibrating}
                title={t("settings.audio.calibrateInstrumentHint")}
                onClick={() => void handleCalibrate()}
                className="shrink-0 inline-flex items-center gap-1 rounded bg-white/10 hover:bg-white/15 px-2 py-1 font-medium cursor-pointer disabled:opacity-50"
              >
                <Mic className="w-3 h-3 text-blue-400" />
                {calibrating
                  ? t("overlay.calibrating")
                  : t("overlay.calibrateBtn")}
              </button>
            </div>
            <div
              data-testid="overlay-calibrate-hint"
              className="text-[10px] text-slate-400/90 leading-snug truncate"
              title={t("settings.audio.calibrateInstrumentHint")}
            >
              {t("overlay.calibrateHint")}
            </div>
          </div>

          {/* Same-Song Arrangement Switcher (when song has multiple versions) */}
          {hasArrangementSwitcher && onSwitchArrangement && (
            <div
              data-testid="overlay-arrangement-switcher"
              className="flex items-center gap-1.5 pb-2 border-b border-white/10"
            >
              <span className="text-[10px] text-slate-400 shrink-0">
                {t("overlay.arrangementLabel")}
              </span>
              <div className="flex items-center gap-1 overflow-x-auto min-w-0">
                {siblingArrangements.map((arr) => {
                  const isCurrent = arr.id === activeProjectId;
                  const label =
                    arr.arrangementLabel?.trim() ||
                    t("overlay.arrangementDefault");
                  return (
                    <button
                      key={arr.id}
                      type="button"
                      disabled={switchingArrangement || isCurrent}
                      aria-pressed={isCurrent}
                      data-testid={`overlay-arrangement-${arr.id}`}
                      onClick={() => {
                        if (switchingArrangement || isCurrent) return;
                        setSwitchingArrangement(true);
                        void onSwitchArrangement(arr.id)
                          .catch((err) => {
                            flashNotice(
                              t("toast.switchArrangementFailed", {
                                error: formatError(err),
                              }),
                              "danger",
                              4000
                            );
                          })
                          .finally(() => {
                            if (isMountedRef.current) {
                              setSwitchingArrangement(false);
                            }
                          });
                      }}
                      className={`shrink-0 max-w-[140px] truncate px-2 py-0.5 rounded text-[10px] border transition ${
                        isCurrent
                          ? "border-blue-400 bg-blue-500/25 text-blue-100 font-medium cursor-default"
                          : "border-white/15 bg-white/5 text-slate-300 hover:bg-white/15 cursor-pointer"
                      } disabled:opacity-75`}
                      title={label}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Compact Track Picker */}
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[10px] text-slate-400">
              <span className="truncate">
                {isMultiTrack
                  ? t("overlay.trackHintDuet")
                  : t("overlay.trackHintSolo")}
              </span>
              <span className="font-mono-num shrink-0 ml-2 opacity-80">
                {t("overlay.switchTrackHotkey")}
              </span>
            </div>
            <div className="space-y-1 max-h-28 overflow-y-auto pr-0.5">
              {hasSoloMixdownOption && (
                <button
                  type="button"
                  data-testid="overlay-track-solo-mixdown"
                  aria-pressed={isSoloMixdownSelected}
                  onClick={() => setSelectedTrackId(SOLO_MIXDOWN_TRACK_ID)}
                  className={`w-full text-left px-2 py-1 rounded border flex items-center justify-between cursor-pointer transition ${
                    isSoloMixdownSelected
                      ? "border-blue-400 bg-blue-500/20"
                      : "border-white/10 bg-white/5 hover:bg-white/10"
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <InstrumentIcon
                      instrument={mixdownInst}
                      customIconUrl={
                        mixdownInst
                          ? effectiveCustomIcons[mixdownInst.id]
                          : undefined
                      }
                      size="xs"
                    />
                    <span className="font-mono-num text-[10px] text-amber-300 shrink-0">
                      {t("overlay.soloMixdownTag")}
                    </span>
                    <span className="truncate font-medium">
                      {t("overlay.soloMixdownName")}
                    </span>
                    <span className="text-[10px] text-slate-400 truncate">
                      {instrumentName(mixdownInst, mixdownInstId) ||
                        t("overlay.unknownInstrument")}
                    </span>
                  </div>
                  <span className="text-[10px] text-amber-300 shrink-0 ml-1">
                    {t("overlay.soloMixdownBadge")}
                  </span>
                </button>
              )}
              {tracks.map((tr) => {
                const inst = resolveInstrument(
                  instMap,
                  tr.mapping.targetInstrumentId
                );
                const selected =
                  !isSoloMixdownSelected && activeTrack?.id === tr.id;
                const done = recordedIds.has(tr.id);
                return (
                  <button
                    key={tr.id}
                    type="button"
                    data-testid={`overlay-track-${tr.id}`}
                    aria-pressed={selected}
                    onClick={() => setSelectedTrackId(tr.id)}
                    className={`w-full text-left px-2 py-1 rounded border flex items-center justify-between cursor-pointer transition ${
                      selected
                        ? "border-blue-400 bg-blue-500/20"
                        : "border-white/10 bg-white/5 hover:bg-white/10"
                    }`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <InstrumentIcon
                        instrument={inst}
                        customIconUrl={
                          inst ? effectiveCustomIcons[inst.id] : undefined
                        }
                        size="xs"
                      />
                      <span className="font-mono-num text-[10px] text-blue-300 shrink-0">
                        {!isMultiTrack
                          ? t("overlay.trackSoloTag")
                          : tr.isAnchorTrack
                            ? t("overlay.trackAnchorTag")
                            : t("overlay.trackOrderTag", {
                                order: tr.recordOrder,
                              })}
                      </span>
                      <span className="truncate font-medium">{tr.name}</span>
                      <span className="text-[10px] text-slate-400 truncate">
                        {instrumentName(inst, tr.mapping.targetInstrumentId) ||
                          t("overlay.unknownInstrument")}
                      </span>
                    </div>
                    <span className="text-[10px] text-emerald-400 shrink-0 ml-1">
                      {!isMultiTrack
                        ? t("overlay.trackFullLength")
                        : done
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

          {/* Sync Mode & Offset Micro-Adjustment */}
          <div
            className={`flex flex-wrap items-center gap-2 text-[11px] ${
              !isMultiTrack ? "justify-end" : "justify-between"
            }`}
          >
            {isMultiTrack && (
              <label
                data-testid="overlay-arm-checkbox-label"
                className="flex items-center gap-1.5 cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={useAudioSync}
                  onChange={(e) => setUseAudioSync(e.target.checked)}
                />
                <span className="truncate">{t("overlay.armCheckbox")}</span>
              </label>
            )}

            <div className="flex items-center gap-1 font-mono-num shrink-0">
              <span className="text-slate-400">{t("overlay.offsetLabel")}</span>
              <button
                type="button"
                data-testid="overlay-offset-minus-btn"
                onClick={() => void handleChangeOffset(-5)}
                className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-white/20 cursor-pointer"
              >
                -5
              </button>
              <span
                data-testid="overlay-offset-value"
                className="w-11 text-center"
              >
                {settings.sync.userOffsetMs > 0 ? "+" : ""}
                {settings.sync.userOffsetMs}ms
              </span>
              <button
                type="button"
                data-testid="overlay-offset-plus-btn"
                onClick={() => void handleChangeOffset(5)}
                className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-white/20 cursor-pointer"
              >
                +5
              </button>
            </div>
          </div>

          {/* Bottom Compact Playback Controls & Progress */}
          <div className="pt-2 border-t border-white/10 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handlePrimaryAction()}
                  disabled={!hasActiveSelection && snapshot.state === "idle"}
                  data-testid="overlay-primary-play-btn"
                  className="inline-flex items-center gap-1 rounded-md bg-blue-600 hover:bg-blue-500 text-white px-2.5 py-1 font-medium cursor-pointer disabled:opacity-40"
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
                  ) : isMultiTrack &&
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
                  type="button"
                  data-testid="overlay-expanded-stop-btn"
                  onClick={() => void handleEmergencyStop()}
                  className="inline-flex items-center gap-1 rounded-md bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-300 px-2 py-1 font-medium cursor-pointer"
                >
                  <Square className="w-3 h-3" />
                  {t("overlay.btnStop")}
                </button>
              </div>

              <div className="flex items-center gap-1.5">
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
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400 font-mono-num">
              <span data-testid="overlay-status-line" className="truncate">
                {t("overlay.statusLine", {
                  message: resolvedStatusMessage,
                })}
              </span>
              <span className="shrink-0">
                {formatTimeMs(snapshot.currentMs)} /{" "}
                {formatTimeMs(snapshot.totalMs)}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Ultra-thin Click-Through Lock Hint */}
      {effectiveClickThrough && (
        <div
          data-testid="overlay-lock-hint"
          data-lock-source={manualLocked ? "manual" : "auto"}
          className="mt-1 px-2.5 py-0.5 rounded bg-slate-950/85 border border-amber-400/40 text-amber-200 text-[10px] text-center font-mono-num"
        >
          {manualLocked
            ? t("overlay.clickThroughHintManual", {
                hotkey: clickThroughHotkey,
              })
            : t("overlay.clickThroughHintAuto", {
                hotkey: clickThroughHotkey,
              })}
        </div>
      )}
    </div>
  );
};
