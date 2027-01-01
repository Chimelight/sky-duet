"""Shared constants, instrument registry helpers, and atomic I/O utilities for SkyDuet Arranger Skill."""
from __future__ import annotations

import array
import json
import os
import re
import sys
import time
import uuid
import wave
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCHEMA_VERSION = "1.2"
SUPPORTED_SCHEMA_VERSIONS: Tuple[str, ...] = ("1.0", "1.1", "1.2")

MAJOR_SCALE_OFFSETS_15: Tuple[int, ...] = (0, 2, 4, 5, 7, 9, 11, 12, 14, 16, 17, 19, 21, 23, 24)
MAJOR_PITCH_CLASSES: Tuple[int, ...] = (0, 2, 4, 5, 7, 9, 11)
KEY_NAMES: Tuple[str, ...] = ("C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B")

VALID_MAPPING_MODES = ("melody_15key", "pitched_8key", "gm_drum_8key", "melody_to_drum_8key")
VALID_ROLES = ("melody", "harmony", "bass", "percussion")
VALID_SOURCE_KINDS = ("pitched", "gm_percussion")
VALID_SCENE_MODES = ("full_song", "shared_memory", "harmony_hall", "custom")
VALID_PLAY_MODES = ("solo", "duet")  # Legacy v1.0/v1.1 read-time migration only
VALID_ACCIDENTAL_POLICIES = ("nearest_diatonic", "skip", "highlight_only")

DEFAULT_MAX_LIMIT_MS = 120_000
HARMONY_HALL_MAX_LIMIT_MS = 60_000
DEFAULT_LEAD_BUFFER_MS = 2_000
DEFAULT_TAIL_BUFFER_MS = 3_000
DEFAULT_MAX_SHARED_MEMORY_TRACKS = 3

# Empirically calibrated drum_standard 8-key map (verified key-by-key on Sky)
CALIBRATED_DRUM_KEY_TO_GM: Dict[int, int] = {
    0: 36,  # Deep Kick
    1: 45,  # Mid Tom
    2: 48,  # High Tom
    3: 38,  # Crisp Snare / Rim
    4: 39,  # High Click
    5: 42,  # Closed Hi-Hat
    6: 46,  # Open Hi-Hat / Splash
    7: 49,  # Bell Crash Accent
}

CALIBRATED_GM_TO_DRUM_KEY: Dict[int, int] = {
    35: 0,
    36: 0,
    41: 1,
    43: 1,
    45: 1,
    47: 1,
    48: 2,
    50: 2,
    37: 3,
    38: 3,
    40: 3,
    39: 4,
    56: 4,
    42: 5,
    44: 5,
    46: 6,
    55: 6,
    49: 7,
    51: 7,
    53: 7,
    57: 7,
}

LEGACY_INSTRUMENT_ALIASES: Dict[str, str] = {
    "piano_rhythm": "guitar_rhythm",
    "harp_bass": "harp_fledgling",
    "drum_large": "drum_fortune",
    "synth_keyboard": "piano_standard",
    "oboe": "flute_transverse",
}

FALLBACK_INSTRUMENTS: Dict[str, Dict[str, Any]] = {
    "piano_standard": {
        "id": "piano_standard",
        "nameZh": "常规钢琴",
        "nameEn": "Piano Keyboard",
        "archetype": "melody_15key_nonsustain",
        "keyCount": 15,
        "baseOctave": 4,
        "minMidiC": 60,
        "maxMidiC": 84,
        "supportsSustain": False,
    },
    "violin_triumph": {
        "id": "violin_triumph",
        "nameZh": "凯旋小提琴",
        "nameEn": "Triumph Violin",
        "archetype": "melody_15key_sustain",
        "keyCount": 15,
        "baseOctave": 4,
        "minMidiC": 60,
        "maxMidiC": 84,
        "supportsSustain": True,
    },
    "contrabass": {
        "id": "contrabass",
        "nameZh": "低音提琴",
        "nameEn": "Contrabass",
        "archetype": "melody_15key_nonsustain",
        "keyCount": 15,
        "baseOctave": 1,
        "minMidiC": 24,
        "maxMidiC": 48,
        "supportsSustain": False,
    },
    "cello": {
        "id": "cello",
        "nameZh": "大提琴",
        "nameEn": "Cello",
        "archetype": "melody_15key_sustain",
        "keyCount": 15,
        "baseOctave": 2,
        "minMidiC": 36,
        "maxMidiC": 60,
        "supportsSustain": True,
    },
    "harp": {
        "id": "harp",
        "nameZh": "竖琴",
        "nameEn": "Harp",
        "archetype": "melody_15key_nonsustain",
        "keyCount": 15,
        "baseOctave": 3,
        "minMidiC": 48,
        "maxMidiC": 72,
        "supportsSustain": False,
    },
    "drum_standard": {
        "id": "drum_standard",
        "nameZh": "常规手鼓",
        "nameEn": "Drum",
        "archetype": "unpitched_8key_percussion",
        "keyCount": 8,
        "baseOctave": 0,
        "minMidiC": 0,
        "maxMidiC": 0,
        "supportsSustain": False,
    },
}

_ASCII_ID_RE = re.compile(r"[^a-zA-Z0-9_-]+")
_VALID_SONG_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_WIN_RESERVED_DEVICES = frozenset(
    {
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    }
)


def _is_windows_reserved_device_name(name: str) -> bool:
    base = name.rstrip(" .").split(".", 1)[0].upper()
    return base in _WIN_RESERVED_DEVICES


def _fnv1a_64(data: bytes) -> int:
    h = 0xCBF29CE484222325
    for b in data:
        h ^= b
        h = (h * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF
    return h


def normalize_external_song_id(raw: str) -> Optional[str]:
    """
    Mirror of `crates/skyduet-platform/src/storage.rs::normalize_external_song_id`.
    Preserves valid non-reserved ASCII IDs (`[A-Za-z0-9_-]{1,128}`) verbatim; deterministically
    maps Chinese / non-ASCII / space-containing IDs via FNV-1a 64-bit hash to
    `song_<prefix>_<hash16>` (or `song_<hash16>`) so distinct songs never collide while
    sibling arrangements sharing the same Chinese `songId` group together.
    """
    trimmed = str(raw or "").strip()
    if not trimmed:
        return None
    if _VALID_SONG_ID_RE.match(trimmed) and not _is_windows_reserved_device_name(trimmed):
        return trimmed
    ascii_prefix: List[str] = []
    prev_sep = False
    for ch in trimmed:
        if ch.isascii() and ch.isalnum():
            ascii_prefix.append(ch.lower())
            prev_sep = False
        elif (ch in ("_", "-") or ch.isspace()) and ascii_prefix and not prev_sep:
            ascii_prefix.append("_")
            prev_sep = True
        if len(ascii_prefix) >= 24:
            break
    cleaned_prefix = "".join(ascii_prefix).strip("_-")
    digest = _fnv1a_64(trimmed.encode("utf-8"))
    if not cleaned_prefix:
        return f"song_{digest:016x}"
    return f"song_{cleaned_prefix}_{digest:016x}"


def atomic_replace_with_retry(
    src: Path,
    dst: Path,
    retries: int = 5,
    base_delay_sec: float = 0.02,
) -> None:
    """Atomically replace `dst` with `src`, retrying brief Windows transient `PermissionError` locks."""
    for attempt in range(max(1, retries)):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if attempt + 1 >= max(1, retries):
                raise
            time.sleep(base_delay_sec * (2 ** attempt))


def atomic_write_bytes(path: Path, data: bytes) -> Path:
    """Write bytes atomically via sibling `.tmp` file + `atomic_replace_with_retry`."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.parent / f".{target.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(tmp_path, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        atomic_replace_with_retry(tmp_path, target)
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise
    return target


def read_wav_pcm_mono_stdlib(wav_path: Path) -> Tuple[List[float], int]:
    """Read an 8/16/24-bit PCM WAV file into mono float [-1.0, 1.0] using pure Python stdlib."""
    with wave.open(str(wav_path), "rb") as wf:
        ch = wf.getnchannels()
        sw = wf.getsampwidth()
        sr = wf.getframerate()
        raw = wf.readframes(wf.getnframes())

    if sw == 2:
        arr = array.array("h")
        arr.frombytes(raw)
        if sys.byteorder == "big":
            arr.byteswap()
        scale = 1.0 / 32768.0
        if ch == 1:
            mono = [s * scale for s in arr]
        else:
            mono = [sum(arr[i : i + ch]) * (scale / ch) for i in range(0, len(arr), ch)]
    elif sw == 1:
        if ch == 1:
            mono = [(b - 128) / 128.0 for b in raw]
        else:
            mono = [
                sum(raw[i + c] - 128 for c in range(ch)) / (128.0 * ch)
                for i in range(0, len(raw), ch)
            ]
    elif sw == 3:
        stride = 3 * ch
        mono = []
        for i in range(0, len(raw) - stride + 1, stride):
            acc = 0.0
            for c in range(ch):
                b0, b1, b2 = raw[i + c * 3 : i + c * 3 + 3]
                val = b0 | (b1 << 8) | (b2 << 16)
                if val & 0x800000:
                    val -= 0x1000000
                acc += val / 8388608.0
            mono.append(acc / ch)
    else:
        raise ValueError(
            f"Unsupported PCM WAV sample width ({sw * 8}-bit); expected 8/16/24-bit PCM or install soundfile: {wav_path}"
        )
    return mono, int(sr)


def atomic_write_text(path: Path, text: str, encoding: str = "utf-8") -> Path:
    """Write UTF-8 text atomically via `.tmp` + `os.replace`."""
    return atomic_write_bytes(path, text.encode(encoding))


def atomic_write_json(path: Path, payload: Any, indent: int = 2) -> Path:
    """Write pretty UTF-8 JSON atomically via `.tmp` + `os.replace`."""
    serialized = json.dumps(payload, ensure_ascii=False, indent=indent) + "\n"
    return atomic_write_text(path, serialized, encoding="utf-8")


def sanitize_ascii_id(raw: str, default: str = "item") -> str:
    """Normalize an arbitrary label/filename into a safe lowercase ASCII identifier."""
    cleaned = _ASCII_ID_RE.sub("_", str(raw or "").strip()).strip("_-").lower()
    if not cleaned:
        return default
    return cleaned[:64]


def find_repo_instruments_json() -> Optional[Path]:
    """Locate repository `data/instruments.json` relative to this script."""
    script_dir = Path(__file__).resolve().parent
    for parent in [script_dir, *script_dir.parents]:
        cand = parent / "data" / "instruments.json"
        if cand.is_file():
            return cand
    return None


def load_instrument_catalog(
    instruments_path: Optional[Path] = None,
    inventory_path: Optional[Path] = None,
) -> Dict[str, Dict[str, Any]]:
    """Load built-in instrument profiles from `data/instruments.json` and merge any custom instruments from `inventory.json`."""
    catalog: Dict[str, Dict[str, Any]] = {}
    path = instruments_path or find_repo_instruments_json()
    if path and Path(path).is_file():
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        entries = data.get("instruments", []) if isinstance(data, dict) else data
        for item in entries:
            if isinstance(item, dict) and item.get("id"):
                catalog[str(item["id"])] = dict(item)
    if not catalog:
        catalog = {k: dict(v) for k, v in FALLBACK_INSTRUMENTS.items()}

    inv = load_inventory(inventory_path) if inventory_path else None
    if inv:
        for inst_id, item in inv["instrumentsById"].items():
            existing = catalog.get(inst_id, {})
            merged = dict(existing)
            for field in (
                "id",
                "name",
                "nameZh",
                "nameEn",
                "archetype",
                "keyCount",
                "baseOctave",
                "minMidiC",
                "maxMidiC",
                "customPitchesC",
                "supportsSustain",
                "isCustom",
                "sampled",
                "acousticProfile",
            ):
                if field in item and item[field] is not None:
                    merged[field] = item[field]
            merged.setdefault("id", inst_id)
            merged.setdefault("nameZh", item.get("name") or inst_id)
            merged.setdefault("nameEn", item.get("name") or inst_id)
            catalog[inst_id] = merged
    return catalog


def resolve_instrument(catalog: Dict[str, Dict[str, Any]], instrument_id: str) -> Dict[str, Any]:
    """Resolve an instrument profile by canonical ID or legacy alias."""
    canonical = LEGACY_INSTRUMENT_ALIASES.get(instrument_id, instrument_id)
    if canonical in catalog:
        return catalog[canonical]
    if canonical in FALLBACK_INSTRUMENTS:
        return FALLBACK_INSTRUMENTS[canonical]
    return {
        "id": canonical,
        "nameZh": canonical,
        "nameEn": canonical,
        "archetype": "melody_15key_nonsustain",
        "keyCount": 15,
        "baseOctave": 4,
        "minMidiC": 60,
        "maxMidiC": 84,
        "supportsSustain": False,
    }


def load_inventory(inventory_path: Optional[Path]) -> Optional[Dict[str, Any]]:
    """
    Parse `<data_dir>/inventory.json` exported by SkyDuet desktop client, returning:
      - `instrumentsById`: canonical_id -> full entry dict
      - `sampledIds`: set of sampled/owned canonical IDs
      - `availableIds`: set of all registered canonical IDs
      - `acousticProfiles`: canonical_id -> observational `acousticProfile` dict (if present)
      - `drumProfiles`: canonical_id -> `{instrumentId, padLabels, gmDrumMap: Dict[int, int]}`
    """
    if not inventory_path or not Path(inventory_path).is_file():
        return None
    raw = json.loads(Path(inventory_path).read_text(encoding="utf-8"))
    instruments_by_id: Dict[str, Dict[str, Any]] = {}
    sampled_ids: set[str] = set()
    available_ids: set[str] = set()
    acoustic_profiles: Dict[str, Dict[str, Any]] = {}
    drum_profiles: Dict[str, Dict[str, Any]] = {}

    if isinstance(raw, dict):
        items = raw.get("instruments") or raw.get("sampledInstruments") or raw.get("ownedInstruments") or []
    elif isinstance(raw, list):
        items = raw
    else:
        items = []

    for item in items:
        if isinstance(item, str):
            cid = LEGACY_INSTRUMENT_ALIASES.get(item, item)
            available_ids.add(cid)
            sampled_ids.add(cid)
            instruments_by_id[cid] = {"id": cid, "sampled": True}
        elif isinstance(item, dict) and item.get("id"):
            cid = LEGACY_INSTRUMENT_ALIASES.get(str(item["id"]), str(item["id"]))
            entry = dict(item)
            entry["id"] = cid
            instruments_by_id[cid] = entry
            available_ids.add(cid)
            sampled = entry.get("sampled")
            owned = entry.get("owned")
            if sampled is not False or owned is True:
                sampled_ids.add(cid)
            ac = entry.get("acousticProfile")
            if isinstance(ac, dict):
                acoustic_profiles[cid] = ac

    if isinstance(raw, dict) and isinstance(raw.get("drumProfiles"), dict):
        for raw_id, prof in raw["drumProfiles"].items():
            if not isinstance(prof, dict):
                continue
            cid = LEGACY_INSTRUMENT_ALIASES.get(str(raw_id).strip(), str(raw_id).strip())
            if not cid:
                continue
            raw_map = prof.get("gmDrumMap")
            parsed_map: Dict[int, int] = {}
            if isinstance(raw_map, dict):
                for gm_k, pad_v in raw_map.items():
                    try:
                        gm_i = int(gm_k)
                        pad_i = max(0, min(7, int(pad_v)))
                        parsed_map[gm_i] = pad_i
                    except (TypeError, ValueError):
                        continue
            drum_profiles[cid] = {
                "instrumentId": cid,
                "padLabels": list(prof.get("padLabels") or []),
                "gmDrumMap": parsed_map,
            }

    return {
        "schemaVersion": raw.get("schemaVersion") if isinstance(raw, dict) else None,
        "instrumentsById": instruments_by_id,
        "sampledIds": sampled_ids,
        "availableIds": available_ids,
        "acousticProfiles": acoustic_profiles,
        "drumProfiles": drum_profiles,
    }


def load_inventory_ids(inventory_path: Optional[Path]) -> Optional[set[str]]:
    """Read owned/sampled instrument IDs from `inventory.json` if provided."""
    inv = load_inventory(inventory_path)
    if inv is None:
        return None
    return set(inv["sampledIds"])


def key_index_to_midi(key_index: int, min_midi_c: int, target_key: int) -> int:
    """Convert a 15-key Sky index (0..14) to actual MIDI note number in `target_key`."""
    clamped = max(0, min(14, int(key_index)))
    return int(min_midi_c) + (int(target_key) % 12) + MAJOR_SCALE_OFFSETS_15[clamped]


def choose_best_octave_shift(midis: List[int], min_midi: int, max_midi: int) -> int:
    """Mirror of `crates/skyduet-core/src/mapper.rs::choose_best_octave_shift`."""
    best_shift = 0
    best_in_range = -1
    best_center_dist = float("inf")
    center = (min_midi + max_midi) / 2.0

    for shift in range(-3, 4):
        in_range = 0
        dist_sum = 0.0
        for m in midis:
            s = m + shift * 12
            if min_midi <= s <= max_midi:
                in_range += 1
            dist_sum += abs(s - center)
        avg_dist = dist_sum / len(midis) if midis else 0.0
        if in_range > best_in_range or (in_range == best_in_range and avg_dist < best_center_dist):
            best_in_range = in_range
            best_center_dist = avg_dist
            best_shift = shift
    return best_shift


def map_midi_to_15key(
    midi: int,
    min_midi_c: int,
    max_midi_c: int,
    target_key: int,
    octave_shift: int = 0,
) -> Tuple[int, bool, bool]:
    """Map a MIDI pitch to `(key_index, was_folded, was_accidental)` using SkyDuet rules."""
    key_offset = int(target_key) % 12
    base_min = min(min_midi_c, max_midi_c) + key_offset
    base_max = max(min_midi_c, max_midi_c) + key_offset
    shifted = int(midi) + int(octave_shift) * 12

    was_folded = False
    while shifted < base_min:
        shifted += 12
        was_folded = True
    while shifted > base_max:
        shifted -= 12
        was_folded = True
    shifted = max(base_min, min(base_max, shifted))

    rel = shifted - base_min
    if rel in MAJOR_SCALE_OFFSETS_15:
        return MAJOR_SCALE_OFFSETS_15.index(rel), was_folded, False

    best_idx = 0
    best_diff = 999
    for idx, off in enumerate(MAJOR_SCALE_OFFSETS_15):
        diff = abs(off - rel)
        if diff < best_diff:
            best_diff = diff
            best_idx = idx
    return best_idx, was_folded, True


def is_skyduet_project_dict(raw: Dict[str, Any]) -> bool:
    """Detect whether a loaded JSON dict is a `.skyduet` project rather than intermediate arranger JSON."""
    return isinstance(raw, dict) and "schemaVersion" in raw and "meta" in raw and "tracks" in raw


def _opt_int(mapping: Dict[str, Any], keys: Tuple[str, ...], default: int) -> int:
    for k in keys:
        if k in mapping and mapping[k] is not None:
            return int(mapping[k])
    return default


def _parse_clip_range(raw_clip: Any) -> Optional[Dict[str, int]]:
    if not isinstance(raw_clip, dict):
        return None
    start = raw_clip.get("startMs", raw_clip.get("start_ms"))
    end = raw_clip.get("endMs", raw_clip.get("end_ms"))
    if start is None or end is None:
        return None
    return {"startMs": max(0, int(start)), "endMs": max(0, int(end))}


def _resolve_scene_mode(
    explicit_scene_mode: Optional[str],
    legacy_play_mode: Optional[str],
    track_count: int,
    max_limit_ms: int,
) -> str:
    if explicit_scene_mode is not None:
        cleaned = str(explicit_scene_mode).strip().lower()
        if cleaned:
            return cleaned
    if legacy_play_mode is not None:
        lm = str(legacy_play_mode).strip().lower()
        if lm == "solo":
            return "full_song"
        if lm == "duet":
            if max_limit_ms == DEFAULT_MAX_LIMIT_MS:
                return "shared_memory"
            if max_limit_ms == HARMONY_HALL_MAX_LIMIT_MS:
                return "harmony_hall"
            return "custom"
    if track_count > 1:
        if max_limit_ms == DEFAULT_MAX_LIMIT_MS:
            return "shared_memory"
        if max_limit_ms == HARMONY_HALL_MAX_LIMIT_MS:
            return "harmony_hall"
        return "custom"
    return "full_song"


def normalize_score_input(
    raw: Dict[str, Any],
    catalog: Dict[str, Dict[str, Any]],
    inventory: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Normalize a `.skyduet` (v1.0/v1.1/v1.2) project or intermediate arranger JSON into a unified v1.2 structure."""
    if not isinstance(raw, dict):
        raise ValueError("Score root must be a JSON object")

    is_skyduet = is_skyduet_project_dict(raw)
    extra_root_fields: Dict[str, Any] = {}
    extra_meta_fields: Dict[str, Any] = {}
    extra_tuning_fields: Dict[str, Any] = {}
    extra_duet_clip_fields: Dict[str, Any] = {}

    raw_tracks = raw.get("tracks")
    if not isinstance(raw_tracks, list):
        raise ValueError("Score JSON must contain a `tracks` list")
    track_count = sum(1 for tr in raw_tracks if isinstance(tr, dict))

    had_legacy_play_mode = "playMode" in raw or "play_mode" in raw
    legacy_play_mode = raw.get("playMode", raw.get("play_mode"))

    if is_skyduet:
        meta = raw.get("meta") if isinstance(raw.get("meta"), dict) else {}
        tuning = raw.get("tuning") if isinstance(raw.get("tuning"), dict) else {}
        duet_clip = raw.get("duetClip") if isinstance(raw.get("duetClip"), dict) else {}
        title = str(meta.get("title") or "Untitled")
        bpm = float(meta.get("bpm") if meta.get("bpm") is not None else 90.0)
        target_key = _opt_int(tuning, ("targetKey",), 0) % 12
        accidental_policy = str(tuning.get("accidentalPolicy") or "nearest_diatonic")
        source_type = str(meta.get("sourceType") or "midi")
        song_id = meta.get("songId", raw.get("songId"))
        song_title = meta.get("songTitle")
        artist = meta.get("artist")
        arrangement_label = meta.get("arrangementLabel")
        max_limit_ms = _opt_int(duet_clip, ("maxLimitMs",), DEFAULT_MAX_LIMIT_MS)
        lead_buffer_ms = _opt_int(duet_clip, ("leadBufferMs",), DEFAULT_LEAD_BUFFER_MS)
        tail_buffer_ms = _opt_int(duet_clip, ("tailBufferMs",), DEFAULT_TAIL_BUFFER_MS)
        clip_start_ms = _opt_int(duet_clip, ("startMs",), 0)
        clip_end_ms = _opt_int(duet_clip, ("endMs",), 0)
        explicit_scene_mode = duet_clip.get("sceneMode")
        shared_memory_clip = _parse_clip_range(duet_clip.get("sharedMemoryClip"))
        harmony_hall_clip = _parse_clip_range(
            duet_clip.get("harmonyHallClip") or raw.get("highlightClip")
        )

        known_root = {
            "schemaVersion",
            "meta",
            "playMode",
            "tuning",
            "duetClip",
            "tracks",
            "highlightClip",
            "songId",
        }
        known_meta = {
            "title",
            "sourceType",
            "bpm",
            "durationMs",
            "songId",
            "songTitle",
            "artist",
            "arrangementLabel",
        }
        known_tuning = {"targetKey", "accidentalPolicy"}
        known_clip = {
            "maxLimitMs",
            "leadBufferMs",
            "tailBufferMs",
            "startMs",
            "endMs",
            "sceneMode",
            "sharedMemoryClip",
            "harmonyHallClip",
        }
        extra_root_fields = {k: v for k, v in raw.items() if k not in known_root}
        extra_meta_fields = {k: v for k, v in meta.items() if k not in known_meta}
        extra_tuning_fields = {k: v for k, v in tuning.items() if k not in known_tuning}
        extra_duet_clip_fields = {k: v for k, v in duet_clip.items() if k not in known_clip}
    else:
        title = str(raw.get("title") or "Untitled")
        bpm = float(raw.get("bpm") if raw.get("bpm") is not None else 90.0)
        target_key = _opt_int(raw, ("targetKey", "target_key"), 0) % 12
        accidental_policy = str(raw.get("accidentalPolicy", "nearest_diatonic"))
        source_type = str(raw.get("sourceType", raw.get("source_type", "midi")))
        song_id = raw.get("songId", raw.get("song_id"))
        song_title = raw.get("songTitle", raw.get("song_title"))
        artist = raw.get("artist")
        arrangement_label = raw.get("arrangementLabel", raw.get("arrangement_label"))
        max_limit_ms = _opt_int(raw, ("maxLimitMs", "max_limit_ms"), DEFAULT_MAX_LIMIT_MS)
        lead_buffer_ms = _opt_int(raw, ("leadBufferMs", "lead_buffer_ms"), DEFAULT_LEAD_BUFFER_MS)
        tail_buffer_ms = _opt_int(raw, ("tailBufferMs", "tail_buffer_ms"), DEFAULT_TAIL_BUFFER_MS)
        clip_start_ms = _opt_int(raw, ("startMs", "start_ms"), 0)
        clip_end_ms = _opt_int(raw, ("endMs", "end_ms"), 0)
        explicit_scene_mode = raw.get("sceneMode", raw.get("scene_mode"))
        shared_memory_clip = _parse_clip_range(
            raw.get("sharedMemoryClip", raw.get("shared_memory_clip"))
        )
        harmony_hall_clip = _parse_clip_range(
            raw.get("harmonyHallClip", raw.get("harmony_hall_clip"))
            or raw.get("highlightClip")
        )

    scene_mode = _resolve_scene_mode(
        explicit_scene_mode, legacy_play_mode, track_count, max_limit_ms
    )

    inv_drum_profiles = (inventory or {}).get("drumProfiles") or {}

    norm_tracks: List[Dict[str, Any]] = []
    for idx, tr in enumerate(raw_tracks):
        if not isinstance(tr, dict):
            continue
        mapping = tr.get("mapping") if isinstance(tr.get("mapping"), dict) else {}
        inst_id = str(
            mapping.get("targetInstrumentId")
            or tr.get("instrumentId")
            or tr.get("instrument_id")
            or "piano_standard"
        )
        profile = resolve_instrument(catalog, inst_id)
        archetype = str(profile.get("archetype") or "melody_15key_nonsustain")
        is_drum = archetype == "unpitched_8key_percussion" or str(tr.get("sourceKind") or "") == "gm_percussion"
        is_pitched_8 = archetype == "pitched_8key"
        supports_sustain = bool(profile.get("supportsSustain", False))
        min_midi_c = int(profile.get("minMidiC", 60))
        max_midi_c = int(profile.get("maxMidiC", 84))

        default_mode = "gm_drum_8key" if is_drum else ("pitched_8key" if is_pitched_8 else "melody_15key")
        mode = str(mapping.get("mode") or tr.get("mode") or default_mode)
        source_kind = str(tr.get("sourceKind") or ("gm_percussion" if is_drum else "pitched"))
        role = str(tr.get("role") or ("percussion" if is_drum else "melody"))
        octave_shift = int(mapping.get("octaveShift", tr.get("octaveShift", 0)))
        lock_octave_shift = bool(
            mapping.get("lockOctaveShift", tr.get("lockOctaveShift", tr.get("lock_octave_shift", False)))
        )
        apply_legato = bool(tr.get("applyLegato", tr.get("apply_legato", False)))
        muted = bool(tr.get("muted", False))
        is_anchor = bool(tr.get("isAnchorTrack", tr.get("is_anchor_track", idx == 0)))
        record_order = int(tr.get("recordOrder", tr.get("record_order", idx + 1)))
        drum_map_raw = mapping.get("drumMap") or tr.get("drumMap")
        drum_map: Optional[Dict[int, int]] = None
        if isinstance(drum_map_raw, dict):
            drum_map = {int(k): int(v) for k, v in drum_map_raw.items()}
        elif is_drum and profile["id"] in inv_drum_profiles:
            inv_dmap = inv_drum_profiles[profile["id"]].get("gmDrumMap")
            if isinstance(inv_dmap, dict) and inv_dmap:
                drum_map = {int(k): int(v) for k, v in inv_dmap.items()}
        drum_simplify = mapping.get("drumSimplifyLevel") or tr.get("drumSimplifyLevel")
        gain = tr.get("gain")

        raw_notes = tr.get("sourceNotes") if "sourceNotes" in tr else tr.get("events", [])
        if not isinstance(raw_notes, list):
            raw_notes = []

        # If `.skyduet` pitched track has octaveShift == 0 and isn't locked, mirror mapper octave choice
        raw_midis = [
            int(n["midi"])
            for n in raw_notes
            if isinstance(n, dict) and n.get("midi") is not None and not is_drum
        ]
        effective_shift = octave_shift
        if is_skyduet and not is_drum and not is_pitched_8 and octave_shift == 0 and not lock_octave_shift and raw_midis:
            key_offset = target_key % 12
            effective_shift = choose_best_octave_shift(
                raw_midis,
                min(min_midi_c, max_midi_c) + key_offset,
                max(min_midi_c, max_midi_c) + key_offset,
            )

        custom_pitches_c = profile.get("customPitchesC") or [50, 57, 60, 62, 65, 67, 69, 72]
        shifted_custom = [int(p) + (target_key % 12) for p in custom_pitches_c]

        events: List[Dict[str, Any]] = []
        for n in raw_notes:
            if not isinstance(n, dict):
                continue
            if "timeSec" in n or "time_sec" in n:
                t_sec = float(n.get("timeSec", n.get("time_sec", 0.0)))
            else:
                t_sec = float(n.get("timeMs", n.get("time_ms", 0))) / 1000.0

            if "durationSec" in n or "duration_sec" in n:
                dur_sec = float(n.get("durationSec", n.get("duration_sec", 0.25)))
            else:
                dur_sec = float(n.get("durationMs", n.get("duration_ms", 250))) / 1000.0

            vel = int(n.get("velocity", 100))
            ev_role = str(n.get("role") or role)
            section = str(n.get("section") or n.get("tag") or "")
            arc_id = n.get("arcId", n.get("arc_id"))

            if is_drum:
                key_idx = n.get("keyIndex", n.get("key_index"))
                gm_drum = n.get("gmDrum", n.get("gm_drum"))
                if key_idx is None and gm_drum is not None:
                    dmap = drum_map or CALIBRATED_GM_TO_DRUM_KEY
                    key_idx = dmap.get(int(gm_drum), 0)
                if gm_drum is None and key_idx is not None:
                    if drum_map:
                        rev = {int(v): int(k) for k, v in drum_map.items()}
                        gm_drum = rev.get(int(key_idx), CALIBRATED_DRUM_KEY_TO_GM.get(int(key_idx), 36))
                    else:
                        gm_drum = CALIBRATED_DRUM_KEY_TO_GM.get(int(key_idx), 36)
                if key_idx is None:
                    continue
                events.append(
                    {
                        "time_sec": round(max(0.0, t_sec), 5),
                        "duration_sec": round(max(0.03, dur_sec), 5),
                        "key_index": int(key_idx),
                        "gm_drum": int(gm_drum if gm_drum is not None else 36),
                        "midi": None,
                        "velocity": vel,
                        "role": ev_role,
                        "section": section,
                        "arc_id": arc_id,
                        "was_folded": False,
                        "was_accidental": False,
                    }
                )
            else:
                key_idx = n.get("keyIndex", n.get("key_index"))
                midi_val = n.get("midi")
                was_folded = False
                was_accidental = False
                if key_idx is not None and midi_val is None:
                    k_int = int(key_idx)
                    if is_pitched_8:
                        midi_val = shifted_custom[max(0, min(len(shifted_custom) - 1, k_int))]
                    else:
                        midi_val = key_index_to_midi(k_int, min_midi_c, target_key)
                elif midi_val is not None:
                    m_int = int(midi_val)
                    if key_idx is None:
                        if is_pitched_8:
                            min_p, max_p = min(shifted_custom), max(shifted_custom)
                            p = m_int
                            while p < min_p:
                                p += 12
                                was_folded = True
                            while p > max_p:
                                p -= 12
                                was_folded = True
                            best_i = min(range(len(shifted_custom)), key=lambda i: abs(shifted_custom[i] - p))
                            key_idx = best_i
                            was_accidental = shifted_custom[best_i] != p
                        else:
                            key_idx, was_folded, was_accidental = map_midi_to_15key(
                                m_int, min_midi_c, max_midi_c, target_key, effective_shift
                            )
                else:
                    continue

                # Effective real-engine sounding MIDI from final mapped key (accounts for octaveShift & folding)
                k_clamped = max(0, int(key_idx))
                if is_pitched_8:
                    sounding_midi = shifted_custom[min(k_clamped, len(shifted_custom) - 1)]
                else:
                    sounding_midi = key_index_to_midi(k_clamped, min_midi_c, target_key)
                events.append(
                    {
                        "time_sec": round(max(0.0, t_sec), 5),
                        "duration_sec": round(max(0.03, dur_sec), 5),
                        "key_index": int(key_idx),
                        "midi": int(midi_val),
                        "sounding_midi": int(sounding_midi),
                        "gm_drum": None,
                        "velocity": vel,
                        "role": ev_role,
                        "section": section,
                        "arc_id": arc_id,
                        "was_folded": was_folded,
                        "was_accidental": was_accidental,
                    }
                )

        known_track_keys = {
            "id", "name", "sourceKind", "role", "recordOrder", "record_order",
            "isAnchorTrack", "is_anchor_track", "muted", "mapping", "sourceNotes",
            "events", "instrumentId", "instrument_id", "mode", "octaveShift",
            "lockOctaveShift", "lock_octave_shift", "applyLegato", "apply_legato",
            "drumMap", "drumSimplifyLevel", "gain",
        }
        known_mapping_keys = {
            "mode", "targetInstrumentId", "octaveShift", "lockOctaveShift",
            "drumSimplifyLevel", "drumMap",
        }
        extra_track_fields = {k: v for k, v in tr.items() if k not in known_track_keys} if is_skyduet else {}
        extra_mapping_fields = (
            {k: v for k, v in mapping.items() if k not in known_mapping_keys} if is_skyduet else {}
        )

        events.sort(key=lambda e: (e["time_sec"], e["key_index"]))
        norm_tracks.append(
            {
                "id": sanitize_ascii_id(str(tr.get("id") or f"track_{idx + 1}"), default=f"track_{idx + 1}"),
                "raw_id": str(tr.get("id") or f"track_{idx + 1}"),
                "name": str(tr.get("name") or f"Track {idx + 1}"),
                "instrument_id": str(profile["id"]),
                "raw_instrument_id": inst_id,
                "profile": profile,
                "is_drum": is_drum,
                "is_pitched_8": is_pitched_8,
                "supports_sustain": supports_sustain,
                "source_kind": source_kind,
                "mode": mode,
                "role": role,
                "record_order": record_order,
                "is_anchor_track": is_anchor,
                "muted": muted,
                "octave_shift": octave_shift,
                "lock_octave_shift": lock_octave_shift,
                "apply_legato": apply_legato,
                "drum_map": drum_map,
                "drum_simplify_level": drum_simplify,
                "gain": float(gain) if gain is not None else None,
                "extra_track_fields": extra_track_fields,
                "extra_mapping_fields": extra_mapping_fields,
                "events": events,
            }
        )

    return {
        "is_skyduet_input": is_skyduet,
        "schema_version": str(raw.get("schemaVersion") or SCHEMA_VERSION),
        "title": title,
        "song_id": str(song_id).strip() if song_id is not None and str(song_id).strip() else None,
        "song_title": str(song_title).strip() if song_title is not None and str(song_title).strip() else None,
        "artist": str(artist).strip() if artist is not None and str(artist).strip() else None,
        "arrangement_label": (
            str(arrangement_label).strip()
            if arrangement_label is not None and str(arrangement_label).strip()
            else None
        ),
        "bpm": bpm,
        "target_key": target_key,
        "accidental_policy": accidental_policy,
        "had_legacy_play_mode": had_legacy_play_mode,
        "legacy_play_mode": str(legacy_play_mode) if legacy_play_mode is not None else None,
        "scene_mode": scene_mode,
        "shared_memory_clip": shared_memory_clip,
        "harmony_hall_clip": harmony_hall_clip,
        "source_type": source_type,
        "max_limit_ms": max_limit_ms,
        "lead_buffer_ms": lead_buffer_ms,
        "tail_buffer_ms": tail_buffer_ms,
        "clip_start_ms": clip_start_ms,
        "clip_end_ms": clip_end_ms,
        "extra_root_fields": extra_root_fields,
        "extra_meta_fields": extra_meta_fields,
        "extra_tuning_fields": extra_tuning_fields,
        "extra_duet_clip_fields": extra_duet_clip_fields,
        "tracks": norm_tracks,
    }
