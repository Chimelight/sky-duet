import {
  MAJOR_SCALE_OFFSETS_15,
  type InstrumentProfile,
  type InstrumentSamplePackResponse,
} from "../types";
import { isTauriRuntime, loadInstrumentSamplePack } from "./bridge";

export interface AuditionEvent {
  timeMs: number;
  durationMs: number;
  keyIndex: number;
  sourceMidi?: number;
  velocity: number;
}

export interface AuditionTrack {
  id: string;
  muted: boolean;
  solo: boolean;
  instrumentId: string;
  instrument?: InstrumentProfile;
  events: AuditionEvent[];
}

export interface TrackMixConfig {
  muted: boolean;
  solo: boolean;
}

export interface AuditionPlaybackState {
  playing: boolean;
  currentTimeMs: number;
  durationMs: number;
  speed: number;
}

export interface AuditionEngineOptions {
  audioContext?: AudioContext;
  audioContextFactory?: () => AudioContext;
  samplePackLoader?: (
    instrumentId: string
  ) => Promise<InstrumentSamplePackResponse | null>;
  lookaheadMs?: number;
  scheduleIntervalMs?: number;
  maxCachedSamplePacks?: number;
  idleSuspendMs?: number;
}

type SynthCategory =
  | "piano"
  | "plucked"
  | "bowed"
  | "wind"
  | "handpan"
  | "drum";

interface ActiveVoice {
  gainNode: GainNode;
  sources: Array<AudioScheduledSourceNode>;
  endCtxTime: number;
}

interface ScheduledNote {
  trackId: string;
  instrumentId: string;
  instrument?: InstrumentProfile;
  timeMs: number;
  durationMs: number;
  keyIndex: number;
  sourceMidi?: number;
  velocity: number;
}

const MIN_SPEED = 0.5;
const MAX_SPEED = 2.0;
const GAIN_SMOOTH_TAU = 0.015;
const VOICE_FADEOUT_SEC = 0.01;
const DEFAULT_LOOKAHEAD_MS = 140;
const DEFAULT_SCHEDULE_INTERVAL_MS = 25;
export const MAX_CACHED_SAMPLE_PACKS = 6;
const DEFAULT_IDLE_SUSPEND_MS = 15_000;

function clampSpeed(rate: number): number {
  if (!Number.isFinite(rate)) return 1.0;
  return Math.max(MIN_SPEED, Math.min(MAX_SPEED, Math.round(rate * 100) / 100));
}

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function decodeBase64ToArrayBuffer(b64: string): ArrayBuffer {
  const binStr = atob(b64);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return bytes.buffer;
}

function classifyTimbre(
  instrumentId: string,
  inst?: InstrumentProfile
): SynthCategory {
  if (inst?.archetype === "unpitched_8key_percussion") return "drum";
  if (inst?.archetype === "pitched_8key") return "handpan";

  const hint = `${instrumentId} ${inst?.synthTimbre ?? ""} ${inst?.nameEn ?? ""}`.toLowerCase();
  if (
    hint.includes("drum") ||
    hint.includes("percussion") ||
    hint.includes("bell_drum")
  ) {
    return "drum";
  }
  if (
    hint.includes("handpan") ||
    hint.includes("glockenspiel") ||
    hint.includes("chime") ||
    hint.includes("bell") ||
    hint.includes("xylophone") ||
    hint.includes("kalimba")
  ) {
    return "handpan";
  }
  if (
    hint.includes("bowed") ||
    hint.includes("violin") ||
    hint.includes("cello") ||
    hint.includes("erhu")
  ) {
    return "bowed";
  }
  if (
    hint.includes("wind") ||
    hint.includes("flute") ||
    hint.includes("horn") ||
    hint.includes("ocarina") ||
    hint.includes("panflute") ||
    hint.includes("trumpet") ||
    hint.includes("sax") ||
    hint.includes("bugle") ||
    hint.includes("clarinet")
  ) {
    return "wind";
  }
  if (
    hint.includes("pluck") ||
    hint.includes("harp") ||
    hint.includes("guitar") ||
    hint.includes("pipa") ||
    hint.includes("ukulele") ||
    hint.includes("lute") ||
    hint.includes("koto") ||
    hint.includes("mandolin") ||
    hint.includes("banjo")
  ) {
    return "plucked";
  }
  if (inst?.supportsSustain) {
    return "bowed";
  }
  return "piano";
}

function isAudioContextLike(value: unknown): value is AudioContext {
  return (
    typeof value === "object" &&
    value !== null &&
    "createGain" in value &&
    "destination" in value
  );
}

interface CachedSamplePack {
  buffers: Map<number, AudioBuffer>;
  keyGainDb: Map<number, number>;
}

/**
 * Converts an optional relative loudness compensation in dB (clamped to `[-12, +6] dB`)
 * to a linear Web Audio gain multiplier. Missing / non-finite / `0` values fall back to `1.0`.
 */
export function dbToClampedLinearGain(db: number | undefined): number {
  if (db === undefined || !Number.isFinite(db) || db === 0) {
    return 1;
  }
  const clamped = Math.max(-12, Math.min(6, db));
  return Math.pow(10, clamped / 20);
}

/**
 * Multi-track real-time Web Audio audition engine with:
 * - Per-track GainNode for glitch-free live Mute / Solo mixing
 * - Generation-guarded scheduling + 10ms active-voice fadeout on seek/stop/pause/speed change
 * - Cached real WAV sample packs per instrument with relative loudness restoration and Web Audio synth fallback
 * - Mockable AudioContext injection for deterministic unit tests
 */
export class AuditionEngine {
  private ctx: AudioContext | null = null;
  private audioContextFactory: () => AudioContext;
  private samplePackLoader: (
    instrumentId: string
  ) => Promise<InstrumentSamplePackResponse | null>;
  private lookaheadMs: number;
  private scheduleIntervalMs: number;
  private maxCachedSamplePacks: number;
  private idleSuspendMs: number;

  private tracks: AuditionTrack[] = [];
  private sortedNotes: ScheduledNote[] = [];
  private durationMs = 0;
  private targetKey = 0;

  private trackGainNodes = new Map<string, GainNode>();
  private trackMix = new Map<string, TrackMixConfig>();
  private trackGainValues = new Map<string, number>();
  private masterLimiter: DynamicsCompressorNode | null = null;
  private masterLimiterCtx: AudioContext | null = null;

  private samplePackCache = new Map<string, CachedSamplePack>();
  private missingSamplePacks = new Set<string>();
  private samplePackInflight = new Map<string, Promise<boolean>>();

  private activeVoices = new Set<ActiveVoice>();
  private listeners = new Set<(state: AuditionPlaybackState) => void>();

  private playing = false;
  private speed = 1.0;
  private currentTimeMs = 0;
  private generation = 0;

  private anchorCtxTime = 0;
  private anchorSongMs = 0;
  private nextNoteCursor = 0;

  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private idleSuspendTimer: ReturnType<typeof setTimeout> | null = null;
  private rafId: number | null = null;

  constructor(optionsOrCtx?: AuditionEngineOptions | AudioContext) {
    const opts: AuditionEngineOptions = isAudioContextLike(optionsOrCtx)
      ? { audioContext: optionsOrCtx }
      : optionsOrCtx ?? {};

    if (opts.audioContext) {
      this.ctx = opts.audioContext;
    }

    this.audioContextFactory =
      opts.audioContextFactory ??
      (() => {
        const AudioCtxCtor =
          globalThis.AudioContext ||
          (globalThis as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext;
        if (!AudioCtxCtor) {
          throw new Error("Web Audio API is unavailable in this environment");
        }
        return new AudioCtxCtor();
      });

    this.samplePackLoader =
      opts.samplePackLoader ??
      ((instrumentId: string) => {
        if (!isTauriRuntime()) return Promise.resolve(null);
        return loadInstrumentSamplePack(instrumentId);
      });

    this.lookaheadMs = opts.lookaheadMs ?? DEFAULT_LOOKAHEAD_MS;
    this.scheduleIntervalMs =
      opts.scheduleIntervalMs ?? DEFAULT_SCHEDULE_INTERVAL_MS;
    this.maxCachedSamplePacks = Math.max(
      1,
      Math.floor(opts.maxCachedSamplePacks ?? MAX_CACHED_SAMPLE_PACKS)
    );
    this.idleSuspendMs = Math.max(
      0,
      Math.floor(opts.idleSuspendMs ?? DEFAULT_IDLE_SUSPEND_MS)
    );
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = this.audioContextFactory();
    }
    return this.ctx;
  }

  private resumeContextIfSuspended(ctx: AudioContext): void {
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      void Promise.resolve(ctx.resume()).catch(() => {});
    }
  }

  private ensureMasterDestination(ctx: AudioContext): AudioNode {
    if (this.masterLimiter && this.masterLimiterCtx === ctx) {
      return this.masterLimiter;
    }
    this.disconnectMasterLimiter();
    if (typeof ctx.createDynamicsCompressor !== "function") {
      return ctx.destination;
    }
    try {
      const limiter = ctx.createDynamicsCompressor();
      const now = ctx.currentTime;
      const setParam = (param: AudioParam | undefined, val: number) => {
        if (!param) return;
        try {
          if (typeof param.setValueAtTime === "function") {
            param.setValueAtTime(val, now);
          } else {
            param.value = val;
          }
        } catch {
          param.value = val;
        }
      };
      setParam(limiter.threshold, -6);
      setParam(limiter.knee, 10);
      setParam(limiter.ratio, 12);
      setParam(limiter.attack, 0.003);
      setParam(limiter.release, 0.12);
      limiter.connect(ctx.destination);
      this.masterLimiter = limiter;
      this.masterLimiterCtx = ctx;
      return limiter;
    } catch {
      return ctx.destination;
    }
  }

  private disconnectMasterLimiter(): void {
    if (this.masterLimiter) {
      try {
        this.masterLimiter.disconnect();
      } catch {
        // ignore already disconnected master limiter
      }
      this.masterLimiter = null;
      this.masterLimiterCtx = null;
    }
  }

  private ensureTrackGainNode(ctx: AudioContext, trackId: string): GainNode {
    const existing = this.trackGainNodes.get(trackId);
    if (existing) return existing;

    const gainNode = ctx.createGain();
    const initialGain = this.trackGainValues.get(trackId) ?? 1;
    this.setGainImmediate(gainNode, initialGain, ctx.currentTime);
    gainNode.connect(this.ensureMasterDestination(ctx));
    this.trackGainNodes.set(trackId, gainNode);
    return gainNode;
  }

  private setGainImmediate(gainNode: GainNode, value: number, now: number): void {
    try {
      if (typeof gainNode.gain.setValueAtTime === "function") {
        gainNode.gain.setValueAtTime(value, now);
      } else {
        gainNode.gain.value = value;
      }
    } catch {
      gainNode.gain.value = value;
    }
  }

  private setGainSmooth(gainNode: GainNode, value: number, now: number): void {
    try {
      if (typeof gainNode.gain.setTargetAtTime === "function") {
        gainNode.gain.setTargetAtTime(value, now, GAIN_SMOOTH_TAU);
      } else if (typeof gainNode.gain.setValueAtTime === "function") {
        gainNode.gain.setValueAtTime(value, now);
      } else {
        gainNode.gain.value = value;
      }
    } catch {
      gainNode.gain.value = value;
    }
  }

  private disconnectAllTrackGains(): void {
    for (const node of this.trackGainNodes.values()) {
      try {
        node.disconnect();
      } catch {
        // ignore already disconnected nodes
      }
    }
    this.trackGainNodes.clear();
  }

  /**
   * Load or replace the tracks and duration for audition.
   * Preserves playback if called with the same song structure when desired,
   * or cleanly resets cursor if tracks changed.
   */
  load(params: {
    tracks: AuditionTrack[];
    durationMs: number;
    targetKey?: number;
  }): void {
    const wasPlaying = this.playing;
    const prevTime = this.currentTimeMs;

    this.tracks = params.tracks;
    this.targetKey = params.targetKey ?? this.targetKey;

    let maxNoteEnd = 0;
    const flat: ScheduledNote[] = [];
    for (const track of params.tracks) {
      for (const ev of track.events) {
        const end = ev.timeMs + Math.max(50, ev.durationMs);
        if (end > maxNoteEnd) maxNoteEnd = end;
        flat.push({
          trackId: track.id,
          instrumentId: track.instrumentId,
          instrument: track.instrument,
          timeMs: ev.timeMs,
          durationMs: ev.durationMs,
          keyIndex: ev.keyIndex,
          sourceMidi: ev.sourceMidi,
          velocity: ev.velocity,
        });
      }
    }
    flat.sort((a, b) => a.timeMs - b.timeMs);
    this.sortedNotes = flat;
    this.durationMs = Math.max(1000, params.durationMs, maxNoteEnd);

    // Sync mix map from loaded tracks
    const mixRecord: Record<string, TrackMixConfig> = {};
    for (const track of params.tracks) {
      mixRecord[track.id] = {
        muted: Boolean(track.muted),
        solo: Boolean(track.solo),
      };
    }
    this.setTrackMix(mixRecord);

    // Clean stale gain nodes for removed tracks
    const currentTrackIds = new Set(params.tracks.map((tr) => tr.id));
    for (const [id, node] of Array.from(this.trackGainNodes.entries())) {
      if (!currentTrackIds.has(id)) {
        try {
          node.disconnect();
        } catch {
          // ignore
        }
        this.trackGainNodes.delete(id);
      }
    }

    if (prevTime > this.durationMs) {
      this.currentTimeMs = 0;
    }

    if (wasPlaying) {
      this.restartSchedulerFrom(this.currentTimeMs);
    } else {
      this.emitState();
    }
  }

  setTargetKey(targetKey: number): void {
    this.targetKey = ((targetKey % 12) + 12) % 12;
  }

  setTrackMix(mix: Record<string, TrackMixConfig>): void {
    for (const [trackId, cfg] of Object.entries(mix)) {
      this.trackMix.set(trackId, {
        muted: Boolean(cfg.muted),
        solo: Boolean(cfg.solo),
      });
    }

    // Remove mix entries not present in the new map if mix covers known tracks
    const keys = Object.keys(mix);
    for (const existingId of Array.from(this.trackMix.keys())) {
      if (!Object.prototype.hasOwnProperty.call(mix, existingId)) {
        // Keep only tracks still loaded
        if (!this.tracks.some((tr) => tr.id === existingId)) {
          this.trackMix.delete(existingId);
        }
      }
    }

    const activeMixValues =
      keys.length > 0
        ? Object.values(mix)
        : Array.from(this.trackMix.values());
    const anySolo = activeMixValues.some((m) => m.solo);

    const now = this.ctx?.currentTime ?? 0;

    const allTrackIds = new Set<string>([
      ...keys,
      ...this.tracks.map((tr) => tr.id),
    ]);

    for (const trackId of allTrackIds) {
      const cfg = mix[trackId] ?? this.trackMix.get(trackId) ?? {
        muted: false,
        solo: false,
      };
      const target = !cfg.muted && (!anySolo || cfg.solo) ? 1 : 0;
      this.trackGainValues.set(trackId, target);

      const gainNode = this.trackGainNodes.get(trackId);
      if (gainNode && this.ctx) {
        this.setGainSmooth(gainNode, target, now);
      }
    }
  }

  getTrackGain(trackId: string): number {
    return this.trackGainValues.get(trackId) ?? 1;
  }

  getActiveVoiceCount(): number {
    return this.activeVoices.size;
  }

  getCurrentTimeMs(): number {
    if (this.playing && this.ctx) {
      const elapsedSec = Math.max(0, this.ctx.currentTime - this.anchorCtxTime);
      return Math.min(
        this.durationMs,
        this.anchorSongMs + elapsedSec * 1000 * this.speed
      );
    }
    return this.currentTimeMs;
  }

  getDurationMs(): number {
    return this.durationMs;
  }

  getSpeed(): number {
    return this.speed;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  getGeneration(): number {
    return this.generation;
  }

  subscribe(listener: (state: AuditionPlaybackState) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private getSnapshot(): AuditionPlaybackState {
    return {
      playing: this.playing,
      currentTimeMs: this.getCurrentTimeMs(),
      durationMs: this.durationMs,
      speed: this.speed,
    };
  }

  private emitState(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private touchSamplePack(
    instrumentId: string
  ): CachedSamplePack | undefined {
    const existing = this.samplePackCache.get(instrumentId);
    if (!existing) return undefined;
    this.samplePackCache.delete(instrumentId);
    this.samplePackCache.set(instrumentId, existing);
    return existing;
  }

  private setCachedSamplePack(
    instrumentId: string,
    pack: CachedSamplePack
  ): void {
    this.missingSamplePacks.delete(instrumentId);
    if (this.samplePackCache.has(instrumentId)) {
      this.samplePackCache.delete(instrumentId);
    }
    this.samplePackCache.set(instrumentId, pack);
    while (this.samplePackCache.size > this.maxCachedSamplePacks) {
      const oldestKey = this.samplePackCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.samplePackCache.delete(oldestKey);
    }
  }

  getCachedSamplePackCount(): number {
    return this.samplePackCache.size;
  }

  hasCachedSamplePack(instrumentId: string): boolean {
    return this.samplePackCache.has(instrumentId);
  }

  getCachedKeyGainDb(instrumentId: string, keyIndex: number): number {
    return this.samplePackCache.get(instrumentId)?.keyGainDb.get(keyIndex) ?? 0;
  }

  /**
   * Preload and decode real WAV sample pack for an instrument in the background.
   */
  async loadSamplePack(
    instrumentId: string,
    providedPack?: InstrumentSamplePackResponse | null
  ): Promise<boolean> {
    if (!providedPack) {
      if (this.samplePackCache.has(instrumentId)) {
        this.touchSamplePack(instrumentId);
        return true;
      }
      if (this.missingSamplePacks.has(instrumentId)) {
        return false;
      }
    }

    if (!providedPack && this.samplePackInflight.has(instrumentId)) {
      return this.samplePackInflight.get(instrumentId)!;
    }

    const work = (async () => {
      try {
        const pack =
          providedPack !== undefined
            ? providedPack
            : await this.samplePackLoader(instrumentId);
        if (!pack || !pack.keyWavsBase64) {
          this.samplePackCache.delete(instrumentId);
          this.missingSamplePacks.add(instrumentId);
          return false;
        }
        const ctx = this.ensureContext();
        const decodedMap = new Map<number, AudioBuffer>();
        const keyGainDb = new Map<number, number>();
        const entries = Object.entries(pack.keyWavsBase64);
        await Promise.all(
          entries.map(async ([keyStr, b64]) => {
            if (!b64) return;
            const keyIdx = Number(keyStr);
            if (!Number.isFinite(keyIdx)) return;
            try {
              const buf = decodeBase64ToArrayBuffer(b64);
              const audioBuf = await ctx.decodeAudioData(buf.slice(0));
              decodedMap.set(keyIdx, audioBuf);
            } catch {
              // ignore individual broken WAV key
            }
          })
        );
        if (decodedMap.size > 0) {
          if (pack.keyGainDb && Object.keys(pack.keyGainDb).length > 0) {
            for (const [kStr, db] of Object.entries(pack.keyGainDb)) {
              const kIdx = Number(kStr);
              if (Number.isFinite(kIdx) && typeof db === "number" && Number.isFinite(db)) {
                keyGainDb.set(kIdx, Math.max(-12, Math.min(6, db)));
              }
            }
          } else if (
            pack.keyRawPeakDb &&
            typeof pack.referencePeakDb === "number" &&
            Number.isFinite(pack.referencePeakDb)
          ) {
            for (const [kStr, rawDb] of Object.entries(pack.keyRawPeakDb)) {
              const kIdx = Number(kStr);
              if (Number.isFinite(kIdx) && typeof rawDb === "number" && Number.isFinite(rawDb)) {
                const delta = Math.max(-12, Math.min(6, rawDb - pack.referencePeakDb));
                keyGainDb.set(kIdx, delta);
              }
            }
          }
          this.setCachedSamplePack(instrumentId, { buffers: decodedMap, keyGainDb });
          return true;
        }
        this.samplePackCache.delete(instrumentId);
        this.missingSamplePacks.add(instrumentId);
        return false;
      } catch {
        this.samplePackCache.delete(instrumentId);
        this.missingSamplePacks.add(instrumentId);
        return false;
      } finally {
        this.samplePackInflight.delete(instrumentId);
      }
    })();

    if (!providedPack) {
      this.samplePackInflight.set(instrumentId, work);
    }
    return work;
  }

  clearSampleCache(instrumentId?: string): void {
    if (!instrumentId) {
      this.samplePackCache.clear();
      this.missingSamplePacks.clear();
      this.samplePackInflight.clear();
      return;
    }
    this.samplePackCache.delete(instrumentId);
    this.missingSamplePacks.delete(instrumentId);
    this.samplePackInflight.delete(instrumentId);
  }

  private preloadLoadedInstrumentsInBackground(): void {
    const uniqueIds = new Set(this.tracks.map((tr) => tr.instrumentId));
    for (const id of uniqueIds) {
      if (
        !this.samplePackCache.has(id) &&
        !this.missingSamplePacks.has(id) &&
        !this.samplePackInflight.has(id)
      ) {
        void this.loadSamplePack(id);
      }
    }
  }

  async play(): Promise<void> {
    this.clearIdleSuspendTimer();
    const ctx = this.ensureContext();
    this.resumeContextIfSuspended(ctx);

    if (this.currentTimeMs >= this.durationMs) {
      this.currentTimeMs = 0;
    }

    // Ensure every track has its own GainNode wired up with current mix gain
    for (const track of this.tracks) {
      const node = this.ensureTrackGainNode(ctx, track.id);
      const gain = this.trackGainValues.get(track.id) ?? 1;
      this.setGainImmediate(node, gain, ctx.currentTime);
    }

    // Fire-and-forget background WAV loading so playback opens instantly
    this.preloadLoadedInstrumentsInBackground();

    this.playing = true;
    this.restartSchedulerFrom(this.currentTimeMs);
  }

  pause(): void {
    if (this.playing) {
      this.currentTimeMs = this.getCurrentTimeMs();
    }
    this.generation += 1;
    this.clearTimers();
    this.fadeOutAndStopActiveVoices();
    this.playing = false;
    this.scheduleIdleSuspend();
    this.emitState();
  }

  stop(): void {
    this.generation += 1;
    this.clearTimers();
    this.fadeOutAndStopActiveVoices();
    this.playing = false;
    this.currentTimeMs = 0;
    this.anchorSongMs = 0;
    this.nextNoteCursor = 0;
    this.scheduleIdleSuspend();
    this.emitState();
  }

  seek(ms: number): void {
    const clamped = Math.max(
      0,
      Math.min(this.durationMs, Number.isFinite(ms) ? ms : 0)
    );
    const wasPlaying = this.playing;

    this.generation += 1;
    this.clearTimers();
    this.fadeOutAndStopActiveVoices();

    if (this.ctx) {
      this.resumeContextIfSuspended(this.ctx);
    }

    this.currentTimeMs = clamped;
    this.anchorSongMs = clamped;

    if (wasPlaying) {
      this.restartSchedulerFrom(clamped);
    } else {
      this.nextNoteCursor = this.findNoteIndexAt(clamped);
      this.emitState();
    }
  }

  setSpeed(rate: number): void {
    const nextSpeed = clampSpeed(rate);
    const wasPlaying = this.playing;
    const nowMs = this.getCurrentTimeMs();

    this.speed = nextSpeed;
    this.generation += 1;
    this.clearTimers();
    this.fadeOutAndStopActiveVoices();

    this.currentTimeMs = nowMs;
    this.anchorSongMs = nowMs;

    if (wasPlaying) {
      this.restartSchedulerFrom(nowMs);
    } else {
      this.emitState();
    }
  }

  /**
   * Single-key audition preview for AtlasPage and StudioPage drum pad preview.
   */
  async previewKey(
    inst: InstrumentProfile,
    keyIndex: number,
    targetKey = 0,
    durationMs = 380
  ): Promise<void> {
    this.clearIdleSuspendTimer();
    const ctx = this.ensureContext();
    this.resumeContextIfSuspended(ctx);
    await this.loadSamplePack(inst.id);
    const now = ctx.currentTime + 0.008;
    const previewDest = this.ensureMasterDestination(ctx);
    const prevKey = this.targetKey;
    this.targetKey = targetKey;
    try {
      this.spawnVoice(
        ctx,
        previewDest,
        now,
        inst.id,
        inst,
        keyIndex,
        undefined,
        durationMs,
        0.58
      );
    } finally {
      this.targetKey = prevKey;
      if (!this.playing) {
        this.scheduleIdleSuspend();
      }
    }
  }

  dispose(): void {
    this.stop();
    this.clearIdleSuspendTimer();
    this.disconnectAllTrackGains();
    this.disconnectMasterLimiter();
    this.clearSampleCache();
    this.listeners.clear();
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== "closed" && typeof ctx.close === "function") {
      void Promise.resolve(ctx.close()).catch(() => {});
    }
  }

  private clearIdleSuspendTimer(): void {
    if (this.idleSuspendTimer !== null) {
      clearTimeout(this.idleSuspendTimer);
      this.idleSuspendTimer = null;
    }
  }

  private scheduleIdleSuspend(): void {
    this.clearIdleSuspendTimer();
    if (!this.ctx || this.playing || this.idleSuspendMs <= 0) return;
    this.idleSuspendTimer = setTimeout(() => {
      this.idleSuspendTimer = null;
      if (this.playing || !this.ctx) return;
      if (
        this.ctx.state === "running" &&
        typeof this.ctx.suspend === "function"
      ) {
        void Promise.resolve(this.ctx.suspend()).catch(() => {});
      }
    }, this.idleSuspendMs);
  }

  private clearTimers(): void {
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private fadeOutAndStopActiveVoices(): void {
    const now = this.ctx?.currentTime ?? 0;
    const stopAt = now + VOICE_FADEOUT_SEC;

    for (const voice of this.activeVoices) {
      try {
        if (typeof voice.gainNode.gain.cancelScheduledValues === "function") {
          voice.gainNode.gain.cancelScheduledValues(now);
        }
        if (typeof voice.gainNode.gain.setValueAtTime === "function") {
          voice.gainNode.gain.setValueAtTime(
            Math.max(0.0001, voice.gainNode.gain.value || 0.0001),
            now
          );
        }
        if (typeof voice.gainNode.gain.linearRampToValueAtTime === "function") {
          voice.gainNode.gain.linearRampToValueAtTime(0.0001, stopAt);
        }
      } catch {
        // ignore Web Audio automation edge errors
      }

      for (const src of voice.sources) {
        try {
          src.stop(stopAt + 0.002);
        } catch {
          // source may have already stopped
        }
      }
    }

    this.activeVoices.clear();
  }

  private findNoteIndexAt(songMs: number): number {
    let lo = 0;
    let hi = this.sortedNotes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.sortedNotes[mid].timeMs < songMs - 1) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  private restartSchedulerFrom(startSongMs: number): void {
    this.clearIdleSuspendTimer();
    const ctx = this.ensureContext();
    this.resumeContextIfSuspended(ctx);

    this.generation += 1;
    const myGen = this.generation;

    this.clearTimers();
    this.fadeOutAndStopActiveVoices();

    this.anchorSongMs = startSongMs;
    this.anchorCtxTime = ctx.currentTime + 0.015;
    this.currentTimeMs = startSongMs;
    this.nextNoteCursor = this.findNoteIndexAt(startSongMs);

    // Schedule first batch immediately so audio & unit tests see scheduled voices right away
    this.scheduleBatch(myGen);

    this.schedulerTimer = setInterval(() => {
      if (myGen !== this.generation || !this.playing) return;
      this.scheduleBatch(myGen);
    }, this.scheduleIntervalMs);

    if (typeof requestAnimationFrame === "function") {
      const tick = () => {
        if (myGen !== this.generation || !this.playing) return;
        this.emitState();
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    }

    this.emitState();
  }

  private scheduleBatch(expectedGen: number): void {
    if (expectedGen !== this.generation || !this.playing || !this.ctx) return;

    const ctx = this.ctx;
    const nowCtx = ctx.currentTime;
    const nowSongMs = this.getCurrentTimeMs();
    this.currentTimeMs = nowSongMs;

    // Sweep expired voices
    for (const voice of Array.from(this.activeVoices)) {
      if (voice.endCtxTime <= nowCtx) {
        this.activeVoices.delete(voice);
      }
    }

    const horizonSongMs = nowSongMs + this.lookaheadMs * this.speed;

    while (this.nextNoteCursor < this.sortedNotes.length) {
      const note = this.sortedNotes[this.nextNoteCursor];
      if (note.timeMs > horizonSongMs) break;

      const offsetSec = (note.timeMs - this.anchorSongMs) / (1000 * this.speed);
      const whenCtx = Math.max(nowCtx + 0.004, this.anchorCtxTime + offsetSec);
      const scaledDurationMs = Math.max(40, note.durationMs / this.speed);
      const gainLevel = (Math.max(25, note.velocity) / 127) * 0.36;

      const trackGain = this.ensureTrackGainNode(ctx, note.trackId);
      this.spawnVoice(
        ctx,
        trackGain,
        whenCtx,
        note.instrumentId,
        note.instrument,
        note.keyIndex,
        note.sourceMidi,
        scaledDurationMs,
        gainLevel
      );

      this.nextNoteCursor += 1;
    }

    if (nowSongMs >= this.durationMs) {
      this.playing = false;
      this.currentTimeMs = this.durationMs;
      this.clearTimers();
      this.scheduleIdleSuspend();
      this.emitState();
      return;
    }

    this.emitState();
  }

  private registerVoice(voice: ActiveVoice): void {
    this.activeVoices.add(voice);
    const primary = voice.sources[0];
    if (primary) {
      primary.onended = () => {
        this.activeVoices.delete(voice);
        try {
          voice.gainNode.disconnect();
        } catch {
          // ignore
        }
      };
    }
  }

  private spawnVoice(
    ctx: AudioContext,
    destination: AudioNode,
    when: number,
    instrumentId: string,
    inst: InstrumentProfile | undefined,
    keyIndex: number,
    sourceMidi: number | undefined,
    durationMs: number,
    gainLevel: number
  ): void {
    const cachedPack = this.touchSamplePack(instrumentId);
    const sampleBuf = cachedPack?.buffers.get(keyIndex);

    if (sampleBuf) {
      const src = ctx.createBufferSource();
      src.buffer = sampleBuf;
      if (inst?.archetype !== "unpitched_8key_percussion") {
        src.playbackRate.value = Math.pow(2, (this.targetKey % 12) / 12);
      }

      const env = ctx.createGain();
      const holdSec = Math.max(0.08, durationMs / 1000);
      const stopAt = inst?.supportsSustain
        ? when + holdSec + 0.14
        : when + Math.min(3.5, sampleBuf.duration || 1.2);

      const loudnessComp = dbToClampedLinearGain(cachedPack?.keyGainDb.get(keyIndex));
      const effectiveGain = Math.min(1.05, gainLevel * 1.15 * loudnessComp);

      env.gain.setValueAtTime(effectiveGain, when);
      if (inst?.supportsSustain) {
        env.gain.setValueAtTime(effectiveGain, when + holdSec);
        env.gain.linearRampToValueAtTime(0.0001, stopAt);
      }

      src.connect(env);
      env.connect(destination);
      src.start(when);
      if (inst?.supportsSustain) {
        src.stop(stopAt + 0.01);
      }

      this.registerVoice({
        gainNode: env,
        sources: [src],
        endCtxTime: stopAt + 0.02,
      });
      return;
    }

    const category = classifyTimbre(instrumentId, inst);
    if (category === "drum") {
      this.spawnDrumSynth(ctx, destination, when, keyIndex, gainLevel);
      return;
    }

    let midi = sourceMidi ?? 60;
    if (sourceMidi === undefined) {
      if (inst?.archetype === "pitched_8key") {
        const custom = inst.customPitchesC ?? [50, 57, 60, 62, 65, 67, 69, 72];
        midi = (custom[keyIndex] ?? 60) + (this.targetKey % 12);
      } else {
        const baseMidi = inst?.minMidiC ?? 60;
        const offset = MAJOR_SCALE_OFFSETS_15[keyIndex] ?? 0;
        midi = baseMidi + (this.targetKey % 12) + offset;
      }
    }

    const freq = midiToFreq(midi);
    const holdSec = Math.max(0.08, durationMs / 1000);
    const env = ctx.createGain();
    env.connect(destination);

    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.connect(env);

    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const osc2Gain = ctx.createGain();

    let stopAt = when + 0.72;

    switch (category) {
      case "plucked": {
        osc1.type = "triangle";
        osc2.type = "sawtooth";
        osc1.frequency.setValueAtTime(freq, when);
        osc2.frequency.setValueAtTime(freq * 2, when);
        osc2Gain.gain.setValueAtTime(0.18, when);

        filter.frequency.setValueAtTime(Math.min(8000, freq * 6.0), when);
        filter.frequency.exponentialRampToValueAtTime(
          Math.max(260, freq * 1.4),
          when + 0.35
        );

        env.gain.setValueAtTime(0.0001, when);
        env.gain.linearRampToValueAtTime(gainLevel * 1.05, when + 0.005);
        env.gain.exponentialRampToValueAtTime(0.0001, when + 0.65);
        stopAt = when + 0.68;
        break;
      }
      case "bowed": {
        osc1.type = "sawtooth";
        osc2.type = "triangle";
        osc1.frequency.setValueAtTime(freq, when);
        osc2.frequency.setValueAtTime(freq * 2, when);
        osc2Gain.gain.setValueAtTime(0.15, when);

        filter.frequency.setValueAtTime(Math.min(5200, freq * 3.2), when);

        env.gain.setValueAtTime(0.0001, when);
        env.gain.linearRampToValueAtTime(gainLevel * 0.78, when + 0.055);
        env.gain.setValueAtTime(gainLevel * 0.72, when + holdSec);
        env.gain.exponentialRampToValueAtTime(0.0001, when + holdSec + 0.18);
        stopAt = when + holdSec + 0.2;
        break;
      }
      case "wind": {
        osc1.type = "sine";
        osc2.type = "triangle";
        osc1.frequency.setValueAtTime(freq, when);
        osc2.frequency.setValueAtTime(freq * 2, when);
        osc2Gain.gain.setValueAtTime(0.14, when);

        filter.frequency.setValueAtTime(Math.min(4800, freq * 3.8), when);

        env.gain.setValueAtTime(0.0001, when);
        env.gain.linearRampToValueAtTime(gainLevel * 0.85, when + 0.035);
        env.gain.setValueAtTime(gainLevel * 0.78, when + holdSec);
        env.gain.exponentialRampToValueAtTime(0.0001, when + holdSec + 0.14);
        stopAt = when + holdSec + 0.16;
        break;
      }
      case "handpan": {
        osc1.type = "sine";
        osc2.type = "sine";
        osc1.frequency.setValueAtTime(freq, when);
        osc2.frequency.setValueAtTime(freq * 2, when);
        osc2Gain.gain.setValueAtTime(0.28, when);

        filter.frequency.setValueAtTime(Math.min(7200, freq * 5.0), when);

        env.gain.setValueAtTime(0.0001, when);
        env.gain.linearRampToValueAtTime(gainLevel * 0.95, when + 0.007);
        env.gain.exponentialRampToValueAtTime(0.0001, when + 1.05);
        stopAt = when + 1.08;
        break;
      }
      case "piano":
      default: {
        osc1.type = "triangle";
        osc2.type = "sine";
        osc1.frequency.setValueAtTime(freq, when);
        osc2.frequency.setValueAtTime(freq * 2, when);
        osc2Gain.gain.setValueAtTime(0.24, when);

        filter.frequency.setValueAtTime(Math.min(7500, freq * 4.8), when);
        filter.frequency.exponentialRampToValueAtTime(
          Math.max(320, freq * 2.1),
          when + 0.55
        );

        env.gain.setValueAtTime(0.0001, when);
        env.gain.linearRampToValueAtTime(gainLevel, when + 0.008);
        env.gain.exponentialRampToValueAtTime(0.0001, when + 0.75);
        stopAt = when + 0.78;
        break;
      }
    }

    osc1.connect(filter);
    osc2.connect(osc2Gain);
    osc2Gain.connect(filter);

    osc1.start(when);
    osc2.start(when);
    osc1.stop(stopAt);
    osc2.stop(stopAt);

    this.registerVoice({
      gainNode: env,
      sources: [osc1, osc2],
      endCtxTime: stopAt + 0.02,
    });
  }

  private spawnDrumSynth(
    ctx: AudioContext,
    destination: AudioNode,
    when: number,
    keyIndex: number,
    gainLevel: number
  ): void {
    const env = ctx.createGain();
    env.connect(destination);

    if (keyIndex === 0) {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(145, when);
      osc.frequency.exponentialRampToValueAtTime(46, when + 0.12);
      env.gain.setValueAtTime(gainLevel * 1.35, when);
      env.gain.exponentialRampToValueAtTime(0.001, when + 0.22);
      osc.connect(env);
      osc.start(when);
      const stopAt = when + 0.24;
      osc.stop(stopAt);
      this.registerVoice({
        gainNode: env,
        sources: [osc],
        endCtxTime: stopAt + 0.02,
      });
      return;
    }

    if (keyIndex === 1 || keyIndex === 2 || keyIndex === 4 || keyIndex === 5) {
      const dur = keyIndex === 4 ? 0.07 : keyIndex === 5 ? 0.24 : 0.14;
      const sampleRate = ctx.sampleRate || 44100;
      const len = Math.max(1, Math.floor(sampleRate * dur));
      const buf = ctx.createBuffer(1, len, sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < data.length; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      const noise = ctx.createBufferSource();
      noise.buffer = buf;
      const filter = ctx.createBiquadFilter();
      filter.type = keyIndex >= 4 ? "highpass" : "bandpass";
      filter.frequency.value =
        keyIndex >= 4 ? 5200 : keyIndex === 2 ? 1500 : 1050;
      env.gain.setValueAtTime(
        gainLevel * (keyIndex >= 4 ? 0.65 : 1.0),
        when
      );
      env.gain.exponentialRampToValueAtTime(0.001, when + dur);
      noise.connect(filter);
      filter.connect(env);
      noise.start(when);
      const stopAt = when + dur + 0.02;
      noise.stop(stopAt);
      this.registerVoice({
        gainNode: env,
        sources: [noise],
        endCtxTime: stopAt + 0.02,
      });
      return;
    }

    const baseFreq = keyIndex === 3 ? 110 : keyIndex === 6 ? 155 : 210;
    const osc = ctx.createOscillator();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(baseFreq * 1.3, when);
    osc.frequency.exponentialRampToValueAtTime(baseFreq, when + 0.12);
    env.gain.setValueAtTime(gainLevel, when);
    env.gain.exponentialRampToValueAtTime(0.001, when + 0.16);
    osc.connect(env);
    osc.start(when);
    const stopAt = when + 0.18;
    osc.stop(stopAt);
    this.registerVoice({
      gainNode: env,
      sources: [osc],
      endCtxTime: stopAt + 0.02,
    });
  }
}

export const auditionEngine = new AuditionEngine();
