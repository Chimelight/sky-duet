import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Compass,
  Layers,
  Library,
  Settings as SettingsIcon,
  Sliders,
} from "lucide-react";
import {
  isSupportedAudioFile,
  type AiInstallOptions,
  type AiProgressEvent,
  type AiTranscribeOptions,
  type AiTranscriberStatus,
  type AppSettings,
  type AudioDeviceInfo,
  type CustomRealmSpot,
  type DrumInstrumentProfile,
  type InstrumentProfile,
  type PlaybackSnapshot,
  type ProjectAnalysisResponse,
  type SavedProjectMeta,
  type SkyDuetProject,
} from "./types";
import {
  analyzeProject,
  calibrateSceneKey,
  cancelAiTask,
  deleteSavedProject,
  duplicateTrack,
  emergencyStop,
  exportActiveProjectJson,
  getActiveAnalysis,
  getAiTranscriberStatus,
  getCustomRealmSpots,
  getDrumProfiles,
  getPlaybackSnapshot,
  getSettings,
  importAudioBase64,
  importScoreBase64,
  installAiTranscriber,
  isTauriRuntime,
  listAudioDevices,
  listInstruments,
  listSampledInstruments,
  listSavedProjects,
  loadDemoProject,
  loadSavedProject,
  mergeTracks,
  onAiProgress,
  onHotkey,
  onProjectUpdated,
  onSettingsUpdated,
  registerCustomInstrument,
  runAutoSampler,
  saveCustomRealmSpots,
  saveDrumProfile,
  saveSettings,
  setOverlayVisibility,
  splitTrack,
  startPlayback,
  togglePause,
  toggleProjectFavorite,
} from "./lib/bridge";
import { auditionEngine } from "./lib/audioEngine";
import { LibraryPage } from "./components/LibraryPage";
import { StudioPage } from "./components/StudioPage";
import { AtlasPage } from "./components/AtlasPage";
import { SettingsPage } from "./components/SettingsPage";
import { OverlayView } from "./components/OverlayView";

type NavTab = "library" | "studio" | "atlas" | "settings";

const FALLBACK_SETTINGS: AppSettings = {
  theme: "system",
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
  keys8: ["Y", "U", "I", "O", "H", "J", "K", "L"],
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
    playOrArm: "F9",
    emergencyStop: "F10",
    prevTrack: "Alt+[",
    nextTrack: "Alt+]",
    toggleGuide: "Alt+V",
  },
  targetProcessName: "Sky.exe",
  enforceFocusGuard: true,
};

const INITIAL_SNAPSHOT: PlaybackSnapshot = {
  state: "idle",
  trackName: "",
  instrumentName: "",
  currentMs: 0,
  totalMs: 0,
  speed: 1.0,
  activeKeys: [],
  statusMessage: "待机中",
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

function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, "_").trim() || "project";
}

export const App: React.FC = () => {
  const isOverlayWindow = useMemo(() => {
    return (
      new URLSearchParams(window.location.search).get("window") === "overlay"
    );
  }, []);

  const [tab, setTab] = useState<NavTab>("library");
  const [instruments, setInstruments] = useState<InstrumentProfile[]>([]);
  const [sampledIds, setSampledIds] = useState<Set<string>>(new Set());
  const [drumProfiles, setDrumProfiles] = useState<
    Record<string, DrumInstrumentProfile>
  >({});
  const [customSpots, setCustomSpots] = useState<CustomRealmSpot[]>([]);
  const [settings, setSettings] = useState<AppSettings>(FALLBACK_SETTINGS);
  const [audioDevices, setAudioDevices] = useState<AudioDeviceInfo[]>([]);
  const [savedProjects, setSavedProjects] = useState<SavedProjectMeta[]>([]);
  const [activeAnalysis, setActiveAnalysis] =
    useState<ProjectAnalysisResponse | null>(null);
  const [snapshot, setSnapshot] = useState<PlaybackSnapshot>(INITIAL_SNAPSHOT);
  const [showPreviewOverlay, setShowPreviewOverlay] = useState(false);
  const [standaloneOverlayOpen, setStandaloneOverlayOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<AiTranscriberStatus | null>(null);
  const [aiProgress, setAiProgress] = useState<AiProgressEvent | null>(null);
  const [aiLastError, setAiLastError] = useState<string | null>(null);
  const [aiInstallPrompt, setAiInstallPrompt] = useState<{
    filename: string;
  } | null>(null);
  const [aiTranscribeOptions, setAiTranscribeOptions] =
    useState<AiTranscribeOptions>({
      mode: "multitrack",
      minNoteMs: 65,
      minVel: 32,
    });
  const [aiInstallOptions, setAiInstallOptions] = useState<AiInstallOptions>({
    useChinaMirror: true,
    enableCuda: false,
  });

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3500);
  }, []);

  const refreshAiStatus = useCallback(async () => {
    if (!isTauriRuntime()) return null;
    try {
      const status = await getAiTranscriberStatus();
      setAiStatus(status);
      return status;
    } catch {
      return null;
    }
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

  const refreshSnapshot = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const snap = await getPlaybackSnapshot();
      setSnapshot(snap);
    } catch {
      // ignore polling error
    }
  }, []);

  // Apply System / Light / Dark theme cleanly to document root
  useEffect(() => {
    if (isOverlayWindow) {
      document.body.classList.add("overlay-mode");
      document.documentElement.classList.add("dark");
      return;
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

  // Bootstrap data from Rust Tauri backend (both main & standalone overlay windows)
  useEffect(() => {
    if (!isTauriRuntime()) return;
    void (async () => {
      try {
        if (isOverlayWindow) {
          const [insts, cfg, active] = await Promise.all([
            listInstruments(),
            getSettings(),
            getActiveAnalysis(),
          ]);
          setInstruments(insts);
          setSettings(cfg);
          if (active) setActiveAnalysis(active);
        } else {
          const [
            insts,
            sampled,
            cfg,
            devs,
            projects,
            drums,
            spots,
            active,
          ] = await Promise.all([
            listInstruments(),
            listSampledInstruments(),
            getSettings(),
            listAudioDevices(),
            listSavedProjects(),
            getDrumProfiles(),
            getCustomRealmSpots(),
            getActiveAnalysis(),
          ]);
          setInstruments(insts);
          setSampledIds(new Set(sampled));
          setSettings(cfg);
          setAudioDevices(devs);
          setSavedProjects(projects);
          setDrumProfiles(drums);
          setCustomSpots(spots);
          if (active) setActiveAnalysis(active);
          void refreshAiStatus();
        }
      } catch (e) {
        showToast(`初始化失败: ${String(e)}`);
      }
    })();
  }, [isOverlayWindow, refreshAiStatus, showToast]);

  // Subscribe to real-time dual-window Tauri push events
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    const unlisteners: Array<() => void> = [];

    const register = async () => {
      const uProj = await onProjectUpdated((analysis) => {
        setActiveAnalysis(analysis);
        if (isOverlayWindow) {
          void listInstruments()
            .then(setInstruments)
            .catch(() => {});
        } else {
          void refreshSavedProjects();
        }
      });
      if (cancelled) {
        uProj();
      } else {
        unlisteners.push(uProj);
      }

      const uSettings = await onSettingsUpdated((cfg) => {
        setSettings(cfg);
      });
      if (cancelled) {
        uSettings();
      } else {
        unlisteners.push(uSettings);
      }

      if (!isOverlayWindow) {
        const uHotkey = await onHotkey((action) => {
          if (action === "emergency_stop") {
            showToast("已触发全局急停 (F10)，所有按键已释放");
            void refreshSnapshot();
          } else if (action === "toggle_overlay") {
            setStandaloneOverlayOpen((v) => !v);
          }
        });
        if (cancelled) {
          uHotkey();
        } else {
          unlisteners.push(uHotkey);
        }

        const uAiProgress = await onAiProgress((ev) => {
          setAiProgress(ev);
          if (!ev.done) {
            setAiLastError(null);
            return;
          }

          if (ev.task === "install") {
            void refreshAiStatus();
            if (ev.error) {
              setAiLastError(ev.error);
              showToast(`离线 AI 安装未完成: ${ev.error}`);
            } else {
              setAiLastError(null);
              setAiInstallPrompt(null);
              showToast(
                ev.message || "离线 AI 音频扒谱环境安装完成，现在可直接拖入 MP3"
              );
            }
          } else if (ev.task === "transcribe") {
            void refreshAiStatus();
            if (ev.error) {
              setAiLastError(ev.error);
              showToast(`AI 音频扒谱未完成: ${ev.error}`);
            } else {
              setAiLastError(null);
              void (async () => {
                await refreshSavedProjects();
                try {
                  const latest = await getActiveAnalysis();
                  if (latest) setActiveAnalysis(latest);
                } catch {
                  // skyduet://project-updated also keeps activeAnalysis synced
                }
                setTab("studio");
              })();
              showToast(
                ev.message || "AI 音频转谱完成，已自动打开多轨编配台"
              );
            }
          }
        });
        if (cancelled) {
          uAiProgress();
        } else {
          unlisteners.push(uAiProgress);
        }
      }
    };

    void register();

    return () => {
      cancelled = true;
      for (const fn of unlisteners) {
        fn();
      }
    };
  }, [
    isOverlayWindow,
    refreshAiStatus,
    refreshSavedProjects,
    refreshSnapshot,
    showToast,
  ]);

  // Poll playback snapshot smoothly
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const id = window.setInterval(() => {
      void refreshSnapshot();
    }, 120);
    return () => clearInterval(id);
  }, [refreshSnapshot]);

  const handleLoadDemo = async () => {
    if (!isTauriRuntime()) {
      showToast("请在 Tauri 桌面客户端中运行以使用 Rust 核心引擎");
      return;
    }
    setLoading(true);
    try {
      const res = await loadDemoProject();
      setActiveAnalysis(res);
      await refreshSavedProjects();
      setTab("studio");
      showToast(
        `已加载演示曲，自动命中 ${res.bestKeyName} 大调与 55s Highlight`
      );
    } catch (e) {
      showToast(`加载演示曲失败: ${String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  const handleInstallAi = async (optionsOverride?: AiInstallOptions) => {
    if (!isTauriRuntime()) {
      showToast("请在 Tauri 桌面客户端中初始化离线 AI 扩展");
      return;
    }
    const opts = optionsOverride ?? aiInstallOptions;
    setAiLastError(null);
    setAiInstallPrompt(null);
    setAiProgress({
      task: "install",
      stage: "starting",
      progress: 0,
      message: "正在启动离线 AI 扒谱环境后台安装...",
      done: false,
      error: null,
    });
    try {
      const msg = await installAiTranscriber(opts);
      showToast(msg);
      void refreshAiStatus();
    } catch (e) {
      const errText = String(e);
      setAiProgress(null);
      setAiLastError(errText);
      showToast(`启动安装失败: ${errText}`);
      void refreshAiStatus();
    }
  };

  const handleCancelAiTask = async () => {
    if (!isTauriRuntime()) return;
    try {
      await cancelAiTask();
      showToast("已请求取消当前 AI 任务，正在安全停止...");
    } catch (e) {
      showToast(`取消任务失败: ${String(e)}`);
    }
  };

  const handleImportFile = async (file: File) => {
    if (!isTauriRuntime()) {
      showToast("请在 Tauri 桌面客户端中导入音频或曲谱");
      return;
    }

    if (isSupportedAudioFile(file.name)) {
      if ((aiProgress && !aiProgress.done) || aiStatus?.installing || aiStatus?.busy) {
        showToast("当前已有离线 AI 任务进行中，请等待完成或先取消");
        return;
      }

      const currentStatus = aiStatus?.installed
        ? aiStatus
        : await refreshAiStatus();

      if (!currentStatus?.installed) {
        setAiInstallPrompt({ filename: file.name });
        showToast("尚未初始化本地离线 AI 模型，请点击上方按钮一键启用");
        return;
      }

      setAiInstallPrompt(null);
      setAiLastError(null);
      setLoading(true);
      try {
        const b64 = await fileToBase64(file);
        setAiProgress({
          task: "transcribe",
          stage: "decoding",
          progress: 2,
          message: `正在提交音频至本地离线 AI 引擎：${file.name}`,
          done: false,
          error: null,
        });
        const msg = await importAudioBase64(
          file.name,
          b64,
          aiTranscribeOptions
        );
        showToast(msg);
        void refreshAiStatus();
      } catch (e) {
        const errText = String(e);
        setAiProgress(null);
        setAiLastError(errText);
        showToast(`音频转谱启动失败: ${errText}`);
      } finally {
        setLoading(false);
      }
      return;
    }

    setLoading(true);
    try {
      const b64 = await fileToBase64(file);
      const res = await importScoreBase64(file.name, b64);
      setActiveAnalysis(res);
      await refreshSavedProjects();
      setTab("studio");
      showToast(
        `已导入 ${res.project.meta.title}（${res.project.tracks.length} 轨）并存入曲库`
      );
    } catch (e) {
      showToast(`导入失败: ${String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  const handleOpenSavedProject = async (projectId: string) => {
    setLoading(true);
    try {
      const res = await loadSavedProject(projectId);
      setActiveAnalysis(res);
      await refreshSavedProjects();
      setTab("studio");
    } catch (e) {
      showToast(`打开工程失败: ${String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  const handleLaunchSavedProjectOverlay = async (projectId: string) => {
    setLoading(true);
    try {
      const res = await loadSavedProject(projectId);
      setActiveAnalysis(res);
      await refreshSavedProjects();
      handleOpenOverlay();
    } catch (e) {
      showToast(`加载工程失败: ${String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  const handleToggleFavorite = async (projectId: string) => {
    try {
      const updated = await toggleProjectFavorite(projectId);
      setSavedProjects(updated);
    } catch (e) {
      showToast(`切换收藏失败: ${String(e)}`);
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    try {
      const remaining = await deleteSavedProject(projectId);
      setSavedProjects(remaining);
      showToast("已从本地曲库删除工程");
    } catch (e) {
      showToast(`删除工程失败: ${String(e)}`);
    }
  };

  const handleUpdateProject = async (next: SkyDuetProject) => {
    const res = await analyzeProject(next);
    setActiveAnalysis(res);
    await refreshSavedProjects();
  };

  const handleExportProject = async () => {
    if (!activeAnalysis) return;
    try {
      const json = isTauriRuntime()
        ? await exportActiveProjectJson()
        : JSON.stringify(activeAnalysis.project, null, 2);
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const filename = `${sanitizeFilename(activeAnalysis.project.meta.title)}.skyduet`;
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast(`已导出工程文件：${filename}`);
    } catch (e) {
      showToast(`导出失败: ${String(e)}`);
    }
  };

  const handleSaveDrumProfile = async (profile: DrumInstrumentProfile) => {
    if (isTauriRuntime()) {
      const updated = await saveDrumProfile(profile);
      setDrumProfiles(updated);
      // Re-analyze active project if any track uses this drum so mapping stays synced
      if (
        activeAnalysis?.project.tracks.some(
          (t) => t.mapping.targetInstrumentId === profile.instrumentId
        )
      ) {
        const res = await analyzeProject(activeAnalysis.project);
        setActiveAnalysis(res);
      }
    } else {
      setDrumProfiles((prev) => ({ ...prev, [profile.instrumentId]: profile }));
    }
    showToast("已保存 8 键鼓听感档案与默认 GM 映射");
  };

  const handleSaveCustomSpots = async (spots: CustomRealmSpot[]) => {
    if (isTauriRuntime()) {
      const saved = await saveCustomRealmSpots(spots);
      setCustomSpots(saved);
    } else {
      setCustomSpots(spots);
    }
    showToast("已同步保存自定义场景打卡点");
  };

  const handleSaveSettings = async (next: AppSettings) => {
    setSettings(next);
    if (isTauriRuntime()) {
      await saveSettings(next);
    }
  };

  const handleCalibrateKey = async () => {
    const res = await calibrateSceneKey();
    const refreshed = await getSettings();
    setSettings(refreshed);
    showToast(`场景 Key 校准为 ${res.keyName} 大调（第 ${res.octave} 八度）`);
    return res;
  };

  const handleAutoSampleInstrument = async (inst: InstrumentProfile) => {
    const res = await runAutoSampler(inst.id, inst.keyCount);
    auditionEngine.clearSampleCache(inst.id);
    const [insts, sampled] = await Promise.all([
      listInstruments(),
      listSampledInstruments(),
    ]);
    setInstruments(insts);
    setSampledIds(new Set(sampled));
    showToast(
      `采音完成：${inst.nameZh}（${res.keyCount} 键，${Math.round(res.totalBytes / 1024)} KB，延音：${res.detectedSupportsSustain ? "是" : "否"}）`
    );
  };

  const handleStartTrack = async (params: {
    trackId: string;
    speed: number;
    armedAudioSync: boolean;
  }) => {
    if (!activeAnalysis) return;
    const isSolo = activeAnalysis.project.playMode === "solo";
    const report = isSolo
      ? activeAnalysis.soloMixdownReport
      : activeAnalysis.mappedTracks.find((r) => r.trackId === params.trackId);
    if (!report) return;

    const anchorReport = activeAnalysis.mappedTracks.find(
      (r) => r.trackId === activeAnalysis.anchorTrackId
    );
    const anchorFirstKey = anchorReport?.events[0]?.keyIndex;

    await startPlayback({
      report,
      speed: params.speed,
      armedAudioSync: params.armedAudioSync,
      anchorFirstKey,
      anchorTimeMs: activeAnalysis.anchorTimeMs,
    });
  };

  const handleOpenOverlay = () => {
    if (isTauriRuntime()) {
      setStandaloneOverlayOpen(true);
      void setOverlayVisibility(true).catch(() => {
        setStandaloneOverlayOpen(false);
      });
    }
    setShowPreviewOverlay(true);
  };

  if (isOverlayWindow) {
    return (
      <OverlayView
        analysis={activeAnalysis}
        instruments={instruments}
        settings={settings}
        snapshot={snapshot}
        isStandaloneWindow={true}
        enableGlobalHotkeys={true}
        onCloseOverlay={() => void setOverlayVisibility(false)}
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
    );
  }

  return (
    <div className="flex h-full w-full overflow-hidden bg-[var(--bg-surface)] text-[var(--text-primary)]">
      {/* Left Fixed Slim Navigation Rail */}
      <nav className="w-[72px] shrink-0 border-r border-[var(--border-subtle)] bg-[var(--bg-card)] flex flex-col items-center py-4 gap-2">
        <div
          className="w-9 h-9 rounded-lg bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] flex items-center justify-center font-bold text-sm mb-3"
          title="SkyDuet"
        >
          SD
        </div>

        {(
          [
            { id: "library", label: "曲库", Icon: Library },
            { id: "studio", label: "编配", Icon: Sliders },
            { id: "atlas", label: "导航", Icon: Compass },
            { id: "settings", label: "设置", Icon: SettingsIcon },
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

        <div className="mt-auto">
          <button
            onClick={handleOpenOverlay}
            className="w-14 py-2 rounded-md flex flex-col items-center gap-1 text-[10px] text-[var(--text-muted)] hover:text-[var(--accent-primary)] hover:bg-[var(--bg-muted)] cursor-pointer"
            title="打开游戏内三态悬浮窗"
          >
            <Layers className="w-4 h-4" />
            <span>悬浮窗</span>
          </button>
        </div>
      </nav>

      {/* Main Content Area */}
      <main className="flex-1 overflow-hidden relative">
        {tab === "library" && (
          <LibraryPage
            projects={savedProjects}
            loading={loading}
            aiStatus={aiStatus}
            aiProgress={aiProgress}
            aiLastError={aiLastError}
            aiInstallPrompt={aiInstallPrompt}
            aiTranscribeOptions={aiTranscribeOptions}
            onChangeAiTranscribeOptions={setAiTranscribeOptions}
            onInstallAiQuick={() =>
              handleInstallAi({ useChinaMirror: true, enableCuda: false })
            }
            onCancelAiTask={handleCancelAiTask}
            onDismissAiPrompt={() => setAiInstallPrompt(null)}
            onDismissAiError={() => setAiLastError(null)}
            onOpenAiSettings={() => setTab("settings")}
            onImportFile={handleImportFile}
            onLoadDemo={handleLoadDemo}
            onOpenStudio={handleOpenSavedProject}
            onLaunchOverlay={handleLaunchSavedProjectOverlay}
            onToggleFavorite={handleToggleFavorite}
            onDeleteProject={handleDeleteProject}
          />
        )}

        {tab === "studio" && (
          <StudioPage
            analysis={activeAnalysis}
            instruments={instruments}
            sampledIds={sampledIds}
            drumProfiles={drumProfiles}
            onUpdateProject={handleUpdateProject}
            onSplitTrack={async (trackId) => {
              if (!activeAnalysis) return;
              const res = await splitTrack(activeAnalysis.project, trackId);
              setActiveAnalysis(res);
              await refreshSavedProjects();
              showToast("已按主旋律 / 低音 / 和声智能拆轴");
            }}
            onDuplicateTrack={async (trackId) => {
              if (!activeAnalysis) return;
              const res = await duplicateTrack(activeAnalysis.project, trackId);
              setActiveAnalysis(res);
              await refreshSavedProjects();
              showToast(
                "已无损复制轨道，可在右侧检查器改绑任意乐器（含 8 键鼓）"
              );
            }}
            onMergeTracks={async (trackIds) => {
              if (!activeAnalysis) return;
              const res = await mergeTracks(activeAnalysis.project, trackIds);
              setActiveAnalysis(res);
              await refreshSavedProjects();
              showToast("已合并选中轨道");
            }}
            onExportProject={handleExportProject}
            onSaveDrumProfile={handleSaveDrumProfile}
            onOpenOverlay={handleOpenOverlay}
          />
        )}

        {tab === "atlas" && (
          <AtlasPage
            instruments={instruments}
            sampledIds={sampledIds}
            drumProfiles={drumProfiles}
            customSpots={customSpots}
            keys8Labels={settings.keys8}
            onRegisterInstrument={async (profile) => {
              const all = await registerCustomInstrument(profile);
              setInstruments(all);
              showToast(`已新增乐器：${profile.nameZh}`);
            }}
            onAutoSampleInstrument={handleAutoSampleInstrument}
            onSaveDrumProfile={handleSaveDrumProfile}
            onSaveCustomSpots={handleSaveCustomSpots}
          />
        )}

        {tab === "settings" && (
          <SettingsPage
            settings={settings}
            audioDevices={audioDevices}
            aiStatus={aiStatus}
            aiProgress={aiProgress}
            aiLastError={aiLastError}
            aiInstallOptions={aiInstallOptions}
            aiTranscribeOptions={aiTranscribeOptions}
            onChangeAiInstallOptions={setAiInstallOptions}
            onChangeAiTranscribeOptions={setAiTranscribeOptions}
            onInstallAi={() => handleInstallAi()}
            onCancelAiTask={handleCancelAiTask}
            onRefreshAiStatus={async () => {
              const status = await refreshAiStatus();
              if (status) {
                showToast(
                  status.installed
                    ? "离线 AI 环境检测正常，已就绪"
                    : `已刷新状态：${status.message}`
                );
              }
            }}
            onDismissAiError={() => setAiLastError(null)}
            onSaveSettings={handleSaveSettings}
            onCalibrateKey={handleCalibrateKey}
          />
        )}

        {/* Built-in Overlay Preview Drawer (hotkeys disabled whenever standalone Tauri overlay owns them) */}
        {showPreviewOverlay && (
          <div className="fixed bottom-4 right-4 z-50">
            <OverlayView
              analysis={activeAnalysis}
              instruments={instruments}
              settings={settings}
              snapshot={snapshot}
              isStandaloneWindow={false}
              enableGlobalHotkeys={
                !isTauriRuntime() && !standaloneOverlayOpen
              }
              onCloseOverlay={() => {
                setShowPreviewOverlay(false);
                setStandaloneOverlayOpen(false);
                if (isTauriRuntime()) {
                  void setOverlayVisibility(false).catch(() => {});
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

        {/* Toast Notification */}
        {toast && (
          <div className="fixed top-4 right-4 z-50 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3.5 py-2 text-xs shadow-lg">
            {toast}
          </div>
        )}
      </main>
    </div>
  );
};
