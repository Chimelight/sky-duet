"""Unit tests for skills/skyduet-arranger/scripts/extract_anchors.py."""
from __future__ import annotations

import contextlib
import io
import json
import math
import struct
import sys
import tempfile
import unittest
import wave
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import extract_anchors as ea  # noqa: E402


def _encode_vlq(val: int) -> bytes:
    buf = [val & 0x7F]
    val >>= 7
    while val:
        buf.append((val & 0x7F) | 0x80)
        val >>= 7
    buf.reverse()
    return bytes(buf)


def _write_synthetic_midi(path: Path, bpm: float = 100.0, notes: list[tuple[int, int, int]] | None = None) -> None:
    """Write a minimal SMF Type 0 file with tempo meta-event and (start_tick, dur_tick, midi) notes."""
    tpb = 480
    us_per_beat = int(round(60_000_000.0 / bpm))
    if notes is None:
        # Ab major scale & triad melody (targetKey=8)
        notes = [
            (0, 480, 68),
            (480, 480, 72),
            (960, 480, 75),
            (1440, 480, 80),
            (1920, 480, 77),
            (2400, 480, 75),
            (2880, 480, 72),
            (3360, 480, 68),
        ]

    events: list[tuple[int, bytes]] = [
        (0, bytes([0xFF, 0x51, 0x03, (us_per_beat >> 16) & 0xFF, (us_per_beat >> 8) & 0xFF, us_per_beat & 0xFF])),
        (0, bytes([0xFF, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08])),
    ]
    for st, dur, pitch in notes:
        events.append((st, bytes([0x90, pitch, 100])))
        events.append((st + dur, bytes([0x80, pitch, 0])))
    events.sort(key=lambda x: x[0])

    track_bytes = bytearray()
    prev_t = 0
    for t, payload in events:
        track_bytes.extend(_encode_vlq(max(0, t - prev_t)))
        track_bytes.extend(payload)
        prev_t = t
    track_bytes.extend(b"\x00\xFF\x2F\x00")

    header = b"MThd" + struct.pack(">IHHH", 6, 0, 1, tpb)
    track = b"MTrk" + struct.pack(">I", len(track_bytes)) + bytes(track_bytes)
    path.write_bytes(header + track)


def _write_pulsed_wav(path: Path, sr: int = 8000, duration_sec: float = 8.0, bpm: float = 120.0) -> None:
    """Write a synthetic 16-bit PCM WAV with clear beat pulses (no external audio files needed)."""
    n = int(sr * duration_sec)
    beat_sec = 60.0 / bpm
    frames = bytearray()
    for i in range(n):
        t = i / float(sr)
        phase_in_beat = t % beat_sec
        env = math.exp(-phase_in_beat * 22.0)
        val = 0.65 * env * math.sin(2.0 * math.pi * 440.0 * t)
        frames.extend(struct.pack("<h", int(max(-32767, min(32767, round(val * 32767))))))
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(bytes(frames))


class ExtractAnchorsTests(unittest.TestCase):
    def test_extract_anchors_from_synthetic_midi_and_atomic_cli_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            midi_path = tmp_dir / "ab_major_demo.mid"
            out_path = tmp_dir / "anchors.json"
            _write_synthetic_midi(midi_path, bpm=100.0)

            with contextlib.redirect_stdout(io.StringIO()):
                rc = ea.main(["--input", str(midi_path), "--output", str(out_path)])
            self.assertEqual(rc, 0)
            self.assertTrue(out_path.is_file())
            self.assertEqual([p.name for p in tmp_dir.glob("*.tmp")], [])

            anchors = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertEqual(anchors["source"]["backend"], "stdlib_midi")
            self.assertAlmostEqual(anchors["tempo"]["bpm"], 100.0, places=1)
            self.assertGreaterEqual(len(anchors["bars"]), 2)
            self.assertEqual(len(anchors["melodyContour"]), 8)
            self.assertIn("restAfterBeats", anchors["melodyContour"][0])

            # Ab major (key 8) should achieve 100% diatonic hit rate among top candidates
            ab_cand = [c for c in anchors["keyCandidates"] if c["targetKey"] == 8]
            self.assertTrue(ab_cand and ab_cand[0]["diatonicHitRate"] == 1.0)
            self.assertEqual(anchors["recommendedWindows"]["targetWindow"]["maxLimitMs"], 120_000)
            self.assertEqual(anchors["recommendedWindows"]["sharedMemory120s"]["maxLimitMs"], 120_000)
            self.assertEqual(anchors["recommendedWindows"]["harmonyHall60s"]["maxLimitMs"], 60_000)

            anchors_90 = ea.extract_anchors(midi_path, window_sec=90.0)
            self.assertEqual(anchors_90["recommendedWindows"]["targetWindow"]["maxLimitMs"], 90_000)
            self.assertEqual(anchors_90["recommendedWindows"]["sharedMemory120s"]["maxLimitMs"], 120_000)

    def test_extract_anchors_from_skyduet_v1_1(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            sky_path = Path(tmp) / "sample.skyduet"
            proj = {
                "schemaVersion": "1.1",
                "meta": {"title": "Test", "sourceType": "midi", "bpm": 90.0, "durationMs": 4000},
                "playMode": "solo",
                "tuning": {"targetKey": 0, "accidentalPolicy": "nearest_diatonic"},
                "duetClip": {"maxLimitMs": 120000, "leadBufferMs": 2000, "tailBufferMs": 3000, "startMs": 0, "endMs": 4000},
                "tracks": [
                    {
                        "id": "t1",
                        "name": "Piano",
                        "sourceKind": "pitched",
                        "role": "melody",
                        "recordOrder": 1,
                        "isAnchorTrack": True,
                        "muted": False,
                        "mapping": {"mode": "melody_15key", "targetInstrumentId": "piano_standard", "octaveShift": 0},
                        "sourceNotes": [
                            {"timeMs": 0, "durationMs": 500, "midi": 60, "velocity": 100},
                            {"timeMs": 600, "durationMs": 500, "midi": 64, "velocity": 100},
                            {"timeMs": 1200, "durationMs": 600, "midi": 67, "velocity": 100},
                        ],
                    }
                ],
            }
            sky_path.write_text(json.dumps(proj), encoding="utf-8")

            anchors = ea.extract_anchors(sky_path)
            self.assertEqual(anchors["source"]["backend"], "stdlib_skyduet")
            self.assertEqual(anchors["keyCandidates"][0]["diatonicHitRate"], 1.0)
            self.assertEqual(len(anchors["melodyContour"]), 3)

    def test_extract_anchors_from_cached_mir_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            mir_path = Path(tmp) / "upstream_v2.json"
            payload = {
                "beat_info": {
                    "bpm": 80.0,
                    "duration_sec": 6.0,
                    "beats_per_bar": 4,
                    "beat_times": [i * 0.75 for i in range(9)],
                    "downbeat_indices": [0, 4],
                },
                "chord_info": {"times": [0.2, 3.2], "labels": ["Ab", "Fm"]},
                "vocal_notes": [
                    {"start": 0.5, "end": 1.2, "midi": 68, "source": "vocal"},
                    {"start": 1.5, "end": 2.4, "midi": 72, "source": "vocal"},
                    {"start": 3.5, "end": 4.4, "midi": 75, "source": "vocal"},
                ],
                "inst_spans": [],
            }
            mir_path.write_text(json.dumps(payload), encoding="utf-8")

            anchors = ea.extract_anchors(mir_path)
            self.assertEqual(anchors["source"]["backend"], "cached_mir_json")
            self.assertEqual(anchors["bars"][0]["chord"], "Ab")
            self.assertEqual(anchors["bars"][1]["chord"], "Fm")
            self.assertEqual(len(anchors["melodyContour"]), 3)

    def test_stdlib_wav_fallback_extracts_bpm_and_bar_energy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "pulse_120bpm.wav"
            _write_pulsed_wav(wav_path, sr=8000, duration_sec=8.0, bpm=120.0)
            res = ea._extract_audio_stdlib_wav(wav_path)
            self.assertEqual(res["backend"], "stdlib_wav_fallback")
            self.assertGreater(res["duration_sec"], 7.5)
            self.assertAlmostEqual(res["beat_info"]["bpm"], 120.0, delta=6.0)
            self.assertGreaterEqual(len(res["bars"]), 3)

    def test_stdlib_wav_fallback_supports_24bit_pcm(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "pulse_24bit.wav"
            sr = 8000
            n = int(sr * 4.0)
            frames = bytearray()
            for i in range(n):
                t = i / float(sr)
                val = 0.5 * math.exp(-(t % 0.5) * 18.0) * math.sin(2.0 * math.pi * 440.0 * t)
                ival = int(max(-8388607, min(8388607, round(val * 8388607))))
                if ival < 0:
                    ival += 0x1000000
                frames.extend(bytes((ival & 0xFF, (ival >> 8) & 0xFF, (ival >> 16) & 0xFF)))
            with wave.open(str(wav_path), "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(3)
                wf.setframerate(sr)
                wf.writeframes(bytes(frames))

            res = ea._extract_audio_stdlib_wav(wav_path)
            self.assertEqual(res["backend"], "stdlib_wav_fallback")
            self.assertAlmostEqual(res["duration_sec"], 4.0, places=1)
            self.assertGreaterEqual(len(res["bars"]), 1)

    def test_recommend_highlight_window_prefers_high_energy_climax(self) -> None:
        # 60 bars x 3s = 180s song; bars 30..48 have peak energy
        bars = []
        for idx in range(60):
            energy = 0.95 if 30 <= idx <= 48 else 0.25
            bars.append(
                {
                    "bar": idx + 1,
                    "startSec": idx * 3.0,
                    "endSec": (idx + 1) * 3.0,
                    "energy": energy,
                    "chord": "Ab",
                }
            )
        w60 = ea.recommend_highlight_window(bars, 180.0, max_limit_ms=60_000)
        self.assertEqual(w60["maxLimitMs"], 60_000)
        self.assertLessEqual(w60["endMs"] - w60["startMs"], 55_500)
        # Window should center around the 90s..147s climax
        self.assertGreaterEqual(w60["startMs"], 84_000)
        self.assertLessEqual(w60["endMs"], 153_000)


if __name__ == "__main__":
    unittest.main()
