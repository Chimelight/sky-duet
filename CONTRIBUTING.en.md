[简体中文](CONTRIBUTING.md) | English

# Contributing to SkyDuet

Thank you for your interest in **SkyDuet**. This project is built for *Sky: Children of the Light* on Steam PC and follows disciplined engineering practices and a non-invasive design.

## 1. Prerequisites

- Rust stable (recommended via `rustup`, following the root `rust-toolchain.toml`)
- Node.js 22+ and `pnpm` 9+
- Python 3.11+ (optional, for running offline AI audio-transcriber plugin unit tests)
- Windows 10/11 (64-bit) if you need live integration testing for Win32 `SendInput` and WASAPI audio loopback

## 2. Local Development & Checks

```bash
# 1. Run all Rust workspace unit tests
cargo test --workspace

# 2. Run offline AI audio-transcriber plugin unit tests
python3 -m unittest discover -s plugins/audio-transcriber/tests -v

# 3. Run formatting and lint checks
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings

# 4. Run frontend type-checking and production build
cd apps/desktop && pnpm install && pnpm build

# 5. Launch the local Tauri 2 development window
cd apps/desktop && pnpm tauri dev
```

### Windows Real-Desktop Proactive Audit

After changes affecting window lifecycle, cross-window sync, local persistence, diagnostic redaction, or bilingual UI, you can run the WebView2 CDP proactive audit against the compiled Windows binary:

```bash
# 1. Headless self-test (validates CLI parsing, i18n leak filtering, privacy redaction checks, and path resolution; no GUI launch or AppData access)
cd apps/desktop && pnpm test:desktop:win:self-test

# 2. Build the unbundled desktop binary and run the live audit
cd apps/desktop && pnpm tauri build --no-bundle
cd apps/desktop && pnpm test:desktop:win
```

- **Data safety**: The script aborts immediately if an existing `skyduet-desktop.exe` process is running to protect your active session. Before launching, it snapshots core config files under `%APPDATA%\com.chimelight.skyduet`, restores them on exit or `SIGINT`/`SIGTERM`, and removes only temporary project/diagnostic files created during the audit.
- **Verification scope**: This audit (and the manual `Windows Desktop Proactive Audit` workflow) covers the compiled Tauri + WebView2 runtime, cross-window sync, restart persistence, diagnostic redaction, bilingual and Atlas icon checks, 8-cycle resource stability, and multi-state clean exit (zero lingering processes). It does not replace local live testing with *Sky* running for in-game WASAPI loopback auto-sampling, game-window focus and `SendInput` key delivery, or global hotkey handling while the game holds foreground focus.

## 3. Commits & Pull Requests

- Follow Conventional Commits for commit messages and PR titles (such as `feat(studio): ...`, `fix(win): ...`, `docs: ...`) so `git-cliff` can generate accurate release notes.
- When changing user-facing UI text, update both the Simplified Chinese (`zh-CN`) and English (`en-US`) locale dictionaries together with matching keys and equivalent meaning, avoiding hardcoded strings. User-facing copy and repository documentation changes should go through an independent review before submission to keep wording natural and consistent.
- When updating *Sky* instrument metadata (`data/instruments.json`), note whether the changes were verified live on Steam and specify the corresponding game version.
- Do not submit game-client extracted audio assets, memory read/write logic, or process injection code. Bundled in-game instrument icons are referenced with attribution from the public Sky Wiki; see `THIRD_PARTY_NOTICES.md` for sources and license notices.
