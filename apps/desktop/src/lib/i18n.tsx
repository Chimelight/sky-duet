import React, { createContext, useCallback, useContext, useEffect, useMemo } from "react";
import zhCN from "../locales/zh-CN.json";
import enUS from "../locales/en-US.json";
import type { InstrumentProfile, LocaleMode } from "../types";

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
  低通鼓: "drum.role.lowTom",
  闭镲: "drum.role.closedHat",
  开镲: "drum.role.openHat",
  中通鼓: "drum.role.midTom",
  高通鼓: "drum.role.highTom",
};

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
