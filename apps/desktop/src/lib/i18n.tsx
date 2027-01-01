import React, { createContext, useCallback, useContext, useEffect, useMemo } from "react";
import zhCN from "../locales/zh-CN.json";
import enUS from "../locales/en-US.json";
import type { InstrumentProfile, KeyTestDoneEvent, LocaleMode } from "../types";

export type SupportedLang = "zh-CN" | "en-US";
export type TranslationKey = keyof typeof zhCN;

const ZH_DICT: Record<TranslationKey, string> = zhCN;
const EN_DICT: Record<TranslationKey, string> = enUS;

// Compile-time guard: fails `tsc` if en-US.json has any extra key absent from zh-CN.json
type _EnHasNoExtraKeys = Exclude<keyof typeof enUS, TranslationKey> extends never
  ? true
  : never;
const _EN_EXTRA_KEY_GUARD: _EnHasNoExtraKeys = true;
void _EN_EXTRA_KEY_GUARD;

const DICTS: Record<SupportedLang, Record<TranslationKey, string>> = {
  "zh-CN": ZH_DICT,
  "en-US": EN_DICT,
};

const DRUM_ROLE_KEY_MAP: Record<string, TranslationKey> = {
  底鼓: "drum.role.kick",
  军鼓: "drum.role.snare",
  鼓边: "drum.role.rim",
  "鼓边/拍手": "drum.role.rimClap",
  低通鼓: "drum.role.lowTom",
  闭镲: "drum.role.closedHat",
  闭踩镲: "drum.role.closedPedalHat",
  开镲: "drum.role.openHat",
  "开镲/吊镲": "drum.role.openHatCrash",
  "开镲/碎镲": "drum.role.openHatSplash",
  中通鼓: "drum.role.midTom",
  高通鼓: "drum.role.highTom",
  "军鼓/边击": "drum.role.snareRim",
  高音敲击: "drum.role.highClick",
  铃声重镲: "drum.role.bellCrash",
};

const HIGHLIGHT_REASON_TAG_MAP: Record<string, TranslationKey> = {
  "整曲时长已在留影安全窗内，建议完整录制": "studio.highlight.reason.fullSongSafe",
  高复现副歌段落: "studio.highlight.reason.chorus",
  多轨合奏层次丰满: "studio.highlight.reason.richness",
  主旋律活跃抓耳: "studio.highlight.reason.density",
  起止乐句完整: "studio.highlight.reason.boundary",
  "节奏稳定、适合留影录制": "studio.highlight.reason.steady",
};

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

export function formatHighlightReason(
  rawReason: string,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
  lang: SupportedLang
): string {
  const trimmed = rawReason.trim();
  if (!trimmed) return "";
  if (lang === "zh-CN") return trimmed;

  const exactKey = HIGHLIGHT_REASON_TAG_MAP[trimmed];
  if (exactKey) return t(exactKey);

  const parts = trimmed
    .split(/[，,]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length > 0 && parts.every((part) => part in HIGHLIGHT_REASON_TAG_MAP)) {
    return parts
      .map((part) => t(HIGHLIGHT_REASON_TAG_MAP[part]))
      .join(t("studio.highlight.reason.separator"));
  }

  return CJK_CHAR_RE.test(trimmed)
    ? t("studio.highlight.reason.steady")
    : trimmed;
}

export function formatKeyTestStartMessage(
  rawMsg: string,
  grid: "15" | "8",
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
  lang: SupportedLang
): string {
  const trimmed = rawMsg.trim();
  if (lang === "zh-CN") {
    return trimmed || t("settings.keybinds.testStartedNow", { keyCount: Number(grid) });
  }
  if (trimmed && !CJK_CHAR_RE.test(trimmed)) {
    return trimmed;
  }
  const secMatch = trimmed.match(/(\d+)\s*秒/);
  if (secMatch) {
    const seconds = Number(secMatch[1]);
    if (Number.isFinite(seconds) && seconds > 0) {
      return t("overlay.status.keyTestCountdown", { seconds });
    }
  }
  const keyMatch = trimmed.match(/(\d+)\s*键/);
  const keyCount = keyMatch ? Number(keyMatch[1]) : Number(grid);
  return t("settings.keybinds.testStartedNow", { keyCount });
}

export function formatKeyTestDoneMessage(
  done: Pick<KeyTestDoneEvent, "completed" | "keyCount" | "message">,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
  lang: SupportedLang
): string {
  const trimmed = (done.message ?? "").trim();
  if (lang === "zh-CN") {
    return (
      trimmed ||
      (done.completed
        ? t("overlay.status.keyTestCompleted", { keyCount: done.keyCount })
        : t("overlay.status.keyTestStopped"))
    );
  }
  if (done.completed) {
    return t("overlay.status.keyTestCompleted", { keyCount: done.keyCount });
  }
  if (trimmed.includes("取消") || /cancel/i.test(trimmed)) {
    return t("overlay.status.keyTestCancelled");
  }
  if (trimmed.includes("急停") || trimmed.includes("中止") || /stop/i.test(trimmed)) {
    return t("overlay.status.keyTestStopped");
  }
  if (trimmed && !CJK_CHAR_RE.test(trimmed)) {
    return trimmed;
  }
  return t("overlay.status.keyTestStopped");
}

const QUIETNESS_KEY_MAP: Record<string, TranslationKey> = {
  high: "common.quietness.high",
  medium_high: "common.quietness.mediumHigh",
  medium: "common.quietness.medium",
  low: "common.quietness.low",
  高: "common.quietness.high",
  中高: "common.quietness.mediumHigh",
  中: "common.quietness.medium",
  低: "common.quietness.low",
};

export function resolveLang(localeMode: LocaleMode | undefined): SupportedLang {
  if (localeMode === "zh-CN" || localeMode === "en-US") {
    return localeMode;
  }
  const navLang =
    typeof navigator !== "undefined" ? (navigator.language || "").toLowerCase() : "";
  return navLang.startsWith("zh") ? "zh-CN" : "en-US";
}

export interface I18nContextValue {
  lang: SupportedLang;
  localeMode: LocaleMode;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  instrumentName: (
    inst: InstrumentProfile | undefined | null,
    fallbackId?: string
  ) => string;
  drumPadLabel: (rawLabel: string) => string;
  quietnessLabel: (rawQuietness: string) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

interface I18nProviderProps {
  localeMode: LocaleMode;
  children: React.ReactNode;
}

export const I18nProvider: React.FC<I18nProviderProps> = ({
  localeMode,
  children,
}) => {
  const lang = useMemo(() => resolveLang(localeMode), [localeMode]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = lang;
    }
  }, [lang]);

  const t = useCallback(
    (key: TranslationKey, vars?: Record<string, string | number>): string => {
      const template = DICTS[lang][key] ?? ZH_DICT[key] ?? key;
      if (!vars) return template;
      return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
        Object.prototype.hasOwnProperty.call(vars, name)
          ? String(vars[name])
          : match
      );
    },
    [lang]
  );

  const instrumentName = useCallback(
    (
      inst: InstrumentProfile | undefined | null,
      fallbackId?: string
    ): string => {
      if (!inst) return fallbackId ?? "";
      return lang === "zh-CN"
        ? inst.nameZh || inst.nameEn || fallbackId || ""
        : inst.nameEn || inst.nameZh || fallbackId || "";
    },
    [lang]
  );

  const drumPadLabel = useCallback(
    (rawLabel: string): string => {
      const key = DRUM_ROLE_KEY_MAP[rawLabel.trim()];
      return key ? t(key) : rawLabel;
    },
    [t]
  );

  const quietnessLabel = useCallback(
    (rawQuietness: string): string => {
      const key = QUIETNESS_KEY_MAP[rawQuietness.trim()];
      return key ? t(key) : rawQuietness;
    },
    [t]
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      lang,
      localeMode,
      t,
      instrumentName,
      drumPadLabel,
      quietnessLabel,
    }),
    [lang, localeMode, t, instrumentName, drumPadLabel, quietnessLabel]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used within an I18nProvider");
  }
  return ctx;
}
