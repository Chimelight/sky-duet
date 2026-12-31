import { describe, expect, it } from "vitest";
import zhCN from "../../locales/zh-CN.json";
import enUS from "../../locales/en-US.json";
import type { PlaybackSnapshot, SamplerProgressEvent } from "../../types";
import type { SupportedLang, TranslationKey } from "../i18n";
import {
  KNOWN_OVERLAY_BANNER_CODES,
  KNOWN_OVERLAY_STATUS_CODES,
  formatOverlayBanner,
  formatPlaybackSnapshotStatus,
  formatSamplerProgress,
  isPlaybackSnapshotEqual,
} from "../playbackSnapshot";

const CJK_RE = /[\u4e00-\u9fff]/;

function makeTranslator(lang: SupportedLang) {
  const dict = (lang === "zh-CN" ? zhCN : enUS) as Record<
    TranslationKey,
    string
  >;
  return (key: TranslationKey, vars?: Record<string, string | number>) => {
    const template = dict[key] ?? key;
    if (!vars) return template;
    return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
      Object.prototype.hasOwnProperty.call(vars, name)
        ? String(vars[name])
        : match
    );
  };
}

function makeSnapshot(
  overrides?: Partial<PlaybackSnapshot>
): PlaybackSnapshot {
  return {
    state: "idle",
    trackName: "Lead Piano",
    instrumentName: "Piano",
    currentMs: 1200,
    totalMs: 30000,
    speed: 1.0,
    activeKeys: [0, 4, 7],
    statusMessage: "Ready",
    ...overrides,
  };
}

describe("isPlaybackSnapshotEqual", () => {
  it("returns true for the same reference or deeply equal snapshots", () => {
    const base = makeSnapshot({
      statusCode: "key_test_pressing",
      statusParams: { current: "1", total: "15", key: "Y" },
    });
    const clone = makeSnapshot({
      activeKeys: [0, 4, 7],
      statusCode: "key_test_pressing",
      statusParams: { current: "1", total: "15", key: "Y" },
    });

    expect(isPlaybackSnapshotEqual(base, base)).toBe(true);
    expect(isPlaybackSnapshotEqual(base, clone)).toBe(true);
    expect(
      isPlaybackSnapshotEqual(
        makeSnapshot({ activeKeys: [] }),
        makeSnapshot({ activeKeys: [] })
      )
    ).toBe(true);
    expect(
      isPlaybackSnapshotEqual(
        makeSnapshot({ statusParams: {} }),
        makeSnapshot({ statusParams: undefined })
      )
    ).toBe(true);
    expect(
      isPlaybackSnapshotEqual(
        makeSnapshot({ statusParams: undefined }),
        makeSnapshot({ statusParams: {} })
      )
    ).toBe(true);
  });

  it("checks own properties safely in statusParams against prototype keys", () => {
    const protoToString = Object.prototype.toString as unknown as string;
    const protoConstructor = Object.prototype.constructor as unknown as string;
    expect(
      isPlaybackSnapshotEqual(
        makeSnapshot({ statusParams: { toString: protoToString } }),
        makeSnapshot({ statusParams: { other: "value" } })
      )
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(
        makeSnapshot({ statusParams: { constructor: protoConstructor } }),
        makeSnapshot({ statusParams: { key: "Y" } })
      )
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(
        makeSnapshot({ statusParams: { toString: "custom" } }),
        makeSnapshot({ statusParams: { toString: "custom" } })
      )
    ).toBe(true);
  });

  it("detects differences in every scalar field including statusCode and statusParams", () => {
    const base = makeSnapshot({
      statusCode: "key_test_pressing",
      statusParams: { current: "1", total: "15", key: "Y" },
    });

    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ state: "playing" }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ trackName: "Harmony" }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ instrumentName: "Harp" }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ currentMs: 1201 }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ totalMs: 31000 }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ speed: 1.25 }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ statusMessage: "Playing" }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(
        base,
        makeSnapshot({
          statusCode: "playing",
          statusParams: { current: "1", total: "15", key: "Y" },
        })
      )
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(
        base,
        makeSnapshot({
          statusCode: "key_test_pressing",
          statusParams: { current: "2", total: "15", key: "U" },
        })
      )
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(
        base,
        makeSnapshot({ statusCode: "key_test_pressing" })
      )
    ).toBe(false);
  });

  it("detects activeKeys length, element value, and order differences", () => {
    const base = makeSnapshot({ activeKeys: [0, 4, 7] });

    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ activeKeys: [0, 4] }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ activeKeys: [0, 4, 7, 11] }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ activeKeys: [0, 4, 8] }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ activeKeys: [4, 0, 7] }))
    ).toBe(false);
    expect(
      isPlaybackSnapshotEqual(base, makeSnapshot({ activeKeys: [] }))
    ).toBe(false);
  });
});

describe("overlay status, banner, and sampler localization helpers", () => {
  const tEn = makeTranslator("en-US");
  const tZh = makeTranslator("zh-CN");

  it("localizes every known overlay statusCode with zero Chinese characters in en-US", () => {
    const sampleParams: Record<string, string> = {
      seconds: "2",
      current: "4",
      total: "15",
      key: "O",
      keyCount: "15",
      error: "WASAPI device disconnected",
      delta: "+1",
      detectedHz: "698",
      targetHz: "349",
    };

    for (const code of KNOWN_OVERLAY_STATUS_CODES) {
      const snap = makeSnapshot({
        statusMessage: "不应泄露的中文原始状态",
        statusCode: code,
        statusParams: sampleParams,
      });

      const enText = formatPlaybackSnapshotStatus(snap, tEn, "en-US");
      const zhText = formatPlaybackSnapshotStatus(snap, tZh, "zh-CN");

      expect(enText.length, `empty en-US status for ${code}`).toBeGreaterThan(0);
      expect(zhText.length, `empty zh-CN status for ${code}`).toBeGreaterThan(0);
      expect(enText, `CJK leaked in en-US for statusCode=${code}`).not.toMatch(
        CJK_RE
      );
      expect(enText).not.toContain("overlay.");
      expect(zhText).not.toContain("overlay.");
    }

    // Even if params.error contains Chinese from a lower platform layer, en-US falls back cleanly
    const cjkErrSnap = makeSnapshot({
      statusMessage: "音频对拍流启动失败：设备不可用",
      statusCode: "armed_stream_failed",
      statusParams: { error: "设备不可用" },
    });
    expect(formatPlaybackSnapshotStatus(cjkErrSnap, tEn, "en-US")).not.toMatch(
      CJK_RE
    );

    // Without statusCode, Chinese statusMessage in en-US falls back to localized state label
    const legacyChineseSnap = makeSnapshot({
      state: "paused",
      statusMessage: "待机中",
      statusCode: undefined,
    });
    expect(formatPlaybackSnapshotStatus(legacyChineseSnap, tEn, "en-US")).toBe(
      "Paused"
    );
    expect(formatPlaybackSnapshotStatus(legacyChineseSnap, tZh, "zh-CN")).toBe(
      "待机中"
    );
  });

  it("localizes every known overlay banner code with zero Chinese characters in en-US", () => {
    const sampleParams: Record<string, string> = {
      process: "Sky.exe",
      keyCount: "15",
      sampleRate: "48000",
      sustain: "true",
      key: "F",
      octave: "4",
      hz: "349.2",
      confidence: "96",
      peak: "0.0002",
      error: "device busy",
      instrument: "常规手鼓",
      instrumentEn: "Drum",
      delta: "+1",
      detectedHz: "698",
      targetHz: "349",
    };

    for (const code of KNOWN_OVERLAY_BANNER_CODES) {
      const enText = formatOverlayBanner(
        {
          text: "不应泄露的中文横幅",
          tone: "info",
          code,
          params: sampleParams,
        },
        tEn,
        "en-US"
      );
      const zhText = formatOverlayBanner(
        {
          text: "不应泄露的中文横幅",
          tone: "info",
          code,
          params: sampleParams,
        },
        tZh,
        "zh-CN"
      );

      expect(enText.length, `empty en-US banner for ${code}`).toBeGreaterThan(0);
      expect(zhText.length, `empty zh-CN banner for ${code}`).toBeGreaterThan(0);
      expect(enText, `CJK leaked in en-US for banner code=${code}`).not.toMatch(
        CJK_RE
      );
      expect(enText).not.toContain("overlay.");
      expect(zhText).not.toContain("overlay.");
    }

    // Verify sustain boolean translation in both true and false cases
    const sustainTrueEn = formatOverlayBanner(
      {
        text: "采音完成：15 键 · 48000Hz（支持延音）",
        tone: "success",
        code: "sampler_completed",
        params: { keyCount: "15", sampleRate: "48000", sustain: "true" },
      },
      tEn,
      "en-US"
    );
    const sustainFalseEn = formatOverlayBanner(
      {
        text: "采音完成：8 键 · 48000Hz（单音衰减）",
        tone: "success",
        code: "sampler_completed",
        params: { keyCount: "8", sampleRate: "48000", sustain: "false" },
      },
      tEn,
      "en-US"
    );
    expect(sustainTrueEn).toContain("Sustain");
    expect(sustainFalseEn).toContain("Decay");
    expect(sustainTrueEn).not.toMatch(CJK_RE);
    expect(sustainFalseEn).not.toMatch(CJK_RE);

    // Fallback with Chinese raw text in en-US never leaks Chinese
    const rawChineseFallback = formatOverlayBanner(
      { text: "未带 code 的中文横幅", tone: "info" },
      tEn,
      "en-US"
    );
    expect(rawChineseFallback).not.toMatch(CJK_RE);

    // Issue #91: calibrate_noisy_audio guides users toward mid-range 15-key melodic instruments
    const noisyZh = formatOverlayBanner(
      {
        text: "",
        tone: "danger",
        code: "calibrate_noisy_audio",
        params: { confidence: "42" },
      },
      tZh,
      "zh-CN"
    );
    const noisyEn = formatOverlayBanner(
      {
        text: "",
        tone: "danger",
        code: "calibrate_noisy_audio",
        params: { confidence: "42" },
      },
      tEn,
      "en-US"
    );
    expect(noisyZh).toContain("15 键乐器");
    expect(noisyEn).toContain("Piano/Harp (mid-range 15-key)");
    expect(noisyEn).not.toMatch(CJK_RE);

    // Issue #75: armed anchor unpitched / invalid pitch / octave mismatch localize cleanly without CJK leak in en-US
    const unpitchedZh = formatOverlayBanner(
      {
        text: "",
        tone: "danger",
        code: "armed_anchor_unpitched",
        params: { instrument: "常规手鼓", instrumentEn: "Drum" },
      },
      tZh,
      "zh-CN"
    );
    const unpitchedEn = formatOverlayBanner(
      {
        text: "",
        tone: "danger",
        code: "armed_anchor_unpitched",
        params: { instrument: "常规手鼓", instrumentEn: "Drum" },
      },
      tEn,
      "en-US"
    );
    const unpitchedEnFallback = formatOverlayBanner(
      {
        text: "",
        tone: "danger",
        code: "armed_anchor_unpitched",
        params: { instrument: "常规手鼓" },
      },
      tEn,
      "en-US"
    );
    expect(unpitchedZh).toContain("常规手鼓");
    expect(unpitchedEn).toContain("Drum");
    expect(unpitchedEn).not.toMatch(CJK_RE);
    expect(unpitchedEnFallback).toContain("Unknown Instrument");
    expect(unpitchedEnFallback).not.toMatch(CJK_RE);

    const mismatchEn = formatOverlayBanner(
      {
        text: "",
        tone: "danger",
        code: "armed_timeout_octave_mismatch",
        params: { delta: "+1", detectedHz: "698", targetHz: "349" },
      },
      tEn,
      "en-US"
    );
    expect(mismatchEn).toContain("+1");
    expect(mismatchEn).toContain("698Hz");
    expect(mismatchEn).not.toMatch(CJK_RE);
  });

  it("localizes sampler progress phases without leaking raw Chinese message in en-US", () => {
    const phases: SamplerProgressEvent[] = [
      {
        instrumentId: "piano_standard",
        currentKey: 0,
        totalKeys: 15,
        phase: "probing",
        message: "正在探测基准八度与延音特性（短按采样）...",
      },
      {
        instrumentId: "piano_standard",
        currentKey: 5,
        totalKeys: 15,
        phase: "sampling",
        message: "正在采音 5/15 键 [P]",
      },
      {
        instrumentId: "piano_standard",
        currentKey: 15,
        totalKeys: 15,
        phase: "done",
        message: "采音完成（15 键 · 48000Hz）",
      },
      {
        instrumentId: "piano_standard",
        currentKey: 3,
        totalKeys: 15,
        phase: "error",
        message: "采音失败",
      },
    ];

    for (const ev of phases) {
      const enText = formatSamplerProgress(ev, tEn);
      const zhText = formatSamplerProgress(ev, tZh);
      expect(enText).not.toMatch(CJK_RE);
      expect(enText).not.toContain("overlay.");
      expect(zhText.length).toBeGreaterThan(0);
    }
  });
});
