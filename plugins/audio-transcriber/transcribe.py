#!/usr/bin/env python3
"""SkyDuet AI Audio-to-MIDI Transcriber Sidecar CLI.

Supports:
- Fast single-pass polyphonic transcription (Basic Pitch via ONNX Runtime)
- Multitrack 4-stem separation (Demucs htdemucs) + Basic Pitch + 3-band Drum Onset Detector
- Sky: Children of the Light note filtering (min duration, min velocity, Skyline monophonic)
- Real-time JSON-Lines progress reporting on stdout
"""

from __future__ import annotations

import argparse
import contextlib
import importlib.util
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

SUPPORTED_AUDIO_EXTS = {".mp3", ".wav", ".flac", ".m4a", ".ogg"}
DEFAULT_SAMPLE_RATE = 44100


def configure_utf8_stdio() -> None:
    """Force UTF-8 encoding with replacement error handling on stdout/stderr.

    Safely skips mock or redirected streams that do not implement ``reconfigure``.
    """
    for stream in (sys.stdout, sys.stderr):
        reconfig = getattr(stream, "reconfigure", None)
        if callable(reconfig):
            try:
                reconfig(encoding="utf-8", errors="replace")
            except Exception:
                pass


def _utf8_subprocess_env() -> Dict[str, str]:
    """Return a copy of the process environment with UTF-8 enforced for Python children."""
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    return env


configure_utf8_stdio()


@dataclass
class NoteEvent:
    """Normalized MIDI note event in seconds."""

    start_sec: float
    end_sec: float
    pitch: int
    velocity: int

    @property
    def duration_ms(self) -> float:
        return max(0.0, (self.end_sec - self.start_sec) * 1000.0)


@dataclass
class MidiTrackSpec:
    """Specification for a single output MIDI track."""

    name: str
    channel: int
    program: Optional[int]
    notes: List[NoteEvent]


def emit_progress(
    stage: str,
    progress: int,
    message: str,
    **extra: Any,
) -> None:
    """Emit a single JSON-Lines progress message on stdout and flush immediately."""
    payload: Dict[str, Any] = {
        "stage": stage,
        "progress": int(max(0, min(100, progress))),
        "message": message,
    }
    payload.update(extra)
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _has_module(name: str) -> bool:
    return importlib.util.find_spec(name) is not None


def resolve_ffmpeg_exe() -> Optional[str]:
    """Return path to bundled imageio-ffmpeg binary or fallback to system ffmpeg."""
    if _has_module("imageio_ffmpeg"):
        try:
            import imageio_ffmpeg  # type: ignore

            exe = imageio_ffmpeg.get_ffmpeg_exe()
            if exe and os.path.isfile(exe):
                return exe
        except Exception:
            pass
    return shutil.which("ffmpeg")


def run_self_check(fast: bool = False) -> Dict[str, Any]:
    """Inspect runtime dependencies and (unless fast=True) GPU availability without mutating state."""
    has_onnx = _has_module("onnxruntime")
    has_basic_pitch = _has_module("basic_pitch")
    has_demucs = _has_module("demucs")
    has_mido = _has_module("mido")
    has_scipy = _has_module("scipy")
    has_soundfile = _has_module("soundfile")
    has_imageio_ffmpeg = _has_module("imageio_ffmpeg")
    has_torch = _has_module("torch")

    if fast:
        # Fast startup probe: use importlib.util.find_spec only; skip heavy imports.
        ffmpeg_path = shutil.which("ffmpeg")
        has_ffmpeg = has_imageio_ffmpeg or (ffmpeg_path is not None)
    else:
        ffmpeg_path = resolve_ffmpeg_exe()
        has_ffmpeg = ffmpeg_path is not None

    gpu_available = False
    gpu_backend: Optional[str] = None

    if not fast:
        if has_torch:
            try:
                import torch  # type: ignore

                if torch.cuda.is_available():
                    gpu_available = True
                    gpu_backend = "cuda"
            except Exception:
                pass

        if not gpu_available and has_onnx:
            try:
                import onnxruntime as ort  # type: ignore

                providers = ort.get_available_providers()
                for candidate in ("CUDAExecutionProvider", "DmlExecutionProvider"):
                    if candidate in providers:
                        gpu_available = True
                        gpu_backend = candidate
                        break
            except Exception:
                pass

    core_ready = (
        has_onnx and has_basic_pitch and has_mido and has_scipy and has_ffmpeg
    )
    return {
        "ok": core_ready,
        "fast": bool(fast),
        "pythonVersion": sys.version.split()[0],
        "onnxruntime": has_onnx,
        "basicPitch": has_basic_pitch,
        "demucs": has_demucs,
        "mido": has_mido,
        "scipy": has_scipy,
        "soundfile": has_soundfile,
        "imageioFfmpeg": has_imageio_ffmpeg,
        "torch": has_torch,
        "ffmpegAvailable": has_ffmpeg,
        "ffmpegPath": ffmpeg_path,
        "gpuAvailable": gpu_available,
        "gpuBackend": gpu_backend,
    }


def decode_audio_to_wav(
    input_path: str | Path,
    output_wav_path: str | Path,
    sample_rate: int = DEFAULT_SAMPLE_RATE,
    channels: int = 2,
) -> Path:
    """Decode any supported audio format into standard 16-bit PCM WAV via ffmpeg."""
    in_path = Path(input_path)
    out_path = Path(output_wav_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    if not in_path.is_file():
        raise FileNotFoundError(f"输入音频文件不存在: {in_path}")

    ffmpeg_exe = resolve_ffmpeg_exe()
    if ffmpeg_exe:
        cmd = [
            ffmpeg_exe,
            "-y",
            "-v",
            "error",
            "-i",
            str(in_path),
            "-ar",
            str(sample_rate),
            "-ac",
            str(channels),
            "-sample_fmt",
            "s16",
            str(out_path),
        ]
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=_utf8_subprocess_env(),
            check=False,
        )
        if proc.returncode != 0:
            err_detail = (proc.stderr or proc.stdout or "").strip()
            raise RuntimeError(f"FFmpeg 音频解码失败: {err_detail}")
        return out_path

    # Fallback when input is already a WAV file and ffmpeg is unavailable
    if in_path.suffix.lower() == ".wav":
        shutil.copyfile(in_path, out_path)
        return out_path

    raise RuntimeError(
        "未找到可用的 FFmpeg（imageio-ffmpeg 或系统 ffmpeg），无法解码非 WAV 音频"
    )


def load_mono_pcm(wav_path: str | Path) -> Tuple[Any, int]:
    """Load a WAV file as normalized mono float samples in [-1.0, 1.0]."""
    path = Path(wav_path)
    if _has_module("soundfile") and _has_module("numpy"):
        import numpy as np  # type: ignore
        import soundfile as sf  # type: ignore

        data, sr = sf.read(str(path), dtype="float32", always_2d=True)
        mono = np.mean(data, axis=1, dtype=np.float32)
        return mono, int(sr)

    # Pure Python stdlib wave fallback (supports 8/16/32-bit PCM WAV)
    with wave.open(str(path), "rb") as wf:
        n_channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        sr = wf.getframerate()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)

    if sampwidth == 2:
        total_samples = len(raw) // 2
        ints = struct.unpack(f"<{total_samples}h", raw)
        scale = 32768.0
    elif sampwidth == 1:
        ints = tuple(b - 128 for b in raw)
        scale = 128.0
    elif sampwidth == 4:
        total_samples = len(raw) // 4
        ints = struct.unpack(f"<{total_samples}i", raw)
        scale = 2147483648.0
    else:
        raise RuntimeError(f"不支持的 WAV 采样位宽: {sampwidth * 8} bit")

    mono_list: List[float] = []
    if n_channels == 1:
        mono_list = [v / scale for v in ints]
    else:
        inv = 1.0 / (scale * n_channels)
        for idx in range(0, len(ints), n_channels):
            chunk = ints[idx : idx + n_channels]
            mono_list.append(sum(chunk) * inv)

    if _has_module("numpy"):
        import numpy as np  # type: ignore

        return np.asarray(mono_list, dtype=np.float32), int(sr)
    return mono_list, int(sr)


def _is_weak_octave_overtone(low: NoteEvent, high: NoteEvent) -> bool:
    """Return True when `high` is a strict upper-octave (+12/+24 st) weak harmonic of `low`."""
    diff = high.pitch - low.pitch
    if diff not in (12, 24):
        return False
    return (
        high.velocity <= int(round(low.velocity * 0.72))
        and (low.velocity - high.velocity) >= 15
    )


def merge_same_pitch_rearticulations(
    notes: Sequence[NoteEvent],
    max_gap_ms: float = 85.0,
) -> Tuple[List[NoteEvent], int]:
    """Merge fragmented same-pitch notes separated by tiny gaps (<= max_gap_ms) into held tones."""
    if not notes:
        return [], 0
    max_gap_sec = max(0.0, float(max_gap_ms) / 1000.0)
    ordered = sorted(notes, key=lambda n: (n.pitch, n.start_sec, -n.velocity))
    merged: List[NoteEvent] = []
    merged_count = 0

    for note in ordered:
        if (
            merged
            and merged[-1].pitch == note.pitch
            and (note.start_sec - merged[-1].end_sec) <= max_gap_sec
        ):
            prev = merged[-1]
            prev.end_sec = max(prev.end_sec, note.end_sec)
            prev.velocity = max(prev.velocity, note.velocity)
            merged_count += 1
        else:
            merged.append(
                NoteEvent(
                    start_sec=note.start_sec,
                    end_sec=note.end_sec,
                    pitch=note.pitch,
                    velocity=note.velocity,
                )
            )

    merged.sort(key=lambda n: (n.start_sec, n.pitch))
    return merged, merged_count


def thin_polyphonic_accompaniment(
    notes: Sequence[NoteEvent],
    max_polyphony: int = 3,
    cluster_window_ms: float = 35.0,
    min_onset_gap_ms: float = 90.0,
    weak_chatter_vel: int = 55,
) -> Tuple[List[NoteEvent], int]:
    """Limit concurrent chord density and drop rapid weak accompaniment chatter for zero-velocity Sky."""
    if not notes:
        return [], 0
    limit = max(1, int(max_polyphony))
    cluster_sec = max(0.0, float(cluster_window_ms) / 1000.0)
    min_gap_sec = max(0.0, float(min_onset_gap_ms) / 1000.0)

    ordered = sorted(notes, key=lambda n: (n.start_sec, n.pitch, -n.velocity))
    kept: List[NoteEvent] = []
    dropped = 0

    idx = 0
    last_strong_onset = -1e9
    while idx < len(ordered):
        anchor_start = ordered[idx].start_sec
        cluster = [ordered[idx]]
        j = idx + 1
        while j < len(ordered) and (ordered[j].start_sec - anchor_start) <= cluster_sec:
            cluster.append(ordered[j])
            j += 1

        # Deduplicate exact pitch in cluster (keep strongest/longest)
        by_pitch: Dict[int, NoteEvent] = {}
        for cand in cluster:
            prev = by_pitch.get(cand.pitch)
            if prev is None:
                by_pitch[cand.pitch] = cand
            else:
                if (cand.velocity, cand.end_sec - cand.start_sec) > (
                    prev.velocity,
                    prev.end_sec - prev.start_sec,
                ):
                    by_pitch[cand.pitch] = cand
                dropped += 1
        uniq = sorted(by_pitch.values(), key=lambda n: n.pitch)

        # Suppress weak upper-octave overtones inside chord clusters
        pruned: List[NoteEvent] = []
        for cand in uniq:
            if any(_is_weak_octave_overtone(low, cand) for low in uniq if low.pitch < cand.pitch):
                dropped += 1
            else:
                pruned.append(cand)
        if not pruned:
            pruned = uniq

        # Drop isolated weak rapid chatter immediately after a stronger onset
        if (
            len(pruned) == 1
            and pruned[0].velocity < weak_chatter_vel
            and (anchor_start - last_strong_onset) < min_gap_sec
        ):
            dropped += 1
            idx = j
            continue

        if len(pruned) <= limit:
            selected = pruned
        else:
            # Keep lowest root + highest voice, then strongest distinct pitch classes
            selected = [pruned[0], pruned[-1]] if limit >= 2 else [max(pruned, key=lambda n: (n.velocity, n.pitch))]
            middle = sorted(
                pruned[1:-1] if limit >= 2 else [],
                key=lambda n: (n.velocity, n.end_sec - n.start_sec, n.pitch),
                reverse=True,
            )
            used_pcs = {n.pitch % 12 for n in selected}
            for cand in middle:
                if len(selected) >= limit:
                    break
                if (cand.pitch % 12) not in used_pcs:
                    selected.append(cand)
                    used_pcs.add(cand.pitch % 12)
            for cand in middle:
                if len(selected) >= limit:
                    break
                if cand not in selected:
                    selected.append(cand)
            dropped += len(pruned) - len(selected)

        if any(n.velocity >= weak_chatter_vel for n in selected) or len(selected) >= 2:
            last_strong_onset = anchor_start

        selected.sort(key=lambda n: (n.start_sec, n.pitch))
        kept.extend(selected)
        idx = j

    kept.sort(key=lambda n: (n.start_sec, n.pitch))
    return kept, dropped


def estimate_beat_grid_phase(
    notes: Sequence[NoteEvent],
    bpm: float,
    subdivision: int = 2,
    steps: int = 24,
) -> float:
    """Estimate optimal phase offset in [0, grid_step) aligning note onsets to a beat grid."""
    if not notes or bpm <= 0.0 or subdivision <= 0:
        return 0.0
    grid_step = (60.0 / max(40.0, min(240.0, float(bpm)))) / float(subdivision)
    if grid_step <= 1e-4:
        return 0.0

    best_phase = 0.0
    best_score = -1.0
    sigma = grid_step * 0.22
    inv_2sig2 = 1.0 / max(1e-9, 2.0 * sigma * sigma)

    for s in range(max(1, steps)):
        phase = (s / float(steps)) * grid_step
        score = 0.0
        for note in notes:
            rel = (note.start_sec - phase) / grid_step
            dist = abs(rel - round(rel)) * grid_step
            weight = max(1.0, float(note.velocity))
            score += weight * math.exp(-(dist * dist) * inv_2sig2)
        if score > best_score:
            best_score = score
            best_phase = phase
    return best_phase


def soft_quantize_notes(
    notes: Sequence[NoteEvent],
    bpm: float,
    subdivision: int = 2,
    strength: float = 0.65,
    max_shift_ratio: float = 0.40,
    phase_sec: Optional[float] = None,
) -> List[NoteEvent]:
    """Gently pull note onsets toward a beat-subdivision grid without flattening natural phrasing."""
    if not notes or bpm <= 0.0 or subdivision <= 0 or strength <= 0.0:
        return [
            NoteEvent(n.start_sec, n.end_sec, n.pitch, n.velocity) for n in notes
        ]

    grid_step = (60.0 / max(40.0, min(240.0, float(bpm)))) / float(subdivision)
    alpha = max(0.0, min(1.0, float(strength)))
    max_shift = grid_step * max(0.0, min(0.5, float(max_shift_ratio)))
    phase = (
        float(phase_sec)
        if phase_sec is not None
        else estimate_beat_grid_phase(notes, bpm, subdivision=subdivision)
    )

    adjusted: List[NoteEvent] = []
    for note in notes:
        dur = max(0.03, note.end_sec - note.start_sec)
        nearest_idx = round((note.start_sec - phase) / grid_step)
        target = phase + nearest_idx * grid_step
        delta = target - note.start_sec
        if abs(delta) <= max_shift:
            new_start = max(0.0, note.start_sec + delta * alpha)
        else:
            new_start = max(0.0, note.start_sec)
        adjusted.append(
            NoteEvent(
                start_sec=new_start,
                end_sec=new_start + dur,
                pitch=note.pitch,
                velocity=note.velocity,
            )
        )

    # Guard against accidental same-pitch overlaps or duplicate zero-delta snaps
    adjusted.sort(key=lambda n: (n.start_sec, n.pitch, -n.velocity))
    deduped_q: List[NoteEvent] = []
    last_by_pitch: Dict[int, NoteEvent] = {}
    for note in adjusted:
        prev = last_by_pitch.get(note.pitch)
        if prev is not None and (note.start_sec - prev.start_sec) < 0.015:
            prev.end_sec = max(prev.end_sec, note.end_sec)
            prev.velocity = max(prev.velocity, note.velocity)
            continue
        if prev is not None and note.start_sec < prev.end_sec:
            prev.end_sec = max(prev.start_sec + 0.03, note.start_sec)
        deduped_q.append(note)
        last_by_pitch[note.pitch] = note
    return deduped_q


def filter_sky_notes(
    notes: Sequence[NoteEvent],
    min_note_ms: float = 65.0,
    min_vel: int = 32,
    monophonic: bool = False,
    min_pitch: Optional[int] = None,
    max_pitch: Optional[int] = None,
    merge_gap_ms: float = 85.0,
) -> Tuple[List[NoteEvent], int]:
    """Filter short/weak ghost notes, merge same-pitch fragments, suppress weak octave
    overtones, and optionally apply Skyline monophonic pruning.

    Returns:
        (filtered_notes, filtered_out_count)
    """
    min_dur_sec = max(0.0, float(min_note_ms) / 1000.0)
    vel_threshold = max(1, min(127, int(min_vel)))
    filtered_count = 0
    cleaned: List[NoteEvent] = []

    for note in notes:
        start = max(0.0, float(note.start_sec))
        end = float(note.end_sec)
        pitch = int(note.pitch)
        vel = max(0, min(127, int(note.velocity)))

        if end <= start or (end - start) < min_dur_sec:
            filtered_count += 1
            continue
        if vel < vel_threshold:
            filtered_count += 1
            continue
        if min_pitch is not None and pitch < min_pitch:
            filtered_count += 1
            continue
        if max_pitch is not None and pitch > max_pitch:
            filtered_count += 1
            continue
        if pitch < 0 or pitch > 127:
            filtered_count += 1
            continue

        cleaned.append(NoteEvent(start_sec=start, end_sec=end, pitch=pitch, velocity=vel))

    if not cleaned:
        return [], filtered_count

    # Merge fragmented same-pitch re-articulations before deduplicating/pruning
    if merge_gap_ms > 0.0:
        cleaned, merged_cnt = merge_same_pitch_rearticulations(
            cleaned, max_gap_ms=merge_gap_ms
        )
        filtered_count += merged_cnt

    # Deduplicate near-simultaneous same-pitch re-triggers within 25ms
    cleaned.sort(key=lambda n: (n.start_sec, -n.pitch, -n.velocity))
    deduped: List[NoteEvent] = []
    last_by_pitch: Dict[int, NoteEvent] = {}
    for note in cleaned:
        prev = last_by_pitch.get(note.pitch)
        if prev is not None and (note.start_sec - prev.start_sec) < 0.025:
            # Merge/keep stronger or longer note
            if note.velocity > prev.velocity or note.end_sec > prev.end_sec:
                prev.end_sec = max(prev.end_sec, note.end_sec)
                prev.velocity = max(prev.velocity, note.velocity)
            filtered_count += 1
            continue
        if prev is not None and note.start_sec < prev.end_sec:
            # Prevent same-pitch overlap
            prev.end_sec = max(prev.start_sec + min_dur_sec, note.start_sec)
        deduped.append(note)
        last_by_pitch[note.pitch] = note

    if not monophonic:
        deduped.sort(key=lambda n: (n.start_sec, n.pitch))
        return deduped, filtered_count

    # Skyline monophonic pass: cluster simultaneous onsets within 30ms.
    # Suppress weak upper-octave overtones (+12/+24 st) so true fundamentals are never swallowed.
    onset_cluster_sec = 0.030
    clustered: List[NoteEvent] = []
    idx = 0
    while idx < len(deduped):
        anchor_start = deduped[idx].start_sec
        cluster = [deduped[idx]]
        j = idx + 1
        while j < len(deduped) and (deduped[j].start_sec - anchor_start) <= onset_cluster_sec:
            cluster.append(deduped[j])
            j += 1

        candidates = [
            cand
            for cand in cluster
            if not any(
                _is_weak_octave_overtone(low, cand)
                for low in cluster
                if low.pitch < cand.pitch
            )
        ]
        if not candidates:
            candidates = cluster

        best = max(
            candidates,
            key=lambda c: (c.pitch, c.velocity, c.end_sec - c.start_sec),
        )
        filtered_count += len(cluster) - 1
        clustered.append(
            NoteEvent(
                start_sec=best.start_sec,
                end_sec=best.end_sec,
                pitch=best.pitch,
                velocity=best.velocity,
            )
        )
        idx = j

    # Resolve temporal overlaps sequentially keeping upper skyline melody,
    # while rejecting weak upper-octave overtone blips that interrupt an active fundamental.
    mono_out: List[NoteEvent] = []
    active = clustered[0]
    for nxt in clustered[1:]:
        if nxt.start_sec >= active.end_sec:
            mono_out.append(active)
            active = nxt
            continue

        if _is_weak_octave_overtone(active, nxt):
            # Only drop outright when `nxt` is a contained harmonic blip inside `active`;
            # preserve continuing upper-octave melody leaps after `active` finishes.
            if nxt.end_sec <= active.end_sec + 0.05:
                filtered_count += 1
                continue
            tail_dur = nxt.end_sec - active.end_sec
            if tail_dur >= min_dur_sec:
                mono_out.append(active)
                active = NoteEvent(
                    start_sec=active.end_sec,
                    end_sec=nxt.end_sec,
                    pitch=nxt.pitch,
                    velocity=nxt.velocity,
                )
            else:
                filtered_count += 1
            continue

        if nxt.pitch >= active.pitch:
            # Higher or equal note supersedes current note
            trimmed_dur = nxt.start_sec - active.start_sec
            if trimmed_dur >= min_dur_sec:
                active.end_sec = nxt.start_sec
                mono_out.append(active)
            else:
                filtered_count += 1
            active = nxt
        else:
            # Lower note during an active higher note: drop if fully shadowed
            if nxt.end_sec <= active.end_sec:
                filtered_count += 1
                continue
            tail_dur = nxt.end_sec - active.end_sec
            if tail_dur >= min_dur_sec:
                mono_out.append(active)
                active = NoteEvent(
                    start_sec=active.end_sec,
                    end_sec=nxt.end_sec,
                    pitch=nxt.pitch,
                    velocity=nxt.velocity,
                )
            else:
                filtered_count += 1

    mono_out.append(active)
    mono_out.sort(key=lambda n: (n.start_sec, n.pitch))
    return mono_out, filtered_count


def _biquad_bandpass_python(
    samples: Sequence[float], sample_rate: int, low_hz: float, high_hz: float
) -> List[float]:
    """Pure-Python 2-stage RBJ bandpass filter fallback when scipy is unavailable."""
    nyq = sample_rate * 0.5
    f_low = max(10.0, min(low_hz, nyq * 0.90))
    f_high = max(f_low + 10.0, min(high_hz, nyq * 0.95))
    f0 = math.sqrt(f_low * f_high)
    bw = max(10.0, f_high - f_low)
    q = max(0.35, f0 / bw)

    w0 = 2.0 * math.pi * f0 / sample_rate
    alpha = math.sin(w0) / (2.0 * q)
    cos_w0 = math.cos(w0)

    b0 = alpha
    b1 = 0.0
    b2 = -alpha
    a0 = 1.0 + alpha
    a1 = -2.0 * cos_w0
    a2 = 1.0 - alpha

    b0 /= a0
    b1 /= a0
    b2 /= a0
    a1 /= a0
    a2 /= a0

    def _run_stage(seq: Sequence[float]) -> List[float]:
        out = [0.0] * len(seq)
        x1 = x2 = y1 = y2 = 0.0
        for i, x0 in enumerate(seq):
            y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            out[i] = y0
            x2 = x1
            x1 = x0
            y2 = y1
            y1 = y0
        return out

    # Forward + backward pass for zero-phase sharper selectivity
    fwd = _run_stage(samples)
    bwd = _run_stage(fwd[::-1])
    bwd.reverse()
    return bwd


def _bandpass_signal(
    samples: Any, sample_rate: int, low_hz: float, high_hz: float
) -> Any:
    """Apply a 4th-order Butterworth bandpass filter (scipy preferred, Python fallback)."""
    nyq = sample_rate * 0.5
    low_norm = max(0.0005, min(0.92, low_hz / nyq))
    high_norm = max(low_norm + 0.001, min(0.97, high_hz / nyq))

    if _has_module("numpy") and _has_module("scipy"):
        import numpy as np  # type: ignore
        from scipy import signal as sp_signal  # type: ignore

        arr = np.asarray(samples, dtype=np.float64)
        if arr.size < 32:
            return arr
        sos = sp_signal.butter(4, [low_norm, high_norm], btype="bandpass", output="sos")
        return sp_signal.sosfiltfilt(sos, arr)

    seq = list(samples)
    if len(seq) < 32:
        return seq
    return _biquad_bandpass_python(seq, sample_rate, low_hz, high_hz)


def _compute_rms_envelope(
    samples: Any, sample_rate: int, hop_sec: float = 0.010, win_sec: float = 0.020
) -> List[float]:
    """Compute sliding RMS energy envelope at `hop_sec` resolution."""
    hop = max(1, int(round(sample_rate * hop_sec)))
    win = max(hop, int(round(sample_rate * win_sec)))

    if _has_module("numpy"):
        import numpy as np  # type: ignore

        arr = np.asarray(samples, dtype=np.float64)
        n = arr.size
        if n == 0:
            return []
        sq = arr * arr
        csum = np.concatenate(([0.0], np.cumsum(sq)))
        starts = np.arange(0, n, hop)
        ends = np.minimum(starts + win, n)
        lengths = np.maximum(1, ends - starts)
        rms = np.sqrt(np.maximum(0.0, (csum[ends] - csum[starts]) / lengths))
        return rms.tolist()

    n = len(samples)
    if n == 0:
        return []
    csum = [0.0] * (n + 1)
    acc = 0.0
    for i, s in enumerate(samples):
        acc += float(s) * float(s)
        csum[i + 1] = acc

    env: List[float] = []
    for start in range(0, n, hop):
        end = min(start + win, n)
        length = max(1, end - start)
        env.append(math.sqrt(max(0.0, (csum[end] - csum[start]) / length)))
    return env


def _pick_band_onsets(
    envelope: Sequence[float],
    hop_sec: float,
    min_interval_sec: float,
    sensitivity: float,
    noise_floor: float,
    window_frames: int = 31,
) -> List[Tuple[float, float, float]]:
    """Adaptive sliding-threshold onset detector on a band energy envelope.

    Returns list of (time_sec, peak_strength, ratio_over_threshold).
    """
    n = len(envelope)
    if n < 3:
        return []

    max_env = max(envelope)
    if max_env <= noise_floor:
        return []

    # Half-wave rectified positive onset flux
    flux = [0.0] * n
    for i in range(1, n):
        diff = envelope[i] - envelope[i - 1]
        flux[i] = diff if diff > 0.0 else 0.0

    # Combined onset score emphasizes sudden energy rise while keeping absolute level
    half_win = max(3, window_frames // 2)
    global_flux_mean = sum(flux) / n
    global_floor = max(noise_floor * 0.65, global_flux_mean * 1.4, max_env * 0.06)

    thresholds = [0.0] * n
    for i in range(n):
        lo = max(0, i - half_win)
        hi = min(n, i + half_win + 1)
        seg = flux[lo:hi]
        m = sum(seg) / len(seg)
        var = sum((x - m) * (x - m) for x in seg) / len(seg)
        std = math.sqrt(var)
        thresholds[i] = max(global_floor, m + sensitivity * std)

    min_frames = max(1, int(round(min_interval_sec / hop_sec)))
    peaks: List[Tuple[float, float, float]] = []
    last_idx = -min_frames * 2

    for i in range(1, n - 1):
        val = flux[i]
        thr = thresholds[i]
        if val <= thr:
            continue
        if val < flux[i - 1] or val < flux[i + 1]:
            continue
        if envelope[i] < max(noise_floor, max_env * 0.08):
            continue

        if (i - last_idx) < min_frames:
            # If a stronger peak appears very shortly after (within 40ms), upgrade it
            if peaks and (i - last_idx) <= max(1, int(round(0.04 / hop_sec))):
                prev_t, prev_val, _ = peaks[-1]
                if val > prev_val:
                    peaks[-1] = (i * hop_sec, val, val / max(thr, 1e-9))
                    last_idx = i
            continue

        peaks.append((i * hop_sec, val, val / max(thr, 1e-9)))
        last_idx = i

    return peaks


def detect_drums_from_pcm(
    samples: Any, sample_rate: int
) -> List[NoteEvent]:
    """Detect Kick (GM 36), Snare (GM 38), Closed Hi-Hat (GM 42), and Crash (GM 49)
    from mono PCM samples using 3-band Butterworth filtering + adaptive onset detection.
    """
    if sample_rate <= 0:
        return []
    sample_len = int(samples.size) if hasattr(samples, "size") else len(samples)
    if sample_len < 64:
        return []

    hop_sec = 0.010
    win_sec = 0.020

    # 3-band Butterworth bandpass decomposition
    low_band = _bandpass_signal(samples, sample_rate, 30.0, 130.0)
    mid_band = _bandpass_signal(samples, sample_rate, 180.0, 1200.0)
    high_band = _bandpass_signal(samples, sample_rate, 4500.0, 14000.0)

    low_env = _compute_rms_envelope(low_band, sample_rate, hop_sec, win_sec)
    mid_env = _compute_rms_envelope(mid_band, sample_rate, hop_sec, win_sec)
    high_env = _compute_rms_envelope(high_band, sample_rate, hop_sec, win_sec)

    low_peaks = _pick_band_onsets(
        low_env, hop_sec, min_interval_sec=0.11, sensitivity=2.1, noise_floor=0.012
    )
    mid_peaks = _pick_band_onsets(
        mid_env, hop_sec, min_interval_sec=0.10, sensitivity=2.2, noise_floor=0.010
    )
    high_peaks = _pick_band_onsets(
        high_env, hop_sec, min_interval_sec=0.08, sensitivity=2.1, noise_floor=0.008
    )

    def _scale_vel(val: float, max_val: float, floor_vel: int = 58) -> int:
        if max_val <= 1e-9:
            return floor_vel
        norm = max(0.0, min(1.0, val / max_val))
        return max(floor_vel, min(127, int(round(floor_vel + norm * (127 - floor_vel)))))

    events: List[NoteEvent] = []

    max_low = max((p[1] for p in low_peaks), default=1.0)
    for t_sec, strength, _ in low_peaks:
        vel = _scale_vel(strength, max_low, floor_vel=68)
        events.append(NoteEvent(start_sec=t_sec, end_sec=t_sec + 0.09, pitch=36, velocity=vel))

    max_mid = max((p[1] for p in mid_peaks), default=1.0)
    for t_sec, strength, _ in mid_peaks:
        vel = _scale_vel(strength, max_mid, floor_vel=64)
        events.append(NoteEvent(start_sec=t_sec, end_sec=t_sec + 0.09, pitch=38, velocity=vel))

    max_high = max((p[1] for p in high_peaks), default=1.0)
    median_high = 0.0
    if high_peaks:
        sorted_h = sorted(p[1] for p in high_peaks)
        median_high = sorted_h[len(sorted_h) // 2]

    last_crash_sec = -10.0
    for t_sec, strength, ratio in high_peaks:
        frame_idx = min(len(high_env) - 1, max(0, int(round(t_sec / hop_sec))))
        # Check sustained post-onset energy (crash rings longer than closed hi-hat)
        tail_slice = high_env[frame_idx : min(len(high_env), frame_idx + 14)]
        tail_avg = sum(tail_slice) / max(1, len(tail_slice))
        is_strong_transient = (
            ratio >= 2.35
            and strength >= max(max_high * 0.72, median_high * 1.85)
            and tail_avg >= high_env[frame_idx] * 0.35
            and (t_sec - last_crash_sec) >= 0.30
        )
        if is_strong_transient:
            vel = _scale_vel(strength, max_high, floor_vel=86)
            events.append(
                NoteEvent(start_sec=t_sec, end_sec=t_sec + 0.25, pitch=49, velocity=vel)
            )
            last_crash_sec = t_sec
        else:
            vel = _scale_vel(strength, max_high, floor_vel=52)
            events.append(
                NoteEvent(start_sec=t_sec, end_sec=t_sec + 0.07, pitch=42, velocity=vel)
            )

    events.sort(key=lambda e: (e.start_sec, e.pitch))
    return events


def extract_drums_to_events(wav_path: str | Path, bpm: float = 120.0) -> List[NoteEvent]:
    """Load a drum stem WAV file and extract GM drum NoteEvents."""
    _ = bpm  # Reserved for future beat-grid quantization refinement
    samples, sr = load_mono_pcm(wav_path)
    return detect_drums_from_pcm(samples, sr)


def estimate_bpm_from_pcm(
    samples: Any,
    sample_rate: int,
    min_bpm: float = 65.0,
    max_bpm: float = 180.0,
) -> float:
    """Estimate song BPM via onset energy autocorrelation, clamped to [min_bpm, max_bpm]."""
    if sample_rate <= 0:
        return 120.0
    sample_len = int(samples.size) if hasattr(samples, "size") else len(samples)
    if sample_len < int(sample_rate * 1.5):
        return 120.0

    # Limit analysis window to first 90 seconds for fast, stable tempo estimation
    max_samples = int(sample_rate * 90)
    if sample_len > max_samples:
        samples = samples[:max_samples]

    hop_sec = 0.010
    fps = 1.0 / hop_sec
    env = _compute_rms_envelope(samples, sample_rate, hop_sec=hop_sec, win_sec=0.025)
    n = len(env)
    if n < 150 or max(env) < 1e-4:
        return 120.0

    flux = [0.0] * n
    for i in range(1, n):
        d = env[i] - env[i - 1]
        flux[i] = d if d > 0.0 else 0.0

    mean_flux = sum(flux) / n
    if mean_flux <= 1e-8:
        return 120.0
    centered = [x - mean_flux for x in flux]

    lag_min = max(1, int(round(60.0 * fps / max_bpm)))
    lag_max = min(n // 2, int(round(60.0 * fps / min_bpm)))
    if lag_max <= lag_min:
        return 120.0

    best_lag = int(round(60.0 * fps / 120.0))
    best_score = -1e18

    if _has_module("numpy"):
        import numpy as np  # type: ignore

        c_arr = np.asarray(centered, dtype=np.float64)
        for lag in range(lag_min, lag_max + 1):
            corr = float(np.dot(c_arr[:-lag], c_arr[lag:])) / (n - lag)
            bpm_cand = 60.0 * fps / lag
            # Mild log-Gaussian tempo prior centered around 116 BPM to resolve half/double ambiguity
            prior = math.exp(-0.5 * ((math.log2(bpm_cand / 116.0)) / 0.75) ** 2)
            score = corr * (0.75 + 0.25 * prior)
            if score > best_score:
                best_score = score
                best_lag = lag
    else:
        for lag in range(lag_min, lag_max + 1):
            total = 0.0
            limit = n - lag
            for i in range(limit):
                total += centered[i] * centered[i + lag]
            corr = total / limit
            bpm_cand = 60.0 * fps / lag
            prior = math.exp(-0.5 * ((math.log2(bpm_cand / 116.0)) / 0.75) ** 2)
            score = corr * (0.75 + 0.25 * prior)
            if score > best_score:
                best_score = score
                best_lag = lag

    if best_score <= 0.0:
        return 120.0

    bpm = 60.0 * fps / best_lag
    bpm = max(min_bpm, min(max_bpm, bpm))
    return round(bpm, 1)


def _encode_vlq(value: int) -> bytes:
    """Encode an unsigned integer as a MIDI variable-length quantity."""
    v = max(0, int(value))
    chunks = [v & 0x7F]
    v >>= 7
    while v > 0:
        chunks.append((v & 0x7F) | 0x80)
        v >>= 7
    chunks.reverse()
    return bytes(chunks)


def _write_multitrack_midi_stdlib(
    output_path: Path,
    non_empty_tracks: Sequence[MidiTrackSpec],
    bpm: float,
    ticks_per_beat: int,
) -> int:
    """Pure-Python Standard MIDI File (Type 1) writer fallback when mido is unavailable."""
    tempo_us = max(200_000, min(2_000_000, int(round(60_000_000.0 / max(30.0, bpm)))))
    ticks_per_sec = (bpm / 60.0) * ticks_per_beat

    track_chunks: List[bytes] = []
    for idx, spec in enumerate(non_empty_tracks):
        buf = bytearray()
        name_bytes = spec.name.encode("utf-8", errors="replace")
        buf.extend(_encode_vlq(0))
        buf.extend(b"\xFF\x03")
        buf.extend(_encode_vlq(len(name_bytes)))
        buf.extend(name_bytes)

        if idx == 0:
            buf.extend(_encode_vlq(0))
            buf.extend(b"\xFF\x51\x03")
            buf.extend(
                bytes(
                    [
                        (tempo_us >> 16) & 0xFF,
                        (tempo_us >> 8) & 0xFF,
                        tempo_us & 0xFF,
                    ]
                )
            )

        ch = max(0, min(15, int(spec.channel)))
        if spec.program is not None and ch != 9:
            prog = max(0, min(127, int(spec.program)))
            buf.extend(_encode_vlq(0))
            buf.extend(bytes([0xC0 | ch, prog]))

        scheduled: List[Tuple[int, int, int, int]] = []
        for note in spec.notes:
            s_tick = max(0, int(round(note.start_sec * ticks_per_sec)))
            e_tick = max(s_tick + 1, int(round(note.end_sec * ticks_per_sec)))
            pitch = max(0, min(127, int(note.pitch)))
            vel = max(1, min(127, int(note.velocity)))
            # Sort key: (tick, kind[0=off, 1=on], pitch, vel)
            scheduled.append((s_tick, 1, pitch, vel))
            scheduled.append((e_tick, 0, pitch, 0))

        scheduled.sort(key=lambda item: (item[0], item[1], item[2]))
        last_tick = 0
        for tick, is_on, pitch, vel in scheduled:
            delta = max(0, tick - last_tick)
            last_tick = tick
            buf.extend(_encode_vlq(delta))
            if is_on:
                buf.extend(bytes([0x90 | ch, pitch, vel]))
            else:
                buf.extend(bytes([0x80 | ch, pitch, 0]))

        # End of Track
        buf.extend(_encode_vlq(0))
        buf.extend(b"\xFF\x2F\x00")
        track_chunks.append(b"MTrk" + struct.pack(">I", len(buf)) + bytes(buf))

    header = b"MThd" + struct.pack(">IHHH", 6, 1, len(track_chunks), ticks_per_beat)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with open(output_path, "wb") as fp:
        fp.write(header)
        for chunk in track_chunks:
            fp.write(chunk)
    return len(track_chunks)


def write_multitrack_midi(
    output_path: str | Path,
    tracks: Sequence[MidiTrackSpec],
    bpm: float = 120.0,
    ticks_per_beat: int = 480,
) -> int:
    """Synthesize a standard Type 1 multi-track MIDI file using mido (with stdlib fallback).

    Returns number of written tracks.
    """
    out_path = Path(output_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    non_empty = [t for t in tracks if t.notes]
    if not non_empty:
        raise ValueError("没有可写入 MIDI 的有效音符轨道")

    clamped_bpm = max(40.0, min(240.0, float(bpm)))

    if not _has_module("mido"):
        return _write_multitrack_midi_stdlib(out_path, non_empty, clamped_bpm, ticks_per_beat)

    import mido  # type: ignore

    mid = mido.MidiFile(type=1, ticks_per_beat=ticks_per_beat)
    tempo_us = mido.bpm2tempo(clamped_bpm)
    ticks_per_sec = (clamped_bpm / 60.0) * ticks_per_beat

    for idx, spec in enumerate(non_empty):
        tr = mido.MidiTrack()
        tr.append(mido.MetaMessage("track_name", name=spec.name, time=0))
        if idx == 0:
            tr.append(mido.MetaMessage("set_tempo", tempo=tempo_us, time=0))

        ch = max(0, min(15, int(spec.channel)))
        if spec.program is not None and ch != 9:
            prog = max(0, min(127, int(spec.program)))
            tr.append(mido.Message("program_change", channel=ch, program=prog, time=0))

        scheduled: List[Tuple[int, int, int, int]] = []
        for note in spec.notes:
            s_tick = max(0, int(round(note.start_sec * ticks_per_sec)))
            e_tick = max(s_tick + 1, int(round(note.end_sec * ticks_per_sec)))
            pitch = max(0, min(127, int(note.pitch)))
            vel = max(1, min(127, int(note.velocity)))
            scheduled.append((s_tick, 1, pitch, vel))
            scheduled.append((e_tick, 0, pitch, 0))

        scheduled.sort(key=lambda item: (item[0], item[1], item[2]))
        last_tick = 0
        for tick, is_on, pitch, vel in scheduled:
            delta = max(0, tick - last_tick)
            last_tick = tick
            if is_on:
                tr.append(
                    mido.Message("note_on", channel=ch, note=pitch, velocity=vel, time=delta)
                )
            else:
                tr.append(
                    mido.Message("note_off", channel=ch, note=pitch, velocity=0, time=delta)
                )

        tr.append(mido.MetaMessage("end_of_track", time=0))
        mid.tracks.append(tr)

    mid.save(str(out_path))
    return len(mid.tracks)


def resolve_basic_pitch_onnx_model() -> Any:
    """Resolve the ONNX model path for Basic Pitch without requiring TensorFlow."""
    import basic_pitch  # type: ignore

    default_path = Path(str(basic_pitch.ICASSP_2022_MODEL_PATH))
    if default_path.suffix.lower() == ".onnx" and default_path.is_file():
        return default_path

    candidates = [
        default_path.parent / "nmp.onnx",
        default_path / "nmp.onnx",
        Path(basic_pitch.__file__).resolve().parent
        / "saved_models"
        / "icassp_2022"
        / "nmp.onnx",
    ]
    for cand in candidates:
        if cand.is_file():
            return cand

    return basic_pitch.ICASSP_2022_MODEL_PATH


def transcribe_stem_basic_pitch(wav_path: str | Path) -> List[NoteEvent]:
    """Run Basic Pitch (ONNX backend) on a single WAV file and return NoteEvents."""
    from basic_pitch.inference import predict  # type: ignore

    model_path = resolve_basic_pitch_onnx_model()
    with contextlib.redirect_stdout(sys.stderr):
        _, _, note_events = predict(str(wav_path), model_or_model_path=model_path)

    notes: List[NoteEvent] = []
    for item in note_events:
        start_s = float(item[0])
        end_s = float(item[1])
        pitch = int(item[2])
        amp = float(item[3])
        vel = int(round(amp * 127.0)) if amp <= 1.0 else int(round(amp))
        vel = max(1, min(127, vel))
        notes.append(NoteEvent(start_sec=start_s, end_sec=end_s, pitch=pitch, velocity=vel))
    return notes


def resolve_torch_device(requested: str) -> str:
    """Choose execution device for Demucs ('cuda' or 'cpu')."""
    req = (requested or "auto").strip().lower()
    if req == "cpu":
        return "cpu"
    if _has_module("torch"):
        try:
            import torch  # type: ignore

            if torch.cuda.is_available():
                return "cuda"
        except Exception:
            pass
    return "cpu"


def separate_stems_demucs(
    wav_path: str | Path, output_root: str | Path, device: str
) -> Dict[str, Path]:
    """Run Demucs htdemucs 4-stem separation and stream progress updates."""
    wav_file = Path(wav_path)
    out_root = Path(output_root)
    out_root.mkdir(parents=True, exist_ok=True)
    torch_device = resolve_torch_device(device)
    cmd = [
        sys.executable,
        "-m",
        "demucs.separate",
        "-n",
        "htdemucs",
        "-o",
        str(out_root),
        "-d",
        torch_device,
        str(wav_file),
    ]
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=_utf8_subprocess_env(),
        bufsize=1,
    )

    pct_re = re.compile(r"(\d{1,3})%")
    last_reported = 16
    tail_lines: List[str] = []

    assert proc.stdout is not None
    try:
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if line:
                sys.stderr.write(line + "\n")
                sys.stderr.flush()
                tail_lines.append(line)
                if len(tail_lines) > 20:
                    tail_lines.pop(0)
                m = pct_re.search(line)
                if m:
                    pct = max(0, min(100, int(m.group(1))))
                    mapped = 16 + int(round(pct * 0.36))  # 16% -> 52%
                    if mapped > last_reported:
                        last_reported = mapped
                        emit_progress(
                            "separating",
                            mapped,
                            f"AI 正在四轨分离音频（Demucs {pct}%，设备: {torch_device.upper()}）...",
                        )
    finally:
        proc.stdout.close()

    ret = proc.wait()
    if ret != 0:
        err_tail = " | ".join(tail_lines[-4:])
        raise RuntimeError(f"Demucs 分轨失败 (exit={ret}): {err_tail}")

    stem_dir = out_root / "htdemucs" / wav_file.stem
    stems: Dict[str, Path] = {}
    for stem_name in ("vocals", "other", "bass", "drums"):
        candidate = stem_dir / f"{stem_name}.wav"
        if candidate.is_file():
            stems[stem_name] = candidate
    if not stems:
        raise RuntimeError(f"Demucs 未生成预期干音目录: {stem_dir}")
    return stems


def run_transcription_pipeline(
    input_path: str | Path,
    output_path: str | Path,
    mode: str = "multitrack",
    min_note_ms: float = 65.0,
    min_vel: int = 32,
    device: str = "auto",
) -> Dict[str, Any]:
    """Execute the full audio-to-MIDI transcription pipeline."""
    in_path = Path(input_path)
    out_path = Path(output_path)
    if in_path.suffix.lower() not in SUPPORTED_AUDIO_EXTS:
        raise ValueError(
            f"不支持的音频格式 '{in_path.suffix}'，支持: {', '.join(sorted(SUPPORTED_AUDIO_EXTS))}"
        )

    with tempfile.TemporaryDirectory(prefix="skyduet_ai_") as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        # Always use an ASCII staging filename so external tools (e.g. Demucs on Windows)
        # never choke on non-ASCII source stems while final MIDI writes to out_path as-is.
        decoded_wav = tmp_dir / "input_audio.wav"

        emit_progress("decoding", 6, f"正在解码音频并标准化至 44.1kHz WAV: {in_path.name}")
        decode_audio_to_wav(in_path, decoded_wav, sample_rate=DEFAULT_SAMPLE_RATE, channels=2)

        emit_progress("decoding", 12, "正在估算曲目速度 (BPM)...")
        mono_pcm, sr = load_mono_pcm(decoded_wav)
        bpm = estimate_bpm_from_pcm(mono_pcm, sr)

        tracks: List[MidiTrackSpec] = []
        total_filtered_short = 0

        if mode == "fast":
            emit_progress(
                "transcribing_melody",
                35,
                f"正在快速扒谱（Basic Pitch ONNX，估算 {bpm:.1f} BPM）...",
            )
            raw_notes = transcribe_stem_basic_pitch(decoded_wav)

            emit_progress("filtering", 82, "正在应用光遇碎音过滤、密度收敛与柔和节拍对齐...")
            clean_notes, filtered_cnt = filter_sky_notes(
                raw_notes,
                min_note_ms=min_note_ms,
                min_vel=min_vel,
                monophonic=False,
            )
            clean_notes, thinned_cnt = thin_polyphonic_accompaniment(
                clean_notes, max_polyphony=3
            )
            total_filtered_short += filtered_cnt + thinned_cnt
            clean_notes = soft_quantize_notes(clean_notes, bpm=bpm, subdivision=2, strength=0.65)
            tracks.append(
                MidiTrackSpec(
                    name="Main Melody",
                    channel=0,
                    program=0,
                    notes=clean_notes,
                )
            )
        else:
            emit_progress(
                "separating",
                16,
                f"正在调用 Demucs (htdemucs) 分离人声/伴奏/贝斯/鼓组（估算 {bpm:.1f} BPM）...",
            )
            stems = separate_stems_demucs(decoded_wav, tmp_dir / "separated", device=device)

            if "vocals" in stems:
                emit_progress(
                    "transcribing_melody",
                    56,
                    "正在提取人声主旋律（Basic Pitch + 泛音抑制与单音整理）...",
                )
                vocal_raw = transcribe_stem_basic_pitch(stems["vocals"])
                vocal_clean, cnt = filter_sky_notes(
                    vocal_raw,
                    min_note_ms=min_note_ms,
                    min_vel=min_vel,
                    monophonic=True,
                )
                total_filtered_short += cnt
                if vocal_clean:
                    tracks.append(
                        MidiTrackSpec(
                            name="Vocals Melody",
                            channel=0,
                            program=40,  # Violin (melody sustain)
                            notes=vocal_clean,
                        )
                    )

            if "other" in stems:
                emit_progress("transcribing_melody", 68, "正在提取和声伴奏轨并收敛密度（Accompaniment）...")
                other_raw = transcribe_stem_basic_pitch(stems["other"])
                other_clean, cnt = filter_sky_notes(
                    other_raw,
                    min_note_ms=min_note_ms,
                    min_vel=min_vel,
                    monophonic=False,
                )
                other_clean, thinned_cnt = thin_polyphonic_accompaniment(
                    other_clean, max_polyphony=3
                )
                total_filtered_short += cnt + thinned_cnt
                if other_clean:
                    tracks.append(
                        MidiTrackSpec(
                            name="Accompaniment",
                            channel=1,
                            program=0,  # Acoustic Grand Piano
                            notes=other_clean,
                        )
                    )

            if "bass" in stems:
                emit_progress("transcribing_melody", 78, "正在提取低音贝斯轨（Bass）...")
                bass_raw = transcribe_stem_basic_pitch(stems["bass"])
                bass_clean, cnt = filter_sky_notes(
                    bass_raw,
                    min_note_ms=min_note_ms,
                    min_vel=min_vel,
                    monophonic=True,
                    min_pitch=28,
                    max_pitch=64,
                )
                total_filtered_short += cnt
                if bass_clean:
                    tracks.append(
                        MidiTrackSpec(
                            name="Bass",
                            channel=2,
                            program=42,  # Cello
                            notes=bass_clean,
                        )
                    )

            if "drums" in stems:
                emit_progress(
                    "transcribing_drums",
                    86,
                    "正在执行三频段鼓点音头检测（Kick / Snare / Hi-Hat / Crash）...",
                )
                drum_events = extract_drums_to_events(stems["drums"], bpm=bpm)
                if drum_events:
                    tracks.append(
                        MidiTrackSpec(
                            name="Drums",
                            channel=9,  # GM MIDI Channel 10 (0-indexed 9)
                            program=None,
                            notes=drum_events,
                        )
                    )

            # Align all extracted stems gently to a shared beat-grid phase so duet tracks lock together.
            # Use finer 1/16-beat grid (subdivision=4) for percussion to preserve crisp hi-hat grooves.
            all_track_notes = [n for tr in tracks for n in tr.notes]
            if all_track_notes:
                shared_phase = estimate_beat_grid_phase(all_track_notes, bpm=bpm, subdivision=2)
                for tr in tracks:
                    sub = 4 if tr.channel == 9 else 2
                    tr.notes = soft_quantize_notes(
                        tr.notes,
                        bpm=bpm,
                        subdivision=sub,
                        strength=0.65,
                        phase_sec=shared_phase,
                    )

        emit_progress("filtering", 94, "正在合成标准 Type 1 多轨 MIDI 文件...")
        track_count = write_multitrack_midi(out_path, tracks, bpm=bpm)

        summary = {
            "midiPath": str(out_path),
            "bpm": bpm,
            "trackCount": track_count,
            "filteredShortNotes": total_filtered_short,
        }
        emit_progress(
            "done",
            100,
            f"扒谱完成：共生成 {track_count} 轨 MIDI（{bpm:.1f} BPM，已过滤 {total_filtered_short} 个碎音/鬼音）",
            **summary,
        )
        return summary


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="transcribe.py",
        description="SkyDuet AI Audio-to-MIDI Transcriber Sidecar",
    )
    parser.add_argument(
        "--input",
        dest="input_path",
        help="Input audio path (.mp3/.wav/.flac/.m4a/.ogg)",
    )
    parser.add_argument(
        "--output",
        dest="output_path",
        help="Output standard multi-track MIDI path (.mid)",
    )
    parser.add_argument(
        "--mode",
        choices=("multitrack", "fast"),
        default="multitrack",
        help="Transcription mode: multitrack (4-stem Demucs) or fast (direct Basic Pitch)",
    )
    parser.add_argument(
        "--min-note-ms",
        type=float,
        default=65.0,
        help="Minimum note duration in milliseconds for Sky filter (default: 65)",
    )
    parser.add_argument(
        "--min-vel",
        type=int,
        default=32,
        help="Minimum MIDI velocity for ghost note filter (default: 32)",
    )
    parser.add_argument(
        "--device",
        choices=("auto", "cpu", "cuda"),
        default="auto",
        help="Inference device preference (default: auto)",
    )
    parser.add_argument(
        "--self-check",
        action="store_true",
        help="Check Python AI dependencies and GPU availability, output JSON and exit",
    )
    parser.add_argument(
        "--fast",
        action="store_true",
        help="Fast self-check mode (use with --self-check): skip heavy torch/onnxruntime GPU imports",
    )
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    configure_utf8_stdio()
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if args.self_check:
        report = run_self_check(fast=bool(args.fast))
        sys.stdout.write(json.dumps(report, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 0

    if not args.input_path or not args.output_path:
        parser.error("运行扒谱时必须同时指定 --input 与 --output（或使用 --self-check）")

    try:
        run_transcription_pipeline(
            input_path=args.input_path,
            output_path=args.output_path,
            mode=args.mode,
            min_note_ms=args.min_note_ms,
            min_vel=args.min_vel,
            device=args.device,
        )
        return 0
    except Exception as exc:
        emit_progress("error", 0, f"AI 扒谱失败: {exc}")
        sys.stderr.write(f"[transcribe.py error] {exc}\n")
        sys.stderr.flush()
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
