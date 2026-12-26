import {
  MAJOR_SCALE_OFFSETS_15,
  type InstrumentProfile,
  type TrackMappingReport,
} from "../types";
import { isTauriRuntime, readSampleWavBase64 } from "./bridge";

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Local Audition Engine:
 * - Prefers user-recorded real game WAV samples (from Auto-Sampler) when available.
 * - Falls back seamlessly to lightweight Web Audio synthesis so Studio audition works immediately.
 */
class AuditionAudioEngine {
  private ctx: AudioContext | null = null;
  private sampleCache = new Map<string, AudioBuffer | null>();
  private timers: number[] = [];
  private activeNodes: AudioNode[] = [];
  private playing = false;
  private rafId: number | null = null;

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext();
    }
    if (this.ctx.state === "suspended") {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  async preloadInstrumentSamples(
    instrumentId: string,
    keyCount: number
  ): Promise<void> {
    if (!isTauriRuntime()) return;
    const ctx = this.ensureContext();
    for (let i = 0; i < keyCount; i++) {
      const cacheKey = `${instrumentId}:${i}`;
      if (this.sampleCache.has(cacheKey)) continue;
      try {
        const b64 = await readSampleWavBase64(instrumentId, i);
        if (!b64) {
          this.sampleCache.set(cacheKey, null);
          continue;
        }
        const binStr = atob(b64);
        const bytes = new Uint8Array(binStr.length);
        for (let j = 0; j < binStr.length; j++) {
          bytes[j] = binStr.charCodeAt(j);
        }
        const audioBuf = await ctx.decodeAudioData(bytes.buffer.slice(0));
        this.sampleCache.set(cacheKey, audioBuf);
      } catch {
        this.sampleCache.set(cacheKey, null);
      }
    }
  }

  clearSampleCache(instrumentId?: string): void {
    if (!instrumentId) {
      this.sampleCache.clear();
      return;
    }
    for (const k of Array.from(this.sampleCache.keys())) {
      if (k.startsWith(`${instrumentId}:`)) {
        this.sampleCache.delete(k);
      }
    }
  }

  async previewKey(
    inst: InstrumentProfile,
    keyIndex: number,
    targetKey: number,
    durationMs = 380
  ): Promise<void> {
    const ctx = this.ensureContext();
    await this.preloadInstrumentSamples(inst.id, inst.keyCount);
    this.triggerSound(ctx, ctx.currentTime + 0.01, inst, keyIndex, targetKey, durationMs, 0.75);
  }

  async startMixdown(
    items: Array<{ report: TrackMappingReport; inst: InstrumentProfile; muted: boolean }>,
    targetKey: number,
    speed: number,
    onProgress: (ms: number, playing: boolean) => void
  ): Promise<void> {
    this.stop();
    const ctx = this.ensureContext();
    const activeItems = items.filter((i) => !i.muted);
    if (activeItems.length === 0) return;

    // Preload any user-recorded samples for active instruments
    await Promise.all(
      activeItems.map((i) => this.preloadInstrumentSamples(i.inst.id, i.inst.keyCount))
    );

    const sp = Math.max(0.25, Math.min(2.0, speed));
    const totalMs =
      Math.max(
        1000,
        ...activeItems.flatMap((i) =>
          i.report.events.map((e) => Math.round((e.timeMs + e.durationMs) / sp))
        )
      ) + 500;

    this.playing = true;
    const startWall = performance.now();
    const baseCtxTime = ctx.currentTime + 0.06;

    // Schedule events in 200ms lookahead batches via timers for smooth long-song playback
    const flatEvents = activeItems.flatMap((item) =>
      item.report.events.map((ev) => ({
        timeMs: ev.timeMs / sp,
        durationMs: ev.durationMs / sp,
        keyIndex: ev.keyIndex,
        velocity: ev.velocity,
        inst: item.inst,
      }))
    );
    flatEvents.sort((a, b) => a.timeMs - b.timeMs);

    for (const ev of flatEvents) {
      const delayMs = Math.max(0, ev.timeMs - 80);
      const timerId = window.setTimeout(() => {
        if (!this.playing) return;
        const when = Math.max(ctx.currentTime + 0.005, baseCtxTime + ev.timeMs / 1000);
        const gain = (Math.max(25, ev.velocity) / 127) * 0.35;
        this.triggerSound(ctx, when, ev.inst, ev.keyIndex, targetKey, ev.durationMs, gain);
      }, delayMs);
      this.timers.push(timerId);
    }

    const endTimer = window.setTimeout(() => {
      this.stop();
      onProgress(totalMs, false);
    }, totalMs + 120);
    this.timers.push(endTimer);

    const tick = () => {
      if (!this.playing) return;
      const elapsed = Math.min(totalMs, performance.now() - startWall);
      onProgress(elapsed, true);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stop(): void {
    this.playing = false;
    for (const id of this.timers) {
      clearTimeout(id);
    }
    this.timers = [];
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    for (const node of this.activeNodes) {
      try {
        node.disconnect();
      } catch {
        // ignore already disconnected
      }
    }
    this.activeNodes = [];
  }

  private triggerSound(
    ctx: AudioContext,
    when: number,
    inst: InstrumentProfile,
    keyIndex: number,
    targetKey: number,
    durationMs: number,
    gainLevel: number
  ): void {
    const cached = this.sampleCache.get(`${inst.id}:${keyIndex}`);
    if (cached) {
      const src = ctx.createBufferSource();
      src.buffer = cached;
      // Transpose recorded C-major sample to current targetKey for pitched instruments
      if (inst.archetype !== "unpitched_8key_percussion") {
        src.playbackRate.value = Math.pow(2, (targetKey % 12) / 12);
      }
      const g = ctx.createGain();
      g.gain.setValueAtTime(gainLevel * 1.2, when);
      src.connect(g);
      g.connect(ctx.destination);
      src.start(when);
      if (inst.supportsSustain) {
        const stopAt = when + Math.max(0.08, durationMs / 1000);
        g.gain.setValueAtTime(gainLevel * 1.2, stopAt);
        g.gain.linearRampToValueAtTime(0.0001, stopAt + 0.12);
        src.stop(stopAt + 0.14);
      }
      this.activeNodes.push(g);
      return;
    }

    if (inst.archetype === "unpitched_8key_percussion") {
      this.synthDrum(ctx, when, keyIndex, gainLevel);
      return;
    }

    let midi = 60;
    if (inst.archetype === "pitched_8key") {
      const custom = inst.customPitchesC ?? [50, 57, 60, 62, 65, 67, 69, 72];
      midi = (custom[keyIndex] ?? 60) + (targetKey % 12);
    } else {
      const offset = MAJOR_SCALE_OFFSETS_15[keyIndex] ?? 0;
      midi = inst.minMidiC + (targetKey % 12) + offset;
    }

    const freq = midiToFreq(midi);
    const osc = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const g = ctx.createGain();

    osc.type = inst.supportsSustain ? "sawtooth" : "triangle";
    osc2.type = "sine";
    osc.frequency.setValueAtTime(freq, when);
    osc2.frequency.setValueAtTime(freq * 2, when);

    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(inst.supportsSustain ? freq * 3.2 : freq * 4.5, when);

    const holdSec = Math.max(0.08, durationMs / 1000);
    g.gain.setValueAtTime(0.0001, when);
    if (inst.supportsSustain) {
      g.gain.linearRampToValueAtTime(gainLevel * 0.75, when + 0.045);
      g.gain.setValueAtTime(gainLevel * 0.7, when + holdSec);
      g.gain.exponentialRampToValueAtTime(0.0001, when + holdSec + 0.18);
    } else {
      g.gain.linearRampToValueAtTime(gainLevel, when + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, when + 0.72);
    }

    const g2 = ctx.createGain();
    g2.gain.value = 0.25;

    osc.connect(filter);
    osc2.connect(g2);
    g2.connect(filter);
    filter.connect(g);
    g.connect(ctx.destination);

    const stopAt = when + (inst.supportsSustain ? holdSec + 0.22 : 0.76);
    osc.start(when);
    osc2.start(when);
    osc.stop(stopAt);
    osc2.stop(stopAt);
    this.activeNodes.push(g);
  }

  private synthDrum(
    ctx: AudioContext,
    when: number,
    keyIndex: number,
    gainLevel: number
  ): void {
    const g = ctx.createGain();
    g.connect(ctx.destination);

    if (keyIndex === 0) {
      // Kick
      const osc = ctx.createOscillator();
      osc.frequency.setValueAtTime(145, when);
      osc.frequency.exponentialRampToValueAtTime(48, when + 0.12);
      g.gain.setValueAtTime(gainLevel * 1.4, when);
      g.gain.exponentialRampToValueAtTime(0.001, when + 0.22);
      osc.connect(g);
      osc.start(when);
      osc.stop(when + 0.24);
    } else if (keyIndex === 1 || keyIndex === 2 || keyIndex === 4 || keyIndex === 5) {
      // Snare / Rim / Hi-hat noise burst
      const dur = keyIndex === 4 ? 0.07 : keyIndex === 5 ? 0.25 : 0.14;
      const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < data.length; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      const noise = ctx.createBufferSource();
      noise.buffer = buf;
      const filter = ctx.createBiquadFilter();
      filter.type = keyIndex >= 4 ? "highpass" : "bandpass";
      filter.frequency.value = keyIndex >= 4 ? 5000 : keyIndex === 2 ? 1400 : 1000;
      g.gain.setValueAtTime(gainLevel * (keyIndex >= 4 ? 0.65 : 1.0), when);
      g.gain.exponentialRampToValueAtTime(0.001, when + dur);
      noise.connect(filter);
      filter.connect(g);
      noise.start(when);
      noise.stop(when + dur + 0.02);
    } else {
      // Toms
      const baseFreq = keyIndex === 3 ? 110 : keyIndex === 6 ? 155 : 210;
      const osc = ctx.createOscillator();
      osc.frequency.setValueAtTime(baseFreq * 1.3, when);
      osc.frequency.exponentialRampToValueAtTime(baseFreq, when + 0.12);
      g.gain.setValueAtTime(gainLevel, when);
      g.gain.exponentialRampToValueAtTime(0.001, when + 0.16);
      osc.connect(g);
      osc.start(when);
      osc.stop(when + 0.18);
    }
    this.activeNodes.push(g);
  }
}

export const auditionEngine = new AuditionAudioEngine();
