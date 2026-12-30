"""Unit tests for SkyDuet AI audio transcriber pure DSP, filtering, MIDI writer, and CLI."""

from __future__ import annotations

import builtins
import io
import json
import math
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import wave
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

PLUGIN_DIR = Path(__file__).resolve().parent.parent
if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

import transcribe  # noqa: E402
from transcribe import (  # noqa: E402
    MidiTrackSpec,
    NoteEvent,
    build_arg_parser,
    configure_utf8_stdio,
    decode_audio_to_wav,
    detect_drums_from_pcm,
    estimate_beat_grid_phase,
    estimate_bpm_from_pcm,
    extract_drums_to_events,
    filter_sky_notes,
    merge_same_pitch_rearticulations,
    run_self_check,
    run_transcription_pipeline,
    separate_stems_demucs,
    soft_quantize_notes,
    thin_polyphonic_accompaniment,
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


class TestUtf8EncodingAndSubprocessResilience(unittest.TestCase):
    """P1: Cross-platform UTF-8 stdio & subprocess decoding with invalid/0x8a byte sequences."""

    def test_configure_utf8_stdio_handles_reconfigurable_and_mock_streams(self) -> None:
        reconfig_calls = []

        class FakeStdStream:
            def reconfigure(self, **kwargs):
                reconfig_calls.append(kwargs)

        with mock.patch.object(sys, "stdout", FakeStdStream()), mock.patch.object(
            sys, "stderr", io.StringIO()
        ):
            configure_utf8_stdio()

        self.assertEqual(
            reconfig_calls,
            [{"encoding": "utf-8", "errors": "replace"}],
        )

    def test_p1_decode_audio_to_wav_handles_utf8_and_0x8a_bytes(self) -> None:
        real_run = subprocess.run
        captured_kwargs = {}
        payload_script = (
            "import sys; "
            "sys.stderr.buffer.write("
            "b'FFmpeg error: \\xe4\\xb8\\xad\\xe6\\x96\\x87\\x8a\\xff "
            "\\xe8\\xa7\\xa3\\xe7\\xa0\\x81\\xe5\\xa4\\xb1\\xe8\\xb4\\xa5\\n'"
            "); "
            "sys.stderr.buffer.flush(); "
            "sys.exit(1)"
        )

        def wrapped_run(cmd, *args, **kwargs):
            captured_kwargs.update(kwargs)
            return real_run([sys.executable, "-c", payload_script], *args, **kwargs)

        with tempfile.TemporaryDirectory() as tmp:
            in_file = Path(tmp) / "测试音频_0x8a.mp3"
            in_file.write_bytes(b"fake-mp3-data")
            out_wav = Path(tmp) / "input_audio.wav"

            with mock.patch.object(
                transcribe, "resolve_ffmpeg_exe", return_value="fake-ffmpeg"
            ), mock.patch.object(transcribe.subprocess, "run", side_effect=wrapped_run):
                with self.assertRaises(RuntimeError) as ctx:
                    decode_audio_to_wav(in_file, out_wav)

        self.assertEqual(captured_kwargs.get("encoding"), "utf-8")
        self.assertEqual(captured_kwargs.get("errors"), "replace")
        self.assertEqual(captured_kwargs.get("env", {}).get("PYTHONUTF8"), "1")
        self.assertEqual(captured_kwargs.get("env", {}).get("PYTHONIOENCODING"), "utf-8")

        err_msg = str(ctx.exception)
        self.assertIn("FFmpeg 音频解码失败", err_msg)
        self.assertIn("中文", err_msg)
        self.assertIn("解码失败", err_msg)
        self.assertIn("\ufffd", err_msg)

    def test_p1_separate_stems_demucs_streams_progress_and_errors_with_0x8a_bytes(self) -> None:
        real_popen = subprocess.Popen

        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            wav_path = tmp_root / "中文 路径" / "测试歌曲 晴天.wav"
            wav_path.parent.mkdir(parents=True, exist_ok=True)
            wav_path.write_bytes(b"RIFF0000WAVE")
            out_root = tmp_root / "输出 分轨"

            # 1) Success path: real child process emits Chinese UTF-8 + 0x8a + 0xff bytes & tqdm %
            captured_success = {}
            stem_dir = out_root / "htdemucs" / wav_path.stem
            success_script = (
                "import pathlib, sys\n"
                f"d = pathlib.Path({str(stem_dir)!r})\n"
                "d.mkdir(parents=True, exist_ok=True)\n"
                "for s in ('vocals', 'other', 'bass', 'drums'):\n"
                "    (d / f'{s}.wav').write_bytes(b'RIFF0000WAVE')\n"
                "sys.stdout.buffer.write("
                "b'Separating \\xe4\\xb8\\xad\\xe6\\x96\\x87\\x8a\\xff 25%\\n'"
                "b' 50%|#####     | \\xe4\\xb8\\xad\\xe6\\x96\\x87\\x8a\\xff\\n'"
                "b'100%|##########| \\xe5\\xae\\x8c\\xe6\\x88\\x90\\n'"
                ")\n"
                "sys.stdout.buffer.flush()\n"
            )

            def wrapped_popen_success(cmd, *args, **kwargs):
                captured_success["cmd"] = cmd
                captured_success["kwargs"] = dict(kwargs)
                return real_popen([sys.executable, "-c", success_script], *args, **kwargs)

            out_buf = io.StringIO()
            err_buf = io.StringIO()
            with mock.patch.object(
                transcribe, "resolve_torch_device", return_value="cpu"
            ), mock.patch.object(
                transcribe.subprocess, "Popen", side_effect=wrapped_popen_success
            ), redirect_stdout(out_buf), redirect_stderr(err_buf):
                stems = separate_stems_demucs(wav_path, out_root, device="cpu")

            self.assertIn(str(wav_path), captured_success["cmd"])
            self.assertEqual(captured_success["kwargs"].get("encoding"), "utf-8")
            self.assertEqual(captured_success["kwargs"].get("errors"), "replace")
            self.assertEqual(
                captured_success["kwargs"].get("env", {}).get("PYTHONUTF8"), "1"
            )
            self.assertEqual(
                captured_success["kwargs"].get("env", {}).get("PYTHONIOENCODING"), "utf-8"
            )
            self.assertEqual(set(stems.keys()), {"vocals", "other", "bass", "drums"})
            for p in stems.values():
                self.assertTrue(p.is_file())

            progress_events = [
                json.loads(line) for line in out_buf.getvalue().splitlines() if line.strip()
            ]
            self.assertGreaterEqual(len(progress_events), 3)
            self.assertTrue(all(ev["stage"] == "separating" for ev in progress_events))
            self.assertEqual(progress_events[-1]["progress"], 52)
            self.assertIn("中文", err_buf.getvalue())
            self.assertIn("\ufffd", err_buf.getvalue())

            # 2) Failure path: real child process emits Chinese UTF-8 + 0x8a + 0xff error bytes
            fail_script = (
                "import sys\n"
                "sys.stdout.buffer.write("
                "b'Demucs \\xe4\\xb8\\xad\\xe6\\x96\\x87\\x8a\\xff OOM error\\n'"
                ")\n"
                "sys.stdout.buffer.flush()\n"
                "sys.exit(2)\n"
            )

            def wrapped_popen_fail(cmd, *args, **kwargs):
                return real_popen([sys.executable, "-c", fail_script], *args, **kwargs)

            with mock.patch.object(
                transcribe, "resolve_torch_device", return_value="cpu"
            ), mock.patch.object(
                transcribe.subprocess, "Popen", side_effect=wrapped_popen_fail
            ), redirect_stderr(io.StringIO()):
                with self.assertRaises(RuntimeError) as err_ctx:
                    separate_stems_demucs(wav_path, out_root, device="cpu")

            err_text = str(err_ctx.exception)
            self.assertIn("exit=2", err_text)
            self.assertIn("中文", err_text)
            self.assertIn("OOM error", err_text)
            self.assertIn("\ufffd", err_text)


class TestChinesePathEndToEndPipeline(unittest.TestCase):
    """P2: Full pipeline under Chinese directories/filenames with lightweight local stubs."""

    def test_p2_multitrack_and_fast_pipeline_with_chinese_paths(self) -> None:
        sr = 22050
        samples = _synthesize_drum_pattern_pcm(sample_rate=sr, duration_sec=2.4)

        with tempfile.TemporaryDirectory() as tmp:
            cn_root = Path(tmp) / "中文音频目录 测试"
            in_wav = cn_root / "测试歌曲_晴天.wav"
            out_mid = cn_root / "导出结果 晴天" / "测试歌曲_晴天.mid"
            out_fast_mid = cn_root / "导出结果 晴天" / "测试歌曲_晴天_快速.mid"
            cn_root.mkdir(parents=True, exist_ok=True)
            _write_mono_wav(in_wav, samples, sr)

            seen_demucs_inputs = []

            def stub_demucs(wav_path: Path, output_root: Path, device: str):
                seen_demucs_inputs.append(Path(wav_path).name)
                stem_dir = Path(output_root) / "htdemucs" / Path(wav_path).stem
                stem_dir.mkdir(parents=True, exist_ok=True)
                stems = {}
                for name in ("vocals", "other", "bass", "drums"):
                    dst = stem_dir / f"{name}.wav"
                    shutil.copyfile(wav_path, dst)
                    stems[name] = dst
                return stems

            def stub_basic_pitch(wav_path: str | Path):
                stem = Path(wav_path).stem
                if stem == "vocals":
                    return [
                        NoteEvent(0.00, 0.02, 72, 90),  # 20ms ghost -> filtered
                        NoteEvent(0.10, 0.50, 72, 96),
                        NoteEvent(0.60, 1.10, 76, 92),
                    ]
                if stem == "bass":
                    return [
                        NoteEvent(0.10, 0.60, 40, 88),
                        NoteEvent(0.70, 1.20, 45, 90),
                    ]
                return [
                    NoteEvent(0.10, 0.55, 60, 84),
                    NoteEvent(0.10, 0.55, 64, 82),
                    NoteEvent(0.60, 1.15, 67, 86),
                ]

            stdout_buf = io.StringIO()
            with mock.patch.object(
                transcribe, "resolve_ffmpeg_exe", return_value=None
            ), mock.patch.object(
                transcribe, "separate_stems_demucs", side_effect=stub_demucs
            ), mock.patch.object(
                transcribe, "transcribe_stem_basic_pitch", side_effect=stub_basic_pitch
            ), redirect_stdout(stdout_buf):
                summary = run_transcription_pipeline(
                    input_path=in_wav,
                    output_path=out_mid,
                    mode="multitrack",
                    min_note_ms=65.0,
                    min_vel=32,
                    device="cpu",
                )

            # Verify ASCII staging filename was passed to Demucs while output MIDI kept Chinese path
            self.assertEqual(seen_demucs_inputs, ["input_audio.wav"])
            self.assertTrue(out_mid.is_file())
            self.assertEqual(summary["midiPath"], str(out_mid))
            self.assertEqual(summary["trackCount"], 4)
            self.assertGreaterEqual(summary["filteredShortNotes"], 1)

            raw_midi = out_mid.read_bytes()
            self.assertEqual(raw_midi[:4], b"MThd")
            header_len, fmt, n_tracks, _tpb = struct.unpack(">IHHH", raw_midi[4:14])
            self.assertEqual(header_len, 6)
            self.assertEqual(fmt, 1)
            self.assertEqual(n_tracks, 4)
            for track_label in (b"Vocals Melody", b"Accompaniment", b"Bass", b"Drums"):
                self.assertIn(track_label, raw_midi)

            events = [
                json.loads(line) for line in stdout_buf.getvalue().splitlines() if line.strip()
            ]
            self.assertTrue(events)
            self.assertEqual(events[-1]["stage"], "done")
            self.assertEqual(events[-1]["progress"], 100)
            self.assertEqual(events[-1]["midiPath"], str(out_mid))

            # Also verify fast mode end-to-end with Chinese paths
            fast_buf = io.StringIO()
            with mock.patch.object(
                transcribe, "resolve_ffmpeg_exe", return_value=None
            ), mock.patch.object(
                transcribe, "transcribe_stem_basic_pitch", side_effect=stub_basic_pitch
            ), redirect_stdout(fast_buf):
                fast_summary = run_transcription_pipeline(
                    input_path=in_wav,
                    output_path=out_fast_mid,
                    mode="fast",
                    min_note_ms=65.0,
                    min_vel=32,
                    device="cpu",
                )

            self.assertTrue(out_fast_mid.is_file())
            self.assertEqual(fast_summary["trackCount"], 1)
            self.assertEqual(out_fast_mid.read_bytes()[:4], b"MThd")


class TestFastSelfCheck(unittest.TestCase):
    """P3: Fast self-check mode (--self-check --fast) outputs standard JSON without importing torch."""

    def test_p3_run_self_check_fast_skips_torch_and_onnxruntime_imports(self) -> None:
        real_import = builtins.__import__
        imported_heavy = []

        def guarded_import(name, globals=None, locals=None, fromlist=(), level=0):
            root = name.split(".")[0]
            if root in ("torch", "onnxruntime"):
                imported_heavy.append(name)
                raise AssertionError(f"Fast self-check must not import {name}")
            return real_import(name, globals, locals, fromlist, level)

        expected_modules = {
            "onnxruntime",
            "basic_pitch",
            "demucs",
            "mido",
            "scipy",
            "soundfile",
            "imageio_ffmpeg",
            "torch",
        }

        def fake_find_spec(mod_name: str):
            return object() if mod_name in expected_modules else None

        with mock.patch.object(
            transcribe.importlib.util, "find_spec", side_effect=fake_find_spec
        ), mock.patch.object(builtins, "__import__", side_effect=guarded_import):
            report = run_self_check(fast=True)

        self.assertEqual(imported_heavy, [])
        self.assertTrue(report["ok"])
        self.assertTrue(report["fast"])
        self.assertTrue(report["onnxruntime"])
        self.assertTrue(report["basicPitch"])
        self.assertTrue(report["demucs"])
        self.assertTrue(report["mido"])
        self.assertTrue(report["scipy"])
        self.assertTrue(report["soundfile"])
        self.assertTrue(report["imageioFfmpeg"])
        self.assertTrue(report["torch"])
        self.assertTrue(report["ffmpegAvailable"])
        self.assertFalse(report["gpuAvailable"])
        self.assertIsNone(report["gpuBackend"])
        self.assertIsInstance(report["pythonVersion"], str)

    def test_p3_cli_self_check_fast_flag_and_json_output(self) -> None:
        parser = build_arg_parser()
        args = parser.parse_args(["--self-check", "--fast"])
        self.assertTrue(args.self_check)
        self.assertTrue(args.fast)

        real_import = builtins.__import__

        def guarded_import(name, globals=None, locals=None, fromlist=(), level=0):
            if name.split(".")[0] in ("torch", "onnxruntime"):
                raise AssertionError(f"CLI --self-check --fast must not import {name}")
            return real_import(name, globals, locals, fromlist, level)

        buf = io.StringIO()
        with mock.patch.object(
            transcribe.importlib.util, "find_spec", return_value=object()
        ), mock.patch.object(
            builtins, "__import__", side_effect=guarded_import
        ), redirect_stdout(buf):
            rc = transcribe.main(["--self-check", "--fast"])

        self.assertEqual(rc, 0)
        report = json.loads(buf.getvalue().strip())
        for key in (
            "ok",
            "fast",
            "pythonVersion",
            "onnxruntime",
            "basicPitch",
            "demucs",
            "mido",
            "scipy",
            "soundfile",
            "imageioFfmpeg",
            "torch",
            "ffmpegAvailable",
            "ffmpegPath",
            "gpuAvailable",
            "gpuBackend",
        ):
            self.assertIn(key, report)
        self.assertTrue(report["fast"])
        self.assertFalse(report["gpuAvailable"])

        # Also verify real subprocess CLI execution returns valid UTF-8 JSON
        script_path = PLUGIN_DIR / "transcribe.py"
        proc = subprocess.run(
            [sys.executable, str(script_path), "--self-check", "--fast"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        cli_report = json.loads(proc.stdout.strip())
        self.assertTrue(cli_report["fast"])
        self.assertFalse(cli_report["gpuAvailable"])


class TestIssue41FilteringAndQuantization(unittest.TestCase):
    def test_skyline_suppresses_weak_upper_octave_overtone_in_favor_of_fundamental(self) -> None:
        raw = [
            # Strong fundamental Bb3 (58, vel=92) + weak upper-octave overtone Bb4 (70, vel=46)
            NoteEvent(0.00, 0.60, 58, 92),
            NoteEvent(0.01, 0.40, 70, 46),
            # Short weak +12st overtone interrupting an active fundamental
            NoteEvent(0.20, 0.35, 70, 50),
            # Next genuine melodic note C4 (60, vel=88)
            NoteEvent(0.65, 1.10, 60, 88),
        ]
        mono, filtered = filter_sky_notes(raw, min_note_ms=65.0, min_vel=32, monophonic=True)
        self.assertEqual([n.pitch for n in mono], [58, 60])
        self.assertGreaterEqual(filtered, 2)

    def test_preserves_loud_octaves_and_continuing_overlapping_octave_leaps(self) -> None:
        # 1. Fortissimo octave chord (vel=120 + vel=102) must NOT be suppressed as weak overtone
        chord = [
            NoteEvent(0.00, 0.50, 48, 120),
            NoteEvent(0.01, 0.50, 60, 102),
            NoteEvent(0.01, 0.50, 64, 95),
        ]
        thinned, _ = thin_polyphonic_accompaniment(chord, max_polyphony=3)
        self.assertEqual([n.pitch for n in thinned], [48, 60, 64])

        # 2. Legitimate continuing octave leap (C4 0.00..1.00 vel=100 -> C5 0.92..1.60 vel=70)
        # must preserve the continuing C5 tail after C4 ends instead of dropping it outright.
        leap = [
            NoteEvent(0.00, 1.00, 60, 100),
            NoteEvent(0.92, 1.60, 72, 70),
        ]
        mono, _ = filter_sky_notes(leap, min_note_ms=65.0, min_vel=32, monophonic=True)
        self.assertEqual([n.pitch for n in mono], [60, 72])
        self.assertAlmostEqual(mono[1].start_sec, 1.00, places=3)
        self.assertAlmostEqual(mono[1].end_sec, 1.60, places=3)

    def test_merges_fragmented_same_pitch_rearticulations(self) -> None:
        raw = [
            NoteEvent(0.44, 0.60, 56, 80),
            NoteEvent(0.64, 0.80, 56, 85),  # 40ms gap <= 85ms -> merged
            NoteEvent(0.85, 1.02, 56, 78),  # 50ms gap <= 85ms -> merged
            NoteEvent(1.40, 1.75, 56, 90),  # 380ms gap > 85ms -> distinct note
        ]
        merged, cnt = merge_same_pitch_rearticulations(raw, max_gap_ms=85.0)
        self.assertEqual(cnt, 2)
        self.assertEqual(len(merged), 2)
        self.assertAlmostEqual(merged[0].start_sec, 0.44, places=3)
        self.assertAlmostEqual(merged[0].end_sec, 1.02, places=3)
        self.assertEqual(merged[0].velocity, 85)
        self.assertAlmostEqual(merged[1].start_sec, 1.40, places=3)

    def test_thin_polyphonic_accompaniment_caps_density_and_drops_weak_chatter(self) -> None:
        raw = [
            # Dense 6-note cluster + weak upper-octave overtone on C5
            NoteEvent(0.00, 0.50, 48, 95),
            NoteEvent(0.01, 0.50, 52, 80),
            NoteEvent(0.01, 0.50, 55, 88),
            NoteEvent(0.02, 0.50, 60, 45),  # weak +12st overtone of 48
            NoteEvent(0.02, 0.50, 64, 72),
            NoteEvent(0.02, 0.50, 67, 92),
            # Rapid weak chatter 45ms later -> dropped
            NoteEvent(0.045, 0.16, 62, 42),
        ]
        thinned, dropped = thin_polyphonic_accompaniment(raw, max_polyphony=3)
        self.assertEqual(len(thinned), 3)
        self.assertGreaterEqual(dropped, 4)
        pitches = [n.pitch for n in thinned]
        self.assertIn(48, pitches)  # lowest root preserved
        self.assertIn(67, pitches)  # highest voice preserved
        self.assertNotIn(62, pitches)  # weak chatter dropped

    def test_soft_quantize_aligns_drifted_onsets_to_shared_beat_grid(self) -> None:
        # 120 BPM => 1/8 beat grid = 0.25s
        raw = [
            NoteEvent(0.03, 0.25, 60, 95),   # +30ms drift from 0.00
            NoteEvent(0.24, 0.45, 64, 90),   # -10ms drift from 0.25
            NoteEvent(0.54, 0.78, 67, 92),   # +40ms drift from 0.50
            NoteEvent(0.73, 0.98, 72, 94),   # -20ms drift from 0.75
        ]
        phase = estimate_beat_grid_phase(raw, bpm=120.0, subdivision=2)
        quantized = soft_quantize_notes(
            raw, bpm=120.0, subdivision=2, strength=0.75, phase_sec=phase
        )
        self.assertEqual(len(quantized), 4)
        # Onset deviations from 0.25s grid shrink substantially
        raw_err = sum(abs(n.start_sec - round(n.start_sec / 0.25) * 0.25) for n in raw)
        q_err = sum(abs(n.start_sec - round(n.start_sec / 0.25) * 0.25) for n in quantized)
        self.assertLess(q_err, raw_err * 0.5)


if __name__ == "__main__":
    unittest.main()
