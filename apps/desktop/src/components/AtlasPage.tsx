import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Compass,
  Drum,
  ImagePlus,
  Mic,
  Play,
  Plus,
  RotateCcw,
  Search,
  Square,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import {
  DEFAULT_DRUM_PAD_LABELS,
  DEFAULT_DRUM_STANDARD_PAD_LABELS,
  DEFAULT_REALM_SPOTS,
  DRUM_ROLE_PRESETS,
  KEY_NAMES,
  MAJOR_SCALE_OFFSETS_15,
  deriveGmDrumMapFromPadLabels,
  getDefaultDrumPadLabels,
  type CustomRealmSpot,
  type DrumInstrumentProfile,
  type InstrumentProfile,
  type PickedIconFile,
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
  keys15Labels: string[];
  keys8Labels: string[];
  samplerProgress?: SamplerProgressEvent | null;
  onRegisterInstrument: (profile: InstrumentProfile) => Promise<boolean>;
  onToggleInstrumentSustain: (
    inst: InstrumentProfile,
    nextSustain: boolean
  ) => Promise<void>;
  onUploadInstrumentIcon: (
    instrumentId: string,
    file: File | PickedIconFile,
    displayName?: string
  ) => Promise<boolean>;
  onPickInstrumentIcon?: (
    instrumentId: string,
    displayName?: string
  ) => Promise<boolean>;
  onPickNewInstrumentIcon?: () => Promise<PickedIconFile | null>;
  onResetInstrumentIcon: (
    instrumentId: string,
    displayName?: string
  ) => Promise<void>;
  onAutoSampleInstrument: (inst: InstrumentProfile) => Promise<boolean>;
  onSaveDrumProfile: (profile: DrumInstrumentProfile) => Promise<boolean>;
  onSaveCustomSpots: (spots: CustomRealmSpot[]) => Promise<boolean>;
}

const DRUM_WIZARD_ROLE_OPTIONS: readonly string[] = Array.from(
  new Set<string>([
    ...DRUM_ROLE_PRESETS,
    ...DEFAULT_DRUM_PAD_LABELS,
    ...DEFAULT_DRUM_STANDARD_PAD_LABELS,
  ])
);
const PRESET_ROLE_SET = new Set<string>(DRUM_WIZARD_ROLE_OPTIONS);

const DEFAULT_KEYS_15 = [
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
];

const DEFAULT_KEYS_8 = ["Y", "U", "I", "O", "P", "H", "J", "K"];

const AUDITION_SEQUENCE_STEP_MS = 220;
const AUDITION_KEY_FLASH_MS = 200;

function formatMidiNoteName(midi: number): string {
  const pitchClass = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  return `${KEY_NAMES[pitchClass]}${octave}`;
}

function getAuditionKeyNoteLabel(
  inst: InstrumentProfile,
  keyIndex: number,
  drumProfiles: Record<string, DrumInstrumentProfile>,
  drumPadLabel: (rawLabel: string) => string
): string {
  if (inst.archetype === "unpitched_8key_percussion") {
    const raw =
      drumProfiles[inst.id]?.padLabels[keyIndex] ??
      getDefaultDrumPadLabels(inst.id)[keyIndex] ??
      `#${keyIndex}`;
    return drumPadLabel(raw);
  }
  if (
    inst.customPitchesC &&
    keyIndex >= 0 &&
    keyIndex < inst.customPitchesC.length
  ) {
    return formatMidiNoteName(inst.customPitchesC[keyIndex]);
  }
  const offset = MAJOR_SCALE_OFFSETS_15[keyIndex] ?? 0;
  const baseMidi = (inst.baseOctave + 1) * 12;
  return formatMidiNoteName(baseMidi + offset);
}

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
  keys15Labels,
  keys8Labels,
  samplerProgress,
  onRegisterInstrument,
  onToggleInstrumentSustain,
  onUploadInstrumentIcon,
  onPickInstrumentIcon,
  onPickNewInstrumentIcon,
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
  const [newIconSelection, setNewIconSelection] = useState<
    File | PickedIconFile | null
  >(null);
  const [newIconPreviewUrl, setNewIconPreviewUrl] = useState<string | null>(
    null
  );
  const [pickingFormIcon, setPickingFormIcon] = useState(false);
  const pickingFormIconRef = useRef(false);
  const [samplingId, setSamplingId] = useState<string | null>(null);
  const [registeringInst, setRegisteringInst] = useState(false);
  const [savingSpots, setSavingSpots] = useState(false);
  const [togglingSustainId, setTogglingSustainId] = useState<string | null>(
    null
  );
  const [uploadingIconId, setUploadingIconId] = useState<string | null>(null);
  const uploadingIconIdRef = useRef<string | null>(null);

  const cardIconInputRef = useRef<HTMLInputElement | null>(null);
  const formIconInputRef = useRef<HTMLInputElement | null>(null);
  const iconTargetRef = useRef<{ id: string; name: string } | null>(null);

  // 8-Key Drum Auditory Calibration Wizard state
  const [calibratingDrum, setCalibratingDrum] =
    useState<InstrumentProfile | null>(null);
  const [wizardPadLabels, setWizardPadLabels] = useState<string[]>(() =>
    getDefaultDrumPadLabels()
  );
  const [wizardPreviewingIdx, setWizardPreviewingIdx] = useState<number | null>(
    null
  );
  const [savingWizard, setSavingWizard] = useState(false);
  const savingWizardRef = useRef(false);

  // Full-Key Audition Panel state (Issue #31: 15-key 3x5 / 8-key 2x4)
  const [auditioningInst, setAuditioningInst] =
    useState<InstrumentProfile | null>(null);
  const [activeAuditionKeys, setActiveAuditionKeys] = useState<Set<number>>(
    () => new Set()
  );
  const [sequencePlaying, setSequencePlaying] = useState(false);
  const [sequenceCurrentKey, setSequenceCurrentKey] = useState<number | null>(
    null
  );
  const auditionKeyTimersRef = useRef<Map<number, number>>(new Map());
  const auditionSequenceTimersRef = useRef<number[]>([]);

  const effectiveKeys15 = useMemo(
    () =>
      DEFAULT_KEYS_15.map((fallback, idx) => keys15Labels[idx] || fallback),
    [keys15Labels]
  );

  const effectiveKeys8 = useMemo(
    () => DEFAULT_KEYS_8.map((fallback, idx) => keys8Labels[idx] || fallback),
    [keys8Labels]
  );

  const stopAuditionSequence = useCallback(() => {
    for (const id of auditionSequenceTimersRef.current) {
      window.clearTimeout(id);
    }
    auditionSequenceTimersRef.current = [];
    setSequencePlaying(false);
    setSequenceCurrentKey(null);
  }, []);

  const clearAllAuditionTimers = useCallback(() => {
    stopAuditionSequence();
    for (const id of auditionKeyTimersRef.current.values()) {
      window.clearTimeout(id);
    }
    auditionKeyTimersRef.current.clear();
    setActiveAuditionKeys(new Set());
  }, [stopAuditionSequence]);

  const closeAuditionModal = useCallback(() => {
    clearAllAuditionTimers();
    setAuditioningInst(null);
  }, [clearAllAuditionTimers]);

  const openAuditionModal = useCallback(
    (inst: InstrumentProfile) => {
      clearAllAuditionTimers();
      setAuditioningInst(inst);
    },
    [clearAllAuditionTimers]
  );

  const triggerAuditionKey = useCallback(
    (inst: InstrumentProfile, keyIndex: number) => {
      setActiveAuditionKeys((prev) => {
        const next = new Set(prev);
        next.add(keyIndex);
        return next;
      });
      const prevTimer = auditionKeyTimersRef.current.get(keyIndex);
      if (prevTimer !== undefined) {
        window.clearTimeout(prevTimer);
      }
      const timerId = window.setTimeout(() => {
        auditionKeyTimersRef.current.delete(keyIndex);
        setActiveAuditionKeys((prev) => {
          if (!prev.has(keyIndex)) return prev;
          const next = new Set(prev);
          next.delete(keyIndex);
          return next;
        });
      }, AUDITION_KEY_FLASH_MS);
      auditionKeyTimersRef.current.set(keyIndex, timerId);
      void auditionEngine.previewKey(inst, keyIndex, 0).catch(() => {});
    },
    []
  );

  const handleToggleAuditionSequence = useCallback(() => {
    if (!auditioningInst) return;
    if (sequencePlaying) {
      stopAuditionSequence();
      return;
    }
    stopAuditionSequence();
    const totalKeys = auditioningInst.keyCount === 8 ? 8 : 15;
    setSequencePlaying(true);
    const timers: number[] = [];
    for (let idx = 0; idx < totalKeys; idx += 1) {
      const id = window.setTimeout(() => {
        setSequenceCurrentKey(idx);
        triggerAuditionKey(auditioningInst, idx);
      }, idx * AUDITION_SEQUENCE_STEP_MS);
      timers.push(id);
    }
    const endTimer = window.setTimeout(() => {
      auditionSequenceTimersRef.current = [];
      setSequencePlaying(false);
      setSequenceCurrentKey(null);
    }, totalKeys * AUDITION_SEQUENCE_STEP_MS + AUDITION_KEY_FLASH_MS);
    timers.push(endTimer);
    auditionSequenceTimersRef.current = timers;
  }, [
    auditioningInst,
    sequencePlaying,
    stopAuditionSequence,
    triggerAuditionKey,
  ]);

  // Live keyboard play & Escape-to-close while full-key audition modal is open
  useEffect(() => {
    if (!auditioningInst) return;
    const is8Key = auditioningInst.keyCount === 8;
    const activeLabels = is8Key ? effectiveKeys8 : effectiveKeys15;
    const keyLookup = new Map<string, number>();
    activeLabels.forEach((lbl, idx) => {
      const normalized = lbl.trim().toUpperCase();
      if (normalized && !keyLookup.has(normalized)) {
        keyLookup.set(normalized, idx);
      }
    });

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeAuditionModal();
        return;
      }
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      const normalizedKey = e.key.trim().toUpperCase();
      const matchedIdx = keyLookup.get(normalizedKey);
      if (matchedIdx !== undefined) {
        e.preventDefault();
        triggerAuditionKey(auditioningInst, matchedIdx);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      clearAllAuditionTimers();
    };
  }, [
    auditioningInst,
    effectiveKeys15,
    effectiveKeys8,
    closeAuditionModal,
    triggerAuditionKey,
    clearAllAuditionTimers,
  ]);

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
      existing ? [...existing.padLabels] : getDefaultDrumPadLabels(inst.id)
    );
    setCalibratingDrum(inst);
  };

  const derivedWizardMap = useMemo(
    () => deriveGmDrumMapFromPadLabels(wizardPadLabels, calibratingDrum?.id),
    [wizardPadLabels, calibratingDrum?.id]
  );

  const handleSaveWizard = async () => {
    if (!calibratingDrum || savingWizard || savingWizardRef.current) return;
    savingWizardRef.current = true;
    setSavingWizard(true);
    try {
      const defaultLabels = getDefaultDrumPadLabels(calibratingDrum.id);
      const normalized = wizardPadLabels.map(
        (lbl, idx) => lbl.trim() || defaultLabels[idx]
      ) as [string, string, string, string, string, string, string, string];
      const gmDrumMap = deriveGmDrumMapFromPadLabels(
        normalized,
        calibratingDrum.id
      );
      const saved = await onSaveDrumProfile({
        instrumentId: calibratingDrum.id,
        padLabels: normalized,
        gmDrumMap,
      });
      if (saved) {
        setCalibratingDrum(null);
      }
    } catch {
      // Parent callback reports the error; keep wizard open for retry or cancel
    } finally {
      savingWizardRef.current = false;
      setSavingWizard(false);
    }
  };

  const isDrumWizardOpen = Boolean(calibratingDrum);

  const closeDrumWizard = useCallback(() => {
    if (savingWizard) return;
    setCalibratingDrum(null);
  }, [savingWizard]);

  // Close 8-key drum calibration wizard on Escape (unless currently saving)
  useEffect(() => {
    if (!isDrumWizardOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeDrumWizard();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isDrumWizardOpen, closeDrumWizard]);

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

  const newIconDisplayName = newIconSelection
    ? "name" in newIconSelection
      ? newIconSelection.name
      : newIconSelection.fileName
    : null;

  const triggerCardIconPicker = async (inst: InstrumentProfile) => {
    if (uploadingIconIdRef.current !== null || uploadingIconId) return;
    if (onPickInstrumentIcon) {
      uploadingIconIdRef.current = inst.id;
      setUploadingIconId(inst.id);
      try {
        await onPickInstrumentIcon(inst.id, instrumentName(inst));
      } catch {
        // Parent callback reports the error
      } finally {
        if (uploadingIconIdRef.current === inst.id) {
          uploadingIconIdRef.current = null;
        }
        setUploadingIconId((cur) => (cur === inst.id ? null : cur));
      }
      return;
    }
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
    } catch {
      // Parent callback reports the error
    } finally {
      setUploadingIconId(null);
    }
  };

  const triggerFormIconPicker = async () => {
    if (pickingFormIconRef.current) return;
    if (onPickNewInstrumentIcon) {
      pickingFormIconRef.current = true;
      setPickingFormIcon(true);
      try {
        const picked = await onPickNewInstrumentIcon();
        if (picked) {
          setNewIconSelection(picked);
          setNewIconPreviewUrl(picked.dataUrl);
        }
      } catch {
        // Parent callback reports the error
      } finally {
        pickingFormIconRef.current = false;
        setPickingFormIcon(false);
      }
      return;
    }
    formIconInputRef.current?.click();
  };

  const handleFormIconFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setNewIconSelection(file);
    const reader = new FileReader();
    reader.onload = () => {
      setNewIconPreviewUrl(String(reader.result ?? ""));
    };
    reader.readAsDataURL(file);
  };

  const handleAddInstrument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || registeringInst) return;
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
    setRegisteringInst(true);
    try {
      const registered = await onRegisterInstrument(profile);
      if (!registered) return;
      if (newIconSelection) {
        await onUploadInstrumentIcon(
          id,
          newIconSelection,
          instrumentName(profile)
        );
      }
      setNewName("");
      setNewIconSelection(null);
      setNewIconPreviewUrl(null);
      setShowAddInst(false);
    } catch {
      // Parent callback reports the error; keep form open with user edits intact
    } finally {
      setRegisteringInst(false);
    }
  };

  const handleAddCustomSpot = async () => {
    if (!newSpotLoc.trim() || savingSpots) return;
    const nextSpot: CustomRealmSpot = {
      id: `spot_${Date.now()}`,
      keyIndex: selectedKey,
      keyName: KEY_NAMES[selectedKey],
      location: newSpotLoc.trim(),
      quietness: newSpotQuietness,
      tip: newSpotTip.trim() || t("atlas.realm.defaultCustomTip"),
      isCustom: true,
    };
    setSavingSpots(true);
    try {
      const saved = await onSaveCustomSpots([...customSpots, nextSpot]);
      if (saved) {
        setNewSpotLoc("");
        setNewSpotTip("");
      }
    } catch {
      // Parent callback reports the error; preserve unsaved custom spot edits
    } finally {
      setSavingSpots(false);
    }
  };

  const handleDeleteCustomSpot = async (spotId: string) => {
    if (savingSpots) return;
    setSavingSpots(true);
    try {
      await onSaveCustomSpots(customSpots.filter((s) => s.id !== spotId));
    } catch {
      // Parent callback reports the error
    } finally {
      setSavingSpots(false);
    }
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
                disabled={registeringInst}
                className="rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] px-3 py-1.5 font-medium cursor-pointer disabled:opacity-50"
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
                  {newIconDisplayName ?? t("atlas.form.iconHint")}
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
                  disabled={pickingFormIcon}
                  onClick={() => void triggerFormIconPicker()}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-medium hover:bg-[var(--bg-muted)] transition cursor-pointer disabled:opacity-50"
                >
                  <ImagePlus className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                  {t("atlas.form.chooseIconBtn")}
                </button>
                {newIconSelection && (
                  <button
                    type="button"
                    onClick={() => {
                      setNewIconSelection(null);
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
                  data-testid={`atlas-card-${inst.id}`}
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
                        data-testid={`atlas-preview-${inst.id}`}
                        onClick={() => openAuditionModal(inst)}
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
                            const sampled = await onAutoSampleInstrument(inst);
                            if (sampled && isUnpitchedDrum) {
                              openDrumWizard(inst);
                            }
                          } catch {
                            // Parent callback reports the error; do not force-open wizard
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
                        onClick={() => void triggerCardIconPicker(inst)}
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
                  disabled={savingSpots}
                  onClick={() => void handleDeleteCustomSpot(spot.id)}
                  className="p-1.5 rounded border border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-red-500 hover:border-red-500/40 transition cursor-pointer disabled:opacity-50"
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
            disabled={savingSpots}
            onClick={() => void handleAddCustomSpot()}
            className="rounded bg-[var(--bg-muted)] hover:bg-[var(--border-subtle)] px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-50"
          >
            {t("atlas.realm.addButton")}
          </button>
        </div>
      </section>

      {/* Full-Key Audition Panel Modal (15-Key 3x5 / 8-Key 2x4) */}
      {auditioningInst && (() => {
        const is8Key = auditioningInst.keyCount === 8;
        const keyCount = is8Key ? 8 : 15;
        const keyLabels = is8Key ? effectiveKeys8 : effectiveKeys15;
        const isUnpitched =
          auditioningInst.archetype === "unpitched_8key_percussion";
        const firstNote = isUnpitched
          ? ""
          : getAuditionKeyNoteLabel(
              auditioningInst,
              0,
              drumProfiles,
              drumPadLabel
            );
        const lastNote = isUnpitched
          ? ""
          : getAuditionKeyNoteLabel(
              auditioningInst,
              keyCount - 1,
              drumProfiles,
              drumPadLabel
            );
        return (
          <div
            data-testid="audition-modal"
            className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4"
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                closeAuditionModal();
              }
            }}
          >
            <div className="w-full max-w-2xl rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--text-primary)] shadow-2xl overflow-hidden">
              <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-[var(--border-subtle)]">
                <div className="flex items-center gap-3 min-w-0">
                  <InstrumentIcon
                    instrument={auditioningInst}
                    customIconUrl={customInstrumentIcons[auditioningInst.id]}
                    size="md"
                  />
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold truncate">
                      {t("atlas.audition.title", {
                        name: instrumentName(auditioningInst),
                      })}
                    </h3>
                    <p className="text-[11px] text-[var(--text-muted)] truncate">
                      {is8Key
                        ? t("atlas.audition.subtitle8")
                        : t("atlas.audition.subtitle15")}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="audition-close-btn"
                  onClick={closeAuditionModal}
                  className="p-1.5 rounded hover:bg-[var(--bg-muted)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                  title={t("common.close")}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5 font-mono-num">
                    <span className="px-2 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-muted)]">
                      {isUnpitched
                        ? t("atlas.audition.percussionLabel")
                        : t("atlas.audition.rangeLabel", {
                            range: `${firstNote}–${lastNote}`,
                          })}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded font-medium ${
                        sampledIds.has(auditioningInst.id)
                          ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                          : "bg-[var(--bg-muted)] text-[var(--text-muted)]"
                      }`}
                    >
                      {sampledIds.has(auditioningInst.id)
                        ? t("atlas.card.sampled")
                        : t("atlas.card.synthFallback")}
                    </span>
                  </div>

                  <button
                    type="button"
                    data-testid="audition-sequence-btn"
                    onClick={handleToggleAuditionSequence}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                      sequencePlaying
                        ? "bg-amber-500/15 border border-amber-500/45 text-amber-600 dark:text-amber-400 hover:bg-amber-500/25"
                        : "bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] hover:opacity-90"
                    }`}
                  >
                    {sequencePlaying ? (
                      <>
                        <Square className="w-3.5 h-3.5" />
                        {t("atlas.audition.stopScale")}
                      </>
                    ) : (
                      <>
                        <Play className="w-3.5 h-3.5" />
                        {t("atlas.audition.playScale")}
                      </>
                    )}
                  </button>
                </div>

                <div
                  className={`grid gap-2.5 ${
                    is8Key ? "grid-cols-4" : "grid-cols-5"
                  }`}
                >
                  {Array.from({ length: keyCount }, (_, idx) => {
                    const isLit =
                      activeAuditionKeys.has(idx) || sequenceCurrentKey === idx;
                    const keyCap = keyLabels[idx] ?? `#${idx}`;
                    const subLabel = getAuditionKeyNoteLabel(
                      auditioningInst,
                      idx,
                      drumProfiles,
                      drumPadLabel
                    );
                    return (
                      <button
                        key={idx}
                        type="button"
                        data-testid={`audition-key-${idx}`}
                        onClick={() => triggerAuditionKey(auditioningInst, idx)}
                        className={`rounded-lg border px-2 py-3 flex flex-col items-center justify-center gap-1 transition cursor-pointer select-none ${
                          isLit
                            ? "border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] scale-[0.97] shadow-sm"
                            : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-muted)] hover:border-[var(--accent-primary)]/50"
                        }`}
                      >
                        <span
                          className={`text-[10px] font-mono-num ${
                            isLit ? "opacity-85" : "text-[var(--text-muted)]"
                          }`}
                        >
                          {t("atlas.audition.keyIndex", { index: idx })}
                        </span>
                        <span className="text-base font-bold font-mono-num leading-none">
                          {keyCap}
                        </span>
                        <span
                          className={`text-[11px] font-medium truncate max-w-full ${
                            isLit ? "opacity-95" : "text-[var(--text-muted)]"
                          }`}
                        >
                          {subLabel}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 text-[11px] text-[var(--text-muted)]">
                <span>{t("atlas.audition.keyboardHint")}</span>
                <button
                  type="button"
                  onClick={closeAuditionModal}
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer"
                >
                  {t("common.close")}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 8-Key Drum Auditory Calibration Wizard Modal */}
      {calibratingDrum && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              closeDrumWizard();
            }
          }}
        >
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
                type="button"
                disabled={savingWizard}
                onClick={closeDrumWizard}
                className="p-1.5 rounded hover:bg-[var(--bg-muted)] text-[var(--text-muted)] cursor-pointer disabled:opacity-40"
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
                        {DRUM_WIZARD_ROLE_OPTIONS.map((role) => (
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
                onClick={() =>
                  setWizardPadLabels(getDefaultDrumPadLabels(calibratingDrum?.id))
                }
                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {t("atlas.drumWizard.resetDefaults")}
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={savingWizard}
                  onClick={closeDrumWizard}
                  className="rounded border border-[var(--border-subtle)] px-3 py-1.5 text-xs hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-40"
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
