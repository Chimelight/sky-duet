use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const SCHEMA_VERSION: &str = "1.1";

pub const MAJOR_SCALE_OFFSETS_15: [u8; 15] = [0, 2, 4, 5, 7, 9, 11, 12, 14, 16, 17, 19, 21, 23, 24];

pub const MAJOR_PITCH_CLASSES: [u8; 7] = [0, 2, 4, 5, 7, 9, 11];

pub const KEY_NAMES: [&str; 12] = [
    "C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SkyDuetProject {
    pub schema_version: String,
    pub meta: ProjectMeta,
    pub play_mode: PlayMode,
    pub tuning: TuningConfig,
    pub duet_clip: DuetClip,
    pub tracks: Vec<Track>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMeta {
    pub title: String,
    pub source_type: String,
    pub bpm: f64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PlayMode {
    Solo,
    Duet,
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DuetClip {
    pub max_limit_ms: u64,
    pub lead_buffer_ms: u64,
    pub tail_buffer_ms: u64,
    pub start_ms: u64,
    pub end_ms: u64,
}

impl DuetClip {
    pub fn default_for_duration(duration_ms: u64) -> Self {
        let max_limit_ms: u64 = 60_000;
        let lead_buffer_ms: u64 = 2_000;
        let tail_buffer_ms: u64 = 3_000;
        let active_window = max_limit_ms.saturating_sub(lead_buffer_ms + tail_buffer_ms);
        let end_ms = duration_ms.min(active_window);
        Self {
            max_limit_ms,
            lead_buffer_ms,
            tail_buffer_ms,
            start_ms: 0,
            end_ms,
        }
    }

    pub fn effective_window_ms(&self) -> u64 {
        self.max_limit_ms
            .saturating_sub(self.lead_buffer_ms + self.tail_buffer_ms)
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
