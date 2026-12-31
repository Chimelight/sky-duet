use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Default deduplication window shared between the primary (`RegisterHotKey`)
/// and fallback (`GetAsyncKeyState`) global hotkey channels.
pub const DEFAULT_HOTKEY_DEBOUNCE_MS: u64 = 250;

/// Modifier key state used for strict exclusivity matching (e.g. `Ctrl+F10` must not fire `F10`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub struct HotkeyModifiers {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub meta: bool,
}

impl HotkeyModifiers {
    pub const fn none() -> Self {
        Self {
            ctrl: false,
            alt: false,
            shift: false,
            meta: false,
        }
    }

    pub const fn alt_only() -> Self {
        Self {
            ctrl: false,
            alt: true,
            shift: false,
            meta: false,
        }
    }
}

/// Parses a hotkey binding spec (e.g. `"F10"`, `"Alt+["`, `"Alt+L"`) or standard action name
/// (`"emergency_stop"`, `"toggle_overlay"`, `"toggle_click_through"`, etc.) into `(expected_modifiers, normalized_key)`.
pub fn parse_hotkey_spec(spec: &str) -> Option<(HotkeyModifiers, String)> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Allow passing canonical action names directly as shorthand
    let canonical = match trimmed {
        "calibrate_key" => "F7",
        "toggle_overlay" => "F8",
        "toggle_click_through" => "Alt+L",
        "play_or_arm" => "F9",
        "emergency_stop" => "F10",
        "prev_track" => "Alt+[",
        "next_track" => "Alt+]",
        other => other,
    };

    let mut mods = HotkeyModifiers::none();
    let mut main_key: Option<String> = None;

    for part in canonical.split('+') {
        let token = part.trim();
        if token.is_empty() {
            continue;
        }
        match token.to_ascii_uppercase().as_str() {
            "CTRL" | "CONTROL" => mods.ctrl = true,
            "ALT" | "OPTION" => mods.alt = true,
            "SHIFT" => mods.shift = true,
            "META" | "SUPER" | "WIN" | "CMD" | "COMMAND" => mods.meta = true,
            _ => main_key = Some(token.to_ascii_uppercase()),
        }
    }

    let key = main_key?;
    Some((mods, key))
}

/// Cross-platform state machine for dual-channel global hotkey edge detection,
/// deduplication/debounce, and strict modifier exclusivity.
#[derive(Debug, Clone)]
pub struct HotkeyGuardState {
    debounce_window: Duration,
    was_down: HashMap<String, bool>,
    last_triggered: HashMap<String, Instant>,
}

impl Default for HotkeyGuardState {
    fn default() -> Self {
        Self::new()
    }
}

impl HotkeyGuardState {
    pub fn new() -> Self {
        Self::with_debounce(Duration::from_millis(DEFAULT_HOTKEY_DEBOUNCE_MS))
    }

    pub fn with_debounce(debounce_window: Duration) -> Self {
        Self {
            debounce_window,
            was_down: HashMap::new(),
            last_triggered: HashMap::new(),
        }
    }

    /// Strict modifier match: every modifier bit must match so extra held modifiers
    /// (e.g. `Ctrl+F10`, `Alt+F10`, `Shift+F10`) never trigger an unmodified `F10` binding.
    pub fn modifiers_match(expected: HotkeyModifiers, actual: HotkeyModifiers) -> bool {
        expected == actual
    }

    /// Evaluates an event-driven trigger from the primary channel (`RegisterHotKey`),
    /// enforcing strict modifier matching and the 250ms cross-channel deduplication window.
    pub fn try_trigger_primary(
        &mut self,
        action: &str,
        expected_mods: HotkeyModifiers,
        actual_mods: HotkeyModifiers,
        now: Instant,
    ) -> bool {
        if !Self::modifiers_match(expected_mods, actual_mods) {
            return false;
        }
        self.try_accept_debounced(action, now)
    }

    /// Evaluates a sampled key state from the fallback polling channel (`GetAsyncKeyState`):
    /// - Rising edge only (`false -> true`), so holding a key down never repeats;
    /// - Strict modifier exclusivity (`actual_mods == expected_mods`);
    /// - Shared 250ms deduplication window with the primary channel.
    pub fn poll_edge(
        &mut self,
        action: &str,
        key_down: bool,
        expected_mods: HotkeyModifiers,
        actual_mods: HotkeyModifiers,
        now: Instant,
    ) -> bool {
        let prev_down = self
            .was_down
            .insert(action.to_string(), key_down)
            .unwrap_or(false);
        let rising_edge = key_down && !prev_down;
        if !rising_edge {
            return false;
        }
        if !Self::modifiers_match(expected_mods, actual_mods) {
            return false;
        }
        self.try_accept_debounced(action, now)
    }

    /// Resets tracked edge & debounce history.
    pub fn reset(&mut self) {
        self.was_down.clear();
        self.last_triggered.clear();
    }

    fn try_accept_debounced(&mut self, action: &str, now: Instant) -> bool {
        if let Some(&prev) = self.last_triggered.get(action) {
            if now.saturating_duration_since(prev) < self.debounce_window {
                return false;
            }
        }
        self.last_triggered.insert(action.to_string(), now);
        true
    }
}

/// Lightweight Windows `GetAsyncKeyState` query restricted exclusively to the 7 supported
/// global hotkey bindings (`F7`–`F10`, `Alt+[`, `Alt+]`, `Alt+L`) and modifier states.
/// Returns `true` only when the target key is down and modifiers match strictly.
/// Always returns `false` on non-Windows platforms.
pub fn poll_hotkey_pressed_windows(action_key: &str) -> bool {
    #[cfg(target_os = "windows")]
    {
        windows_hotkeys::poll_hotkey_pressed(action_key)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = action_key;
        false
    }
}

/// Queries raw `(key_down, expected_mods, actual_mods)` on Windows for feeding into `HotkeyGuardState::poll_edge`.
/// Returns `None` for unsupported keys or on non-Windows platforms.
pub fn poll_hotkey_raw_windows(
    action_key: &str,
) -> Option<(bool, HotkeyModifiers, HotkeyModifiers)> {
    #[cfg(target_os = "windows")]
    {
        windows_hotkeys::poll_hotkey_raw(action_key)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = action_key;
        None
    }
}

#[cfg(target_os = "windows")]
mod windows_hotkeys {
    use super::{parse_hotkey_spec, HotkeyModifiers};
    use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;

    const VK_SHIFT: i32 = 0x10;
    const VK_CONTROL: i32 = 0x11;
    const VK_MENU: i32 = 0x12; // Alt
    const VK_LWIN: i32 = 0x5B;
    const VK_RWIN: i32 = 0x5C;

    fn is_vk_down(vk: i32) -> bool {
        unsafe { GetAsyncKeyState(vk) < 0 }
    }

    fn supported_key_to_vk(key: &str) -> Option<i32> {
        match key {
            "F7" => Some(0x76),
            "F8" => Some(0x77),
            "F9" => Some(0x78),
            "F10" => Some(0x79),
            "[" => Some(0xDB), // VK_OEM_4
            "]" => Some(0xDD), // VK_OEM_6
            "L" => Some(0x4C),
            _ => None,
        }
    }

    fn read_actual_modifiers() -> HotkeyModifiers {
        HotkeyModifiers {
            ctrl: is_vk_down(VK_CONTROL),
            alt: is_vk_down(VK_MENU),
            shift: is_vk_down(VK_SHIFT),
            meta: is_vk_down(VK_LWIN) || is_vk_down(VK_RWIN),
        }
    }

    pub fn poll_hotkey_raw(action_key: &str) -> Option<(bool, HotkeyModifiers, HotkeyModifiers)> {
        let (expected_mods, key) = parse_hotkey_spec(action_key)?;
        let vk = supported_key_to_vk(&key)?;
        let key_down = is_vk_down(vk);
        let actual_mods = read_actual_modifiers();
        Some((key_down, expected_mods, actual_mods))
    }

    pub fn poll_hotkey_pressed(action_key: &str) -> bool {
        match poll_hotkey_raw(action_key) {
            Some((key_down, expected, actual)) => key_down && expected == actual,
            None => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_r3_hotkey_guard_dual_channel_debounce_edge_and_modifier_exclusivity() {
        let mut guard = HotkeyGuardState::new();
        let t0 = Instant::now();
        let none = HotkeyModifiers::none();

        // 1. Long press: down -> down -> down -> up -> down must fire exactly 2 times
        let mut triggers = 0usize;
        if guard.poll_edge("emergency_stop", true, none, none, t0) {
            triggers += 1;
        }
        if guard.poll_edge(
            "emergency_stop",
            true,
            none,
            none,
            t0 + Duration::from_millis(300),
        ) {
            triggers += 1;
        }
        if guard.poll_edge(
            "emergency_stop",
            true,
            none,
            none,
            t0 + Duration::from_millis(600),
        ) {
            triggers += 1;
        }
        if guard.poll_edge(
            "emergency_stop",
            false,
            none,
            none,
            t0 + Duration::from_millis(650),
        ) {
            triggers += 1;
        }
        if guard.poll_edge(
            "emergency_stop",
            true,
            none,
            none,
            t0 + Duration::from_millis(700),
        ) {
            triggers += 1;
        }
        assert_eq!(
            triggers, 2,
            "down->down->down->up->down must emit exactly 2 rising edges"
        );

        // 2. Dual-channel 250ms deduplication: primary + fallback within 250ms only triggers once
        guard.reset();
        assert!(guard.try_trigger_primary("toggle_overlay", none, none, t0));
        assert!(
            !guard.poll_edge(
                "toggle_overlay",
                true,
                none,
                none,
                t0 + Duration::from_millis(25),
            ),
            "fallback within 250ms of primary must be suppressed"
        );
        // Release key and wait past 250ms -> next press succeeds
        assert!(!guard.poll_edge(
            "toggle_overlay",
            false,
            none,
            none,
            t0 + Duration::from_millis(120),
        ));
        assert!(guard.poll_edge(
            "toggle_overlay",
            true,
            none,
            none,
            t0 + Duration::from_millis(260),
        ));
        // Primary arriving 20ms after fallback must also be suppressed
        assert!(!guard.try_trigger_primary(
            "toggle_overlay",
            none,
            none,
            t0 + Duration::from_millis(280)
        ));

        // 3. Strict modifier exclusivity: Ctrl+F10 / Alt+F10 / Shift+F10 must NOT trigger F10
        guard.reset();
        let ctrl_held = HotkeyModifiers { ctrl: true, ..none };
        let alt_held = HotkeyModifiers::alt_only();
        let shift_held = HotkeyModifiers {
            shift: true,
            ..none
        };

        assert!(!guard.poll_edge("emergency_stop", true, none, ctrl_held, t0));
        // Releasing Ctrl while F10 is still held down must NOT generate a phantom trigger
        assert!(!guard.poll_edge(
            "emergency_stop",
            true,
            none,
            none,
            t0 + Duration::from_millis(300),
        ));
        // Release F10 first
        assert!(!guard.poll_edge(
            "emergency_stop",
            false,
            none,
            none,
            t0 + Duration::from_millis(320),
        ));
        assert!(!guard.try_trigger_primary(
            "emergency_stop",
            none,
            alt_held,
            t0 + Duration::from_millis(350),
        ));
        assert!(!guard.try_trigger_primary(
            "emergency_stop",
            none,
            shift_held,
            t0 + Duration::from_millis(360),
        ));
        // Clean unmodified F10 succeeds
        assert!(guard.poll_edge(
            "emergency_stop",
            true,
            none,
            none,
            t0 + Duration::from_millis(400),
        ));

        // 4. Alt+[ matches only Alt, rejects Ctrl+Alt+[
        let (exp_prev, key_prev) = parse_hotkey_spec("Alt+[").expect("parse Alt+[");
        assert_eq!(exp_prev, alt_held);
        assert_eq!(key_prev, "[");
        let ctrl_alt = HotkeyModifiers {
            ctrl: true,
            alt: true,
            ..none
        };
        assert!(!guard.poll_edge("prev_track", true, exp_prev, ctrl_alt, t0));
        assert!(!guard.poll_edge(
            "prev_track",
            false,
            exp_prev,
            none,
            t0 + Duration::from_millis(50),
        ));
        assert!(guard.poll_edge(
            "prev_track",
            true,
            exp_prev,
            alt_held,
            t0 + Duration::from_millis(100),
        ));

        // 5. toggle_click_through parses cleanly to Alt+L
        let (exp_lock, key_lock) =
            parse_hotkey_spec("toggle_click_through").expect("parse toggle_click_through");
        assert_eq!(exp_lock, alt_held);
        assert_eq!(key_lock, "L");
        assert_eq!(
            parse_hotkey_spec("Alt+L"),
            Some((alt_held, "L".to_string()))
        );
    }
}
