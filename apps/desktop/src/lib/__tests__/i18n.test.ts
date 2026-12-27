import { describe, expect, it } from "vitest";
import zhCN from "../../locales/zh-CN.json";
import enUS from "../../locales/en-US.json";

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
