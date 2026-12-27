import { describe, expect, it } from "vitest";
import {
  LEGACY_INSTRUMENT_ALIASES,
  resolveCanonicalInstrumentId,
  resolveInstrument,
} from "../instrumentResolve";

describe("instrumentResolve (Issue #30)", () => {
  const instruments = [
    { id: "guitar_rhythm", nameZh: "节奏吉他", nameEn: "Rhythm Guitar" },
    { id: "harp_fledgling", nameZh: "雏鸟竖琴", nameEn: "Fledgling Harp" },
    { id: "drum_fortune", nameZh: "幸运鼓", nameEn: "Fortune Drum" },
    { id: "piano_standard", nameZh: "常规钢琴", nameEn: "Piano Keyboard" },
    { id: "flute_transverse", nameZh: "横笛", nameEn: "Transverse Flute" },
  ];
  const instMap = new Map(instruments.map((i) => [i.id, i]));

  it("normalizes all 5 legacy instrument aliases to canonical IDs", () => {
    expect(LEGACY_INSTRUMENT_ALIASES).toEqual({
      piano_rhythm: "guitar_rhythm",
      harp_bass: "harp_fledgling",
      drum_large: "drum_fortune",
      synth_keyboard: "piano_standard",
      oboe: "flute_transverse",
    });

    expect(resolveCanonicalInstrumentId("piano_rhythm")).toBe("guitar_rhythm");
    expect(resolveCanonicalInstrumentId("harp_bass")).toBe("harp_fledgling");
    expect(resolveCanonicalInstrumentId("drum_large")).toBe("drum_fortune");
    expect(resolveCanonicalInstrumentId("synth_keyboard")).toBe("piano_standard");
    expect(resolveCanonicalInstrumentId("oboe")).toBe("flute_transverse");

    for (const [legacyId, canonicalId] of Object.entries(
      LEGACY_INSTRUMENT_ALIASES
    )) {
      const resolved = resolveInstrument(instMap, legacyId);
      expect(resolved?.id).toBe(canonicalId);
    }
  });

  it("resolves known canonical IDs directly", () => {
    expect(resolveCanonicalInstrumentId("piano_standard")).toBe("piano_standard");
    expect(resolveInstrument(instMap, "piano_standard")?.nameEn).toBe(
      "Piano Keyboard"
    );
    expect(resolveInstrument(instMap, "  flute_transverse  ")?.id).toBe(
      "flute_transverse"
    );
  });

  it("handles unknown, empty, null, and undefined IDs safely", () => {
    expect(resolveCanonicalInstrumentId("unknown_inst")).toBe("unknown_inst");
    expect(resolveCanonicalInstrumentId("")).toBe("");
    expect(resolveCanonicalInstrumentId("   ")).toBe("");
    expect(resolveCanonicalInstrumentId(null)).toBe("");
    expect(resolveCanonicalInstrumentId(undefined)).toBe("");

    expect(resolveInstrument(instMap, "unknown_inst")).toBeUndefined();
    expect(resolveInstrument(instMap, "")).toBeUndefined();
    expect(resolveInstrument(instMap, null)).toBeUndefined();
    expect(resolveInstrument(instMap, undefined)).toBeUndefined();
  });

  it("handles whitespace-padded legacy aliases and missing canonical targets", () => {
    expect(resolveCanonicalInstrumentId("  drum_large  ")).toBe("drum_fortune");
    expect(resolveInstrument(instMap, "  drum_large  ")?.id).toBe(
      "drum_fortune"
    );

    const partialMap = new Map([["piano_standard", instruments[3]]]);
    expect(resolveInstrument(partialMap, "drum_large")).toBeUndefined();
  });
});
