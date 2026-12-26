---
name: skyduet-arrange-polish
description: Local AI-assisted musical arrangement polishing workflow for .skyduet v1.1 project files generated from MP3 AI transcription or MIDI import.
---

# SkyDuet 本地大模型乐谱精修规范（`.skyduet` v1.1）

更新：2026-12-26

范围：用于使用本地 AI 助手（如 Antigravity）对 `SkyDuet` 导出的或保存在本地数据目录的 `.skyduet`（`schemaVersion: "1.1"`）工程文件执行乐理体检、AI 扒谱降噪、节拍量化与光遇多轨乐器编配优化。

## 一、核心原则

1. **无损备份优先**：修改任何 `.skyduet` 文件前，必须先在同目录保存原始只读备份（如 `<原名>_backup_<YYYYMMDD_HHMM>.skyduet`），绝不破坏用户原始工程。
2. **严格遵守 `.skyduet` v1.1 协议**：仅修改合法字段（`meta`、`playMode`、`tuning`、`duetClip`、`tracks[*].name`、`role`、`recordOrder`、`isAnchorTrack`、`muted`、`mapping`、`sourceNotes`），严禁写入非法枚举值或破坏 JSON 结构。
3. **保留音乐骨架**：去噪与量化以“听感更干净、留影叠录更齐整”为唯一标准，避免过度量化导致抒情乐句僵硬。

## 二、标准精修四步法

### 第 1 步：运行体检脚本分析工程现状
读取目标 `.skyduet` 文件并用 Python 统计以下指标，先向用户展示简洁诊断摘要：
- 曲目 BPM、总时长、推荐留影切片范围（`duetClip`）与当前 `targetKey`。
- 各轨道的 `sourceKind`、`mapping.mode`、`targetInstrumentId`、音符总数、音域跨度、短碎音占比（`< 80ms`）、疑似八度倍频误跳次数（相邻音符在 `< 150ms` 内突变 `±12` 半音后立刻回落）与离调半音比例。

### 第 2 步：执行结构化乐理精修（按用户指令组合）
- **八度倍频毛刺修复**：对 Basic Pitch 常见的一闪而过 `±12` 半音倍频跳变，按前后平稳声部还原至正确八度。
- **离调孤立碎音清理**：剔除时长极短（如 `< 70ms`）、力度偏弱且不属于当前调式及常见经过音的孤立鬼音。
- **柔和节拍量化（Soft Quantization）**：按 BPM 将起音时间以可调强度（默认 `60%～75%` 柔和吸附，而非死板 100% 拍平）对齐至 16 分或 8 分音符网格，使钢琴、鼓与弦乐在留影叠录时咬拍紧密。
- **人声主旋律单音整理**：确保主旋律轴无异常重叠双音，长音连奏保持合理时值。
- **光遇多轨乐器重配**：结合各轨音域与情绪推荐更契合的光遇 32 款乐器组合（如主歌竖琴、副歌钢琴 + 凯旋小提琴延音、大提琴托底、预言鼓切分节奏），并按最早进拍原则重算 `recordOrder` 与 `isAnchorTrack`。

### 第 3 步：结构校验与回写
写回前用 Python 校验：
1. JSON 语法合法且 `schemaVersion == "1.1"`；
2. 所有 `mapping.mode` 属于 `melody_15key` / `pitched_8key` / `gm_drum_8key` / `melody_to_drum_8key`；
3. 所有音符 `timeMs` 按升序排列、`durationMs >= 30`、`velocity` 在 `1..=127` 范围内。

### 第 4 步：交付与试听反馈
向用户汇报精修前后量化对比（删除碎音数、修复跳音数、轨道调整清单），提示用户在 `SkyDuet` 中重新加载精修后的 `.skyduet` 工程（在曲库重新导入/打开，或在后续版本「从磁盘重载」按钮上线后一键刷新）并用本地真实游戏音色试听；根据听感反馈继续按时间段（如 `00:25–00:40`）定向微调。
