import React, { useMemo, useState } from "react";
import {
  Check,
  Compass,
  Drum,
  Mic,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import {
  DEFAULT_DRUM_PAD_LABELS,
  DEFAULT_REALM_SPOTS,
  DRUM_ROLE_PRESETS,
  KEY_NAMES,
  deriveGmDrumMapFromPadLabels,
  type CustomRealmSpot,
  type DrumInstrumentProfile,
  type InstrumentProfile,
} from "../types";
import { auditionEngine } from "../lib/audioEngine";

type InstrumentFilter = "all" | "15key" | "8key" | "sustain" | "sampled";

interface AtlasPageProps {
  instruments: InstrumentProfile[];
  sampledIds: Set<string>;
  drumProfiles: Record<string, DrumInstrumentProfile>;
  customSpots: CustomRealmSpot[];
  keys8Labels: string[];
  onRegisterInstrument: (profile: InstrumentProfile) => Promise<void>;
  onAutoSampleInstrument: (inst: InstrumentProfile) => Promise<void>;
  onSaveDrumProfile: (profile: DrumInstrumentProfile) => Promise<void>;
  onSaveCustomSpots: (spots: CustomRealmSpot[]) => Promise<void>;
}

const PRESET_ROLE_SET = new Set<string>(DRUM_ROLE_PRESETS);

export const AtlasPage: React.FC<AtlasPageProps> = ({
  instruments,
  sampledIds,
  drumProfiles,
  customSpots,
  keys8Labels,
  onRegisterInstrument,
  onAutoSampleInstrument,
  onSaveDrumProfile,
  onSaveCustomSpots,
}) => {
  const [instFilter, setInstFilter] = useState<InstrumentFilter>("all");
  const [instQuery, setInstQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState(0);
  const [newSpotLoc, setNewSpotLoc] = useState("");
  const [newSpotQuietness, setNewSpotQuietness] = useState("高");
  const [newSpotTip, setNewSpotTip] = useState("");
  const [showAddInst, setShowAddInst] = useState(false);
  const [newNameZh, setNewNameZh] = useState("");
  const [newKeyCount, setNewKeyCount] = useState<15 | 8>(15);
  const [newOctave, setNewOctave] = useState(4);
  const [newSustain, setNewSustain] = useState(false);
  const [samplingId, setSamplingId] = useState<string | null>(null);

  // 8-Key Drum Auditory Calibration Wizard state
  const [calibratingDrum, setCalibratingDrum] =
    useState<InstrumentProfile | null>(null);
  const [wizardPadLabels, setWizardPadLabels] = useState<string[]>([
    ...DEFAULT_DRUM_PAD_LABELS,
  ]);
  const [wizardPreviewingIdx, setWizardPreviewingIdx] = useState<number | null>(
    null
  );
  const [savingWizard, setSavingWizard] = useState(false);

  const filterCounts = useMemo(
    () => ({
      all: instruments.length,
      "15key": instruments.filter((i) => i.keyCount === 15).length,
      "8key": instruments.filter((i) => i.keyCount === 8).length,
      sustain: instruments.filter((i) => i.supportsSustain).length,
      sampled: instruments.filter((i) => sampledIds.has(i.id)).length,
    }),
    [instruments, sampledIds]
  );

  const filteredInstruments = useMemo(() => {
    const q = instQuery.trim().toLowerCase();
    return instruments.filter((inst) => {
      if (instFilter === "15key" && inst.keyCount !== 15) return false;
      if (instFilter === "8key" && inst.keyCount !== 8) return false;
      if (instFilter === "sustain" && !inst.supportsSustain) return false;
      if (instFilter === "sampled" && !sampledIds.has(inst.id)) return false;
      if (q) {
        const hay =
          `${inst.nameZh} ${inst.nameEn} ${inst.id} ${inst.recommendedRoles.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [instruments, instFilter, instQuery, sampledIds]);

  const openDrumWizard = (inst: InstrumentProfile) => {
    const existing = drumProfiles[inst.id];
    setWizardPadLabels(
      existing ? [...existing.padLabels] : [...DEFAULT_DRUM_PAD_LABELS]
    );
    setCalibratingDrum(inst);
  };

  const derivedWizardMap = useMemo(
    () => deriveGmDrumMapFromPadLabels(wizardPadLabels),
    [wizardPadLabels]
  );

  const handleSaveWizard = async () => {
    if (!calibratingDrum) return;
    setSavingWizard(true);
    try {
      const normalized = wizardPadLabels.map(
        (lbl, idx) => lbl.trim() || DEFAULT_DRUM_PAD_LABELS[idx]
      ) as [string, string, string, string, string, string, string, string];
      const gmDrumMap = deriveGmDrumMapFromPadLabels(normalized);
      await onSaveDrumProfile({
        instrumentId: calibratingDrum.id,
        padLabels: normalized,
        gmDrumMap,
      });
      setCalibratingDrum(null);
    } finally {
      setSavingWizard(false);
    }
  };

  const builtInSpots = DEFAULT_REALM_SPOTS.filter(
    (s) => s.keyIndex === selectedKey
  );
  const userSpotsForKey = customSpots.filter((s) => s.keyIndex === selectedKey);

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
      synthTimbre:
        newKeyCount === 8 ? "drum_kit" : newSustain ? "bowed_high" : "piano",
      verifiedOnSteam: false,
    };
    await onRegisterInstrument(profile);
    setNewNameZh("");
    setShowAddInst(false);
  };

  const handleAddCustomSpot = async () => {
    if (!newSpotLoc.trim()) return;
    const nextSpot: CustomRealmSpot = {
      id: `spot_${Date.now()}`,
      keyIndex: selectedKey,
      keyName: KEY_NAMES[selectedKey],
      location: newSpotLoc.trim(),
      quietness: newSpotQuietness,
      tip: newSpotTip.trim() || "玩家实测收藏",
      isCustom: true,
    };
    await onSaveCustomSpots([...customSpots, nextSpot]);
    setNewSpotLoc("");
    setNewSpotTip("");
  };

  const handleDeleteCustomSpot = async (spotId: string) => {
    await onSaveCustomSpots(customSpots.filter((s) => s.id !== spotId));
  };

  return (
    <div className="h-full overflow-y-auto p-6 space-y-6">
      {/* Section 1: Open Instrument Library */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">
              乐器库与场景 Key 导航
            </h1>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">
              内置 {instruments.length}{" "}
              款乐器基线；支持分类筛选、一键自动采音及 8 键鼓逐键听感标定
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

        {/* Category Filter Pills & Search */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: "all", label: `全部 (${filterCounts.all})` },
                { id: "15key", label: `15 键 (${filterCounts["15key"]})` },
                { id: "8key", label: `8 键 (${filterCounts["8key"]})` },
                { id: "sustain", label: `支持延音 (${filterCounts.sustain})` },
                {
                  id: "sampled",
                  label: `已采真实音色 (${filterCounts.sampled})`,
                },
              ] as Array<{ id: InstrumentFilter; label: string }>
            ).map((pill) => (
              <button
                key={pill.id}
                onClick={() => setInstFilter(pill.id)}
                className={`px-3 py-1 rounded-full text-xs border transition cursor-pointer ${
                  instFilter === pill.id
                    ? "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] border-[var(--accent-primary)] font-medium"
                    : "bg-[var(--bg-card)] border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {pill.label}
              </button>
            ))}
          </div>

          <div className="relative min-w-[200px] max-w-xs flex-1">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={instQuery}
              onChange={(e) => setInstQuery(e.target.value)}
              placeholder="搜索乐器中英文名..."
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] pl-8 pr-3 py-1.5 text-xs outline-none focus:border-[var(--accent-primary)]"
            />
          </div>
        </div>

        {showAddInst && (
          <form
            onSubmit={handleAddInstrument}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 flex flex-wrap items-end gap-3 text-xs"
          >
            <div className="flex-1 min-w-[160px]">
              <label className="block text-[var(--text-muted)] mb-1">
                乐器名称
              </label>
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
                onChange={(e) =>
                  setNewKeyCount(Number(e.target.value) as 15 | 8)
                }
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
              >
                <option value={15}>15 键旋律</option>
                <option value={8}>8 键打击乐</option>
              </select>
            </div>
            {newKeyCount === 15 && (
              <>
                <div>
                  <label className="block text-[var(--text-muted)] mb-1">
                    起始八度
                  </label>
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

        {filteredInstruments.length === 0 ? (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-8 text-center text-xs text-[var(--text-muted)]">
            没有找到匹配的乐器，请切换筛选条件或清空搜索关键词。
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {filteredInstruments.map((inst) => {
              const isSampled = sampledIds.has(inst.id);
              const isSampling = samplingId === inst.id;
              const isUnpitchedDrum =
                inst.archetype === "unpitched_8key_percussion";
              const hasDrumProfile = Boolean(drumProfiles[inst.id]);

              return (
                <div
                  key={inst.id}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5 flex flex-col justify-between gap-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-medium text-sm truncate">
                        {inst.nameZh}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)] truncate">
                        {inst.nameEn}
                      </div>
                    </div>
                    <span
                      className={`shrink-0 text-[10px] px-2 py-0.5 rounded-full font-medium ${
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
                    {isUnpitchedDrum && hasDrumProfile && (
                      <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                        已标定 8 键
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 pt-2 border-t border-[var(--border-subtle)]">
                    <button
                      onClick={() => void auditionEngine.previewKey(inst, 0, 0)}
                      className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-xs hover:bg-[var(--bg-muted)] cursor-pointer"
                    >
                      <Volume2 className="w-3.5 h-3.5" />
                      试听
                    </button>

                    {isUnpitchedDrum && (
                      <button
                        onClick={() => openDrumWizard(inst)}
                        className="inline-flex items-center gap-1 rounded border border-emerald-500/40 text-emerald-600 dark:text-emerald-400 px-2 py-1 text-xs hover:bg-emerald-500/10 cursor-pointer"
                        title="逐键试听并标定 0..7 键鼓件角色"
                      >
                        <Drum className="w-3.5 h-3.5" />
                        标定 8 键
                      </button>
                    )}

                    <button
                      disabled={isSampling}
                      onClick={async () => {
                        setSamplingId(inst.id);
                        try {
                          await onAutoSampleInstrument(inst);
                          if (isUnpitchedDrum) {
                            openDrumWizard(inst);
                          }
                        } finally {
                          setSamplingId(null);
                        }
                      }}
                      className="flex-1 inline-flex items-center justify-center gap-1 rounded border border-[var(--accent-primary)]/40 text-[var(--accent-primary)] px-2 py-1 text-xs hover:bg-[var(--accent-primary)]/10 cursor-pointer disabled:opacity-50"
                    >
                      <Mic className="w-3.5 h-3.5" />
                      {isSampling
                        ? "采音中..."
                        : isSampled
                          ? "重新采音"
                          : "一键自动采音"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 2: 12-Key Realm Navigator */}
      <section className="space-y-3 pt-4 border-t border-[var(--border-subtle)]">
        <div className="flex items-center gap-2">
          <Compass className="w-4 h-4 text-[var(--accent-primary)]" />
          <h2 className="text-base font-semibold">
            12 大调场景打卡点导航（原调还原模式）
          </h2>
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
          {builtInSpots.map((spot, i) => (
            <div
              key={`builtin-${spot.location}-${i}`}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5 flex items-center justify-between gap-3"
            >
              <div>
                <div className="text-sm font-medium">{spot.location}</div>
                <div className="text-xs text-[var(--text-muted)] mt-0.5">
                  {spot.tip}
                </div>
              </div>
              <span className="shrink-0 text-xs px-2 py-0.5 rounded bg-[var(--bg-muted)] text-[var(--text-muted)]">
                安静度: {spot.quietness}
              </span>
            </div>
          ))}

          {userSpotsForKey.map((spot) => (
            <div
              key={spot.id}
              className="rounded-lg border border-emerald-500/30 bg-[var(--bg-card)] p-3.5 flex items-center justify-between gap-3"
            >
              <div>
                <div className="text-sm font-medium">
                  {spot.location}
                  <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-500">
                    自藏点位
                  </span>
                </div>
                <div className="text-xs text-[var(--text-muted)] mt-0.5">
                  {spot.tip}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-xs px-2 py-0.5 rounded bg-[var(--bg-muted)] text-[var(--text-muted)]">
                  安静度: {spot.quietness}
                </span>
                <button
                  onClick={() => void handleDeleteCustomSpot(spot.id)}
                  className="p-1.5 rounded border border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-red-500 hover:border-red-500/40 transition cursor-pointer"
                  title="删除自定义点位"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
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
          <select
            value={newSpotQuietness}
            onChange={(e) => setNewSpotQuietness(e.target.value)}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs"
            title="安静度"
          >
            {["高", "中高", "中", "低"].map((q) => (
              <option key={q} value={q}>
                安静度: {q}
              </option>
            ))}
          </select>
          <input
            value={newSpotTip}
            onChange={(e) => setNewSpotTip(e.target.value)}
            placeholder="备注（可选）"
            className="w-44 rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 text-xs"
          />
          <button
            onClick={() => void handleAddCustomSpot()}
            className="rounded bg-[var(--bg-muted)] hover:bg-[var(--border-subtle)] px-3 py-1.5 text-xs font-medium cursor-pointer"
          >
            + 收藏点位
          </button>
        </div>
      </section>

      {/* 8-Key Drum Auditory Calibration Wizard Modal */}
      {calibratingDrum && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-2xl rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2">
                <Drum className="w-4 h-4 text-[var(--accent-primary)]" />
                <div>
                  <h3 className="text-sm font-semibold">
                    8 键鼓听感标定向导 · {calibratingDrum.nameZh}
                  </h3>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    逐键试听真实采音并指定鼓件角色，保存后自动生成专属 GM 鼓件映射并联动编配台
                  </p>
                </div>
              </div>
              <button
                onClick={() => setCalibratingDrum(null)}
                className="p-1.5 rounded hover:bg-[var(--bg-muted)] text-[var(--text-muted)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {wizardPadLabels.map((label, idx) => {
                  const isPreset = PRESET_ROLE_SET.has(label);
                  const selectVal = isPreset ? label : "__custom__";
                  const isPreviewing = wizardPreviewingIdx === idx;
                  return (
                    <div
                      key={idx}
                      className={`rounded-lg border p-3 space-y-2 transition ${
                        isPreviewing
                          ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]/10"
                          : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                      }`}
                    >
                      <div className="flex items-center justify-between text-xs font-mono-num">
                        <span className="font-semibold">键 #{idx}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-muted)] text-[var(--text-muted)]">
                          {keys8Labels[idx] ?? `K${idx}`}
                        </span>
                      </div>

                      <button
                        onClick={async () => {
                          setWizardPreviewingIdx(idx);
                          try {
                            await auditionEngine.previewKey(
                              calibratingDrum,
                              idx,
                              0
                            );
                          } finally {
                            window.setTimeout(
                              () =>
                                setWizardPreviewingIdx((cur) =>
                                  cur === idx ? null : cur
                                ),
                              280
                            );
                          }
                        }}
                        className="w-full inline-flex items-center justify-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] hover:bg-[var(--bg-muted)] py-1 text-xs font-medium cursor-pointer"
                      >
                        <Volume2 className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                        试听该键
                      </button>

                      <select
                        value={selectVal}
                        onChange={(e) => {
                          const v = e.target.value;
                          setWizardPadLabels((prev) => {
                            const next = [...prev];
                            next[idx] = v === "__custom__" ? "" : v;
                            return next;
                          });
                        }}
                        className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-xs"
                      >
                        {DRUM_ROLE_PRESETS.map((role) => (
                          <option key={role} value={role}>
                            {role}
                          </option>
                        ))}
                        <option value="__custom__">自定义...</option>
                      </select>

                      {selectVal === "__custom__" && (
                        <input
                          value={label}
                          onChange={(e) => {
                            const v = e.target.value;
                            setWizardPadLabels((prev) => {
                              const next = [...prev];
                              next[idx] = v;
                              return next;
                            });
                          }}
                          placeholder="输入自定义听感名"
                          className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-xs outline-none focus:border-[var(--accent-primary)]"
                        />
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Live Auto-Derived GM Drum Map Preview */}
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-[11px] text-[var(--text-muted)]">
                <div className="font-medium text-[var(--text-primary)] mb-1">
                  自动推导 GM 鼓件映射预览
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono-num">
                  <span>底鼓(36)→键{derivedWizardMap[36]}</span>
                  <span>军鼓(38)→键{derivedWizardMap[38]}</span>
                  <span>鼓边(37)→键{derivedWizardMap[37]}</span>
                  <span>低通(41)→键{derivedWizardMap[41]}</span>
                  <span>闭镲(42)→键{derivedWizardMap[42]}</span>
                  <span>开镲(46)→键{derivedWizardMap[46]}</span>
                  <span>中通(45)→键{derivedWizardMap[45]}</span>
                  <span>高通(48)→键{derivedWizardMap[48]}</span>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/50">
              <button
                onClick={() => setWizardPadLabels([...DEFAULT_DRUM_PAD_LABELS])}
                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                恢复默认标签
              </button>

              <div className="flex items-center gap-2">
                <button
                  onClick={() => setCalibratingDrum(null)}
                  className="rounded border border-[var(--border-subtle)] px-3 py-1.5 text-xs hover:bg-[var(--bg-muted)] cursor-pointer"
                >
                  取消
                </button>
                <button
                  disabled={savingWizard}
                  onClick={() => void handleSaveWizard()}
                  className="inline-flex items-center gap-1.5 rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3.5 py-1.5 text-xs font-medium hover:opacity-90 cursor-pointer disabled:opacity-50"
                >
                  <Check className="w-3.5 h-3.5" />
                  {savingWizard ? "保存中..." : "保存并生成 GM 鼓件映射"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
