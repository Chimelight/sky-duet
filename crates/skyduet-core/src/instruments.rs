use crate::model::InstrumentProfile;
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use thiserror::Error;

const EMBEDDED_INSTRUMENTS_JSON: &str = include_str!("../../../data/instruments.json");

#[derive(Debug, Error)]
pub enum RegistryError {
    #[error("failed to parse instruments JSON: {0}")]
    ParseError(#[from] serde_json::Error),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstrumentsFile {
    instruments: Vec<InstrumentProfile>,
}

#[derive(Debug, Clone)]
pub struct InstrumentRegistry {
    by_id: HashMap<String, InstrumentProfile>,
    ordered_ids: Vec<String>,
    builtin_ids: HashSet<String>,
}

impl InstrumentRegistry {
    pub fn load_embedded() -> Result<Self, RegistryError> {
        let mut reg = Self::from_json_str(EMBEDDED_INSTRUMENTS_JSON)?;
        reg.builtin_ids = reg.ordered_ids.iter().cloned().collect();
        Ok(reg)
    }

    pub fn from_json_str(json: &str) -> Result<Self, RegistryError> {
        let parsed: InstrumentsFile = serde_json::from_str(json)?;
        let mut by_id = HashMap::new();
        let mut ordered_ids = Vec::with_capacity(parsed.instruments.len());
        for inst in parsed.instruments {
            ordered_ids.push(inst.id.clone());
            by_id.insert(inst.id.clone(), inst);
        }
        Ok(Self {
            by_id,
            ordered_ids,
            builtin_ids: HashSet::new(),
        })
    }

    pub fn register_custom(&mut self, profile: InstrumentProfile) {
        if !self.by_id.contains_key(&profile.id) {
            self.ordered_ids.push(profile.id.clone());
        }
        self.by_id.insert(profile.id.clone(), profile);
    }

    pub fn legacy_alias(id: &str) -> Option<&'static str> {
        match id {
            "piano_rhythm" => Some("guitar_rhythm"),
            "harp_bass" => Some("harp_fledgling"),
            "drum_large" => Some("drum_fortune"),
            "synth_keyboard" => Some("piano_standard"),
            "oboe" => Some("flute_transverse"),
            _ => None,
        }
    }

    pub fn is_builtin(&self, id: &str) -> bool {
        if self.builtin_ids.contains(id) {
            return true;
        }
        Self::legacy_alias(id)
            .map(|alias| self.builtin_ids.contains(alias))
            .unwrap_or(false)
    }

    pub fn canonical_id<'a>(&'a self, id: &'a str) -> Option<&'a str> {
        if let Some(alias) = Self::legacy_alias(id) {
            if let Some(profile) = self.by_id.get(alias) {
                return Some(profile.id.as_str());
            }
        }
        self.by_id.get(id).map(|profile| profile.id.as_str())
    }

    pub fn list_custom_only(&self) -> Vec<InstrumentProfile> {
        self.ordered_ids
            .iter()
            .filter(|id| !self.is_builtin(id))
            .filter_map(|id| self.by_id.get(id).cloned())
            .collect()
    }

    pub fn get(&self, id: &str) -> Option<&InstrumentProfile> {
        self.by_id
            .get(id)
            .or_else(|| Self::legacy_alias(id).and_then(|alias| self.by_id.get(alias)))
    }

    pub fn list(&self) -> Vec<&InstrumentProfile> {
        self.ordered_ids
            .iter()
            .filter_map(|id| self.by_id.get(id))
            .collect()
    }

    pub fn len(&self) -> usize {
        self.by_id.len()
    }

    pub fn is_empty(&self) -> bool {
        self.by_id.is_empty()
    }
}

/// Default General MIDI Channel 10 -> Sky 8-key percussion mapping template (legacy/prophecy/fortune/cymbals).
pub fn default_gm_drum_map() -> BTreeMap<u8, u8> {
    let mut map = BTreeMap::new();
    // Kick -> Key 0
    map.insert(35, 0);
    map.insert(36, 0);
    // Snare -> Key 1
    map.insert(38, 1);
    map.insert(40, 1);
    // Rim / Clap -> Key 2
    map.insert(37, 2);
    map.insert(39, 2);
    // Low Toms -> Key 3
    map.insert(41, 3);
    map.insert(43, 3);
    // Closed / Pedal Hi-Hat -> Key 4
    map.insert(42, 4);
    map.insert(44, 4);
    // Open Hi-Hat / Crash -> Key 5
    map.insert(46, 5);
    map.insert(49, 5);
    map.insert(57, 5);
    // Mid Toms -> Key 6
    map.insert(45, 6);
    map.insert(47, 6);
    // High Toms / Ride -> Key 7
    map.insert(48, 7);
    map.insert(50, 7);
    map.insert(51, 7);
    map
}

/// Empirically calibrated General MIDI Channel 10 -> Sky 8-key mapping for `drum_standard` (常规手鼓):
/// - Key 0: Deep Kick (35, 36)
/// - Key 1: Mid / Low Tom (41, 43, 45, 47)
/// - Key 2: High Tom (48, 50)
/// - Key 3: Crisp Snare / Rim (37, 38, 40)
/// - Key 4: High Click / Clap (39, 56)
/// - Key 5: Closed / Pedal Hi-Hat (42, 44)
/// - Key 6: Open Hi-Hat / Splash (46, 55)
/// - Key 7: Crash / Ride Bell Accent (49, 51, 53, 57)
pub fn default_gm_drum_map_drum_standard() -> BTreeMap<u8, u8> {
    let mut map = BTreeMap::new();
    map.insert(35, 0);
    map.insert(36, 0);
    map.insert(41, 1);
    map.insert(43, 1);
    map.insert(45, 1);
    map.insert(47, 1);
    map.insert(48, 2);
    map.insert(50, 2);
    map.insert(37, 3);
    map.insert(38, 3);
    map.insert(40, 3);
    map.insert(39, 4);
    map.insert(56, 4);
    map.insert(42, 5);
    map.insert(44, 5);
    map.insert(46, 6);
    map.insert(55, 6);
    map.insert(49, 7);
    map.insert(51, 7);
    map.insert(53, 7);
    map.insert(57, 7);
    map
}

/// Per-instrument authoritative default GM Channel 10 -> Sky 8-key drum map.
/// Preserves existing defaults for `drum_fortune` / `drum_prophecy` / `cymbals` (protecting
/// legacy `drum_large -> drum_fortune` migration) while applying the calibrated map for `drum_standard`.
pub fn default_gm_drum_map_for_instrument(instrument_id: &str) -> BTreeMap<u8, u8> {
    let trimmed = instrument_id.trim();
    let canonical = InstrumentRegistry::legacy_alias(trimmed).unwrap_or(trimmed);
    match canonical {
        "drum_standard" => default_gm_drum_map_drum_standard(),
        _ => default_gm_drum_map(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_bells_max_midi_c_matches_custom_pitches_top_note() {
        let reg = InstrumentRegistry::load_embedded().expect("load embedded instruments");
        for id in ["bell_small", "bell_large"] {
            let bell = reg.get(id).expect("bell instrument must exist");
            assert_eq!(bell.min_midi_c, 72, "{} minMidiC should be 72", id);
            assert_eq!(
                bell.max_midi_c, 84,
                "{} maxMidiC must be 84 to match customPitchesC top note",
                id
            );
            assert_eq!(
                bell.custom_pitches_c.as_deref().and_then(|p| p.last()),
                Some(&84)
            );
        }
    }

    #[test]
    fn test_legacy_alias_public_lookup() {
        assert_eq!(
            InstrumentRegistry::legacy_alias("drum_large"),
            Some("drum_fortune")
        );
        assert_eq!(InstrumentRegistry::legacy_alias("drum_fortune"), None);
    }

    #[test]
    fn test_default_gm_drum_map_for_instrument_calibrates_drum_standard_and_preserves_fortune() {
        let std_map = default_gm_drum_map_for_instrument("drum_standard");
        assert_eq!(std_map.get(&36), Some(&0)); // Kick
        assert_eq!(std_map.get(&45), Some(&1)); // Mid Tom
        assert_eq!(std_map.get(&48), Some(&2)); // High Tom
        assert_eq!(std_map.get(&38), Some(&3)); // Snare / Rim
        assert_eq!(std_map.get(&39), Some(&4)); // High Click
        assert_eq!(std_map.get(&42), Some(&5)); // Closed Hi-Hat
        assert_eq!(std_map.get(&46), Some(&6)); // Open Hi-Hat / Splash
        assert_eq!(std_map.get(&49), Some(&7)); // Bell Crash
        assert_eq!(std_map.get(&57), Some(&7)); // Crash 2

        // drum_fortune, drum_large alias, and drum_prophecy must preserve legacy default
        let generic = default_gm_drum_map();
        assert_eq!(default_gm_drum_map_for_instrument("drum_fortune"), generic);
        assert_eq!(default_gm_drum_map_for_instrument("drum_large"), generic);
        assert_eq!(default_gm_drum_map_for_instrument("drum_prophecy"), generic);
        assert_eq!(default_gm_drum_map_for_instrument("cymbals"), generic);
    }
}
