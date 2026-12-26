"""Unit tests for SkyDuet AI audio transcriber pure DSP, filtering, MIDI writer, and CLI."""

from __future__ import annotations

import io
import json
import math
import struct
import sys
import tempfile
import unittest
import wave
from contextlib import redirect_stdout
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parent.parent
if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

import transcribe  # noqa: E402
from transcribe import (  # noqa: E402
    MidiTrackSpec,
    NoteEvent,
    build_arg_parser,
    detect_drums_from_pcm,
    estimate_bpm_from_pcm,
    extract_drums_to_events,
    filter_sky_notes,
    run_self_check,
    write_multitrack_midi,
)


def _synthesize_drum_pattern_pcm(sample_rate: int = 22050, duration_sec: float = 2.4):
    """Generate a clean synthetic 3-band drum pattern WAV signal:
    - Kick (75 Hz sine burst) at 0.2s, 1.2s
    - Snare (480 Hz tone burst) at 0.7s, 1.7s
    - Hi-hat (8000 Hz short burst) at 0.45s, 0.95s, 1.45s
    """
    n_samples = int(sample_rate * duration_sec)
    buf = [0.0] * n_samples

    def add_burst(t_sec: float, freq_hz: float, decay_sec: float, amp: float) -> None:
        start = int(t_sec * sample_rate)
        length = int(min(decay_sec * 5.0, 0.35) * sample_rate)
        for i in range(length):
            idx = start + i
            if idx >= n_samples:
                break
            t = i / sample_rate
            env = math.exp(-t / decay_sec)
            buf[idx] += amp * env * math.sin(2.0 * math.pi * freq_hz * t)

    # Low band (30-130 Hz): Kick
    add_burst(0.20, 75.0, 0.045, 0.85)
    add_burst(1.20, 75.0, 0.045, 0.85)

    # Mid band (180-1200 Hz): Snare
    add_burst(0.70, 520.0, 0.035, 0.80)
    add_burst(1.70, 520.0, 0.035, 0.80)

    # High band (4500-14000 Hz): Closed Hi-Hat
    add_burst(0.45, 8200.0, 0.015, 0.55)
    add_burst(0.95, 8200.0, 0.015, 0.55)
    add_burst(1.45, 8200.0, 0.015, 0.55)

    # Clamp to [-1, 1]
    return [max(-1.0, min(1.0, x)) for x in buf]


def _write_mono_wav(path: Path, samples, sample_rate: int) -> None:
    ints = [max(-32767, min(32767, int(round(s * 32767.0)))) for s in samples]
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(struct.pack(f"<{len(ints)}h", *ints))


class TestSkyNoteFilter(unittest.TestCase):
    def test_filters_short_notes_and_weak_ghost_notes(self) -> None:
        raw = [
            NoteEvent(0.00, 0.03, 60, 100),  # 30ms < 65ms -> filtered
            NoteEvent(0.10, 0.50, 62, 20),   # vel 20 < 32 -> filtered
            NoteEvent(0.20, 0.60, 64, 90),   # kept
            NoteEvent(0.70, 1.00, 67, 85),   # kept
        ]
        cleaned, filtered_count = filter_sky_notes(raw, min_note_ms=65.0, min_vel=32)
        self.assertEqual(len(cleaned), 2)
        self.assertEqual(filtered_count, 2)
        self.assertEqual([n.pitch for n in cleaned], [64, 67])

    def test_skyline_monophonic_removes_vocal_double_notes_and_overlaps(self) -> None:
        raw = [
            # Simultaneous vocal double-note cluster -> keep highest (72)
            NoteEvent(0.00, 0.50, 67, 90),
            NoteEvent(0.01, 0.50, 72, 85),
            # Lower ghost note fully shadowed inside active note -> dropped
            NoteEvent(0.15, 0.35, 65, 80),
            # Higher note enters before active ends -> trims active end to 0.30
            NoteEvent(0.30, 0.70, 74, 95),
        ]
        mono, filtered_count = filter_sky_notes(
            raw, min_note_ms=65.0, min_vel=32, monophonic=True
        )
        self.assertGreaterEqual(filtered_count, 2)
        self.assertEqual([n.pitch for n in mono], [72, 74])
        # Verify strictly non-overlapping
        self.assertLessEqual(mono[0].end_sec, mono[1].start_sec + 1e-6)
        self.assertAlmostEqual(mono[0].end_sec, 0.30, places=3)

    def test_bass_pitch_range_clamping(self) -> None:
        raw = [
            NoteEvent(0.0, 0.4, 24, 90),   # below min_pitch 28 -> dropped
            NoteEvent(0.5, 0.9, 43, 95),   # G2 -> kept
            NoteEvent(1.0, 1.4, 88, 90),   # spurious ultra-high harmonic -> dropped
        ]
        cleaned, filtered_count = filter_sky_notes(
            raw, min_note_ms=65.0, min_vel=32, monophonic=True, min_pitch=28, max_pitch=64
        )
        self.assertEqual(len(cleaned), 1)
        self.assertEqual(cleaned[0].pitch, 43)
        self.assertEqual(filtered_count, 2)


class TestDrumDetectorAndBpm(unittest.TestCase):
    def test_three_band_drum_detector_on_synthetic_wav(self) -> None:
        sr = 22050
        samples = _synthesize_drum_pattern_pcm(sample_rate=sr, duration_sec=2.4)
        events = detect_drums_from_pcm(samples, sr)

        kicks = [e for e in events if e.pitch == 36]
        snares = [e for e in events if e.pitch == 38]
        hats = [e for e in events if e.pitch in (42, 49)]

        self.assertGreaterEqual(len(kicks), 2, f"Expected >=2 kicks, got {kicks}")
        self.assertGreaterEqual(len(snares), 2, f"Expected >=2 snares, got {snares}")
        self.assertGreaterEqual(len(hats), 2, f"Expected >=2 hi-hats, got {hats}")

        # Verify timing accuracy near expected 0.20s kick and 0.70s snare
        self.assertTrue(any(abs(e.start_sec - 0.20) < 0.06 for e in kicks))
        self.assertTrue(any(abs(e.start_sec - 0.70) < 0.06 for e in snares))

        # Verify WAV file roundtrip via extract_drums_to_events
        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "drums.wav"
            _write_mono_wav(wav_path, samples, sr)
            wav_events = extract_drums_to_events(wav_path, bpm=120.0)
            self.assertGreaterEqual(len(wav_events), 6)

    def test_bpm_estimator_clamped_and_accurate(self) -> None:
        sr = 8000
        bpm_target = 120.0
        beat_sec = 60.0 / bpm_target
        duration_sec = 6.0
        n = int(sr * duration_sec)
        buf = [0.0] * n
        t = 0.2
        while t < duration_sec - 0.2:
            start = int(t * sr)
            for i in range(int(0.05 * sr)):
                if start + i < n:
                    env = math.exp(-(i / sr) / 0.015)
                    buf[start + i] += 0.9 * env * math.sin(2.0 * math.pi * 120.0 * (i / sr))
            t += beat_sec

        est = estimate_bpm_from_pcm(buf, sr)
        self.assertGreaterEqual(est, 65.0)
        self.assertLessEqual(est, 180.0)
        self.assertLess(abs(est - bpm_target), 6.0, f"Estimated BPM {est} far from 120")

        # Silent signal defaults safely to 120 BPM
        self.assertEqual(estimate_bpm_from_pcm([0.0] * sr * 2, sr), 120.0)


class TestMidiWriterAndCli(unittest.TestCase):
    def test_write_multitrack_midi_produces_valid_type1_smf(self) -> None:
        tracks = [
            MidiTrackSpec(
                name="Vocals Melody",
                channel=0,
                program=40,
                notes=[NoteEvent(0.0, 0.5, 72, 100), NoteEvent(0.5, 1.0, 74, 96)],
            ),
            MidiTrackSpec(
                name="Drums",
                channel=9,
                program=None,
                notes=[NoteEvent(0.0, 0.1, 36, 110), NoteEvent(0.5, 0.6, 38, 105)],
            ),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            out_mid = Path(tmp) / "song.mid"
            written = write_multitrack_midi(out_mid, tracks, bpm=120.0)
            self.assertEqual(written, 2)
            data = out_mid.read_bytes()
            # Standard MIDI Header: MThd + length 6 + format 1 + 2 tracks
            self.assertEqual(data[:4], b"MThd")
            header_len, fmt, n_tracks, _tpb = struct.unpack(">IHHH", data[4:14])
            self.assertEqual(header_len, 6)
            self.assertEqual(fmt, 1)
            self.assertEqual(n_tracks, 2)
            self.assertIn(b"Vocals Melody", data)
            self.assertIn(b"Drums", data)

    def test_cli_arg_parser_and_self_check(self) -> None:
        parser = build_arg_parser()
        args = parser.parse_args(
            [
                "--input",
                "demo.mp3",
                "--output",
                "out.mid",
                "--mode",
                "fast",
                "--min-note-ms",
                "80",
                "--min-vel",
                "40",
                "--device",
                "cpu",
            ]
        )
        self.assertEqual(args.input_path, "demo.mp3")
        self.assertEqual(args.output_path, "out.mid")
        self.assertEqual(args.mode, "fast")
        self.assertEqual(args.min_note_ms, 80.0)
        self.assertEqual(args.min_vel, 40)
        self.assertEqual(args.device, "cpu")
        self.assertFalse(args.self_check)

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = transcribe.main(["--self-check"])
        self.assertEqual(rc, 0)
        report = json.loads(buf.getvalue().strip())
        for key in (
            "ok",
            "onnxruntime",
            "basicPitch",
            "demucs",
            "mido",
            "scipy",
            "soundfile",
            "imageioFfmpeg",
            "ffmpegAvailable",
            "gpuAvailable",
        ):
            self.assertIn(key, report)
        self.assertEqual(report["pythonVersion"], run_self_check()["pythonVersion"])


if __name__ == "__main__":
    unittest.main()
