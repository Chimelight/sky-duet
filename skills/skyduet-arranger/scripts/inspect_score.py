#!/usr/bin/env python3
"""
SkyDuet Arranger — Soft Acoustic & Musical Inspection Radar.

Philosophy: "Thin physical floor + Soft inspection radar + High artistic freedom."
- Hard floor checks report schema/instrument/physical-bound facts.
- Soft hotspots objectively surface potential issues (1.0s decay clashes, accompaniment
  voice-crossings, 2-note sewing-machine loops, sustain mid-phrase breaks, adjacent
  semitone long overlaps, anchor first-note isolation < 150ms, flat density curve,
  octave-hijack risk, and legacy polish glitches) WITHOUT hard-blocking creativity.
  Final artistic judgment always belongs to the Agent after real-ear listening.
"""
from __future__ import annotations

import argparse
import json
import math
import statistics
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from skyduet_common import (  # noqa: E402
    DEFAULT_MAX_SHARED_MEMORY_TRACKS,
    KEY_NAMES,
    MAJOR_PITCH_CLASSES,
    VALID_ACCIDENTAL_POLICIES,
    VALID_MAPPING_MODES,
    VALID_PLAY_MODES,
    VALID_ROLES,
    VALID_SOURCE_KINDS,
    atomic_write_json,
    choose_best_octave_shift,
    load_instrument_catalog,
    load_inventory_ids,
    normalize_score_input,
)

HARSH_INTERVALS: Dict[int, str] = {
    1: "m2",
    2: "M2",
    6: "tritone",
    11: "M7",
    13: "m9",
}


def inspect_score_dict(
    raw: Dict[str, Any],
    catalog: Dict[str, Dict[str, Any]],
    inventory_ids: Optional[set[str]] = None,
    max_limit_sec: float = 120.0,
    max_tracks: int = DEFAULT_MAX_SHARED_MEMORY_TRACKS,
) -> Dict[str, Any]:
    """Run hard-floor verification and soft acoustic radar on an arrangement or `.skyduet` dict."""
    norm = normalize_score_input(raw, catalog)
    tracks = norm["tracks"]
    active_tracks = [t for t in tracks if not t["muted"]]

    all_events = [ev for t in active_tracks for ev in t["events"]]
    duration_sec = round(max((ev["time_sec"] + ev["duration_sec"] for ev in all_events), default=0.0), 3)

    # ------------------------------------------------------------------
    # 1. Hard Floor Checks (engineering & physical validity)
    # ------------------------------------------------------------------
    schema_issues: List[str] = []
    if norm["play_mode"] not in VALID_PLAY_MODES:
        schema_issues.append(f"Invalid playMode '{norm['play_mode']}'.")
    if norm["accidental_policy"] not in VALID_ACCIDENTAL_POLICIES:
        schema_issues.append(f"Invalid accidentalPolicy '{norm['accidental_policy']}'.")
    if not tracks:
        schema_issues.append("Score contains zero tracks.")
    for tr in tracks:
        if tr["mode"] not in VALID_MAPPING_MODES:
            schema_issues.append(f"Track '{tr['id']}' has invalid mapping mode '{tr['mode']}'.")
        if tr["source_kind"] not in VALID_SOURCE_KINDS:
            schema_issues.append(f"Track '{tr['id']}' has invalid sourceKind '{tr['source_kind']}'.")
        if tr["role"] not in VALID_ROLES:
            schema_issues.append(f"Track '{tr['id']}' has invalid role '{tr['role']}'.")
        if tr["record_order"] < 1:
            schema_issues.append(f"Track '{tr['id']}' has invalid recordOrder={tr['record_order']} (expected >= 1).")
        max_key = 7 if (tr["is_drum"] or tr["is_pitched_8"]) else 14
        for ev in tr["events"]:
            if not (0 <= ev["key_index"] <= max_key):
                schema_issues.append(
                    f"Track '{tr['id']}' has out-of-range key_index={ev['key_index']} (expected 0..{max_key})."
                )
                break
            if not (1 <= ev["velocity"] <= 127):
                schema_issues.append(
                    f"Track '{tr['id']}' has out-of-range velocity={ev['velocity']} (expected 1..127)."
                )
                break

    missing_from_inventory: List[str] = []
    if inventory_ids is not None:
        for tr in active_tracks:
            if tr["instrument_id"] not in inventory_ids:
                missing_from_inventory.append(tr["instrument_id"])

    active_window_sec = max(10.0, max_limit_sec - (norm["lead_buffer_ms"] + norm["tail_buffer_ms"]) / 1000.0)
    hard_floor = {
        "schemaValid": len(schema_issues) == 0,
        "schemaIssues": schema_issues,
        "missingFromInventory": sorted(set(missing_from_inventory)),
        "durationSec": duration_sec,
        "maxLimitSec": max_limit_sec,
        "recommendedActiveWindowSec": round(active_window_sec, 2),
        "exceedsMaxLimit": duration_sec > max_limit_sec,
        "exceedsRecommendedActiveWindow": duration_sec > active_window_sec,
        "fitsHarmonyHall60s": duration_sec <= 55.0,
        "activeTrackCount": len(active_tracks),
        "maxSharedMemoryTracks": max_tracks,
        "exceedsSharedMemoryTrackLimit": len(active_tracks) > max_tracks,
    }

    # ------------------------------------------------------------------
    # 2. Soft Hotspots (informational only — never hard-blocking)
    # ------------------------------------------------------------------
    # 2A. Anchor track first-note isolation (>= 150ms for audio sync SNR)
    anchor_tracks = [t for t in active_tracks if t["is_anchor_track"]]
    anchor_track = anchor_tracks[0] if anchor_tracks else (active_tracks[0] if active_tracks else None)
    anchor_isolation: Dict[str, Any] = {"anchorTrackId": anchor_track["id"] if anchor_track else None, "ok": True}
    if anchor_track and len(anchor_track["events"]) >= 2:
        t0 = anchor_track["events"][0]["time_sec"]
        t1 = anchor_track["events"][1]["time_sec"]
        gap_ms = round((t1 - t0) * 1000.0, 1)
        anchor_isolation = {
            "anchorTrackId": anchor_track["id"],
            "firstNoteSec": round(t0, 4),
            "secondNoteGapMs": gap_ms,
            "ok": gap_ms >= 150.0,
            "advisory": None
            if gap_ms >= 150.0
            else "First two notes on anchor track are < 150ms apart; consider isolating Beat 1 onset for reliable audio-sync locking.",
        }

    # 2B. Cross-track & accompaniment 1.0s decay-window dissonance hotspots
    decay_clashes: List[Dict[str, Any]] = []
    pitched_tracks = [t for t in active_tracks if not t["is_drum"]]

    # Cross-track pitched pairs
    for i in range(len(pitched_tracks)):
        for j in range(i + 1, len(pitched_tracks)):
            ta, tb = pitched_tracks[i], pitched_tracks[j]
            for ea in ta["events"]:
                a_start = ea["time_sec"]
                a_end = a_start + (ea["duration_sec"] if ta["supports_sustain"] else 1.0)
                am = ea["sounding_midi"]
                for eb in tb["events"]:
                    b_start = eb["time_sec"]
                    if b_start > a_end:
                        break
                    b_end = b_start + (eb["duration_sec"] if tb["supports_sustain"] else 1.0)
                    ov = min(a_end, b_end) - max(a_start, b_start)
                    if ov <= 0.08:
                        continue
                    diff = abs(am - eb["sounding_midi"])
                    if ta["role"] == "bass" or tb["role"] == "bass":
                        pc_diff = abs(am - eb["sounding_midi"]) % 12
                        if pc_diff in (1, 6, 11):
                            decay_clashes.append(
                                {
                                    "kind": "bass_cross_track",
                                    "timeSec": round(max(a_start, b_start), 3),
                                    "tracks": [ta["id"], tb["id"]],
                                    "midis": [am, eb["sounding_midi"]],
                                    "interval": HARSH_INTERVALS.get(pc_diff, f"{pc_diff}st"),
                                    "overlapSec": round(ov, 3),
                                }
                            )
                    elif diff in HARSH_INTERVALS:
                        decay_clashes.append(
                            {
                                "kind": "cross_track_1s_decay",
                                "timeSec": round(max(a_start, b_start), 3),
                                "tracks": [ta["id"], tb["id"]],
                                "midis": [am, eb["sounding_midi"]],
                                "interval": HARSH_INTERVALS[diff],
                                "overlapSec": round(ov, 3),
                            }
                        )

    # Intra-track accomp vs melody 0.85s decay clashes & voice crossings
    voice_crossings: List[Dict[str, Any]] = []
    for tr in pitched_tracks:
        evs = tr["events"]
        for i, a in enumerate(evs):
            for j in range(i + 1, len(evs)):
                b = evs[j]
                dt = b["time_sec"] - a["time_sec"]
                if dt > 0.85:
                    break
                if a["role"] == "melody" and b["role"] == "melody":
                    continue
                diff = abs(a["sounding_midi"] - b["sounding_midi"])
                if diff in HARSH_INTERVALS and (a["role"] != b["role"]):
                    decay_clashes.append(
                        {
                            "kind": "intra_track_accomp_melody",
                            "timeSec": round(a["time_sec"], 3),
                            "tracks": [tr["id"]],
                            "midis": [a["sounding_midi"], b["sounding_midi"]],
                            "interval": HARSH_INTERVALS[diff],
                            "overlapSec": round(max(0.0, 0.85 - dt), 3),
                        }
                    )

        # Intra-track voice crossings (accomp >= melody within 0.30s on same track)
        mel_evs = [e for e in evs if e["role"] == "melody"]
        acc_evs = [e for e in evs if e["role"] != "melody"]
        for acc in acc_evs:
            for mel in mel_evs:
                if abs(acc["time_sec"] - mel["time_sec"]) <= 0.30 and acc["sounding_midi"] >= mel["sounding_midi"]:
                    voice_crossings.append(
                        {
                            "kind": "intra_track",
                            "trackId": tr["id"],
                            "timeSec": round(acc["time_sec"], 3),
                            "accompMidi": acc["sounding_midi"],
                            "melodyMidi": mel["sounding_midi"],
                        }
                    )
                    break

    # Cross-track voice crossings (non-bass accompaniment/harmony note >= active melody note on another track)
    for tr_acc in pitched_tracks:
        if tr_acc["role"] == "bass":
            continue
        acc_notes = [e for e in tr_acc["events"] if e["role"] != "melody" or tr_acc["role"] == "harmony"]
        if not acc_notes:
            continue
        for tr_mel in pitched_tracks:
            if tr_mel["id"] == tr_acc["id"]:
                continue
            mel_notes = [e for e in tr_mel["events"] if e["role"] == "melody"]
            if not mel_notes:
                continue
            for acc in acc_notes:
                for mel in mel_notes:
                    if abs(acc["time_sec"] - mel["time_sec"]) <= 0.30 and acc["sounding_midi"] >= mel["sounding_midi"]:
                        voice_crossings.append(
                            {
                                "kind": "cross_track",
                                "trackId": tr_acc["id"],
                                "melodyTrackId": tr_mel["id"],
                                "timeSec": round(acc["time_sec"], 3),
                                "accompMidi": acc["sounding_midi"],
                                "melodyMidi": mel["sounding_midi"],
                            }
                        )
                        break

    # 2C. Accompaniment 2-note "sewing-machine" repetition detector
    sewing_machine_hotspots: List[Dict[str, Any]] = []
    for tr in pitched_tracks:
        acc = [e for e in tr["events"] if e["role"] != "melody" or tr["role"] == "harmony"]
        if len(acc) < 6:
            continue
        i = 0
        while i <= len(acc) - 6:
            window = acc[i : i + 6]
            iois = [window[k + 1]["time_sec"] - window[k]["time_sec"] for k in range(5)]
            med_ioi = statistics.median(iois)
            uniq_keys = {e["key_index"] for e in window}
            if len(uniq_keys) <= 2 and 0.05 <= med_ioi <= 0.45 and max(iois) <= 0.65:
                end_i = i + 6
                while end_i < len(acc):
                    dt = acc[end_i]["time_sec"] - acc[end_i - 1]["time_sec"]
                    if dt <= 0.65 and acc[end_i]["key_index"] in uniq_keys:
                        end_i += 1
                    else:
                        break
                sewing_machine_hotspots.append(
                    {
                        "trackId": tr["id"],
                        "startSec": round(acc[i]["time_sec"], 3),
                        "endSec": round(acc[end_i - 1]["time_sec"], 3),
                        "noteCount": end_i - i,
                        "uniqueKeys": sorted(uniq_keys),
                        "medianIoiSec": round(med_ioi, 3),
                    }
                )
                i = end_i
            else:
                i += 1

    # 2D. Sustain instrument continuity & adjacent-step overlap radar
    sustain_reports: List[Dict[str, Any]] = []
    for tr in pitched_tracks:
        if not tr["supports_sustain"]:
            continue
        evs = tr["events"]
        mid_phrase_breaks: List[Dict[str, Any]] = []
        adjacent_long_overlaps: List[Dict[str, Any]] = []
        same_key_collisions: List[Dict[str, Any]] = []
        islands: List[Dict[str, Any]] = []

        if evs:
            island_start = evs[0]["time_sec"]
            island_end = evs[0]["time_sec"] + evs[0]["duration_sec"]
            for idx in range(len(evs) - 1):
                c, n = evs[idx], evs[idx + 1]
                c_end = c["time_sec"] + c["duration_sec"]
                gap_ms = round((n["time_sec"] - c_end) * 1000.0, 1)
                same_arc = c.get("arc_id") is not None and c.get("arc_id") == n.get("arc_id")
                if gap_ms >= 50.0 and (same_arc or gap_ms < 1200.0):
                    mid_phrase_breaks.append(
                        {
                            "atSec": round(c_end, 3),
                            "gapMs": gap_ms,
                            "sameArc": same_arc,
                        }
                    )
                overlap_ms = -gap_ms
                pitch_diff = abs(c["sounding_midi"] - n["sounding_midi"])
                if pitch_diff in (1, 2) and overlap_ms > 50.0:
                    adjacent_long_overlaps.append(
                        {
                            "atSec": round(n["time_sec"], 3),
                            "intervalSemitones": pitch_diff,
                            "overlapMs": round(overlap_ms, 1),
                        }
                    )
                if pitch_diff == 0 and gap_ms < 15.0:
                    same_key_collisions.append(
                        {
                            "atSec": round(n["time_sec"], 3),
                            "keyIndex": c["key_index"],
                            "gapMs": gap_ms,
                        }
                    )
                # Track contiguous sounding islands (separated by >= 1.5s silence)
                if n["time_sec"] - island_end >= 1.5:
                    if island_end - island_start < 1.8:
                        islands.append(
                            {
                                "startSec": round(island_start, 2),
                                "durationSec": round(island_end - island_start, 2),
                            }
                        )
                    island_start = n["time_sec"]
                    island_end = n["time_sec"] + n["duration_sec"]
                else:
                    island_end = max(island_end, n["time_sec"] + n["duration_sec"])
            if island_end - island_start < 1.8:
                islands.append(
                    {
                        "startSec": round(island_start, 2),
                        "durationSec": round(island_end - island_start, 2),
                    }
                )

        sustain_reports.append(
            {
                "trackId": tr["id"],
                "instrumentId": tr["instrument_id"],
                "noteCount": len(evs),
                "midPhraseBreaksCount": len(mid_phrase_breaks),
                "midPhraseBreaks": mid_phrase_breaks[:15],
                "adjacentStepLongOverlapsCount": len(adjacent_long_overlaps),
                "adjacentStepLongOverlaps": adjacent_long_overlaps[:15],
                "sameKeyCollisionsCount": len(same_key_collisions),
                "sameKeyCollisions": same_key_collisions[:15],
                "shortFragmentIslands": islands[:10],
            }
        )

    # 2E. Section / Window Density Curve
    density_buckets: Dict[str, Dict[str, Any]] = {}
    has_sections = any(ev.get("section") for ev in all_events)
    if has_sections:
        sec_times: Dict[str, List[float]] = {}
        for ev in all_events:
            sec = ev.get("section") or "unlabeled"
            sec_times.setdefault(sec, []).append(ev["time_sec"])
        for sec, ts in sec_times.items():
            span = max(1.0, max(ts) - min(ts) + 0.5)
            density_buckets[sec] = {
                "notes": len(ts),
                "spanSec": round(span, 2),
                "notesPerSec": round(len(ts) / span, 2),
            }
    elif duration_sec > 0:
        step = 15.0
        n_bins = max(1, int(math.ceil(duration_sec / step)))
        for b in range(n_bins):
            t0 = b * step
            t1 = min(duration_sec, (b + 1) * step)
            cnt = sum(1 for ev in all_events if t0 <= ev["time_sec"] < t1)
            label = (
                f"{t0:.1f}s-{t1:.1f}s"
                if int(t0) == int(round(t1))
                else f"{int(t0)}s-{int(round(t1))}s"
            )
            density_buckets[label] = {
                "notes": cnt,
                "spanSec": round(max(0.5, t1 - t0), 2),
                "notesPerSec": round(cnt / max(0.5, t1 - t0), 2),
            }

    dens_vals = [v["notesPerSec"] for v in density_buckets.values() if v["notes"] > 0]
    density_contrast = round(max(dens_vals) / max(0.1, min(dens_vals)), 2) if len(dens_vals) >= 2 else 1.0

    # 2F. Octave-hijack risk (pre-#74 mapper.rs `octaveShift == 0` auto-centering check)
    octave_hijack_risks: List[Dict[str, Any]] = []
    for tr in pitched_tracks:
        if tr["is_pitched_8"] or tr["octave_shift"] != 0:
            continue
        midis = [ev["midi"] for ev in tr["events"] if ev.get("midi") is not None]
        if not midis:
            continue
        prof = tr["profile"]
        key_off = norm["target_key"] % 12
        base_min = min(int(prof["minMidiC"]), int(prof["maxMidiC"])) + key_off
        base_max = max(int(prof["minMidiC"]), int(prof["maxMidiC"])) + key_off
        auto_shift = choose_best_octave_shift(midis, base_min, base_max)
        if auto_shift != 0:
            octave_hijack_risks.append(
                {
                    "trackId": tr["id"],
                    "instrumentId": tr["instrument_id"],
                    "lockOctaveShiftSet": tr["lock_octave_shift"],
                    "currentMapperAutoShift": auto_shift,
                    "advisory": (
                        "Current skyduet-core auto-centers octaveShift=0 tracks by "
                        f"{auto_shift:+d} octave(s). Keep `lockOctaveShift: true` (for #74) or export with `--legacy-octave-lock` for immediate playback."
                    ),
                }
            )

    # 2G. Legacy polish diagnostics (short <80ms fragments, +-12 octave spikes, out-of-key ratio)
    polish_diag: Dict[str, Any] = {}
    target_key = norm["target_key"]
    for tr in pitched_tracks:
        evs = tr["events"]
        short_cnt = sum(1 for e in evs if e["duration_sec"] < 0.08)
        acc_cnt = sum(
            1
            for e in evs
            if e.get("was_accidental")
            or (e.get("midi") is not None and ((int(e["midi"]) - target_key) % 12) not in MAJOR_PITCH_CLASSES)
        )
        octave_spikes = 0
        for idx in range(1, len(evs) - 1):
            prev_e, cur_e, nxt_e = evs[idx - 1], evs[idx], evs[idx + 1]
            if cur_e["time_sec"] - prev_e["time_sec"] < 0.15 and nxt_e["time_sec"] - cur_e["time_sec"] < 0.15:
                p_prev = int(prev_e.get("midi") if prev_e.get("midi") is not None else prev_e["sounding_midi"])
                p_cur = int(cur_e.get("midi") if cur_e.get("midi") is not None else cur_e["sounding_midi"])
                p_nxt = int(nxt_e.get("midi") if nxt_e.get("midi") is not None else nxt_e["sounding_midi"])
                dp = p_cur - p_prev
                dn = p_cur - p_nxt
                if (dp >= 11 and dn >= 11) or (dp <= -11 and dn <= -11):
                    octave_spikes += 1
        polish_diag[tr["id"]] = {
            "noteCount": len(evs),
            "shortNotesUnder80ms": short_cnt,
            "suspectedOctaveSpikes": octave_spikes,
            "accidentalRatio": round(acc_cnt / max(1, len(evs)), 4),
        }

    return {
        "meta": {
            "title": norm["title"],
            "bpm": norm["bpm"],
            "targetKey": target_key,
            "targetKeyName": KEY_NAMES[target_key],
            "playMode": norm["play_mode"],
            "inputFormat": "skyduet_v1.1" if norm["is_skyduet_input"] else "arranger_json",
        },
        "hardFloorChecks": hard_floor,
        "softHotspots": {
            "advisoryOnly": True,
            "anchorFirstNoteIsolation": anchor_isolation,
            "decayWindowClashCount": len(decay_clashes),
            "decayWindowClashes": decay_clashes[:25],
            "voiceCrossingCount": len(voice_crossings),
            "voiceCrossings": voice_crossings[:20],
            "sewingMachineLoopCount": len(sewing_machine_hotspots),
            "sewingMachineLoops": sewing_machine_hotspots[:15],
            "sustainContinuity": sustain_reports,
            "sectionDensityCurve": density_buckets,
            "densityContrastRatio": density_contrast,
            "octaveHijackRisks": octave_hijack_risks,
            "polishDiagnostics": polish_diag,
        },
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Run soft acoustic & structural inspection on a SkyDuet score.")
    parser.add_argument("--input", required=True, help="Path to arranger JSON or .skyduet v1.1 file.")
    parser.add_argument("--instruments", help="Optional path to data/instruments.json.")
    parser.add_argument("--inventory", help="Optional path to user inventory.json to check owned instruments.")
    parser.add_argument("--max-limit-sec", type=float, default=120.0, help="Target Shared Memory limit in seconds (default: 120).")
    parser.add_argument("--max-tracks", type=int, default=DEFAULT_MAX_SHARED_MEMORY_TRACKS, help="Target Shared Memory track limit (default: 3).")
    parser.add_argument("--output", help="Optional output JSON report path (written atomically via .tmp).")
    parser.add_argument("--strict-schema", action="store_true", help="Exit with code 2 only if hard schema validation fails.")
    args = parser.parse_args(argv)

    raw = json.loads(Path(args.input).read_text(encoding="utf-8"))
    catalog = load_instrument_catalog(Path(args.instruments) if args.instruments else None)
    inventory_ids = load_inventory_ids(Path(args.inventory) if args.inventory else None)

    report = inspect_score_dict(
        raw,
        catalog=catalog,
        inventory_ids=inventory_ids,
        max_limit_sec=args.max_limit_sec,
        max_tracks=args.max_tracks,
    )
    if args.output:
        atomic_write_json(Path(args.output), report)

    print(json.dumps(report, ensure_ascii=False, indent=2))
    if args.strict_schema and not report["hardFloorChecks"]["schemaValid"]:
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
