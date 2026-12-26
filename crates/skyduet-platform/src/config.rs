use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub theme: ThemeMode,
    #[serde(default)]
    pub locale: LocaleMode,
    pub overlay_opacity: f32,
    pub keybind_preset_name: String,
    pub keys_15: [String; 15],
    pub keys_8: [String; 8],
    pub humanize: HumanizeConfig,
    pub sync: SyncConfig,
    pub hotkeys: HotkeyConfig,
    pub target_process_name: String,
    pub enforce_focus_guard: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ThemeMode {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
pub enum LocaleMode {
    #[default]
    #[serde(rename = "system")]
    System,
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en-US")]
    EnUs,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HumanizeConfig {
    pub enabled: bool,
    pub onset_jitter_ms: u64,
    pub duration_jitter_ms: u64,
    pub chord_spread_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfig {
    pub audio_device_id: Option<String>,
    pub user_offset_ms: i64,
    pub sustain_release_gap_ms: u64,
    pub key_adapt_mode: KeyAdaptMode,
    pub detected_scene_key: u8,
    pub detected_scene_octave: i32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum KeyAdaptMode {
    LocalHarmonious,
    OriginalKeyMatch,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyConfig {
    pub calibrate_key: String,
    pub toggle_overlay: String,
    pub play_or_arm: String,
    pub emergency_stop: String,
    pub prev_track: String,
    pub next_track: String,
    pub toggle_guide: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: ThemeMode::System,
            locale: LocaleMode::System,
            overlay_opacity: 0.84,
            keybind_preset_name: "standard_right_hand".to_string(),
            keys_15: preset_standard_right_hand(),
            keys_8: preset_8key_default(),
            humanize: HumanizeConfig {
                enabled: true,
                onset_jitter_ms: 8,
                duration_jitter_ms: 5,
                chord_spread_ms: 3,
            },
            sync: SyncConfig {
                audio_device_id: None,
                user_offset_ms: -35,
                sustain_release_gap_ms: 35,
                key_adapt_mode: KeyAdaptMode::LocalHarmonious,
                detected_scene_key: 0,
                detected_scene_octave: 4,
            },
            hotkeys: HotkeyConfig {
                calibrate_key: "F7".to_string(),
                toggle_overlay: "F8".to_string(),
                play_or_arm: "F9".to_string(),
                emergency_stop: "F10".to_string(),
                prev_track: "Alt+[".to_string(),
                next_track: "Alt+]".to_string(),
                toggle_guide: "Alt+V".to_string(),
            },
            target_process_name: "Sky.exe".to_string(),
            enforce_focus_guard: true,
        }
    }
}

pub fn preset_standard_right_hand() -> [String; 15] {
    [
        "Y", "U", "I", "O", "P", "H", "J", "K", "L", ";", "N", "M", ",", ".", "/",
    ]
    .map(String::from)
}

pub fn preset_compact_left_hand() -> [String; 15] {
    [
        "Q", "W", "E", "R", "T", "A", "S", "D", "F", "G", "Z", "X", "C", "V", "B",
    ]
    .map(String::from)
}

pub fn preset_number_row_hybrid() -> [String; 15] {
    [
        "1", "2", "3", "4", "5", "Q", "W", "E", "R", "T", "A", "S", "D", "F", "G",
    ]
    .map(String::from)
}

pub fn preset_8key_default() -> [String; 8] {
    ["Y", "U", "I", "O", "H", "J", "K", "L"].map(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_app_settings_locale_backward_compat_and_serde() {
        let defaults = AppSettings::default();
        assert_eq!(defaults.locale, LocaleMode::System);

        // Simulate a legacy settings.json that does not contain the `locale` field
        let mut legacy_val = serde_json::to_value(&defaults).expect("serialize defaults");
        legacy_val
            .as_object_mut()
            .expect("settings JSON object")
            .remove("locale");
        let legacy_json = serde_json::to_string(&legacy_val).expect("stringify legacy json");

        let parsed_legacy: AppSettings =
            serde_json::from_str(&legacy_json).expect("deserialize legacy settings without locale");
        assert_eq!(parsed_legacy.locale, LocaleMode::System);

        // Verify exact serde wire representations for all LocaleMode variants
        assert_eq!(
            serde_json::to_string(&LocaleMode::System).unwrap(),
            "\"system\""
        );
        assert_eq!(
            serde_json::to_string(&LocaleMode::ZhCn).unwrap(),
            "\"zh-CN\""
        );
        assert_eq!(
            serde_json::to_string(&LocaleMode::EnUs).unwrap(),
            "\"en-US\""
        );

        let zh_settings = AppSettings {
            locale: LocaleMode::ZhCn,
            ..Default::default()
        };
        let zh_json = serde_json::to_string(&zh_settings).unwrap();
        assert!(zh_json.contains("\"locale\":\"zh-CN\""));
        let zh_roundtrip: AppSettings = serde_json::from_str(&zh_json).unwrap();
        assert_eq!(zh_roundtrip.locale, LocaleMode::ZhCn);

        let en_settings = AppSettings {
            locale: LocaleMode::EnUs,
            ..Default::default()
        };
        let en_json = serde_json::to_string(&en_settings).unwrap();
        assert!(en_json.contains("\"locale\":\"en-US\""));
        let en_roundtrip: AppSettings = serde_json::from_str(&en_json).unwrap();
        assert_eq!(en_roundtrip.locale, LocaleMode::EnUs);
    }
}
