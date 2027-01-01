import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpCircle,
  Compass,
  Layers,
  Library,
  Settings as SettingsIcon,
  Sliders,
  Unlock,
} from "lucide-react";
import {
  SOLO_MIXDOWN_TRACK_ID,
  type AppSettings,
  type ArrangementMetaUpdate,
  type ArrangerContextPaths,
  type AudioDeviceInfo,
  type CustomRealmSpot,
  type DrumInstrumentProfile,
  type GithubTokenStatus,
  type InstrumentProfile,
  type LocaleMode,
  type PickedIconFile,
  type PlaybackSnapshot,
  type ProjectAnalysisResponse,
  type SamplerProgressEvent,
  type SavedProjectMeta,
  type SkyDuetProject,
  type SubmittedIssueResult,
  type UpdateCheckResult,
  type UpdateProgressEvent,
  type UpdateProgressStage,
} from "./types";
import {
  analyzeProject,
  calibrateSceneKey,
  cancelUpdateDownload,
  checkForUpdates,
  deleteCustomInstrumentIcon,
  deleteSavedProject,
  downloadAndInstallUpdate,
  duplicateTrack,
  emergencyStop,
  exportActiveProjectJson,
  formatIpcError,
  getActiveAnalysis,
  getActiveProjectPath,
  getAppVersion,
  getArrangerContextPaths,
  getCustomRealmSpots,
  getDrumProfiles,
  getGithubTokenStatus,
  getPlaybackSnapshot,
  getSettings,
  importScoreBase64,
  isRunningAsAdmin,
  isTauriRuntime,
  listAudioDevices,
  listCustomInstrumentIcons,
  listInstruments,
  listSampledInstruments,
  listSavedProjects,
  loadDemoProject,
  loadSavedProject,
  mergeTracks,
  onHotkey,
  onInstrumentIconsUpdated,
  onInstrumentsUpdated,
  onOverlayVisibility,
  onPlaybackSnapshot,
  onProjectUpdated,
  onProjectsUpdated,
  onSamplerProgress,
  onSettingsUpdated,
  onUpdateProgress,
  openExternalUrl,
  pickAndImportScoreFile,
  pickAndSaveCustomInstrumentIcon,
  pickCustomInstrumentIconFile,
  prepareDiagnosticIssueDraft,
  recoverOverlayWindow,
  refreshInstrumentInventory,
  registerCustomInstrument,
  reloadActiveProjectFromDisk,
  renameSavedProject,
  renameSong,
  runAutoSampler,
  saveCustomInstrumentIcon,
  saveCustomRealmSpots,
  saveDrumProfile,
  saveGithubToken,
  saveSettings,
  scanInboxProjects,
  setOverlayVisibility,
  splitTrack,
  startPlayback,
  togglePause,
  toggleProjectFavorite,
  toggleSongFavorite,
  updateArrangementMeta,
  updateInstrumentSustain,
} from "./lib/bridge";
import { auditionEngine } from "./lib/auditionEngine";
import { isPlaybackSnapshotEqual } from "./lib/playbackSnapshot";
import {
  getSiblingArrangements,
  resolveActiveSongId,
} from "./lib/songLibrary";
import { I18nProvider, useI18n } from "./lib/i18n";
import { LibraryPage } from "./components/LibraryPage";
import { StudioPage } from "./components/StudioPage";
import { AtlasPage } from "./components/AtlasPage";
import { SettingsPage } from "./components/SettingsPage";
import { OverlayView } from "./components/OverlayView";
import { FeedbackModal } from "./components/FeedbackModal";

type NavTab = "library" | "studio" | "atlas" | "settings";

const GITHUB_REPO_URL = "https://github.com/Chimelight/sky-duet";
const MAX_CUSTOM_ICON_BYTES = 2 * 1024 * 1024;
const ALLOWED_ICON_EXTENSIONS = [".png", ".webp", ".jpg", ".jpeg", ".svg"];

const FALLBACK_SETTINGS: AppSettings = {
  theme: "system",
  locale: "system",
  overlayOpacity: 0.86,
  keybindPresetName: "standard_right_hand",
  keys15: [
    "Y",
    "U",
    "I",
    "O",
    "P",
    "H",
    "J",
    "K",
    "L",
    ";",
    "N",
    "M",
    ",",
    ".",
    "/",
  ],
  keys8: ["Y", "U", "I", "O", "P", "H", "J", "K"],
  humanize: {
    enabled: true,
    onsetJitterMs: 8,
    durationJitterMs: 5,
    chordSpreadMs: 3,
  },
  sync: {
    userOffsetMs: -35,
    sustainReleaseGapMs: 35,
    keyAdaptMode: "local_harmonious",
    detectedSceneKey: 0,
    detectedSceneOctave: 4,
  },
  hotkeys: {
    calibrateKey: "F7",
    toggleOverlay: "F8",
    toggleClickThrough: "Alt+L",
    playOrArm: "F9",
    emergencyStop: "F10",
    prevTrack: "Alt+[",
    nextTrack: "Alt+]",
  },
  targetProcessName: "Sky.exe",
  enforceFocusGuard: true,
  autoCheckUpdates: true,
  includePrereleases: true,
  developerMode: false,
};

const INITIAL_SNAPSHOT: PlaybackSnapshot = {
  state: "idle",
  trackName: "",
  instrumentName: "",
  currentMs: 0,
  totalMs: 0,
  speed: 1.0,
  activeKeys: [],
  statusMessage: "",
  statusCode: "idle",
};

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result ?? "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function isSupportedIconFile(filename: string): boolean {
  const lower = filename.trim().toLowerCase();
  return ALLOWED_ICON_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, "_").trim() || "project";
}

function extractProjectIdFromPath(path: string | null): string | null {
  if (!path) return null;
  const normalized = path.replace(/\\/g, "/");
  const filename = normalized.split("/").pop() ?? "";
  if (!filename.toLowerCase().endsWith(".skyduet")) return null;
  const stem = filename.slice(0, -".skyduet".length).trim();
  return stem.length > 0 ? stem : null;
}

function cleanVersion(version: string): string {
  return version.trim().replace(/^v/i, "");
}

function normalizeSettings(cfg: AppSettings): AppSettings {
  return {
    ...cfg,
    locale: cfg.locale ?? "system",
    autoCheckUpdates: cfg.autoCheckUpdates ?? true,
    includePrereleases: cfg.includePrereleases ?? true,
    developerMode: Boolean(cfg.developerMode),
  };
}

interface AppContentProps {
  onLocaleChange: (locale: LocaleMode) => void;
}

const AppContent: React.FC<AppContentProps> = ({ onLocaleChange }) => {
  const { t, instrumentName } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;

  const isOverlayWindow = useMemo(() => {
    return (
      new URLSearchParams(window.location.search).get("window") === "overlay"
    );
  }, []);

  const [tab, setTab] = useState<NavTab>("library");
  const [refreshingLibrary, setRefreshingLibrary] = useState(false);
  const inboxScanInFlightRef = useRef(false);
  const lastAutoInboxScanAtRef = useRef(0);
  const inboxScanTimerRef = useRef<number | null>(null);
  const prevTabRef = useRef<NavTab>("library");
  const [instruments, setInstruments] = useState<InstrumentProfile[]>([]);
  const [customInstrumentIcons, setCustomInstrumentIcons] = useState<
    Record<string, string>
  >({});
  const [sampledIds, setSampledIds] = useState<Set<string>>(new Set());
  const [drumProfiles, setDrumProfiles] = useState<
    Record<string, DrumInstrumentProfile>
  >({});
  const [customSpots, setCustomSpots] = useState<CustomRealmSpot[]>([]);
  const [settings, setSettings] = useState<AppSettings>(FALLBACK_SETTINGS);
  const [audioDevices, setAudioDevices] = useState<AudioDeviceInfo[]>([]);
  const [runningAsAdmin, setRunningAsAdmin] = useState(false);
  const [savedProjects, setSavedProjects] = useState<SavedProjectMeta[]>([]);
  const [activeAnalysis, setActiveAnalysisState] =
    useState<ProjectAnalysisResponse | null>(null);
  const activeAnalysisRef = useRef<ProjectAnalysisResponse | null>(null);
  const setActiveAnalysis = useCallback(
    (next: ProjectAnalysisResponse | null) => {
      activeAnalysisRef.current = next;
      setActiveAnalysisState(next);
    },
    []
  );
  const [activeProjectId, setActiveProjectIdState] = useState<string | null>(
    null
  );
  const activeProjectIdRef = useRef<string | null>(null);
  const setActiveProjectId = useCallback(
    (next: string | null | ((prev: string | null) => string | null)) => {
      if (typeof next === "function") {
        setActiveProjectIdState((prev) => {
          const resolved = next(prev);
          activeProjectIdRef.current = resolved;
          return resolved;
        });
      } else {
        activeProjectIdRef.current = next;
        setActiveProjectIdState(next);
      }
    },
    []
  );
  const [snapshot, setSnapshot] = useState<PlaybackSnapshot>(INITIAL_SNAPSHOT);
  const [overlayVisible, setOverlayVisible] = useState<boolean>(isOverlayWindow);
  const [showPreviewOverlay, setShowPreviewOverlay] = useState(false);
  const [standaloneOverlayOpen, setStandaloneOverlayOpen] = useState(false);
  const overlayVisibilityInFlightRef = useRef(false);
  const [loading, setLoading] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [githubTokenStatus, setGithubTokenStatus] = useState<GithubTokenStatus>(
    {
      configured: false,
      maskedPreview: null,
    }
  );
  const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [appVersion, setAppVersion] = useState<string>("0.1.0");
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateProgress, setUpdateProgress] =
    useState<UpdateProgressEvent | null>(null);
  const [samplerProgress, setSamplerProgress] =
    useState<SamplerProgressEvent | null>(null);
  const [focusUpdatesToken, setFocusUpdatesToken] = useState(0);
  const autoUpdateCheckedRef = useRef(false);
  const lastUpdateStageRef = useRef<UpdateProgressStage | null>(null);
  const samplerClearTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const snapshotInFlightRef = useRef(false);
  const projectUpdateReqSeqRef = useRef(0);
  const projectUpdateInFlightRef = useRef(0);
  const deferredExternalSyncRef = useRef(false);
  const needsDeferredResyncRef = useRef(false);
  const loadingCountRef = useRef(0);
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;

  const beginLoading = useCallback(() => {
    loadingCountRef.current += 1;
    setLoading(true);
  }, []);

  const endLoading = useCallback(() => {
    loadingCountRef.current = Math.max(0, loadingCountRef.current - 1);
    if (loadingCountRef.current === 0) {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    onLocaleChange(settings.locale ?? "system");
  }, [settings.locale, onLocaleChange]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
      toastTimerRef.current = null;
    }, 3500);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  const refreshSavedProjects = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const list = await listSavedProjects();
      setSavedProjects(list);
    } catch {
      // ignore transient refresh failure
    }
  }, []);

  const syncActiveProjectId = useCallback(async (expectedReqSeq?: number) => {
    if (!isTauriRuntime()) return null;
    try {
      const path = await getActiveProjectPath();
      if (
        expectedReqSeq !== undefined &&
        expectedReqSeq !== projectUpdateReqSeqRef.current
      ) {
        return null;
      }
      const id = extractProjectIdFromPath(path);
      setActiveProjectId(id);
      return id;
    } catch {
      return null;
    }
  }, []);

  const syncDeferredExternalUpdate = useCallback(() => {
    if (
      !isTauriRuntime() ||
      projectUpdateInFlightRef.current > 0 ||
      !deferredExternalSyncRef.current
    ) {
      return;
    }
    deferredExternalSyncRef.current = false;
    const syncSeq = ++projectUpdateReqSeqRef.current;
    void (async () => {
      let latest: ProjectAnalysisResponse | null = null;
      let fetched = false;
      try {
        latest = await getActiveAnalysis();
        fetched = true;
        if (syncSeq === projectUpdateReqSeqRef.current) {
          setActiveAnalysis(latest);
          if (!latest) {
            setActiveProjectId(null);
          }
        }
      } catch {
        // ignore transient resync failure
      }
      if (syncSeq !== projectUpdateReqSeqRef.current) return;
      if (!fetched || latest) {
        await syncActiveProjectId(syncSeq);
      }
      if (!isOverlayWindow) {
        await refreshSavedProjects();
      }
    })();
  }, [
    isOverlayWindow,
    refreshSavedProjects,
    setActiveAnalysis,
    syncActiveProjectId,
  ]);

  const beginProjectUpdate = useCallback(() => {
    needsDeferredResyncRef.current = false;
    projectUpdateInFlightRef.current += 1;
    return ++projectUpdateReqSeqRef.current;
  }, []);

  const finishProjectUpdate = useCallback(
    (reqSeq: number, appliedActiveAnalysis: boolean) => {
      if (!appliedActiveAnalysis && reqSeq === projectUpdateReqSeqRef.current) {
        needsDeferredResyncRef.current = true;
      }
      projectUpdateInFlightRef.current = Math.max(
        0,
        projectUpdateInFlightRef.current - 1
      );
      if (projectUpdateInFlightRef.current === 0) {
        if (
          needsDeferredResyncRef.current &&
          deferredExternalSyncRef.current
        ) {
          needsDeferredResyncRef.current = false;
          syncDeferredExternalUpdate();
        } else {
          needsDeferredResyncRef.current = false;
          deferredExternalSyncRef.current = false;
        }
      }
    },
    [syncDeferredExternalUpdate]
  );

  const refreshSnapshot = useCallback(async () => {
    if (!isTauriRuntime() || snapshotInFlightRef.current) return;
    snapshotInFlightRef.current = true;
    try {
      const snap = await getPlaybackSnapshot();
      setSnapshot((prev) =>
        isPlaybackSnapshotEqual(prev, snap) ? prev : snap
      );
    } catch {
      // ignore polling error
    } finally {
      snapshotInFlightRef.current = false;
    }
  }, []);

  // Apply System / Light / Dark theme cleanly to document root + overlay-mode transparency
  useEffect(() => {
    if (isOverlayWindow) {
      document.documentElement.classList.add("overlay-mode", "dark");
      document.body.classList.add("overlay-mode");
      return () => {
        document.documentElement.classList.remove("overlay-mode");
        document.body.classList.remove("overlay-mode");
      };
    }
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark =
        settings.theme === "dark" ||
        (settings.theme === "system" && mq.matches);
      document.documentElement.classList.toggle("dark", dark);
    };
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [settings.theme, isOverlayWindow]);

  // Keep CSS overlay opacity variable synchronized with settings in real time
  useEffect(() => {
    document.documentElement.style.setProperty(
      "--overlay-opacity",
      String(settings.overlayOpacity)
    );
  }, [settings.overlayOpacity]);

  const formatError = useCallback(
    (err: unknown) =>
      formatIpcError(
        err,
        (command, seconds) =>
          tRef.current("common.ipcTimeout", { command, seconds }),
        () => tRef.current("common.desktopRuntimeRequired")
      ),
    []
  );

  const runInboxScan = useCallback(
    async (manual: boolean) => {
      if (isOverlayWindow) return;
      if (!isTauriRuntime()) {
        if (manual) {
          showToast(tRef.current("toast.tauriRequiredCore"));
        }
        return;
      }
      if (inboxScanInFlightRef.current) return;
      inboxScanInFlightRef.current = true;
      if (manual) {
        setRefreshingLibrary(true);
      }
      try {
        const res = await scanInboxProjects();
        const imported = res?.importedCount ?? 0;
        const failed = res?.failedCount ?? 0;
        if (res && Array.isArray(res.projects) && (manual || imported > 0)) {
          setSavedProjects(res.projects);
        }
        if (imported > 0 && failed > 0) {
          showToast(
            tRef.current("toast.inboxImportedWithFailed", { imported, failed })
          );
        } else if (imported > 0) {
          showToast(tRef.current("toast.inboxImported", { count: imported }));
        } else if (failed > 0) {
          showToast(tRef.current("toast.inboxFailedOnly", { count: failed }));
        } else if (manual) {
          showToast(tRef.current("toast.libraryRefreshed"));
        }
      } catch (e) {
        if (manual) {
          showToast(
            tRef.current("toast.libraryRefreshFailed", {
              error: formatError(e),
            })
          );
        }
      } finally {
        lastAutoInboxScanAtRef.current = Date.now();
        inboxScanInFlightRef.current = false;
        if (manual) {
          setRefreshingLibrary(false);
        }
      }
    },
    [formatError, isOverlayWindow, showToast]
  );

  const scheduleAutoInboxScan = useCallback(() => {
    if (isOverlayWindow || !isTauriRuntime()) return;
    if (inboxScanInFlightRef.current) return;
    const now = Date.now();
    if (now - lastAutoInboxScanAtRef.current < 1500) return;
    if (inboxScanTimerRef.current !== null) {
      window.clearTimeout(inboxScanTimerRef.current);
      inboxScanTimerRef.current = null;
    }
    inboxScanTimerRef.current = window.setTimeout(() => {
      inboxScanTimerRef.current = null;
      void runInboxScan(false);
    }, 250);
  }, [isOverlayWindow, runInboxScan]);

  // Debounced single-shot inbox scan on main window focus (zero polling, INV-4 / INV-5)
  useEffect(() => {
    if (isOverlayWindow || !isTauriRuntime()) return;
    const handleWindowFocus = () => {
      scheduleAutoInboxScan();
    };
    window.addEventListener("focus", handleWindowFocus);
    return () => {
      window.removeEventListener("focus", handleWindowFocus);
      if (inboxScanTimerRef.current !== null) {
        window.clearTimeout(inboxScanTimerRef.current);
        inboxScanTimerRef.current = null;
      }
    };
  }, [isOverlayWindow, scheduleAutoInboxScan]);

  // Debounced single-shot inbox scan when switching back to Library tab
  useEffect(() => {
    const prev = prevTabRef.current;
    prevTabRef.current = tab;
    if (prev !== "library" && tab === "library") {
      scheduleAutoInboxScan();
    }
  }, [tab, scheduleAutoInboxScan]);

  // Bootstrap data from Rust Tauri backend (both main & standalone overlay windows)
  useEffect(() => {
    let cancelled = false;
    if (!isTauriRuntime()) {
      void getAppVersion()
        .then((ver) => {
          if (!cancelled) setAppVersion(ver);
        })
        .catch(() => {});
      void listCustomInstrumentIcons()
        .then((icons) => {
          if (!cancelled) setCustomInstrumentIcons(icons);
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }

    // Load custom instrument icons independently so slow I/O never blocks first-paint core data
    void listCustomInstrumentIcons()
      .then((customIcons) => {
        if (!cancelled) setCustomInstrumentIcons(customIcons);
      })
      .catch(() => {});

    if (!isOverlayWindow) {
      // Enumerate WASAPI/audio devices independently so slow Windows audio stacks never block startup
      void listAudioDevices()
        .then((devs) => {
          if (!cancelled) setAudioDevices(devs);
        })
        .catch(() => {});
      void isRunningAsAdmin()
        .then((elevated) => {
          if (!cancelled) setRunningAsAdmin(Boolean(elevated));
        })
        .catch(() => {});
    }

    void (async () => {
      try {
        if (isOverlayWindow) {
          const [insts, cfg, active, activePath] = await Promise.all([
            listInstruments(),
            getSettings(),
            getActiveAnalysis().catch(() => null),
            getActiveProjectPath().catch(() => null),
          ]);
          if (cancelled) return;
          setInstruments(insts);
          setSettings(normalizeSettings(cfg));
          if (active) setActiveAnalysis(active);
          setActiveProjectId(extractProjectIdFromPath(activePath));
          // Fetch saved project index independently so Overlay can offer same-song version switching
          void listSavedProjects()
            .then((projects) => {
              if (!cancelled) setSavedProjects(projects);
            })
            .catch(() => {});
        } else {
          const [
            insts,
            sampled,
            cfg,
            projects,
            drums,
            spots,
            active,
            activePath,
            ghStatus,
            version,
          ] = await Promise.all([
            listInstruments(),
            listSampledInstruments().catch(() => []),
            getSettings(),
            listSavedProjects().catch(() => []),
            getDrumProfiles().catch(() => ({})),
            getCustomRealmSpots().catch(() => []),
            getActiveAnalysis().catch(() => null),
            getActiveProjectPath().catch(() => null),
            getGithubTokenStatus().catch(() => ({
              configured: false,
              maskedPreview: null,
            })),
            getAppVersion().catch(() => "0.1.0"),
          ]);
          if (cancelled) return;
          setInstruments(insts);
          setSampledIds(new Set(sampled));
          setSettings(normalizeSettings(cfg));
          setSavedProjects(projects);
          setDrumProfiles(drums);
          setCustomSpots(spots);
          if (active) setActiveAnalysis(active);
          setActiveProjectId(extractProjectIdFromPath(activePath));
          setGithubTokenStatus(ghStatus);
          setAppVersion(version);
          setSettingsLoaded(true);
          // One-shot startup inbox scan (non-blocking, zero polling)
          void runInboxScan(false);
        }
      } catch (e) {
        if (!cancelled) {
          showToast(tRef.current("toast.initFailed", { error: formatError(e) }));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [isOverlayWindow, showToast, formatError, runInboxScan]);

  // Silent startup update check (2500ms after initial settings load)
  useEffect(() => {
    if (
      isOverlayWindow ||
      !isTauriRuntime() ||
      !settingsLoaded ||
      autoUpdateCheckedRef.current
    ) {
      return;
    }
    if (settings.autoCheckUpdates === false) {
      autoUpdateCheckedRef.current = true;
      return;
    }
    let cancelled = false;
    const includePrereleases = settings.includePrereleases ?? true;
    const timerId = window.setTimeout(() => {
      if (cancelled || autoUpdateCheckedRef.current) return;
      autoUpdateCheckedRef.current = true;
      void checkForUpdates(includePrereleases)
        .then((res) => {
          if (!cancelled && res.hasUpdate) {
            setUpdateInfo(res);
          }
        })
        .catch(() => {
          // Silent check failure: do not show error toast to avoid disturbing offline users
        });
    }, 2500);

    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
    };
  }, [
    isOverlayWindow,
    settingsLoaded,
    settings.autoCheckUpdates,
    settings.includePrereleases,
  ]);

  // Subscribe to real-time dual-window Tauri push events
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    const unlisteners: Array<() => void> = [];

    const register = async () => {
      const uProj = await onProjectUpdated((analysis) => {
        if (projectUpdateInFlightRef.current > 0) {
          deferredExternalSyncRef.current = true;
          return;
        }
        deferredExternalSyncRef.current = false;
        const broadcastSeq = ++projectUpdateReqSeqRef.current;
        setActiveAnalysis(analysis);
        if (analysis === null) {
          setActiveProjectId(null);
          void refreshSavedProjects();
          return;
        }
        if (isOverlayWindow) {
          void listInstruments()
            .then(setInstruments)
            .catch(() => {});
          void refreshSavedProjects();
          void syncActiveProjectId(broadcastSeq);
        } else {
          void refreshSavedProjects();
          void syncActiveProjectId(broadcastSeq);
        }
      });
      if (cancelled) {
        uProj();
      } else {
        unlisteners.push(uProj);
      }

      const uProjects = await onProjectsUpdated((projects) => {
        if (!cancelled) {
          setSavedProjects(projects);
        }
      });
      if (cancelled) {
        uProjects();
      } else {
        unlisteners.push(uProjects);
      }

      const uSettings = await onSettingsUpdated((cfg) => {
        setSettings(normalizeSettings(cfg));
      });
      if (cancelled) {
        uSettings();
      } else {
        unlisteners.push(uSettings);
      }

      const uInstruments = await onInstrumentsUpdated(() => {
        void listInstruments()
          .then((insts) => {
            if (!cancelled) setInstruments(insts);
          })
          .catch(() => {});
      });
      if (cancelled) {
        uInstruments();
      } else {
        unlisteners.push(uInstruments);
      }

      const uIcons = await onInstrumentIconsUpdated(() => {
        void listCustomInstrumentIcons()
          .then((icons) => {
            if (!cancelled) setCustomInstrumentIcons(icons);
          })
          .catch(() => {});
      });
      if (cancelled) {
        uIcons();
      } else {
        unlisteners.push(uIcons);
      }

      const uSnapshot = await onPlaybackSnapshot((snap) => {
        setSnapshot((prev) =>
          isPlaybackSnapshotEqual(prev, snap) ? prev : snap
        );
      });
      if (cancelled) {
        uSnapshot();
      } else {
        unlisteners.push(uSnapshot);
      }

      const uOverlayVisibility = await onOverlayVisibility((visible) => {
        if (isOverlayWindow) {
          setOverlayVisible(visible);
        } else {
          setStandaloneOverlayOpen(visible);
        }
      });
      if (cancelled) {
        uOverlayVisibility();
      } else {
        unlisteners.push(uOverlayVisibility);
      }

      if (!isOverlayWindow) {
        const uHotkey = await onHotkey((action) => {
          if (action === "emergency_stop") {
            showToast(tRef.current("toast.emergencyStop"));
            void refreshSnapshot();
          } else if (action === "recover_overlay") {
            setStandaloneOverlayOpen(true);
          }
        });
        if (cancelled) {
          uHotkey();
        } else {
          unlisteners.push(uHotkey);
        }

        const uSampler = await onSamplerProgress((ev) => {
          setSamplerProgress(ev);
          if (samplerClearTimerRef.current !== null) {
            window.clearTimeout(samplerClearTimerRef.current);
            samplerClearTimerRef.current = null;
          }
          const finished =
            ev.phase === "done" ||
            ev.phase === "completed" ||
            ev.phase === "error" ||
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

        const uUpdateProgress = await onUpdateProgress((ev) => {
          lastUpdateStageRef.current = ev.stage;
          setUpdateProgress(ev);
          if (ev.stage === "launching") {
            showToast(tRef.current("toast.updateLaunching"));
          } else if (ev.stage === "completed") {
            showToast(tRef.current("toast.updateDownloadCompleted"));
          } else if (ev.stage === "cancelled") {
            showToast(tRef.current("toast.updateCancelled"));
          } else if (ev.stage === "failed") {
            showToast(
              tRef.current("toast.updateDownloadFailed", {
                error:
                  ev.message || tRef.current("settings.updates.stage.failed"),
              })
            );
          }
        });
        if (cancelled) {
          uUpdateProgress();
        } else {
          unlisteners.push(uUpdateProgress);
        }
      }
    };

    void register();

    return () => {
      cancelled = true;
      if (samplerClearTimerRef.current !== null) {
        window.clearTimeout(samplerClearTimerRef.current);
      }
      for (const fn of unlisteners) {
        fn();
      }
    };
  }, [
    isOverlayWindow,
    refreshSavedProjects,
    refreshSnapshot,
    showToast,
    syncActiveProjectId,
  ]);

  // Active-only snapshot polling:
  // - Main desktop window never runs setInterval polling (0 idle IPC/s; relies on push events)
  // - Overlay window / browser preview overlay only polls while visible, page is not hidden, and state !== "idle"
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const allowOverlayPolling = isOverlayWindow
      ? overlayVisible
      : showPreviewOverlay;
    if (!allowOverlayPolling || snapshot.state === "idle") {
      return;
    }

    let timerId: number | null = null;
    const stopPolling = () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };
    const syncPolling = () => {
      if (document.hidden) {
        stopPolling();
        return;
      }
      if (timerId === null) {
        timerId = window.setInterval(() => {
          void refreshSnapshot();
        }, 120);
      }
    };

    syncPolling();
    document.addEventListener("visibilitychange", syncPolling);
    return () => {
      document.removeEventListener("visibilitychange", syncPolling);
      stopPolling();
    };
  }, [
    isOverlayWindow,
    overlayVisible,
    showPreviewOverlay,
    snapshot.state,
    refreshSnapshot,
  ]);

  const handleLoadDemo = async () => {
    if (!isTauriRuntime()) {
      showToast(t("toast.tauriRequiredCore"));
      return;
    }
    const reqSeq = beginProjectUpdate();
    let appliedActiveAnalysis = false;
    beginLoading();
    try {
      let res: ProjectAnalysisResponse;
      try {
        res = await loadDemoProject();
        if (reqSeq === projectUpdateReqSeqRef.current) {
          setActiveAnalysis(res);
          appliedActiveAnalysis = true;
        }
        finishProjectUpdate(reqSeq, appliedActiveAnalysis);
      } catch (e) {
        const isLatest = reqSeq === projectUpdateReqSeqRef.current;
        finishProjectUpdate(reqSeq, false);
        if (isLatest) {
          showToast(t("toast.demoLoadFailed", { error: formatError(e) }));
        }
        return;
      }
      if (!appliedActiveAnalysis) return;
      await refreshSavedProjects();
      if (reqSeq !== projectUpdateReqSeqRef.current) return;
      const syncedId = await syncActiveProjectId(reqSeq);
      if (reqSeq !== projectUpdateReqSeqRef.current) return;
      if (!syncedId) {
        setActiveProjectId("demo_f_major");
      }
      setTab("studio");
      showToast(t("toast.demoLoaded", { key: res.bestKeyName }));
    } finally {
      endLoading();
    }
  };

  const handleImportFile = async (file: File) => {
    if (!isTauriRuntime()) {
      showToast(t("toast.tauriRequiredImport"));
      return;
    }

    const startSeq = ++projectUpdateReqSeqRef.current;
    beginLoading();
    try {
      let b64: string;
      try {
        b64 = await fileToBase64(file);
      } catch (e) {
        if (startSeq === projectUpdateReqSeqRef.current) {
          showToast(t("toast.importFailed", { error: formatError(e) }));
        }
        return;
      }
      if (startSeq !== projectUpdateReqSeqRef.current) return;

      const reqSeq = beginProjectUpdate();
      let appliedActiveAnalysis = false;
      let res: ProjectAnalysisResponse;
      try {
        res = await importScoreBase64(file.name, b64);
        if (reqSeq === projectUpdateReqSeqRef.current) {
          setActiveAnalysis(res);
          appliedActiveAnalysis = true;
        }
        finishProjectUpdate(reqSeq, appliedActiveAnalysis);
      } catch (e) {
        const isLatest = reqSeq === projectUpdateReqSeqRef.current;
        finishProjectUpdate(reqSeq, false);
        if (isLatest) {
          showToast(t("toast.importFailed", { error: formatError(e) }));
        }
        return;
      }
      if (!appliedActiveAnalysis) return;
      await refreshSavedProjects();
      if (reqSeq !== projectUpdateReqSeqRef.current) return;
      await syncActiveProjectId(reqSeq);
      if (reqSeq !== projectUpdateReqSeqRef.current) return;
      setTab("studio");
      showToast(
        t("toast.scoreImported", {
          title: res.project.meta.title,
          count: res.project.tracks.length,
        })
      );
    } finally {
      endLoading();
    }
  };

  const handlePickAndImportScore = async () => {
    if (!isTauriRuntime()) {
      showToast(t("toast.tauriRequiredImport"));
      return;
    }

    const reqSeq = beginProjectUpdate();
    let appliedActiveAnalysis = false;
    beginLoading();
    try {
      let res: ProjectAnalysisResponse | null;
      try {
        res = await pickAndImportScoreFile();
      } catch (e) {
        const isLatest = reqSeq === projectUpdateReqSeqRef.current;
        finishProjectUpdate(reqSeq, false);
        if (isLatest) {
          showToast(t("toast.importFailed", { error: formatError(e) }));
        }
        return;
      }

      if (!res) {
        // User cancelled the native file dialog — keep current state cleanly without error toast
        finishProjectUpdate(reqSeq, false);
        return;
      }

      if (reqSeq === projectUpdateReqSeqRef.current) {
        setActiveAnalysis(res);
        appliedActiveAnalysis = true;
      }
      finishProjectUpdate(reqSeq, appliedActiveAnalysis);
      if (!appliedActiveAnalysis) return;
      await refreshSavedProjects();
      if (reqSeq !== projectUpdateReqSeqRef.current) return;
      await syncActiveProjectId(reqSeq);
      if (reqSeq !== projectUpdateReqSeqRef.current) return;
      setTab("studio");
      showToast(
        t("toast.scoreImported", {
          title: res.project.meta.title,
          count: res.project.tracks.length,
        })
      );
    } finally {
      endLoading();
    }
  };

  const handleOpenSavedProject = async (projectId: string) => {
    const reqSeq = beginProjectUpdate();
    let appliedActiveAnalysis = false;
    beginLoading();
    try {
      try {
        const res = await loadSavedProject(projectId);
        if (reqSeq === projectUpdateReqSeqRef.current) {
          setActiveAnalysis(res);
          setActiveProjectId(projectId);
          appliedActiveAnalysis = true;
        }
        finishProjectUpdate(reqSeq, appliedActiveAnalysis);
      } catch (e) {
        const isLatest = reqSeq === projectUpdateReqSeqRef.current;
        finishProjectUpdate(reqSeq, false);
        if (isLatest) {
          showToast(t("toast.openProjectFailed", { error: formatError(e) }));
        }
        return;
      }
      if (!appliedActiveAnalysis) return;
      await refreshSavedProjects();
      if (reqSeq !== projectUpdateReqSeqRef.current) return;
      setTab("studio");
    } finally {
      endLoading();
    }
  };

  const handleLaunchSavedProjectOverlay = async (projectId: string) => {
    const reqSeq = beginProjectUpdate();
    let appliedActiveAnalysis = false;
    beginLoading();
    try {
      try {
        const res = await loadSavedProject(projectId);
        if (reqSeq === projectUpdateReqSeqRef.current) {
          setActiveAnalysis(res);
          setActiveProjectId(projectId);
          appliedActiveAnalysis = true;
        }
        finishProjectUpdate(reqSeq, appliedActiveAnalysis);
      } catch (e) {
        const isLatest = reqSeq === projectUpdateReqSeqRef.current;
        finishProjectUpdate(reqSeq, false);
        if (isLatest) {
          showToast(t("toast.loadProjectFailed", { error: formatError(e) }));
        }
        return;
      }
      if (!appliedActiveAnalysis) return;
      await refreshSavedProjects();
      if (reqSeq !== projectUpdateReqSeqRef.current) return;
      handleOpenOverlay();
    } finally {
      endLoading();
    }
  };

  const handleSwitchArrangement = async (projectId: string) => {
    const reqSeq = beginProjectUpdate();
    let appliedActiveAnalysis = false;
    try {
      const res = await loadSavedProject(projectId);
      if (reqSeq === projectUpdateReqSeqRef.current) {
        setActiveAnalysis(res);
        setActiveProjectId(projectId);
        appliedActiveAnalysis = true;
      }
      finishProjectUpdate(reqSeq, appliedActiveAnalysis);
    } catch (e) {
      const isLatest = reqSeq === projectUpdateReqSeqRef.current;
      finishProjectUpdate(reqSeq, false);
      if (isLatest) {
        showToast(
          t("toast.switchArrangementFailed", { error: formatError(e) })
        );
      }
      throw e;
    }
    if (!appliedActiveAnalysis) return;
    await refreshSavedProjects();
  };

  const handleToggleFavorite = async (projectId: string) => {
    try {
      const updated = await toggleProjectFavorite(projectId);
      setSavedProjects(updated);
    } catch (e) {
      showToast(t("toast.favoriteFailed", { error: formatError(e) }));
    }
  };

  const handleToggleSongFavorite = async (songId: string) => {
    try {
      const updated = await toggleSongFavorite(songId);
      setSavedProjects(updated);
    } catch (e) {
      showToast(t("toast.favoriteFailed", { error: formatError(e) }));
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    const reqSeq = beginProjectUpdate();
    let appliedActiveChange = false;
    try {
      const remaining = await deleteSavedProject(projectId);
      setSavedProjects(remaining);
      if (
        reqSeq === projectUpdateReqSeqRef.current &&
        activeProjectIdRef.current === projectId
      ) {
        setActiveProjectId(null);
        setActiveAnalysis(null);
        appliedActiveChange = true;
      }
      finishProjectUpdate(reqSeq, appliedActiveChange);
      showToast(t("toast.projectDeleted"));
    } catch (e) {
      finishProjectUpdate(reqSeq, false);
      showToast(t("toast.deleteProjectFailed", { error: formatError(e) }));
    }
  };

  const handleRenameSong = async (
    songId: string,
    newSongTitle: string
  ): Promise<boolean> => {
    if (!isTauriRuntime()) {
      showToast(t("toast.tauriRequiredRename"));
      return false;
    }
    const trimmed = newSongTitle.trim();
    if (!trimmed) {
      return false;
    }
    const reqSeq = beginProjectUpdate();
    let appliedActiveAnalysis = false;
    try {
      const resp = await renameSong(songId, trimmed);
      if (reqSeq === projectUpdateReqSeqRef.current) {
        setSavedProjects(resp.projects);
        if (resp.activeAnalysis) {
          setActiveAnalysis(resp.activeAnalysis);
          appliedActiveAnalysis = true;
        }
      }
      finishProjectUpdate(reqSeq, appliedActiveAnalysis);
      const savedTitle =
        resp.projects.find((p) => p.songId === songId)?.songTitle ?? trimmed;
      showToast(t("toast.songRenamed", { title: savedTitle }));
      return true;
    } catch (e) {
      finishProjectUpdate(reqSeq, false);
      showToast(t("toast.renameSongFailed", { error: formatError(e) }));
      return false;
    }
  };

  const handleUpdateArrangementMeta = async (
    projectId: string,
    update: ArrangementMetaUpdate
  ): Promise<boolean> => {
    if (!isTauriRuntime()) {
      showToast(t("toast.tauriRequiredCore"));
      return false;
    }
    const reqSeq = beginProjectUpdate();
    let appliedActiveAnalysis = false;
    try {
      const resp = await updateArrangementMeta(projectId, update);
      if (reqSeq === projectUpdateReqSeqRef.current) {
        setSavedProjects(resp.projects);
        if (resp.activeAnalysis) {
          setActiveAnalysis(resp.activeAnalysis);
          appliedActiveAnalysis = true;
        }
      }
      finishProjectUpdate(reqSeq, appliedActiveAnalysis);
      showToast(t("toast.arrangementMetaUpdated"));
      return true;
    } catch (e) {
      finishProjectUpdate(reqSeq, false);
      showToast(t("toast.arrangementMetaFailed", { error: formatError(e) }));
      return false;
    }
  };

  const handleRenameProject = async (
    projectId: string,
    newTitle: string
  ): Promise<boolean> => {
    if (!isTauriRuntime()) {
      showToast(t("toast.tauriRequiredRename"));
      return false;
    }
    const trimmed = newTitle.trim();
    if (!trimmed) {
      return false;
    }
    const reqSeq = beginProjectUpdate();
    let appliedActiveAnalysis = false;
    try {
      const resp = await renameSavedProject(projectId, trimmed);
      if (reqSeq === projectUpdateReqSeqRef.current) {
        setSavedProjects(resp.projects);
        if (resp.activeAnalysis) {
          setActiveAnalysis(resp.activeAnalysis);
          appliedActiveAnalysis = true;
        }
      }
      finishProjectUpdate(reqSeq, appliedActiveAnalysis);
      const savedTitle =
        resp.projects.find((p) => p.id === projectId)?.title ?? trimmed;
      showToast(t("toast.projectRenamed", { title: savedTitle }));
      return true;
    } catch (e) {
      finishProjectUpdate(reqSeq, false);
      showToast(t("toast.renameProjectFailed", { error: formatError(e) }));
      return false;
    }
  };

  const handleUpdateProject = async (next: SkyDuetProject): Promise<boolean> => {
    const reqSeq = beginProjectUpdate();
    let appliedActiveAnalysis = false;
    try {
      const res = await analyzeProject(next);
      if (reqSeq === projectUpdateReqSeqRef.current) {
        setActiveAnalysis(res);
        appliedActiveAnalysis = true;
      }
      finishProjectUpdate(reqSeq, appliedActiveAnalysis);
    } catch (e) {
      const isLatest = reqSeq === projectUpdateReqSeqRef.current;
      finishProjectUpdate(reqSeq, false);
      if (isLatest) {
        showToast(t("toast.updateProjectFailed", { error: formatError(e) }));
      }
      return false;
    }
    if (!appliedActiveAnalysis) {
      return false;
    }
    await refreshSavedProjects();
    return true;
  };

  const handleExportProject = async () => {
    if (!activeAnalysis) return;
    try {
      const json = isTauriRuntime()
        ? await exportActiveProjectJson()
        : JSON.stringify(activeAnalysis.project, null, 2);
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        const filename = `${sanitizeFilename(activeAnalysis.project.meta.title)}.skyduet`;
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        showToast(t("toast.projectExported", { filename }));
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (e) {
      showToast(t("toast.exportFailed", { error: formatError(e) }));
    }
  };

  const handleCopyProjectPath = async () => {
    if (!isTauriRuntime()) {
      showToast(t("toast.tauriRequiredProjectPath"));
      return;
    }
    try {
      const path = await getActiveProjectPath();
      if (!path) {
        showToast(t("toast.projectPathUnavailable"));
        return;
      }
      await navigator.clipboard.writeText(path);
      showToast(t("toast.projectPathCopied"));
    } catch (e) {
      showToast(t("toast.projectPathCopyFailed", { error: formatError(e) }));
    }
  };

  const handleReloadFromDisk = async () => {
    if (!isTauriRuntime()) {
      showToast(t("toast.tauriRequiredReload"));
      return;
    }
    const reqSeq = beginProjectUpdate();
    let appliedActiveAnalysis = false;
    let reloaded: ProjectAnalysisResponse;
    try {
      reloaded = await reloadActiveProjectFromDisk();
      if (reqSeq === projectUpdateReqSeqRef.current) {
        setActiveAnalysis(reloaded);
        appliedActiveAnalysis = true;
      }
      finishProjectUpdate(reqSeq, appliedActiveAnalysis);
    } catch (e) {
      const isLatest = reqSeq === projectUpdateReqSeqRef.current;
      finishProjectUpdate(reqSeq, false);
      if (isLatest) {
        showToast(t("toast.projectReloadFailed", { error: formatError(e) }));
      }
      return;
    }
    if (!appliedActiveAnalysis) return;
    await refreshSavedProjects();
    if (reqSeq !== projectUpdateReqSeqRef.current) return;
    await syncActiveProjectId(reqSeq);
    if (reqSeq !== projectUpdateReqSeqRef.current) return;
    showToast(
      t("toast.projectReloaded", {
        title: reloaded.project.meta.title,
        count: reloaded.project.tracks.length,
      })
    );
  };

  const handleSaveGithubToken = async (token: string): Promise<boolean> => {
    if (!isTauriRuntime()) {
      showToast(t("toast.tauriRequiredGithubToken"));
      return false;
    }
    try {
      const status = await saveGithubToken(token);
      setGithubTokenStatus(status);
      if (status.configured) {
        showToast(
          t("toast.githubTokenSaved", {
            preview: status.maskedPreview ?? "****",
          })
        );
      } else {
        showToast(t("toast.githubTokenCleared"));
      }
      return true;
    } catch (e) {
      showToast(t("toast.githubTokenSaveFailed", { error: formatError(e) }));
      return false;
    }
  };

  const handleFeedbackSubmitted = (result: SubmittedIssueResult) => {
    showToast(t("toast.feedbackSubmitted", { number: result.number }));
  };

  const handleCopyArrangerContext = useCallback(
    async (cachedPaths: ArrangerContextPaths | null) => {
      if (!isTauriRuntime()) {
        showToast(tRef.current("toast.tauriRequiredCore"));
        return;
      }
      try {
        const paths = cachedPaths ?? (await getArrangerContextPaths());
        const snippet = [
          `data_dir: ${paths.dataDir}`,
          `inventory.json: ${paths.inventoryPath}`,
          `inbox/: ${paths.inboxDir}`,
          `skill_guide: ${paths.skillGuideUrl}`,
        ].join("\n");
        await navigator.clipboard.writeText(snippet);
        showToast(tRef.current("toast.arrangerContextCopied"));
      } catch (e) {
        showToast(
          tRef.current("toast.arrangerContextCopyFailed", {
            error: formatError(e),
          })
        );
      }
    },
    [formatError, showToast]
  );

  const handleRefreshInventory = useCallback(async () => {
    if (!isTauriRuntime()) {
      showToast(tRef.current("toast.tauriRequiredCore"));
      return;
    }
    try {
      const inv = await refreshInstrumentInventory();
      showToast(
        tRef.current("toast.inventoryRefreshed", {
          total: inv?.instruments?.length ?? 0,
          sampled: inv?.sampledCount ?? 0,
        })
      );
    } catch (e) {
      showToast(
        tRef.current("toast.inventoryRefreshFailed", {
          error: formatError(e),
        })
      );
    }
  }, [formatError, showToast]);

  const handleUploadInstrumentIcon = useCallback(
    async (
      instrumentId: string,
      fileOrPicked: File | PickedIconFile,
      displayName?: string
    ): Promise<boolean> => {
      const fileName =
        "name" in fileOrPicked ? fileOrPicked.name : fileOrPicked.fileName;
      if (!isSupportedIconFile(fileName)) {
        showToast(tRef.current("toast.iconInvalidType"));
        return false;
      }
      if (
        "size" in fileOrPicked &&
        fileOrPicked.size > MAX_CUSTOM_ICON_BYTES
      ) {
        showToast(tRef.current("toast.iconTooLarge"));
        return false;
      }
      try {
        const dataUrl =
          "dataUrl" in fileOrPicked
            ? fileOrPicked.dataUrl
            : await fileToDataUrl(fileOrPicked);
        const savedUrl = await saveCustomInstrumentIcon({
          instrumentId,
          fileName,
          dataBase64: dataUrl,
        });
        setCustomInstrumentIcons((prev) => ({
          ...prev,
          [instrumentId]: savedUrl,
        }));
        const matched = instruments.find((i) => i.id === instrumentId);
        const label =
          displayName || instrumentName(matched, instrumentId) || instrumentId;
        showToast(tRef.current("toast.iconSaved", { name: label }));
        return true;
      } catch (e) {
        showToast(
          tRef.current("toast.iconSaveFailed", { error: formatError(e) })
        );
        return false;
      }
    },
    [formatError, instruments, instrumentName, showToast]
  );

  const handlePickAndUploadInstrumentIcon = useCallback(
    async (instrumentId: string, displayName?: string): Promise<boolean> => {
      try {
        const savedUrl = await pickAndSaveCustomInstrumentIcon(instrumentId);
        if (!savedUrl) {
          return false;
        }
        setCustomInstrumentIcons((prev) => ({
          ...prev,
          [instrumentId]: savedUrl,
        }));
        const matched = instruments.find((i) => i.id === instrumentId);
        const label =
          displayName || instrumentName(matched, instrumentId) || instrumentId;
        showToast(tRef.current("toast.iconSaved", { name: label }));
        return true;
      } catch (e) {
        showToast(
          tRef.current("toast.iconSaveFailed", { error: formatError(e) })
        );
        return false;
      }
    },
    [formatError, instruments, instrumentName, showToast]
  );

  const handlePickNewInstrumentIcon = useCallback(
    async (): Promise<PickedIconFile | null> => {
      try {
        return await pickCustomInstrumentIconFile();
      } catch (e) {
        showToast(
          tRef.current("toast.iconPickFailed", { error: formatError(e) })
        );
        return null;
      }
    },
    [formatError, showToast]
  );

  const handleResetInstrumentIcon = useCallback(
    async (instrumentId: string, displayName?: string): Promise<void> => {
      try {
        await deleteCustomInstrumentIcon(instrumentId);
        setCustomInstrumentIcons((prev) => {
          const next = { ...prev };
          delete next[instrumentId];
          return next;
        });
        const matched = instruments.find((i) => i.id === instrumentId);
        const label =
          displayName || instrumentName(matched, instrumentId) || instrumentId;
        showToast(tRef.current("toast.iconReset", { name: label }));
      } catch (e) {
        showToast(
          tRef.current("toast.iconResetFailed", { error: formatError(e) })
        );
      }
    },
    [formatError, instruments, instrumentName, showToast]
  );

  const handleOpenExternalUrl = useCallback(
    async (url: string) => {
      if (!isTauriRuntime()) {
        window.open(url, "_blank", "noopener,noreferrer");
        return;
      }
      try {
        await openExternalUrl(url);
      } catch (e) {
        showToast(
          tRef.current("toast.openExternalFailed", { error: formatError(e) })
        );
      }
    },
    [formatError, showToast]
  );

  const handleCheckUpdates = useCallback(
    async (includePrereleasesOverride?: boolean) => {
      const includePrereleases =
        includePrereleasesOverride ?? settings.includePrereleases ?? true;
      setUpdateChecking(true);
      setUpdateError(null);
      try {
        const res = await checkForUpdates(includePrereleases);
        setUpdateInfo(res);
        if (res.hasUpdate) {
          showToast(
            tRef.current("toast.updateAvailable", {
              version: cleanVersion(res.latestVersion),
            })
          );
        } else {
          showToast(
            tRef.current("toast.updateUpToDate", {
              version: cleanVersion(res.currentVersion || appVersion),
            })
          );
        }
      } catch (e) {
        const errText = formatError(e);
        setUpdateError(errText);
        showToast(
          tRef.current("toast.updateCheckFailed", { error: errText })
        );
      } finally {
        setUpdateChecking(false);
      }
    },
    [appVersion, formatError, settings.includePrereleases, showToast]
  );

  const handleDownloadUpdate = useCallback(
    async (payload: {
      assetName: string;
      downloadUrl: string;
      sha256sumsUrl: string;
      autoLaunch: boolean;
    }) => {
      if (!isTauriRuntime()) {
        showToast(tRef.current("toast.tauriRequiredUpdate"));
        return;
      }
      lastUpdateStageRef.current = "fetching_checksums";
      setUpdateError(null);
      setUpdateProgress({
        stage: "fetching_checksums",
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        message: tRef.current("settings.updates.stage.fetching_checksums"),
        savedPath: null,
      });
      try {
        await downloadAndInstallUpdate(payload);
      } catch (e) {
        const errText = formatError(e);
        const currentStage =
          lastUpdateStageRef.current as UpdateProgressStage | null;
        if (currentStage !== "cancelled" && currentStage !== "failed") {
          lastUpdateStageRef.current = "failed";
          setUpdateProgress((prev) => ({
            stage: "failed",
            percent: prev?.percent ?? 0,
            downloadedBytes: prev?.downloadedBytes ?? 0,
            totalBytes: prev?.totalBytes ?? 0,
            message: errText,
            savedPath: null,
          }));
          showToast(
            tRef.current("toast.updateDownloadFailed", { error: errText })
          );
        }
      }
    },
    [formatError, showToast]
  );

  const handleCancelUpdate = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      await cancelUpdateDownload();
    } catch (e) {
      showToast(
        tRef.current("toast.updateCancelFailed", { error: formatError(e) })
      );
    }
  }, [formatError, showToast]);

  const handleSaveDrumProfile = async (
    profile: DrumInstrumentProfile
  ): Promise<boolean> => {
    try {
      if (isTauriRuntime()) {
        const updated = await saveDrumProfile(profile);
        setDrumProfiles(updated);
      } else {
        setDrumProfiles((prev) => ({
          ...prev,
          [profile.instrumentId]: profile,
        }));
      }
    } catch (e) {
      showToast(t("toast.drumProfileSaveFailed", { error: formatError(e) }));
      return false;
    }

    // Re-analyze latest active project if any track uses this drum so mapping stays synced;
    // read activeAnalysisRef.current (never stale pre-await closure) and isolate refresh errors.
    const latestAnalysis = activeAnalysisRef.current;
    if (
      isTauriRuntime() &&
      latestAnalysis?.project.tracks.some(
        (tr) => tr.mapping.targetInstrumentId === profile.instrumentId
      )
    ) {
      const reqSeq = beginProjectUpdate();
      let appliedActiveAnalysis = false;
      try {
        const res = await analyzeProject(latestAnalysis.project);
        if (reqSeq === projectUpdateReqSeqRef.current) {
          setActiveAnalysis(res);
          appliedActiveAnalysis = true;
        }
        finishProjectUpdate(reqSeq, appliedActiveAnalysis);
      } catch (e) {
        const isLatest = reqSeq === projectUpdateReqSeqRef.current;
        finishProjectUpdate(reqSeq, false);
        if (isLatest) {
          showToast(
            t("toast.drumProfileSavedButRefreshFailed", {
              error: formatError(e),
            })
          );
          return true;
        }
      }
    }

    showToast(t("toast.drumProfileSaved"));
    return true;
  };

  const handleSaveCustomSpots = async (
    spots: CustomRealmSpot[]
  ): Promise<boolean> => {
    try {
      if (isTauriRuntime()) {
        const saved = await saveCustomRealmSpots(spots);
        setCustomSpots(saved);
      } else {
        setCustomSpots(spots);
      }
      showToast(t("toast.customSpotsSaved"));
      return true;
    } catch (e) {
      showToast(t("toast.customSpotsSaveFailed", { error: formatError(e) }));
      return false;
    }
  };

  const handleSaveSettings = async (next: AppSettings) => {
    if (!isTauriRuntime()) {
      setSettings(next);
      return;
    }
    const previous = settingsRef.current;
    setSettings(next);
    try {
      const saved = await saveSettings(next);
      if (saved) {
        setSettings(normalizeSettings(saved));
      }
    } catch (e) {
      setSettings((cur) => (cur === next ? previous : cur));
      showToast(t("toast.saveSettingsFailed", { error: formatError(e) }));
    }
  };

  const handleCalibrateKey = async () => {
    const res = await calibrateSceneKey();
    const refreshed = await getSettings();
    setSettings(normalizeSettings(refreshed));
    if (!isOverlayWindow) {
      showToast(
        t("toast.sceneKeyCalibrated", { key: res.keyName, octave: res.octave })
      );
    }
    return res;
  };

  const handleToggleInstrumentSustain = async (
    inst: InstrumentProfile,
    nextSustain: boolean
  ) => {
    try {
      if (isTauriRuntime()) {
        const updated = await updateInstrumentSustain(inst.id, nextSustain);
        if (updated.length > 0) {
          setInstruments(updated);
        } else {
          setInstruments((prev) =>
            prev.map((item) =>
              item.id === inst.id
                ? { ...item, supportsSustain: nextSustain }
                : item
            )
          );
        }
      } else {
        setInstruments((prev) =>
          prev.map((item) =>
            item.id === inst.id
              ? { ...item, supportsSustain: nextSustain }
              : item
          )
        );
      }
      showToast(
        t("toast.instrumentSustainUpdated", {
          name: instrumentName(inst),
          sustain: nextSustain ? t("common.yes") : t("common.no"),
        })
      );
    } catch (e) {
      showToast(t("toast.instrumentSustainFailed", { error: formatError(e) }));
    }
  };

  const handleCopyDiagnosticSummary = async () => {
    try {
      let markdown: string;
      if (isTauriRuntime()) {
        const draft = await prepareDiagnosticIssueDraft({
          title: "Diagnostic Summary",
          category: "bug",
          module: "diagnostics",
          description: "Quick diagnostic snapshot copied from Developer Toolbox.",
        });
        markdown = draft.bodyMarkdown;
      } else {
        markdown = [
          `# SkyDuet Diagnostic Summary`,
          `- Version: v${cleanVersion(appVersion)}`,
          `- Runtime: Browser preview`,
          `- Theme: ${settings.theme}`,
          `- Locale: ${settings.locale}`,
          `- Developer Mode: ${Boolean(settings.developerMode)}`,
        ].join("\n");
      }
      await navigator.clipboard.writeText(markdown);
      showToast(t("toast.diagCopied"));
    } catch (e) {
      showToast(t("toast.diagCopyFailed", { error: formatError(e) }));
    }
  };

  const handleRecoverOverlay = async () => {
    try {
      await recoverOverlayWindow();
      setStandaloneOverlayOpen(true);
      showToast(t("toast.overlayRecovered"));
    } catch (e) {
      showToast(t("toast.overlayRecoverFailed", { error: formatError(e) }));
    }
  };

  const handleAutoSampleInstrument = async (
    inst: InstrumentProfile
  ): Promise<boolean> => {
    if (!isTauriRuntime()) {
      showToast(t("toast.tauriRequiredCore"));
      return false;
    }
    try {
      const res = await runAutoSampler(inst.id, inst.keyCount);
      auditionEngine.clearSampleCache(inst.id);
      setSampledIds((prev) => {
        const next = new Set(prev);
        next.add(inst.id);
        return next;
      });
      try {
        const [insts, sampled] = await Promise.all([
          listInstruments(),
          listSampledInstruments(),
        ]);
        setInstruments(insts);
        setSampledIds(new Set(sampled));
      } catch {
        // Primary auto-sampling already persisted WAVs; keep sampledIds updated and succeed.
      }
      showToast(
        t("toast.autoSampleDone", {
          name: instrumentName(inst),
          keyCount: res.keyCount,
          kb: Math.round(res.totalBytes / 1024),
          sustain: res.detectedSupportsSustain ? t("common.yes") : t("common.no"),
        })
      );
      return true;
    } catch (e) {
      showToast(t("toast.autoSampleFailed", { error: formatError(e) }));
      return false;
    } finally {
      setSamplerProgress(null);
    }
  };

  const handleStartTrack = async (params: {
    trackId: string;
    speed: number;
    armedAudioSync: boolean;
  }) => {
    if (!activeAnalysis) {
      throw new Error("No active project loaded");
    }
    const isMultiTrack = activeAnalysis.project.tracks.length > 1;
    const hasSoloMixdown =
      isMultiTrack && Boolean(activeAnalysis.soloMixdownReport);
    const isSoloMixdownSelected = params.trackId === SOLO_MIXDOWN_TRACK_ID;
    const report = isSoloMixdownSelected
      ? hasSoloMixdown
        ? activeAnalysis.soloMixdownReport
        : activeAnalysis.mappedTracks[0]
      : activeAnalysis.mappedTracks.find((r) => r.trackId === params.trackId);
    if (!report) {
      throw new Error(`Target track report not found: ${params.trackId}`);
    }

    const anchorReport = activeAnalysis.mappedTracks.find(
      (r) => r.trackId === activeAnalysis.anchorTrackId
    );
    const anchorFirstKey = anchorReport?.events[0]?.keyIndex;
    const anchorInstrumentId = anchorReport?.instrumentId;

    await startPlayback({
      report,
      speed: params.speed,
      armedAudioSync:
        isMultiTrack && !isSoloMixdownSelected ? params.armedAudioSync : false,
      anchorFirstKey,
      anchorTimeMs: activeAnalysis.anchorTimeMs,
      anchorInstrumentId,
    });
  };

  const activeSongId = useMemo(
    () =>
      resolveActiveSongId(
        savedProjects,
        activeProjectId,
        activeAnalysis?.project
      ),
    [savedProjects, activeProjectId, activeAnalysis?.project]
  );

  const siblingArrangements = useMemo(
    () =>
      getSiblingArrangements(
        savedProjects,
        activeProjectId,
        activeAnalysis?.project
      ),
    [savedProjects, activeProjectId, activeAnalysis?.project]
  );

  const applyStandaloneOverlayVisibility = async (nextVisible: boolean) => {
    if (overlayVisibilityInFlightRef.current) return;
    overlayVisibilityInFlightRef.current = true;
    try {
      setShowPreviewOverlay(false);
      await setOverlayVisibility(nextVisible);
      setStandaloneOverlayOpen(nextVisible);
    } catch (e) {
      showToast(
        t(nextVisible ? "toast.overlayOpenFailed" : "toast.overlayCloseFailed", {
          error: formatError(e),
        })
      );
    } finally {
      overlayVisibilityInFlightRef.current = false;
    }
  };

  const handleOpenOverlay = () => {
    if (isTauriRuntime()) {
      void applyStandaloneOverlayVisibility(true);
      return;
    }
    setShowPreviewOverlay(true);
  };

  const handleToggleOverlay = () => {
    if (isTauriRuntime()) {
      void applyStandaloneOverlayVisibility(!standaloneOverlayOpen);
      return;
    }
    setShowPreviewOverlay((v) => !v);
  };

  if (isOverlayWindow) {
    return (
      <div className="relative w-full">
        <OverlayView
          analysis={activeAnalysis}
          activeProjectId={activeProjectId}
          siblingArrangements={siblingArrangements}
          instruments={instruments}
          customInstrumentIcons={customInstrumentIcons}
          settings={settings}
          snapshot={snapshot}
          isStandaloneWindow={true}
          enableGlobalHotkeys={true}
          onSwitchArrangement={handleSwitchArrangement}
          onCloseOverlay={() => {
            void (async () => {
              try {
                await setOverlayVisibility(false);
              } catch (e) {
                showToast(
                  t("toast.overlayCloseFailed", { error: formatError(e) })
                );
              }
            })();
          }}
          onCalibrateKey={handleCalibrateKey}
          onStartTrack={handleStartTrack}
          onTogglePause={async () => {
            await togglePause();
          }}
          onEmergencyStop={emergencyStop}
          onRefreshSnapshot={refreshSnapshot}
          onChangeOffset={async (delta) => {
            const base = settingsRef.current;
            const next = {
              ...base,
              sync: {
                ...base.sync,
                userOffsetMs: Math.max(
                  -200,
                  Math.min(200, base.sync.userOffsetMs + delta)
                ),
              },
            };
            await handleSaveSettings(next);
          }}
        />
        {toast && (
          <div
            data-testid="app-toast"
            role="status"
            aria-live="polite"
            className="pointer-events-none fixed bottom-1.5 left-2 right-2 z-50 rounded-md border border-white/20 bg-slate-950/92 px-2.5 py-1.5 text-[11px] text-slate-100 shadow-lg backdrop-blur-md"
          >
            {toast}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full w-full overflow-hidden bg-[var(--bg-surface)] text-[var(--text-primary)]">
      {/* Left Fixed Slim Navigation Rail */}
      <nav className="w-[72px] shrink-0 border-r border-[var(--border-subtle)] bg-[var(--bg-card)] flex flex-col items-center py-4 gap-2">
        <div className="flex flex-col items-center gap-1 mb-3">
          <div
            className="w-9 h-9 rounded-lg bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] flex items-center justify-center font-bold text-sm"
            title="SkyDuet"
          >
            SD
          </div>
          {settings.developerMode && (
            <span
              data-testid="dev-mode-badge"
              title={t("nav.devBadgeTooltip")}
              className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-amber-600 dark:text-amber-400 text-[9px] font-mono-num font-bold tracking-wider leading-none"
            >
              {t("nav.devBadge")}
            </span>
          )}
        </div>

        {(
          [
            { id: "library", label: t("nav.library"), Icon: Library },
            { id: "studio", label: t("nav.studio"), Icon: Sliders },
            { id: "atlas", label: t("nav.atlas"), Icon: Compass },
          ] as Array<{
            id: NavTab;
            label: string;
            Icon: React.FC<{ className?: string }>;
          }>
        ).map(({ id, label, Icon }) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={`w-14 py-2 rounded-md flex flex-col items-center gap-1 text-[11px] transition cursor-pointer ${
              tab === id
                ? "bg-[var(--accent-primary)]/12 text-[var(--accent-primary)] font-medium"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)]"
            }`}
          >
            <Icon className="w-4 h-4" />
            <span>{label}</span>
          </button>
        ))}

        <button
          type="button"
          onClick={handleToggleOverlay}
          data-testid="nav-overlay-btn"
          aria-pressed={standaloneOverlayOpen || showPreviewOverlay}
          title={t("nav.overlayTooltip")}
          className={`w-14 py-2 rounded-md flex flex-col items-center gap-1 text-[11px] transition cursor-pointer ${
            standaloneOverlayOpen || showPreviewOverlay
              ? "bg-[var(--accent-primary)]/12 text-[var(--accent-primary)] font-medium"
              : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)]"
          }`}
        >
          <Layers className="w-4 h-4" />
          <span>{t("nav.overlay")}</span>
        </button>

        <div className="mt-auto flex flex-col items-center gap-1.5">
          {updateInfo?.hasUpdate && (
            <button
              type="button"
              onClick={() => {
                setTab("settings");
                setFocusUpdatesToken((n) => n + 1);
              }}
              className="w-14 py-1.5 px-1 rounded-md border border-emerald-500/35 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20 flex flex-col items-center gap-0.5 text-[10px] font-medium transition cursor-pointer"
              title={t("nav.updateTooltip", {
                version: cleanVersion(updateInfo.latestVersion),
              })}
            >
              <span className="relative flex items-center justify-center">
                <ArrowUpCircle className="w-4 h-4" />
                <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-[var(--bg-card)]" />
              </span>
              <span className="leading-tight">{t("nav.updateBadge")}</span>
              <span className="max-w-full truncate font-mono-num text-[9px] opacity-85 leading-tight">
                v{cleanVersion(updateInfo.latestVersion)}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleOpenExternalUrl(GITHUB_REPO_URL)}
            className="w-14 py-2 rounded-md flex flex-col items-center gap-1 text-[10px] text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--bg-muted)] cursor-pointer"
            title={t("nav.githubTooltip")}
          >
            <svg
              viewBox="0 0 24 24"
              fill="currentColor"
              className="w-4 h-4"
              aria-hidden="true"
            >
              <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z" />
            </svg>
            <span>{t("nav.github")}</span>
          </button>

          <button
            type="button"
            onClick={() => void handleRecoverOverlay()}
            className="w-14 py-1.5 px-1 rounded-md flex flex-col items-center gap-0.5 text-[10px] text-[var(--text-muted)] hover:text-amber-600 dark:hover:text-amber-400 hover:bg-amber-500/10 cursor-pointer transition"
            title={t("nav.recoverOverlayTooltip")}
            data-testid="nav-recover-overlay-btn"
          >
            <Unlock className="w-4 h-4" />
            <span className="leading-tight text-center">
              {t("nav.recoverOverlay")}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setTab("settings")}
            data-testid="nav-settings-btn"
            className={`w-14 py-2 rounded-md flex flex-col items-center gap-1 text-[11px] transition cursor-pointer ${
              tab === "settings"
                ? "bg-[var(--accent-primary)]/12 text-[var(--accent-primary)] font-medium"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)]"
            }`}
          >
            <SettingsIcon className="w-4 h-4" />
            <span>{t("nav.settings")}</span>
          </button>
        </div>
      </nav>

      {/* Main Content Area */}
      <main className="flex-1 overflow-hidden relative">
        {tab === "library" && (
          <LibraryPage
            projects={savedProjects}
            instruments={instruments}
            customInstrumentIcons={customInstrumentIcons}
            loading={loading}
            refreshing={refreshingLibrary}
            isRunningAsAdmin={runningAsAdmin}
            onRefreshLibrary={() => runInboxScan(true)}
            onImportFile={handleImportFile}
            onImportNative={
              isTauriRuntime() ? handlePickAndImportScore : undefined
            }
            onLoadDemo={handleLoadDemo}
            onOpenStudio={handleOpenSavedProject}
            onLaunchOverlay={handleLaunchSavedProjectOverlay}
            onToggleFavorite={handleToggleFavorite}
            onToggleSongFavorite={handleToggleSongFavorite}
            onRenameProject={handleRenameProject}
            onRenameSong={handleRenameSong}
            onUpdateArrangementMeta={handleUpdateArrangementMeta}
            onDeleteProject={handleDeleteProject}
          />
        )}

        {tab === "studio" && (
          <StudioPage
            analysis={activeAnalysis}
            activeProjectId={activeProjectId}
            activeSongId={activeSongId}
            siblingArrangements={siblingArrangements}
            instruments={instruments}
            customInstrumentIcons={customInstrumentIcons}
            sampledIds={sampledIds}
            drumProfiles={drumProfiles}
            developerMode={Boolean(settings.developerMode)}
            onUpdateProject={handleUpdateProject}
            onRenameProject={handleRenameProject}
            onRenameSong={handleRenameSong}
            onSwitchArrangement={async (projectId) => {
              await handleSwitchArrangement(projectId).catch(() => {});
            }}
            onSplitTrack={async (trackId) => {
              const current = activeAnalysisRef.current;
              if (!current) return;
              const reqSeq = beginProjectUpdate();
              let appliedActiveAnalysis = false;
              try {
                const res = await splitTrack(current.project, trackId);
                if (reqSeq === projectUpdateReqSeqRef.current) {
                  setActiveAnalysis(res);
                  appliedActiveAnalysis = true;
                }
                finishProjectUpdate(reqSeq, appliedActiveAnalysis);
              } catch (e) {
                const isLatest = reqSeq === projectUpdateReqSeqRef.current;
                finishProjectUpdate(reqSeq, false);
                if (isLatest) {
                  showToast(
                    t("toast.trackSplitFailed", { error: formatError(e) })
                  );
                }
                return;
              }
              if (!appliedActiveAnalysis) return;
              await refreshSavedProjects();
              if (reqSeq !== projectUpdateReqSeqRef.current) return;
              showToast(t("toast.trackSplit"));
            }}
            onDuplicateTrack={async (trackId) => {
              const current = activeAnalysisRef.current;
              if (!current) return;
              const reqSeq = beginProjectUpdate();
              let appliedActiveAnalysis = false;
              try {
                const res = await duplicateTrack(current.project, trackId);
                if (reqSeq === projectUpdateReqSeqRef.current) {
                  setActiveAnalysis(res);
                  appliedActiveAnalysis = true;
                }
                finishProjectUpdate(reqSeq, appliedActiveAnalysis);
              } catch (e) {
                const isLatest = reqSeq === projectUpdateReqSeqRef.current;
                finishProjectUpdate(reqSeq, false);
                if (isLatest) {
                  showToast(
                    t("toast.trackDuplicateFailed", { error: formatError(e) })
                  );
                }
                return;
              }
              if (!appliedActiveAnalysis) return;
              await refreshSavedProjects();
              if (reqSeq !== projectUpdateReqSeqRef.current) return;
              showToast(t("toast.trackDuplicated"));
            }}
            onMergeTracks={async (trackIds) => {
              const current = activeAnalysisRef.current;
              if (!current) return;
              const reqSeq = beginProjectUpdate();
              let appliedActiveAnalysis = false;
              try {
                const res = await mergeTracks(current.project, trackIds);
                if (reqSeq === projectUpdateReqSeqRef.current) {
                  setActiveAnalysis(res);
                  appliedActiveAnalysis = true;
                }
                finishProjectUpdate(reqSeq, appliedActiveAnalysis);
              } catch (e) {
                const isLatest = reqSeq === projectUpdateReqSeqRef.current;
                finishProjectUpdate(reqSeq, false);
                if (isLatest) {
                  showToast(
                    t("toast.tracksMergeFailed", { error: formatError(e) })
                  );
                }
                return;
              }
              if (!appliedActiveAnalysis) return;
              await refreshSavedProjects();
              if (reqSeq !== projectUpdateReqSeqRef.current) return;
              showToast(t("toast.tracksMerged"));
            }}
            onExportProject={handleExportProject}
            onCopyProjectPath={handleCopyProjectPath}
            onReloadFromDisk={handleReloadFromDisk}
            onSaveDrumProfile={handleSaveDrumProfile}
            onOpenOverlay={handleOpenOverlay}
          />
        )}

        {tab === "atlas" && (
          <AtlasPage
            instruments={instruments}
            customInstrumentIcons={customInstrumentIcons}
            sampledIds={sampledIds}
            drumProfiles={drumProfiles}
            customSpots={customSpots}
            keys15Labels={settings.keys15}
            keys8Labels={settings.keys8}
            samplerProgress={samplerProgress}
            onRegisterInstrument={async (profile) => {
              if (!isTauriRuntime()) {
                showToast(t("toast.tauriRequiredCore"));
                return false;
              }
              try {
                const all = await registerCustomInstrument(profile);
                setInstruments(all);
                showToast(
                  t("toast.instrumentAdded", { name: instrumentName(profile) })
                );
                return true;
              } catch (e) {
                showToast(
                  t("toast.instrumentAddFailed", { error: formatError(e) })
                );
                return false;
              }
            }}
            onToggleInstrumentSustain={handleToggleInstrumentSustain}
            onUploadInstrumentIcon={handleUploadInstrumentIcon}
            onPickInstrumentIcon={
              isTauriRuntime() ? handlePickAndUploadInstrumentIcon : undefined
            }
            onPickNewInstrumentIcon={
              isTauriRuntime() ? handlePickNewInstrumentIcon : undefined
            }
            onResetInstrumentIcon={handleResetInstrumentIcon}
            onAutoSampleInstrument={handleAutoSampleInstrument}
            onSaveDrumProfile={handleSaveDrumProfile}
            onSaveCustomSpots={handleSaveCustomSpots}
          />
        )}

        {tab === "settings" && (
          <SettingsPage
            settings={settings}
            audioDevices={audioDevices}
            onSaveSettings={handleSaveSettings}
            onCalibrateKey={handleCalibrateKey}
            githubTokenStatus={githubTokenStatus}
            onSaveGithubToken={handleSaveGithubToken}
            onOpenFeedback={() => setFeedbackModalOpen(true)}
            onCopyDiagnosticSummary={handleCopyDiagnosticSummary}
            onCopyArrangerContext={handleCopyArrangerContext}
            onRefreshInventory={handleRefreshInventory}
            appVersion={appVersion}
            updateInfo={updateInfo}
            updateChecking={updateChecking}
            updateError={updateError}
            updateProgress={updateProgress}
            focusUpdatesToken={focusUpdatesToken}
            onCheckUpdates={handleCheckUpdates}
            onDownloadUpdate={handleDownloadUpdate}
            onCancelUpdate={handleCancelUpdate}
            onOpenExternalUrl={handleOpenExternalUrl}
          />
        )}

        {/* Built-in Overlay Preview Drawer (browser-preview fallback only; never duplicated alongside native Tauri overlay) */}
        {showPreviewOverlay && (
          <div
            className="fixed bottom-4 right-4 z-50"
            data-testid="in-page-overlay-preview"
          >
            <OverlayView
              analysis={activeAnalysis}
              activeProjectId={activeProjectId}
              siblingArrangements={siblingArrangements}
              instruments={instruments}
              customInstrumentIcons={customInstrumentIcons}
              settings={settings}
              snapshot={snapshot}
              isStandaloneWindow={false}
              enableGlobalHotkeys={
                !isTauriRuntime() && !standaloneOverlayOpen
              }
              onSwitchArrangement={handleSwitchArrangement}
              onCloseOverlay={() => {
                setShowPreviewOverlay(false);
                setStandaloneOverlayOpen(false);
                if (isTauriRuntime()) {
                  void setOverlayVisibility(false).catch((e) => {
                    showToast(
                      t("toast.overlayCloseFailed", { error: formatError(e) })
                    );
                  });
                }
              }}
              onCalibrateKey={handleCalibrateKey}
              onStartTrack={handleStartTrack}
              onTogglePause={async () => {
                await togglePause();
              }}
              onEmergencyStop={emergencyStop}
              onRefreshSnapshot={refreshSnapshot}
              onChangeOffset={async (delta) => {
                const next = {
                  ...settings,
                  sync: {
                    ...settings.sync,
                    userOffsetMs: Math.max(
                      -200,
                      Math.min(200, settings.sync.userOffsetMs + delta)
                    ),
                  },
                };
                await handleSaveSettings(next);
              }}
            />
          </div>
        )}

        {/* Redacted Diagnostics / GitHub Issue Feedback Modal */}
        <FeedbackModal
          open={feedbackModalOpen}
          developerMode={Boolean(settings.developerMode)}
          githubTokenStatus={githubTokenStatus}
          onClose={() => setFeedbackModalOpen(false)}
          onOpenSettings={() => setTab("settings")}
          onSubmitted={handleFeedbackSubmitted}
        />

        {/* Toast Notification */}
        {toast && (
          <div
            data-testid="app-toast"
            role="status"
            aria-live="polite"
            className="fixed top-4 right-4 z-50 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3.5 py-2 text-xs shadow-lg"
          >
            {toast}
          </div>
        )}
      </main>
    </div>
  );
};

export const App: React.FC = () => {
  const [localeMode, setLocaleMode] = useState<LocaleMode>("system");

  return (
    <I18nProvider localeMode={localeMode}>
      <AppContent onLocaleChange={setLocaleMode} />
    </I18nProvider>
  );
};
