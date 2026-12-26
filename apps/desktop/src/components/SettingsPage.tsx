import React, { useState } from "react";
import { Keyboard, Mic, Sliders, SunMoon } from "lucide-react";
import {
  KEY_NAMES,
  type AppSettings,
  type AudioDeviceInfo,
  type CalibrationResponse,
  type ThemeMode,
} from "../types";

interface SettingsPageProps {
  settings: AppSettings;
  audioDevices: AudioDeviceInfo[];
  onSaveSettings: (next: AppSettings) => Promise<void>;
  onCalibrateKey: () => Promise<CalibrationResponse>;
}

const PRESETS_15: Record<string, { label: string; keys: string[] }> = {
  standard_right_hand: {
    label: "标准右手区 (Y-P / H-; / N-/)",
    keys: ["Y", "U", "I", "O", "P", "H", "J", "K", "L", ";", "N", "M", ",", ".", "/"],
  },
  compact_left_hand: {
    label: "紧凑左手区 (Q-T / A-G / Z-B)",
    keys: ["Q", "W", "E", "R", "T", "A", "S", "D", "F", "G", "Z", "X", "C", "V", "B"],
  },
  number_row_hybrid: {
    label: "数字混排 (1-5 / Q-T / A-G)",
    keys: ["1", "2", "3", "4", "5", "Q", "W", "E", "R", "T", "A", "S", "D", "F", "G"],
  },
};

export const SettingsPage: React.FC<SettingsPageProps> = ({
  settings,
  audioDevices,
  onSaveSettings,
  onCalibrateKey,
}) => {
  const [rebinding, setRebinding] = useState<{
    grid: "15" | "8";
    idx: number;
  } | null>(null);
  const [calibrating, setCalibrating] = useState(false);
  const [calibMsg, setCalibMsg] = useState<string | null>(null);

  const patchSettings = (fn: (draft: AppSettings) => void) => {
    const draft: AppSettings = JSON.parse(JSON.stringify(settings));
    fn(draft);
    void onSaveSettings(draft);
  };

  const handleKeyCapture = (e: React.KeyboardEvent) => {
    if (!rebinding) return;
    e.preventDefault();
    const key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
    patchSettings((d) => {
      if (rebinding.grid === "15") {
        d.keys15[rebinding.idx] = key;
        d.keybindPresetName = "custom";
      } else {
        d.keys8[rebinding.idx] = key;
      }
    });
    setRebinding(null);
  };

  return (
    <div
      className="h-full overflow-y-auto p-6 space-y-6 outline-none"
      tabIndex={0}
      onKeyDown={handleKeyCapture}
    >
      <div>
        <h1 className="text-xl font-semibold tracking-tight">设置与实机校准</h1>
        <p className="text-xs text-[var(--text-muted)] mt-0.5">
          配置 Steam 物理键位、WASAPI 音频回环与延迟偏移、拟人化演奏参数及界面主题
        </p>
      </div>

      {/* Section 1: Theme & Overlay Appearance */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <SunMoon className="w-4 h-4 text-[var(--accent-primary)]" />
          外观与悬浮窗透明度
        </div>
        <div className="flex flex-wrap items-center justify-between gap-4 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-[var(--text-muted)]">主工作台主题:</span>
            <div className="inline-flex rounded border border-[var(--border-subtle)] p-0.5 bg-[var(--bg-surface)]">
              {(
                [
                  { id: "system", label: "跟随系统" },
                  { id: "light", label: "浅色" },
                  { id: "dark", label: "深色" },
                ] as Array<{ id: ThemeMode; label: string }>
              ).map((t) => (
                <button
                  key={t.id}
                  onClick={() => patchSettings((d) => (d.theme = t.id))}
                  className={`px-2.5 py-1 rounded cursor-pointer ${
                    settings.theme === t.id
                      ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
                      : "text-[var(--text-muted)]"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[var(--text-muted)]">悬浮窗底色不透明度:</span>
            <input
              type="range"
              min={0.45}
              max={0.98}
              step={0.02}
              value={settings.overlayOpacity}
              onChange={(e) =>
                patchSettings((d) => (d.overlayOpacity = Number(e.target.value)))
              }
              className="w-32 accent-[var(--accent-primary)]"
            />
            <span className="font-mono-num w-10">
              {Math.round(settings.overlayOpacity * 100)}%
            </span>
          </div>
        </div>
      </section>

      {/* Section 2: Steam PC 15-Key & 8-Key Binding Matrix */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Keyboard className="w-4 h-4 text-[var(--accent-primary)]" />
            Steam PC 物理键位映射（点击任意格子后按键盘即可重绑）
          </div>
          <select
            value={settings.keybindPresetName}
            onChange={(e) => {
              const preset = PRESETS_15[e.target.value];
              if (!preset) return;
              patchSettings((d) => {
                d.keybindPresetName = e.target.value;
                d.keys15 = [...preset.keys];
              });
            }}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs"
          >
            {Object.entries(PRESETS_15).map(([id, p]) => (
              <option key={id} value={id}>
                {p.label}
              </option>
            ))}
            <option value="custom">自定义键位</option>
          </select>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div>
            <div className="text-xs text-[var(--text-muted)] mb-2">
              15 键旋律乐器网格（3 × 5）
            </div>
            <div className="grid grid-cols-5 gap-1.5">
              {settings.keys15.map((k, idx) => {
                const active = rebinding?.grid === "15" && rebinding.idx === idx;
                return (
                  <button
                    key={idx}
                    onClick={() => setRebinding({ grid: "15", idx })}
                    className={`h-11 rounded border flex flex-col items-center justify-center cursor-pointer transition ${
                      active
                        ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-muted)]"
                    }`}
                  >
                    <span className="text-[10px] text-[var(--text-muted)] font-mono-num">
                      #{idx}
                    </span>
                    <span className="text-xs font-semibold font-mono-num">
                      {active ? "按键..." : k}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <div className="text-xs text-[var(--text-muted)] mb-2">
              8 键打击乐 / 手碟网格（2 × 4）
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {settings.keys8.map((k, idx) => {
                const active = rebinding?.grid === "8" && rebinding.idx === idx;
                return (
                  <button
                    key={idx}
                    onClick={() => setRebinding({ grid: "8", idx })}
                    className={`h-11 rounded border flex flex-col items-center justify-center cursor-pointer transition ${
                      active
                        ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-muted)]"
                    }`}
                  >
                    <span className="text-[10px] text-[var(--text-muted)] font-mono-num">
                      鼓{idx}
                    </span>
                    <span className="text-xs font-semibold font-mono-num">
                      {active ? "按键..." : k}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      {/* Section 3: Audio Loopback, Offset & Humanize */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-4">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Sliders className="w-4 h-4 text-[var(--accent-primary)]" />
          WASAPI 音频回环、延迟偏移与拟人化配置
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          <div className="space-y-1.5">
            <label className="text-[var(--text-muted)] block">系统音频回环设备</label>
            <select
              value={settings.sync.audioDeviceId ?? ""}
              onChange={(e) =>
                patchSettings(
                  (d) => (d.sync.audioDeviceId = e.target.value || undefined)
                )
              }
              className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
            >
              <option value="">默认系统输出设备</option>
              {audioDevices.map((dev) => (
                <option key={dev.id} value={dev.id}>
                  {dev.name} {dev.isDefault ? "(默认)" : ""}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <div className="flex justify-between">
              <span className="text-[var(--text-muted)]">留影音频对拍延迟偏移 (Offset)</span>
              <span className="font-mono-num font-semibold">
                {settings.sync.userOffsetMs > 0 ? "+" : ""}
                {settings.sync.userOffsetMs} ms
              </span>
            </div>
            <input
              type="range"
              min={-200}
              max={200}
              step={5}
              value={settings.sync.userOffsetMs}
              onChange={(e) =>
                patchSettings((d) => (d.sync.userOffsetMs = Number(e.target.value)))
              }
              className="w-full accent-[var(--accent-primary)]"
            />
            <p className="text-[11px] text-[var(--text-muted)]">
              负值代表提前发键以抵消游戏音频与输入缓冲延迟（默认 -35ms）。
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--border-subtle)] text-xs">
          <div className="flex items-center gap-4">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.humanize.enabled}
                onChange={(e) =>
                  patchSettings((d) => (d.humanize.enabled = e.target.checked))
                }
              />
              开启拟人化微抖动（±{settings.humanize.onsetJitterMs}ms 起音 / ±
              {settings.humanize.durationJitterMs}ms 时长）
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.enforceFocusGuard}
                onChange={(e) =>
                  patchSettings((d) => (d.enforceFocusGuard = e.target.checked))
                }
              />
              仅在 {settings.targetProcessName} 前台激活时发键（防误打字）
            </label>
          </div>

          <button
            disabled={calibrating}
            onClick={async () => {
              setCalibrating(true);
              setCalibMsg(null);
              try {
                const res = await onCalibrateKey();
                setCalibMsg(
                  `识别成功：${res.keyName} 大调 · 第 ${res.octave} 八度 (${res.f0Hz} Hz, 置信度 ${(res.confidence * 100).toFixed(1)}%)`
                );
              } catch (err) {
                setCalibMsg(String(err));
              } finally {
                setCalibrating(false);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded border border-[var(--accent-primary)] text-[var(--accent-primary)] px-3 py-1.5 font-medium hover:bg-[var(--accent-primary)]/10 cursor-pointer disabled:opacity-50"
          >
            <Mic className="w-3.5 h-3.5" />
            {calibrating
              ? "听音检测中..."
              : `测试听音校 Key (当前 ${KEY_NAMES[settings.sync.detectedSceneKey]})`}
          </button>
        </div>

        {calibMsg && (
          <div className="rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3 py-2 text-xs font-mono-num">
            {calibMsg}
          </div>
        )}
      </section>

      {/* Section 4: Global Hotkeys Reference */}
      <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-2">
        <div className="text-sm font-medium">全局热键规划</div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
          {[
            { label: "一键听音校 Key", key: settings.hotkeys.calibrateKey },
            { label: "展开 / 收起悬浮窗", key: settings.hotkeys.toggleOverlay },
            { label: "开始 / 暂停 / 待命监听", key: settings.hotkeys.playOrArm },
            { label: "全局紧急停止", key: settings.hotkeys.emergencyStop },
            { label: "上一轴 / 下一轴", key: `${settings.hotkeys.prevTrack} / ${settings.hotkeys.nextTrack}` },
            { label: "切换可视化跟练网格", key: settings.hotkeys.toggleGuide },
          ].map((h) => (
            <div
              key={h.label}
              className="flex items-center justify-between rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
            >
              <span className="text-[var(--text-muted)]">{h.label}</span>
              <kbd className="font-mono-num font-semibold text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-muted)]">
                {h.key}
              </kbd>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
