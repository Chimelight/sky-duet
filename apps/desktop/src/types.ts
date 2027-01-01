export type ClipSceneMode =
  | "full_song"
  | "shared_memory"
  | "harmony_hall"
  | "custom";

export const SHARED_MEMORY_LIMIT_MS = 120_000;
export const HARMONY_HALL_LIMIT_MS = 60_000;
export const CUSTOM_SHORT_LIMIT_MS = 30_000;
export const MIN_EFFECTIVE_CLIP_WINDOW_MS = 10_000;
export const SHARED_MEMORY_MAX_ACTIVE_TRACKS = 3;

export interface ClipRange {
  startMs: number;
  endMs: number;
}
export const SOLO_MIXDOWN_TRACK_ID = "__solo_mixdown__";
export type SourceKind = "pitched" | "gm_percussion";
export type TrackRole = "melody" | "harmony" | "bass" | "percussion";
export type MappingMode =
  | "melody_15key"
  | "pitched_8key"
  | "gm_drum_8key"
  | "melody_to_drum_8key";
export type AccidentalPolicy = "nearest_diatonic" | "skip" | "highlight_only";
export type DrumSimplifyLevel = "full" | "medium" | "backbone";
export type MelodyToDrumStrategy = "pitch_buckets" | "beat_accent";
export type ThemeMode = "system" | "light" | "dark";
export type LocaleMode = "system" | "zh-CN" | "en-US";
export type QuietnessLevel = "high" | "medium_high" | "medium" | "low";
export type KeyAdaptMode = "local_harmonious" | "original_key_match";
export type PlaybackState = "idle" | "calibrating" | "armed" | "playing" | "paused";
export type HotkeyAction =
  | "calibrate_key"
  | "toggle_overlay"
  | "toggle_click_through"
  | "recover_overlay"
  | "play_or_arm"
  | "emergency_stop"
  | "prev_track"
  | "next_track";

export interface ArrangementMetaUpdate {
  songId?: string;
  songTitle?: string;
  arrangementLabel?: string | null;
}

export interface SavedProjectMeta {
  id: string;
  title: string;
  songId: string;
  songTitle: string;
  artist?: string;
  arrangementLabel?: string;
  primaryInstruments: string[];
  sourceType: string;
  durationMs: number;
  trackCount: number;
  bestKeyName: string;
  favorite: boolean;
  updatedAtMs: number;
}

export interface KeyAcousticProfile {
  keyIndex: number;
  rawPeakDb: number;
  attackMs?: number;
  decay20dbMs?: number;
  sustainMidDipDb?: number;
}

export interface InstrumentAcousticProfile {
  referencePeakDb: number;
  keys: KeyAcousticProfile[];
}

export interface InventoryInstrumentEntry {
  id: string;
  name: string;
  nameZh: string;
  nameEn: string;
  archetype:
    | "melody_15key_nonsustain"
    | "melody_15key_sustain"
    | "unpitched_8key_percussion"
    | "pitched_8key";
  keyCount: number;
  supportsSustain: boolean;
  baseOctave: number;
  minMidiC: number;
  maxMidiC: number;
  customPitchesC?: number[];
  isCustom: boolean;
  sampled: boolean;
  acousticProfile: InstrumentAcousticProfile | null;
}

export interface InstrumentInventory {
  schemaVersion: string;
  exportedAtMs: number;
  sampledCount: number;
  instruments: InventoryInstrumentEntry[];
  drumProfiles: Record<string, DrumInstrumentProfile>;
}

export interface ArrangerContextPaths {
  dataDir: string;
  inventoryPath: string;
  inboxDir: string;
  samplesDir: string;
  skillGuideUrl: string;
}

export interface InboxScanSummary {
  importedCount: number;
  importedProjects: SavedProjectMeta[];
  failedCount: number;
  failedFiles: string[];
  pendingCount: number;
  projects: SavedProjectMeta[];
}

export interface DrumInstrumentProfile {
  instrumentId: string;
  padLabels: [string, string, string, string, string, string, string, string];
  gmDrumMap: Record<number, number>;
}

export interface CustomRealmSpot {
  id: string;
  keyIndex: number;
  keyName: string;
  location: string;
  quietness: string;
  tip: string;
  isCustom: boolean;
}

export const DEFAULT_DRUM_PAD_LABELS: [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
] = ["底鼓", "军鼓", "鼓边/拍手", "低通鼓", "闭镲", "开镲/吊镲", "中通鼓", "高通鼓"];

export const DEFAULT_DRUM_STANDARD_PAD_LABELS: [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
] = ["底鼓", "中通鼓", "高通鼓", "军鼓/边击", "高音敲击", "闭踩镲", "开镲/碎镲", "铃声重镲"];

export const DRUM_ROLE_PRESETS = [
  "底鼓",
  "军鼓",
  "鼓边",
  "低通鼓",
  "闭镲",
  "开镲",
  "中通鼓",
  "高通鼓",
] as const;

const ROLE_TO_GM_NOTES: Record<string, number[]> = {
  底鼓: [35, 36],
  军鼓: [38, 40],
  鼓边: [37, 39],
  低通鼓: [41, 43],
  闭镲: [42, 44],
  开镲: [46, 49, 57],
  中通鼓: [45, 47],
  高通鼓: [48, 50, 51],
};

/** Aligned 1:1 with `crates/skyduet-core/src/instruments.rs::default_gm_drum_map()`. */
export const DEFAULT_GM_DRUM_MAP: Record<number, number> = {
  35: 0,
  36: 0,
  38: 1,
  40: 1,
  37: 2,
  39: 2,
  41: 3,
  43: 3,
  42: 4,
  44: 4,
  46: 5,
  49: 5,
  57: 5,
  45: 6,
  47: 6,
  48: 7,
  50: 7,
  51: 7,
};

/** Aligned 1:1 with `crates/skyduet-core/src/instruments.rs::default_gm_drum_map_drum_standard()`. */
export const DEFAULT_DRUM_STANDARD_GM_DRUM_MAP: Record<number, number> = {
  35: 0,
  36: 0,
  41: 1,
  43: 1,
  45: 1,
  47: 1,
  48: 2,
  50: 2,
  37: 3,
  38: 3,
  40: 3,
  39: 4,
  56: 4,
  42: 5,
  44: 5,
  46: 6,
  55: 6,
  49: 7,
  51: 7,
  53: 7,
  57: 7,
};

export function getDefaultDrumPadLabels(
  instrumentId?: string
): [string, string, string, string, string, string, string, string] {
  if (instrumentId?.trim() === "drum_standard") {
    return [...DEFAULT_DRUM_STANDARD_PAD_LABELS];
  }
  return [...DEFAULT_DRUM_PAD_LABELS];
}

export function getDefaultGmDrumMap(
  instrumentId?: string
): Record<number, number> {
  if (instrumentId?.trim() === "drum_standard") {
    return { ...DEFAULT_DRUM_STANDARD_GM_DRUM_MAP };
  }
  return { ...DEFAULT_GM_DRUM_MAP };
}

const ROLE_ENGLISH_MATCHERS: Array<{ role: (typeof DRUM_ROLE_PRESETS)[number]; keywords: string[] }> = [
  { role: "底鼓", keywords: ["kick", "bass drum", "bd"] },
  { role: "军鼓", keywords: ["snare", "sd"] },
  { role: "鼓边", keywords: ["rim", "sidestick", "clap"] },
  { role: "低通鼓", keywords: ["low tom", "floor tom"] },
  { role: "闭镲", keywords: ["closed hat", "closed hi-hat", "hi-hat", "chh"] },
  { role: "开镲", keywords: ["open hat", "open hi-hat", "crash", "cymbal", "ohh"] },
  { role: "中通鼓", keywords: ["mid tom", "middle tom"] },
  { role: "高通鼓", keywords: ["high tom", "hi tom"] },
];

const ROLE_CHINESE_ALIASES: Array<{ role: (typeof DRUM_ROLE_PRESETS)[number]; keywords: string[] }> = [
  { role: "鼓边", keywords: ["边击", "拍手", "高音敲击"] },
  { role: "闭镲", keywords: ["闭踩镲"] },
  { role: "开镲", keywords: ["碎镲", "吊镲", "重镲"] },
];

export function deriveGmDrumMapFromPadLabels(
  padLabels: readonly string[],
  instrumentId?: string
): Record<number, number> {
  if (
    instrumentId?.trim() === "drum_standard" &&
    padLabels.length === DEFAULT_DRUM_STANDARD_PAD_LABELS.length &&
    padLabels.every((lbl, idx) => lbl.trim() === DEFAULT_DRUM_STANDARD_PAD_LABELS[idx])
  ) {
    return { ...DEFAULT_DRUM_STANDARD_GM_DRUM_MAP };
  }

  const roleToPad = new Map<string, number>();
  padLabels.forEach((rawLabel, idx) => {
    const label = rawLabel.trim();
    const lower = label.toLowerCase();
    for (const role of DRUM_ROLE_PRESETS) {
      if ((label === role || label.includes(role)) && !roleToPad.has(role)) {
        roleToPad.set(role, idx);
        return;
      }
    }
    for (const { role, keywords } of ROLE_CHINESE_ALIASES) {
      if (
        !roleToPad.has(role) &&
        keywords.some((kw) => label === kw || label.includes(kw))
      ) {
        roleToPad.set(role, idx);
        return;
      }
    }
    for (const { role, keywords } of ROLE_ENGLISH_MATCHERS) {
      if (
        !roleToPad.has(role) &&
        keywords.some((kw) => lower === kw || lower.includes(kw))
      ) {
        roleToPad.set(role, idx);
        return;
      }
    }
  });

  const kickPad = roleToPad.get("底鼓") ?? 0;
  const snarePad = roleToPad.get("军鼓") ?? 1;
  const rimPad = roleToPad.get("鼓边") ?? snarePad;
  const lowTomPad = roleToPad.get("低通鼓") ?? 3;
  const closedHatPad = roleToPad.get("闭镲") ?? 4;
  const openHatPad = roleToPad.get("开镲") ?? closedHatPad;
  const midTomPad = roleToPad.get("中通鼓") ?? lowTomPad;
  const highTomPad = roleToPad.get("高通鼓") ?? midTomPad;

  const resolved: Record<string, number> = {
    底鼓: kickPad,
    军鼓: snarePad,
    鼓边: rimPad,
    低通鼓: lowTomPad,
    闭镲: closedHatPad,
    开镲: openHatPad,
    中通鼓: midTomPad,
    高通鼓: highTomPad,
  };

  const map: Record<number, number> = {};
  for (const [role, notes] of Object.entries(ROLE_TO_GM_NOTES)) {
    const pad = resolved[role] ?? 0;
    for (const gm of notes) {
      map[gm] = pad;
    }
  }
  return map;
}

export const KEY_NAMES = [
  "C",
  "Db",
  "D",
  "Eb",
  "E",
  "F",
  "Gb",
  "G",
  "Ab",
  "A",
  "Bb",
  "B",
] as const;

export const MAJOR_SCALE_OFFSETS_15 = [
  0, 2, 4, 5, 7, 9, 11, 12, 14, 16, 17, 19, 21, 23, 24,
] as const;

export interface SourceNote {
  timeMs: number;
  durationMs: number;
  midi?: number;
  gmDrum?: number;
  velocity: number;
}

export interface TrackMapping {
  mode: MappingMode;
  targetInstrumentId: string;
  octaveShift: number;
  lockOctaveShift?: boolean;
  drumSimplifyLevel?: DrumSimplifyLevel;
  drumMap?: Record<number, number>;
  melodyToDrumStrategy?: MelodyToDrumStrategy;
}

export interface Track {
  id: string;
  name: string;
  sourceKind: SourceKind;
  role: TrackRole;
  recordOrder: number;
  isAnchorTrack: boolean;
  muted: boolean;
  mapping: TrackMapping;
  sourceNotes: SourceNote[];
}

export interface DuetClip {
  maxLimitMs: number;
  leadBufferMs: number;
  tailBufferMs: number;
  startMs: number;
  endMs: number;
  sceneMode?: ClipSceneMode;
  sharedMemoryClip?: ClipRange;
  harmonyHallClip?: ClipRange;
}

export interface SkyDuetProject {
  schemaVersion: string;
  meta: {
    title: string;
    sourceType: string;
    bpm: number;
    durationMs: number;
    songId?: string;
    songTitle?: string;
    artist?: string;
    arrangementLabel?: string;
  };
  tuning: {
    targetKey: number;
    accidentalPolicy: AccidentalPolicy;
  };
  duetClip: DuetClip;
  tracks: Track[];
}

/**
 * Resolves the effective clip scene mode for v1.2 projects
 * (mirrors `SkyDuetProject::effective_scene_mode` in Rust).
 */
export function getEffectiveSceneMode(project: SkyDuetProject): ClipSceneMode {
  if (project.duetClip.sceneMode) {
    return project.duetClip.sceneMode;
  }
  if (project.tracks.length > 1) {
    return project.duetClip.maxLimitMs === SHARED_MEMORY_LIMIT_MS
      ? "shared_memory"
      : "custom";
  }
  return "full_song";
}

/**
 * Computes a clamped clip range preserving `effectiveWindowMs` whenever the song is
 * longer than the window; shifts `startMs` backward automatically near the song tail.
 */
export function fitClipRangeForWindow(
  preferredStartMs: number,
  durationMs: number,
  effectiveWindowMs: number
): ClipRange {
  const safeDur = Math.max(0, durationMs);
  const safeWin = Math.max(MIN_EFFECTIVE_CLIP_WINDOW_MS, effectiveWindowMs);
  if (safeDur <= safeWin) {
    return { startMs: 0, endMs: safeDur };
  }
  const maxStart = Math.max(0, safeDur - safeWin);
  const startMs = Math.max(0, Math.min(preferredStartMs, maxStart));
  const endMs = Math.min(safeDur, startMs + safeWin);
  return { startMs, endMs };
}

export interface MappedEvent {
  timeMs: number;
  durationMs: number;
  keyIndex: number;
  sourceMidi?: number;
  wasFolded: boolean;
  wasAccidental: boolean;
  velocity: number;
}

export interface TrackMappingReport {
  trackId: string;
  trackName: string;
  instrumentId: string;
  mode: MappingMode;
  totalSourceNotes: number;
  mappedNotes: number;
  accidentalCount: number;
  foldedCount: number;
  foldRatio: number;
  chosenOctaveShift: number;
  firstNoteMs?: number;
  events: MappedEvent[];
}

export interface HighlightCandidate {
  rank: number;
  startMs: number;
  endMs: number;
  totalScore: number;
  densityScore: number;
  chorusScore: number;
  richnessScore: number;
  boundaryScore: number;
  reason: string;
}

export interface ProjectAnalysisResponse {
  project: SkyDuetProject;
  bestKey: number;
  bestKeyName: string;
  bestHitRate: number;
  highlights: HighlightCandidate[];
  trimmedLeadingSilenceMs: number;
  anchorTrackId?: string;
  anchorTimeMs?: number;
  mappedTracks: TrackMappingReport[];
  soloMixdownReport?: TrackMappingReport;
}

export interface RenameProjectResponse {
  projects: SavedProjectMeta[];
  activeAnalysis: ProjectAnalysisResponse | null;
}

export interface InstrumentProfile {
  id: string;
  nameZh: string;
  nameEn: string;
  archetype:
    | "melody_15key_nonsustain"
    | "melody_15key_sustain"
    | "unpitched_8key_percussion"
    | "pitched_8key";
  keyCount: number;
  baseOctave: number;
  minMidiC: number;
  maxMidiC: number;
  customPitchesC?: number[];
  supportsSustain: boolean;
  recommendedRoles: string[];
  synthTimbre: string;
  verifiedOnSteam: boolean;
  iconAsset?: string | null;
}

export interface AppSettings {
  theme: ThemeMode;
  locale: LocaleMode;
  overlayOpacity: number;
  keybindPresetName: string;
  keys15: string[];
  keys8: string[];
  humanize: {
    enabled: boolean;
    onsetJitterMs: number;
    durationJitterMs: number;
    chordSpreadMs: number;
  };
  sync: {
    audioDeviceId?: string;
    userOffsetMs: number;
    sustainReleaseGapMs: number;
    keyAdaptMode: KeyAdaptMode;
    detectedSceneKey: number;
    detectedSceneOctave: number;
    sceneOctaveOffset?: number;
  };
  hotkeys: {
    calibrateKey: string;
    toggleOverlay: string;
    toggleClickThrough: string;
    playOrArm: string;
    emergencyStop: string;
    prevTrack: string;
    nextTrack: string;
  };
  targetProcessName: string;
  enforceFocusGuard: boolean;
  autoCheckUpdates?: boolean;
  includePrereleases?: boolean;
  developerMode?: boolean;
}

export interface HotkeyRegistrationStatus {
  action: string;
  shortcut: string;
  nativeRegistered: boolean;
  fallbackActive: boolean;
}

export interface SamplerProgressEvent {
  instrumentId: string;
  currentKey: number;
  totalKeys: number;
  phase: string;
  message: string;
}

export interface KeyTestDoneEvent {
  grid: string;
  keyCount: number;
  completed: boolean;
  message: string;
}

export interface KeyAcousticProfile {
  keyIndex: number;
  rawPeakDb: number;
  attackMs?: number;
  decay20dbMs?: number;
  sustainMidDipDb?: number;
}

export interface PickedIconFile {
  fileName: string;
  dataUrl: string;
}

export interface InstrumentAcousticProfile {
  referencePeakDb: number;
  keys: KeyAcousticProfile[];
}

export interface InstrumentSamplePackResponse {
  instrumentId: string;
  sampleRate: number;
  /** key index (0..14 or 0..7) -> base64 WAV bytes */
  keyWavsBase64: Record<number, string>;
  /** Optional per-key relative loudness compensation in dB (`0 dB` fallback when absent). */
  keyGainDb?: Record<number, number>;
  /** Optional per-key raw peak amplitude in dBFS recorded before normalization. */
  keyRawPeakDb?: Record<number, number>;
  /** Optional median raw peak amplitude in dBFS across sampled keys. */
  referencePeakDb?: number;
}

export interface AudioDeviceInfo {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface CalibrationResponse {
  f0Hz: number;
  confidence: number;
  keyIndex: number;
  keyName: string;
  octave: number;
}

export interface AutoSampleResult {
  instrumentId: string;
  keyCount: number;
  detectedKeyName?: string;
  detectedOctave?: number;
  detectedSupportsSustain: boolean;
  sampleRate?: number;
  sampleDir: string;
  sampleFiles: string[];
  totalBytes: number;
  acousticProfile?: InstrumentAcousticProfile;
}

export type OverlayBannerTone = "info" | "success" | "danger";

export interface OverlayBannerEvent {
  text: string;
  tone?: OverlayBannerTone;
  code?: string;
  params?: Record<string, string>;
}

export interface PlaybackSnapshot {
  state: PlaybackState;
  trackName: string;
  instrumentName: string;
  currentMs: number;
  totalMs: number;
  speed: number;
  activeKeys: number[];
  statusMessage: string;
  statusCode?: string;
  statusParams?: Record<string, string>;
}

export interface RealmSpot {
  keyIndex: number;
  keyName: string;
  locationZh: string;
  locationEn: string;
  quietness: QuietnessLevel;
  tipZh: string;
  tipEn: string;
  isCustom?: boolean;
}

export const DEFAULT_REALM_SPOTS: RealmSpot[] = [
  {
    keyIndex: 0,
    keyName: "C",
    locationZh: "遇境 / 云巢基础区 / 晨岛初始区",
    locationEn: "Home / Aviary Village Base / Isle of Dawn Start",
    quietness: "high",
    tipZh: "无 BGM 默认调性，最适合留影录制与采音",
    tipEn: "Default key with no BGM; ideal for Shared Memory recording and auto-sampling.",
  },
  {
    keyIndex: 1,
    keyName: "Db",
    locationZh: "云野八人门隐藏房间",
    locationEn: "Daylight Prairie — 8-Player Puzzle Room",
    quietness: "medium",
    tipZh: "需开门进入，实机核验 BGM 稳定后起弹",
    tipEn: "Requires opening the 8-player door; confirm BGM settles before playing.",
  },
  {
    keyIndex: 2,
    keyName: "D",
    locationZh: "云巢特定入口过渡区",
    locationEn: "Aviary Village — Portal Transition Area",
    quietness: "medium",
    tipZh: "进图等待环境音稳定",
    tipEn: "Wait for ambient music to stabilize after entering.",
  },
  {
    keyIndex: 3,
    keyName: "Eb",
    locationZh: "雨林二图 / 林间空地",
    locationEn: "Hidden Forest — Brook / Forest Clearing",
    quietness: "medium",
    tipZh: "注意避开雨声较重区域",
    tipEn: "Pick a sheltered spot away from heavy rain noise.",
  },
  {
    keyIndex: 4,
    keyName: "E",
    locationZh: "官方乐谱锁调推荐（伊甸过渡法偏繁琐）",
    locationEn: "In-game Music Sheet key lock recommended (Eden transition is cumbersome)",
    quietness: "low",
    tipZh: "建议优先用官方乐谱或就地和谐模式",
    tipEn: "Prefer an in-game Music Sheet or Local Harmonious mode.",
  },
  {
    keyIndex: 5,
    keyName: "F",
    locationZh: "晨岛神庙内小房间 / 云野终点神庙",
    locationEn: "Isle of Dawn Temple Side Room / Prairie Temple",
    quietness: "high",
    tipZh: "晨岛神庙内非常安静，推荐 F 大调首选",
    tipEn: "Isle Temple interior is very quiet; top choice for F major.",
  },
  {
    keyIndex: 6,
    keyName: "Gb",
    locationZh: "官方乐谱锁调推荐",
    locationEn: "In-game Music Sheet key lock recommended",
    quietness: "low",
    tipZh: "地图触发繁琐，建议官方乐谱锁调",
    tipEn: "Realm trigger is complex; use an in-game Music Sheet to lock the key.",
  },
  {
    keyIndex: 7,
    keyName: "G",
    locationZh: "雨林大厅进入一图（等 BGM 播完稳定）",
    locationEn: "Hidden Forest — Entering Area 1 from Social Space (wait for BGM)",
    quietness: "medium",
    tipZh: "先按 F7 确认基频已切至 G",
    tipEn: "Press F7 first to confirm pitch calibration reads G.",
  },
  {
    keyIndex: 8,
    keyName: "Ab",
    locationZh: "霞谷终点竞技场",
    locationEn: "Valley of Triumph — Coliseum",
    quietness: "medium",
    tipZh: "找角落避开大厅路人",
    tipEn: "Find a quiet corner away from other players.",
  },
  {
    keyIndex: 9,
    keyName: "A",
    locationZh: "霞谷冰道走廊",
    locationEn: "Valley of Triumph — Ice Slide Corridor",
    quietness: "medium",
    tipZh: "等待走廊 BGM 触发",
    tipEn: "Wait for the corridor BGM to trigger.",
  },
  {
    keyIndex: 10,
    keyName: "Bb",
    locationZh: "雨林终点粉花林 / 墓土终点蓝色大殿",
    locationEn: "Hidden Forest End / Golden Wasteland Temple",
    quietness: "medium_high",
    tipZh: "墓土蓝殿宽阔安静，适合留影",
    tipEn: "Wasteland Temple is spacious and quiet; great for Shared Memories.",
  },
  {
    keyIndex: 11,
    keyName: "B",
    locationZh: "无稳定常驻点（建议官方乐谱锁调）",
    locationEn: "No stable realm spot (use in-game Music Sheet)",
    quietness: "low",
    tipZh: "推荐切就地和谐模式直接演奏",
    tipEn: "Switch to Local Harmonious mode to play directly.",
  },
];

export function formatTimeMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

export interface GithubTokenStatus {
  configured: boolean;
  maskedPreview: string | null;
}

export interface DiagnosticIssueInput {
  title: string;
  category: "bug" | "enhancement";
  module: string;
  description: string;
}

export interface DiagnosticDraft {
  title: string;
  bodyMarkdown: string;
  labels: string[];
  githubNewIssueUrl: string;
  savedReportPath: string;
  redactedLogLines: number;
}

export interface SubmittedIssueResult {
  number: number;
  htmlUrl: string;
}

export type UpdateAssetKind = "installer" | "portable";

export interface UpdateAssetInfo {
  name: string;
  downloadUrl: string;
  sizeBytes: number;
  kind: UpdateAssetKind;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  isPrerelease: boolean;
  releaseName: string;
  releaseNotes: string;
  releaseUrl: string;
  publishedAt: string;
  installerAsset: UpdateAssetInfo | null;
  portableAsset: UpdateAssetInfo | null;
  sha256sumsUrl: string | null;
  checkedAt: string;
}

export type UpdateProgressStage =
  | "fetching_checksums"
  | "downloading"
  | "verifying"
  | "launching"
  | "completed"
  | "cancelled"
  | "failed";

export interface UpdateProgressEvent {
  stage: UpdateProgressStage;
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  message: string;
  savedPath: string | null;
}
