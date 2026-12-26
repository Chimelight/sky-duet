# SkyDuet Repository Engineering Contract

This document defines the architecture boundaries, build/verification gates, and collaboration rules for contributors and AI coding agents working in `SkyDuet`.

## 1. Architecture & Workspace Layout

```text
sky-duet/
├── docs/                     # Product specs, music data dictionary, UI spec, ADRs, verification reports
├── data/instruments.json     # Embedded baseline instrument profiles (4 archetypes, 5 base octaves)
├── crates/
│   ├── skyduet-core/         # OS-agnostic pure Rust engine (MIDI/SkyJSON, split/merge, key/octave, highlight, DSP, WAV synth)
│   └── skyduet-platform/     # Cross-platform scheduler, SafeKeyGuard, Auto-Sampler, Windows SendInput & WASAPI drivers
└── apps/desktop/             # Tauri 2 + React 18 + TypeScript + Tailwind CSS v4 (Studio + 3-state Overlay)
```

## 2. Hard Invariants

- **Strict non-invasive boundary**: Never read/write game process memory or inject DLLs. All game input uses standard Win32 `SendInput` (scan-code mode) with `SafeKeyGuard` tracking pressed keys to avoid stuck keys on pause, focus loss, or emergency stop.
- **Core engine stays OS-agnostic**: `crates/skyduet-core` must never depend on Windows-only or macOS-only APIs so all arrangement and DSP algorithms remain unit-testable on any platform.
- **Lossless track model (`.skyduet` v1.1)**: Always keep original imported notes in `sourceNotes` separate from dynamic `mapping` rules (`melody_15key`, `pitched_8key`, `gm_drum_8key`, `melody_to_drum_8key`).
- **Real-sample first audition**: Local audition prefers user-recorded WAV samples captured by Auto-Sampler under `user_samples/<instrument_id>/key_XX.wav` and falls back to built-in Web Audio synthesis when unsampled. Do not commit copyrighted game audio assets into this repository.

## 3. Verification Commands

Run these checks before opening a PR or committing changes:

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cd apps/desktop && pnpm build
```

## 4. Commit & Release Convention

- Follow Conventional Commits (`feat`, `fix`, `docs`, `refactor`, `test`, `ci`, `chore`) with concise summaries so `git-cliff` (`cliff.toml`) generates accurate release notes.
- Daily pushes and PRs are gated by `.github/workflows/ci.yml` (`windows-latest` + `macos-latest`).
- Push a semantic version tag (`v0.1.0`, etc.) or dispatch `.github/workflows/release.yml` to publish Windows NSIS installer (`.exe`), portable archive (`.zip`), and `SHA256SUMS.txt` to GitHub Releases.
