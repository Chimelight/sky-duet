use serde::{Deserialize, Serialize};

fn default_true() -> bool {
    true
}

fn default_toggle_click_through_hotkey() -> String {
    "Alt+L".to_string()
}

pub fn normalize_keybind_preset_name(name: &str) -> String {
    match name.trim() {
        "steam_default" | "standard_right_hand" => "steam_default".to_string(),
        _ => "custom".to_string(),
    }
}

fn deserialize_keybind_preset_name<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = String::deserialize(deserializer)?;
    Ok(normalize_keybind_preset_name(&raw))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub theme: ThemeMode,
    #[serde(default)]
    pub locale: LocaleMode,
    pub overlay_opacity: f32,
    #[serde(deserialize_with = "deserialize_keybind_preset_name")]
    pub keybind_preset_name: String,
    pub keys_15: [String; 15],
    pub keys_8: [String; 8],
    pub humanize: HumanizeConfig,
    pub sync: SyncConfig,
    pub hotkeys: HotkeyConfig,
    pub target_process_name: String,
    pub enforce_focus_guard: bool,
    #[serde(default = "default_true")]
    pub auto_check_updates: bool,
    #[serde(default = "default_true")]
    pub include_prereleases: bool,
    #[serde(default)]
    pub developer_mode: bool,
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
    /// Normalized global scene octave offset relative to standard instrument pitch profiles.
    /// Defaults to `0` for legacy `settings.json` files (NG-6).
    #[serde(default)]
    pub scene_octave_offset: i8,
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
    #[serde(default = "default_toggle_click_through_hotkey")]
    pub toggle_click_through: String,
    pub play_or_arm: String,
    pub emergency_stop: String,
    pub prev_track: String,
    pub next_track: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: ThemeMode::System,
            locale: LocaleMode::System,
            overlay_opacity: 0.84,
            keybind_preset_name: "steam_default".to_string(),
            keys_15: preset_steam_15key_default(),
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
                scene_octave_offset: 0,
            },
            hotkeys: HotkeyConfig {
                calibrate_key: "F7".to_string(),
                toggle_overlay: "F8".to_string(),
                toggle_click_through: default_toggle_click_through_hotkey(),
                play_or_arm: "F9".to_string(),
                emergency_stop: "F10".to_string(),
                prev_track: "Alt+[".to_string(),
                next_track: "Alt+]".to_string(),
            },
            target_process_name: "Sky.exe".to_string(),
            enforce_focus_guard: true,
            auto_check_updates: true,
            include_prereleases: true,
            developer_mode: false,
        }
    }
}

pub fn preset_steam_15key_default() -> [String; 15] {
    [
        "Y", "U", "I", "O", "P", "H", "J", "K", "L", ";", "N", "M", ",", ".", "/",
    ]
    .map(String::from)
}

/// Backward-compatible alias for `preset_steam_15key_default`.
pub fn preset_standard_right_hand() -> [String; 15] {
    preset_steam_15key_default()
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

/// Empirically verified Steam International Sky 8-key default layout:
/// Row 1: Y U I O | Row 2: P H J K
pub fn preset_8key_default() -> [String; 8] {
    ["Y", "U", "I", "O", "P", "H", "J", "K"].map(String::from)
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

    #[test]
    fn test_app_settings_updater_flags_backward_compat_and_serde() {
        let defaults = AppSettings::default();
        assert!(defaults.auto_check_updates);
        assert!(defaults.include_prereleases);

        // Verify camelCase wire field names
        let defaults_json = serde_json::to_string(&defaults).expect("serialize defaults");
        assert!(defaults_json.contains("\"autoCheckUpdates\":true"));
        assert!(defaults_json.contains("\"includePrereleases\":true"));

        // Simulate a legacy settings.json missing both updater fields
        let mut legacy_val = serde_json::to_value(&defaults).expect("to_value");
        let obj = legacy_val.as_object_mut().expect("settings JSON object");
        obj.remove("autoCheckUpdates");
        obj.remove("includePrereleases");
        let legacy_json = serde_json::to_string(&legacy_val).expect("stringify legacy json");

        let parsed_legacy: AppSettings =
            serde_json::from_str(&legacy_json).expect("deserialize legacy settings");
        assert!(parsed_legacy.auto_check_updates);
        assert!(parsed_legacy.include_prereleases);

        // Explicit false values must survive roundtrip
        let disabled = AppSettings {
            auto_check_updates: false,
            include_prereleases: false,
            ..Default::default()
        };
        let disabled_json = serde_json::to_string(&disabled).expect("serialize disabled");
        assert!(disabled_json.contains("\"autoCheckUpdates\":false"));
        assert!(disabled_json.contains("\"includePrereleases\":false"));
        let parsed_disabled: AppSettings =
            serde_json::from_str(&disabled_json).expect("deserialize disabled");
        assert!(!parsed_disabled.auto_check_updates);
        assert!(!parsed_disabled.include_prereleases);
    }

    #[test]
    fn test_r6_steam_8key_default_and_preset_migration() {
        let keys_8 = preset_8key_default();
        assert_eq!(
            keys_8,
            ["Y", "U", "I", "O", "P", "H", "J", "K"].map(String::from)
        );

        let keys_15 = preset_steam_15key_default();
        assert_eq!(keys_15, preset_standard_right_hand());

        let defaults = AppSettings::default();
        assert_eq!(defaults.keybind_preset_name, "steam_default");
        assert_eq!(defaults.keys_8, keys_8);
        assert_eq!(defaults.keys_15, keys_15);

        // Normalization rules
        assert_eq!(
            normalize_keybind_preset_name("standard_right_hand"),
            "steam_default"
        );
        assert_eq!(
            normalize_keybind_preset_name("steam_default"),
            "steam_default"
        );
        assert_eq!(normalize_keybind_preset_name("compact_left_hand"), "custom");
        assert_eq!(normalize_keybind_preset_name("number_row_hybrid"), "custom");
        assert_eq!(normalize_keybind_preset_name("custom"), "custom");

        // Legacy settings.json with `standard_right_hand` smoothly migrates to `steam_default`
        let mut legacy_val = serde_json::to_value(&defaults).expect("serialize defaults");
        legacy_val.as_object_mut().unwrap().insert(
            "keybindPresetName".to_string(),
            serde_json::json!("standard_right_hand"),
        );
        let legacy_json = serde_json::to_string(&legacy_val).unwrap();
        let parsed: AppSettings = serde_json::from_str(&legacy_json).unwrap();
        assert_eq!(parsed.keybind_preset_name, "steam_default");

        // Unknown legacy preset normalizes to `custom`
        legacy_val.as_object_mut().unwrap().insert(
            "keybindPresetName".to_string(),
            serde_json::json!("compact_left_hand"),
        );
        let parsed_custom: AppSettings =
            serde_json::from_str(&serde_json::to_string(&legacy_val).unwrap()).unwrap();
        assert_eq!(parsed_custom.keybind_preset_name, "custom");
    }

    #[test]
    fn test_r8_developer_mode_backward_compat_and_serde() {
        let defaults = AppSettings::default();
        assert!(!defaults.developer_mode);

        let wire = serde_json::to_string(&defaults).expect("serialize defaults");
        assert!(wire.contains("\"developerMode\":false"));

        // Legacy settings.json without `developerMode` defaults cleanly to false
        let mut legacy_val = serde_json::to_value(&defaults).unwrap();
        legacy_val.as_object_mut().unwrap().remove("developerMode");
        let parsed_legacy: AppSettings =
            serde_json::from_str(&serde_json::to_string(&legacy_val).unwrap()).unwrap();
        assert!(!parsed_legacy.developer_mode);

        // Explicit true roundtrip
        let dev_settings = AppSettings {
            developer_mode: true,
            ..Default::default()
        };
        let dev_json = serde_json::to_string(&dev_settings).unwrap();
        assert!(dev_json.contains("\"developerMode\":true"));
        let parsed_dev: AppSettings = serde_json::from_str(&dev_json).unwrap();
        assert!(parsed_dev.developer_mode);
    }

    #[test]
    fn test_legacy_settings_with_toggle_guide_deserializes_cleanly() {
        let defaults = AppSettings::default();
        let mut legacy_val = serde_json::to_value(&defaults).expect("serialize defaults");
        legacy_val
            .get_mut("hotkeys")
            .and_then(|v| v.as_object_mut())
            .expect("hotkeys object")
            .insert("toggleGuide".to_string(), serde_json::json!("Alt+V"));

        let legacy_json = serde_json::to_string(&legacy_val).expect("stringify legacy json");
        assert!(legacy_json.contains("\"toggleGuide\":\"Alt+V\""));

        let parsed: AppSettings = serde_json::from_str(&legacy_json)
            .expect("legacy settings.json with removed toggleGuide field must deserialize cleanly");
        assert_eq!(parsed.hotkeys, defaults.hotkeys);

        let reserialized = serde_json::to_string(&parsed).expect("reserialize settings");
        assert!(
            !reserialized.contains("toggleGuide"),
            "reserialized settings should not emit removed toggleGuide field"
        );
    }

    #[test]
    fn test_legacy_settings_without_toggle_click_through_defaults_to_alt_l() {
        let defaults = AppSettings::default();
        assert_eq!(defaults.hotkeys.toggle_click_through, "Alt+L");

        // Simulate a legacy settings.json missing `hotkeys.toggleClickThrough`
        let mut legacy_val = serde_json::to_value(&defaults).expect("serialize defaults");
        legacy_val
            .get_mut("hotkeys")
            .and_then(|v| v.as_object_mut())
            .expect("hotkeys object")
            .remove("toggleClickThrough");

        let legacy_json = serde_json::to_string(&legacy_val).expect("stringify legacy json");
        assert!(!legacy_json.contains("toggleClickThrough"));

        let parsed: AppSettings = serde_json::from_str(&legacy_json)
            .expect("legacy settings.json without toggleClickThrough must deserialize cleanly");
        assert_eq!(parsed.hotkeys.toggle_click_through, "Alt+L");
        assert_eq!(parsed.hotkeys, defaults.hotkeys);

        // Verify camelCase wire field name on serialization roundtrip
        let wire = serde_json::to_string(&parsed).expect("serialize parsed");
        assert!(wire.contains("\"toggleClickThrough\":\"Alt+L\""));
    }

    #[test]
    fn test_legacy_settings_without_scene_octave_offset_defaults_to_zero() {
        let defaults = AppSettings::default();
        assert_eq!(defaults.sync.scene_octave_offset, 0);

        let mut legacy_val = serde_json::to_value(&defaults).expect("serialize defaults");
        legacy_val
            .get_mut("sync")
            .and_then(|v| v.as_object_mut())
            .expect("sync object")
            .remove("sceneOctaveOffset");

        let legacy_json = serde_json::to_string(&legacy_val).expect("stringify legacy json");
        assert!(!legacy_json.contains("sceneOctaveOffset"));

        let parsed: AppSettings = serde_json::from_str(&legacy_json)
            .expect("legacy settings.json without sceneOctaveOffset must deserialize cleanly");
        assert_eq!(parsed.sync.scene_octave_offset, 0);
        assert_eq!(parsed.sync, defaults.sync);

        let wire = serde_json::to_string(&parsed).expect("serialize parsed");
        assert!(wire.contains("\"sceneOctaveOffset\":0"));
    }
}
