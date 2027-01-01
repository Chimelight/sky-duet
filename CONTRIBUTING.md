简体中文 | [English](CONTRIBUTING.en.md)

# Contributing to SkyDuet

感谢对 **SkyDuet** 的关注与支持。本项目面向《光·遇》（Sky: Children of the Light）Steam PC 端，坚持规范工程流程与非侵入式设计原则。

## 一、开发前提与首次配置

- Rust stable（建议通过 `rustup` 安装，遵循根目录 `rust-toolchain.toml`）
- Node.js 22+ 与 `pnpm` 9+
- Python 3（仅需标准库，用于运行 `skills/skyduet-arranger/` 编曲 Skill 单元测试）
- 如需在 Windows 实机联调 `SendInput` 与 WASAPI 回环，使用 Windows 10/11 64 位环境

首次克隆仓库后，在 `apps/desktop` 执行 `pnpm install` 时，`package.json` 中的 `prepare` 脚本会自动配置 `git config core.hooksPath .githooks`，无需手工记忆 Hook 命令（若仅修改 Rust 或文档而不安装前端依赖，可手动运行一次 `git config core.hooksPath .githooks`）。

为避免提交历史暴露个人邮箱，建议配置 GitHub noreply 邮箱，并在 GitHub 账号设置（Settings → Emails）开启服务端邮箱隐私保护（*Keep my email addresses private* 与 *Block command line pushes that expose my email*）：

```bash
# 配置 GitHub noreply 邮箱（示例格式）
git config user.email "<id>+<username>@users.noreply.github.com"
```

> 说明：仓库 CI 不会硬性拦截外部贡献者的提交邮箱，但推荐统一使用 GitHub noreply 地址保护个人隐私。

## 二、本地开发与检查

```bash
# 1. 运行治理校验脚本自测与外置编曲 Skill Python 单测
node scripts/check-commit-msg.mjs --self-test
node scripts/check-pr-governance.mjs --self-test
node scripts/check-issue-governance.mjs --self-test
python3 -m unittest discover -s skills/skyduet-arranger/tests -v

# 2. 运行全量 Rust 单元测试
cargo test --workspace

# 3. 格式与静态检查
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings

# 4. 前端依赖安装（同时自动启用 .githooks）、构建、单测覆盖率与 Playwright E2E 测试
cd apps/desktop && pnpm install && pnpm build && pnpm test:coverage && pnpm test:e2e

# 5. 启动 Tauri 2 本地开发窗口
cd apps/desktop && pnpm tauri dev
```

### Windows 桌面端真机主动巡检

在改动窗口生命周期、跨窗同步、本地持久化、诊断脱敏或双语界面后，可在 Windows 上对编译后的桌面可执行文件运行 WebView2 CDP 主动巡检：

```bash
# 1. 无头自检（校验参数解析、i18n 漏键过滤、隐私脱敏检测与仓库路径解析，不启动界面、不读写 AppData）
cd apps/desktop && pnpm test:desktop:win:self-test

# 2. 构建无打包的桌面二进制并运行实机主动巡检
cd apps/desktop && pnpm tauri build --no-bundle
cd apps/desktop && pnpm test:desktop:win
```

- **数据隔离与保护**：巡检进程通过系统临时目录（`os.tmpdir()`）完全隔离 `SKYDUET_DATA_DIR` 与 `WEBVIEW2_USER_DATA_FOLDER`，绝不触碰用户真实的 `%APPDATA%\com.chimelight.skyduet` 或其他正在运行的 `skyduet-desktop.exe` 实例；结束或收到 `SIGINT`/`SIGTERM` 中断时自动清理临时巡检目录。
- **验证边界**：该巡检与手动触发的 `Windows Desktop Proactive Audit` 工作流覆盖真实 Tauri + WebView2 运行时、跨窗同步、重启持久化、诊断脱敏、双语与图鉴图标加载、8 轮资源稳定性及多状态退出（零残留进程）；但无法替代在 Windows 本机开启《光·遇》后的联机实测（如游戏内 WASAPI 回环自动采音、前台窗口聚焦与 `SendInput` 硬件按键投递、游戏前台全局热键响应）。

## 三、Commit 规范、署名与分支协作

- **中文为主的 Conventional Commits**：Commit 与 PR 标题采用 `<type>(<scope>): <简体中文描述>` 或 `<type>: <简体中文描述>`（英文半角冒号后保留一个空格），便于阅读并配合 `git-cliff` 生成更新日志。
  - **描述规则**：核心描述 `4..=100` 字符、整行 `<= 120` 字符、句末不带 `.` 或 `。`；以简体中文为主，允许自然夹带英文技术术语、专有名词、平台/按键名或代码标识符，**禁止纯英文描述**；支持破坏性变更标记 `!`、开发期临时提交 `fixup!` / `squash!` / `amend!`、Git 自动生成的 `Merge` / `Revert`，以及 PR Squash Merge 末尾的 `(#编号)`。
  - **允许的 Type（10 个）**：`feat`、`fix`、`perf`、`refactor`、`docs`、`test`、`ci`、`chore`、`build`、`style`。
  - **纯模块 Scope 白名单（8 个，仅单个，可省略）**：`core`、`tauri`、`ui`、`ai`、`audio`、`i18n`、`deps`、`release`（`docs:`、`test:`、`ci:` 直接省略 scope，不与 type 重叠）。
  - **示例**：`fix(ui): 修复弹窗按 Esc 无法关闭`、`feat(tauri): 新增 Windows 悬浮窗串行创建保护`、`docs: 更新说明`。
- **Author 署名与隐私红线**：
  - 统一推荐使用 GitHub noreply 邮箱（`<id>+<username>@users.noreply.github.com`），不另造 AI 专用假邮箱；AI 协助参与时统一附标准 trailer：`Co-authored-by: <模型名>[-<档位>]@<工具名> <noreply@<提供方域名>>`（如 `Co-authored-by: Gemini-Neon-High@Antigravity <noreply@google.com>`，未知档位时据实填写，不编造）；维护者已在 GitHub 账号端开启防邮箱泄露，CI 不硬卡外部贡献者邮箱。
  - **严禁本机绝对路径泄露**：禁止在提交信息、代码、测试或文档中写入包含真实用户名的 macOS / Linux / Windows 本机绝对用户路径，统一使用仓库相对路径、`$HOME` 或 `%USERPROFILE%`。
- **Hook 自动生效与分支协作**：
  - `apps/desktop/package.json` 的 `prepare` 脚本会在 `pnpm install` 时自动运行 `scripts/setup-githooks.mjs` 配置 `core.hooksPath .githooks`，通过 `.githooks/commit-msg` 调用 `node scripts/check-commit-msg.mjs --file "$1"` 进行本地提醒与拦截。
  - 日常协作优先走「**功能/修复分支 + PR Squash Merge**」：开发分支内允许 `fixup!` / `squash!` / `amend!` 等临时整理提交，云端 CI（`.github/workflows/ci.yml` 中的 `governance-check` job）在 PR 阶段校验 PR 标题（`--title`），并在合入 `main` 时校验最终提交范围（`--range`）与路径隐私。
- **分支命名约定（推荐）**：
  - 统一复用上述 10 个 Commit Type，推荐格式为 `<type>/<slug>` 或 `<type>/issue-<N>-<slug>`（`<slug>` 使用小写字母、数字与短横线，正则 `^(feat|fix|perf|refactor|docs|test|ci|chore|build|style)/[a-z0-9]+(?:-[a-z0-9]+)*$`），例如 `docs/issue-68-branch-convention`、`fix/overlay-drag-sync`；无需额外使用 `feature/`、`bugfix/` 或 AI 工具前缀。
  - 明确豁免 `main`、自动化 Bot 分支（`dependabot/*`、`renovate/*`、`pre-commit-ci-*`、`copilot/*`、`revert-*`）以及外部 Fork PR（包括 GitHub 网页端自动生成的 `patch-*` 分支）。
  - 云端 CI（`governance-check`）仅对本仓内部分支输出非阻塞提醒（`::warning::`），绝不阻断外部贡献者的 Fork PR。

## 四、Issue 分级流程与 PR 规范

- **表单驱动标签，正文只写现象**：新建 Issue 时不再要求标题强加 `[Bug]: ` / `[Feat]: ` 前缀，类型标签（`bug` / `enhancement`）与模块标签（`area:*`）由 Issue 表单自动驱动；标题简明直述即可。正文只记录背景与现象、环境版本、复现步骤、期望行为与脱敏日志，请勿在提单正文里提前写入根因定位或代码改法。
- **复杂度分级**：
  - **简单 Bug / 明确小改动**：黑盒提单后可直接修复，在 PR / 提交中通过 `Fixes #<N>` 附简短改动与验证说明直接关单，不强制撰写初诊报告。
  - **复杂 Bug / 跨端并发 / 调研型 Issue**：走完整只读诊断与方案确认流程（固定三级标题：`### Issue 概要`、`<details><summary>展开关键证据</summary>`、`### 根因判断与技术方案`、`### 验收标准`），确认后再修改代码；超过 1 轮探索的长周期深度调研请沉淀至 `docs/`，在 Issue 仅贴精简结论与文档链接。
- **多 Agent 四角色隔离摘要**：使用 AI 协作时，严格隔离四个角色上下文——**提单（Reporter）**黑盒只写现象不看源码；**分析/诊断（Investigator）**仅复杂 Issue 在独立只读会话输出根因与方案；**修复（Implementer）**新开会话写代码、补测试、提 PR，不改原 Issue 定性、不事后补刷初诊；**审校/验收（Reviewer）**在干净的新上下文仅凭「原 Issue + PR Diff + 测试结果」独立验收。完整细则见 [`AGENTS.md`](AGENTS.md) 与 [`.agents/skills/issue-diagnosis/SKILL.md`](.agents/skills/issue-diagnosis/SKILL.md)。
- **双语同步、独立审校与结单**：改动用户可见 UI 文案时，同步维护简体中文（`zh-CN`）与英文（`en-US`）双语词典，保持键位与语义对等、避免硬编码遗漏；双语文案、仓库文档与关键回归测试在提交前需经干净上下文独立审校。提交或 PR 使用 `Fixes #<N>` / `Closes #<N>` 关联 Issue，待本地测试与云端 CI（含 `governance-check`）全绿后完成关单，并核验无残留 `status: needs-logs` / `triage: needs-diagnosis` 标签。
- **乐器元数据与非侵入式底线**：涉及《光·遇》乐器元数据更新（`data/instruments.json`）时，请注明是否在 Steam 实机验证及对应游戏版本；乐器是否支持延音（`supportsSustain`）为固定属性且不得被自动采音覆写。严禁提交任何游戏客户端解包音频素材、内存读写或进程注入代码；仓库附带的游戏内乐器图标仅通过公开 Wiki 署名引用，具体来源与许可信息见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
