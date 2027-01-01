#!/usr/bin/env python3
"""
SkyDuet Arranger — Zero-Velocity True-Sample Renderer & Pure `.skyduet` v1.2 Compiler.

Key acoustic & engineering guarantees:
  1. 100% zero-velocity rendering using user local `user_samples/<inst>/key_XX.wav`
     (with valley-onset trimming for > 1.35s pre-key bleed, flat steady-state sustain loop
     [0.12s..0.36s] with 60ms equal-power cosine crossfade, optional `inventory.json`
     `acousticProfile` relative loudness calibration, clean linear multi-tap hall reverb,
     and ZERO `tanh` soft-clipping).
  2. Clean pure-Python stdlib fallback (wave/array/math) when optional numpy/soundfile/ffmpeg
     are not installed, so both scripts and unit tests run anywhere with zero external deps.
  3. Interval-aware sustain legato helper (+95ms consonant leap, +30ms m2/M2 step, -22ms re-bow).
  4. Pure `.skyduet` v1.2 export: `schemaVersion: "1.2"`, zero legacy `playMode`, lossless
     `sourceNotes`, `meta.songId`/`songTitle`/`arrangementLabel`, `duetClip.sceneMode` +
     `sharedMemoryClip`/`harmonyHallClip` dual scene slots, native `lockOctaveShift`, and
     user `drumProfiles` from `inventory.json`.
  5. Every output file (including optional `--inbox-dir` delivery) is written atomically via
     `.tmp` + `os.replace` to satisfy SkyDuet's anti-half-write inbox contract.
"""
from __future__ import annotations

import argparse
import array
import json
import math
import os
import shutil
import statistics
import subprocess
import sys
import uuid
import wave
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from skyduet_common import (  # noqa: E402
    CALIBRATED_DRUM_KEY_TO_GM,
    CALIBRATED_GM_TO_DRUM_KEY,
    DEFAULT_LEAD_BUFFER_MS,
    DEFAULT_MAX_LIMIT_MS,
    DEFAULT_TAIL_BUFFER_MS,
    HARMONY_HALL_MAX_LIMIT_MS,
    SCHEMA_VERSION,
    VALID_ACCIDENTAL_POLICIES,
    VALID_MAPPING_MODES,
    VALID_ROLES,
    VALID_SCENE_MODES,
    VALID_SOURCE_KINDS,
    atomic_replace_with_retry,
    atomic_write_json,
    choose_best_octave_shift,
    load_instrument_catalog,
    load_inventory,
    normalize_external_song_id,
    normalize_score_input,
    read_wav_pcm_mono_stdlib,
    sanitize_ascii_id,
)

try:
    import numpy as np  # type: ignore

    HAS_NUMPY = True
except ImportError:
    np = None  # type: ignore
    HAS_NUMPY = False

DEFAULT_SR = 48_000
MAX_PREVIEW_MP3_MB = 1.25


# ---------------------------------------------------------------------------
# 1. Interval-Aware Sustain Legato Helper
# ---------------------------------------------------------------------------
def apply_interval_aware_legato(
    events: List[Dict[str, Any]],
    consonant_overlap_sec: float = 0.095,
    step_overlap_sec: float = 0.030,
    rebow_gap_sec: float = 0.022,
    max_phrase_gap_sec: float = 1.25,
) -> List[Dict[str, Any]]:
    """
    Apply interval-aware legato inside continuous sustain arcs:
      - Consonant leap (|diff| >= 3 st): +95ms overlap
      - Adjacent step (|diff| in {1, 2} st): +30ms tight overlap (prevents half-step beating)
      - Same pitch (diff == 0): -22ms clean re-bow gap
      - Distinct `arc_id` or real rest >= `max_phrase_gap_sec`: untouched.
    """
    out = [dict(e) for e in events]
    for i in range(len(out) - 1):
        cur = out[i]
        nxt = out[i + 1]
        span = float(nxt["time_sec"]) - float(cur["time_sec"])
        cur_arc = cur.get("arc_id")
        nxt_arc = nxt.get("arc_id")
        if cur_arc is not None or nxt_arc is not None:
            in_same_phrase = cur_arc is not None and cur_arc == nxt_arc
        else:
            gap = span - float(cur["duration_sec"])
            in_same_phrase = gap < max_phrase_gap_sec

        if in_same_phrase and span > 0.03:
            c_midi = int(cur.get("sounding_midi", cur.get("midi", 60)))
            n_midi = int(nxt.get("sounding_midi", nxt.get("midi", 60)))
            diff = abs(n_midi - c_midi)
            if diff == 0:
                cur["duration_sec"] = round(max(0.06, span - rebow_gap_sec), 4)
            elif diff <= 2:
                cur["duration_sec"] = round(max(0.08, span + step_overlap_sec), 4)
            else:
                cur["duration_sec"] = round(max(0.10, span + consonant_overlap_sec), 4)
        else:
            cur["duration_sec"] = round(max(0.10, float(cur["duration_sec"])), 4)

    if out:
        out[-1]["duration_sec"] = round(max(0.10, float(out[-1]["duration_sec"])), 4)
    return out


# ---------------------------------------------------------------------------
# 2. WAV I/O, Valley Trimming, Flat Sustain Loop & Linear Hall Reverb
# ---------------------------------------------------------------------------
def _resample_linear(samples: List[float], src_sr: int, dst_sr: int) -> List[float]:
    if src_sr == dst_sr or not samples:
        return samples
    ratio = src_sr / float(dst_sr)
    out_len = max(1, int(round(len(samples) / ratio)))
    out = [0.0] * out_len
    n = len(samples)
    for i in range(out_len):
        pos = i * ratio
        idx = int(pos)
        frac = pos - idx
        if idx + 1 < n:
            out[i] = samples[idx] * (1.0 - frac) + samples[idx + 1] * frac
        else:
            out[i] = samples[min(idx, n - 1)]
    return out


def read_wav_mono_float(wav_path: Path, target_sr: int = DEFAULT_SR) -> List[float]:
    """Read a WAV file as mono float [-1, 1] at `target_sr` (prefers soundfile if available, falls back to stdlib wave)."""
    try:
        import soundfile as sf  # type: ignore

        y, sr = sf.read(str(wav_path), dtype="float32")
        if getattr(y, "ndim", 1) > 1:
            y = y.mean(axis=1)
        data = y.tolist()
        return _resample_linear(data, int(sr), target_sr)
    except ImportError:
        pass

    mono, sr = read_wav_pcm_mono_stdlib(wav_path)
    return _resample_linear(mono, sr, target_sr)


def write_wav_stereo_pcm16_atomic(wav_path: Path, left: List[float], right: List[float], sr: int = DEFAULT_SR) -> Path:
    """Write 16-bit PCM stereo WAV atomically via `.tmp` + `atomic_replace_with_retry`."""
    target = Path(wav_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.parent / f".{target.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"

    n = min(len(left), len(right))
    if HAS_NUMPY:
        interleaved = np.empty(n * 2, dtype=np.int16)
        l_arr = np.clip(np.asarray(left[:n], dtype=np.float32), -1.0, 1.0)
        r_arr = np.clip(np.asarray(right[:n], dtype=np.float32), -1.0, 1.0)
        interleaved[0::2] = np.round(l_arr * 32767.0).astype(np.int16)
        interleaved[1::2] = np.round(r_arr * 32767.0).astype(np.int16)
        pcm_bytes = interleaved.tobytes()
    else:
        pcm = array.array("h")
        for i in range(n):
            lv = max(-1.0, min(1.0, left[i]))
            rv = max(-1.0, min(1.0, right[i]))
            pcm.append(int(round(lv * 32767.0)))
            pcm.append(int(round(rv * 32767.0)))
        if sys.byteorder == "big":
            pcm.byteswap()
        pcm_bytes = pcm.tobytes()

    try:
        with wave.open(str(tmp_path), "wb") as wf:
            wf.setnchannels(2)
            wf.setsampwidth(2)
            wf.setframerate(sr)
            wf.writeframes(pcm_bytes)
        atomic_replace_with_retry(tmp_path, target)
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise
    return target


def trim_valley_onset(samples: List[float], sr: int = DEFAULT_SR, is_drum: bool = False) -> List[float]:
    """
    Trim ~280ms pre-key bleed on long (>1.35s) auto-sampled non-drum recordings by
    locating the amplitude valley in [0.14s..0.36s] and aligning to the real onset.
    """
    if not samples:
        return samples
    peak = max((abs(x) for x in samples), default=0.0) + 1e-9

    if (not is_drum) and len(samples) > int(1.35 * sr):
        head_len = min(len(samples), int(0.55 * sr))
        win = max(1, int(0.015 * sr))
        # Moving average envelope of |x|
        prefix = [0.0] * (head_len + 1)
        for i in range(head_len):
            prefix[i + 1] = prefix[i] + abs(samples[i])
        half = win // 2
        env = [0.0] * head_len
        for i in range(head_len):
            lo = max(0, i - half)
            hi = min(head_len, i + half + 1)
            env[i] = (prefix[hi] - prefix[lo]) / float(max(1, hi - lo))

        s_lo = min(head_len - 1, int(0.14 * sr))
        s_hi = min(head_len, int(0.36 * sr))
        if s_hi > s_lo:
            v_idx = min(range(s_lo, s_hi), key=lambda idx: env[idx])
            post_env_max = max(env[v_idx:head_len], default=0.0)
            if env[v_idx] < post_env_max * 0.45:
                post_end = min(len(samples), v_idx + int(0.35 * sr))
                post_pk = max((abs(samples[i]) for i in range(v_idx, post_end)), default=0.0) + 1e-9
                thresh = post_pk * 0.04
                st = v_idx
                for i in range(v_idx, len(samples)):
                    if abs(samples[i]) > thresh:
                        st = max(v_idx, i - 24)
                        break
                return samples[st:]

    thresh = peak * 0.025
    for i, x in enumerate(samples):
        if abs(x) > thresh:
            return samples[max(0, i - 24) :]
    return samples


def synth_sustain_flat(sample: List[float], dur_sec: float, sr: int = DEFAULT_SR) -> List[float]:
    """
    Loop the flat steady-state sustain body [0.12s..0.36s] with 60ms equal-power cosine
    crossfades so long sustained notes remain luminous and free of mid-sample dips.
    """
    target_n = max(int(0.10 * sr), int(round(dur_sec * sr)))
    rel_n = int(0.065 * sr)
    lo = int(0.12 * sr)
    hi = min(int(0.36 * sr), len(sample) - int(0.04 * sr))
    xf = int(0.060 * sr)

    if len(sample) == 0:
        return [0.0] * target_n

    if target_n <= max(hi, 1) and target_n <= len(sample):
        out = list(sample[:target_n])
    else:
        seg_len = hi - lo
        if seg_len <= xf + 32:
            out = [sample[i % len(sample)] for i in range(target_n)]
        else:
            out = [0.0] * target_n
            first_n = min(hi, target_n, len(sample))
            out[:first_n] = sample[:first_n]
            pos = first_n
            body = sample[lo:hi]
            fade_out = [math.cos((math.pi * 0.5) * i / max(1, xf - 1)) for i in range(xf)]
            fade_in = [math.sin((math.pi * 0.5) * i / max(1, xf - 1)) for i in range(xf)]
            while pos < target_n:
                ov = min(xf, pos, len(body))
                for k in range(ov):
                    out[pos - ov + k] = out[pos - ov + k] * fade_out[k] + body[k] * fade_in[k]
                rem_body = body[ov:]
                take = min(len(rem_body), target_n - pos)
                if take <= 0:
                    break
                out[pos : pos + take] = rem_body[:take]
                pos += take

    fin = min(int(0.010 * sr), len(out))
    for i in range(fin):
        out[i] *= i / float(max(1, fin))
    fout = min(rel_n, len(out))
    start_f = len(out) - fout
    for i in range(fout):
        out[start_f + i] *= math.cos((math.pi * 0.5) * i / float(max(1, fout - 1)))
    return out


def synthesize_fallback_sample(
    midi: Optional[int],
    is_sustain: bool,
    is_drum: bool,
    key_index: int,
    sr: int = DEFAULT_SR,
) -> List[float]:
    """Generate a clean zero-velocity fallback waveform when local `user_samples/` is absent."""
    if is_drum:
        dur = 0.22
        n = int(dur * sr)
        base_f = 65.0 + key_index * 55.0
        out = []
        for i in range(n):
            t = i / float(sr)
            env = math.exp(-t * (18.0 + key_index * 4.0))
            tone = math.sin(2.0 * math.pi * base_f * t * math.exp(-t * 6.0))
            click = math.sin(2.0 * math.pi * (base_f * 3.7) * t) * math.exp(-t * 55.0)
            out.append(0.7 * env * (0.75 * tone + 0.25 * click))
        return out

    freq = 440.0 * (2.0 ** (((midi if midi is not None else 60) - 69) / 12.0))
    dur = 0.9 if is_sustain else 1.1
    n = int(dur * sr)
    out = [0.0] * n
    for i in range(n):
        t = i / float(sr)
        if is_sustain:
            attack = min(1.0, t / 0.085)
            env = attack
            wave_v = (
                0.65 * math.sin(2.0 * math.pi * freq * t)
                + 0.22 * math.sin(4.0 * math.pi * freq * t)
                + 0.10 * math.sin(6.0 * math.pi * freq * t)
            )
        else:
            attack = min(1.0, t / 0.008)
            env = attack * math.exp(-t * 3.2)
            wave_v = (
                0.72 * math.sin(2.0 * math.pi * freq * t)
                + 0.20 * math.sin(4.0 * math.pi * freq * t)
                + 0.08 * math.sin(6.0 * math.pi * freq * t)
            )
        out[i] = 0.72 * env * wave_v
    return out


def load_instrument_bank(
    samples_dir: Optional[Path],
    instrument_id: str,
    profile: Dict[str, Any],
    target_key: int,
    sr: int = DEFAULT_SR,
) -> Tuple[List[List[float]], bool]:
    """Load `user_samples/<inst>/key_XX.wav` bank, falling back cleanly per missing key."""
    is_drum = str(profile.get("archetype") or "") == "unpitched_8key_percussion"
    is_sustain = bool(profile.get("supportsSustain", False))
    n_keys = int(profile.get("keyCount") or (8 if is_drum else 15))
    min_midi_c = int(profile.get("minMidiC") or 60)
    custom_pitches_c = profile.get("customPitchesC") or [50, 57, 60, 62, 65, 67, 69, 72]

    inst_dir = Path(samples_dir) / instrument_id if samples_dir else None
    raw_bank: List[List[float]] = []
    rms_list: List[float] = []
    used_real_samples = False

    for k in range(n_keys):
        wav_file = inst_dir / f"key_{k:02d}.wav" if inst_dir else None
        if wav_file and wav_file.is_file():
            arr = trim_valley_onset(read_wav_mono_float(wav_file, target_sr=sr), sr=sr, is_drum=is_drum)
            used_real_samples = True
        else:
            if is_drum:
                midi = None
            elif n_keys == 8:
                midi = int(custom_pitches_c[min(k, len(custom_pitches_c) - 1)]) + (target_key % 12)
            else:
                from skyduet_common import key_index_to_midi

                midi = key_index_to_midi(k, min_midi_c, target_key)
            arr = synthesize_fallback_sample(midi, is_sustain, is_drum, k, sr=sr)
        raw_bank.append(arr)
        if is_sustain and len(arr) > int(0.14 * sr):
            seg = arr[int(0.12 * sr) : min(len(arr), int(0.36 * sr))]
            rms = math.sqrt(sum(x * x for x in seg) / max(1, len(seg))) + 1e-7
            rms_list.append(rms)

    # Constant per-key capture balance for sustain samples (still 100% zero-velocity)
    if is_sustain and used_real_samples and len(rms_list) == n_keys:
        med = statistics.median(rms_list)
        balanced: List[List[float]] = []
        for arr, r in zip(raw_bank, rms_list):
            scale = max(0.65, min(1.45, med / r))
            balanced.append([x * scale for x in arr])
        return balanced, used_real_samples

    return raw_bank, used_real_samples


def add_clean_hall_reverb(mono: List[float], sr: int = DEFAULT_SR, wet: float = 0.22) -> Tuple[List[float], List[float]]:
    """Pure linear multi-tap stereo hall reverb (ZERO `tanh` soft-clipping, linear peak scaling to 0.88)."""
    n = len(mono)
    if n == 0:
        return [], []

    taps_l = [(0.029, 0.24), (0.047, 0.19), (0.079, 0.15), (0.123, 0.11), (0.187, 0.08), (0.271, 0.055), (0.389, 0.035)]
    taps_r = [(0.034, 0.23), (0.053, 0.18), (0.089, 0.14), (0.137, 0.10), (0.203, 0.075), (0.293, 0.050), (0.419, 0.032)]

    if HAS_NUMPY:
        m = np.asarray(mono, dtype=np.float32)
        wl = np.zeros_like(m)
        wr = np.zeros_like(m)
        for d, g in taps_l:
            sh = int(d * sr)
            if 0 < sh < n:
                wl[sh:] += m[:-sh] * g
        for d, g in taps_r:
            sh = int(d * sr)
            if 0 < sh < n:
                wr[sh:] += m[:-sh] * g
        kernel = np.array([0.2, 0.6, 0.2], dtype=np.float32)
        wl = np.convolve(wl, kernel, mode="same")
        wr = np.convolve(wr, kernel, mode="same")
        out_l = m + wet * wl
        out_r = m + wet * wr
        pk = max(float(np.max(np.abs(out_l))), float(np.max(np.abs(out_r)))) + 1e-9
        scale = 0.88 / pk
        return (out_l * scale).tolist(), (out_r * scale).tolist()

    wl_list = [0.0] * n
    wr_list = [0.0] * n
    for d, g in taps_l:
        sh = int(d * sr)
        if 0 < sh < n:
            for i in range(sh, n):
                wl_list[i] += mono[i - sh] * g
    for d, g in taps_r:
        sh = int(d * sr)
        if 0 < sh < n:
            for i in range(sh, n):
                wr_list[i] += mono[i - sh] * g

    # Gentle 3-tap low-pass smoothing on wet tails
    def _smooth(arr: List[float]) -> List[float]:
        if len(arr) < 3:
            return arr
        res = [0.0] * len(arr)
        res[0] = 0.8 * arr[0] + 0.2 * arr[1]
        for i in range(1, len(arr) - 1):
            res[i] = 0.2 * arr[i - 1] + 0.6 * arr[i] + 0.2 * arr[i + 1]
        res[-1] = 0.2 * arr[-2] + 0.8 * arr[-1]
        return res

    wl_s = _smooth(wl_list)
    wr_s = _smooth(wr_list)
    out_l_list = [mono[i] + wet * wl_s[i] for i in range(n)]
    out_r_list = [mono[i] + wet * wr_s[i] for i in range(n)]
    pk = max(max((abs(x) for x in out_l_list), default=0.0), max((abs(x) for x in out_r_list), default=0.0)) + 1e-9
    scale = 0.88 / pk
    return [x * scale for x in out_l_list], [x * scale for x in out_r_list]


def _default_track_gain(
    track: Dict[str, Any],
    acoustic_profile: Optional[Dict[str, Any]] = None,
) -> float:
    if track.get("gain") is not None:
        return float(track["gain"])
    if track["is_drum"]:
        base = 0.27
    elif track["role"] == "bass":
        base = 0.28
    elif track["supports_sustain"]:
        base = 0.30
    else:
        base = 0.42

    # When inventory.json provides observational `acousticProfile.referencePeakDb`, apply a
    # bounded relative loudness factor so zero-velocity preview reflects true in-game balance
    # between quieter and louder instruments (clamped safely to [-9 dB, +6 dB]).
    if isinstance(acoustic_profile, dict):
        ref_db = acoustic_profile.get("referencePeakDb")
        if isinstance(ref_db, (int, float)) and math.isfinite(ref_db) and ref_db > -60.0:
            delta_db = max(-9.0, min(6.0, float(ref_db) - (-14.0)))
            return round(base * (10.0 ** (delta_db / 20.0)), 4)
    return base


def _find_ffmpeg() -> Optional[str]:
    try:
        import imageio_ffmpeg  # type: ignore

        return str(imageio_ffmpeg.get_ffmpeg_exe())
    except Exception:
        pass
    return shutil.which("ffmpeg")


def transcode_preview_mp3_atomic(
    wav_path: Path,
    mp3_path: Path,
    duration_sec: float,
    max_mb: float = MAX_PREVIEW_MP3_MB,
    timeout_sec: float = 120.0,
) -> Optional[Dict[str, Any]]:
    """Transcode preview MP3 under `max_mb` atomically via `.tmp` + `atomic_replace_with_retry`, if ffmpeg exists."""
    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        return None
    target = Path(mp3_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.parent / f".{target.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp.mp3"

    # Compute safe bitrate keeping file comfortably under max_mb (default < 1.25 MB < 1.3 MB cap)
    dur = max(5.0, duration_sec + 1.5)
    target_kbps = int((max_mb * 1024.0 * 8.0 * 0.92) / dur)
    bitrate_k = max(32, min(96, target_kbps))

    try:
        subprocess.run(
            [ffmpeg, "-y", "-i", str(wav_path), "-codec:a", "libmp3lame", "-b:a", f"{bitrate_k}k", str(tmp_path)],
            check=True,
            timeout=timeout_sec,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        atomic_replace_with_retry(tmp_path, target)
    except subprocess.TimeoutExpired:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        return {
            "ok": False,
            "error": "ffmpeg_timeout",
            "timeoutSec": timeout_sec,
            "warning": f"ffmpeg preview transcode timed out after {timeout_sec:.0f}s; WAV preview remains available.",
        }
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        return None

    size_mb = round(target.stat().st_size / (1024.0 * 1024.0), 3)
    exceeds_limit = size_mb > max_mb
    info: Dict[str, Any] = {
        "ok": True,
        "path": str(target),
        "bitrateKbps": bitrate_k,
        "sizeMb": size_mb,
        "maxMb": max_mb,
        "exceedsLimit": exceeds_limit,
    }
    if exceeds_limit:
        info["warning"] = (
            f"Preview MP3 ({size_mb:.3f} MB) exceeds {max_mb:.2f} MB target cap even at {bitrate_k} kbps; "
            "consider splitting long audio into shorter preview segments for listening."
        )
    return info


# ---------------------------------------------------------------------------
# 3. Pure `.skyduet` v1.2 Compiler
# ---------------------------------------------------------------------------
def compile_skyduet_project(
    norm: Dict[str, Any],
    max_limit_ms: Optional[int] = None,
    legacy_octave_lock: bool = False,
    inventory: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Compile normalized arrangement into a pure `.skyduet` v1.2 dict:
    - `schemaVersion: "1.2"` with ZERO legacy `playMode`.
    - Preserves lossless `sourceNotes` (INV-2) and song-aggregation `meta.songId` /
      `meta.songTitle` / `meta.artist` / `meta.arrangementLabel`.
    - Emits `duetClip.sceneMode` and dual scene slots (`sharedMemoryClip` / `harmonyHallClip`).
    - Emits native `lockOctaveShift: true` on octave-locked tracks; optional `legacy_octave_lock=True`
      keeps pre-#74 `(midi+12, octaveShift=-1)` encoding only when explicitly requested.
    - Uses `inventory.json` `drumProfiles` for drum tracks when no custom track `drumMap` is set.
    """
    tracks_out: List[Dict[str, Any]] = []
    target_key = int(norm["target_key"]) % 12
    max_end_sec = 0.0
    inv_drum_profiles = (inventory or {}).get("drumProfiles") or {}

    for idx, tr in enumerate(norm["tracks"]):
        evs = tr["events"]
        if tr["apply_legato"] and tr["supports_sustain"] and evs:
            evs = apply_interval_aware_legato(evs)

        for e in evs:
            max_end_sec = max(max_end_sec, float(e["time_sec"]) + float(e["duration_sec"]))

        octave_shift = int(tr["octave_shift"])
        lock_octave = bool(tr["lock_octave_shift"])
        midi_offset = 0

        if not tr["is_drum"] and not tr["is_pitched_8"] and lock_octave and legacy_octave_lock and octave_shift == 0:
            raw_midis = [int(e["midi"]) for e in evs if e.get("midi") is not None]
            prof = tr["profile"]
            key_off = target_key % 12
            base_min = min(int(prof["minMidiC"]), int(prof["maxMidiC"])) + key_off
            base_max = max(int(prof["minMidiC"]), int(prof["maxMidiC"])) + key_off
            if raw_midis and choose_best_octave_shift(raw_midis, base_min, base_max) != 0:
                if max(raw_midis) + 12 <= 127:
                    octave_shift = -1
                    midi_offset = 12
                elif min(raw_midis) >= 12:
                    octave_shift = 1
                    midi_offset = -12

        source_notes: List[Dict[str, Any]] = []
        if tr["is_drum"]:
            for e in evs:
                gm = int(e.get("gm_drum") or CALIBRATED_DRUM_KEY_TO_GM.get(int(e["key_index"]), 36))
                source_notes.append(
                    {
                        "timeMs": max(0, int(round(float(e["time_sec"]) * 1000.0))),
                        "durationMs": max(40, int(round(float(e["duration_sec"]) * 1000.0))),
                        "gmDrum": gm,
                        "velocity": max(1, min(127, int(e.get("velocity", 100)))),
                    }
                )
            source_notes.sort(key=lambda x: (x["timeMs"], x["gmDrum"]))
        else:
            for e in evs:
                if e.get("midi") is None:
                    continue
                midi_out = max(0, min(127, int(e["midi"]) + midi_offset))
                source_notes.append(
                    {
                        "timeMs": max(0, int(round(float(e["time_sec"]) * 1000.0))),
                        "durationMs": max(40, int(round(float(e["duration_sec"]) * 1000.0))),
                        "midi": midi_out,
                        "velocity": max(1, min(127, int(e.get("velocity", 100)))),
                    }
                )
            source_notes.sort(key=lambda x: (x["timeMs"], x["midi"]))

        mode_out = tr["mode"] if tr["mode"] in VALID_MAPPING_MODES else (
            "gm_drum_8key" if tr["is_drum"] else ("pitched_8key" if tr["is_pitched_8"] else "melody_15key")
        )
        source_kind_out = tr["source_kind"] if tr["source_kind"] in VALID_SOURCE_KINDS else (
            "gm_percussion" if tr["is_drum"] else "pitched"
        )
        role_aliases = {"solo": "melody", "ornament": "harmony", "ambient": "harmony", "accomp": "harmony"}
        raw_role = str(tr["role"]).lower()
        role_out = raw_role if raw_role in VALID_ROLES else role_aliases.get(
            raw_role, "percussion" if tr["is_drum"] else "melody"
        )
        record_order_out = max(1, int(tr["record_order"]))

        mapping: Dict[str, Any] = dict(tr.get("extra_mapping_fields") or {})
        mapping.update(
            {
                "mode": mode_out,
                "targetInstrumentId": tr["instrument_id"],
                "octaveShift": octave_shift,
            }
        )
        if lock_octave:
            mapping["lockOctaveShift"] = True
        if tr["is_drum"]:
            mapping["drumSimplifyLevel"] = str(tr.get("drum_simplify_level") or "full")
            if tr.get("drum_map"):
                mapping["drumMap"] = {str(k): int(v) for k, v in sorted(tr["drum_map"].items())}
            elif tr["instrument_id"] in inv_drum_profiles and inv_drum_profiles[tr["instrument_id"]].get("gmDrumMap"):
                inv_dmap = inv_drum_profiles[tr["instrument_id"]]["gmDrumMap"]
                mapping["drumMap"] = {str(k): int(v) for k, v in sorted(inv_dmap.items())}
            elif tr["instrument_id"] == "drum_standard":
                mapping["drumMap"] = {str(gm): int(key) for gm, key in sorted(CALIBRATED_GM_TO_DRUM_KEY.items())}

        track_obj: Dict[str, Any] = dict(tr.get("extra_track_fields") or {})
        track_obj.update(
            {
                "id": sanitize_ascii_id(tr["id"], default=f"track_{idx + 1}"),
                "name": tr["name"],
                "sourceKind": source_kind_out,
                "role": role_out,
                "recordOrder": record_order_out,
                "isAnchorTrack": bool(tr["is_anchor_track"]),
                "muted": bool(tr["muted"]),
                "mapping": mapping,
                "sourceNotes": source_notes,
            }
        )
        tracks_out.append(track_obj)

    # Guarantee exactly one anchor track among active tracks if any exist
    active_out = [t for t in tracks_out if not t["muted"] and t["sourceNotes"]]
    if active_out and not any(t["isAnchorTrack"] for t in active_out):
        active_out[0]["isAnchorTrack"] = True

    dur_ms = int(round((max_end_sec + 1.5) * 1000.0)) if max_end_sec > 0 else 0
    limit_ms = int(
        max_limit_ms
        if max_limit_ms is not None
        else (norm["max_limit_ms"] if norm.get("max_limit_ms") is not None else DEFAULT_MAX_LIMIT_MS)
    )
    lead_ms = max(0, int(norm["lead_buffer_ms"] if norm.get("lead_buffer_ms") is not None else DEFAULT_LEAD_BUFFER_MS))
    tail_ms = max(0, int(norm["tail_buffer_ms"] if norm.get("tail_buffer_ms") is not None else DEFAULT_TAIL_BUFFER_MS))
    active_win_ms = max(1_000, limit_ms - lead_ms - tail_ms)
    start_ms = max(0, int(norm["clip_start_ms"] if norm.get("clip_start_ms") is not None else 0))
    end_ms = max(0, int(norm["clip_end_ms"] if norm.get("clip_end_ms") is not None else 0))
    if end_ms <= start_ms:
        end_ms = min(dur_ms, start_ms + active_win_ms) if dur_ms > 0 else active_win_ms

    raw_scene_mode = str(norm.get("scene_mode") or "").strip().lower()
    if max_limit_ms == HARMONY_HALL_MAX_LIMIT_MS and raw_scene_mode == "shared_memory":
        scene_mode_out = "harmony_hall"
    elif raw_scene_mode in VALID_SCENE_MODES:
        scene_mode_out = raw_scene_mode
    elif len(tracks_out) > 1:
        scene_mode_out = "shared_memory" if limit_ms == DEFAULT_MAX_LIMIT_MS else (
            "harmony_hall" if limit_ms == HARMONY_HALL_MAX_LIMIT_MS else "custom"
        )
    else:
        scene_mode_out = "full_song"

    shared_memory_clip = norm.get("shared_memory_clip")
    harmony_hall_clip = norm.get("harmony_hall_clip")
    if scene_mode_out == "shared_memory" and shared_memory_clip is None and end_ms > start_ms:
        shared_memory_clip = {"startMs": start_ms, "endMs": end_ms}
    elif scene_mode_out == "harmony_hall" and harmony_hall_clip is None and end_ms > start_ms:
        harmony_hall_clip = {"startMs": start_ms, "endMs": end_ms}

    accidental_policy_out = (
        norm["accidental_policy"] if norm["accidental_policy"] in VALID_ACCIDENTAL_POLICIES else "nearest_diatonic"
    )

    meta_obj: Dict[str, Any] = dict(norm.get("extra_meta_fields") or {})
    meta_obj.update(
        {
            "title": norm["title"],
            "sourceType": norm["source_type"],
            "bpm": float(norm["bpm"]),
            "durationMs": dur_ms,
        }
    )
    if norm.get("song_id"):
        normalized_sid = normalize_external_song_id(str(norm["song_id"]))
        if normalized_sid:
            meta_obj["songId"] = normalized_sid
    if norm.get("song_title"):
        meta_obj["songTitle"] = str(norm["song_title"])
    if norm.get("artist"):
        meta_obj["artist"] = str(norm["artist"])
    if norm.get("arrangement_label"):
        meta_obj["arrangementLabel"] = str(norm["arrangement_label"])

    tuning_obj: Dict[str, Any] = dict(norm.get("extra_tuning_fields") or {})
    tuning_obj.update(
        {
            "targetKey": target_key,
            "accidentalPolicy": accidental_policy_out,
        }
    )
    duet_clip_obj: Dict[str, Any] = dict(norm.get("extra_duet_clip_fields") or {})
    duet_clip_obj.update(
        {
            "maxLimitMs": limit_ms,
            "leadBufferMs": lead_ms,
            "tailBufferMs": tail_ms,
            "startMs": start_ms,
            "endMs": end_ms,
            "sceneMode": scene_mode_out,
        }
    )
    if isinstance(shared_memory_clip, dict):
        sm_start = max(0, int(shared_memory_clip["startMs"]))
        sm_end = max(sm_start, int(shared_memory_clip["endMs"]))
        duet_clip_obj["sharedMemoryClip"] = {
            "startMs": sm_start,
            "endMs": sm_end,
        }
    if isinstance(harmony_hall_clip, dict):
        hh_start = max(0, int(harmony_hall_clip["startMs"]))
        hh_end = max(hh_start, int(harmony_hall_clip["endMs"]))
        duet_clip_obj["harmonyHallClip"] = {
            "startMs": hh_start,
            "endMs": hh_end,
        }

    project: Dict[str, Any] = dict(norm.get("extra_root_fields") or {})
    project.pop("playMode", None)
    project.pop("highlightClip", None)
    project.update(
        {
            "schemaVersion": SCHEMA_VERSION,
            "meta": meta_obj,
            "tuning": tuning_obj,
            "duetClip": duet_clip_obj,
            "tracks": tracks_out,
        }
    )
    return project


# ---------------------------------------------------------------------------
# 4. End-to-End Render + Compile Runner
# ---------------------------------------------------------------------------
def render_and_compile(
    raw: Dict[str, Any],
    out_dir: Path,
    prefix: str,
    samples_dir: Optional[Path] = None,
    instruments_path: Optional[Path] = None,
    inventory_path: Optional[Path] = None,
    inbox_dir: Optional[Path] = None,
    max_limit_ms: Optional[int] = None,
    legacy_octave_lock: bool = False,
    wet: float = 0.22,
    sr: int = DEFAULT_SR,
    skip_audio: bool = False,
) -> Dict[str, Any]:
    resolved_inv_path = inventory_path
    if resolved_inv_path is None and samples_dir is not None:
        sibling_inv = Path(samples_dir).parent / "inventory.json"
        if sibling_inv.is_file():
            resolved_inv_path = sibling_inv

    resolved_samples_dir = samples_dir
    if resolved_samples_dir is None and resolved_inv_path is not None:
        sibling_samples = Path(resolved_inv_path).parent / "user_samples"
        if sibling_samples.is_dir():
            resolved_samples_dir = sibling_samples

    inventory = load_inventory(resolved_inv_path)
    catalog = load_instrument_catalog(instruments_path, inventory_path=resolved_inv_path)
    norm = normalize_score_input(raw, catalog, inventory=inventory)

    # Apply interval-aware legato for sustain tracks that request it
    for tr in norm["tracks"]:
        if tr["apply_legato"] and tr["supports_sustain"] and tr["events"]:
            tr["events"] = apply_interval_aware_legato(tr["events"])
            tr["apply_legato"] = False  # Already applied so compile won't double-apply

    safe_prefix = sanitize_ascii_id(prefix, default="arrangement")
    out_root = Path(out_dir)
    out_root.mkdir(parents=True, exist_ok=True)

    project = compile_skyduet_project(
        norm,
        max_limit_ms=max_limit_ms,
        legacy_octave_lock=legacy_octave_lock,
        inventory=inventory,
    )
    skyduet_path = atomic_write_json(out_root / f"{safe_prefix}.skyduet", project)

    inbox_path: Optional[Path] = None
    if inbox_dir is not None:
        inbox_root = Path(inbox_dir)
        inbox_root.mkdir(parents=True, exist_ok=True)
        inbox_path = atomic_write_json(inbox_root / f"{safe_prefix}.skyduet", project)

    result: Dict[str, Any] = {
        "schemaVersion": project["schemaVersion"],
        "skyduetPath": str(skyduet_path),
        "inboxPath": str(inbox_path) if inbox_path else None,
        "title": project["meta"]["title"],
        "songId": project["meta"].get("songId"),
        "arrangementLabel": project["meta"].get("arrangementLabel"),
        "sceneMode": project["duetClip"]["sceneMode"],
        "durationMs": project["meta"]["durationMs"],
        "maxLimitMs": project["duetClip"]["maxLimitMs"],
        "trackCount": len(project["tracks"]),
        "usedInventory": inventory is not None,
        "audio": None,
    }

    if skip_audio:
        return result

    active_tracks = [t for t in norm["tracks"] if not t["muted"] and t["events"]]
    total_dur = max(
        (float(e["time_sec"]) + float(e["duration_sec"]) for t in active_tracks for e in t["events"]),
        default=1.0,
    )
    buf_len = max(sr, int((total_dur + 2.2) * sr))
    mix_arr = np.zeros(buf_len, dtype=np.float32) if HAS_NUMPY else None
    mix_buf: List[float] = [] if HAS_NUMPY else [0.0] * buf_len
    stem_info: Dict[str, Dict[str, Any]] = {}
    acoustic_profiles = (inventory or {}).get("acousticProfiles") or {}

    for tr in active_tracks:
        bank, used_real = load_instrument_bank(
            samples_dir=resolved_samples_dir,
            instrument_id=tr["instrument_id"],
            profile=tr["profile"],
            target_key=norm["target_key"],
            sr=sr,
        )
        ac_prof = acoustic_profiles.get(tr["instrument_id"])
        gain = _default_track_gain(tr, acoustic_profile=ac_prof)
        is_sus = tr["supports_sustain"]
        n_keys = len(bank)

        if HAS_NUMPY and mix_arr is not None:
            stem = np.zeros(buf_len, dtype=np.float32)
            for ev in tr["events"]:
                st = int(round(float(ev["time_sec"]) * sr))
                key = max(0, min(n_keys - 1, int(ev["key_index"])))
                w = synth_sustain_flat(bank[key], float(ev["duration_sec"]), sr=sr) if is_sus else bank[key]
                end = min(buf_len, st + len(w))
                if st >= 0 and end > st:
                    stem[st:end] += np.asarray(w[: end - st], dtype=np.float32) * gain
            active_vals = stem[np.abs(stem) > 1e-4]
            rms = round(float(np.sqrt(np.mean(active_vals ** 2))), 4) if len(active_vals) else 0.0
            mix_arr += stem
        else:
            stem_sq = 0.0
            stem_cnt = 0
            for ev in tr["events"]:
                st = int(round(float(ev["time_sec"]) * sr))
                key = max(0, min(n_keys - 1, int(ev["key_index"])))
                w = synth_sustain_flat(bank[key], float(ev["duration_sec"]), sr=sr) if is_sus else bank[key]
                end = min(buf_len, st + len(w))
                if st >= 0 and end > st:
                    for i in range(end - st):
                        v = w[i] * gain
                        mix_buf[st + i] += v
                        if abs(v) > 1e-4:
                            stem_sq += v * v
                            stem_cnt += 1
            rms = round(math.sqrt(stem_sq / stem_cnt), 4) if stem_cnt else 0.0

        stem_info[tr["id"]] = {
            "instrumentId": tr["instrument_id"],
            "usedRealSamples": used_real,
            "appliedGain": gain,
            "acousticProfileRefDb": ac_prof.get("referencePeakDb") if isinstance(ac_prof, dict) else None,
            "activeRms": rms,
        }

    if HAS_NUMPY and mix_arr is not None:
        mix_buf = mix_arr.tolist()

    pk_dry = max((abs(x) for x in mix_buf), default=0.0) + 1e-9
    dry_norm = [x / pk_dry * 0.88 for x in mix_buf]
    rev_l, rev_r = add_clean_hall_reverb(mix_buf, sr=sr, wet=wet)

    dry_wav = write_wav_stereo_pcm16_atomic(out_root / f"{safe_prefix}_dry.wav", dry_norm, dry_norm, sr=sr)
    rev_wav = write_wav_stereo_pcm16_atomic(out_root / f"{safe_prefix}_reverb.wav", rev_l, rev_r, sr=sr)
    mp3_info = transcode_preview_mp3_atomic(rev_wav, out_root / f"{safe_prefix}_reverb.mp3", total_dur)

    result["audio"] = {
        "sampleRate": sr,
        "dryWav": str(dry_wav),
        "reverbWav": str(rev_wav),
        "previewMp3": mp3_info,
        "stems": stem_info,
    }
    return result


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Render zero-velocity true-sample preview and compile pure .skyduet v1.2.")
    parser.add_argument("--input", required=True, help="Input arranger JSON or .skyduet file.")
    parser.add_argument("--out-dir", required=True, help="Output directory for .skyduet and rendered audio.")
    parser.add_argument("--prefix", required=True, help="ASCII output filename prefix.")
    parser.add_argument("--samples-dir", help="Path to SkyDuet local user_samples directory.")
    parser.add_argument("--inventory", help="Path to SkyDuet <data_dir>/inventory.json (loads acousticProfile & drumProfiles).")
    parser.add_argument("--inbox-dir", help="Optional SkyDuet <data_dir>/inbox directory for atomic .tmp -> rename hot delivery.")
    parser.add_argument("--instruments", help="Optional path to data/instruments.json.")
    parser.add_argument("--max-limit-ms", type=int, default=None, help="Override duetClip.maxLimitMs (default: 120000).")
    parser.add_argument("--legacy-octave-lock", action="store_true", help="Optional pre-#74 (midi+12, octaveShift=-1) compat encoding for locked tracks.")
    parser.add_argument("--wet", type=float, default=0.22, help="Linear hall reverb wet level (default: 0.22).")
    parser.add_argument("--sample-rate", type=int, default=DEFAULT_SR, help="Render sample rate (default: 48000).")
    parser.add_argument("--skip-audio", action="store_true", help="Only compile and atomically export .skyduet without WAV/MP3 rendering.")
    args = parser.parse_args(argv)

    raw = json.loads(Path(args.input).read_text(encoding="utf-8"))
    res = render_and_compile(
        raw=raw,
        out_dir=Path(args.out_dir),
        prefix=args.prefix,
        samples_dir=Path(args.samples_dir) if args.samples_dir else None,
        instruments_path=Path(args.instruments) if args.instruments else None,
        inventory_path=Path(args.inventory) if args.inventory else None,
        inbox_dir=Path(args.inbox_dir) if args.inbox_dir else None,
        max_limit_ms=args.max_limit_ms,
        legacy_octave_lock=args.legacy_octave_lock,
        wet=args.wet,
        sr=args.sample_rate,
        skip_audio=args.skip_audio,
    )
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
