简体中文 | [English](CONTRIBUTING.en.md)

# Contributing to SkyDuet

感谢对 **SkyDuet** 的关注与支持。本项目面向《光·遇》（Sky: Children of the Light）Steam PC 端，坚持规范工程流程与非侵入式设计原则。

## 一、开发前提与首次配置

- Rust stable（建议通过 `rustup` 安装，遵循根目录 `rust-toolchain.toml`）
- Node.js 22+ 与 `pnpm` 9+
- Python 3.11+（可选，用于运行离线 AI 音频扒谱插件单元测试）
- 如需在 Windows 实机联调 `SendInput` 与 WASAPI 回环，使用 Windows 10/11 64 位环境

首次克隆仓库或在任意设备（macOS / Windows）同步后，请先执行一次本地 Git Hook 启用与隐私邮箱配置：

```bash
# 1. 启用仓库内置 commit-msg 校验钩子（内部调用 node scripts/check-commit-msg.mjs --file "$1"）
git config core.hooksPath .githooks

# 2. 配置 GitHub noreply 邮箱，避免提交记录暴露个人私人邮箱
git config user.email "<id>+<username>@users.noreply.github.com"
```

## 二、本地开发与检查

```bash
# 1. 运行提交规范与隐私校验脚本自测
node scripts/check-commit-msg.mjs --self-test

# 2. 运行全量 Rust 单元测试
cargo test --workspace

# 3. 运行离线 AI 音频扒谱插件单元测试
python3 -m unittest discover -s plugins/audio-transcriber/tests -v

# 4. 格式与静态检查
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings

# 5. 前端构建、单测覆盖率与 Playwright E2E 测试
cd apps/desktop && pnpm install && pnpm build && pnpm test:coverage && pnpm test:e2e

# 6. 启动 Tauri 2 本地开发窗口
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

- **数据保护**：运行前若检测到已有 `skyduet-desktop.exe` 实例，脚本会直接退出以保护当前会话；执行前会备份 `%APPDATA%\com.chimelight.skyduet` 下的核心配置文件，并在结束或收到 `SIGINT`/`SIGTERM` 中断时恢复原状、仅清理巡检期间新产生的临时工程与诊断文件。
- **验证边界**：该巡检与手动触发的 `Windows Desktop Proactive Audit` 工作流覆盖真实 Tauri + WebView2 运行时、跨窗同步、重启持久化、诊断脱敏、双语与图鉴图标加载、8 轮资源稳定性及多状态退出（零残留进程）；但无法替代在 Windows 本机开启《光·遇》后的联机实测（如游戏内 WASAPI 回环自动采音、前台窗口聚焦与 `SendInput` 硬件按键投递、游戏前台全局热键响应）。

## 三、Commit 规范与隐私红线

- **英文 Conventional Commits 标题**：所有 Commit 标题与 PR 标题统一使用英文，格式为 `<type>(<scope>): <english description>`（允许省略 `(<scope>)`），便于发版时由 `git-cliff` 自动生成更新日志。
  - **描述要求**：长度 `8..=100` 字符，句末不加句号，禁止包含中文字符。
  - **允许的 Type（10 个）**：`feat`、`fix`、`perf`、`refactor`、`docs`、`test`、`ci`、`chore`、`build`、`style`。
  - **固定 Scope 白名单（10 个，仅允许单个 scope，可省略）**：`core`、`platform`、`desktop`、`ui`、`ai`、`i18n`、`docs`、`test`、`ci`、`release`。
  - **示例**：`feat(ui): add per-key audition modal in instrument atlas`、`fix(platform): serialize overlay window creation on windows`、`docs: align bilingual contributing guide`。
- **Author 署名与邮箱隐私**：统一推荐使用 GitHub noreply 邮箱（`<id>+<username>@users.noreply.github.com`）；AI 协助提交可附加 `Co-authored-by` 或使用 `.local` 内部地址。**严禁**使用个人私人邮箱域名（如 `gmail.com`、`qq.com`、`163.com`、`outlook.com`、`icloud.com` 等）。
- **禁止本机路径泄露**：严禁在提交信息、代码、测试或文档中写入包含真实用户名的 macOS / Linux / Windows 本机绝对用户路径，统一使用仓库相对路径、`$HOME` 或 `%USERPROFILE%`。
- **双重自动化校验**：本地通过 `git config core.hooksPath .githooks` 启用 `.githooks/commit-msg` 拦截不合规提交；云端 CI（`.github/workflows/ci.yml` 中的 `governance-check` job）会在推送与 PR 时同步强校验。

## 四、Issue 生命周期与 PR 规范

- **建单在先且正文只写现象**：所有功能需求、缺陷修复、文档与测试任务均从 GitHub Issue 开始，标题须以 `[Bug]: `、`[Feat]: `、`[Docs]: ` 或 `[Test]: ` 开头；正文只写「背景与现象 / 环境版本 / 期望行为 / 日志（如有）」，请勿在提单正文里提前写入根因定位或代码改法。
- **先初诊后动码**：建单后由维护者或协作 AI 在评论区按固定三级标题格式（`### Issue 概要`、`<details><summary>展开关键证据</summary>`、`### 根因判断与技术方案`、`### 验收标准`）回写初诊报告并将标签从 `triage: needs-diagnosis` 切换为 `triage: ready`，确认方案后再改代码；超过 1 轮探索的长周期深度调研请整理落盘至 `docs/`，在 Issue 仅贴精简阶段结论与文档链接。
- **双语同步、独立审校与结单**：涉及用户可见 UI 文案改动时，同步维护简体中文（`zh-CN`）与英文（`en-US`）双语词典，保持键位与语义对等、避免硬编码遗漏；双语文案、仓库文档与关键测试改动在提交前需经独立盲审确认表达自然准确。提交与 PR 使用 `Closes #<N>` 关联 Issue，待本地测试与云端 CI（含 `governance-check`）全绿后，在 Issue 回写统一精简结单摘要（含 Commit 链接、CI Run 链接、改动要点与验证结果）并确认无残留 `status: needs-logs` / `triage: needs-diagnosis` 标签。完整工程协作细则见 [`AGENTS.md`](AGENTS.md) 与 [`.agents/skills/issue-diagnosis/SKILL.md`](.agents/skills/issue-diagnosis/SKILL.md)。
- **乐器元数据与非侵入式底线**：涉及《光·遇》乐器元数据更新（`data/instruments.json`）时，请注明是否在 Steam 实机验证及对应游戏版本；Steam 国际服 8 键键位固定为 `["Y", "U", "I", "O", "P", "H", "J", "K"]`，乐器是否支持延音（`supportsSustain`）为固定属性且不得被自动采音覆写。严禁提交任何游戏客户端解包音频素材、内存读写或进程注入代码；仓库附带的游戏内乐器图标仅通过公开 Wiki 署名引用，具体来源与许可信息见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
