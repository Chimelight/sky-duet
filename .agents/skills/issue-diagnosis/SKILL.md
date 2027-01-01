---
name: issue-diagnosis
description: Standardized GitHub Issue workflow for SkyDuet covering complexity tiering, 4-role AI context isolation (Reporter/Investigator/Implementer/Reviewer), evidence-based diagnosis for complex issues, PR Squash Merge conventions, and closeout checks.
---

# SkyDuet GitHub Issue 生命周期与标准开发规范

更新：2027-01-01

范围：适用于 `Chimelight/sky-duet` 仓库中所有缺陷反馈（`bug`）、功能需求（`enhancement`）、文档治理与测试建设任务的建单、分级流转、诊断、实现、独立审校与关单全流程。

## 一、复杂度分级（轻量直修 vs 完整只读诊断）

接到 Issue 后先按复杂度分流，避免对小改动堆砌形式主义流程，也避免对复杂问题盲目动码：

| 复杂度档位 | 适用场景 | 标准推进路径 |
| :--- | :--- | :--- |
| **简单级** | 明确小 Bug、局部 UI/文案微调、单一配置或低风险小改动 | 黑盒提单（只写现象）→ 新开会话直接修复并补测 → PR / 提交附 `Fixes #<N>` 与简短说明直接关单（**不强制撰写初诊报告**） |
| **复杂级** | 跨端并发与死锁、窗口/持久化状态机、多模块联动重构、或调研型 Issue（如 `#41`） | 黑盒提单 → 独立只读会话输出初诊与方案确认 → 新开会话实现并提 PR → 干净上下文独立审校 → 统一精简模板关单 |

长周期深度调研（超过 1 轮探索的基准对比、架构盘点或实机排查）必须沉淀至 `docs/` 并在 Issue 贴精简结论与文档链接，严禁在评论区连续刷数千字。

## 二、多 Agent 四角色与上下文隔离铁律

为防止“先入为主”与自我背书，协作中严格划分四个角色并执行上下文隔离：

1. **提单（Reporter）**：黑盒视角，不看源码，只记录现象、环境版本、复现步骤、期望行为与脱敏日志，不抢跑写根因定位或代码改法。
2. **分析/诊断（Investigator）**：仅复杂 Issue 触发，必须在**独立只读会话**执行（严禁改代码、建分支或提交）；先完成基于 [`docs/ARCHITECTURE.md`](../../../docs/ARCHITECTURE.md) 的前置 4 选 1 合理性裁决与三项全局扫描（**只有建议权、严禁自行关单**），再输出根因定位、In Scope / Not in Scope 边界、技术方案与验收标准。
3. **修复（Implementer）**：**新开会话**，依据原 Issue 与已确认方案编写代码、补充测试并提交 PR；不得擅自修改原 Issue 定性，严禁先写代码再事后补刷初诊评论。
4. **审校/验收（Reviewer，如 Gemini Helium）**：必须在**干净的新上下文**中执行，只向其输入「原 Issue + PR Diff + 测试结果」，严禁继承修复会话的历史推理过程或辩护性叙述。

## 三、建单纪律（表单驱动标签，正文只写现象）

所有需求与缺陷任务均从 GitHub Issue 起步，严禁先改代码再补建单。

1. **标题平实直述，不再强制加前缀**：不再要求标题强加 `[Bug]: ` / `[Feat]: ` 等方括号前缀；类型标签（`bug` / `enhancement`）由 GitHub Issue 表单自动贴上，模块标签（`area:*`）由表单下拉框精准驱动。
2. **正文仅限事实与现象**：按表单或以下结构如实记录：
   - **背景与现象**：客观描述触发场景、异常表现与复现步骤；
   - **环境版本**（Bug 类必写）：SkyDuet 版本、操作系统、Steam 客户端、管理员权限与偏移值；
   - **期望行为**：清晰描述预期的结果或交互；
   - **脱敏日志（如有）**：仅粘贴脱敏后的 `skyduet.log` 片段或诊断摘要，严禁包含真实本机用户路径或 Token。
3. **提单正文红线**：严禁在提单正文里提前写入「根因定位」「源码分析」或「代码改法」（Bug 提单正文代码块外不得出现仓库源码路径+行号引用）。
4. **CLI 建单前强制本地校验**：通过 `gh issue create` 建单前，必须先将正文写入临时文件并运行校验脚本通过后再发布：
   ```bash
   node scripts/check-issue-governance.mjs --issue --title "<标题>" --body-file <正文文件> --labels "bug,area: ..."
   ```

## 四、复杂 Issue 的独立只读初诊（合理性裁决、全局扫描与固定格式）

仅在**复杂级 Issue** 触发 Investigator 独立只读会话，未经维护者确认前不得修改任何代码。

### 1. 拉取上下文与证据分级

1. 运行 `gh issue view <N> --json number,title,body,labels,comments` 拉取原文、标签与历史评论。
2. 附带 `skyduet.log` 或诊断摘要时，先核对版本、运行环境与具体报错行，不凭空猜测。
3. **证据分级纪律**：
   - 严格区分「日志或代码已证实的根因」「仅存在的设计风险」与「缺少运行证据，未复现」；缺运行时证据时绝不宣称已复现。
   - 不把常规环境提示（如普通权限告警）自动等同于根因；不照抄历史评论，须对照当前仓库源码自行核验。
   - 若反馈基于旧版本，须核对对应 Tag 代码，明确说明主线是否已修复以及是否已进入发布包。

### 2. 前置 4 选 1 合理性裁决与“仅建议、不关单”红线

在展开实现方案之前，Investigator 必须先对照 [`docs/ARCHITECTURE.md`](../../../docs/ARCHITECTURE.md) 明确给出 4 选 1 合理性裁决：

- **`推进`**：方向符合架构边界与硬不变量，进入下方三项全局扫描与方案设计。
- **`改道`**：原始诉求方向偏离架构边界，但核心痛点可通过更合适的替代方案解决——**必须引用 `docs/ARCHITECTURE.md` 中的具体条款编号**（如 `NG-4`、`NG-5`、`INV-4`）。
- **`暂缓或合并`**：与既有未决 Issue / 路线图高度重叠或前置条件未成熟，说明合并目标或暂缓前置条件。
- **`建议拒绝（wontfix）`**：直接触碰项目 Non-Goals 或硬不变量——**必须引用 `docs/ARCHITECTURE.md` 中的具体条款编号**（如 `NG-1`、`NG-2`、`NG-3`、`INV-3`），严禁凭感觉或空泛理由拒绝。

**无自主关单权红线**：AI 只有建议权，没有自行关单权。当裁决为 `改道` / `暂缓或合并` / `建议拒绝（wontfix）` 时，Investigator 只在 Issue 评论区输出明确建议、替代路径（如有）与条款依据并**立即暂停流程**，**严禁执行 `gh issue close` 或私自关单**，等待维护者拍板。

### 3. 三项全局扫描与「扫描全仓、修改克制」（防 Scope Creep）

裁决为 `推进` 后，方案定稿前必须完成三项全局扫描：

1. **权威所有者根治**：对照 `docs/ARCHITECTURE.md` 的 8 模块归属定位单一权威层，从根源修复契约或状态问题，严禁以“改动小”为由在下游消费端糊补丁（`NG-5`）。
2. **横向扫描同类路径（显式划定 In Scope / Not in Scope）**：必须使用实际代码搜索（如 `git grep`）摸清全仓同类路径与调用面，并在方案中显式列出 **In Scope** 与 **Not in Scope**：
   - 若同类问题能在同一权威底层或公共抽象层一并根治，就在本单修完；
   - 若涉及多处分散页面或高风险大范围改动，本单保持聚焦，把扫出的真实 `Not in Scope` 遗留项统一登记入**唯一长期 Open 的 Follow-up Tracking Issue（`#115`）**另单统筹（发版前由「发版前核查路由」统一清点），严禁把小 Bug PR 扩成全仓大重构，也禁止只留在零散评论中跨会话遗忘。
3. **全局副作用与维护债评估**：逐项评估改动对启动耗时、常驻内存、旧配置/工程文件平滑兼容（`NG-6`）、普通模式与开发者模式分界（`NG-4`）、双语词典维护成本的影响，并检查新增红线能否同步沉淀为脚本/单测/CI 机器门禁（`INV-7`）。

### 4. 固定三级标题初诊模板

通过 `gh issue comment <N> --body-file <评论文件>` 回写前，必须先运行 `node scripts/check-issue-governance.mjs --comment --body-file <评论文件>` 校验通过（拦截 `---`、`## `、`### 1.`、隐私泄露与高置信内部代号），并严格使用以下固定三级标题结构（按证据精简，不填空模板）：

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

- **合理性裁决（推进 / 改道 / 暂缓或合并 / 建议拒绝）**：...（`改道` / `建议拒绝` 须引用 `docs/ARCHITECTURE.md` 具体条款编号如 `NG-1` / `INV-3`；非 `推进` 结论仅提建议并暂停，不自行关单）
- **结论（已证实 / 设计风险 / 缺少证据未复现）**：...
- **权威落点与方案边界**：
  - **推荐方案与权威根治点**：...
  - **In Scope**：...
  - **Not in Scope（真实遗留项统一登记入 `#115` Follow-up Tracking Issue）**：...
  - **全局副作用与维护债评估**：启动耗时 / 内存 / 旧配置兼容 / 模式分界 / 双语成本 / 可否沉淀机器门禁
- **给用户的建议与置信度**：高 / 中 / 低（说明临时绕过方式、升级建议或所缺证据）

### 验收标准

- 自动化测试与机器门禁：...（Rust / Vitest / Playwright / 治理脚本自测 / 新增契约单测）
- 实机或人工核验（如有）：...
```

引用与对照细则：
- 折叠块引用仓库代码行时，统一使用远端 GitHub `blob` 永久行号链接（`https://github.com/Chimelight/sky-duet/blob/<commit>/<path>#L1-L2`），严禁写入本机绝对用户路径。
- 提及界面按钮、设置项或提示文案前，必须先核对 `apps/desktop/src/locales/zh-CN.json`（及 `en-US.json`）实际文本，不直接抛出内部 i18n key。
- 对外公开 Issue 可在文末附 `<details><summary>English Summary</summary>...</details>`；需移交 Implementer 接力时，可额外附折叠块列出 `现象 / 关键证据 / 待验证线索`。

### 5. 标签流转与强制审批停顿红线

- **复杂 Issue 必停待批红线**：无论裁决是 `推进` 还是 `改道` / `暂缓或合并` / `建议拒绝`，回写初诊评论后**必须立即暂停流程**，把 4 选 1 结论与 `In Scope / Not in Scope` 范围汇总给维护者确认；**未获维护者明确批准前，严禁派发 Implementer 动码（禁止自说自话发完评论拿 URL 就直接开工）**。
- **标签与 PR 门禁联动**：
  - 简单小修可由维护者贴 `complexity: low`（或直接 `triage: ready`），CI PR 检查将自动放行；
  - 复杂单须待维护者明确批准后切为 `triage: ready`（移除互斥的 `triage: needs-diagnosis`）再新开 Implementer 会话；若 PR 关联了仍挂着 `triage: needs-diagnosis` 且无 `triage: ready` / `complexity: low` 的 Issue，CI `governance-check` 将自动拦截；
  - 裁决为 `改道` / `暂缓或合并` / `建议拒绝` 时严禁自行关单，保留待维护者拍板状态。

## 五、表达排版纪律与长调研沉淀

1. **平实克制**：先给结论再展开证据，不使用连续感叹号、情绪化措辞或夸张渲染词。
2. **统一标题与排版**：评论区严格遵守固定 `### ` 三级标题结构；**严禁使用 `---` 水平分隔线**，**严禁混用 `## ` 二级标题或 `### 1.` 编号标题层级**。
3. **长调研沉淀 `docs/`**：超过 1 轮探索的长周期深度调研（多方案基准对比、大范围架构盘点、长篇实机排查）须落盘至 `docs/` 对应目录（如 `docs/01_前期调研/`、`docs/03_技术架构/` 或 `docs/04_验收测试/`），Issue 评论区仅回写精简阶段结论、关键决策点与文档永久链接。

## 六、实现派发、Commit 规范与双门禁验收

进入 Implementer 阶段后，严格遵守以下开发、提交与验收规则：

1. **并行推进与边界互斥**：多个互不依赖的 Issue 或独立模块改造可并行派发给文件边界互斥的 Implementer，严禁越界修改非归属文件。
2. **Commit 规范、署名与 PR Squash Merge**：
   - **格式**：`<type>(<scope>): <简体中文描述>` 或 `<type>: <简体中文描述>`（英文半角冒号后保留单空格；核心描述 `4..=100` 字符、整行 `<= 120` 字符、句末不带 `.` 或 `。`）；允许自然夹带英文技术术语、专有名词、平台/按键名或代码标识符（如 `fix(ui): 修复弹窗按 Esc 无法关闭`、`docs: 更新说明`），**禁止纯英文描述**；支持 `!`、`fixup!` / `squash!` / `amend!`、`Merge`、`Revert` 及 PR Squash Merge 末尾 `(#编号)`。
   - **Type（10 个）**：`feat|fix|perf|refactor|docs|test|ci|chore|build|style`。
   - **Scope 白名单（8 个纯模块，仅单个，可省略）**：`core|tauri|ui|ai|audio|i18n|deps|release`（`docs:` / `test:` / `ci:` 直接省略 scope）。
   - **Author 署名与 Hook**：统一使用 GitHub noreply 邮箱（`<id>+<username>@users.noreply.github.com`），不另造 AI 专用假邮箱；AI 协助参与统一附标准 trailer：`Co-authored-by: <模型名>[-<档位>]@<工具名> <noreply@<提供方域名>>`（如 `Co-authored-by: Gemini-Neon-High@Antigravity <noreply@google.com>`，据实填写不编造）；严禁泄露本机绝对用户路径。`cd apps/desktop && pnpm install` 会通过 `prepare` 运行 `scripts/setup-githooks.mjs` 自动配置 `core.hooksPath .githooks`；日常优先走「分支 + PR Squash Merge」，云端 CI 在 PR 校验 `--title`、合入 `main` 校验最终提交。
3. **干净上下文独立审校（Gemini Helium）**：凡涉及面向用户的双语文案（`zh-CN.json` / `en-US.json`）、仓库文档（含 `README*`、`CONTRIBUTING*`、`AGENTS.md`、`CHANGELOG.md` 与 Skill）或关键 UX / 回归测试变更，提交前必须启动干净上下文的只读 **Gemini Helium** Reviewer，仅喂入「原 Issue + PR Diff + 测试结果」，整改复验通过后再提交。
4. **多层自动化测试与云端 CI**：按改动范围执行对应校验（全量交付全跑）：
   - `node scripts/check-commit-msg.mjs --self-test && node scripts/check-pr-governance.mjs --self-test && node scripts/check-issue-governance.mjs --self-test && python3 -m unittest discover -s skills/skyduet-arranger/tests -v`
   - `cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace`
   - `cd apps/desktop && pnpm build && pnpm test:coverage && pnpm test:e2e`
   - 涉及桌面窗口/持久化边界时加跑 `pnpm test:desktop:win:self-test` 与必要 Windows 实机巡检；推送后等待云端 CI（含 `governance-check`）全绿。

## 七、结单说明与标签清理核验

- **简单级 Issue**：PR 或提交信息包含 `Fixes #<N>`，附简短改动与验证说明即可直接关单。
- **复杂级 Issue**：待本地测试、Helium 审校与云端 CI 全绿后，使用 `Fixes #<N>` / `Closes #<N>` 关联关单，并在评论区按以下统一精简模板回写结单摘要（严禁使用 `---` 或 `##`）：

```markdown
### 实现与验证结论

- **关联 PR / 提交**：[#<pr>](https://github.com/Chimelight/sky-duet/pull/<pr>) / [`<short-sha>`](https://github.com/Chimelight/sky-duet/commit/<full-sha>)
- **云端 CI**：[CI Run #<id>](https://github.com/Chimelight/sky-duet/actions/runs/<run-id>)（全绿）
- **改动要点**：
  - ...
- **验证结果**：
  - 本地自动化测试与治理自测：全部通过
  - 独立审校：Gemini Helium 干净上下文审校通过（或说明本次不涉及文案/文档/关键测试）
  - 未覆盖的原生验证边界（如有）：...
```

关单后必须核验 Issue 标签，确保已无残留的 `status: needs-logs` 或 `triage: needs-diagnosis`（正常由 `issue-triage.yml` 自动清理；若因历史原因残留须手动移除）。
