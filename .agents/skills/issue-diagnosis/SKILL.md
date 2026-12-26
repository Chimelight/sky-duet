---
name: issue-diagnosis
description: Standardized GitHub Issue triage, evidence-based root-cause diagnosis, implementation planning, and Helium review workflow for SkyDuet.
---

# SkyDuet GitHub Issue 初诊与标准开发规范

更新：2026-12-27

范围：适用于 `Chimelight/sky-duet` 仓库中所有功能需求（`enhancement`）、缺陷反馈（`bug`）与测试建设任务（`test`）的标准化初诊、方案确认、实现与关单流程。

## 一、触发与拉取信息

当维护者指定某个 Issue 编号（例如 `Issue #N`）时，主控先通过只读命令拉取完整上下文：
1. 运行 `gh issue view <N> --json number,title,body,labels,comments` 获取原文、标签与全部历史评论。
2. 若属于 `bug` 且附带 `skyduet.log` 片段或诊断报告，先核对版本、运行环境（Windows 10/11、Steam 版本、管理员权限、Offset、AI 状态）与报错行，不凭空猜测根因。
3. **证据分级纪律**：
   - 区分「日志或代码已证实的根因」「仅存在的设计风险」和「缺少运行证据，未复现」；缺少运行时证据时不宣称已复现。
   - 不把环境提示（如普通权限告警）自动等同于根因；不直接照抄历史评论，需结合代码自行核验。
   - 若用户反馈的是旧版本，先核对对应 Tag 代码，明确说明主线是否已修复以及是否已进入正式发布包。

## 二、结构化初诊报告（回写至 GitHub Issue 评论区）

动手改代码前，先结合仓库源码输出一份平实、克制、可直接拍板的初诊评论，通过 `gh issue comment <N> --body-file -` 回写到该 Issue 下。表达遵循「先给结论再展开，不堆感叹号和渲染词」。

参考结构（短问题按证据精简，不填空模板）：

1. **Issue 概要**：归属模块、影响版本与用户现象。
2. **关键证据（使用 `<details><summary>展开关键证据</summary>...</details>` 折叠）**：
   - 摘录必要日志片段与代码依据；
   - 引用代码行时统一使用远端 GitHub `blob` 永久行号链接（`https://github.com/Chimelight/sky-duet/blob/<commit>/<path>#L1-L2`），不写本机绝对路径；
   - 提及界面按钮、设置项或提示文案时，先核对 `apps/desktop/src/locales/zh-CN.json`（及 `en-US.json`）的实际文本，不直接抛出内部 key。
3. **根因判断与技术方案**：给出直接结论、证据链及推荐实现路径（多方案时列对比与权衡），明确持久化、隐私与双语影响。
4. **给用户的建议与置信度**：说明是否可临时绕过、是否建议升级或等待修复，并给出置信度（高 / 中 / 低）及所缺证据。
5. **验收标准与可复制修复提示**：列出对应的自动化测试用例（Rust / Python / Vitest / Playwright）与必要真机冒烟项；需要移交本地 AI 接力修复时，可用折叠块附精炼的 `现象 / 关键证据 / 待验证线索`。
6. **英文摘要（可选）**：对外公开 Issue 可在文末用 `<details><summary>English Summary</summary>...</details>` 附简明英文对照。

回写初诊评论后，更新标签（移除 `triage: needs-diagnosis`，添加 `triage: ready`），等待维护者确认。

## 三、确认后派发开发与双门禁验收

维护者确认方案后，主控履行「架构与契约设计 + 并行派发 + 独立验收」职责：
1. **派发实现 Subagent**：按前后端与测试边界拆分文件归属，明确 IPC 契约与禁止越界目录。
2. **Helium 强制复核**：凡涉及软件双语文案（`zh-CN.json` / `en-US.json`）、仓库文档，或关键 UX 变更对应的自动化测试用例，提交前均须派发 **Gemini Helium** 独立只读子任务盲审复核，整改复验通过后再提交。
3. **全链路自动化测试与 CI 验收**：本地执行全套检查（`cargo fmt`、`cargo clippy -D warnings`、`cargo test --workspace`、`python3 -m unittest`、`pnpm test`、`pnpm test:e2e`、`pnpm build` 与隐私扫描），确认全绿。
4. **关单与追溯**：遵循 Conventional Commits（Issue 标题前缀对齐 `.github/ISSUE_TEMPLATE/`：`[Feat]:` / `[Bug]:` / `[Docs]:` / `[Test]:`），在提交中关联 `Closes #<N>`，确认云端 CI 全绿后在 Issue 下补写最终实现摘要与 commit/Release 链接。
