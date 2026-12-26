export type PlayMode = "solo" | "duet";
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
export type KeyAdaptMode = "local_harmonious" | "original_key_match";
export type PlaybackState = "idle" | "calibrating" | "armed" | "playing" | "paused";
export type HotkeyAction =
  | "calibrate_key"
  | "toggle_overlay"
  | "play_or_arm"
  | "emergency_stop"
  | "prev_track"
  | "next_track"
  | "toggle_guide";

export interface SavedProjectMeta {
  id: string;
  title: string;
  sourceType: string;
  durationMs: number;
  trackCount: number;
  playMode: PlayMode;
  bestKeyName: string;
  favorite: boolean;
  updatedAtMs: number;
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
] = ["底鼓", "军鼓", "鼓边", "低通鼓", "闭镲", "开镲", "中通鼓", "高通鼓"];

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
  开镲: [46, 49, 51, 55, 57],
  中通鼓: [45, 47],
  高通鼓: [48, 50],
};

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
  51: 5,
  55: 5,
  57: 5,
  45: 6,
  47: 6,
  48: 7,
  50: 7,
};

export function deriveGmDrumMapFromPadLabels(
  padLabels: readonly string[]
): Record<number, number> {
  const roleToPad = new Map<string, number>();
  padLabels.forEach((rawLabel, idx) => {
    const label = rawLabel.trim();
    for (const role of DRUM_ROLE_PRESETS) {
      if ((label === role || label.includes(role)) && !roleToPad.has(role)) {
        roleToPad.set(role, idx);
        break;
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
}

export interface SkyDuetProject {
  schemaVersion: string;
  meta: {
    title: string;
    sourceType: string;
    bpm: number;
    durationMs: number;
  };
  playMode: PlayMode;
  tuning: {
    targetKey: number;
    accidentalPolicy: AccidentalPolicy;
  };
  duetClip: DuetClip;
  tracks: Track[];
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
}

export interface AppSettings {
  theme: ThemeMode;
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
  };
  hotkeys: {
    calibrateKey: string;
    toggleOverlay: string;
    playOrArm: string;
    emergencyStop: string;
    prevTrack: string;
    nextTrack: string;
    toggleGuide: string;
  };
  targetProcessName: string;
  enforceFocusGuard: boolean;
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
  sampleDir: string;
  sampleFiles: string[];
  totalBytes: number;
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
}

export interface RealmSpot {
  keyIndex: number;
  keyName: string;
  location: string;
  quietness: "高" | "中高" | "中" | "低";
  tip: string;
  isCustom?: boolean;
}

export const DEFAULT_REALM_SPOTS: RealmSpot[] = [
  { keyIndex: 0, keyName: "C", location: "遇境 / 云巢基础区 / 晨岛初始区", quietness: "高", tip: "无 BGM 默认调性，最适合留影录制与采音" },
  { keyIndex: 1, keyName: "Db", location: "云野八人门隐藏房间", quietness: "中", tip: "需开门进入，实机核验 BGM 稳定后起弹" },
  { keyIndex: 2, keyName: "D", location: "云巢特定入口过渡区", quietness: "中", tip: "进图等待环境音稳定" },
  { keyIndex: 3, keyName: "Eb", location: "雨林二图 / 林间空地", quietness: "中", tip: "注意避开雨声较重区域" },
  { keyIndex: 4, keyName: "E", location: "官方乐谱锁调推荐（伊甸过渡法偏繁琐）", quietness: "低", tip: "建议优先用官方乐谱或就地和谐模式" },
  { keyIndex: 5, keyName: "F", location: "晨岛神庙内小房间 / 云野终点神庙", quietness: "高", tip: "晨岛神庙内非常安静，推荐 F 大调首选" },
  { keyIndex: 6, keyName: "Gb", location: "官方乐谱锁调推荐", quietness: "低", tip: "地图触发繁琐，建议官方乐谱锁调" },
  { keyIndex: 7, keyName: "G", location: "雨林大厅进入一图（等 BGM 播完稳定）", quietness: "中", tip: "先按 F7 确认基频已切至 G" },
  { keyIndex: 8, keyName: "Ab", location: "霞谷终点竞技场", quietness: "中", tip: "找角落避开大厅路人" },
  { keyIndex: 9, keyName: "A", location: "霞谷冰道走廊", quietness: "中", tip: "等待走廊 BGM 触发" },
  { keyIndex: 10, keyName: "Bb", location: "雨林终点粉花林 / 墓土终点蓝色大殿", quietness: "中高", tip: "墓土蓝殿宽阔安静，适合留影" },
  { keyIndex: 11, keyName: "B", location: "无稳定常驻点（建议官方乐谱锁调）", quietness: "低", tip: "推荐切就地和谐模式直接演奏" },
];

export function formatTimeMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export const SUPPORTED_AUDIO_EXTENSIONS = [
  ".mp3",
  ".wav",
  ".flac",
  ".m4a",
  ".ogg",
] as const;

export function isSupportedAudioFile(filename: string): boolean {
  const lower = filename.trim().toLowerCase();
  return SUPPORTED_AUDIO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export interface AiTranscriberStatus {
  installed: boolean;
  installing: boolean;
  busy: boolean;
  pythonPath?: string | null;
  uvPath?: string | null;
  scriptDir: string;
  hasDemucs: boolean;
  hasBasicPitch: boolean;
  hasOnnx: boolean;
  hasFfmpeg: boolean;
  gpuAvailable: boolean;
  message: string;
}

export interface AiInstallOptions {
  useChinaMirror: boolean;
  enableCuda: boolean;
}

export interface AiTranscribeOptions {
  mode: "multitrack" | "fast";
  minNoteMs: number;
  minVel: number;
}

export interface AiProgressEvent {
  task: "install" | "transcribe" | string;
  stage: string;
  progress: number;
  message: string;
  done: boolean;
  error?: string | null;
}
