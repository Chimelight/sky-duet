#!/usr/bin/env python3
"""
SkyDuet Arranger — Lightweight Local MIR Anchor Extractor.

Extracts musical reference anchors (BPM, beat/bar grid, 12-major-key candidates,
bar chord estimates, bar relative energy, upper-voice melody contour with rest-after
beats, and recommended 120s Shared Memory / 60s Harmony Hall windows) from:
  1. Standard MIDI Files (.mid / .midi) — pure Python stdlib parser
  2. Existing .skyduet (v1.0 / v1.1 / v1.2) project JSON — pure Python stdlib
  3. Cached upstream MIR JSON (beat_info / chord_info / vocal_notes) — pure Python stdlib
  4. Audio files (.wav / .mp3 / .flac) — uses optional librosa+numpy when installed,
     with a pure-Python stdlib PCM WAV fallback when optional packages are absent.

Anchors are a reference crutch to help grasp structure and unfamiliar songs — never a cage.
"""
from __future__ import annotations

import argparse
import json
import math
import statistics
import struct
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from skyduet_common import (  # noqa: E402
    DEFAULT_LEAD_BUFFER_MS,
    DEFAULT_MAX_LIMIT_MS,
    DEFAULT_TAIL_BUFFER_MS,
    HARMONY_HALL_MAX_LIMIT_MS,
    KEY_NAMES,
    MAJOR_PITCH_CLASSES,
    atomic_write_json,
    load_instrument_catalog,
    normalize_score_input,
    read_wav_pcm_mono_stdlib,
)

MAJOR_TRIAD_PCS = (0, 4, 7)
MINOR_TRIAD_PCS = (0, 3, 7)


# ---------------------------------------------------------------------------
# 1. Pure-stdlib Standard MIDI File (SMF 0/1) Parser
# ---------------------------------------------------------------------------
def _read_vlq(data: bytes, pos: int) -> Tuple[int, int]:
    val = 0
    while pos < len(data):
        b = data[pos]
        pos += 1
        val = (val << 7) | (b & 0x7F)
        if not (b & 0x80):
            break
    return val, pos


def parse_midi_file(midi_path: Path) -> Dict[str, Any]:
    """Parse SMF Type 0/1 into tempo map and pitched/percussion note events (pure stdlib)."""
    raw = Path(midi_path).read_bytes()
    if len(raw) < 14 or raw[:4] != b"MThd":
        raise ValueError(f"Not a valid Standard MIDI File: {midi_path}")

    header_len = struct.unpack(">I", raw[4:8])[0]
    _fmt, _ntracks, division = struct.unpack(">HHH", raw[8:14])
    if division & 0x8000:
        raise ValueError("SMPTE timecode MIDI files are not supported")
    ticks_per_beat = max(1, division)

    pos = 8 + header_len
    tempo_events: List[Tuple[int, int]] = [(0, 500_000)]  # (tick, us_per_beat = 120 BPM)
    time_sig_num = 4
    raw_notes_ticks: List[Tuple[int, int, int, int, int]] = []  # (start_t, end_t, pitch, vel, ch)

    while pos + 8 <= len(raw):
        chunk_id = raw[pos : pos + 4]
        chunk_len = struct.unpack(">I", raw[pos + 4 : pos + 8])[0]
        pos += 8
        chunk_end = min(len(raw), pos + chunk_len)
        if chunk_id != b"MTrk":
            pos = chunk_end
            continue

        tick = 0
        running_status = 0
        active: Dict[Tuple[int, int], List[Tuple[int, int]]] = {}
        p = pos
        while p < chunk_end:
            delta, p = _read_vlq(raw, p)
            tick += delta
            if p >= chunk_end:
                break
            status = raw[p]
            if status < 0x80:
                status = running_status
            else:
                p += 1
                if status < 0xF0:
                    running_status = status

            if status == 0xFF:  # Meta event
                if p >= chunk_end:
                    break
                meta_type = raw[p]
                p += 1
                meta_len, p = _read_vlq(raw, p)
                meta_data = raw[p : min(chunk_end, p + meta_len)]
                p += meta_len
                if meta_type == 0x51 and len(meta_data) == 3:
                    us_per_beat = (meta_data[0] << 16) | (meta_data[1] << 8) | meta_data[2]
                    if us_per_beat > 0:
                        tempo_events.append((tick, us_per_beat))
                elif meta_type == 0x58 and len(meta_data) >= 1 and tick == 0:
                    time_sig_num = max(2, min(7, int(meta_data[0])))
            elif status in (0xF0, 0xF7):  # SysEx
                sysex_len, p = _read_vlq(raw, p)
                p += sysex_len
            else:
                ev_type = status & 0xF0
                ch = status & 0x0F
                if ev_type in (0xC0, 0xD0):
                    p += 1
                elif ev_type in (0x80, 0x90, 0xA0, 0xB0, 0xE0):
                    if p + 2 > chunk_end:
                        break
                    d1, d2 = raw[p], raw[p + 1]
                    p += 2
                    if ev_type == 0x90 and d2 > 0:
                        active.setdefault((ch, d1), []).append((tick, d2))
                    elif ev_type == 0x80 or (ev_type == 0x90 and d2 == 0):
                        stack = active.get((ch, d1))
                        if stack:
                            st_t, vel = stack.pop(0)
                            raw_notes_ticks.append((st_t, max(st_t + 1, tick), d1, vel, ch))
                else:
                    break
        pos = chunk_end

    # Build sorted tempo timeline for tick -> sec conversion
    tempo_events.sort(key=lambda x: x[0])
    dedup_tempos: List[Tuple[int, int]] = []
    for t_tick, us_pb in tempo_events:
        if dedup_tempos and dedup_tempos[-1][0] == t_tick:
            dedup_tempos[-1] = (t_tick, us_pb)
        else:
            dedup_tempos.append((t_tick, us_pb))

    segments: List[Tuple[int, float, int]] = []  # (start_tick, start_sec, us_per_beat)
    acc_sec = 0.0
    prev_tick = 0
    prev_us = dedup_tempos[0][1]
    segments.append((0, 0.0, prev_us))
    for t_tick, us_pb in dedup_tempos[1:]:
        acc_sec += ((t_tick - prev_tick) / ticks_per_beat) * (prev_us / 1_000_000.0)
        segments.append((t_tick, acc_sec, us_pb))
        prev_tick = t_tick
        prev_us = us_pb

    def tick_to_sec(t_val: int) -> float:
        lo = segments[0]
        for seg in segments:
            if seg[0] <= t_val:
                lo = seg
            else:
                break
        return lo[1] + ((t_val - lo[0]) / ticks_per_beat) * (lo[2] / 1_000_000.0)

    pitched_notes: List[Dict[str, Any]] = []
    for st_t, en_t, pitch, vel, ch in raw_notes_ticks:
        if ch == 9:  # GM Channel 10 percussion
            continue
        st_s = tick_to_sec(st_t)
        en_s = max(st_s + 0.03, tick_to_sec(en_t))
        pitched_notes.append(
            {
                "start": round(st_s, 4),
                "end": round(en_s, 4),
                "midi": int(pitch),
                "velocity": int(vel),
            }
        )
    pitched_notes.sort(key=lambda x: (x["start"], x["midi"]))

    bpm = 60_000_000.0 / dedup_tempos[0][1]
    duration_sec = max((n["end"] for n in pitched_notes), default=0.0)
    return {
        "bpm": round(bpm, 2),
        "beats_per_bar": time_sig_num,
        "duration_sec": round(duration_sec, 3),
        "notes": pitched_notes,
    }


# ---------------------------------------------------------------------------
# 2. Musical Analysis Helpers (Pure Python)
# ---------------------------------------------------------------------------
def build_uniform_beat_grid(duration_sec: float, bpm: float, beats_per_bar: int = 4) -> Dict[str, Any]:
    beat_sec = 60.0 / max(30.0, min(240.0, float(bpm)))
    beat_times: List[float] = []
    t = 0.0
    limit = max(duration_sec + beat_sec * 0.5, beat_sec * beats_per_bar)
    while t <= limit:
        beat_times.append(round(t, 4))
        t += beat_sec
    downbeat_indices = list(range(0, max(1, len(beat_times) - 1), max(2, beats_per_bar)))
    return {
        "bpm": round(float(bpm), 2),
        "beatsPerBar": int(beats_per_bar),
        "beatTimes": beat_times,
        "downbeatIndices": downbeat_indices,
    }


def analyze_major_keys(notes: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Score all 12 major keys by duration-weighted diatonic hit rate."""
    if not notes:
        return [{"targetKey": 0, "keyName": "C", "diatonicHitRate": 1.0, "score": 0.0}]

    results: List[Dict[str, Any]] = []
    for k in range(12):
        w_hits = 0.0
        w_total = 0.0
        raw_hits = 0
        for n in notes:
            midi = n.get("midi")
            if midi is None:
                continue
            dur_w = max(0.05, min(2.0, float(n["end"]) - float(n["start"])))
            rel_pc = (int(midi) - k) % 12
            w_total += dur_w
            if rel_pc in MAJOR_PITCH_CLASSES:
                w_hits += dur_w
                raw_hits += 1
            else:
                w_hits -= 0.5 * dur_w
        hit_rate = raw_hits / max(1, len(notes))
        score = w_hits / max(1e-6, w_total)
        results.append(
            {
                "targetKey": k,
                "keyName": KEY_NAMES[k],
                "diatonicHitRate": round(hit_rate, 4),
                "score": round(score, 4),
            }
        )
    results.sort(key=lambda x: (-x["score"], -x["diatonicHitRate"], x["targetKey"]))
    return results


def estimate_chord_for_notes(notes: List[Dict[str, Any]]) -> str:
    """Estimate simplest major/minor triad label for a bar's notes via pitch-class profile."""
    if not notes:
        return "N"
    pc_weights = [0.0] * 12
    for n in notes:
        midi = n.get("midi")
        if midi is None:
            continue
        dur = max(0.05, min(2.0, float(n["end"]) - float(n["start"])))
        bass_bonus = 1.4 if int(midi) < 55 else 1.0
        pc_weights[int(midi) % 12] += dur * bass_bonus
    total = sum(pc_weights)
    if total <= 1e-6:
        return "N"

    best_label = "N"
    best_score = -1.0
    for root in range(12):
        for suffix, triad in (("", MAJOR_TRIAD_PCS), ("m", MINOR_TRIAD_PCS)):
            pcs = {(root + off) % 12 for off in triad}
            in_sum = sum(pc_weights[p] for p in pcs)
            root_bonus = 0.25 * pc_weights[root]
            score = (in_sum + root_bonus) / total
            if score > best_score:
                best_score = score
                best_label = f"{KEY_NAMES[root]}{suffix}"
    return best_label


def extract_skyline_melody(notes: List[Dict[str, Any]], beat_sec: float) -> List[Dict[str, Any]]:
    """Extract upper-voice melody contour with `restAfterBeats` metadata."""
    pitched = [n for n in notes if n.get("midi") is not None and (n["end"] - n["start"]) >= 0.04]
    if not pitched:
        return []
    pitched.sort(key=lambda x: (x["start"], -int(x["midi"])))

    clusters: List[List[Dict[str, Any]]] = []
    for n in pitched:
        if clusters and abs(n["start"] - clusters[-1][0]["start"]) <= 0.045:
            clusters[-1].append(n)
        else:
            clusters.append([n])

    chosen = [max(cl, key=lambda x: int(x["midi"])) for cl in clusters]
    contour: List[Dict[str, Any]] = []
    for idx, cur in enumerate(chosen):
        if idx + 1 < len(chosen):
            gap_sec = max(0.0, float(chosen[idx + 1]["start"]) - float(cur["end"]))
        else:
            gap_sec = 0.0
        contour.append(
            {
                "startSec": round(float(cur["start"]), 4),
                "endSec": round(float(cur["end"]), 4),
                "midi": int(cur["midi"]),
                "restAfterBeats": round(gap_sec / max(0.1, beat_sec), 3),
                "source": str(cur.get("source") or "skyline"),
            }
        )
    return contour


def recommend_highlight_window(
    bars: List[Dict[str, Any]],
    duration_sec: float,
    max_limit_ms: int,
    lead_buffer_ms: int = DEFAULT_LEAD_BUFFER_MS,
    tail_buffer_ms: int = DEFAULT_TAIL_BUFFER_MS,
) -> Dict[str, Any]:
    """Recommend a musical window fitting inside `max_limit_ms - (lead + tail)` aligned to bar boundaries."""
    active_sec = max(5.0, (max_limit_ms - lead_buffer_ms - tail_buffer_ms) / 1000.0)
    if duration_sec <= active_sec or not bars:
        end_ms = int(round(min(duration_sec, active_sec) * 1000.0))
        return {
            "maxLimitMs": max_limit_ms,
            "startMs": 0,
            "endMs": max(0, end_ms),
            "energyScore": round(
                statistics.mean([float(b.get("energy", 0.0)) for b in bars]) if bars else 0.0, 4
            ),
            "reason": "full_song_fits_window",
        }

    best_start = 0.0
    best_end = min(duration_sec, active_sec)
    best_score = -1.0

    for i, start_bar in enumerate(bars):
        t0 = float(start_bar["startSec"])
        energies: List[float] = []
        t1 = t0
        for b in bars[i:]:
            if float(b["endSec"]) - t0 > active_sec + 0.25:
                break
            energies.append(float(b.get("energy", 0.0)))
            t1 = float(b["endSec"])
        span = t1 - t0
        if span < min(active_sec * 0.5, duration_sec * 0.5):
            continue
        # Mild preference for climax energy + coverage
        coverage_bonus = min(1.0, span / active_sec) * 0.15
        score = (statistics.mean(energies) if energies else 0.0) + coverage_bonus
        if score > best_score:
            best_score = score
            best_start = t0
            best_end = t1

    return {
        "maxLimitMs": max_limit_ms,
        "startMs": int(round(best_start * 1000.0)),
        "endMs": int(round(best_end * 1000.0)),
        "energyScore": round(max(0.0, best_score), 4),
        "reason": "highest_energy_bar_aligned_window",
    }


def build_bars_from_notes(
    notes: List[Dict[str, Any]],
    beat_info: Dict[str, Any],
    duration_sec: float,
    chord_timeline: Optional[List[Tuple[float, str]]] = None,
) -> List[Dict[str, Any]]:
    beat_times = beat_info["beatTimes"]
    db_indices = beat_info["downbeatIndices"]
    if not db_indices:
        return []

    raw_bars: List[Dict[str, Any]] = []
    for bar_idx, db_i in enumerate(db_indices):
        t0 = float(beat_times[db_i])
        if bar_idx + 1 < len(db_indices):
            t1 = float(beat_times[db_indices[bar_idx + 1]])
        else:
            t1 = max(t0 + 0.5, min(duration_sec, beat_times[-1]))
        if t0 >= duration_sec + 0.25:
            break
        bar_notes = [n for n in notes if t0 - 0.04 <= float(n["start"]) < t1 - 0.02]
        if chord_timeline:
            labels = [lbl for t_c, lbl in chord_timeline if t0 <= t_c < t1 and lbl and lbl != "N"]
            chord = max(set(labels), key=labels.count) if labels else estimate_chord_for_notes(bar_notes)
        else:
            chord = estimate_chord_for_notes(bar_notes)
        span = max(0.25, t1 - t0)
        raw_energy = len(bar_notes) / span
        raw_bars.append(
            {
                "bar": bar_idx + 1,
                "startSec": round(t0, 4),
                "endSec": round(t1, 4),
                "rawEnergy": raw_energy,
                "chord": chord,
                "noteCount": len(bar_notes),
            }
        )

    max_e = max((b["rawEnergy"] for b in raw_bars), default=1.0) or 1.0
    for b in raw_bars:
        b["energy"] = round(b.pop("rawEnergy") / max_e, 4)
    return raw_bars


# ---------------------------------------------------------------------------
# 3. Audio Backends (Optional librosa+numpy, Pure-Stdlib WAV Fallback)
# ---------------------------------------------------------------------------
def _extract_audio_stdlib_wav(wav_path: Path) -> Dict[str, Any]:
    """Pure-stdlib PCM WAV (8/16/24-bit) energy + autocorrelation tempo anchor extractor."""
    mono, sr = read_wav_pcm_mono_stdlib(wav_path)

    duration_sec = len(mono) / float(max(1, sr))
    hop = max(1, int(sr * 0.05))  # 50ms energy frames (20 fps)
    fps = sr / float(hop)
    env: List[float] = []
    for i in range(0, len(mono), hop):
        frame = mono[i : i + hop]
        rms = math.sqrt(sum(x * x for x in frame) / max(1, len(frame)))
        env.append(rms)

    # Onset flux (positive energy derivative) + autocorrelation for BPM in [60, 170]
    flux = [max(0.0, env[i] - env[i - 1]) for i in range(1, len(env))]
    best_bpm = 100.0
    best_corr = -1.0
    if len(flux) > 40:
        min_lag = max(1, int(round(fps * 60.0 / 170.0)))
        max_lag = min(len(flux) // 2, int(round(fps * 60.0 / 60.0)))
        for lag in range(min_lag, max_lag + 1):
            corr = sum(flux[i] * flux[i - lag] for i in range(lag, len(flux)))
            if corr > best_corr:
                best_corr = corr
                best_bpm = 60.0 * fps / float(lag)

    beat_info = build_uniform_beat_grid(duration_sec, best_bpm, beats_per_bar=4)
    beat_times = beat_info["beatTimes"]
    db_indices = beat_info["downbeatIndices"]
    bars: List[Dict[str, Any]] = []
    for b_idx, db_i in enumerate(db_indices):
        t0 = beat_times[db_i]
        t1 = beat_times[db_indices[b_idx + 1]] if b_idx + 1 < len(db_indices) else duration_sec
        if t0 >= duration_sec:
            break
        f0 = int(t0 * fps)
        f1 = max(f0 + 1, min(len(env), int(t1 * fps)))
        e_val = statistics.mean(env[f0:f1]) if f0 < len(env) else 0.0
        bars.append(
            {
                "bar": b_idx + 1,
                "startSec": round(t0, 4),
                "endSec": round(min(t1, duration_sec), 4),
                "rawEnergy": e_val,
                "chord": "N",
                "noteCount": 0,
            }
        )
    max_e = max((b["rawEnergy"] for b in bars), default=1.0) or 1.0
    for b in bars:
        b["energy"] = round(b.pop("rawEnergy") / max_e, 4)

    return {
        "backend": "stdlib_wav_fallback",
        "duration_sec": round(duration_sec, 3),
        "beat_info": beat_info,
        "key_candidates": [{"targetKey": 0, "keyName": "C", "diatonicHitRate": 0.0, "score": 0.0}],
        "bars": bars,
        "melody_contour": [],
        "notes": [
            "Optional MIR library (librosa) not installed; extracted RMS bar energy and tempo grid using pure-Python WAV fallback."
        ],
    }


def _extract_audio_librosa(audio_path: Path) -> Dict[str, Any]:
    """Lightweight MIR extraction using librosa + numpy when installed."""
    import librosa  # type: ignore
    import numpy as np  # type: ignore

    y, sr = librosa.load(str(audio_path), sr=22050, mono=True)
    duration_sec = float(len(y)) / float(sr)
    tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr, trim=False)
    bpm = float(np.atleast_1d(tempo)[0]) if np.size(tempo) else 100.0
    beat_times = librosa.frames_to_time(beat_frames, sr=sr).tolist()
    if len(beat_times) < 4:
        beat_info = build_uniform_beat_grid(duration_sec, bpm or 100.0, beats_per_bar=4)
    else:
        downbeat_indices = list(range(0, len(beat_times), 4))
        beat_info = {
            "bpm": round(bpm, 2),
            "beatsPerBar": 4,
            "beatTimes": [round(float(x), 4) for x in beat_times],
            "downbeatIndices": downbeat_indices,
        }

    chroma = librosa.feature.chroma_cqt(y=y, sr=sr)
    rms = librosa.feature.rms(y=y)[0]
    times_frames = librosa.frames_to_time(np.arange(chroma.shape[1]), sr=sr)

    # Estimate major key from global chroma profile
    global_chroma = chroma.mean(axis=1)
    key_candidates: List[Dict[str, Any]] = []
    for k in range(12):
        diat = sum(float(global_chroma[(k + pc) % 12]) for pc in MAJOR_PITCH_CLASSES)
        total = float(global_chroma.sum()) + 1e-9
        hit = diat / total
        key_candidates.append(
            {
                "targetKey": k,
                "keyName": KEY_NAMES[k],
                "diatonicHitRate": round(hit, 4),
                "score": round(hit, 4),
            }
        )
    key_candidates.sort(key=lambda x: (-x["score"], x["targetKey"]))

    bars: List[Dict[str, Any]] = []
    bt = beat_info["beatTimes"]
    dbs = beat_info["downbeatIndices"]
    for idx, db_i in enumerate(dbs):
        t0 = bt[db_i]
        t1 = bt[dbs[idx + 1]] if idx + 1 < len(dbs) else duration_sec
        mask = (times_frames >= t0) & (times_frames < t1)
        if np.any(mask):
            bar_chroma = chroma[:, mask].mean(axis=1)
            bar_rms = float(rms[mask].mean())
            best_lbl, best_sc = "N", -1.0
            total_c = float(bar_chroma.sum()) + 1e-9
            for root in range(12):
                for suffix, triad in (("", MAJOR_TRIAD_PCS), ("m", MINOR_TRIAD_PCS)):
                    sc = (sum(float(bar_chroma[(root + o) % 12]) for o in triad) + 0.25 * float(bar_chroma[root])) / total_c
                    if sc > best_sc:
                        best_sc = sc
                        best_lbl = f"{KEY_NAMES[root]}{suffix}"
        else:
            bar_rms = 0.0
            best_lbl = "N"
        bars.append(
            {
                "bar": idx + 1,
                "startSec": round(float(t0), 4),
                "endSec": round(float(min(t1, duration_sec)), 4),
                "rawEnergy": bar_rms,
                "chord": best_lbl,
                "noteCount": 0,
            }
        )
    max_e = max((b["rawEnergy"] for b in bars), default=1.0) or 1.0
    for b in bars:
        b["energy"] = round(b.pop("rawEnergy") / max_e, 4)

    return {
        "backend": "librosa",
        "duration_sec": round(duration_sec, 3),
        "beat_info": beat_info,
        "key_candidates": key_candidates,
        "bars": bars,
        "melody_contour": [],
        "notes": [],
    }


# ---------------------------------------------------------------------------
# 4. Unified Extractor Entrypoint
# ---------------------------------------------------------------------------
def extract_anchors(
    input_path: Path,
    instruments_path: Optional[Path] = None,
    window_sec: float = 120.0,
) -> Dict[str, Any]:
    path = Path(input_path)
    if not path.is_file():
        raise FileNotFoundError(f"Input file not found: {path}")

    ext = path.suffix.lower()
    notes_msg: List[str] = []

    if ext in (".mid", ".midi"):
        parsed = parse_midi_file(path)
        bpm = parsed["bpm"]
        duration_sec = parsed["duration_sec"]
        beat_info = build_uniform_beat_grid(duration_sec, bpm, beats_per_bar=parsed["beats_per_bar"])
        key_candidates = analyze_major_keys(parsed["notes"])
        bars = build_bars_from_notes(parsed["notes"], beat_info, duration_sec)
        melody = extract_skyline_melody(parsed["notes"], 60.0 / max(30.0, bpm))
        backend = "stdlib_midi"
    elif ext == ".skyduet":
        catalog = load_instrument_catalog(instruments_path)
        raw = json.loads(path.read_text(encoding="utf-8"))
        norm = normalize_score_input(raw, catalog)
        bpm = norm["bpm"]
        all_notes: List[Dict[str, Any]] = []
        for tr in norm["tracks"]:
            if tr["muted"] or tr["is_drum"]:
                continue
            for ev in tr["events"]:
                if ev.get("sounding_midi") is not None:
                    all_notes.append(
                        {
                            "start": ev["time_sec"],
                            "end": ev["time_sec"] + ev["duration_sec"],
                            "midi": ev["sounding_midi"],
                            "source": tr["role"],
                        }
                    )
        duration_sec = max((n["end"] for n in all_notes), default=0.0)
        beat_info = build_uniform_beat_grid(duration_sec, bpm, beats_per_bar=4)
        key_candidates = analyze_major_keys(all_notes)
        bars = build_bars_from_notes(all_notes, beat_info, duration_sec)
        melody = extract_skyline_melody(all_notes, 60.0 / max(30.0, bpm))
        backend = "stdlib_skyduet"
    elif ext == ".json":
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and "beat_info" in raw:
            bi = raw["beat_info"]
            bpm = float(bi.get("bpm", 90.0))
            duration_sec = float(bi.get("duration_sec", 0.0))
            beat_info = {
                "bpm": round(bpm, 2),
                "beatsPerBar": int(bi.get("beats_per_bar", 4)),
                "beatTimes": bi.get("beat_times", []),
                "downbeatIndices": bi.get("downbeat_indices", []),
            }
            vocal_notes = raw.get("vocal_notes") or []
            inst_notes: List[Dict[str, Any]] = []
            for sp in raw.get("inst_spans") or []:
                inst_notes.extend(sp.get("notes") or [])
            combined = sorted(vocal_notes + inst_notes, key=lambda x: float(x.get("start", 0.0)))
            chord_info = raw.get("chord_info") or {}
            chord_tl = list(zip(chord_info.get("times", []), chord_info.get("labels", [])))
            key_candidates = analyze_major_keys(combined)
            bars = build_bars_from_notes(combined, beat_info, duration_sec, chord_timeline=chord_tl)
            melody = extract_skyline_melody(combined, 60.0 / max(30.0, bpm))
            backend = "cached_mir_json"
        else:
            catalog = load_instrument_catalog(instruments_path)
            norm = normalize_score_input(raw, catalog)
            bpm = norm["bpm"]
            all_notes = [
                {
                    "start": ev["time_sec"],
                    "end": ev["time_sec"] + ev["duration_sec"],
                    "midi": ev["sounding_midi"],
                    "source": tr["role"],
                }
                for tr in norm["tracks"]
                if not tr["muted"] and not tr["is_drum"]
                for ev in tr["events"]
                if ev.get("sounding_midi") is not None
            ]
            duration_sec = max((n["end"] for n in all_notes), default=0.0)
            beat_info = build_uniform_beat_grid(duration_sec, bpm, beats_per_bar=4)
            key_candidates = analyze_major_keys(all_notes)
            bars = build_bars_from_notes(all_notes, beat_info, duration_sec)
            melody = extract_skyline_melody(all_notes, 60.0 / max(30.0, bpm))
            backend = "stdlib_arrangement_json"
    elif ext in (".wav", ".mp3", ".flac", ".ogg", ".m4a"):
        try:
            res = _extract_audio_librosa(path)
        except ImportError:
            if ext == ".wav":
                res = _extract_audio_stdlib_wav(path)
            else:
                raise RuntimeError(
                    f"Cannot decode '{ext}' audio without optional `librosa` installed. "
                    "Convert to 16-bit PCM .wav / .mid or install librosa in a local venv."
                )
        backend = res["backend"]
        duration_sec = res["duration_sec"]
        beat_info = res["beat_info"]
        key_candidates = res["key_candidates"]
        bars = res["bars"]
        melody = res["melody_contour"]
        notes_msg = res["notes"]
    else:
        raise ValueError(f"Unsupported input format '{ext}'. Expected .mid, .skyduet, .json, or audio (.wav/.mp3/.flac).")

    custom_limit_ms = int(round(max(10.0, window_sec) * 1000.0))
    return {
        "schemaVersion": "1.0",
        "source": {
            "filename": path.name,
            "format": ext.lstrip("."),
            "backend": backend,
            "durationSec": round(duration_sec, 3),
        },
        "tempo": beat_info,
        "keyCandidates": key_candidates[:5],
        "bars": bars,
        "melodyContour": melody,
        "recommendedWindows": {
            "targetWindow": recommend_highlight_window(bars, duration_sec, custom_limit_ms),
            "sharedMemory120s": recommend_highlight_window(bars, duration_sec, DEFAULT_MAX_LIMIT_MS),
            "harmonyHall60s": recommend_highlight_window(bars, duration_sec, HARMONY_HALL_MAX_LIMIT_MS),
        },
        "notes": notes_msg,
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Extract lightweight musical reference anchors for SkyDuet arrangement.")
    parser.add_argument("--input", required=True, help="Input .mid, .skyduet, cached MIR .json, or audio file.")
    parser.add_argument("--output", help="Optional output anchors JSON path (written atomically via .tmp).")
    parser.add_argument("--instruments", help="Optional path to data/instruments.json.")
    parser.add_argument("--window-sec", type=float, default=120.0, help="Primary target window in seconds (default: 120).")
    args = parser.parse_args(argv)

    anchors = extract_anchors(
        Path(args.input),
        instruments_path=Path(args.instruments) if args.instruments else None,
        window_sec=args.window_sec,
    )
    if args.output:
        atomic_write_json(Path(args.output), anchors)

    summary = {
        "source": anchors["source"],
        "bpm": anchors["tempo"]["bpm"],
        "barCount": len(anchors["bars"]),
        "melodyNoteCount": len(anchors["melodyContour"]),
        "topKey": anchors["keyCandidates"][0] if anchors["keyCandidates"] else None,
        "recommendedWindows": anchors["recommendedWindows"],
        "notes": anchors["notes"],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
