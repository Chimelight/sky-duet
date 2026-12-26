import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditionEngine, type AuditionTrack } from "../auditionEngine";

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
  opts?: { muted?: boolean; solo?: boolean; instrumentId?: string }
): AuditionTrack {
  return {
    id,
    muted: opts?.muted ?? false,
    solo: opts?.solo ?? false,
    instrumentId: opts?.instrumentId ?? "piano_standard",
    events,
  };
}

describe("AuditionEngine (V1 & V2)", () => {
  const enginesToDispose: AuditionEngine[] = [];

  afterEach(() => {
    while (enginesToDispose.length > 0) {
      enginesToDispose.pop()?.dispose();
    }
  });

  function createEngine(
    harness: MockAudioContextHarness,
    opts?: { lookaheadMs?: number; scheduleIntervalMs?: number }
  ): AuditionEngine {
    const engine = new AuditionEngine({
      audioContext: harness.ctx,
      samplePackLoader: async () => null,
      lookaheadMs: opts?.lookaheadMs ?? 140,
      scheduleIntervalMs: opts?.scheduleIntervalMs ?? 50,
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
});
