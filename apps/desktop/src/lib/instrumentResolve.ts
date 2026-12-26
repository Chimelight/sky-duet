import type { InstrumentProfile } from "../types";

export const LEGACY_INSTRUMENT_ALIASES: Readonly<Record<string, string>> = {
  piano_rhythm: "guitar_rhythm",
  harp_bass: "harp_fledgling",
  drum_large: "drum_fortune",
  synth_keyboard: "piano_standard",
  oboe: "flute_transverse",
};

export function resolveCanonicalInstrumentId(
  id: string | null | undefined
): string {
  const trimmed = (id ?? "").trim();
  if (!trimmed) return "";
  return LEGACY_INSTRUMENT_ALIASES[trimmed] ?? trimmed;
}

export function resolveInstrument<T extends Pick<InstrumentProfile, "id">>(
  instMap: ReadonlyMap<string, T>,
  id: string | null | undefined
): T | undefined {
  const trimmed = (id ?? "").trim();
  if (!trimmed) return undefined;
  const direct = instMap.get(trimmed);
  if (direct) return direct;
  const canonical = resolveCanonicalInstrumentId(trimmed);
  if (canonical && canonical !== trimmed) {
    return instMap.get(canonical);
  }
  return undefined;
}
