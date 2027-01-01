"""Unit tests for skills/skyduet-arranger/scripts/render_and_compile.py."""
from __future__ import annotations

import json
import math
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import wave
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import render_and_compile as rc_mod  # noqa: E402
from skyduet_common import atomic_write_json, load_instrument_catalog, normalize_score_input  # noqa: E402


def _write_mono_wav_16bit(path: Path, samples: list[float], sr: int = 8000) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    frames = bytearray()
    for s in samples:
        v = max(-1.0, min(1.0, s))
        frames.extend(struct.pack("<h", int(round(v * 32767.0))))
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(bytes(frames))


class RenderAndCompileTests(unittest.TestCase):
    def setUp(self) -> None:
        self.catalog = load_instrument_catalog()

    def test_interval_aware_legato_three_tiers_and_arc_boundary(self) -> None:
        events = [
            {"time_sec": 0.0, "duration_sec": 0.5, "midi": 60, "sounding_midi": 60, "arc_id": "arc1"},
            # Consonant leap (+4 st): expect span(1.0) + 0.095 = 1.095s
            {"time_sec": 1.0, "duration_sec": 0.5, "midi": 64, "sounding_midi": 64, "arc_id": "arc1"},
            # Adjacent step (+1 st): expect span(1.0) + 0.030 = 1.030s
            {"time_sec": 2.0, "duration_sec": 0.5, "midi": 65, "sounding_midi": 65, "arc_id": "arc1"},
            # Repeated pitch (0 st): expect span(1.0) - 0.022 = 0.978s
            {"time_sec": 3.0, "duration_sec": 0.8, "midi": 65, "sounding_midi": 65, "arc_id": "arc1"},
            # New arc after real rest: previous duration stays 0.8s untouched
            {"time_sec": 6.0, "duration_sec": 1.2, "midi": 67, "sounding_midi": 67, "arc_id": "arc2"},
        ]
        out = rc_mod.apply_interval_aware_legato(events)
        self.assertAlmostEqual(out[0]["duration_sec"], 1.095, places=3)
        self.assertAlmostEqual(out[1]["duration_sec"], 1.030, places=3)
        self.assertAlmostEqual(out[2]["duration_sec"], 0.978, places=3)
        self.assertAlmostEqual(out[3]["duration_sec"], 0.800, places=3)
        self.assertAlmostEqual(out[4]["duration_sec"], 1.200, places=3)

    def test_trim_valley_onset_removes_prekey_bleed(self) -> None:
        sr = 8000
        n = int(1.6 * sr)
        samples = [0.0] * n
        # 0.00..0.22s: decaying bleed from previous key
        for i in range(int(0.22 * sr)):
            t = i / float(sr)
            samples[i] = 0.40 * math.exp(-t * 14.0) * math.sin(2.0 * math.pi * 330.0 * t)
        # 0.22..0.28s: quiet valley (~0.005)
        for i in range(int(0.22 * sr), int(0.28 * sr)):
            samples[i] = 0.003 * math.sin(i * 0.2)
        # 0.28..1.60s: real strong key onset (0.85)
        for i in range(int(0.28 * sr), n):
            t = (i - int(0.28 * sr)) / float(sr)
            samples[i] = 0.85 * math.exp(-t * 1.2) * math.sin(2.0 * math.pi * 440.0 * t)

        trimmed = rc_mod.trim_valley_onset(samples, sr=sr, is_drum=False)
        # Should drop the ~0.25s bleed region so trimmed length is close to 1.32s
        self.assertLess(len(trimmed), int(1.38 * sr))
        self.assertGreater(len(trimmed), int(1.20 * sr))

    def test_synth_sustain_flat_and_linear_reverb(self) -> None:
        sr = 8000
        # 0.8s sample with steady body [0.12..0.36s] and an artificial dip at 0.50s
        n = int(0.8 * sr)
        sample = []
        for i in range(n):
            t = i / float(sr)
            amp = 0.7 if t < 0.42 else 0.15
            sample.append(amp * math.sin(2.0 * math.pi * 440.0 * t))

        sustained = rc_mod.synth_sustain_flat(sample, dur_sec=1.5, sr=sr)
        self.assertEqual(len(sustained), int(1.5 * sr))
        # Mid-body around 0.9s should stay luminous (looping [0.12..0.36s], NOT dipping to 0.15)
        mid = sustained[int(0.8 * sr) : int(1.1 * sr)]
        mid_peak = max(abs(x) for x in mid)
        self.assertGreater(mid_peak, 0.45)

        rev_l, rev_r = rc_mod.add_clean_hall_reverb(sustained, sr=sr, wet=0.22)
        self.assertEqual(len(rev_l), len(sustained))
        self.assertEqual(len(rev_r), len(sustained))
        self.assertLessEqual(max(abs(x) for x in rev_l), 0.89)
        self.assertLessEqual(max(abs(x) for x in rev_r), 0.89)

    def test_compile_skyduet_reserves_lock_octave_max_limit_120s_and_legacy_workaround(self) -> None:
        raw = {
            "title": "Contrabass Lock & Drum Export",
            "bpm": 80.0,
            "targetKey": 8,
            "playMode": "duet",
            "maxLimitMs": 120000,
            "tracks": [
                {
                    "id": "中文轨道名 Piano",
                    "name": "钢琴",
                    "instrumentId": "piano_standard",
                    "role": "melody",
                    "isAnchorTrack": True,
                    "events": [
                        {"timeSec": 0.2, "durationSec": 0.8, "keyIndex": 0, "role": "melody"},
                        {"timeSec": 0.5, "durationSec": 0.8, "keyIndex": 4, "role": "melody"},
                    ],
                },
                {
                    "id": "bass_track",
                    "name": "低音提琴",
                    "instrumentId": "contrabass",
                    "role": "bass",
                    "lockOctaveShift": True,
                    "events": [
                        {"timeSec": 0.2, "durationSec": 1.5, "keyIndex": 0, "role": "bass"},  # Ab1 = MIDI 32
                        {"timeSec": 1.8, "durationSec": 1.5, "keyIndex": 2, "role": "bass"},  # C2 = MIDI 36
                    ],
                },
                {
                    "id": "drum_track",
                    "name": "手鼓",
                    "instrumentId": "drum_standard",
                    "role": "percussion",
                    "events": [
                        {"timeSec": 0.2, "durationSec": 0.2, "keyIndex": 0, "role": "percussion"},
                        {"timeSec": 1.0, "durationSec": 0.2, "keyIndex": 3, "role": "percussion"},
                    ],
                },
            ],
        }
        norm = normalize_score_input(raw, self.catalog)

        # Standard v1.2 export (preserves true MIDI 32/36 + lockOctaveShift: true, zero playMode)
        proj_std = rc_mod.compile_skyduet_project(norm, legacy_octave_lock=False)
        self.assertEqual(proj_std["schemaVersion"], "1.2")
        self.assertNotIn("playMode", proj_std)
        self.assertEqual(proj_std["duetClip"]["maxLimitMs"], 120_000)
        self.assertEqual(proj_std["duetClip"]["sceneMode"], "shared_memory")
        self.assertIn("sharedMemoryClip", proj_std["duetClip"])
        # Non-ASCII track ID sanitized to ASCII
        self.assertTrue(proj_std["tracks"][0]["id"].isascii())
        bass_std = proj_std["tracks"][1]
        self.assertTrue(bass_std["mapping"]["lockOctaveShift"])
        self.assertEqual(bass_std["mapping"]["octaveShift"], 0)
        self.assertEqual(bass_std["sourceNotes"][0]["midi"], 32)
        # Calibrated drum_standard map written explicitly (covers all 21 GM drum aliases)
        drum_std = proj_std["tracks"][2]
        self.assertEqual(drum_std["mapping"]["drumSimplifyLevel"], "full")
        self.assertEqual(drum_std["mapping"]["drumMap"]["36"], 0)
        self.assertEqual(drum_std["mapping"]["drumMap"]["38"], 3)
        self.assertEqual(drum_std["mapping"]["drumMap"]["40"], 3)
        self.assertEqual(drum_std["mapping"]["drumMap"]["57"], 7)

        # Legacy pre-#74 octave-lock workaround encodes MIDI + 12 with octaveShift: -1
        proj_leg = rc_mod.compile_skyduet_project(norm, legacy_octave_lock=True)
        bass_leg = proj_leg["tracks"][1]
        self.assertTrue(bass_leg["mapping"]["lockOctaveShift"])
        self.assertEqual(bass_leg["mapping"]["octaveShift"], -1)
        self.assertEqual(bass_leg["sourceNotes"][0]["midi"], 44)
        self.assertEqual(bass_leg["sourceNotes"][1]["midi"], 48)

    def test_compile_covers_alternative_gm_drums_sanitizes_enums_and_preserves_zero_buffers(self) -> None:
        raw = {
            "title": "Enum & Drum Alias Guard",
            "bpm": 110.0,
            "targetKey": 0,
            "playMode": "duet",
            "accidentalPolicy": "unknown_policy",
            "leadBufferMs": 0,
            "tailBufferMs": 0,
            "tracks": [
                {
                    "id": "t_lead",
                    "name": "Lead",
                    "instrumentId": "piano_standard",
                    "role": "ornament",
                    "recordOrder": -3,
                    "events": [{"timeSec": 0.0, "durationSec": 0.5, "keyIndex": 0}],
                },
                {
                    "id": "t_drum",
                    "name": "Drum Aliases",
                    "instrumentId": "drum_standard",
                    "role": "percussion",
                    "recordOrder": 2,
                    "events": [
                        {"timeSec": 0.0, "durationSec": 0.1, "gmDrum": 35},
                        {"timeSec": 0.5, "durationSec": 0.1, "gmDrum": 40},
                        {"timeSec": 1.0, "durationSec": 0.1, "gmDrum": 57},
                    ],
                },
            ],
        }
        norm = normalize_score_input(raw, self.catalog)
        proj = rc_mod.compile_skyduet_project(norm)

        self.assertEqual(proj["tuning"]["accidentalPolicy"], "nearest_diatonic")
        self.assertEqual(proj["duetClip"]["leadBufferMs"], 0)
        self.assertEqual(proj["duetClip"]["tailBufferMs"], 0)
        self.assertEqual(proj["tracks"][0]["role"], "harmony")
        self.assertEqual(proj["tracks"][0]["recordOrder"], 1)

        drum_track = proj["tracks"][1]
        drum_map = drum_track["mapping"]["drumMap"]
        for note in drum_track["sourceNotes"]:
            self.assertIn(str(note["gmDrum"]), drum_map)

    def test_end_to_end_render_and_compile_with_synthetic_user_samples_atomic(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            samples_dir = tmp_dir / "user_samples"
            out_dir = tmp_dir / "out"
            sr = 8000

            # Synthesize a fake 15-key piano bank in temp dir (zero repo audio assets)
            for k in range(15):
                freq = 261.63 * (2.0 ** (k / 12.0))
                s = [0.6 * math.exp(-(i / sr) * 4.0) * math.sin(2.0 * math.pi * freq * (i / sr)) for i in range(int(0.4 * sr))]
                _write_mono_wav_16bit(samples_dir / "piano_standard" / f"key_{k:02d}.wav", s, sr=sr)

            raw = {
                "title": "Synthetic E2E",
                "bpm": 90.0,
                "targetKey": 0,
                "playMode": "duet",
                "tracks": [
                    {
                        "id": "track_piano",
                        "name": "Piano",
                        "instrumentId": "piano_standard",
                        "role": "melody",
                        "isAnchorTrack": True,
                        "events": [
                            {"timeSec": 0.1, "durationSec": 0.5, "keyIndex": 0, "role": "melody"},
                            {"timeSec": 0.4, "durationSec": 0.5, "keyIndex": 4, "role": "melody"},
                        ],
                    },
                    {
                        "id": "track_violin",
                        "name": "Violin",
                        "instrumentId": "violin_triumph",
                        "role": "melody",
                        "applyLegato": True,
                        "events": [
                            {"timeSec": 0.5, "durationSec": 0.4, "keyIndex": 7, "role": "melody", "arcId": "a1"},
                            {"timeSec": 1.0, "durationSec": 0.5, "keyIndex": 9, "role": "melody", "arcId": "a1"},
                        ],
                    },
                ],
            }
            res = rc_mod.render_and_compile(
                raw=raw,
                out_dir=out_dir,
                prefix="Demo E2E",
                samples_dir=samples_dir,
                sr=sr,
            )
            sky_path = Path(res["skyduetPath"])
            self.assertTrue(sky_path.is_file())
            self.assertTrue(Path(res["audio"]["dryWav"]).is_file())
            self.assertTrue(Path(res["audio"]["reverbWav"]).is_file())
            self.assertTrue(res["audio"]["stems"]["track_piano"]["usedRealSamples"])
            self.assertFalse(res["audio"]["stems"]["track_violin"]["usedRealSamples"])
            # Zero leftover .tmp files
            self.assertEqual(list(out_dir.glob("*.tmp*")), [])

            # Verify exported .skyduet is pure v1.2 with legato-extended violin note (0.5s span + 0.095s = 595ms)
            exported = json.loads(sky_path.read_text(encoding="utf-8"))
            self.assertEqual(exported["schemaVersion"], "1.2")
            self.assertNotIn("playMode", exported)
            self.assertEqual(exported["duetClip"]["sceneMode"], "shared_memory")
            self.assertEqual(exported["duetClip"]["maxLimitMs"], 120_000)
            self.assertEqual(exported["tracks"][1]["sourceNotes"][0]["durationMs"], 595)

    def test_skyduet_roundtrip_preserves_unknown_extension_fields(self) -> None:
        existing = {
            "schemaVersion": "1.1",
            "songId": "song_ruantang_01",
            "customTopFlag": {"version": 2},
            "meta": {
                "title": "Existing Polish Project",
                "sourceType": "midi",
                "bpm": 82.0,
                "durationMs": 4000,
                "arrangementVariant": "sustain_solo",
            },
            "playMode": "solo",
            "tuning": {
                "targetKey": 8,
                "accidentalPolicy": "nearest_diatonic",
                "calibrationNote": "Db scene",
            },
            "duetClip": {
                "maxLimitMs": 120000,
                "leadBufferMs": 2000,
                "tailBufferMs": 3000,
                "startMs": 0,
                "endMs": 4000,
                "scenePreset": "shared_memory_120s",
            },
            "tracks": [
                {
                    "id": "t_main",
                    "name": "Lead",
                    "sourceKind": "pitched",
                    "role": "melody",
                    "recordOrder": 1,
                    "isAnchorTrack": True,
                    "muted": False,
                    "customTrackTag": "keep_me",
                    "mapping": {
                        "mode": "melody_15key",
                        "targetInstrumentId": "piano_standard",
                        "octaveShift": 0,
                        "futureMappingHint": "preserve",
                    },
                    "sourceNotes": [
                        {"timeMs": 200, "durationMs": 500, "midi": 68, "velocity": 100},
                    ],
                }
            ],
        }
        norm = normalize_score_input(existing, self.catalog)
        rebuilt = rc_mod.compile_skyduet_project(norm)

        self.assertEqual(rebuilt["schemaVersion"], "1.2")
        self.assertNotIn("playMode", rebuilt)
        self.assertEqual(rebuilt["meta"]["songId"], "song_ruantang_01")
        self.assertEqual(rebuilt["duetClip"]["sceneMode"], "full_song")
        self.assertEqual(rebuilt["customTopFlag"], {"version": 2})
        self.assertEqual(rebuilt["meta"]["arrangementVariant"], "sustain_solo")
        self.assertEqual(rebuilt["tuning"]["calibrationNote"], "Db scene")
        self.assertEqual(rebuilt["duetClip"]["scenePreset"], "shared_memory_120s")
        self.assertEqual(rebuilt["tracks"][0]["customTrackTag"], "keep_me")
        self.assertEqual(rebuilt["tracks"][0]["mapping"]["futureMappingHint"], "preserve")

    def test_v12_pure_export_inventory_acoustics_drums_and_atomic_inbox_delivery(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            inv_path = tmp_dir / "inventory.json"
            out_dir = tmp_dir / "out"
            inbox_dir = tmp_dir / "inbox"

            inventory_payload = {
                "schemaVersion": "1.0",
                "exportedAtMs": 1_700_000_000_000,
                "sampledCount": 2,
                "instruments": [
                    {
                        "id": "piano_standard",
                        "name": "常规钢琴",
                        "nameZh": "常规钢琴",
                        "nameEn": "Piano Keyboard",
                        "archetype": "melody_15key_nonsustain",
                        "keyCount": 15,
                        "supportsSustain": False,
                        "baseOctave": 4,
                        "minMidiC": 60,
                        "maxMidiC": 84,
                        "isCustom": False,
                        "sampled": True,
                        "acousticProfile": {
                            "referencePeakDb": -8.0,
                            "keys": [{"keyIndex": 0, "rawPeakDb": -8.0, "attackMs": 10.0}],
                        },
                    },
                    {
                        "id": "drum_standard",
                        "name": "常规手鼓",
                        "nameZh": "常规手鼓",
                        "nameEn": "Drum",
                        "archetype": "unpitched_8key_percussion",
                        "keyCount": 8,
                        "supportsSustain": False,
                        "baseOctave": 0,
                        "minMidiC": 0,
                        "maxMidiC": 0,
                        "isCustom": False,
                        "sampled": True,
                        "acousticProfile": None,
                    },
                ],
                "drumProfiles": {
                    "drum_standard": {
                        "instrumentId": "drum_standard",
                        "padLabels": ["底鼓", "通鼓", "高通", "军鼓", "敲击", "闭镲", "开镲", "重镲"],
                        "gmDrumMap": {"36": 0, "38": 2, "42": 5},
                    }
                },
            }
            atomic_write_json(inv_path, inventory_payload)

            raw = {
                "title": "软糖",
                "songId": "song_ruantang",
                "songTitle": "软糖",
                "artist": "Sky",
                "arrangementLabel": "动态合奏版",
                "bpm": 88.0,
                "targetKey": 8,
                "sceneMode": "shared_memory",
                "sharedMemoryClip": {"startMs": 0, "endMs": 115000},
                "harmonyHallClip": {"startMs": 32000, "endMs": 87000},
                "tracks": [
                    {
                        "id": "piano",
                        "name": "常规钢琴",
                        "instrumentId": "piano_standard",
                        "role": "melody",
                        "isAnchorTrack": True,
                        "lockOctaveShift": True,
                        "events": [
                            {"timeSec": 0.2, "durationSec": 0.6, "keyIndex": 0, "role": "melody"},
                            {"timeSec": 0.8, "durationSec": 0.6, "keyIndex": 4, "role": "melody"},
                        ],
                    },
                    {
                        "id": "drum",
                        "name": "常规手鼓",
                        "instrumentId": "drum_standard",
                        "role": "percussion",
                        "events": [
                            {"timeSec": 0.2, "durationSec": 0.15, "gmDrum": 36},
                            {"timeSec": 0.8, "durationSec": 0.15, "gmDrum": 38},
                        ],
                    },
                ],
            }

            res = rc_mod.render_and_compile(
                raw=raw,
                out_dir=out_dir,
                prefix="ruantang_duet",
                inventory_path=inv_path,
                inbox_dir=inbox_dir,
                sr=8000,
            )

            self.assertEqual(res["schemaVersion"], "1.2")
            self.assertTrue(res["usedInventory"])
            self.assertIsNotNone(res["inboxPath"])
            inbox_file = Path(res["inboxPath"])
            self.assertTrue(inbox_file.is_file())
            self.assertEqual(list(inbox_dir.glob("*.tmp*")), [])

            # Acoustic profile from inventory.json applied to render stem
            piano_stem = res["audio"]["stems"]["piano"]
            self.assertAlmostEqual(piano_stem["acousticProfileRefDb"], -8.0, places=2)
            self.assertGreater(piano_stem["appliedGain"], 0.42)

            exported = json.loads(inbox_file.read_text(encoding="utf-8"))
            self.assertEqual(exported["schemaVersion"], "1.2")
            self.assertNotIn("playMode", exported)
            self.assertEqual(exported["meta"]["songId"], "song_ruantang")
            self.assertEqual(exported["meta"]["songTitle"], "软糖")
            self.assertEqual(exported["meta"]["arrangementLabel"], "动态合奏版")
            self.assertEqual(exported["duetClip"]["sceneMode"], "shared_memory")
            self.assertEqual(exported["duetClip"]["sharedMemoryClip"], {"startMs": 0, "endMs": 115000})
            self.assertEqual(exported["duetClip"]["harmonyHallClip"], {"startMs": 32000, "endMs": 87000})
            self.assertTrue(exported["tracks"][0]["mapping"]["lockOctaveShift"])
            # User's custom drumProfiles mapping from inventory.json was honored (GM 38 -> pad 2)
            self.assertEqual(exported["tracks"][1]["mapping"]["drumMap"]["38"], 2)

    def test_chinese_song_id_hashes_deterministically_without_colliding(self) -> None:
        def _compile_with_song_id(song_id: str) -> str:
            raw = {
                "title": song_id,
                "songId": song_id,
                "bpm": 90.0,
                "targetKey": 0,
                "tracks": [
                    {
                        "id": "p1",
                        "name": "Piano",
                        "instrumentId": "piano_standard",
                        "events": [{"timeSec": 0.2, "durationSec": 0.5, "keyIndex": 0}],
                    }
                ],
            }
            norm = normalize_score_input(raw, self.catalog)
            return rc_mod.compile_skyduet_project(norm)["meta"]["songId"]

        id_qingtian_1 = _compile_with_song_id("周杰伦 晴天")
        id_qingtian_2 = _compile_with_song_id("周杰伦 晴天")
        id_jiangnan = _compile_with_song_id("林俊杰 江南")
        id_ascii = _compile_with_song_id("My_Song-01")
        id_reserved = _compile_with_song_id("CON")

        self.assertEqual(id_qingtian_1, id_qingtian_2)
        self.assertNotEqual(id_qingtian_1, id_jiangnan)
        self.assertNotEqual(id_qingtian_1, "song")
        self.assertTrue(id_qingtian_1.isascii())
        self.assertTrue(id_jiangnan.isascii())
        # Valid ASCII ID preserved verbatim (case-sensitive match with Rust validate_song_id)
        self.assertEqual(id_ascii, "My_Song-01")
        # Windows reserved device name is hashed safely rather than kept raw
        self.assertNotEqual(id_reserved, "CON")
        self.assertTrue(id_reserved.startswith("song_"))

    def test_transcode_preview_mp3_timeout_and_oversize_warning(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            wav_path = tmp_dir / "in.wav"
            mp3_path = tmp_dir / "out.mp3"
            wav_path.write_bytes(b"RIFF")

            # 1) TimeoutExpired cleans up .tmp and returns structured timeout warning
            def _raise_timeout(cmd, **kwargs):
                Path(cmd[-1]).write_bytes(b"partial")
                raise subprocess.TimeoutExpired(cmd=cmd, timeout=kwargs.get("timeout", 1))

            with mock.patch.object(rc_mod, "_find_ffmpeg", return_value="ffmpeg"), mock.patch.object(
                rc_mod.subprocess, "run", side_effect=_raise_timeout
            ):
                res_to = rc_mod.transcode_preview_mp3_atomic(wav_path, mp3_path, duration_sec=60.0, timeout_sec=1.5)
            self.assertIsNotNone(res_to)
            self.assertFalse(res_to["ok"])
            self.assertEqual(res_to["error"], "ffmpeg_timeout")
            self.assertEqual(list(tmp_dir.glob("*.tmp*")), [])

            # 2) Oversized output (> max_mb) sets exceedsLimit=True and warning
            def _write_large(cmd, **kwargs):
                Path(cmd[-1]).write_bytes(b"0" * int(1.4 * 1024 * 1024))
                return subprocess.CompletedProcess(cmd, 0)

            with mock.patch.object(rc_mod, "_find_ffmpeg", return_value="ffmpeg"), mock.patch.object(
                rc_mod.subprocess, "run", side_effect=_write_large
            ):
                res_big = rc_mod.transcode_preview_mp3_atomic(wav_path, mp3_path, duration_sec=400.0, max_mb=1.25)
            self.assertIsNotNone(res_big)
            self.assertTrue(res_big["ok"])
            self.assertTrue(res_big["exceedsLimit"])
            self.assertIn("warning", res_big)
            self.assertEqual(list(tmp_dir.glob("*.tmp*")), [])

    def test_atomic_replace_retries_transient_permission_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_path = Path(tmp) / "retry.json"
            real_replace = os.replace
            calls = {"n": 0}

            def _flaky_replace(src, dst):
                calls["n"] += 1
                if calls["n"] == 1:
                    raise PermissionError("simulated transient Windows lock")
                return real_replace(src, dst)

            with mock.patch("skyduet_common.os.replace", side_effect=_flaky_replace):
                atomic_write_json(out_path, {"ok": True})
            self.assertEqual(calls["n"], 2)
            self.assertEqual(json.loads(out_path.read_text(encoding="utf-8")), {"ok": True})


if __name__ == "__main__":
    unittest.main()
