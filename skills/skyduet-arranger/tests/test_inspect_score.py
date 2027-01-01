"""Unit tests for skills/skyduet-arranger/scripts/inspect_score.py."""
from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import inspect_score as ins  # noqa: E402
from skyduet_common import load_instrument_catalog  # noqa: E402


class InspectScoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.catalog = load_instrument_catalog()

    def test_clean_arrangement_passes_hard_floor_and_has_minimal_hotspots(self) -> None:
        score = {
            "title": "Clean Duet",
            "bpm": 80.0,
            "targetKey": 8,
            "playMode": "duet",
            "maxLimitMs": 120000,
            "tracks": [
                {
                    "id": "track_piano",
                    "name": "Piano",
                    "instrumentId": "piano_standard",
                    "role": "melody",
                    "isAnchorTrack": True,
                    "events": [
                        {"timeSec": 0.20, "durationSec": 0.9, "keyIndex": 0, "role": "accomp", "section": "intro"},
                        {"timeSec": 0.40, "durationSec": 0.9, "keyIndex": 4, "role": "accomp", "section": "intro"},
                        {"timeSec": 1.20, "durationSec": 0.8, "keyIndex": 9, "role": "melody", "section": "intro"},
                        {"timeSec": 2.20, "durationSec": 0.8, "keyIndex": 7, "role": "melody", "section": "intro"},
                    ],
                },
                {
                    "id": "track_violin",
                    "name": "Violin",
                    "instrumentId": "violin_triumph",
                    "role": "melody",
                    "events": [
                        {"timeSec": 4.00, "durationSec": 1.030, "keyIndex": 7, "role": "melody", "arcId": "arc1", "section": "verse"},
                        {"timeSec": 5.00, "durationSec": 1.095, "keyIndex": 8, "role": "melody", "arcId": "arc1", "section": "verse"},
                        {"timeSec": 6.00, "durationSec": 1.200, "keyIndex": 11, "role": "melody", "arcId": "arc1", "section": "verse"},
                    ],
                },
            ],
        }
        report = ins.inspect_score_dict(score, self.catalog, inventory_ids={"piano_standard", "violin_triumph"})
        self.assertTrue(report["hardFloorChecks"]["schemaValid"])
        self.assertEqual(report["hardFloorChecks"]["missingFromInventory"], [])
        self.assertFalse(report["hardFloorChecks"]["exceedsMaxLimit"])
        self.assertFalse(report["hardFloorChecks"]["exceedsSharedMemoryTrackLimit"])
        self.assertTrue(report["softHotspots"]["advisoryOnly"])
        self.assertTrue(report["softHotspots"]["anchorFirstNoteIsolation"]["ok"])
        self.assertEqual(report["softHotspots"]["decayWindowClashCount"], 0)
        self.assertEqual(report["softHotspots"]["voiceCrossingCount"], 0)
        self.assertEqual(report["softHotspots"]["sewingMachineLoopCount"], 0)
        vn = report["softHotspots"]["sustainContinuity"][0]
        self.assertEqual(vn["midPhraseBreaksCount"], 0)
        self.assertEqual(vn["adjacentStepLongOverlapsCount"], 0)

    def test_detects_anchor_roll_clashes_voice_crossing_and_sewing_machine(self) -> None:
        score = {
            "title": "Hotspot Stress Test",
            "bpm": 100.0,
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
                        # Tight 35ms roll at start (< 150ms isolation)
                        {"timeSec": 0.10, "durationSec": 0.6, "keyIndex": 0, "role": "accomp"},
                        {"timeSec": 0.135, "durationSec": 0.6, "keyIndex": 4, "role": "accomp"},
                        # Accomp key 10 (F5) higher than melody key 7 (C5) -> voice crossing
                        {"timeSec": 1.00, "durationSec": 0.6, "keyIndex": 7, "role": "melody"},
                        {"timeSec": 1.05, "durationSec": 0.6, "keyIndex": 10, "role": "accomp"},
                        # 2-note sewing machine loop (8 fast alternating notes on keys 0 and 4)
                        {"timeSec": 3.00, "durationSec": 0.2, "keyIndex": 0, "role": "accomp"},
                        {"timeSec": 3.25, "durationSec": 0.2, "keyIndex": 4, "role": "accomp"},
                        {"timeSec": 3.50, "durationSec": 0.2, "keyIndex": 0, "role": "accomp"},
                        {"timeSec": 3.75, "durationSec": 0.2, "keyIndex": 4, "role": "accomp"},
                        {"timeSec": 4.00, "durationSec": 0.2, "keyIndex": 0, "role": "accomp"},
                        {"timeSec": 4.25, "durationSec": 0.2, "keyIndex": 4, "role": "accomp"},
                        {"timeSec": 4.50, "durationSec": 0.2, "keyIndex": 0, "role": "accomp"},
                        {"timeSec": 4.75, "durationSec": 0.2, "keyIndex": 4, "role": "accomp"},
                    ],
                },
                {
                    "id": "track_violin",
                    "name": "Violin",
                    "instrumentId": "violin_triumph",
                    "role": "melody",
                    "events": [
                        # Clashes M2 with Piano C4 (60) at t=0.20 (D4=62), plus mid-phrase break (200ms) & long M2 overlap (120ms)
                        {"timeSec": 0.20, "durationSec": 0.60, "keyIndex": 1, "role": "melody", "arcId": "a1"},
                        {"timeSec": 1.00, "durationSec": 1.12, "keyIndex": 2, "role": "melody", "arcId": "a1"},
                        {"timeSec": 2.00, "durationSec": 0.60, "keyIndex": 3, "role": "melody", "arcId": "a1"},
                    ],
                },
                {
                    "id": "track_bass",
                    "name": "Contrabass",
                    "instrumentId": "contrabass",
                    "role": "bass",
                    "events": [
                        # Lower-octave Ab1..C2 notes -> triggers octave-hijack risk when octaveShift==0
                        {"timeSec": 0.50, "durationSec": 1.0, "keyIndex": 0, "role": "bass"},
                        {"timeSec": 1.50, "durationSec": 1.0, "keyIndex": 2, "role": "bass"},
                    ],
                },
            ],
        }
        report = ins.inspect_score_dict(score, self.catalog, inventory_ids={"piano_standard"})
        self.assertFalse(report["softHotspots"]["anchorFirstNoteIsolation"]["ok"])
        self.assertGreater(report["softHotspots"]["decayWindowClashCount"], 0)
        self.assertGreater(report["softHotspots"]["voiceCrossingCount"], 0)
        self.assertGreater(report["softHotspots"]["sewingMachineLoopCount"], 0)
        self.assertEqual(report["hardFloorChecks"]["missingFromInventory"], ["contrabass", "violin_triumph"])
        self.assertGreater(len(report["softHotspots"]["octaveHijackRisks"]), 0)

        vn = report["softHotspots"]["sustainContinuity"][0]
        self.assertEqual(vn["midPhraseBreaksCount"], 1)
        self.assertEqual(vn["adjacentStepLongOverlapsCount"], 1)

    def test_polish_diagnostics_and_cli_soft_vs_strict_exit_codes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            score_path = tmp_dir / "polish_case.json"
            out_path = tmp_dir / "report.json"
            score = {
                "title": "Polish Case",
                "bpm": 100.0,
                "targetKey": 0,
                "tracks": [
                    {
                        "id": "t1",
                        "name": "Piano",
                        "instrumentId": "piano_standard",
                        "mode": "invalid_mode_test",
                        "events": [
                            {"timeSec": 0.00, "durationSec": 0.05, "midi": 60, "role": "melody"},
                            {"timeSec": 0.10, "durationSec": 0.05, "midi": 72, "role": "melody"},
                            {"timeSec": 0.20, "durationSec": 0.20, "midi": 60, "role": "melody"},
                        ],
                    }
                ],
            }
            score_path.write_text(json.dumps(score), encoding="utf-8")

            # Default mode: soft radar never blocks (exit 0), writes report atomically
            with contextlib.redirect_stdout(io.StringIO()):
                rc_soft = ins.main(["--input", str(score_path), "--output", str(out_path)])
            self.assertEqual(rc_soft, 0)
            self.assertTrue(out_path.is_file())
            self.assertEqual([p.name for p in tmp_dir.glob("*.tmp")], [])

            rep = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertFalse(rep["hardFloorChecks"]["schemaValid"])
            self.assertIn("0.0s-0.4s", rep["softHotspots"]["sectionDensityCurve"])
            self.assertNotIn("0s-0s", rep["softHotspots"]["sectionDensityCurve"])
            diag = rep["softHotspots"]["polishDiagnostics"]["t1"]
            self.assertEqual(diag["shortNotesUnder80ms"], 2)
            self.assertEqual(diag["suspectedOctaveSpikes"], 1)

            # Strict schema mode exits 2 on invalid mapping mode
            with contextlib.redirect_stdout(io.StringIO()):
                rc_strict = ins.main(["--input", str(score_path), "--strict-schema"])
            self.assertEqual(rc_strict, 2)

    def test_detects_cross_track_voice_crossing(self) -> None:
        score = {
            "title": "Cross-Track Crossing",
            "bpm": 90.0,
            "targetKey": 0,
            "tracks": [
                {
                    "id": "lead_violin",
                    "name": "Violin",
                    "instrumentId": "violin_triumph",
                    "role": "melody",
                    "events": [
                        {"timeSec": 1.0, "durationSec": 1.0, "keyIndex": 4, "role": "melody"},  # G4 = 67
                    ],
                },
                {
                    "id": "accomp_piano",
                    "name": "Piano Harmony",
                    "instrumentId": "piano_standard",
                    "role": "harmony",
                    "events": [
                        {"timeSec": 1.05, "durationSec": 0.5, "keyIndex": 9, "role": "harmony"},  # E5 = 76 > G4
                    ],
                },
            ],
        }
        report = ins.inspect_score_dict(score, self.catalog)
        cross = [v for v in report["softHotspots"]["voiceCrossings"] if v.get("kind") == "cross_track"]
        self.assertEqual(len(cross), 1)
        self.assertEqual(cross[0]["trackId"], "accomp_piano")
        self.assertEqual(cross[0]["melodyTrackId"], "lead_violin")

    def test_sounding_midi_respects_octave_shift_and_accidental_ratio_tracks_raw_accidentals(self) -> None:
        score = {
            "title": "Octave Shift & Accidentals",
            "bpm": 90.0,
            "targetKey": 8,  # Ab major
            "tracks": [
                {
                    "id": "bass",
                    "name": "Contrabass",
                    "instrumentId": "contrabass",
                    "role": "bass",
                    "octaveShift": -1,
                    "events": [
                        # MIDI 44 (Ab2) with octaveShift=-1 sounds at Ab1 (32, key 0); MIDI 45 (A2) is accidental!
                        {"timeSec": 0.0, "durationSec": 1.0, "midi": 44, "role": "bass"},
                        {"timeSec": 1.0, "durationSec": 1.0, "midi": 45, "role": "bass"},
                    ],
                }
            ],
        }
        from skyduet_common import normalize_score_input

        norm = normalize_score_input(score, self.catalog)
        self.assertEqual(norm["tracks"][0]["events"][0]["sounding_midi"], 32)
        report = ins.inspect_score_dict(score, self.catalog)
        self.assertAlmostEqual(report["softHotspots"]["polishDiagnostics"]["bass"]["accidentalRatio"], 0.5, places=3)

    def test_v12_inspect_reads_inventory_acoustics_and_respects_native_lock_octave_shift(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            inv_path = Path(tmp) / "inventory.json"
            inv_path.write_text(
                json.dumps(
                    {
                        "schemaVersion": "1.0",
                        "instruments": [
                            {
                                "id": "contrabass",
                                "name": "低音提琴",
                                "archetype": "melody_15key_nonsustain",
                                "keyCount": 15,
                                "supportsSustain": False,
                                "baseOctave": 1,
                                "minMidiC": 24,
                                "maxMidiC": 48,
                                "sampled": True,
                                "acousticProfile": {
                                    "referencePeakDb": -15.2,
                                    "keys": [
                                        {
                                            "keyIndex": 0,
                                            "rawPeakDb": -15.2,
                                            "attackMs": 22.0,
                                            "decay20dbMs": 740.0,
                                        }
                                    ],
                                },
                            }
                        ],
                        "drumProfiles": {},
                    }
                ),
                encoding="utf-8",
            )
            from skyduet_common import load_inventory

            inv = load_inventory(inv_path)
            score = {
                "schemaVersion": "1.2",
                "meta": {
                    "title": "低音锁定 v1.2",
                    "songId": "song_bass_lock",
                    "songTitle": "低音锁定 v1.2",
                    "arrangementLabel": "低音独奏",
                    "sourceType": "midi",
                    "bpm": 84.0,
                    "durationMs": 4000,
                },
                "tuning": {"targetKey": 8, "accidentalPolicy": "nearest_diatonic"},
                "duetClip": {
                    "maxLimitMs": 120000,
                    "leadBufferMs": 2000,
                    "tailBufferMs": 3000,
                    "startMs": 0,
                    "endMs": 4000,
                    "sceneMode": "shared_memory",
                    "sharedMemoryClip": {"startMs": 0, "endMs": 4000},
                    "harmonyHallClip": {"startMs": 0, "endMs": 3000},
                },
                "tracks": [
                    {
                        "id": "bass",
                        "name": "Contrabass",
                        "sourceKind": "pitched",
                        "role": "bass",
                        "recordOrder": 1,
                        "isAnchorTrack": True,
                        "muted": False,
                        "mapping": {
                            "mode": "melody_15key",
                            "targetInstrumentId": "contrabass",
                            "octaveShift": 0,
                            "lockOctaveShift": True,
                        },
                        "sourceNotes": [
                            {"timeMs": 200, "durationMs": 1000, "midi": 32, "velocity": 100},
                            {"timeMs": 1200, "durationMs": 1000, "midi": 36, "velocity": 100},
                        ],
                    }
                ],
            }
            report = ins.inspect_score_dict(score, self.catalog, inventory=inv)
            self.assertTrue(report["hardFloorChecks"]["schemaValid"])
            self.assertEqual(report["meta"]["inputFormat"], "skyduet_v1.2")
            self.assertEqual(report["meta"]["sceneMode"], "shared_memory")
            self.assertEqual(report["meta"]["songId"], "song_bass_lock")
            self.assertFalse(report["meta"]["legacyPlayModePresent"])
            # Native lockOctaveShift: true eliminates octave hijack risk
            self.assertEqual(report["softHotspots"]["octaveHijackRisks"], [])
            # Observational acoustic summary surfaced from inventory.json
            ac_summary = report["softHotspots"]["inventoryAcousticSummary"]["bass"]
            self.assertAlmostEqual(ac_summary["referencePeakDb"], -15.2, places=2)
            self.assertAlmostEqual(ac_summary["medianAttackMs"], 22.0, places=1)


if __name__ == "__main__":
    unittest.main()
