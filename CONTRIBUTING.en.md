[简体中文](CONTRIBUTING.md) | English

# Contributing to SkyDuet

Thank you for your interest in **SkyDuet**. This project is built for *Sky: Children of the Light* on Steam PC and follows disciplined engineering practices and a non-invasive design.

## 1. Prerequisites & First-Time Setup

- Rust stable (recommended via `rustup`, following the root `rust-toolchain.toml`)
- Node.js 22+ and `pnpm` 9+
- Python 3 (standard library only, for running `skills/skyduet-arranger/` unit tests)
- Windows 10/11 (64-bit) if you need live integration testing for Win32 `SendInput` and WASAPI audio loopback

After cloning the repository, running `pnpm install` under `apps/desktop` automatically invokes the `prepare` script in `apps/desktop/package.json` to set `git config core.hooksPath .githooks`—no manual hook command to remember (if you only touch Rust or docs without installing frontend dependencies, you can run `git config core.hooksPath .githooks` manually).

To avoid exposing personal email addresses in Git history, we recommend configuring a GitHub noreply email and enabling GitHub's server-side email privacy protection (*Keep my email addresses private* and *Block command line pushes that expose my email* under GitHub Settings → Emails):

```bash
# Configure a GitHub noreply email (example format)
git config user.email "<id>+<username>@users.noreply.github.com"
```

> Note: Repository CI does not hard-block external contributors' author emails, though using a GitHub noreply address is strongly recommended for privacy.

## 2. Local Development & Checks

```bash
# 1. Run governance checker self-tests and arranger skill Python unit tests
node scripts/check-commit-msg.mjs --self-test
node scripts/check-pr-governance.mjs --self-test
node scripts/check-issue-governance.mjs --self-test
python3 -m unittest discover -s skills/skyduet-arranger/tests -v

# 2. Run all Rust workspace unit tests
cargo test --workspace

# 3. Run formatting and lint checks
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings

# 4. Install frontend deps (also auto-enables .githooks), build, test coverage, and Playwright E2E
cd apps/desktop && pnpm install && pnpm build && pnpm test:coverage && pnpm test:e2e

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

- **Data isolation & safety**: The audit runs against fully isolated temporary `SKYDUET_DATA_DIR` and `WEBVIEW2_USER_DATA_FOLDER` directories under `os.tmpdir()`. It never touches the user's real `%APPDATA%\com.chimelight.skyduet` or unrelated running `skyduet-desktop.exe` instances, and automatically removes its temporary directories on exit or `SIGINT`/`SIGTERM`.
- **Verification scope**: This audit (and the manual `Windows Desktop Proactive Audit` workflow) covers the compiled Tauri + WebView2 runtime, cross-window sync, restart persistence, diagnostic redaction, bilingual and Atlas icon checks, 8-cycle resource stability, and multi-state clean exit (zero lingering processes). It does not replace local live testing with *Sky* running for in-game WASAPI loopback auto-sampling, game-window focus and `SendInput` key delivery, or global hotkey handling while the game holds foreground focus.

## 3. Commit Convention, Attribution & Branch Workflow

- **Chinese-first Conventional Commits**: Commit subjects and PR titles follow `<type>(<scope>): <简体中文描述>` or `<type>: <简体中文描述>` (ASCII colon followed by a single space) for readability and automated `git-cliff` release notes.
  - **Description rules**: Core description `4..=100` characters, full subject `<= 120` characters, no trailing `.` or `。`. Write the summary primarily in Simplified Chinese; naturally mixing English technical terms, proper nouns, platform/key names, or code identifiers is allowed, while **pure-English descriptions are rejected**. Breaking-change markers (`!`), local `fixup!` / `squash!` / `amend!` commits, Git-generated `Merge` / `Revert` titles, and PR Squash Merge trailing `(#<N>)` references are supported.
  - **Allowed types (10)**: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `ci`, `chore`, `build`, `style`.
  - **Pure-module scope allowlist (8, single scope only, optional)**: `core`, `tauri`, `ui`, `ai`, `audio`, `i18n`, `deps`, `release` (omit scope for `docs:`, `test:`, and `ci:` instead of repeating the type).
  - **Examples**:
    - `fix(ui): 修复弹窗按 Esc 无法关闭` *(fix modal not closing on Esc)*
    - `feat(tauri): 新增 Windows 悬浮窗串行创建保护` *(add serialized Windows overlay creation guard)*
    - `docs: 更新说明` *(update documentation)*
- **Author attribution & privacy rules**:
  - Use a GitHub noreply email (`<id>+<username>@users.noreply.github.com`) and do not invent fake AI-only author emails; record AI assistance with a standard trailer: `Co-authored-by: <Model>[-<Tier>]@<Tool> <noreply@<provider-domain>>` (e.g., `Co-authored-by: Gemini-Neon-High@Antigravity <noreply@google.com>`; state only the known model/tool without guessing). Maintainers enforce email privacy at the GitHub account level, and CI does not hard-block external contributors' author emails.
  - **No local absolute user paths**: Never include local absolute user home paths containing real usernames (on macOS, Linux, or Windows) in commit messages, code, tests, or documentation. Always use repository-relative paths, `$HOME`, or `%USERPROFILE%`.
- **Automatic Git hooks & branch workflow**:
  - Running `pnpm install` in `apps/desktop` triggers `prepare` (`scripts/setup-githooks.mjs`) to configure `core.hooksPath .githooks`, enabling `.githooks/commit-msg` (`node scripts/check-commit-msg.mjs --file "$1"`).
  - Prefer **feature/fix branches + PR Squash Merge**: intermediate `fixup!` / `squash!` / `amend!` commits are allowed on working branches, while cloud CI (`governance-check` in `.github/workflows/ci.yml`) validates PR titles (`--title`) on pull requests and final commit ranges (`--range`) plus local path leak checks when merged into `main`.
- **Branch naming convention (recommended)**:
  - Reuse the 10 Commit Types above with `<type>/<slug>` or `<type>/issue-<N>-<slug>` (lowercase alphanumeric kebab-case `<slug>`, matching `^(feat|fix|perf|refactor|docs|test|ci|chore|build|style)/[a-z0-9]+(?:-[a-z0-9]+)*$`), e.g., `docs/issue-68-branch-convention` or `fix/overlay-drag-sync`. Avoid redundant prefixes such as `feature/`, `bugfix/`, or AI tool names.
  - Exempted branches: `main`, automated bot branches (`dependabot/*`, `renovate/*`, `pre-commit-ci-*`, `copilot/*`, `revert-*`), and external fork PRs (including GitHub web-edited `patch-*` branches).
  - Cloud CI (`governance-check`) emits a non-blocking `::warning::` reminder for same-repository branches only and never blocks external fork contributions.

## 4. Issue Workflow & Pull Request Guidelines

- **Form-driven labels, symptoms only**: Issue titles no longer require mandatory `[Bug]: ` or `[Feat]: ` prefixes—GitHub Issue forms automatically attach type labels (`bug` / `enhancement`) and dropdowns drive module labels (`area:*`). Write a plain, clear title and keep the issue body strictly to background/symptoms, environment version, reproduction steps, expected behavior, and redacted logs; do not pre-fill root-cause analysis or code changes.
- **Complexity tiering**:
  - **Simple bugs & clear small changes**: Open a black-box symptom issue, implement the fix directly, and close via `Fixes #<N>` with a brief note—no formal diagnosis report is required.
  - **Complex bugs, cross-platform concurrency & research issues**: Run a full read-only diagnosis (`### Issue 概要`, `<details><summary>展开关键证据</summary>`, `### 根因判断与技术方案`, `### 验收标准`) and confirm the plan before modifying code. Archive multi-round deep technical investigations under `docs/` and post only concise conclusions with links in the Issue.
- **Four-role AI collaboration & context isolation**: When collaborating with AI agents, isolate four distinct roles—**Reporter** (black-box symptoms only, no source reading), **Investigator** (complex issues only, isolated read-only session producing root cause and plan), **Implementer** (fresh session writing code, tests, and PR without altering the issue scope or backfilling diagnosis), and **Reviewer** (clean context given only the original Issue, PR Diff, and test results). See [`AGENTS.md`](AGENTS.md) and [`.agents/skills/issue-diagnosis/SKILL.md`](.agents/skills/issue-diagnosis/SKILL.md) for full rules.
- **Bilingual parity, independent review & closeout**: When modifying user-facing UI copy, update both Simplified Chinese (`zh-CN`) and English (`en-US`) locale dictionaries with matching keys and equivalent meaning, avoiding hardcoded strings. User-facing copy, repository documentation, and key regression tests require an independent clean-context review before submission. Link commits and PRs with `Fixes #<N>` or `Closes #<N>`; once local checks and CI (including `governance-check`) are green, close the issue and confirm no stale `status: needs-logs` or `triage: needs-diagnosis` labels remain.
- **Instrument metadata & non-invasive boundary**: When updating *Sky* instrument metadata (`data/instruments.json`), note whether changes were verified live on Steam and specify the game version. Each instrument's `supportsSustain` flag is a fixed property that Auto-Sampler must never probe or overwrite. Do not submit game-client extracted audio assets, memory read/write logic, or process injection code. Bundled in-game instrument icons are referenced with attribution from the public Sky Wiki; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for sources and license notices.
