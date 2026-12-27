[简体中文](CONTRIBUTING.md) | English

# Contributing to SkyDuet

Thank you for your interest in **SkyDuet**. This project is built for *Sky: Children of the Light* on Steam PC and follows disciplined engineering practices and a non-invasive design.

## 1. Prerequisites & First-Time Setup

- Rust stable (recommended via `rustup`, following the root `rust-toolchain.toml`)
- Node.js 22+ and `pnpm` 9+
- Python 3.11+ (optional, for running offline AI audio-transcriber plugin unit tests)
- Windows 10/11 (64-bit) if you need live integration testing for Win32 `SendInput` and WASAPI audio loopback

After cloning the repository or syncing on any machine (macOS / Windows), run the one-time local Git hook and privacy email setup:

```bash
# 1. Enable the repository commit-msg hook (runs: node scripts/check-commit-msg.mjs --file "$1")
git config core.hooksPath .githooks

# 2. Use a GitHub noreply email to avoid exposing personal email addresses in commit history
git config user.email "<id>+<username>@users.noreply.github.com"
```

## 2. Local Development & Checks

```bash
# 1. Run the commit governance and privacy checker self-test
node scripts/check-commit-msg.mjs --self-test

# 2. Run all Rust workspace unit tests
cargo test --workspace

# 3. Run offline AI audio-transcriber plugin unit tests
python3 -m unittest discover -s plugins/audio-transcriber/tests -v

# 4. Run formatting and lint checks
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings

# 5. Run frontend production build, unit test coverage, and Playwright E2E tests
cd apps/desktop && pnpm install && pnpm build && pnpm test:coverage && pnpm test:e2e

# 6. Launch the local Tauri 2 development window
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

## 3. Commit Convention & Privacy Rules

- **English Conventional Commits**: All commit subjects and PR titles must be in English using `<type>(<scope>): <english description>` (the `(<scope>)` part is optional) so `git-cliff` can generate clean release notes.
  - **Description rules**: `8..=100` characters, no trailing period, and no Chinese characters.
  - **Allowed types (10)**: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `ci`, `chore`, `build`, `style`.
  - **Fixed scope allowlist (10, single scope only, optional)**: `core`, `platform`, `desktop`, `ui`, `ai`, `i18n`, `docs`, `test`, `ci`, `release`.
  - **Examples**: `feat(ui): add per-key audition modal in instrument atlas`, `fix(platform): serialize overlay window creation on windows`, `docs: align bilingual contributing guide`.
- **Author attribution & email privacy**: Use a GitHub noreply email (`<id>+<username>@users.noreply.github.com`). AI-assisted commits may include `Co-authored-by` trailers or `.local` internal addresses. **Never** commit with personal email domains (such as `gmail.com`, `qq.com`, `163.com`, `outlook.com`, or `icloud.com`).
- **No local absolute user paths**: Never include local absolute user home paths containing real usernames (on macOS, Linux, or Windows) in commit messages, code, tests, or documentation. Always use repository-relative paths, `$HOME`, or `%USERPROFILE%`.
- **Dual automated enforcement**: Locally, `git config core.hooksPath .githooks` activates `.githooks/commit-msg` to block non-compliant commits; on GitHub, the `governance-check` job in `.github/workflows/ci.yml` enforces the same rules on pushes and PRs.

## 4. Issue Lifecycle & Pull Request Guidelines

- **Issue first, symptoms only**: Every feature, bug fix, documentation update, or test initiative starts with a GitHub Issue titled with `[Bug]: `, `[Feat]: `, `[Docs]: `, or `[Test]: `. Keep the issue body strictly to background/symptoms, environment version, expected behavior, and redacted logs (if any)—do not pre-fill root-cause analysis or code changes in the opening issue body.
- **Diagnose before coding**: Before changing code, maintainers or collaborating agents post a structured diagnosis comment using the fixed H3 format (`### Issue 概要`, `<details><summary>展开关键证据</summary>`, `### 根因判断与技术方案`, `### 验收标准`) and transition the label from `triage: needs-diagnosis` to `triage: ready` for confirmation. Multi-round deep technical investigations should be archived under `docs/` with only a concise summary and document link posted in the Issue.
- **Bilingual parity, independent review & closeout**: When modifying user-facing UI copy, update both Simplified Chinese (`zh-CN`) and English (`en-US`) locale dictionaries with matching keys and equivalent meaning, avoiding hardcoded strings. User-facing copy, repository documentation, and key regression tests require an independent blind review before submission. Link commits and PRs with `Closes #<N>`; once local checks and CI (including `governance-check`) are green, post the standardized concise closeout summary (commit link, CI run link, key changes, and verification results) and confirm no stale `status: needs-logs` or `triage: needs-diagnosis` labels remain. Full workflow rules live in [`AGENTS.md`](AGENTS.md) and [`.agents/skills/issue-diagnosis/SKILL.md`](.agents/skills/issue-diagnosis/SKILL.md).
- **Instrument metadata & non-invasive boundary**: When updating *Sky* instrument metadata (`data/instruments.json`), note whether changes were verified live on Steam and specify the game version. The Steam Global 8-key layout is fixed to `["Y", "U", "I", "O", "P", "H", "J", "K"]`, and each instrument's `supportsSustain` flag is a fixed property that Auto-Sampler must never probe or overwrite. Do not submit game-client extracted audio assets, memory read/write logic, or process injection code. Bundled in-game instrument icons are referenced with attribution from the public Sky Wiki; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for sources and license notices.
