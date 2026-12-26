# Changelog

All notable changes to **SkyDuet** are documented here. Release notes for tagged versions are generated automatically via `git-cliff` (`cliff.toml`).

## [Unreleased]

### Features
- **updater**: Switched Windows in-app installer updates to silent in-place overwrite with automatic relaunch after `SHA256SUMS.txt` verification and updated bilingual update integrity notes (Closes #9).
- **ui**: Replaced raw release notes text in Settings with a pure-React Markdown renderer (`ReleaseNotesView`) supporting headings, lists, bold, inline code, repository-scoped clickable links, and Light/Dark theme parity (Closes #10).
- **ai-transcriber**: Persisted the offline AI runtime in a dedicated directory outside the application install path so in-place updates and client reinstalls retain downloaded models and dependencies without re-downloading (Closes #11).
- **ai-transcriber/ui**: Added offline AI runtime storage management in Settings showing the dedicated directory path, formatted disk usage, folder quick-open, and two-step in-place confirmation for standalone uninstallation (Closes #12).
- **ui**: Added quick GitHub repository and Releases links in the sidebar footer and Settings (Closes #6).
- **instruments/ui**: Calibrated built-in catalog to all 37 playable Sky instruments, added bundled in-game transparent WebP icons (attributed via `THIRD_PARTY_NOTICES.md`) across Atlas, Studio, and Overlay, and added custom local icon upload with SVG fallback (Closes #5).
- **updater**: Added in-app GitHub Releases update checker (with optional Alpha pre-release channel), streaming installer/portable download with mandatory `SHA256SUMS.txt` verification, Windows installer launch & graceful exit, and automatic tag-to-manifest version sync in `release.yml` (Closes #4).
- **i18n**: Added full `zh-CN` / `en-US` localization across the Desktop Studio and In-Game Overlay with system-language detection, compile-time key parity, live cross-window switching, and bilingual repository documentation (`README.md` & `README.en.md`) (Closes #3).
- **studio**: Added `.skyduet` disk path copy and safe hot-reload from disk (preserving in-memory project state on malformed edits) to pair with local AI arrangement workflows (Closes #2).
- **feedback**: Added one-click redacted diagnostic report export and GitHub Issue submission (browser prefill flow + optional local Fine-grained PAT direct API submission stored in isolated `github_token.secret`) (Closes #1).
- **ai-transcriber**: Added offline AI audio-to-multitrack-MIDI Sidecar plugin (`plugins/audio-transcriber/`) powered by Demucs + Basic Pitch (ONNX Runtime, no TensorFlow) + 3-band drum onset detector + Sky note/ghost-note filter, with isolated `uv` Python 3.11 one-click installer (China PyPI mirror & optional CUDA) and live progress events (`crates/skyduet-platform/src/transcriber.rs`).
- **core**: Implemented pure Rust music arrangement and DSP engine (`crates/skyduet-core`) supporting multi-track MIDI & Sky JSON import, single-track splitting, Public Solo mixdown, 12-key transposition, octave folding, sustain gap protection, 8-key GM drum & `melody_to_drum_8key` mapping, 55s Highlight recommendation, YIN pitch detection, and narrowband Audio-Sync Trigger.
- **platform**: Implemented cross-platform scheduler, `SafeKeyGuard`, one-click `AutoSampler`, Windows Win32 `SendInput` / WASAPI Loopback drivers, local persistence stores (`ProjectStore`, `DrumProfileStore`, `RealmSpotStore`), rolling diagnostics logger (`AppLogger`), and 32 baseline Sky instruments (`crates/skyduet-platform`, `data/instruments.json`).
- **desktop**: Implemented Tauri 2 + React + TypeScript + Tailwind CSS Studio (persistent Library with favorites & export, Studio with mini piano-roll strips, Atlas with 8-key drum tagging wizard & saved realm spots, Settings with 3-second key-sequence self-test & log viewer) and 3-state transparent click-through Overlay synchronized via global shortcuts (`F7`–`F10`, `Alt+[/]`, `Alt+V`) and live Tauri events (`apps/desktop`).

### Documentation & CI
- **docs**: Added English `CONTRIBUTING.en.md` with bilingual navigation links across root docs (Closes #7).
- **docs**: Completed Phase 1–4 documentation suite (research report, instrument & realm key dictionary, PRD V1.0, UI spec, architecture ADR, PoC report, and Windows integration guide).
- **ci**: Added dual-OS CI (`windows-latest` + `macos-latest`) and tag-driven Windows Release workflow (NSIS installer + portable zip + SHA256SUMS).
