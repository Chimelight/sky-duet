import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuditionEngine,
  dbToClampedLinearGain,
  type AuditionTrack,
} from "../auditionEngine";
import {
  DEFAULT_GM_DRUM_MAP,
  deriveGmDrumMapFromPadLabels,
  getDefaultDrumPadLabels,
  getDefaultGmDrumMap,
  type InstrumentProfile,
} from "../../types";

interface TargetCall {
  target: number;
  startTime: number;
  timeConstant: number;
}

interface ValueCall {
  value: number;
  startTime: number;
}

interface MockAudioParam {
  value: number;
  targetCalls: TargetCall[];
  valueCalls: ValueCall[];
  setValueAtTime: ReturnType<typeof vi.fn>;
  setTargetAtTime: ReturnType<typeof vi.fn>;
  linearRampToValueAtTime: ReturnType<typeof vi.fn>;
  exponentialRampToValueAtTime: ReturnType<typeof vi.fn>;
  cancelScheduledValues: ReturnType<typeof vi.fn>;
}

interface MockGainNode {
  gain: MockAudioParam;
  connectedTo: unknown[];
  disconnected: boolean;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

interface MockSourceNode {
  kind: "oscillator" | "buffer";
  type?: OscillatorType;
  frequency?: MockAudioParam;
  buffer?: AudioBuffer | null;
  playbackRate?: { value: number };
  startedAt: number | null;
  stoppedAt: number | null;
  stopCallCount: number;
  onended: (() => void) | null;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

interface MockAudioContextHarness {
  ctx: AudioContext;
  state: AudioContextState;
  currentTime: number;
  resumeSpy: ReturnType<typeof vi.fn>;
  suspendSpy: ReturnType<typeof vi.fn>;
  closeSpy: ReturnType<typeof vi.fn>;
  gainNodes: MockGainNode[];
  trackGainNodes: MockGainNode[];
  sources: MockSourceNode[];
  setCurrentTime: (sec: number) => void;
}

function createMockAudioParam(initialValue = 1): MockAudioParam {
  const param: MockAudioParam = {
    value: initialValue,
    targetCalls: [],
    valueCalls: [],
    setValueAtTime: vi.fn((value: number, startTime: number) => {
      param.value = value;
      param.valueCalls.push({ value, startTime });
      return param;
    }),
    setTargetAtTime: vi.fn(
      (target: number, startTime: number, timeConstant: number) => {
        param.value = target;
        param.targetCalls.push({ target, startTime, timeConstant });
        return param;
      }
    ),
    linearRampToValueAtTime: vi.fn((value: number) => {
      param.value = value;
      return param;
    }),
    exponentialRampToValueAtTime: vi.fn((value: number) => {
      param.value = value;
      return param;
    }),
    cancelScheduledValues: vi.fn(() => param),
  };
  return param;
}

function createMockAudioContext(
  initialState: AudioContextState = "running"
): MockAudioContextHarness {
  const destination = { __isDestination: true } as unknown as AudioDestinationNode;
  const gainNodes: MockGainNode[] = [];
  const trackGainNodes: MockGainNode[] = [];
  const sources: MockSourceNode[] = [];

  const harness: MockAudioContextHarness = {
    ctx: null as unknown as AudioContext,
    state: initialState,
    currentTime: 0,
    resumeSpy: vi.fn(),
    suspendSpy: vi.fn(),
    closeSpy: vi.fn(),
    gainNodes,
    trackGainNodes,
    sources,
    setCurrentTime(sec: number) {
      harness.currentTime = sec;
    },
  };

  harness.resumeSpy.mockImplementation(() => {
    harness.state = "running";
    return Promise.resolve();
  });

  harness.suspendSpy.mockImplementation(() => {
    harness.state = "suspended";
    return Promise.resolve();
  });

  harness.closeSpy.mockImplementation(() => {
    harness.state = "closed";
    return Promise.resolve();
  });

  const ctx = {
    get state(): AudioContextState {
      return harness.state;
    },
    get currentTime(): number {
      return harness.currentTime;
    },
    sampleRate: 44100,
    destination,
    resume: harness.resumeSpy,
    suspend: harness.suspendSpy,
    close: harness.closeSpy,
    createGain: vi.fn(() => {
      const node: MockGainNode = {
        gain: createMockAudioParam(1),
        connectedTo: [],
        disconnected: false,
        connect: vi.fn((dest: unknown) => {
          node.connectedTo.push(dest);
          if (dest === destination) {
            trackGainNodes.push(node);
          }
          return dest;
        }),
        disconnect: vi.fn(() => {
          node.disconnected = true;
        }),
      };
      gainNodes.push(node);
      return node;
    }),
    createOscillator: vi.fn(() => {
      const osc: MockSourceNode = {
        kind: "oscillator",
        type: "sine",
        frequency: createMockAudioParam(440),
        startedAt: null,
        stoppedAt: null,
        stopCallCount: 0,
        onended: null,
        connect: vi.fn((dest: unknown) => dest),
        disconnect: vi.fn(),
        start: vi.fn((when = 0) => {
          osc.startedAt = when;
        }),
        stop: vi.fn((when = 0) => {
          osc.stoppedAt = when;
          osc.stopCallCount += 1;
        }),
      };
      sources.push(osc);
      return osc;
    }),
    createBiquadFilter: vi.fn(() => ({
      type: "lowpass" as BiquadFilterType,
      frequency: createMockAudioParam(1000),
      connect: vi.fn((dest: unknown) => dest),
      disconnect: vi.fn(),
    })),
    createBuffer: vi.fn(
      (channels: number, length: number, sampleRate: number) => {
        const channelData = Array.from(
          { length: channels },
          () => new Float32Array(length)
        );
        return {
          numberOfChannels: channels,
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: (ch: number) => channelData[ch],
        };
      }
    ),
    createBufferSource: vi.fn(() => {
      const src: MockSourceNode = {
        kind: "buffer",
        buffer: null,
        playbackRate: { value: 1 },
        startedAt: null,
        stoppedAt: null,
        stopCallCount: 0,
        onended: null,
        connect: vi.fn((dest: unknown) => dest),
        disconnect: vi.fn(),
        start: vi.fn((when = 0) => {
          src.startedAt = when;
        }),
        stop: vi.fn((when = 0) => {
          src.stoppedAt = when;
          src.stopCallCount += 1;
        }),
      };
      sources.push(src);
      return src;
    }),
    decodeAudioData: vi.fn(async () => ({
      duration: 0.5,
      length: 22050,
      numberOfChannels: 1,
      sampleRate: 44100,
      getChannelData: () => new Float32Array(22050),
    })),
  };

  harness.ctx = ctx as unknown as AudioContext;
  return harness;
}

function makeTrack(
  id: string,
  events: AuditionTrack["events"],
  opts?: {
    muted?: boolean;
    solo?: boolean;
    instrumentId?: string;
    instrument?: InstrumentProfile;
  }
): AuditionTrack {
  return {
    id,
    muted: opts?.muted ?? false,
    solo: opts?.solo ?? false,
    instrumentId: opts?.instrumentId ?? "piano_standard",
    instrument: opts?.instrument,
    events,
  };
}

function makeInstrument(
  overrides: Partial<InstrumentProfile> & { id: string }
): InstrumentProfile {
  return {
    nameZh: overrides.id,
    nameEn: overrides.id,
    archetype: "melody_15key_nonsustain",
    keyCount: 15,
    baseOctave: 4,
    minMidiC: 60,
    maxMidiC: 84,
    supportsSustain: false,
    recommendedRoles: ["melody"],
    synthTimbre: "piano",
    verifiedOnSteam: true,
    ...overrides,
  };
}

describe("AuditionEngine (V1 & V2)", () => {
  const enginesToDispose: AuditionEngine[] = [];

  afterEach(() => {
    while (enginesToDispose.length > 0) {
      enginesToDispose.pop()?.dispose();
    }
    vi.useRealTimers();
  });

  function createEngine(
    harness: MockAudioContextHarness,
    opts?: {
      lookaheadMs?: number;
      scheduleIntervalMs?: number;
      maxCachedSamplePacks?: number;
      idleSuspendMs?: number;
      samplePackLoader?: (
        instrumentId: string
      ) => Promise<{
        instrumentId: string;
        sampleRate: number;
        keyWavsBase64: Record<number, string>;
      } | null>;
    }
  ): AuditionEngine {
    const engine = new AuditionEngine({
      audioContext: harness.ctx,
      samplePackLoader: opts?.samplePackLoader ?? (async () => null),
      lookaheadMs: opts?.lookaheadMs ?? 140,
      scheduleIntervalMs: opts?.scheduleIntervalMs ?? 50,
      maxCachedSamplePacks: opts?.maxCachedSamplePacks,
      idleSuspendMs: opts?.idleSuspendMs,
    });
    enginesToDispose.push(engine);
    return engine;
  }

  it("V1: live mute immediately drives target GainNode toward 0 and multi-solo toggles restore unmuted tracks to 1 while keeping muted tracks at 0", async () => {
    const harness = createMockAudioContext("running");
    const engine = createEngine(harness);

    engine.load({
      durationMs: 8000,
      targetKey: 0,
      tracks: [
        makeTrack("t1", [{ timeMs: 0, durationMs: 300, keyIndex: 0, velocity: 96 }]),
        makeTrack("t2", [{ timeMs: 0, durationMs: 300, keyIndex: 4, velocity: 96 }]),
        makeTrack("t3", [{ timeMs: 0, durationMs: 300, keyIndex: 7, velocity: 96 }]),
        makeTrack(
          "t4",
          [{ timeMs: 0, durationMs: 300, keyIndex: 11, velocity: 96 }],
          { muted: true }
        ),
      ],
    });

    await engine.play();

    // play() wires one dedicated track GainNode -> ctx.destination per track in load order
    expect(harness.trackGainNodes).toHaveLength(4);
    const [gainT1, gainT2, gainT3, gainT4] = harness.trackGainNodes;

    expect(engine.getTrackGain("t1")).toBe(1);
    expect(engine.getTrackGain("t2")).toBe(1);
    expect(engine.getTrackGain("t3")).toBe(1);
    expect(engine.getTrackGain("t4")).toBe(0);
    expect(gainT4.gain.value).toBe(0);

    // 1. Mid-playback: mute t1 -> target track GainNode immediately ramps toward 0 via setTargetAtTime
    engine.setTrackMix({
      t1: { muted: true, solo: false },
      t2: { muted: false, solo: false },
      t3: { muted: false, solo: false },
      t4: { muted: true, solo: false },
    });

    expect(engine.getTrackGain("t1")).toBe(0);
    expect(gainT1.gain.setTargetAtTime).toHaveBeenCalled();
    expect(gainT1.gain.targetCalls.at(-1)?.target).toBe(0);
    expect(gainT2.gain.targetCalls.at(-1)?.target).toBe(1);
    expect(gainT3.gain.targetCalls.at(-1)?.target).toBe(1);
    expect(gainT4.gain.targetCalls.at(-1)?.target).toBe(0);

    // Unmute t1 before testing dual-solo matrix (t4 remains muted throughout)
    engine.setTrackMix({
      t1: { muted: false, solo: false },
      t2: { muted: false, solo: false },
      t3: { muted: false, solo: false },
      t4: { muted: true, solo: false },
    });
    expect(gainT1.gain.targetCalls.at(-1)?.target).toBe(1);

    // 2. Enable solo on TWO tracks simultaneously (t1 & t2)
    engine.setTrackMix({
      t1: { muted: false, solo: true },
      t2: { muted: false, solo: true },
      t3: { muted: false, solo: false },
      t4: { muted: true, solo: false },
    });

    expect(engine.getTrackGain("t1")).toBe(1);
    expect(engine.getTrackGain("t2")).toBe(1);
    expect(engine.getTrackGain("t3")).toBe(0);
    expect(engine.getTrackGain("t4")).toBe(0);
    expect(gainT1.gain.targetCalls.at(-1)?.target).toBe(1);
    expect(gainT2.gain.targetCalls.at(-1)?.target).toBe(1);
    expect(gainT3.gain.targetCalls.at(-1)?.target).toBe(0);
    expect(gainT4.gain.targetCalls.at(-1)?.target).toBe(0);

    // 3. Cancel solo on t1 first (only t2 remains soloed)
    engine.setTrackMix({
      t1: { muted: false, solo: false },
      t2: { muted: false, solo: true },
      t3: { muted: false, solo: false },
      t4: { muted: true, solo: false },
    });

    expect(engine.getTrackGain("t1")).toBe(0);
    expect(engine.getTrackGain("t2")).toBe(1);
    expect(engine.getTrackGain("t3")).toBe(0);
    expect(engine.getTrackGain("t4")).toBe(0);
    expect(gainT1.gain.targetCalls.at(-1)?.target).toBe(0);
    expect(gainT2.gain.targetCalls.at(-1)?.target).toBe(1);

    // 4. Cancel solo on t2 -> all unmuted tracks restore gain 1, muted t4 stays 0
    engine.setTrackMix({
      t1: { muted: false, solo: false },
      t2: { muted: false, solo: false },
      t3: { muted: false, solo: false },
      t4: { muted: true, solo: false },
    });

    expect(engine.getTrackGain("t1")).toBe(1);
    expect(engine.getTrackGain("t2")).toBe(1);
    expect(engine.getTrackGain("t3")).toBe(1);
    expect(engine.getTrackGain("t4")).toBe(0);
    expect(gainT1.gain.targetCalls.at(-1)?.target).toBe(1);
    expect(gainT2.gain.targetCalls.at(-1)?.target).toBe(1);
    expect(gainT3.gain.targetCalls.at(-1)?.target).toBe(1);
    expect(gainT4.gain.targetCalls.at(-1)?.target).toBe(0);
  });

  it("V2: consecutive seeks stop and clear stale voices without overlap, clamp speed to [0.5, 2.0], rescale scheduling at 1.5x, and resume suspended AudioContext on play()", async () => {
    const harness = createMockAudioContext("suspended");
    const engine = createEngine(harness, { lookaheadMs: 300 });

    engine.load({
      durationMs: 10_000,
      targetKey: 0,
      tracks: [
        makeTrack("lead", [
          { timeMs: 0, durationMs: 250, keyIndex: 0, velocity: 100 },
          { timeMs: 150, durationMs: 250, keyIndex: 2, velocity: 100 },
          { timeMs: 1000, durationMs: 250, keyIndex: 4, velocity: 100 },
          { timeMs: 2000, durationMs: 250, keyIndex: 7, velocity: 100 },
        ]),
      ],
    });

    // Suspended AudioContext must be resumed before playback begins
    expect(harness.state).toBe("suspended");
    await engine.play();
    expect(harness.resumeSpy).toHaveBeenCalledTimes(1);
    expect(harness.state).toBe("running");

    // Notes at 0ms and 150ms are within 300ms lookahead -> 2 active voices (4 oscillators)
    expect(engine.getActiveVoiceCount()).toBe(2);
    const initialSources = [...harness.sources];
    expect(initialSources.length).toBe(4);
    const note1StartAt1x = initialSources[0].startedAt!;
    const note2StartAt1x = initialSources[2].startedAt!;
    expect(note2StartAt1x - note1StartAt1x).toBeCloseTo(0.15, 4);

    // Consecutive seek() 3 times: 1000ms -> 2000ms -> 5000ms (quiet region with no notes within lookahead)
    engine.seek(1000);
    expect(engine.getCurrentTimeMs()).toBe(1000);
    // All sources from initial playback must have been explicitly stopped on seek
    for (const src of initialSources) {
      expect(src.stopCallCount).toBeGreaterThanOrEqual(2); // initial scheduled stop + fadeout stop
      expect(src.stoppedAt).toBeLessThanOrEqual(harness.currentTime + 0.02);
    }

    engine.seek(2000);
    expect(engine.getCurrentTimeMs()).toBe(2000);

    const sourcesBeforeThirdSeek = [...harness.sources];
    engine.seek(5000);
    expect(engine.getCurrentTimeMs()).toBe(5000);
    expect(engine.getActiveVoiceCount()).toBe(0);
    for (const src of sourcesBeforeThirdSeek) {
      expect(src.stopCallCount).toBeGreaterThanOrEqual(2);
      expect(src.stoppedAt).toBeLessThanOrEqual(harness.currentTime + 0.02);
    }

    // Speed clamping: 0.1 -> 0.5, 5.0 -> 2.0
    engine.setSpeed(0.1);
    expect(engine.getSpeed()).toBe(0.5);

    engine.setSpeed(5.0);
    expect(engine.getSpeed()).toBe(2.0);

    // Set speed to 1.5x and seek back to 0ms -> note scheduling interval rescales by 1 / 1.5
    const sourceCountBeforeSpeedTest = harness.sources.length;
    engine.setSpeed(1.5);
    expect(engine.getSpeed()).toBe(1.5);

    harness.setCurrentTime(1.0);
    engine.seek(0);
    expect(engine.getCurrentTimeMs()).toBe(0);

    const newSources = harness.sources.slice(sourceCountBeforeSpeedTest);
    // 2 notes (0ms & 150ms) scheduled -> 2 voices (4 oscillators)
    expect(newSources.length).toBe(4);
    const note1StartAt15x = newSources[0].startedAt!;
    const note2StartAt15x = newSources[2].startedAt!;
    // 150ms at 1.5x speed = 100ms = 0.100s
    expect(note2StartAt15x - note1StartAt15x).toBeCloseTo(0.1, 4);
  });

  it("enforces strict LRU eviction on samplePackCache with configurable maxCachedSamplePacks", async () => {
    const harness = createMockAudioContext("running");
    const loaderSpy = vi.fn(async (instrumentId: string) => ({
      instrumentId,
      sampleRate: 44100,
      // minimal valid base64 payload (decoded by mock decodeAudioData)
      keyWavsBase64: { 0: "UklGRg==" },
    }));
    const engine = createEngine(harness, {
      maxCachedSamplePacks: 3,
      samplePackLoader: loaderSpy,
    });

    await engine.loadSamplePack("inst_1");
    await engine.loadSamplePack("inst_2");
    await engine.loadSamplePack("inst_3");
    expect(engine.getCachedSamplePackCount()).toBe(3);

    // Touch inst_1 so inst_2 becomes the least-recently-used entry
    await engine.loadSamplePack("inst_1");
    expect(loaderSpy).toHaveBeenCalledTimes(3);

    // Loading inst_4 and inst_5 must evict inst_2 and inst_3 (keeping inst_1, inst_4, inst_5)
    await engine.loadSamplePack("inst_4");
    await engine.loadSamplePack("inst_5");
    expect(engine.getCachedSamplePackCount()).toBe(3);
    expect(engine.hasCachedSamplePack("inst_1")).toBe(true);
    expect(engine.hasCachedSamplePack("inst_2")).toBe(false);
    expect(engine.hasCachedSamplePack("inst_3")).toBe(false);
    expect(engine.hasCachedSamplePack("inst_4")).toBe(true);
    expect(engine.hasCachedSamplePack("inst_5")).toBe(true);

    // Reloading evicted inst_2 requires invoking loaderSpy again
    await engine.loadSamplePack("inst_2");
    expect(loaderSpy).toHaveBeenCalledTimes(6);
    expect(engine.getCachedSamplePackCount()).toBe(3);
    expect(engine.hasCachedSamplePack("inst_1")).toBe(false);
  });

  it("automatically suspends AudioContext after idle timeout on stop() and leaves zero active timers/RAF", async () => {
    vi.useFakeTimers();
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    globalThis.cancelAnimationFrame = vi.fn((id: number) => {
      rafCallbacks.delete(id);
    });

    try {
      const harness = createMockAudioContext("running");
      const engine = createEngine(harness, {
        idleSuspendMs: 50,
        scheduleIntervalMs: 25,
      });

      engine.load({
        durationMs: 4000,
        targetKey: 0,
        tracks: [
          makeTrack("t1", [
            { timeMs: 0, durationMs: 200, keyIndex: 0, velocity: 96 },
          ]),
        ],
      });

      await engine.play();
      expect(engine.isPlaying()).toBe(true);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      expect(rafCallbacks.size).toBe(1);

      engine.stop();
      expect(engine.isPlaying()).toBe(false);
      expect(engine.getActiveVoiceCount()).toBe(0);
      expect(rafCallbacks.size).toBe(0);
      expect(harness.suspendSpy).not.toHaveBeenCalled();

      // Advance past idleSuspendMs (50ms) -> ctx.suspend() fires and all timers drain to 0
      vi.advanceTimersByTime(60);
      expect(harness.suspendSpy).toHaveBeenCalledTimes(1);
      expect(harness.state).toBe("suspended");
      expect(vi.getTimerCount()).toBe(0);
      expect(rafCallbacks.size).toBe(0);

      // Next play() resumes the suspended context again
      await engine.play();
      expect(harness.resumeSpy).toHaveBeenCalledTimes(1);
      expect(harness.state).toBe("running");
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    }
  });

  it("dispose() clears sample caches, timers, track gains, listeners, and closes AudioContext", async () => {
    vi.useFakeTimers();
    const harness = createMockAudioContext("running");
    const engine = createEngine(harness, {
      idleSuspendMs: 50,
      samplePackLoader: async (instrumentId) => ({
        instrumentId,
        sampleRate: 44100,
        keyWavsBase64: { 0: "UklGRg==" },
      }),
    });

    const listener = vi.fn();
    engine.subscribe(listener);
    await engine.loadSamplePack("inst_a");
    await engine.loadSamplePack("inst_b");
    expect(engine.getCachedSamplePackCount()).toBe(2);

    engine.load({
      durationMs: 2000,
      targetKey: 0,
      tracks: [
        makeTrack("t1", [
          { timeMs: 0, durationMs: 200, keyIndex: 0, velocity: 96 },
        ]),
      ],
    });
    await engine.play();
    expect(harness.trackGainNodes).toHaveLength(1);

    engine.dispose();
    expect(engine.isPlaying()).toBe(false);
    expect(engine.getActiveVoiceCount()).toBe(0);
    expect(engine.getCachedSamplePackCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(harness.trackGainNodes[0].disconnected).toBe(true);
    expect(harness.closeSpy).toHaveBeenCalledTimes(1);
    expect(harness.state).toBe("closed");

    // Subsequent stop/state changes do not notify cleared listeners
    const callsAfterDispose = listener.mock.calls.length;
    engine.pause();
    expect(listener.mock.calls.length).toBe(callsAfterDispose);
  });

  it("plays cached WAV sample packs with targetKey pitch scaling, sustain fadeout, unpitched percussion bypass, and previewKey()", async () => {
    vi.useFakeTimers();
    const harness = createMockAudioContext("running");
    const loaderSpy = vi.fn(async (instrumentId: string) => {
      if (instrumentId === "missing_inst") return null;
      return {
        instrumentId,
        sampleRate: 44100,
        keyWavsBase64: { 0: "UklGRg==", 1: "UklGRg==" },
      };
    });
    const engine = createEngine(harness, {
      idleSuspendMs: 40,
      samplePackLoader: loaderSpy,
    });

    // Concurrent inflight loads for the same instrument deduplicate to 1 loader call
    const [ok1, ok2] = await Promise.all([
      engine.loadSamplePack("violin_sustain"),
      engine.loadSamplePack("violin_sustain"),
    ]);
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(loaderSpy).toHaveBeenCalledTimes(1);

    // Missing packs are cached negatively until clearSampleCache(id) invalidates them
    expect(await engine.loadSamplePack("missing_inst")).toBe(false);
    expect(await engine.loadSamplePack("missing_inst")).toBe(false);
    expect(loaderSpy).toHaveBeenCalledTimes(2);
    engine.clearSampleCache("missing_inst");
    expect(await engine.loadSamplePack("missing_inst")).toBe(false);
    expect(loaderSpy).toHaveBeenCalledTimes(3);

    const sustainViolin = makeInstrument({
      id: "violin_sustain",
      archetype: "melody_15key_sustain",
      supportsSustain: true,
      synthTimbre: "bowed",
    });
    const drumInst = makeInstrument({
      id: "drum_kit",
      archetype: "unpitched_8key_percussion",
      keyCount: 8,
      supportsSustain: false,
      synthTimbre: "drum",
    });

    await engine.loadSamplePack("drum_kit");
    engine.setTargetKey(12 + 2); // wraps to +2 semitones (D)
    engine.load({
      durationMs: 2000,
      tracks: [
        makeTrack(
          "strings",
          [{ timeMs: 0, durationMs: 400, keyIndex: 0, velocity: 100 }],
          { instrumentId: "violin_sustain", instrument: sustainViolin }
        ),
        makeTrack(
          "drums",
          [{ timeMs: 0, durationMs: 150, keyIndex: 1, velocity: 110 }],
          { instrumentId: "drum_kit", instrument: drumInst }
        ),
      ],
    });

    await engine.play();
    const bufSources = harness.sources.filter((s) => s.kind === "buffer");
    expect(bufSources).toHaveLength(2);
    // Pitched sustain instrument transposes playbackRate by 2^(2/12) and schedules explicit stop
    expect(bufSources[0].playbackRate?.value).toBeCloseTo(
      Math.pow(2, 2 / 12),
      4
    );
    expect(bufSources[0].stopCallCount).toBe(1);
    // Unpitched percussion keeps playbackRate = 1 without forced sustain stop
    expect(bufSources[1].playbackRate?.value).toBe(1);
    expect(bufSources[1].stopCallCount).toBe(0);

    // Voice onended removes voice from activeVoices and disconnects its gain node
    const countBeforeEnd = engine.getActiveVoiceCount();
    bufSources[0].onended?.();
    expect(engine.getActiveVoiceCount()).toBe(countBeforeEnd - 1);

    engine.stop();
    // previewKey() plays a single key at the requested targetKey and restores previous targetKey
    const beforePreviewCount = harness.sources.length;
    await engine.previewKey(sustainViolin, 0, 5, 300);
    const previewSrc = harness.sources[beforePreviewCount];
    expect(previewSrc.kind).toBe("buffer");
    expect(previewSrc.playbackRate?.value).toBeCloseTo(Math.pow(2, 5 / 12), 4);
    // Idle suspend fires after preview when engine is not playing
    vi.advanceTimersByTime(50);
    expect(harness.suspendSpy).toHaveBeenCalledTimes(1);
  });

  it("synthesizes all fallback timbre families (plucked, bowed, wind, handpan, and drum kick/noise/tom keys)", async () => {
    const harness = createMockAudioContext("running");
    const engine = createEngine(harness, { lookaheadMs: 500 });

    const harp = makeInstrument({
      id: "harp_basic",
      nameEn: "Harp",
      synthTimbre: "plucked",
    });
    const cello = makeInstrument({
      id: "cello_sustained",
      nameEn: "Cello",
      supportsSustain: true,
      synthTimbre: "bowed",
    });
    const flute = makeInstrument({
      id: "flute_wind",
      nameEn: "Flute",
      synthTimbre: "wind",
    });
    const handpan = makeInstrument({
      id: "handpan_8",
      nameEn: "Handpan",
      archetype: "pitched_8key",
      keyCount: 8,
      customPitchesC: [50, 57, 60, 62, 65, 67, 69, 72],
      synthTimbre: "handpan",
    });
    const drum = makeInstrument({
      id: "drum_8key",
      nameEn: "Drum",
      archetype: "unpitched_8key_percussion",
      keyCount: 8,
      synthTimbre: "drum",
    });

    engine.load({
      durationMs: 2000,
      targetKey: 0,
      tracks: [
        makeTrack(
          "harp",
          [{ timeMs: 0, durationMs: 250, keyIndex: 0, velocity: 90 }],
          { instrumentId: harp.id, instrument: harp }
        ),
        makeTrack(
          "cello",
          [{ timeMs: 20, durationMs: 350, keyIndex: 2, velocity: 95 }],
          { instrumentId: cello.id, instrument: cello }
        ),
        makeTrack(
          "flute",
          [{ timeMs: 40, durationMs: 300, keyIndex: 4, velocity: 85 }],
          { instrumentId: flute.id, instrument: flute }
        ),
        makeTrack(
          "handpan",
          [{ timeMs: 60, durationMs: 300, keyIndex: 1, velocity: 90 }],
          { instrumentId: handpan.id, instrument: handpan }
        ),
        makeTrack(
          "drum",
          [
            { timeMs: 80, durationMs: 120, keyIndex: 0, velocity: 100 }, // kick (osc)
            { timeMs: 100, durationMs: 120, keyIndex: 1, velocity: 100 }, // snare (noise)
            { timeMs: 120, durationMs: 120, keyIndex: 4, velocity: 100 }, // closed hat (highpass noise)
            { timeMs: 140, durationMs: 120, keyIndex: 5, velocity: 100 }, // open hat (longer noise)
            { timeMs: 160, durationMs: 120, keyIndex: 3, velocity: 100 }, // low tom (triangle osc)
            { timeMs: 180, durationMs: 120, keyIndex: 6, velocity: 100 }, // mid tom (triangle osc)
            { timeMs: 200, durationMs: 120, keyIndex: 7, velocity: 100 }, // high tom (triangle osc)
          ],
          { instrumentId: drum.id, instrument: drum }
        ),
      ],
    });

    await engine.play();

    // 4 melodic voices (2 oscs each = 8) + 4 osc drums (kick + 3 toms) = 12 oscillators; 3 noise drums = 3 buffer sources
    const oscSources = harness.sources.filter((s) => s.kind === "oscillator");
    const noiseSources = harness.sources.filter((s) => s.kind === "buffer");
    expect(oscSources).toHaveLength(12);
    expect(noiseSources).toHaveLength(3);
    expect(engine.getActiveVoiceCount()).toBe(11);
  });

  it("handles pause/resume, paused seek/speed/NaN clamping, live track reload cleanup, and natural end-of-song completion", async () => {
    vi.useFakeTimers();
    const harness = createMockAudioContext("running");
    const engine = createEngine(harness, {
      lookaheadMs: 140,
      scheduleIntervalMs: 25,
      idleSuspendMs: 50,
    });

    const snapshots: Array<{ playing: boolean; currentTimeMs: number; speed: number }> = [];
    const unsubscribe = engine.subscribe((s) =>
      snapshots.push({
        playing: s.playing,
        currentTimeMs: s.currentTimeMs,
        speed: s.speed,
      })
    );

    engine.load({
      durationMs: 1200,
      targetKey: 0,
      tracks: [
        makeTrack("t1", [{ timeMs: 0, durationMs: 200, keyIndex: 0, velocity: 90 }]),
        makeTrack("t2", [{ timeMs: 100, durationMs: 200, keyIndex: 4, velocity: 90 }]),
      ],
    });
    expect(engine.getDurationMs()).toBe(1200);

    // Paused seek & setSpeed (including non-finite fallback to 1.0) keep playing=false
    engine.seek(300);
    expect(engine.isPlaying()).toBe(false);
    expect(engine.getCurrentTimeMs()).toBe(300);
    engine.setSpeed(Number.NaN);
    expect(engine.getSpeed()).toBe(1.0);
    engine.setSpeed(1.25);
    expect(engine.getSpeed()).toBe(1.25);
    expect(engine.isPlaying()).toBe(false);

    // Play, advance 0.2s (= 250ms at 1.25x -> 550ms), then pause
    await engine.play();
    const genAfterPlay = engine.getGeneration();
    harness.setCurrentTime(0.215); // anchorCtxTime was 0.015
    engine.pause();
    expect(engine.isPlaying()).toBe(false);
    expect(engine.getCurrentTimeMs()).toBeCloseTo(550, 0);
    expect(engine.getGeneration()).toBeGreaterThan(genAfterPlay);

    // Reload while playing: removes stale t2 GainNode and resets cursor when past new durationMs
    await engine.play();
    expect(harness.trackGainNodes).toHaveLength(2);
    const t2GainNode = harness.trackGainNodes[1];
    engine.seek(1100);
    engine.load({
      durationMs: 1000,
      tracks: [
        makeTrack("t1", [{ timeMs: 0, durationMs: 150, keyIndex: 0, velocity: 90 }]),
      ],
    });
    expect(t2GainNode.disconnected).toBe(true);
    expect(engine.getCurrentTimeMs()).toBe(0);
    expect(engine.isPlaying()).toBe(true);

    // Advance clock past durationMs (1000ms at 1.25x = 0.8s) -> scheduler finishes naturally
    harness.setCurrentTime(harness.currentTime + 1.5);
    vi.advanceTimersByTime(30);
    expect(engine.isPlaying()).toBe(false);
    expect(engine.getCurrentTimeMs()).toBe(1000);

    // Idle suspend fires after natural completion
    vi.advanceTimersByTime(60);
    expect(harness.suspendSpy).toHaveBeenCalledTimes(1);

    // Calling play() when currentTimeMs >= durationMs automatically restarts from 0ms
    await engine.play();
    expect(engine.isPlaying()).toBe(true);
    expect(engine.getCurrentTimeMs()).toBe(0);

    unsubscribe();
    expect(snapshots.length).toBeGreaterThan(0);
  });

  it("restores per-key relative loudness from manifest keyGainDb and smoothly falls back to 0 dB for legacy packs", async () => {
    expect(dbToClampedLinearGain(undefined)).toBe(1);
    expect(dbToClampedLinearGain(0)).toBe(1);
    expect(dbToClampedLinearGain(Number.NaN)).toBe(1);
    expect(dbToClampedLinearGain(-6)).toBeCloseTo(Math.pow(10, -6 / 20), 4);
    expect(dbToClampedLinearGain(-24)).toBeCloseTo(Math.pow(10, -12 / 20), 4); // clamped at -12 dB
    expect(dbToClampedLinearGain(18)).toBeCloseTo(Math.pow(10, 6 / 20), 4); // clamped at +6 dB

    const harness = createMockAudioContext("running");
    const engine = createEngine(harness);

    // 1. Sample pack WITH keyGainDb metadata: key 0 (+3 dB), key 1 (-6 dB), key 2 (missing -> 0 dB)
    const loaded = await engine.loadSamplePack("violin_triumph", {
      instrumentId: "violin_triumph",
      sampleRate: 48000,
      keyWavsBase64: { 0: "UklGRg==", 1: "UklGRg==", 2: "UklGRg==" },
      keyGainDb: { 0: 3, 1: -6 },
      referencePeakDb: -12,
    });
    expect(loaded).toBe(true);
    expect(engine.getCachedKeyGainDb("violin_triumph", 0)).toBe(3);
    expect(engine.getCachedKeyGainDb("violin_triumph", 1)).toBe(-6);
    expect(engine.getCachedKeyGainDb("violin_triumph", 2)).toBe(0);

    const violin = makeInstrument({ id: "violin_triumph", supportsSustain: true });
    const prevGainCount = harness.gainNodes.length;
    await engine.previewKey(violin, 0, 0, 300);
    const loudGain = harness.gainNodes[prevGainCount].gain.valueCalls[0]?.value ?? 0;
    const prevGainCount2 = harness.gainNodes.length;
    await engine.previewKey(violin, 1, 0, 300);
    const quietGain = harness.gainNodes[prevGainCount2].gain.valueCalls[0]?.value ?? 0;
    const prevGainCount3 = harness.gainNodes.length;
    await engine.previewKey(violin, 2, 0, 300);
    const neutralGain = harness.gainNodes[prevGainCount3].gain.valueCalls[0]?.value ?? 0;

    expect(loudGain).toBeGreaterThan(neutralGain);
    expect(quietGain).toBeLessThan(neutralGain);
    expect(quietGain / neutralGain).toBeCloseTo(Math.pow(10, -6 / 20), 2);

    // 2. Legacy sample pack WITHOUT keyGainDb falls back cleanly to 0 dB (1.0x multiplier)
    await engine.loadSamplePack("piano_standard", {
      instrumentId: "piano_standard",
      sampleRate: 48000,
      keyWavsBase64: { 0: "UklGRg==" },
    });
    expect(engine.getCachedKeyGainDb("piano_standard", 0)).toBe(0);

    // 3. Explicit empty keyGainDb ({}) falls back cleanly to keyRawPeakDb - referencePeakDb
    await engine.loadSamplePack("flute_standard", {
      instrumentId: "flute_standard",
      sampleRate: 48000,
      keyWavsBase64: { 0: "UklGRg==", 1: "UklGRg==" },
      keyGainDb: {},
      keyRawPeakDb: { 0: -9, 1: -18 },
      referencePeakDb: -12,
    });
    expect(engine.getCachedKeyGainDb("flute_standard", 0)).toBe(3);
    expect(engine.getCachedKeyGainDb("flute_standard", 1)).toBe(-6);
  });

  it("exposes calibrated drum_standard 8-key defaults while preserving generic/drum_fortune defaults", () => {
    const stdMap = getDefaultGmDrumMap("drum_standard");
    expect(stdMap[36]).toBe(0); // Kick
    expect(stdMap[45]).toBe(1); // Mid Tom
    expect(stdMap[48]).toBe(2); // High Tom
    expect(stdMap[38]).toBe(3); // Snare / Rim
    expect(stdMap[39]).toBe(4); // High Click
    expect(stdMap[42]).toBe(5); // Closed Hi-Hat
    expect(stdMap[46]).toBe(6); // Open Hi-Hat / Splash
    expect(stdMap[49]).toBe(7); // Bell Crash
    expect(getDefaultDrumPadLabels("drum_standard")[3]).toBe("军鼓/边击");
    expect(
      deriveGmDrumMapFromPadLabels(
        getDefaultDrumPadLabels("drum_standard"),
        "drum_standard"
      )
    ).toEqual(stdMap);
    // Even if one pad is customized on drum_standard, Chinese aliases keep closed hi-hat & high click intact
    const customStdLabels = [...getDefaultDrumPadLabels("drum_standard")];
    customStdLabels[0] = "底鼓(定制)";
    const derivedCustom = deriveGmDrumMapFromPadLabels(
      customStdLabels,
      "drum_standard"
    );
    expect(derivedCustom[42]).toBe(5); // 闭踩镲 -> pad 5
    expect(derivedCustom[39]).toBe(4); // 高音敲击 -> pad 4

    // Generic / drum_fortune defaults align with Rust instruments.rs (51 -> 7, no drift)
    expect(DEFAULT_GM_DRUM_MAP[51]).toBe(7);
    expect(DEFAULT_GM_DRUM_MAP[55]).toBeUndefined();
    expect(getDefaultGmDrumMap("drum_fortune")).toEqual(DEFAULT_GM_DRUM_MAP);
    expect(getDefaultGmDrumMap("drum_prophecy")).toEqual(DEFAULT_GM_DRUM_MAP);
  });

  it("inserts master DynamicsCompressorNode soft limiter before ctx.destination, clamps +6 dB previewKey gain, and cleans up on dispose (#113)", async () => {
    const harness = createMockAudioContext("running");
    const createdCompressors: Array<{
      threshold: MockAudioParam;
      knee: MockAudioParam;
      ratio: MockAudioParam;
      attack: MockAudioParam;
      release: MockAudioParam;
      connectedTo: unknown[];
      disconnected: boolean;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];

    (
      harness.ctx as unknown as {
        createDynamicsCompressor?: () => unknown;
      }
    ).createDynamicsCompressor = vi.fn(() => {
      const comp = {
        threshold: createMockAudioParam(-24),
        knee: createMockAudioParam(30),
        ratio: createMockAudioParam(12),
        attack: createMockAudioParam(0.003),
        release: createMockAudioParam(0.25),
        connectedTo: [] as unknown[],
        disconnected: false,
        connect: vi.fn((dest: unknown) => {
          comp.connectedTo.push(dest);
          return dest;
        }),
        disconnect: vi.fn(() => {
          comp.disconnected = true;
        }),
      };
      createdCompressors.push(comp);
      return comp;
    });

    const engine = createEngine(harness);
    await engine.loadSamplePack("loud_piano", {
      instrumentId: "loud_piano",
      sampleRate: 48000,
      keyWavsBase64: { 0: "UklGRg==" },
      keyGainDb: { 0: 6 },
      referencePeakDb: -12,
    });

    const inst = makeInstrument({ id: "loud_piano" });
    const prevGainCount = harness.gainNodes.length;
    await engine.previewKey(inst, 0, 0, 300);

    // Master limiter created once and wired straight to ctx.destination
    expect(createdCompressors).toHaveLength(1);
    const limiter = createdCompressors[0];
    expect(limiter.connectedTo).toContain(harness.ctx.destination);
    expect(limiter.threshold.value).toBe(-6);
    expect(limiter.ratio.value).toBe(12);

    // Preview voice connects to master limiter and clamps max gain <= 1.05 (0.85 * 1.05 = 0.8925 < 1.0)
    const previewEnv = harness.gainNodes[prevGainCount];
    expect(previewEnv.connectedTo).toContain(limiter);
    const appliedGain = previewEnv.gain.valueCalls[0]?.value ?? 0;
    expect(appliedGain).toBeCloseTo(1.05, 5);

    // Multi-track playback also routes through the same master limiter (no duplicate compressors)
    engine.load({
      durationMs: 1000,
      tracks: [
        makeTrack("t1", [{ timeMs: 0, durationMs: 200, keyIndex: 0, velocity: 127 }], {
          instrumentId: "loud_piano",
          instrument: inst,
        }),
      ],
    });
    await engine.play();
    expect(createdCompressors).toHaveLength(1);
    expect(
      harness.gainNodes.some((g) => g.connectedTo.includes(limiter))
    ).toBe(true);

    // Dispose disconnects master limiter cleanly
    engine.dispose();
    expect(limiter.disconnected).toBe(true);
  });
});
