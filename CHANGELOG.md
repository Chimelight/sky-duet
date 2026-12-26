# Changelog

All notable changes to **SkyDuet** are documented here. Release notes for tagged versions are generated automatically via `git-cliff` (`cliff.toml`).

## [Unreleased]

### Features
- **core**: Implemented pure Rust music arrangement and DSP engine (`crates/skyduet-core`) supporting multi-track MIDI & Sky JSON import, single-track splitting, Public Solo mixdown, 12-key transposition, octave folding, sustain gap protection, 8-key GM drum & `melody_to_drum_8key` mapping, 55s Highlight recommendation, YIN pitch detection, and narrowband Audio-Sync Trigger.
- **platform**: Implemented cross-platform scheduler, `SafeKeyGuard`, one-click `AutoSampler`, and Windows Win32 `SendInput` / WASAPI Loopback drivers (`crates/skyduet-platform`).
- **desktop**: Implemented Tauri 2 + React + TypeScript + Tailwind CSS Studio (Library, Studio, Atlas, Settings) and 3-state transparent click-through Overlay (`apps/desktop`).

### Documentation & CI
- **docs**: Completed Phase 1–4 documentation suite (research report, instrument & realm key dictionary, PRD V1.0, UI spec, architecture ADR, PoC report, and Windows integration guide).
- **ci**: Added dual-OS CI (`windows-latest` + `macos-latest`) and tag-driven Windows Release workflow (NSIS installer + portable zip + SHA256SUMS).
