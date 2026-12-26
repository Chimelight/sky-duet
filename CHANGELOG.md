# Changelog

All notable changes to **SkyDuet** are documented here. Release notes for tagged versions are generated automatically via `git-cliff` (`cliff.toml`).

## [Unreleased]

### Features
- **overlay**: Fixed duplicate in-page preview overlay appearing alongside the standalone Tauri overlay window on desktop and added Playwright E2E regression test `E2E-7` (Closes #24).
- **audition**: Upgraded Studio local audition to a real-time multi-track Web Audio engine (`AuditionEngine`) with seekable timeline, continuous speed slider (`0.50x–2.00x`) + 7 quick presets, instant live mute/solo/speed switching, and clean voice fade-out on seek (Closes #20).
- **ui**: Separated Normal User Mode (default) and Developer Mode (`developerMode`), organizing raw logs, GitHub PAT config, `.skyduet` disk path/reload, and one-click redacted diagnostic summary copy into the Developer Toolbox while keeping normal feedback redacted (Closes #22).
- **overlay/hotkeys**: Redesigned the in-game overlay as a compact mini music-player capsule (fixing `html.overlay-mode` transparency and removing collapse click-through deadlock), added an explicit click-through lock + main-window recovery action, and added a Windows dual-channel global hotkey fallback with registration status badges (Closes #14, Closes #15).
- **platform**: Added automatic `Sky.exe` foreground focus switching with UIPI permission diagnostics, corrected Steam 8-key default mapping to `Y U I O / P H J K`, simplified 15-key presets to Steam Default / Custom with key-test completion feedback, upgraded WASAPI Loopback to native MixFormat with multi-window noise-tolerant pitch calibration, preserved native 44.1/48kHz fidelity in Auto-Sampler with live progress, and calibrated sustain flags across all 37 instruments (Closes #16, Closes #17, Closes #18, Closes #19).
- **ai-transcriber**: Forced UTF-8 across the Python sidecar and subprocess pipes to eliminate Windows GBK (`cp936`) crashes, and added `probe_cache.json` + `--self-check --fast` for instant startup readiness display (Closes #13).
- **ui**: Replaced default OS scrollbars with thin Light/Dark themed scrollbars (Closes #21).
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
- **test/ci**: Built a 4-layer automated test pyramid (Rust DSP/platform regression, cross-platform Ubuntu + Windows Python UTF-8 tests, Vitest frontend unit tests, and Playwright Chromium UI E2E tests) wired into `.github/workflows/ci.yml` (Closes #23).
- **docs**: Added English `CONTRIBUTING.en.md` with bilingual navigation links across root docs (Closes #7).
- **docs**: Completed Phase 1–4 documentation suite (research report, instrument & realm key dictionary, PRD V1.0, UI spec, architecture ADR, PoC report, and Windows integration guide).
- **ci**: Added dual-OS CI (`windows-latest` + `macos-latest`) and tag-driven Windows Release workflow (NSIS installer + portable zip + SHA256SUMS).
