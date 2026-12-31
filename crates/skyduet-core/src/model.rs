use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const SCHEMA_VERSION: &str = "1.2";

pub const SUPPORTED_SCHEMA_VERSIONS: [&str; 3] = ["1.0", "1.1", "1.2"];

pub const SHARED_MEMORY_LIMIT_MS: u64 = 120_000;
pub const HARMONY_HALL_LIMIT_MS: u64 = 60_000;
pub const CUSTOM_SHORT_LIMIT_MS: u64 = 30_000;
pub const DEFAULT_LEAD_BUFFER_MS: u64 = 2_000;
pub const DEFAULT_TAIL_BUFFER_MS: u64 = 3_000;
pub const MIN_EFFECTIVE_CLIP_WINDOW_MS: u64 = 10_000;
pub const SHARED_MEMORY_MAX_ACTIVE_TRACKS: usize = 3;

pub const MAJOR_SCALE_OFFSETS_15: [u8; 15] = [0, 2, 4, 5, 7, 9, 11, 12, 14, 16, 17, 19, 21, 23, 24];

pub const MAJOR_PITCH_CLASSES: [u8; 7] = [0, 2, 4, 5, 7, 9, 11];

pub const KEY_NAMES: [&str; 12] = [
    "C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B",
];

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SkyDuetProject {
    pub schema_version: String,
    pub meta: ProjectMeta,
    pub tuning: TuningConfig,
    pub duet_clip: DuetClip,
    pub tracks: Vec<Track>,
}

/// Edge read-time migration DTO for `SkyDuetProject`: accepts legacy v1.0/v1.1 `"playMode"`
/// during deserialization only, translates it once into `duet_clip.scene_mode`, and discards
/// `"playMode"` so the core model and newly written v1.2 JSON remain completely free of it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSkyDuetProject {
    schema_version: String,
    meta: ProjectMeta,
    #[serde(default)]
    play_mode: Option<String>,
    tuning: TuningConfig,
    duet_clip: DuetClip,
    tracks: Vec<Track>,
}

impl<'de> Deserialize<'de> for SkyDuetProject {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let mut raw = RawSkyDuetProject::deserialize(deserializer)?;
        if raw.duet_clip.scene_mode.is_none() {
            let legacy_mode = raw
                .play_mode
                .as_deref()
                .map(|s| s.trim().to_ascii_lowercase());
            raw.duet_clip.scene_mode = Some(match legacy_mode.as_deref() {
                Some("solo") => ClipSceneMode::FullSong,
                Some("duet") => ClipSceneMode::Custom,
                _ => raw.duet_clip.effective_scene_mode(raw.tracks.len()),
            });
        }
        Ok(Self {
            schema_version: raw.schema_version,
            meta: raw.meta,
            tuning: raw.tuning,
            duet_clip: raw.duet_clip,
            tracks: raw.tracks,
        })
    }
}

impl SkyDuetProject {
    /// Resolves the authoritative clip scene mode for this project.
    pub fn effective_scene_mode(&self) -> ClipSceneMode {
        self.duet_clip.effective_scene_mode(self.tracks.len())
    }

    /// Counts non-muted tracks that participate in playback/recording.
    pub fn active_track_count(&self) -> usize {
        self.tracks.iter().filter(|t| !t.muted).count()
    }

    /// Extracts up to 3 distinct instrument IDs from unmuted tracks (preserving track order)
    /// for rendering arrangement instrumentation badges in the song-aggregated library.
    pub fn primary_instruments(&self) -> Vec<String> {
        let mut result = Vec::new();
        for track in self.tracks.iter().filter(|t| !t.muted) {
            let inst_id = track.mapping.target_instrument_id.trim();
            if inst_id.is_empty() {
                continue;
            }
            if !result.iter().any(|existing: &String| existing == inst_id) {
                result.push(inst_id.to_string());
                if result.len() >= SHARED_MEMORY_MAX_ACTIVE_TRACKS {
                    break;
                }
            }
        }
        result
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMeta {
    pub title: String,
    pub source_type: String,
    pub bpm: f64,
    pub duration_ms: u64,
    /// Optional song-aggregation fields (Schema v1.2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub song_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub song_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arrangement_label: Option<String>,
}

impl ProjectMeta {
    /// Returns the song's display title (`song_title` if non-empty, otherwise falling back to `title`).
    pub fn effective_song_title(&self) -> &str {
        self.song_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(self.title.as_str())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TuningConfig {
    /// 0..=11 corresponding to C..=B
    pub target_key: u8,
    pub accidental_policy: AccidentalPolicy,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AccidentalPolicy {
    NearestDiatonic,
    Skip,
    HighlightOnly,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ClipSceneMode {
    FullSong,
    SharedMemory,
    HarmonyHall,
    Custom,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClipRange {
    pub start_ms: u64,
    pub end_ms: u64,
}

/// Computes a clamped clip range that preserves a full `effective_window_ms` (at least
/// `MIN_EFFECTIVE_CLIP_WINDOW_MS`) whenever the song is longer than the window; if
/// `preferred_start_ms` is near the song tail, shifts `start_ms` backward automatically so the
/// playable window stays full.
pub fn fit_clip_range_for_window(
    preferred_start_ms: u64,
    duration_ms: u64,
    effective_window_ms: u64,
) -> ClipRange {
    let safe_win = effective_window_ms.max(MIN_EFFECTIVE_CLIP_WINDOW_MS);
    if duration_ms <= safe_win {
        return ClipRange {
            start_ms: 0,
            end_ms: duration_ms,
        };
    }
    let max_start = duration_ms.saturating_sub(safe_win);
    let start_ms = preferred_start_ms.min(max_start);
    let end_ms = start_ms.saturating_add(safe_win).min(duration_ms);
    ClipRange { start_ms, end_ms }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DuetClip {
    pub max_limit_ms: u64,
    pub lead_buffer_ms: u64,
    pub tail_buffer_ms: u64,
    pub start_ms: u64,
    pub end_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scene_mode: Option<ClipSceneMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_memory_clip: Option<ClipRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harmony_hall_clip: Option<ClipRange>,
}

impl DuetClip {
    /// Default clip for Shared Memory (120s total, 115s effective window).
    pub fn default_for_duration(duration_ms: u64) -> Self {
        let max_limit_ms: u64 = SHARED_MEMORY_LIMIT_MS;
        let lead_buffer_ms: u64 = DEFAULT_LEAD_BUFFER_MS;
        let tail_buffer_ms: u64 = DEFAULT_TAIL_BUFFER_MS;
        let active_window = max_limit_ms.saturating_sub(lead_buffer_ms + tail_buffer_ms);
        let end_ms = duration_ms.min(active_window);
        Self {
            max_limit_ms,
            lead_buffer_ms,
            tail_buffer_ms,
            start_ms: 0,
            end_ms,
            scene_mode: Some(ClipSceneMode::SharedMemory),
            shared_memory_clip: None,
            harmony_hall_clip: None,
        }
    }

    /// Default clip for single-track / unclipped Full Song playback.
    pub fn full_song_for_duration(duration_ms: u64) -> Self {
        Self {
            max_limit_ms: SHARED_MEMORY_LIMIT_MS,
            lead_buffer_ms: DEFAULT_LEAD_BUFFER_MS,
            tail_buffer_ms: DEFAULT_TAIL_BUFFER_MS,
            start_ms: 0,
            end_ms: duration_ms,
            scene_mode: Some(ClipSceneMode::FullSong),
            shared_memory_clip: None,
            harmony_hall_clip: None,
        }
    }

    /// Default clip by imported track count: multi-track defaults to `SharedMemory` (120s),
    /// single-track defaults to `FullSong` (unclipped).
    pub fn default_for_track_count(duration_ms: u64, track_count: usize) -> Self {
        if track_count > 1 {
            Self::default_for_duration(duration_ms)
        } else {
            Self::full_song_for_duration(duration_ms)
        }
    }

    pub fn effective_scene_mode(&self, track_count: usize) -> ClipSceneMode {
        if let Some(mode) = self.scene_mode {
            return mode;
        }
        if track_count > 1 {
            if self.max_limit_ms == SHARED_MEMORY_LIMIT_MS {
                ClipSceneMode::SharedMemory
            } else {
                ClipSceneMode::Custom
            }
        } else {
            ClipSceneMode::FullSong
        }
    }

    pub fn effective_window_ms(&self) -> u64 {
        self.max_limit_ms
            .saturating_sub(self.lead_buffer_ms.saturating_add(self.tail_buffer_ms))
    }

    pub fn effective_window_for_limit(&self, limit_ms: u64) -> u64 {
        limit_ms.saturating_sub(self.lead_buffer_ms.saturating_add(self.tail_buffer_ms))
    }

    /// Persists the active `(start_ms, end_ms)` into the corresponding scene slot (`SharedMemory` or `HarmonyHall`).
    pub fn save_active_range_to_slot(&mut self, mode: ClipSceneMode) {
        let range = ClipRange {
            start_ms: self.start_ms,
            end_ms: self.end_ms,
        };
        match mode {
            ClipSceneMode::SharedMemory => self.shared_memory_clip = Some(range),
            ClipSceneMode::HarmonyHall => self.harmony_hall_clip = Some(range),
            ClipSceneMode::FullSong | ClipSceneMode::Custom => {}
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub name: String,
    pub source_kind: SourceKind,
    pub role: TrackRole,
    pub record_order: u32,
    pub is_anchor_track: bool,
    pub muted: bool,
    pub mapping: TrackMapping,
    pub source_notes: Vec<SourceNote>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    Pitched,
    GmPercussion,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TrackRole {
    Melody,
    Harmony,
    Bass,
    Percussion,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SourceNote {
    pub time_ms: u64,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub midi: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gm_drum: Option<u8>,
    pub velocity: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackMapping {
    pub mode: MappingMode,
    pub target_instrument_id: String,
    #[serde(default)]
    pub octave_shift: i8,
    #[serde(default)]
    pub lock_octave_shift: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drum_simplify_level: Option<DrumSimplifyLevel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drum_map: Option<BTreeMap<u8, u8>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub melody_to_drum_strategy: Option<MelodyToDrumStrategy>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum MappingMode {
    #[serde(rename = "melody_15key")]
    Melody15Key,
    #[serde(rename = "pitched_8key")]
    Pitched8Key,
    #[serde(rename = "gm_drum_8key")]
    GmDrum8Key,
    #[serde(rename = "melody_to_drum_8key")]
    MelodyToDrum8Key,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DrumSimplifyLevel {
    Full,
    Medium,
    Backbone,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MelodyToDrumStrategy {
    PitchBuckets,
    BeatAccent,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MappedEvent {
    pub time_ms: u64,
    pub duration_ms: u64,
    pub key_index: u8,
    pub source_midi: Option<u8>,
    pub was_folded: bool,
    pub was_accidental: bool,
    pub velocity: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackMappingReport {
    pub track_id: String,
    pub track_name: String,
    pub instrument_id: String,
    pub mode: MappingMode,
    pub total_source_notes: usize,
    pub mapped_notes: usize,
    pub accidental_count: usize,
    pub folded_count: usize,
    pub fold_ratio: f64,
    pub chosen_octave_shift: i8,
    pub first_note_ms: Option<u64>,
    pub events: Vec<MappedEvent>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum InstrumentArchetype {
    #[serde(rename = "melody_15key_nonsustain")]
    Melody15KeyNonsustain,
    #[serde(rename = "melody_15key_sustain")]
    Melody15KeySustain,
    #[serde(rename = "unpitched_8key_percussion")]
    Unpitched8KeyPercussion,
    #[serde(rename = "pitched_8key")]
    Pitched8Key,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstrumentProfile {
    pub id: String,
    pub name_zh: String,
    pub name_en: String,
    pub archetype: InstrumentArchetype,
    pub key_count: u8,
    pub base_octave: u8,
    pub min_midi_c: u8,
    pub max_midi_c: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_pitches_c: Option<Vec<u8>>,
    pub supports_sustain: bool,
    pub recommended_roles: Vec<String>,
    pub synth_timbre: String,
    pub verified_on_steam: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_asset: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HighlightCandidate {
    pub rank: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    pub total_score: f64,
    pub density_score: f64,
    pub chorus_score: f64,
    pub richness_score: f64,
    pub boundary_score: f64,
    pub reason: String,
}
