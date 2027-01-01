import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import zhCN from "../../locales/zh-CN.json";
import enUS from "../../locales/en-US.json";
import {
  DEFAULT_DRUM_PAD_LABELS,
  DEFAULT_DRUM_STANDARD_PAD_LABELS,
  type InstrumentProfile,
  type LocaleMode,
} from "../../types";
import {
  I18nProvider,
  formatHighlightReason,
  formatKeyTestDoneMessage,
  formatKeyTestStartMessage,
  resolveLang,
  useI18n,
  type I18nContextValue,
  type TranslationKey,
} from "../i18n";

const BANNED_ZH_PHRASES = ["绝不", "彻底", "杜绝", "严丝合缝"] as const;

function extractPlaceholders(template: string): string[] {
  return Array.from(template.matchAll(/\{\{(\w+)\}\}/g), (m) => m[1]).sort();
}

describe("i18n locale dictionaries (V4)", () => {
  const zhKeys = Object.keys(zhCN);
  const enKeys = Object.keys(enUS);
  const zhMap = zhCN as Record<string, string>;
  const enMap = enUS as Record<string, string>;

  it("keeps zh-CN.json and en-US.json key sets and key order 100% identical (500+ keys)", () => {
    expect(zhKeys.length).toBeGreaterThanOrEqual(500);
    expect(enKeys).toEqual(zhKeys);

    for (const key of zhKeys) {
      expect(typeof zhMap[key]).toBe("string");
      expect(typeof enMap[key]).toBe("string");
      expect(zhMap[key].trim().length, `empty zh-CN value for ${key}`).toBeGreaterThan(0);
      expect(enMap[key].trim().length, `empty en-US value for ${key}`).toBeGreaterThan(0);
    }
  });

  it("keeps all {{var}} placeholder sets identical between zh-CN and en-US", () => {
    const mismatches: Array<{ key: string; zh: string[]; en: string[] }> = [];

    for (const key of zhKeys) {
      const zhVars = Array.from(new Set(extractPlaceholders(zhMap[key]))).sort();
      const enVars = Array.from(new Set(extractPlaceholders(enMap[key]))).sort();
      if (JSON.stringify(zhVars) !== JSON.stringify(enVars)) {
        mismatches.push({ key, zh: zhVars, en: enVars });
      }
    }

    expect(mismatches).toEqual([]);
  });

  it("contains no banned absolute words or inline double em-dashes (——) in zh-CN.json", () => {
    const violations: Array<{ key: string; token: string; value: string }> = [];

    for (const key of zhKeys) {
      const val = zhMap[key];
      for (const word of BANNED_ZH_PHRASES) {
        if (val.includes(word)) {
          violations.push({ key, token: word, value: val });
        }
      }
      if (val.includes("——")) {
        violations.push({ key, token: "——", value: val });
      }
    }

    expect(violations).toEqual([]);
  });

  it("contains no stray Chinese characters in en-US.json (except native language label)", () => {
    const leaks: Array<{ key: string; value: string }> = [];

    for (const key of enKeys) {
      if (key === "settings.language.zhCN") continue;
      if (/[\u4e00-\u9fff]/.test(enMap[key])) {
        leaks.push({ key, value: enMap[key] });
      }
    }

    expect(leaks).toEqual([]);
  });

  it("keeps feedback.submitNeedsTokenTooltip aligned with Developer Mode UI navigation", () => {
    expect(zhMap["feedback.submitNeedsTokenTooltip"]).not.toContain(
      "诊断日志与数据目录"
    );
    expect(zhMap["feedback.submitNeedsTokenTooltip"]).toContain("开发者模式");
    expect(zhMap["feedback.submitNeedsTokenTooltip"]).toContain(
      zhMap["settings.devMode.toolboxTitle"]
    );

    expect(enMap["feedback.submitNeedsTokenTooltip"]).not.toContain(
      "Settings → Diagnostics"
    );
    expect(enMap["feedback.submitNeedsTokenTooltip"]).toContain(
      enMap["settings.devMode.title"]
    );
    expect(enMap["feedback.submitNeedsTokenTooltip"]).toContain(
      enMap["settings.devMode.toolboxTitle"]
    );

    expect(zhMap["settings.diag.title"]).toBeUndefined();
    expect(enMap["settings.diag.title"]).toBeUndefined();
  });
});

describe("I18nProvider, useI18n & resolveLang runtime behavior", () => {
  const originalNavigatorLangDescriptor = Object.getOwnPropertyDescriptor(
    window.navigator,
    "language"
  );
  const originalHtmlLang = document.documentElement.lang;

  afterEach(() => {
    cleanup();
    if (originalNavigatorLangDescriptor) {
      Object.defineProperty(
        window.navigator,
        "language",
        originalNavigatorLangDescriptor
      );
    } else {
      delete (window.navigator as { language?: unknown }).language;
    }
    document.documentElement.lang = originalHtmlLang;
    vi.restoreAllMocks();
  });

  function setNavigatorLanguage(lang: string) {
    Object.defineProperty(window.navigator, "language", {
      configurable: true,
      value: lang,
    });
  }

  it("resolves explicit locales and auto-detects navigator.language accurately", () => {
    setNavigatorLanguage("en-US");
    expect(resolveLang("zh-CN")).toBe("zh-CN");
    expect(resolveLang("en-US")).toBe("en-US");
    expect(resolveLang("system")).toBe("en-US");
    expect(resolveLang(undefined)).toBe("en-US");

    setNavigatorLanguage("zh-TW");
    expect(resolveLang("system")).toBe("zh-CN");
    expect(resolveLang(undefined)).toBe("zh-CN");

    setNavigatorLanguage("ZH-CN");
    expect(resolveLang("system")).toBe("zh-CN");

    setNavigatorLanguage("ja-JP");
    expect(resolveLang("system")).toBe("en-US");

    setNavigatorLanguage("");
    expect(resolveLang("system")).toBe("en-US");
  });

  it("throws a clear error when useI18n is called outside I18nProvider", () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const BareConsumer: React.FC = () => {
      useI18n();
      return null;
    };

    expect(() => render(React.createElement(BareConsumer))).toThrow(
      "useI18n must be used within an I18nProvider"
    );
    expect(consoleErrorSpy).toHaveBeenCalled();
  });

  it("syncs document.documentElement.lang, interpolates {{var}}, and falls back cleanly on missing vars/keys", () => {
    let latestCtx: I18nContextValue | null = null;

    const Probe: React.FC = () => {
      const ctx = useI18n();
      latestCtx = ctx;
      return React.createElement(
        "div",
        { "data-testid": "i18n-probe" },
        ctx.t("common.ipcTimeout", { command: "read_logs", seconds: 12 })
      );
    };

    setNavigatorLanguage("zh-CN");
    const { rerender } = render(
      React.createElement(I18nProvider, {
        localeMode: "zh-CN" as LocaleMode,
        children: React.createElement(Probe),
      })
    );

    expect(document.documentElement.lang).toBe("zh-CN");
    expect(screen.getByTestId("i18n-probe")).toHaveTextContent(
      "请求超时（read_logs，等待 12 秒），请稍后重试"
    );
    expect(latestCtx!.lang).toBe("zh-CN");
    expect(latestCtx!.localeMode).toBe("zh-CN");
    // Unmatched placeholder stays intact
    expect(
      latestCtx!.t("common.ipcTimeout", { command: "only_cmd" })
    ).toContain("{{seconds}}");
    // Unknown runtime key falls back to the key string itself
    expect(latestCtx!.t("nonexistent.runtime.key" as TranslationKey)).toBe(
      "nonexistent.runtime.key"
    );

    // Switching locale updates documentElement.lang and translations
    rerender(
      React.createElement(I18nProvider, {
        localeMode: "en-US" as LocaleMode,
        children: React.createElement(Probe),
      })
    );

    expect(document.documentElement.lang).toBe("en-US");
    expect(screen.getByTestId("i18n-probe")).toHaveTextContent(
      "Request timed out (read_logs, waited 12s). Please retry."
    );
    expect(latestCtx!.t("common.keyCount", { count: 15 })).toBe("15-key");

    // Switching to system picks up navigator.language ("zh-CN")
    rerender(
      React.createElement(I18nProvider, {
        localeMode: "system" as LocaleMode,
        children: React.createElement(Probe),
      })
    );
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(latestCtx!.lang).toBe("zh-CN");
  });

  it("formats instrumentName, drumPadLabel, and quietnessLabel across both locales with safe fallbacks", () => {
    let ctx!: I18nContextValue;
    const Capture: React.FC = () => {
      ctx = useI18n();
      return null;
    };

    const fullInst = {
      id: "piano_standard",
      nameZh: "常规钢琴",
      nameEn: "Piano Keyboard",
    } as InstrumentProfile;
    const enOnlyInst = {
      id: "custom_en",
      nameZh: "",
      nameEn: "Custom Synth",
    } as InstrumentProfile;
    const zhOnlyInst = {
      id: "custom_zh",
      nameZh: "自定义笛子",
      nameEn: "",
    } as InstrumentProfile;
    const emptyNameInst = {
      id: "nameless",
      nameZh: "",
      nameEn: "",
    } as InstrumentProfile;

    const { rerender } = render(
      React.createElement(I18nProvider, {
        localeMode: "zh-CN" as LocaleMode,
        children: React.createElement(Capture),
      })
    );

    expect(ctx.instrumentName(fullInst, "fallback")).toBe("常规钢琴");
    expect(ctx.instrumentName(enOnlyInst, "fallback")).toBe("Custom Synth");
    expect(ctx.instrumentName(emptyNameInst, "fallback_id")).toBe(
      "fallback_id"
    );
    expect(ctx.instrumentName(emptyNameInst)).toBe("");
    expect(ctx.instrumentName(null, "missing_id")).toBe("missing_id");
    expect(ctx.instrumentName(undefined)).toBe("");

    expect(ctx.drumPadLabel("底鼓")).toBe("底鼓");
    expect(ctx.drumPadLabel("  军鼓  ")).toBe("军鼓");
    expect(ctx.drumPadLabel("Custom Pad")).toBe("Custom Pad");

    expect(ctx.quietnessLabel("high")).toBe("高");
    expect(ctx.quietnessLabel("  medium_high ")).toBe("中高");
    expect(ctx.quietnessLabel("低")).toBe("低");
    expect(ctx.quietnessLabel("unknown_level")).toBe("unknown_level");

    rerender(
      React.createElement(I18nProvider, {
        localeMode: "en-US" as LocaleMode,
        children: React.createElement(Capture),
      })
    );

    expect(ctx.instrumentName(fullInst, "fallback")).toBe("Piano Keyboard");
    expect(ctx.instrumentName(zhOnlyInst, "fallback")).toBe("自定义笛子");
    expect(ctx.instrumentName(emptyNameInst, "fallback_id")).toBe(
      "fallback_id"
    );
    expect(ctx.instrumentName(emptyNameInst)).toBe("");

    expect(ctx.drumPadLabel("底鼓")).toBe("Kick");
    expect(ctx.drumPadLabel("  军鼓  ")).toBe("Snare");
    expect(ctx.drumPadLabel("Custom Pad")).toBe("Custom Pad");

    expect(ctx.quietnessLabel("high")).toBe("High");
    expect(ctx.quietnessLabel("medium_high")).toBe("Medium-High");
    expect(ctx.quietnessLabel("中")).toBe("Medium");
    expect(ctx.quietnessLabel("低")).toBe("Low");
    expect(ctx.quietnessLabel("unknown_level")).toBe("unknown_level");

    // Issue #113: all default drum pad labels (generic & calibrated drum_standard),
    // highlight reasons, and key-test completion messages have zero CJK leakage in en-US
    const cjkRe = /[\u4e00-\u9fff]/;
    for (const lbl of [
      ...DEFAULT_DRUM_PAD_LABELS,
      ...DEFAULT_DRUM_STANDARD_PAD_LABELS,
    ]) {
      const translated = ctx.drumPadLabel(lbl);
      expect(translated.trim().length).toBeGreaterThan(0);
      expect(translated, `CJK leak for drum label '${lbl}'`).not.toMatch(cjkRe);
    }

    const sampleReasons = [
      "整曲时长已在留影安全窗内，建议完整录制",
      "高复现副歌段落，多轨合奏层次丰满，主旋律活跃抓耳，起止乐句完整",
      "节奏稳定、适合留影录制",
      "未知中文原因兜底测试",
    ];
    for (const reason of sampleReasons) {
      const localized = formatHighlightReason(reason, ctx.t, "en-US");
      expect(localized.trim().length).toBeGreaterThan(0);
      expect(localized, `CJK leak for reason '${reason}'`).not.toMatch(cjkRe);
    }

    const keyTestCases = [
      { completed: true, keyCount: 15, message: "15 键逐键测试完成" },
      { completed: false, keyCount: 15, message: "已取消键位逐键测试" },
      { completed: false, keyCount: 8, message: "已急停并中止键位测试" },
    ];
    for (const tc of keyTestCases) {
      const localized = formatKeyTestDoneMessage(tc, ctx.t, "en-US");
      expect(localized.trim().length).toBeGreaterThan(0);
      expect(localized, `CJK leak for keyTest '${tc.message}'`).not.toMatch(cjkRe);
    }

    // Backend clamps delay_sec (e.g. 3 -> 1s or 0s); en-US start banner must reflect actual seconds
    expect(
      formatKeyTestStartMessage(
        "已切回游戏并启动 15 键逐键测试，将在 1 秒后依次轻按各键",
        "15",
        ctx.t,
        "en-US"
      )
    ).toBe("Key test starting in 1s...");
    expect(
      formatKeyTestStartMessage(
        "已切回游戏并开始 8 键逐键测试",
        "8",
        ctx.t,
        "en-US"
      )
    ).toBe("8-key sequence test started");
    expect(
      formatKeyTestStartMessage(
        "Key test starting in 2s...",
        "15",
        ctx.t,
        "en-US"
      )
    ).toBe("Key test starting in 2s...");
    expect(
      formatKeyTestStartMessage(
        "已切回游戏并启动 15 键逐键测试，将在 1 秒后依次轻按各键",
        "15",
        ctx.t,
        "zh-CN"
      )
    ).toBe("已切回游戏并启动 15 键逐键测试，将在 1 秒后依次轻按各键");
  });
});
