# SkyDuet 仓库工程契约（L0 唯一权威入口）

更新：2027-01-01

本文件是 `SkyDuet` 在任意设备（macOS / Windows）与任意 AI 编程工具下的唯一顶层工程规范入口（`CLAUDE.md` 直接指向本文件）。动手前先按路由表加载对应 Skill，不依赖对话记忆或猜测。

## 1. 仓库结构与按需路由表

```text
sky-duet/
├── AGENTS.md                 # L0 跨设备唯一权威入口（CLAUDE.md 引用本文件）
├── .agents/skills/           # 仓库工程治理与开发护栏 Skill（按需加载）
├── skills/skyduet-arranger/  # 外置 AI Agent 编曲 Skill 唯一真源、声学参考与 Python 单测
├── .githooks/ & scripts/     # 本地 commit-msg Hook 与工程治理脚本（check-commit-msg.mjs、check-pr-governance.mjs、check-issue-governance.mjs）
├── docs/ & data/             # 产品/架构/验收文档；data/instruments.json（37 款乐器基线）
├── crates/                   # skyduet-core（平台无关核心）/ skyduet-platform（Win32/WASAPI/调度）
└── apps/desktop/             # Tauri 2 + React 18 + TypeScript + Tailwind CSS v4（主工作台 + 悬浮窗）
```

| 任务场景 | 必读入口 |
| :--- | :--- |
| 架构边界、8 模块权威归属、Non-Goals（`NG-1`~`NG-6`）与硬不变量（`INV-1`~`INV-7`） | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) |
| GitHub Issue 分级流转、四角色隔离、合理性裁决、复杂诊断与结单 | [`.agents/skills/issue-diagnosis/SKILL.md`](.agents/skills/issue-diagnosis/SKILL.md) |
| Tauri 2 / Rust 并发防死锁、IPC 超时、窗口生命周期与测试防漏 | [`.agents/skills/tauri-engineering-guard/SKILL.md`](.agents/skills/tauri-engineering-guard/SKILL.md) |
| `.skyduet` v1.2 乐谱编曲、声学体检、预渲染与 `inbox/` 投递唯一真源（`.agents/skills/skyduet-arrange-polish/SKILL.md` 仅作兼容薄入口） | [`skills/skyduet-arranger/SKILL.md`](skills/skyduet-arranger/SKILL.md) |
| 本地环境搭建、双语贡献规范与 Windows 实机巡检说明 | [`CONTRIBUTING.md`](CONTRIBUTING.md) / [`CONTRIBUTING.en.md`](CONTRIBUTING.en.md) |
| 产品总纲、路线图与架构设计文档 | [`docs/SkyDuet_00_项目总纲与路线图.md`](docs/SkyDuet_00_项目总纲与路线图.md) |

## 2. 项目硬不变量与实机锁定事实

以下约束为全仓红线，任何改动不得破坏：

- **严格非侵入式边界**：绝不读写游戏进程内存或注入 DLL；所有游戏按键输入必须通过标准 Win32 `SendInput`（扫描码模式）执行，配合 `SafeKeyGuard` 追踪已按下按键，确保暂停、失焦或急停时零卡键。
- **核心引擎平台无关**：`crates/skyduet-core` 绝不依赖 Windows 或 macOS 专属 API，保证编配、映射与 DSP 算法在任意平台独立单测。
- **无损轨道模型（`.skyduet` v1.2）**：导入的原始音符始终保留在 `sourceNotes`，与动态映射规则（`melody_15key`、`pitched_8key`、`gm_drum_8key`、`melody_to_drum_8key`）、双场景留影槽位（120s / 60s）及 `lockOctaveShift` 解耦，同时平滑兼容旧版 v1.0 / v1.1 工程。
- **真实采样优先与素材合规**：本地试听优先加载自动采音生成的 `user_samples/<instrument_id>/key_XX.wav`，未采音时回退内置 Web Audio 合成；严禁向仓库提交任何游戏客户端解包音频素材（内置乐器图标仅通过公开 Wiki 署名引用，见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)）。
- **乐器延音支持为固定属性**：全部内置与自定义乐器的 `supportsSustain` 均为固定元数据属性；Auto-Sampler 不得探测该属性，也不得覆写 `instrument_overrides.json` 中的延音标记。
- **强制 Gemini Helium 独立审校门禁**：任何面向用户的双语文案（`apps/desktop/src/locales/zh-CN.json` / `en-US.json`）、仓库文档（`README*`、`CONTRIBUTING*`、`AGENTS.md`、`CHANGELOG.md` 与 Skill）以及关键 UX / 回归测试变更，提交前必须由干净上下文的只读 **Gemini Helium** 独立审校，整改复验通过后方可提交。
- **机器门禁优先原则**：凡能用脚本、Linter、源码契约单测或 E2E 静态拦截的红线，优先收进本地 Hook 与 CI 门禁，不只靠文档约束（完整 `NG-1`~`NG-6`、`INV-1`~`INV-7` 与机器门禁对照表见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)）。

## 3. Commit 规范、署名隐私与分支协作

### 3.1 提交格式与白名单

- **中文为主的 Conventional Commits**：
  - 格式为 `<type>(<scope>): <简体中文描述>` 或 `<type>: <简体中文描述>`（英文半角冒号后保留一个空格）。
  - 核心描述 `4..=100` 字符、整行 `<= 120` 字符、句末不带 `.` 或 `。`；须包含简体中文，允许自然夹带英文技术术语、专有名词、平台/按键名或代码标识符（如 `fix(ui): 修复弹窗按 Esc 无法关闭`、`docs: 更新说明`），**禁止纯英文描述**。
  - 放行破坏性变更 `!`、开发期 `fixup!` / `squash!` / `amend!`、Git 自动生成的 `Merge` / `Revert`，以及 PR Squash Merge 末尾的 `(#编号)`。
- **Type 白名单（10 个）**：`feat`、`fix`、`perf`、`refactor`、`docs`、`test`、`ci`、`chore`、`build`、`style`。
- **Scope 白名单（8 个纯模块，仅单个，可省略）**：`core`、`tauri`、`ui`、`ai`、`audio`、`i18n`、`deps`、`release`（`docs:` / `test:` / `ci:` 直接省略 scope，不与 type 重叠）。

### 3.2 署名隐私、Hook 与分支协作

- **Author 署名与邮箱隐私**：
  - 统一使用 GitHub noreply 邮箱（`<id>+<username>@users.noreply.github.com`），不另造 AI 专用假邮箱；AI 协助参与统一附标准 trailer：`Co-authored-by: <模型名>[-<档位>]@<工具名> <noreply@<提供方域名>>`（如 `Co-authored-by: Gemini-Neon-High@Antigravity <noreply@google.com>`，未知档位时据实写已知模型或工具名，不编造）。
  - 维护者在 GitHub 账号设置开启服务端防邮箱泄露，CI 不硬卡外部贡献者邮箱。
- **严禁本机绝对路径泄露**：禁止在提交信息、源码、测试或文档中写入包含真实用户名的 macOS / Linux / Windows 本机绝对用户路径，统一使用仓库相对路径、`$HOME` 或 `%USERPROFILE%`。
- **Hook 自动生效与 PR 流程**：
  - `apps/desktop/package.json` 的 `prepare` 脚本会在 `pnpm install` 时自动运行 `scripts/setup-githooks.mjs` 配置 `git config core.hooksPath .githooks`（`.githooks/commit-msg` 调用 `scripts/check-commit-msg.mjs`）。
  - 日常优先走「分支 + PR Squash Merge」，云端 CI（`governance-check`）在 PR 阶段校验 `--title`、经 `scripts/check-pr-governance.mjs` 联合扫描 PR 标题/正文与全部 PR commits 的关单关键字一致性（拦截未批准的 `triage: needs-diagnosis` 单、`duplicate` / `wontfix` / `not_planned` 目标及与 `Related to` 冲突）与公开文本内部代号分级检查，并在全仓扫描本机绝对路径及公开文档硬编码私人邮箱/具体数字 noreply ID。
- **Git 分支命名约定**：
  - 复用上述 10 个 Commit Type，推荐格式为 `<type>/<slug>` 或 `<type>/issue-<N>-<slug>`（小写 kebab-case，正则 `^(feat|fix|perf|refactor|docs|test|ci|chore|build|style)/[a-z0-9]+(?:-[a-z0-9]+)*$`）；不引入 `feature/`、`bugfix/` 或 AI 工具前缀（归属由 `Co-authored-by` 承担）。
  - 明确豁免 `main`、自动化 Bot 分支（`dependabot/*`、`renovate/*`、`pre-commit-ci-*`、`copilot/*`、`revert-*`）以及外部 Fork PR（含 GitHub Web 端 `patch-*`）。
  - 云端 CI（`governance-check`）仅对本仓内部分支（`head.repo.full_name == github.repository`）输出非阻塞 `::warning::` 提醒，不阻断外部开源贡献。

## 4. Issue 复杂度分级与多 Agent 四角色上下文隔离

完整操作细则与模板见 [`.agents/skills/issue-diagnosis/SKILL.md`](.agents/skills/issue-diagnosis/SKILL.md)，以下为全局铁律：

- **建单与评论源头校验（强制）**：AI 会话与维护者通过 `gh issue create` / `gh issue comment` 发布前，必须先运行 `node scripts/check-issue-governance.mjs --issue --title "<标题>" --body-file <文件> [--labels "..."]` 或 `node scripts/check-issue-governance.mjs --comment --body-file <文件>` 校验通过后再提交；云端 [`.github/workflows/issue-triage.yml`](.github/workflows/issue-triage.yml) 同步执行分层巡检（全员隐私脱敏提醒 + 维护者侧格式/代号提醒）与初始分诊标签自愈。

### 4.1 复杂度分级

- **简单 Bug / 明确小改动**：黑盒提单（只写现象，不强制标题前缀，类型与模块由表单标签驱动；可贴 `complexity: low` 放行 PR 门禁）→ 直接修复 → `Fixes #<N>` + 简短说明关单，不强制写初诊报告。
- **复杂 Bug / 跨端并发 / 调研型 Issue（如 `#41`）**：走完整只读诊断与方案确认流程；**发完诊断评论后必须暂停，把 4 选 1 结论与改动范围汇总给维护者确认，未获明确批准严禁派发 Implementer**；长周期深度调研沉淀至 `docs/` 并在 Issue 贴精简结论与文档链接，严禁在评论区连续刷数千字。

### 4.2 多 Agent 四角色与上下文隔离铁律

- **提单（Reporter）**：黑盒视角，不看源码，只记录现象、环境、复现步骤与脱敏日志，不抢跑写根因或改法。
- **分析/诊断（Investigator）**：仅复杂 Issue 触发，独立只读会话（禁止改代码/提分支）；须遵守三条强制边界：
  - **前置 4 选 1 合理性裁决**：进入方案前先明确给出 `推进` / `改道` / `暂缓或合并` / `建议拒绝（wontfix）`；给出 `改道` 或 `建议拒绝` 时**必须引用 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 的具体条款编号**（如 `NG-1`、`INV-3`），禁止凭感觉判断。
  - **AI 只有建议权、严禁自行关单**：结论为 `改道` / `暂缓或合并` / `建议拒绝` 时，只在 Issue 输出建议与条款依据并立即暂停，由维护者最终拍板，严禁自行关闭 Issue。
  - **三项全局扫描 + 「扫描全仓、修改克制」**：先找权威所有者根治（不糊消费端补丁，`NG-5`）；用实际代码搜索横向扫清同类路径并在方案显式列出 **In Scope / Not in Scope**（同一权威底层一并根治，分散页面或高风险大改的真实遗留项统一登记入唯一长期 Open 的 Follow-up Tracking Issue `#115` 防 Scope Creep）；同步评估启动耗时、内存、旧配置兼容、普通/开发者模式分界与双语维护债。
- **修复（Implementer）**：新开会话，依据 Issue 和已确认方案写代码、补测试、提 PR，不修改原 Issue 定性，不事后补刷初诊。
- **审校/验收（Reviewer，如 Helium）**：必须在干净的新上下文中执行，只输入「原 Issue + PR Diff + 测试结果」，不继承修复会话的历史推理过程。

## 5. 验证命令清单与发布门禁

提交或发起 PR 前按改动范围执行以下校验（全量交付须 3 层自动化测试与治理自测全绿）：

```bash
# 1. 工程治理校验脚本自测与外置编曲 Skill Python 单元测试
node scripts/check-commit-msg.mjs --self-test
node scripts/check-pr-governance.mjs --self-test
node scripts/check-issue-governance.mjs --self-test
python3 -m unittest discover -s skills/skyduet-arranger/tests -v

# 2. Rust 格式、Clippy 静态检查与全量单元测试
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# 3. 前端类型检查、构建、单测覆盖率（>= 75%）与 Playwright E2E
cd apps/desktop && pnpm build && pnpm test:coverage && pnpm test:e2e

# 4. Windows 桌面端真机主动巡检（先无头自检，再实机执行）
cd apps/desktop && pnpm test:desktop:win:self-test
cd apps/desktop && pnpm tauri build --no-bundle && pnpm test:desktop:win
```

- **日常 CI 门禁**：`.github/workflows/ci.yml` 覆盖 `governance-check`（校验 PR 标题、本仓分支命名非阻塞提醒、PR 标题/正文/commits 关单一致性与公开文本内部代号分级检查、三项治理脚本自测、`skills/skyduet-arranger/tests` Python 单元测试、合入 `main` 提交范围、全仓本机绝对路径扫描及公开文档/Skill 私人邮箱与具体数字 noreply ID 隐私扫描）、前端构建/覆盖率/E2E，以及 `windows-latest`（全 workspace）+ `ubuntu-latest`（平台无关 crate `skyduet-core` / `skyduet-platform`）Rust 检查测试；`.github/workflows/issue-triage.yml` 负责新建单分诊标签防漏与 Issue/评论公开文本卫生分层巡检。
- **Windows 真机主动巡检**：改动窗口生命周期、跨窗同步、本地持久化、诊断脱敏或双语界面后，在本机执行 `pnpm test:desktop:win` 或手动触发 `.github/workflows/windows-desktop-audit.yml`；游戏内 WASAPI 回环采音与 `SendInput` 联调仍需在 Windows 本机开启《光·遇》完成实机冒烟。
- **版本发布与发版门禁**：推送语义化 Tag（如 `v0.4.0` 或 `v0.4.0-rc.1`）或手动触发 `.github/workflows/release.yml`，在 `preflight` 执行三项治理自测、Skill Python 单测、统一隐私扫描以及 Tag 级双语发布说明校验（正式稳定版 Tag 硬校验 `docs/releases/<tag>.md` 含非空 `<!-- lang:zh-CN -->` 与 `<!-- lang:en-US -->` 区块且 `CHANGELOG.md` 收录该版本；预发布 Tag 缺省时输出 `::warning::` 并安全回退至 `git-cliff`），随后自动产出 Windows NSIS 安装包（`.exe`）、便携压缩包（`.zip`）与 `SHA256SUMS.txt`。

### 5.1 发版前核查路由（固定 4 步）

每次准备正式发版（推送稳定版 Tag）前，必须按以下 4 步依次核查，杜绝跨会话遗忘与跨 PR 接缝漏检：

1. **清点唯一 Follow-up Tracking Issue（`#115`）**：逐项复核 `#115` 中登记的历次 `Not in Scope` 遗留项，明确本版本必须收口的条目与继续延后的条目。
2. **4 路干净上下文全仓只读质检**：按「核心引擎与持久化 / 桌面端与原生驱动 / 前端交互与双语 / CI 发版与顶层文档」4 路独立只读扫描全仓，重点排查跨 PR 接缝、外部输入数值边界、文档漂移与自动化测试盲区。
3. **同步双语发布说明、`CHANGELOG.md`、`README*` 并过 Helium 审校**：准备好 `docs/releases/<tag>.md`（含 `<!-- lang:zh-CN -->` 与 `<!-- lang:en-US -->` 双语区块），同步更新 `CHANGELOG.md`、`README.md` / `README.en.md` 与相关规范文档，并经干净上下文只读 **Gemini Helium** 独立审校通过。
4. **Windows 实机终验**：在 Windows 本机运行 `pnpm tauri build --no-bundle && pnpm test:desktop:win` 巡检并开启《光·遇》完成前台实机冒烟（WASAPI 回环采音、`SendInput` 按键投递、全局热键与 `Alt+L` 穿透切换），全部绿灯后再推送发版 Tag。
