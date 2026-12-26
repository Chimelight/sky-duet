import React, { useMemo, useRef, useState } from "react";
import {
  Check,
  Compass,
  Drum,
  ImagePlus,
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
  type QuietnessLevel,
  type SamplerProgressEvent,
} from "../types";
import { auditionEngine } from "../lib/auditionEngine";
import { useI18n, type TranslationKey } from "../lib/i18n";
import { InstrumentIcon } from "./InstrumentIcon";

type InstrumentFilter = "all" | "15key" | "8key" | "sustain" | "sampled";

interface AtlasPageProps {
  instruments: InstrumentProfile[];
  customInstrumentIcons: Record<string, string>;
  sampledIds: Set<string>;
  drumProfiles: Record<string, DrumInstrumentProfile>;
  customSpots: CustomRealmSpot[];
  keys8Labels: string[];
  samplerProgress?: SamplerProgressEvent | null;
  onRegisterInstrument: (profile: InstrumentProfile) => Promise<void>;
  onToggleInstrumentSustain: (
    inst: InstrumentProfile,
    nextSustain: boolean
  ) => Promise<void>;
  onUploadInstrumentIcon: (
    instrumentId: string,
    file: File,
    displayName?: string
  ) => Promise<boolean>;
  onResetInstrumentIcon: (
    instrumentId: string,
    displayName?: string
  ) => Promise<void>;
  onAutoSampleInstrument: (inst: InstrumentProfile) => Promise<void>;
  onSaveDrumProfile: (profile: DrumInstrumentProfile) => Promise<void>;
  onSaveCustomSpots: (spots: CustomRealmSpot[]) => Promise<void>;
}

const PRESET_ROLE_SET = new Set<string>(DRUM_ROLE_PRESETS);

const QUIETNESS_OPTIONS: QuietnessLevel[] = [
  "high",
  "medium_high",
  "medium",
  "low",
];

const GM_PREVIEW_ITEMS: Array<{ gm: number; roleKey: TranslationKey }> = [
  { gm: 36, roleKey: "drum.role.kick" },
  { gm: 38, roleKey: "drum.role.snare" },
  { gm: 37, roleKey: "drum.role.rim" },
  { gm: 41, roleKey: "drum.role.lowTom" },
  { gm: 42, roleKey: "drum.role.closedHat" },
  { gm: 46, roleKey: "drum.role.openHat" },
  { gm: 45, roleKey: "drum.role.midTom" },
  { gm: 48, roleKey: "drum.role.highTom" },
];

export const AtlasPage: React.FC<AtlasPageProps> = ({
  instruments,
  customInstrumentIcons,
  sampledIds,
  drumProfiles,
  customSpots,
  keys8Labels,
  samplerProgress,
  onRegisterInstrument,
  onToggleInstrumentSustain,
  onUploadInstrumentIcon,
  onResetInstrumentIcon,
  onAutoSampleInstrument,
  onSaveDrumProfile,
  onSaveCustomSpots,
}) => {
  const { lang, t, instrumentName, drumPadLabel, quietnessLabel } = useI18n();
  const [instFilter, setInstFilter] = useState<InstrumentFilter>("all");
  const [instQuery, setInstQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState(0);
  const [newSpotLoc, setNewSpotLoc] = useState("");
  const [newSpotQuietness, setNewSpotQuietness] =
    useState<QuietnessLevel>("high");
  const [newSpotTip, setNewSpotTip] = useState("");
  const [showAddInst, setShowAddInst] = useState(false);
  const [newName, setNewName] = useState("");
  const [newKeyCount, setNewKeyCount] = useState<15 | 8>(15);
  const [newOctave, setNewOctave] = useState(4);
  const [newSustain, setNewSustain] = useState(false);
  const [newIconFile, setNewIconFile] = useState<File | null>(null);
  const [newIconPreviewUrl, setNewIconPreviewUrl] = useState<string | null>(
    null
  );
  const [samplingId, setSamplingId] = useState<string | null>(null);
  const [togglingSustainId, setTogglingSustainId] = useState<string | null>(
    null
  );
  const [uploadingIconId, setUploadingIconId] = useState<string | null>(null);

  const cardIconInputRef = useRef<HTMLInputElement | null>(null);
  const formIconInputRef = useRef<HTMLInputElement | null>(null);
  const iconTargetRef = useRef<{ id: string; name: string } | null>(null);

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

  const draftPreviewProfile = useMemo(
    () => ({
      id: "draft_preview",
      nameZh: newName.trim(),
      nameEn: newName.trim(),
      archetype:
        newKeyCount === 8
          ? ("unpitched_8key_percussion" as const)
          : newSustain
            ? ("melody_15key_sustain" as const)
            : ("melody_15key_nonsustain" as const),
      synthTimbre:
        newKeyCount === 8 ? "drum_kit" : newSustain ? "bowed_high" : "piano",
      iconAsset: null,
    }),
    [newName, newKeyCount, newSustain]
  );

  const triggerCardIconPicker = (inst: InstrumentProfile) => {
    iconTargetRef.current = { id: inst.id, name: instrumentName(inst) };
    if (cardIconInputRef.current) {
      cardIconInputRef.current.value = "";
      cardIconInputRef.current.click();
    }
  };

  const handleCardIconFileChange = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    const target = iconTargetRef.current;
    iconTargetRef.current = null;
    if (!file || !target) return;
    setUploadingIconId(target.id);
    try {
      await onUploadInstrumentIcon(target.id, file, target.name);
    } finally {
      setUploadingIconId(null);
    }
  };

  const handleFormIconFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setNewIconFile(file);
    const reader = new FileReader();
    reader.onload = () => {
      setNewIconPreviewUrl(String(reader.result ?? ""));
    };
    reader.readAsDataURL(file);
  };

  const handleAddInstrument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    const id = `custom_${Date.now()}`;
    const minMidiC = newKeyCount === 15 ? (newOctave + 1) * 12 : 0;
    const profile: InstrumentProfile = {
      id,
      nameZh: newName.trim(),
      nameEn: newName.trim(),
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
    if (newIconFile) {
      await onUploadInstrumentIcon(id, newIconFile, instrumentName(profile));
    }
    setNewName("");
    setNewIconFile(null);
    setNewIconPreviewUrl(null);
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
      tip: newSpotTip.trim() || t("atlas.realm.defaultCustomTip"),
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
              {t("atlas.title")}
            </h1>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">
              {t("atlas.subtitle", { count: instruments.length })}
            </p>
          </div>
          <button
            onClick={() => setShowAddInst((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3 py-1.5 text-xs font-medium cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            {t("atlas.addInstrument")}
          </button>
        </div>

        {/* Category Filter Pills & Search */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                {
                  id: "all",
                  label: t("atlas.filter.all", { count: filterCounts.all }),
                },
                {
                  id: "15key",
                  label: t("atlas.filter.key15", {
                    count: filterCounts["15key"],
                  }),
                },
                {
                  id: "8key",
                  label: t("atlas.filter.key8", {
                    count: filterCounts["8key"],
                  }),
                },
                {
                  id: "sustain",
                  label: t("atlas.filter.sustain", {
                    count: filterCounts.sustain,
                  }),
                },
                {
                  id: "sampled",
                  label: t("atlas.filter.sampled", {
                    count: filterCounts.sampled,
                  }),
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
              placeholder={t("atlas.searchPlaceholder")}
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] pl-8 pr-3 py-1.5 text-xs outline-none focus:border-[var(--accent-primary)]"
            />
          </div>
        </div>

        <input
          ref={cardIconInputRef}
          type="file"
          accept=".png,.webp,.jpg,.jpeg,.svg"
          onChange={(e) => void handleCardIconFileChange(e)}
          className="hidden"
        />

        {showAddInst && (
          <form
            onSubmit={handleAddInstrument}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-3 text-xs"
          >
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex-1 min-w-[160px]">
                <label className="block text-[var(--text-muted)] mb-1">
                  {t("atlas.form.nameLabel")}
                </label>
                <input
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder={t("atlas.form.namePlaceholder")}
                  className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
              <div>
                <label className="block text-[var(--text-muted)] mb-1">
                  {t("atlas.form.keyCountLabel")}
                </label>
                <select
                  value={newKeyCount}
                  onChange={(e) =>
                    setNewKeyCount(Number(e.target.value) as 15 | 8)
                  }
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                >
                  <option value={15}>{t("atlas.form.key15Option")}</option>
                  <option value={8}>{t("atlas.form.key8Option")}</option>
                </select>
              </div>
              {newKeyCount === 15 && (
                <>
                  <div>
                    <label className="block text-[var(--text-muted)] mb-1">
                      {t("atlas.form.baseOctaveLabel")}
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
                    {t("atlas.form.sustainCheckbox")}
                  </label>
                </>
              )}
              <button
                type="submit"
                className="rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3 py-1.5 font-medium cursor-pointer"
              >
                {t("atlas.form.submit")}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-2.5 border-t border-[var(--border-subtle)]">
              <InstrumentIcon
                instrument={draftPreviewProfile}
                customIconUrl={newIconPreviewUrl}
                size="lg"
              />
              <div className="space-y-1 flex-1 min-w-[200px]">
                <div className="font-medium text-[var(--text-primary)]">
                  {t("atlas.form.iconLabel")}
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  {newIconFile ? newIconFile.name : t("atlas.form.iconHint")}
                </div>
              </div>
              <input
                ref={formIconInputRef}
                type="file"
                accept=".png,.webp,.jpg,.jpeg,.svg"
                onChange={handleFormIconFileChange}
                className="hidden"
              />
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => formIconInputRef.current?.click()}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer"
                >
                  <ImagePlus className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                  {t("atlas.form.chooseIconBtn")}
                </button>
                {newIconFile && (
                  <button
                    type="button"
                    onClick={() => {
                      setNewIconFile(null);
                      setNewIconPreviewUrl(null);
                    }}
                    className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1.5 text-[var(--text-muted)] hover:text-red-500 hover:border-red-500/40 transition cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                    {t("atlas.form.clearIconBtn")}
                  </button>
                )}
              </div>
            </div>
          </form>
        )}

        {filteredInstruments.length === 0 ? (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-8 text-center text-xs text-[var(--text-muted)]">
            {t("atlas.empty")}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {filteredInstruments.map((inst) => {
              const isSampled = sampledIds.has(inst.id);
              const cardSamplerProgress =
                samplerProgress && samplerProgress.instrumentId === inst.id
                  ? samplerProgress
                  : null;
              const isSampling =
                samplingId === inst.id || Boolean(cardSamplerProgress);
              const isTogglingSustain = togglingSustainId === inst.id;
              const isUploadingIcon = uploadingIconId === inst.id;
              const customIconUrl = customInstrumentIcons[inst.id];
              const hasCustomIcon = Boolean(customIconUrl);
              const isUnpitchedDrum =
                inst.archetype === "unpitched_8key_percussion";
              const hasDrumProfile = Boolean(drumProfiles[inst.id]);
              const primaryName = instrumentName(inst);
              const secondaryName =
                lang === "zh-CN" ? inst.nameEn : inst.nameZh;

              return (
                <div
                  key={inst.id}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5 flex flex-col justify-between gap-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <InstrumentIcon
                        instrument={inst}
                        customIconUrl={customIconUrl}
                        size="lg"
                      />
                      <div className="min-w-0 pt-0.5">
                        <div className="font-medium text-sm truncate">
                          {primaryName}
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)] truncate">
                          {secondaryName}
                        </div>
                      </div>
                    </div>
                    <span
                      className={`shrink-0 text-[10px] px-2 py-0.5 rounded-full font-medium ${
                        isSampled
                          ? "bg-emerald-500/15 text-emerald-500"
                          : "bg-[var(--bg-muted)] text-[var(--text-muted)]"
                      }`}
                    >
                      {isSampled
                        ? t("atlas.card.sampled")
                        : t("atlas.card.synthFallback")}
                    </span>
                  </div>

                  <div className="flex flex-wrap gap-1.5 text-[11px] font-mono-num text-[var(--text-muted)]">
                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
                      {t("common.keyCount", { count: inst.keyCount })}
                    </span>
                    {inst.keyCount === 15 && (
                      <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
                        C{inst.baseOctave}–C{inst.baseOctave + 2}
                      </span>
                    )}
                    {inst.keyCount === 15 && (
                      <button
                        type="button"
                        disabled={isTogglingSustain}
                        onClick={async () => {
                          setTogglingSustainId(inst.id);
                          try {
                            await onToggleInstrumentSustain(
                              inst,
                              !inst.supportsSustain
                            );
                          } finally {
                            setTogglingSustainId(null);
                          }
                        }}
                        title={t("atlas.card.toggleSustainTooltip")}
                        className={`px-1.5 py-0.5 rounded border transition cursor-pointer disabled:opacity-50 ${
                          inst.supportsSustain
                            ? "bg-blue-500/12 border-blue-500/35 text-blue-600 dark:text-blue-400 hover:bg-blue-500/20"
                            : "bg-[var(--bg-surface)] border-dashed border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--accent-primary)]/40"
                        }`}
                      >
                        {inst.supportsSustain
                          ? t("atlas.card.sustainTag")
                          : t("atlas.card.noSustainTag")}
                      </button>
                    )}
                    {isUnpitchedDrum && hasDrumProfile && (
                      <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                        {t("atlas.card.drumCalibratedTag")}
                      </span>
                    )}
                    {hasCustomIcon && (
                      <span className="px-1.5 py-0.5 rounded bg-violet-500/10 text-violet-600 dark:text-violet-400">
                        {t("atlas.card.customIconBadge")}
                      </span>
                    )}
                  </div>

                  {cardSamplerProgress && (
                    <div className="rounded-md border border-[var(--accent-primary)]/30 bg-[var(--accent-primary)]/8 px-2.5 py-1.5 space-y-1 text-[11px]">
                      <div className="flex items-center justify-between gap-2 text-[var(--accent-primary)] font-medium">
                        <span className="truncate">
                          {t("atlas.card.samplingProgress", {
                            current: cardSamplerProgress.currentKey,
                            total: cardSamplerProgress.totalKeys,
                          })}
                        </span>
                        {cardSamplerProgress.totalKeys > 0 && (
                          <span className="font-mono-num shrink-0">
                            {Math.min(
                              100,
                              Math.round(
                                (cardSamplerProgress.currentKey /
                                  cardSamplerProgress.totalKeys) *
                                  100
                              )
                            )}
                            %
                          </span>
                        )}
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-[var(--bg-muted)] overflow-hidden">
                        <div
                          className="h-full rounded-full bg-[var(--accent-primary)] transition-all duration-200"
                          style={{
                            width: `${
                              cardSamplerProgress.totalKeys > 0
                                ? Math.min(
                                    100,
                                    Math.round(
                                      (cardSamplerProgress.currentKey /
                                        cardSamplerProgress.totalKeys) *
                                        100
                                    )
                                  )
                                : 0
                            }%`,
                          }}
                        />
                      </div>
                    </div>
                  )}

                  <div className="space-y-1.5 pt-2 border-t border-[var(--border-subtle)]">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void auditionEngine.previewKey(inst, 0, 0)}
                        className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-xs hover:bg-[var(--bg-muted)] cursor-pointer"
                      >
                        <Volume2 className="w-3.5 h-3.5" />
                        {t("atlas.card.preview")}
                      </button>

                      {isUnpitchedDrum && (
                        <button
                          type="button"
                          onClick={() => openDrumWizard(inst)}
                          className="inline-flex items-center gap-1 rounded border border-emerald-500/40 text-emerald-600 dark:text-emerald-400 px-2 py-1 text-xs hover:bg-emerald-500/10 cursor-pointer"
                          title={t("atlas.card.calibrateDrumTooltip")}
                        >
                          <Drum className="w-3.5 h-3.5" />
                          {t("atlas.card.calibrateDrum")}
                        </button>
                      )}

                      <button
                        type="button"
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
                        {cardSamplerProgress
                          ? t("atlas.card.samplingProgress", {
                              current: cardSamplerProgress.currentKey,
                              total: cardSamplerProgress.totalKeys,
                            })
                          : isSampling
                            ? t("atlas.card.sampling")
                            : isSampled
                              ? t("atlas.card.resample")
                              : t("atlas.card.autoSample")}
                      </button>
                    </div>

                    <div className="flex items-center justify-end gap-1.5 text-[11px]">
                      <button
                        type="button"
                        disabled={isUploadingIcon}
                        onClick={() => triggerCardIconPicker(inst)}
                        className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                        title={t("atlas.card.changeIconTooltip")}
                      >
                        <ImagePlus className="w-3 h-3" />
                        {t("atlas.card.changeIcon")}
                      </button>
                      {hasCustomIcon && (
                        <button
                          type="button"
                          onClick={() =>
                            void onResetInstrumentIcon(inst.id, primaryName)
                          }
                          className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-muted)] hover:text-amber-600 dark:hover:text-amber-400 hover:bg-[var(--bg-muted)] transition cursor-pointer"
                          title={t("atlas.card.resetIconTooltip")}
                        >
                          <RotateCcw className="w-3 h-3" />
                          {t("atlas.card.resetIcon")}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11px] text-[var(--text-muted)]">
          {t("atlas.attribution")}
        </div>
      </section>

      {/* Section 2: 12-Key Realm Navigator */}
      <section className="space-y-3 pt-4 border-t border-[var(--border-subtle)]">
        <div className="flex items-center gap-2">
          <Compass className="w-4 h-4 text-[var(--accent-primary)]" />
          <h2 className="text-base font-semibold">{t("atlas.realm.title")}</h2>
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
              {t("common.majorKey", { key: k })}
            </button>
          ))}
        </div>

        <div className="space-y-2">
          {builtInSpots.map((spot, i) => (
            <div
              key={`builtin-${spot.keyIndex}-${i}`}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5 flex items-center justify-between gap-3"
            >
              <div>
                <div className="text-sm font-medium">
                  {lang === "zh-CN" ? spot.locationZh : spot.locationEn}
                </div>
                <div className="text-xs text-[var(--text-muted)] mt-0.5">
                  {lang === "zh-CN" ? spot.tipZh : spot.tipEn}
                </div>
              </div>
              <span className="shrink-0 text-xs px-2 py-0.5 rounded bg-[var(--bg-muted)] text-[var(--text-muted)]">
                {t("atlas.realm.quietness", {
                  level: quietnessLabel(spot.quietness),
                })}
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
                    {t("atlas.realm.customBadge")}
                  </span>
                </div>
                <div className="text-xs text-[var(--text-muted)] mt-0.5">
                  {spot.tip}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-xs px-2 py-0.5 rounded bg-[var(--bg-muted)] text-[var(--text-muted)]">
                  {t("atlas.realm.quietness", {
                    level: quietnessLabel(spot.quietness),
                  })}
                </span>
                <button
                  onClick={() => void handleDeleteCustomSpot(spot.id)}
                  className="p-1.5 rounded border border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-red-500 hover:border-red-500/40 transition cursor-pointer"
                  title={t("atlas.realm.deleteSpotTooltip")}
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
            placeholder={t("atlas.realm.addPlaceholder", {
              key: KEY_NAMES[selectedKey],
            })}
            className="flex-1 min-w-[220px] rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 text-xs"
          />
          <select
            value={newSpotQuietness}
            onChange={(e) =>
              setNewSpotQuietness(e.target.value as QuietnessLevel)
            }
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs"
            title={t("atlas.realm.quietnessTooltip")}
          >
            {QUIETNESS_OPTIONS.map((q) => (
              <option key={q} value={q}>
                {t("atlas.realm.quietness", { level: quietnessLabel(q) })}
              </option>
            ))}
          </select>
          <input
            value={newSpotTip}
            onChange={(e) => setNewSpotTip(e.target.value)}
            placeholder={t("atlas.realm.tipPlaceholder")}
            className="w-44 rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 text-xs"
          />
          <button
            onClick={() => void handleAddCustomSpot()}
            className="rounded bg-[var(--bg-muted)] hover:bg-[var(--border-subtle)] px-3 py-1.5 text-xs font-medium cursor-pointer"
          >
            {t("atlas.realm.addButton")}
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
                    {t("atlas.drumWizard.title", {
                      name: instrumentName(calibratingDrum),
                    })}
                  </h3>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    {t("atlas.drumWizard.subtitle")}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setCalibratingDrum(null)}
                className="p-1.5 rounded hover:bg-[var(--bg-muted)] text-[var(--text-muted)] cursor-pointer"
                title={t("common.close")}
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
                        <span className="font-semibold">
                          {t("atlas.drumWizard.keyLabel", { index: idx })}
                        </span>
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
                        {t("atlas.drumWizard.previewKey")}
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
                            {drumPadLabel(role)}
                          </option>
                        ))}
                        <option value="__custom__">
                          {t("atlas.drumWizard.customOption")}
                        </option>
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
                          placeholder={t("atlas.drumWizard.customPlaceholder")}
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
                  {t("atlas.drumWizard.previewMapTitle")}
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono-num">
                  {GM_PREVIEW_ITEMS.map(({ gm, roleKey }) => (
                    <span key={gm}>
                      {t("atlas.drumWizard.previewItem", {
                        role: t(roleKey),
                        gm,
                        pad: derivedWizardMap[gm] ?? 0,
                      })}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/50">
              <button
                onClick={() => setWizardPadLabels([...DEFAULT_DRUM_PAD_LABELS])}
                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {t("atlas.drumWizard.resetDefaults")}
              </button>

              <div className="flex items-center gap-2">
                <button
                  onClick={() => setCalibratingDrum(null)}
                  className="rounded border border-[var(--border-subtle)] px-3 py-1.5 text-xs hover:bg-[var(--bg-muted)] cursor-pointer"
                >
                  {t("common.cancel")}
                </button>
                <button
                  disabled={savingWizard}
                  onClick={() => void handleSaveWizard()}
                  className="inline-flex items-center gap-1.5 rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3.5 py-1.5 text-xs font-medium hover:opacity-90 cursor-pointer disabled:opacity-50"
                >
                  <Check className="w-3.5 h-3.5" />
                  {savingWizard
                    ? t("common.saving")
                    : t("atlas.drumWizard.saveAndGenerate")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
