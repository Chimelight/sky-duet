import React, { useEffect, useMemo, useState } from "react";
import {
  Compass,
  Layers,
  Library,
  Settings as SettingsIcon,
  Sliders,
} from "lucide-react";
import type {
  AppSettings,
  AudioDeviceInfo,
  InstrumentProfile,
  PlaybackSnapshot,
  ProjectAnalysisResponse,
  SkyDuetProject,
} from "./types";
import {
  analyzeProject,
  calibrateSceneKey,
  duplicateTrack,
  emergencyStop,
  getPlaybackSnapshot,
  getSettings,
  importScoreBase64,
  isTauriRuntime,
  listAudioDevices,
  listInstruments,
  listSampledInstruments,
  loadDemoProject,
  mergeTracks,
  registerCustomInstrument,
  runAutoSampler,
  saveSettings,
  setOverlayVisibility,
  splitTrack,
  startPlayback,
  togglePause,
} from "./lib/bridge";
import { auditionEngine } from "./lib/audioEngine";
import { LibraryPage, type LibraryEntry } from "./components/LibraryPage";
import { StudioPage } from "./components/StudioPage";
import { AtlasPage } from "./components/AtlasPage";
import { SettingsPage } from "./components/SettingsPage";
import { OverlayView } from "./components/OverlayView";

type NavTab = "library" | "studio" | "atlas" | "settings";

const FALLBACK_SETTINGS: AppSettings = {
  theme: "system",
  overlayOpacity: 0.86,
  keybindPresetName: "standard_right_hand",
  keys15: ["Y", "U", "I", "O", "P", "H", "J", "K", "L", ";", "N", "M", ",", ".", "/"],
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

export const App: React.FC = () => {
  const isOverlayWindow = useMemo(() => {
    return new URLSearchParams(window.location.search).get("window") === "overlay";
  }, []);

  const [tab, setTab] = useState<NavTab>("library");
  const [instruments, setInstruments] = useState<InstrumentProfile[]>([]);
  const [sampledIds, setSampledIds] = useState<Set<string>>(new Set());
  const [settings, setSettings] = useState<AppSettings>(FALLBACK_SETTINGS);
  const [audioDevices, setAudioDevices] = useState<AudioDeviceInfo[]>([]);
  const [entries, setEntries] = useState<LibraryEntry[]>([]);
  const [activeAnalysis, setActiveAnalysis] =
    useState<ProjectAnalysisResponse | null>(null);
  const [snapshot, setSnapshot] = useState<PlaybackSnapshot>(INITIAL_SNAPSHOT);
  const [showPreviewOverlay, setShowPreviewOverlay] = useState(false);
  const [loading, setLoading] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3500);
  };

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

  // Bootstrap data from Rust Tauri backend
  useEffect(() => {
    if (!isTauriRuntime()) return;
    void (async () => {
      try {
        const [insts, sampled, cfg, devs] = await Promise.all([
          listInstruments(),
          listSampledInstruments(),
          getSettings(),
          listAudioDevices(),
        ]);
        setInstruments(insts);
        setSampledIds(new Set(sampled));
        setSettings(cfg);
        setAudioDevices(devs);
      } catch (e) {
        showToast(`初始化失败: ${String(e)}`);
      }
    })();
  }, []);

  // Poll playback snapshot smoothly while overlay is active
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const id = window.setInterval(() => {
      void getPlaybackSnapshot()
        .then(setSnapshot)
        .catch(() => {});
    }, 120);
    return () => clearInterval(id);
  }, []);

  const upsertLibraryAndOpen = (
    res: ProjectAnalysisResponse,
    openStudio = true
  ) => {
    setActiveAnalysis(res);
    setEntries((prev) => {
      const id = `${res.project.meta.title}_${res.project.meta.durationMs}`;
      const next: LibraryEntry = {
        id,
        title: res.project.meta.title,
        sourceType: res.project.meta.sourceType,
        durationMs: res.project.meta.durationMs,
        trackCount: res.project.tracks.length,
        playMode: res.project.playMode,
        bestKeyName: res.bestKeyName,
        analysis: res,
      };
      const others = prev.filter((x) => x.id !== id);
      return [next, ...others];
    });
    if (openStudio) {
      setTab("studio");
    }
  };

  const handleLoadDemo = async () => {
    if (!isTauriRuntime()) {
      showToast("请在 Tauri 桌面客户端中运行以使用 Rust 核心引擎");
      return;
    }
    setLoading(true);
    try {
      const res = await loadDemoProject();
      upsertLibraryAndOpen(res, true);
      showToast(`已加载演示曲，自动命中 ${res.bestKeyName} 大调与 55s Highlight`);
    } catch (e) {
      showToast(`加载演示曲失败: ${String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  const handleImportFile = async (file: File) => {
    if (!isTauriRuntime()) {
      showToast("请在 Tauri 桌面客户端中导入曲谱");
      return;
    }
    setLoading(true);
    try {
      const b64 = await fileToBase64(file);
      const res = await importScoreBase64(file.name, b64);
      upsertLibraryAndOpen(res, true);
      showToast(`已导入 ${res.project.meta.title}（${res.project.tracks.length} 轨）`);
    } catch (e) {
      showToast(`导入失败: ${String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  const handleUpdateProject = async (next: SkyDuetProject) => {
    const res = await analyzeProject(next);
    upsertLibraryAndOpen(res, false);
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
      void setOverlayVisibility(true).catch(() => {});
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
        onCloseOverlay={() => void setOverlayVisibility(false)}
        onCalibrateKey={handleCalibrateKey}
        onStartTrack={handleStartTrack}
        onTogglePause={async () => {
          await togglePause();
        }}
        onEmergencyStop={emergencyStop}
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
          ] as Array<{ id: NavTab; label: string; Icon: React.FC<{ className?: string }> }>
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
            title="打开游戏内三态悬浮窗预览"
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
            entries={entries}
            loading={loading}
            onImportFile={handleImportFile}
            onLoadDemo={handleLoadDemo}
            onOpenStudio={(entry) => {
              setActiveAnalysis(entry.analysis);
              setTab("studio");
            }}
            onLaunchOverlay={(entry) => {
              setActiveAnalysis(entry.analysis);
              handleOpenOverlay();
            }}
          />
        )}

        {tab === "studio" && (
          <StudioPage
            analysis={activeAnalysis}
            instruments={instruments}
            sampledIds={sampledIds}
            onUpdateProject={handleUpdateProject}
            onSplitTrack={async (trackId) => {
              if (!activeAnalysis) return;
              const res = await splitTrack(activeAnalysis.project, trackId);
              upsertLibraryAndOpen(res, false);
              showToast("已按主旋律 / 低音 / 和声智能拆轴");
            }}
            onDuplicateTrack={async (trackId) => {
              if (!activeAnalysis) return;
              const res = await duplicateTrack(activeAnalysis.project, trackId);
              upsertLibraryAndOpen(res, false);
              showToast("已无损复制轨道，可在右侧检查器改绑任意乐器（含 8 键鼓）");
            }}
            onMergeTracks={async (trackIds) => {
              if (!activeAnalysis) return;
              const res = await mergeTracks(activeAnalysis.project, trackIds);
              upsertLibraryAndOpen(res, false);
              showToast("已合并选中轨道");
            }}
            onOpenOverlay={handleOpenOverlay}
          />
        )}

        {tab === "atlas" && (
          <AtlasPage
            instruments={instruments}
            sampledIds={sampledIds}
            onRegisterInstrument={async (profile) => {
              const all = await registerCustomInstrument(profile);
              setInstruments(all);
              showToast(`已新增乐器：${profile.nameZh}`);
            }}
            onAutoSampleInstrument={handleAutoSampleInstrument}
          />
        )}

        {tab === "settings" && (
          <SettingsPage
            settings={settings}
            audioDevices={audioDevices}
            onSaveSettings={handleSaveSettings}
            onCalibrateKey={handleCalibrateKey}
          />
        )}

        {/* Built-in Overlay Preview Drawer (useful on macOS & single-window testing) */}
        {showPreviewOverlay && (
          <div className="fixed bottom-4 right-4 z-50">
            <OverlayView
              analysis={activeAnalysis}
              instruments={instruments}
              settings={settings}
              snapshot={snapshot}
              isStandaloneWindow={false}
              onCloseOverlay={() => {
                setShowPreviewOverlay(false);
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
