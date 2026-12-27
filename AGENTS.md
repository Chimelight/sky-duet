# SkyDuet 仓库工程契约（L0 唯一权威入口）

更新：2026-12-27

本文件是 `SkyDuet` 在任意开发设备（macOS / Windows）与任意 AI 编程工具下的唯一顶层工程规范入口（`CLAUDE.md` 直接指向本文件）。动手前先按路由表加载对应 Skill，避免依赖对话记忆或零散猜测。

## 1. 仓库结构与按需路由表

```text
sky-duet/
├── AGENTS.md                 # L0 跨设备唯一权威入口（CLAUDE.md 通过 @AGENTS.md 引用）
├── .agents/skills/           # 专项工程工作流 Skill（按需加载）
├── .githooks/                # 本地 Git Hook（commit-msg 提交格式与隐私校验）
├── scripts/                  # 仓库级工程治理脚本（check-commit-msg.mjs 等）
├── docs/                     # 产品规格、音乐数据字典、UI 规范、架构 ADR 与验收报告
├── data/instruments.json     # 内置 37 款《光·遇》可演奏乐器基线画像
├── crates/
│   ├── skyduet-core/         # 平台无关纯 Rust 核心引擎（MIDI/SkyJSON、分合轨、移调、Highlight、DSP、离线合成）
│   └── skyduet-platform/     # 跨平台调度器、SafeKeyGuard、自动采音器、Windows SendInput 与 WASAPI 驱动
├── plugins/audio-transcriber/# 离线 AI 音频分轨与扒谱 Sidecar 插件及单元测试
└── apps/desktop/             # Tauri 2 + React 18 + TypeScript + Tailwind CSS v4（主工作台 + 三态悬浮窗）
```

| 任务场景 | 必读入口 |
| :--- | :--- |
| GitHub Issue 建单、源码初诊、实现派发与结单 | [`.agents/skills/issue-diagnosis/SKILL.md`](.agents/skills/issue-diagnosis/SKILL.md) |
| Tauri 2 / Rust 并发防死锁、IPC 超时、窗口生命周期与测试防漏 | [`.agents/skills/tauri-engineering-guard/SKILL.md`](.agents/skills/tauri-engineering-guard/SKILL.md) |
| `.skyduet` v1.1 乐谱体检、降噪、量化与光遇多轨编配精修 | [`.agents/skills/skyduet-arrange-polish/SKILL.md`](.agents/skills/skyduet-arrange-polish/SKILL.md) |
| 本地环境搭建、双语贡献规范与 Windows 实机巡检说明 | [`CONTRIBUTING.md`](CONTRIBUTING.md) / [`CONTRIBUTING.en.md`](CONTRIBUTING.en.md) |
| 产品总纲、路线图与架构设计文档 | [`docs/SkyDuet_00_项目总纲与路线图.md`](docs/SkyDuet_00_项目总纲与路线图.md) |

## 2. 项目硬不变量与实机锁定事实

以下约束为全仓红线，任何改动不得破坏：

- **严格非侵入式边界**：绝不读写游戏进程内存或注入 DLL。所有游戏按键输入必须通过标准 Win32 `SendInput`（扫描码模式）执行，并配合 `SafeKeyGuard` 追踪已按下按键，确保暂停、失焦或急停时零卡键。
- **核心引擎平台无关**：`crates/skyduet-core` 绝不依赖 Windows 或 macOS 专属 API，保证编配、映射与 DSP 算法在任意平台均可独立单测。
- **无损轨道模型（`.skyduet` v1.1）**：导入的原始音符必须始终保留在 `sourceNotes` 中，与动态映射规则（`melody_15key`、`pitched_8key`、`gm_drum_8key`、`melody_to_drum_8key`）解耦。
- **真实采样优先与素材合规**：本地试听优先加载自动采音生成的 `user_samples/<instrument_id>/key_XX.wav`，未采音时回退内置 Web Audio 合成；严禁向仓库提交任何游戏客户端解包音频素材（内置乐器图标仅通过公开 Wiki 署名引用，见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)）。
- **Steam 国际服 8 键固定键位（实机锁定）**：8 键乐器与鼓轨的 Steam 国际服默认键位固定为 `["Y", "U", "I", "O", "P", "H", "J", "K"]`，不得私自更改默认顺序。
- **乐器延音支持为固定属性（实机锁定）**：全部内置与自定义乐器的是否支持延音（`supportsSustain`）均为固定属性；Auto-Sampler 自动采音流程不得探测该属性，也不得覆写 `instrument_overrides.json` 中的延音标记。
- **强制 Gemini Helium 独立盲审门禁**：任何面向用户的双语文案（`apps/desktop/src/locales/zh-CN.json` / `en-US.json`）、仓库文档（含 `README*`、`CONTRIBUTING*`、`AGENTS.md`、`CHANGELOG.md` 与 Skill）以及关键 UX / 回归测试变更，提交前必须派发独立只读 **Gemini Helium** 子任务完成盲审，整改复验通过后方可提交。
- **主控与子任务职责分离**：主控负责架构边界、接口契约、Issue 初诊、并行派发与独立验收；具体代码与测试实现委派给文件边界清晰的 Subagent。

## 3. Commit 规范、署名隐私与本地 Hook

### 3.1 英文 Conventional Commits

- **格式**：`<type>(<scope>): <english description>`（允许省略 `(<scope>)`）。
- **描述规则**：纯英文，长度 `8..=100` 字符，句末不加句号，**严禁包含中文字符**。
- **允许的 Type（10 个）**：`feat`、`fix`、`perf`、`refactor`、`docs`、`test`、`ci`、`chore`、`build`、`style`。
- **固定 Scope 白名单（10 个，仅允许单个 scope，可省略）**：`core`、`platform`、`desktop`、`ui`、`ai`、`i18n`、`docs`、`test`、`ci`、`release`。
- **合规示例**：
  - `feat(ui): add per-key audition modal in instrument atlas`
  - `fix(platform): serialize overlay window creation on windows`
  - `docs: align repository governance and contributing guides`

### 3.2 Author 署名与隐私红线

- **统一使用 GitHub noreply 邮箱**：维护者在 macOS / Windows 跨设备提交统一配置 `43011884+Chimelight@users.noreply.github.com`（外部贡献者使用自己的 `<id>+<username>@users.noreply.github.com`）；AI 协助提交可附加 `Co-authored-by` 或使用 `.local` 内部地址。
- **严禁个人私人邮箱**：禁止在 Git 提交记录中使用个人私人邮箱域名（如 `gmail.com`、`qq.com`、`163.com`、`outlook.com`、`icloud.com` 等）。
- **严禁本机绝对用户路径泄露**：禁止在提交信息、源码、测试或文档中写入包含真实用户名的 macOS / Linux / Windows 本机绝对用户路径；一律使用仓库相对路径、`$HOME` 或 `%USERPROFILE%`。

### 3.3 本地 Git Hook 一键启用（首次克隆或换机必做）

首次克隆仓库或在任意新设备（macOS / Windows）同步后，先执行一次：

```bash
git config core.hooksPath .githooks
git config user.email "43011884+Chimelight@users.noreply.github.com"
```

`.githooks/commit-msg` 内部调用 `node scripts/check-commit-msg.mjs --file "$1"` 进行本地拦截；推送与 PR 时，云端 `.github/workflows/ci.yml` 的 `governance-check` job 会执行同等强校验。

## 4. GitHub Issue 生命周期与回复铁律

完整操作模板与审查细则见 [`.agents/skills/issue-diagnosis/SKILL.md`](.agents/skills/issue-diagnosis/SKILL.md)，以下为必须遵守的硬规则：

1. **建单在先且正文只写现象**：所有需求、缺陷、文档与测试任务均从 GitHub Issue 起步；标题必须以 `[Bug]: `、`[Feat]: `、`[Docs]: ` 或 `[Test]: ` 开头；正文只写「背景与现象 / 环境版本 / 期望行为 / 日志（如有）」，**严禁在提单正文里提前写入根因定位或代码改法**。
2. **先初诊后动码（严禁事后补刷）**：建单后必须先在评论区按固定三级标题格式（`### Issue 概要`、`<details><summary>展开关键证据</summary>`、`### 根因判断与技术方案`、`### 验收标准`）回写初诊报告，并将标签从 `triage: needs-diagnosis` 切换为 `triage: ready`，经确认后再改代码；严禁先写代码再补初诊。
3. **表达克制与长调研节制**：行文平实克制，不堆感叹号与渲染词，不在评论区使用 `---` 分隔线或混用 `##` / `### 1.` 标题层级；超过 1 轮探索的长周期深度调研禁止在评论区连刷数千字长文，须汇总落盘至 `docs/` 并在 Issue 贴精简阶段结论与文档链接。
4. **并行推进与统一结单**：互不依赖的 Issue 并行推进；待本地 4 层自动化测试、Gemini Helium 盲审与云端 CI 全绿后，使用统一精简结单模板回写 Commit 永久链接、CI Run 链接、改动要点与验证结果，并通过 `Closes #<N>` 关联关单，关单后确认无残留 `status: needs-logs` 或 `triage: needs-diagnosis`。

## 5. 验证命令清单与发布门禁

提交或发起 PR 前按改动范围执行以下校验（全量交付须 4 层测试与治理自测全绿）：

```bash
# 1. 工程治理校验脚本自测
node scripts/check-commit-msg.mjs --self-test

# 2. Rust 格式、Clippy 静态检查与全量单元测试
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# 3. 离线 AI 音频扒谱插件单元测试
python3 -m unittest discover -s plugins/audio-transcriber/tests -v

# 4. 前端类型检查、构建、单测覆盖率（>= 75%）与 Playwright E2E
cd apps/desktop && pnpm build && pnpm test:coverage && pnpm test:e2e

# 5. Windows 桌面端真机主动巡检（先跑无头自检，再在 Windows 实机执行）
cd apps/desktop && pnpm test:desktop:win:self-test
cd apps/desktop && pnpm tauri build --no-bundle && pnpm test:desktop:win
```

- **日常 CI 门禁**：推送与 PR 受 `.github/workflows/ci.yml` 约束，覆盖 `governance-check`、前端构建/覆盖率/E2E、`ubuntu-latest` + `windows-latest` Python 插件测试及 `windows-latest` + `macos-latest` Rust 检查测试。
- **Windows 真机主动巡检**：改动窗口生命周期、跨窗同步、本地持久化、诊断脱敏或双语界面后，可在 Windows 本机执行 `pnpm test:desktop:win` 或手动触发 `.github/workflows/windows-desktop-audit.yml`；游戏内 WASAPI 回环采音与 `SendInput` 联调仍需在 Windows 本机开启《光·遇》完成实机冒烟。
- **版本发布**：推送语义化 Tag（如 `v0.2.0-alpha.1`）或手动触发 `.github/workflows/release.yml`，自动产出 Windows NSIS 安装包（`.exe`）、便携压缩包（`.zip`）与 `SHA256SUMS.txt`，并由 `git-cliff`（[`cliff.toml`](cliff.toml)）生成更新日志。
