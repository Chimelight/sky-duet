import React, { useState } from "react";
import { Compass, Mic, Plus, Volume2 } from "lucide-react";
import {
  DEFAULT_REALM_SPOTS,
  KEY_NAMES,
  type InstrumentProfile,
  type RealmSpot,
} from "../types";
import { auditionEngine } from "../lib/audioEngine";

interface AtlasPageProps {
  instruments: InstrumentProfile[];
  sampledIds: Set<string>;
  onRegisterInstrument: (profile: InstrumentProfile) => Promise<void>;
  onAutoSampleInstrument: (inst: InstrumentProfile) => Promise<void>;
}

export const AtlasPage: React.FC<AtlasPageProps> = ({
  instruments,
  sampledIds,
  onRegisterInstrument,
  onAutoSampleInstrument,
}) => {
  const [selectedKey, setSelectedKey] = useState(0);
  const [customSpots, setCustomSpots] = useState<RealmSpot[]>([]);
  const [newSpotLoc, setNewSpotLoc] = useState("");
  const [newSpotTip, setNewSpotTip] = useState("");
  const [showAddInst, setShowAddInst] = useState(false);
  const [newNameZh, setNewNameZh] = useState("");
  const [newKeyCount, setNewKeyCount] = useState<15 | 8>(15);
  const [newOctave, setNewOctave] = useState(4);
  const [newSustain, setNewSustain] = useState(false);
  const [samplingId, setSamplingId] = useState<string | null>(null);

  const allSpots = [...DEFAULT_REALM_SPOTS, ...customSpots].filter(
    (s) => s.keyIndex === selectedKey
  );

  const handleAddInstrument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newNameZh.trim()) return;
    const id = `custom_${Date.now()}`;
    const minMidiC = newKeyCount === 15 ? (newOctave + 1) * 12 : 0;
    const profile: InstrumentProfile = {
      id,
      nameZh: newNameZh.trim(),
      nameEn: newNameZh.trim(),
      archetype:
        newKeyCount === 8
          ? "unpitched_8key_percussion"
          : newSustain
            ? "melody_15key_sustain"
            : "melody_15key_nonsustain",
      keyCount: newKeyCount,
      baseOctave: newKeyCount === 15 ? newOctave : 0,
      minMidiC,
      maxMidiC: newKeyCount === 15 ? minMidiC + 24 : 0,
      supportsSustain: newKeyCount === 15 ? newSustain : false,
      recommendedRoles: newKeyCount === 8 ? ["percussion"] : ["melody"],
      synthTimbre: newKeyCount === 8 ? "drum_kit" : newSustain ? "bowed_high" : "piano",
      verifiedOnSteam: false,
    };
    await onRegisterInstrument(profile);
    setNewNameZh("");
    setShowAddInst(false);
  };

  return (
    <div className="h-full overflow-y-auto p-6 space-y-6">
      {/* Section 1: Open Instrument Library */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">乐器库与场景 Key 导航</h1>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">
              内置 4 类乐器能力模板；点击任意乐器「一键自动采音」即可将你游戏内真实音色永久入库
            </p>
          </div>
          <button
            onClick={() => setShowAddInst((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3 py-1.5 text-xs font-medium cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            新增季节新乐器
          </button>
        </div>

        {showAddInst && (
          <form
            onSubmit={handleAddInstrument}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 flex flex-wrap items-end gap-3 text-xs"
          >
            <div className="flex-1 min-w-[160px]">
              <label className="block text-[var(--text-muted)] mb-1">乐器名称</label>
              <input
                value={newNameZh}
                onChange={(e) => setNewNameZh(e.target.value)}
                placeholder="例如：二重奏大钢琴 / 新季节竖琴"
                className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
              />
            </div>
            <div>
              <label className="block text-[var(--text-muted)] mb-1">键数</label>
              <select
                value={newKeyCount}
                onChange={(e) => setNewKeyCount(Number(e.target.value) as 15 | 8)}
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
              >
                <option value={15}>15 键旋律</option>
                <option value={8}>8 键打击乐</option>
              </select>
            </div>
            {newKeyCount === 15 && (
              <>
                <div>
                  <label className="block text-[var(--text-muted)] mb-1">起始八度</label>
                  <select
                    value={newOctave}
                    onChange={(e) => setNewOctave(Number(e.target.value))}
                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                  >
                    {[1, 2, 3, 4, 5].map((o) => (
                      <option key={o} value={o}>
                        C{o}–C{o + 2}
                      </option>
                    ))}
                  </select>
                </div>
                <label className="flex items-center gap-1.5 pb-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newSustain}
                    onChange={(e) => setNewSustain(e.target.checked)}
                  />
                  支持长按延音
                </label>
              </>
            )}
            <button
              type="submit"
              className="rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3 py-1.5 font-medium cursor-pointer"
            >
              保存至乐器库
            </button>
          </form>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {instruments.map((inst) => {
            const isSampled = sampledIds.has(inst.id);
            const isSampling = samplingId === inst.id;
            return (
              <div
                key={inst.id}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5 flex flex-col justify-between gap-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-medium text-sm">{inst.nameZh}</div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      {inst.nameEn}
                    </div>
                  </div>
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
                      isSampled
                        ? "bg-emerald-500/15 text-emerald-500"
                        : "bg-[var(--bg-muted)] text-[var(--text-muted)]"
                    }`}
                  >
                    {isSampled ? "已采真实音色" : "内置合成兜底"}
                  </span>
                </div>

                <div className="flex flex-wrap gap-1.5 text-[11px] font-mono-num text-[var(--text-muted)]">
                  <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
                    {inst.keyCount} 键
                  </span>
                  {inst.keyCount === 15 && (
                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
                      C{inst.baseOctave}–C{inst.baseOctave + 2}
                    </span>
                  )}
                  {inst.supportsSustain && (
                    <span className="px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-500">
                      支持延音
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 pt-2 border-t border-[var(--border-subtle)]">
                  <button
                    onClick={() => void auditionEngine.previewKey(inst, 0, 0)}
                    className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2.5 py-1 text-xs hover:bg-[var(--bg-muted)] cursor-pointer"
                  >
                    <Volume2 className="w-3.5 h-3.5" />
                    试听
                  </button>
                  <button
                    disabled={isSampling}
                    onClick={async () => {
                      setSamplingId(inst.id);
                      try {
                        await onAutoSampleInstrument(inst);
                      } finally {
                        setSamplingId(null);
                      }
                    }}
                    className="flex-1 inline-flex items-center justify-center gap-1 rounded border border-[var(--accent-primary)]/40 text-[var(--accent-primary)] px-2.5 py-1 text-xs hover:bg-[var(--accent-primary)]/10 cursor-pointer disabled:opacity-50"
                  >
                    <Mic className="w-3.5 h-3.5" />
                    {isSampling ? "采音中..." : isSampled ? "重新采音" : "一键自动采音"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Section 2: 12-Key Realm Navigator */}
      <section className="space-y-3 pt-4 border-t border-[var(--border-subtle)]">
        <div className="flex items-center gap-2">
          <Compass className="w-4 h-4 text-[var(--accent-primary)]" />
          <h2 className="text-base font-semibold">12 大调场景打卡点导航（原调还原模式）</h2>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {KEY_NAMES.map((k, idx) => (
            <button
              key={k}
              onClick={() => setSelectedKey(idx)}
              className={`px-3 py-1 rounded-md text-xs font-mono-num border cursor-pointer transition ${
                selectedKey === idx
                  ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] border-[var(--accent-primary)] font-medium"
                  : "bg-[var(--bg-card)] border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {k} 大调
            </button>
          ))}
        </div>

        <div className="space-y-2">
          {allSpots.map((spot, i) => (
            <div
              key={`${spot.location}-${i}`}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5 flex items-center justify-between gap-3"
            >
              <div>
                <div className="text-sm font-medium">
                  {spot.location}
                  {spot.isCustom && (
                    <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-500">
                      自藏点位
                    </span>
                  )}
                </div>
                <div className="text-xs text-[var(--text-muted)] mt-0.5">{spot.tip}</div>
              </div>
              <span className="shrink-0 text-xs px-2 py-0.5 rounded bg-[var(--bg-muted)] text-[var(--text-muted)]">
                安静度: {spot.quietness}
              </span>
            </div>
          ))}
        </div>

        {/* Add Custom Quiet Spot */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <input
            value={newSpotLoc}
            onChange={(e) => setNewSpotLoc(e.target.value)}
            placeholder={`添加你的 ${KEY_NAMES[selectedKey]} 大调实测安静打卡点或官方乐谱编号...`}
            className="flex-1 min-w-[220px] rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 text-xs"
          />
          <input
            value={newSpotTip}
            onChange={(e) => setNewSpotTip(e.target.value)}
            placeholder="备注（可选）"
            className="w-48 rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 text-xs"
          />
          <button
            onClick={() => {
              if (!newSpotLoc.trim()) return;
              setCustomSpots((prev) => [
                ...prev,
                {
                  keyIndex: selectedKey,
                  keyName: KEY_NAMES[selectedKey],
                  location: newSpotLoc.trim(),
                  quietness: "高",
                  tip: newSpotTip.trim() || "玩家实测收藏",
                  isCustom: true,
                },
              ]);
              setNewSpotLoc("");
              setNewSpotTip("");
            }}
            className="rounded bg-[var(--bg-muted)] hover:bg-[var(--border-subtle)] px-3 py-1.5 text-xs font-medium cursor-pointer"
          >
            + 收藏点位
          </button>
        </div>
      </section>
    </div>
  );
};
