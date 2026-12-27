---
name: issue-diagnosis
description: Standardized GitHub Issue creation, evidence-based diagnosis, implementation dispatch, Helium review, and closing workflow for SkyDuet.
---

# SkyDuet GitHub Issue 生命周期与标准开发规范

更新：2026-12-27

范围：适用于 `Chimelight/sky-duet` 仓库中所有功能需求（`enhancement`）、缺陷反馈（`bug`）、文档治理（`docs`）与测试建设任务（`test`）的建单、初诊、确认、实现与关单全流程。

## 一、建单纪律（建单在先，正文只写现象）

所有新需求与缺陷修复必须先创建 GitHub Issue，严禁先写代码再补提单。

1. **标题前缀强制规范**：标题必须以 `[Bug]: `、`[Feat]: `、`[Docs]: ` 或 `[Test]: ` 开头（与 `.github/ISSUE_TEMPLATE/` 及 `issue-triage.yml` 保持一致）。
2. **正文仅限事实与现象**：提单正文只包含以下必要段落（按类型选用）：
   - `## 背景与现象`：客观描述触发场景、异常表现或现有流程缺口；
   - `## 环境版本`（Bug 类必写）：SkyDuet 版本、操作系统、Steam 客户端、管理员权限、Offset 或 AI 运行状态；
   - `## 期望行为`：清晰描述希望达到的结果或交互行为；
   - `## 日志（如有）`：仅粘贴脱敏后的 `skyduet.log` 片段或诊断摘要，严禁包含真实本机用户路径或 Token。
3. **提单正文红线**：**严禁在提单正文里提前写入「根因定位」「源码分析」或「代码改法」**。所有技术判断必须在建单后通过独立的初诊评论产出。

## 二、拉取上下文与证据分级

当维护者指定某个 Issue 编号（例如 `Issue #N`）进入初诊时，主控先通过只读命令拉取完整上下文：

1. 运行 `gh issue view <N> --json number,title,body,labels,comments` 获取原文、标签与全部历史评论。
2. 若属于 `bug` 且附带 `skyduet.log` 片段或诊断报告，先核对版本、运行环境与具体报错行，不凭空猜测根因。
3. **证据分级纪律**：
   - 严格区分「日志或代码已证实的根因」「仅存在的设计风险」与「缺少运行证据，未复现」；缺少运行时证据时绝不宣称已复现。
   - 不把常规环境提示（如普通权限告警）自动等同于根因；不直接照抄历史评论，须对照当前仓库源码自行核验。
   - 若用户反馈基于旧版本，先核对对应 Tag 代码，明确说明主线是否已修复以及是否已进入正式发布包。

## 三、先初诊后动码（固定格式与标签流转）

**顺序铁律**：建单后必须先完成源码核验并在评论区回写初诊报告、切换标签并等待维护者确认，之后才能修改任何代码；**严禁先写代码或提交 Commit 再回头补刷初诊评论**。

### 1. 固定三级标题初诊模板

通过 `gh issue comment <N> --body-file -` 回写，按以下固定三级标题结构组织（短问题按证据精简，不填空模板）：

```markdown
### Issue 概要

- **归属模块**：...
- **影响版本 / 范围**：...
- **用户现象**：...

<details>
<summary>展开关键证据</summary>

1. ...
2. ...

</details>

### 根因判断与技术方案

- **结论（已证实 / 设计风险 / 缺少证据未复现）**：...
- **推荐方案与权衡**：...（多方案时简明对比，明确持久化、跨窗同步、隐私与双语影响）
- **给用户的建议与置信度**：高 / 中 / 低（说明临时绕过方式、升级建议或所缺证据）

### 验收标准

- 自动化测试：...（Rust / Python / Vitest / Playwright / 治理脚本自测）
- 实机或人工核验（如有）：...
```

引用与对照细则：
- 折叠块中引用仓库代码行时，统一使用远端 GitHub `blob` 永久行号链接（`https://github.com/Chimelight/sky-duet/blob/<commit>/<path>#L1-L2`），**严禁写入本机绝对用户路径**。
- 提及界面按钮、设置项或提示文案前，必须先核对 `apps/desktop/src/locales/zh-CN.json`（及 `en-US.json`）的实际文本，不直接抛出内部 i18n key。
- 对外公开 Issue 可在文末附 `<details><summary>English Summary</summary>...</details>`；需移交本地 AI 接力修复时，可额外附折叠块列出 `现象 / 关键证据 / 待验证线索`。

### 2. 标签切换纪律

回写初诊报告后，立即更新标签：移除 `triage: needs-diagnosis`，添加 `triage: ready`（二者严格互斥，严禁同时挂在同一个 Issue 上），随后等待维护者确认方案再推进开发。

## 四、表达排版纪律与长调研节制

1. **平实克制**：先给结论再展开证据，不使用连续感叹号、情绪化措辞或夸张渲染词。
2. **统一标题与排版**：评论区严格遵守固定 `### ` 三级标题结构；**严禁使用 `---` 水平分隔线**，**严禁混用 `## ` 二级标题或 `### 1.` 编号标题层级**。
3. **长周期深度调研节制**：若某项技术调研超过 1 轮探索（如多方案横向基准对比、大范围架构盘点、长篇实机排查记录），**严禁在 Issue 评论区连续刷写数千字长文**。应将完整调研报告整理落盘至 `docs/` 对应目录（如 `docs/01_前期调研/`、`docs/03_技术架构/` 或 `docs/04_验收测试/`），在 Issue 评论区只回写精简的阶段结论、关键决策点与仓库内文档永久链接。

## 五、并行推进、实现派发与双门禁验收

维护者确认初诊方案后，主控履行「架构契约设计 + 并行派发 + 独立验收」职责：

1. **互不依赖任务并行推进**：若存在多个互不依赖的 Issue 或独立模块改造，并行派发给文件边界互斥的 Subagent，严禁越界修改非归属文件。
2. **提交与 Hook 纪律**：
   - 确认本地已执行 `git config core.hooksPath .githooks` 且配置 GitHub noreply 邮箱（严禁私人邮箱与本机绝对路径）。
   - Commit 标题必须使用英文 Conventional Commits：`<type>(<scope>): <english description>`（允许省略 scope；10 个 type 白名单 `feat|fix|perf|refactor|docs|test|ci|chore|build|style`；10 个固定单 scope 白名单 `core|platform|desktop|ui|ai|i18n|docs|test|ci|release`；描述 `8..=100` 字符、句末不加句号、无中文）。
3. **Gemini Helium 独立盲审**：凡涉及软件双语文案（`zh-CN.json` / `en-US.json`）、仓库文档，或关键 UX / 回归测试变更，提交前必须派发独立只读 **Gemini Helium** 子任务盲审复核，整改复验通过后再提交。
4. **4 层自动化测试与云端 CI 验收**：本地执行全套检查（`node scripts/check-commit-msg.mjs --self-test`、`cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`、`python3 -m unittest discover -s plugins/audio-transcriber/tests -v`、`cd apps/desktop && pnpm build && pnpm test:coverage && pnpm test:e2e`，涉及桌面窗口/持久化边界时加跑 `pnpm test:desktop:win:self-test` 与必要 Windows 实机巡检），推送后等待云端 CI（含 `governance-check`）全绿。

## 六、统一精简结单模板与标签清理

提交或 PR 须包含 `Closes #<N>`。待本地 4 层测试、Helium 盲审与云端 CI 全绿后，在 Issue 评论区按以下统一精简模板回写结单摘要（同样严禁使用 `---` 或 `##`）：

```markdown
### 实现与验证结论

- **关联提交**：[`<short-sha>`](https://github.com/Chimelight/sky-duet/commit/<full-sha>)
- **云端 CI**：[CI Run #<id>](https://github.com/Chimelight/sky-duet/actions/runs/<run-id>)（全绿）
- **改动要点**：
  - ...
- **验证结果**：
  - 本地 4 层测试与治理自测：全部通过
  - 独立盲审：Gemini Helium 盲审通过（或说明本次不涉及文案/文档）
  - 未覆盖的原生验证边界（如有）：...
```

关单后必须核验 Issue 标签，确保已无残留的 `status: needs-logs` 或 `triage: needs-diagnosis`（正常由 `issue-triage.yml` 自动清理；若因历史原因残留须手动移除）。
