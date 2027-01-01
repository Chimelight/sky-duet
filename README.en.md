[简体中文](README.md) | English

# SkyDuet

A desktop auto-player and solo Shared Memory multi-track duet assistant for *Sky: Children of the Light* on Steam PC.

## Key Features

- **Multi-Format Score Import & External AI Arrangement Bridge**: Drop standard MIDI (`.mid` / `.midi`), Sky Studio sheets (`.json` / `.txt`), or `.skyduet` projects directly into the Library. High-quality audio transcription and native multi-track arrangement connect via the bundled external AI Agent Skill suite ([`skills/skyduet-arranger/`](skills/skyduet-arranger/SKILL.md)): SkyDuet atomically exports `inventory.json` (instrument catalog, sampled acoustic profiles, and drum mappings) and validates incoming `.skyduet` drops from `inbox/` without any background polling thread, paired with Studio's `.skyduet` path copy and safe hot-reload from disk. Legacy `audio_ai` projects remain fully readable and playable (if you previously installed the legacy offline AI environment, you may manually delete `%LOCALAPPDATA%\SkyDuet-AI` to reclaim disk space; SkyDuet never deletes it silently).
- **37 Built-In Playable Sky Instruments with In-Game Icons**: Ships with range and sustain profiles plus bundled in-game icons (attributed in `THIRD_PARTY_NOTICES.md`) for all 37 playable Sky instruments, along with runtime custom instrument registration, custom local icon upload, and an 8-key drum pad calibration wizard (including calibrated `drum_standard` mapping). On Windows, the single-session WASAPI Loopback Auto-Sampler records each key from your own in-game instruments and persists per-key acoustic profiles in `manifest.json`; local audition automatically prefers your recorded samples.
- **Song-Aggregated Library & Dual-Scene Shared Memory Duets**: Groups multiple arrangements under each song (`songId`) in the Library with instant version switching in Studio, replacing the legacy play-mode split. `.skyduet` v1.2 provides independent **Public Shared Memory (120s)** and **Harmony Hall (60s)** scene slots with 3-track overdub guidance hints for both full solos and layered multi-track duets.
- **Lossless Track Arrangement, Octave Lock & Melody-to-Drum**: The `.skyduet` v1.2 format separates original `sourceNotes` from dynamic mapping rules. Split, duplicate, merge, or delete tracks freely, lock bass tracks to their original octave (`lockOctaveShift`), and hot-swap between 4 mapping modes: `melody_15key`, `pitched_8key`, `gm_drum_8key`, and `melody_to_drum_8key` (play a full melody line on an 8-key drum).
- **Automatic Highlight Picker**: Scores candidate slices by melodic density, chorus self-similarity, multi-track richness, and phrase boundaries to surface the Top 3 clips within your active scene window (120s / 60s).
- **Pitch-Based Scene Key Calibration & Loopback Auto-Sync**: Uses YIN pitch detection and narrowband harmonic onset detection (with anchor-track instrument octave conversion) via system key input and WASAPI audio loopback to identify the current realm key and lock overdub tracks in sync, without reading or injecting into game memory.
- **Dual-Window Bilingual UI & Independent Click-Through Lock**: Built with Tauri 2, React, TypeScript, and Tailwind CSS. Supports System / Light / Dark themes and real-time **English / 简体中文** switching across the main Studio window, the 3-state transparent in-game overlay, and in-app release notes; separates manual click-through lock (`Alt+L`) from automatic playback lock; uses native file dialogs that work reliably even under Windows UAC elevation.
- **In-App Updates & Redacted Feedback**: Check GitHub Releases directly inside the app (with an optional Alpha pre-release channel), verify downloaded installers against `SHA256SUMS.txt`, and launch upgrades in place; advanced diagnostics, PAT settings, `inventory.json`/`inbox/` context paths, and `.skyduet` hot-reload live cleanly in Developer Mode, while normal users get one-click redacted diagnostic reports and GitHub Issue submission.

## Security & Privacy

- **No Memory Reading or Injection**: Operates strictly through OS-level keyboard input simulation and audio loopback without touching game memory or game files.
- **Local-First Processing**: Score parsing, track arrangement, and local audition run entirely on your machine without uploading your scores or projects.
- **Automatic Path & Token Redaction**: Diagnostic reports automatically redact local user directories to `%USERPROFILE%` / `$HOME`, along with GitHub tokens and Bearer credentials.
- **Isolated Secret Storage**: The optional GitHub Fine-grained PAT is saved exclusively in a standalone `github_token.secret` file under the data directory, not written to `settings.json` or runtime logs.

## Repository Layout

```text
sky-duet/
├── docs/                  # Research notes, data dictionary, PRD V1.0, UI spec, architecture & verification reports
├── THIRD_PARTY_NOTICES.md # Third-party asset attributions and license notices (including bundled instrument icons)
├── data/instruments.json  # 37 built-in playable Sky instrument profiles (extensible at runtime with custom instruments and local icons)
├── skills/skyduet-arranger/ # External AI Agent arrangement skill suite, Sky acoustics references, and Python unit tests
├── crates/
│   ├── skyduet-core/      # OS-agnostic pure Rust engine (arrangement, transposition, highlights, DSP, offline WAV synth)
│   └── skyduet-platform/  # Cross-platform scheduler, SafeKeyGuard, Auto-Sampler, and Windows SendInput/WASAPI drivers
└── apps/desktop/          # Tauri 2 + React desktop workbench and 3-state in-game overlay
```

## Development & Running Locally

### 1. Run Core, Platform & Arranger Skill Tests (macOS / Windows)

```bash
cargo test --workspace
python3 -m unittest discover -s skills/skyduet-arranger/tests -v
```

### 2. Test Any MIDI / Sky JSON via CLI and Render Offline Audition WAV

```bash
cargo run --bin skyduet-poc -- --demo
# Or specify any local score file:
cargo run --bin skyduet-poc -- /path/to/song.mid
```

### 3. Launch the Desktop Client (macOS Arrangement & Audition / Windows Live Testing)

```bash
cd apps/desktop
pnpm install
pnpm tauri dev
```

### 4. Build Windows Installers

Run `cd apps/desktop && pnpm tauri build` on Windows 10/11, or push a `v*` tag / manually dispatch `.github/workflows/release.yml` to build the NSIS `.exe` installer, portable `.zip` archive, and `SHA256SUMS.txt`.

## Collaboration & GitHub Issue Workflow

- All features and bug fixes start from a GitHub Issue: post a diagnosis plan for maintainer confirmation before implementation, and link commits or PRs with `Closes #<N>`.
- Before opening a PR, run `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`, `python3 -m unittest discover -s skills/skyduet-arranger/tests -v`, and `cd apps/desktop && pnpm build`. See [CONTRIBUTING.en.md](CONTRIBUTING.en.md) for full guidelines.
