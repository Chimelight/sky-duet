[简体中文](README.md) | English

# SkyDuet

A desktop auto-player and solo Shared Memory multi-track duet assistant for *Sky: Children of the Light* on Steam PC.

## Key Features

- **Offline AI Audio-to-Multi-Track MIDI (V2 Sidecar)**: Drop `.mp3`, `.wav`, `.flac`, `.m4a`, or `.ogg` files directly into the Library. Powered by free, local open-source models (Demucs 4-stem separation + Basic Pitch ONNX transcription + 3-band drum onset detection + Sky note filtering), SkyDuet generates standard multi-track `.mid` files with a Channel 10 drum track—all offline. The main installer stays lightweight, with one-click isolated setup (including optional mirror and CUDA support) in Settings.
- **37 Built-In Playable Sky Instruments with In-Game Icons**: Ships with range and sustain profiles plus bundled in-game icons (attributed in `THIRD_PARTY_NOTICES.md`) for all 37 playable Sky instruments, along with runtime custom instrument registration, custom local icon upload, and an 8-key drum pad calibration wizard. On Windows, the WASAPI Loopback Auto-Sampler records each key from your own in-game instruments, and local audition automatically prefers your recorded samples.
- **Dual Play Modes**: Switch seamlessly between **Public Solo** (no duration limit; melody-first mixdown to a single 15-key track) and **Shared Memory Duets** (configurable 60s / 30s recording window for layered solo overdubs).
- **Lossless Track Arrangement & Melody-to-Drum**: The `.skyduet` v1.1 format separates original `sourceNotes` from dynamic mapping rules. Split, duplicate, merge, or delete tracks freely, and hot-swap between 4 mapping modes: `melody_15key`, `pitched_8key`, `gm_drum_8key`, and `melody_to_drum_8key` (play a full melody line on an 8-key drum).
- **Automatic Highlight Picker**: Scores candidate slices by melodic density, chorus self-similarity, multi-track richness, and phrase boundaries to surface the Top 3 clips within your Shared Memory window.
- **Pitch-Based Scene Key Calibration & Loopback Auto-Sync**: Uses YIN pitch detection and narrowband harmonic onset detection via system key input and WASAPI audio loopback to identify the current realm key and lock overdub tracks in sync, without reading or injecting into game memory.
- **Dual-Window Bilingual Desktop UI**: Built with Tauri 2, React, TypeScript, and Tailwind CSS. Supports System / Light / Dark themes, real-time **English / 简体中文** switching (synchronized across both the main Studio window and the in-game 3-state click-through overlay).
- **Local Project Workflow, In-App Updates & Redacted Feedback**: Copy the local `.skyduet` path directly from Studio and safely hot-reload edits from disk (preserving in-memory state if the file is malformed) for external editors or local AI tools; check GitHub Releases directly inside the app (with an optional Alpha pre-release channel), verify downloaded installers against `SHA256SUMS.txt`, and launch upgrades in place; generate redacted diagnostic reports and submit GitHub Issues via browser pre-fill or an optional local PAT.

## Security & Privacy

- **No Memory Reading or Injection**: Operates strictly through OS-level keyboard input simulation and audio loopback without touching game memory or game files.
- **Offline Local AI Processing**: The V2 audio stem-separation and transcription pipeline runs locally in an isolated environment without uploading your audio or score files.
- **Automatic Path & Token Redaction**: Diagnostic reports automatically redact local user directories to `%USERPROFILE%` / `$HOME`, along with GitHub tokens and Bearer credentials.
- **Isolated Secret Storage**: The optional GitHub Fine-grained PAT is saved exclusively in a standalone `github_token.secret` file under the data directory, not written to `settings.json` or runtime logs.

## Repository Layout

```text
sky-duet/
├── docs/                  # Research notes, data dictionary, PRD V1.0, UI spec, architecture & verification reports
├── THIRD_PARTY_NOTICES.md # Third-party asset attributions and license notices (including bundled instrument icons)
├── data/instruments.json  # 37 built-in playable Sky instrument profiles (extensible at runtime with custom instruments and local icons)
├── crates/
│   ├── skyduet-core/      # OS-agnostic pure Rust engine (arrangement, transposition, highlights, DSP, offline WAV synth)
│   └── skyduet-platform/  # Cross-platform scheduler, SafeKeyGuard, Auto-Sampler, and Windows SendInput/WASAPI drivers
├── plugins/
│   └── audio-transcriber/ # Offline AI stem-separation & transcription Sidecar scripts and unit tests
└── apps/desktop/          # Tauri 2 + React desktop workbench and 3-state in-game overlay
```

## Development & Running Locally

### 1. Run Core, Platform & Offline Plugin Tests (macOS / Windows)

```bash
cargo test --workspace
python3 -m unittest discover -s plugins/audio-transcriber/tests -v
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
- Before opening a PR, run `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`, `python3 -m unittest discover -s plugins/audio-transcriber/tests -v`, and `cd apps/desktop && pnpm build`. See [CONTRIBUTING.en.md](CONTRIBUTING.en.md) for full guidelines.
