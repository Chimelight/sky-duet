---
name: issue-diagnosis
description: Standardized GitHub Issue triage, root-cause diagnosis, implementation planning, and Helium review workflow for SkyDuet.
---

# SkyDuet GitHub Issue 初诊与标准开发规范

更新：2026-12-26

范围：适用于 `Chimelight/sky-duet` 仓库中所有功能需求（`enhancement`）与缺陷反馈（`bug`）的标准化初诊、方案确认、Subagent 实现与关单交付流程。

## 一、触发与拉取信息

当维护者指定某个 Issue 编号（例如 `Issue #N`）时，主控先通过只读命令拉取完整上下文：
1. 运行 `gh issue view <N> --json number,title,body,labels,comments` 获取原文、标签与全部历史评论。
2. 若属于 `bug` 且附带 `skyduet.log` 片段或诊断报告，先核对环境（Windows 10/11、Steam 版本、管理员权限、Offset、AI 状态）与报错行，不得未经读源码凭空猜测根因。

## 二、结构化初诊报告（回写至 GitHub Issue 评论区）

主控在动手改代码前，必须先结合仓库源码输出一份简明、可直接拍板的初诊评论，通过 `gh issue comment <N> --body ...` 回写到该 Issue 下，固定包含以下 5 项：

1. **需求或问题定性**：明确归属模块（`skyduet-core` / `skyduet-platform` / `plugins/audio-transcriber` / `apps/desktop`）及优先级建议。
2. **源码影响范围定位**：列出涉及的具体文件路径、IPC 命令或前端组件，确认是否破坏现有契约或非侵入式红线。
3. **技术方案与权衡**：给出推荐实现路径（若存在多方案，标明推荐项与理由），并明确数据持久化、隐私脱敏与双语（`zh-CN` / `en-US`）文案影响。
4. **验收标准（可测试）**：列出对应的单元测试、前端构建、云端 CI 检查项以及是否需要真机补充测试。
5. **待维护者拍板项**：若存在边界决策，清晰列出请维护者确认后再开工。

回写初诊评论后，更新标签（移除 `triage: needs-diagnosis`，添加 `triage: ready`），等待维护者确认。

## 三、确认后派发开发与双门禁验收

维护者确认初诊方案后，主控严格履行「架构设计 + 任务派发 + 独立验收」职责：
1. **派发实现 Subagent**：按前后端清晰边界将具体编码委派给 Subagent，明确给出 IPC 契约、字段名与禁止越界目录。
2. **文案与文档 Helium 强制复核**：凡涉及软件界面文案（含中英双语词典 `zh-CN` / `en-US`）或仓库文档改动，交付前必须派发 **Gemini Helium** 独立只读子任务盲查复核文案自然度、中英一致度、无硬编码遗漏与排版底线，发现问题整改复验后再提交。
3. **代码与 CI 验收**：主控审阅 diff 并执行全量检查（`cargo fmt`、`cargo clippy -D warnings`、`cargo test --workspace`、`python3 -m unittest`、`pnpm build` 与隐私扫描）。
4. **关单与追溯**：提交信息遵循 Conventional Commits 并在正文或提交信息中关联 `Closes #<N>`，推送后确认云端 CI 全绿，再在 Issue 下同步最终实现摘要与对应 commit/Release 链接。
