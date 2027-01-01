---
name: skyduet-arrange-polish
description: Thin pointer to the canonical SkyDuet arrangement and .skyduet v1.2 polishing skill in skills/skyduet-arranger/.
---

# SkyDuet 本地乐谱编曲与精修入口（指向唯一真源）

> 本文件为兼容既有 `.agents/skills/` 路由表的薄入口。为避免双份编曲规范漂移，`SkyDuet` 的全部编曲与 `.skyduet` v1.2 乐谱精修规则、声学参考与辅助脚本已统一收口至唯一真源：
>
> - **唯一权威入口**：[`skills/skyduet-arranger/SKILL.md`](../../../skills/skyduet-arranger/SKILL.md)
> - **声学与实机边界**：[`skills/skyduet-arranger/references/sky_acoustics.md`](../../../skills/skyduet-arranger/references/sky_acoustics.md)
> - **开放式编曲调色板**：[`skills/skyduet-arranger/references/arrangement_palette.md`](../../../skills/skyduet-arranger/references/arrangement_palette.md)

## 执行指引

收到任何「新歌原生编曲」或「既有 `.skyduet` 降噪、量化、重配精修」任务时，请直接加载并遵循 [`skills/skyduet-arranger/SKILL.md`](../../../skills/skyduet-arranger/SKILL.md)，配合以下标准脚本完成闭环：

1. `skills/skyduet-arranger/scripts/extract_anchors.py` — 轻量本地参考锚点提取（MIDI / `.skyduet` / 缓存 MIR JSON / 音频）；
2. `skills/skyduet-arranger/scripts/inspect_score.py` — 软体检雷达（支持读取 `inventory.json`，仅客观提示热点，不硬拦创作）；
3. `skills/skyduet-arranger/scripts/render_and_compile.py` — 零力度真采样预渲染、亲耳复听验证与 `.tmp` 原子写盘导出纯净 `.skyduet` v1.2（支持 `--inbox-dir` 原子投递）。

精修既有 `.skyduet` 工程前仍须先创建同目录只读备份（`<原名>_backup_<YYYYMMDD_HHMM>.skyduet`），严守 `sourceNotes` 无损保留（`INV-2`）与 `supportsSustain` 固定属性红线（`INV-3`）。
