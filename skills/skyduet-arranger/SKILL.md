---
name: skyduet-arranger
description: Native SkyDuet (.skyduet v1.1) musical arrangement, score polishing, soft acoustic inspection, zero-velocity true-sample preview rendering, and compliant project export workflow for Sky: Children of the Light.
---

# SkyDuet 外置 Agent 编曲与精修套件（唯一真源）

本 Skill 是 `SkyDuet`（`Chimelight/sky-duet`）面向外部 AI Agent 的**唯一权威编曲与乐谱精修规范**，同时覆盖「从零原生编曲」与「既有 `.skyduet` v1.1 乐谱精修」。原 `.agents/skills/skyduet-arrange-polish/SKILL.md` 已收口为指向本目录的薄入口。

核心设计哲学：**「薄物理底线 + 软体检雷达 + 高艺术自由度」**。
绝不把编曲写成僵化 Linter 去扼杀不同曲风的表达可能；只守住 4 条工程与物理底线，其余听感与乐理问题一律通过客观软体检报告呈现，由 Agent 结合**亲耳实听**自主裁决。

---

## 一、四条硬底线（必须遵守）

1. **只用用户已有乐器，导出合法且无损的 `.skyduet` v1.1**
   - 编曲前先读取本地乐器池（优先 `<data_dir>/inventory.json`，未生成时扫描 `<data_dir>/user_samples/` 并对照仓库 `data/instruments.json`），只编用户实际拥有或已采音的乐器。
   - 导出严格遵循 `.skyduet` v1.1 协议：无损保留 `sourceNotes`（`INV-2`），仅使用合法枚举值；轨道与文件名使用 ASCII 安全 ID；所有脚本写文件必须**先写 `.tmp` 再原子重命名**，防止半写损坏或覆盖冲突。
   - 按需在 `mapping` 中预留兼容字段 `lockOctaveShift: true`（低音或固定音域轨防静默抬八度），在 `duetClip` 中写入 `maxLimitMs: 120000`（普通留影）或 `60000`（音乐厅），确保现行客户端反序列化零报错。
2. **严禁跨物理族硬转**
   - 绝不拿钢琴独奏谱通过“拉长时值/拆轨”等机械规则硬转成延音乐器独奏或合奏（实测发碎、生硬）。
   - 一首歌按需原生编配多达 3 种形态：**非延音独奏版**（钢琴/竖琴/吉他等）、**延音乐器独奏版**（按慢起音与歌唱性原生写作）、**动态合奏版**（按曲风从用户已有乐器池动态选配，不写死固定配器）。
3. **默认适配光遇留影实机物理上限（按用户指令随时可放开）**
   - 普通共享记忆留影上限 **`120s`**（建议有效演奏时长 `<= 115s`，预留 `leadBufferMs: 2000`、`tailBufferMs: 3000`）；
   - 音乐厅留影高光切片上限 **`60s`**（建议 `<= 55s`）；
   - 同场景留影合奏上限 **最多 `3` 轨**（第 4 轨游戏限制录制；若用户明确要做长独奏或 4 人实时联机合奏，可主动放开）。
4. **必须真采样零力度预渲染并亲耳复听**
   - 交付前必须调用 `scripts/render_and_compile.py`，优先使用用户本地 `<data_dir>/user_samples/` 执行**100% 恒定零力度、波谷去串音、无 `tanh` 削波、轻线性大厅混响**渲染，导出 `< 1.3 MB` 试听 MP3（或无 `ffmpeg` 时回退 WAV）。
   - **严禁未实际聆听渲染音频就脑补听感并宣称完成**；发现句中断裂、伴奏打架或律动塌陷，应迭代修改后再听一遍确认。

---

## 二、参考资料与本地脚本清单

动手前按需阅读两份核心参考文档：

- **物理边界与声学真相**：[`references/sky_acoustics.md`](references/sky_acoustics.md)（光遇零力度物理特性、120s/60s/3 轨实机上限、延音分档连奏参数、280ms 前键串音波谷裁切、校准后的 `drum_standard` 8 键音色表、锁八度兼容机制）。
- **开放式编曲调色板**：[`references/arrangement_palette.md`](references/arrangement_palette.md)（一首歌 3 版原生定位、一唱一和 / 双主旋律复调 / 极简留白 / 段落密度档位推升等开放写法、常见听感雷区与动态选配思路）。

配套本地脚本（均位于 `skills/skyduet-arranger/scripts/`，核心路径零第三方强依赖，装有 `numpy` / `librosa` / `ffmpeg` 时自动增强）：

| 脚本 | 职责 | 关键原则 |
| :--- | :--- | :--- |
| `scripts/extract_anchors.py` | 轻量本地 MIR 参考锚点提取（支持 MIDI、`.skyduet`、缓存 MIR JSON 与音频），输出节拍、调性、和弦、旋律轮廓、小节能量与 120s/60s 高光窗 | **参考拐杖，非创作牢笼**；缺少可选音频库时自动降级，不崩溃 |
| `scripts/inspect_score.py` | 软体检雷达（支持编曲中间 JSON 与 `.skyduet` v1.1），输出客观热点报告 | **只提示热点，不硬拦创作**；由 Agent 结合实听自主裁决 |
| `scripts/render_and_compile.py` | 真采样零力度预渲染 + 分档连奏辅助 + 规范 `.skyduet` v1.1 编译导出 | 无 `tanh` 削波；支持 `lockOctaveShift` 与 `maxLimitMs: 120000`；全量 `.tmp` 原子写盘 |

---

## 三、标准工作流

### 场景 A：原生编曲（新歌编配）

#### 第 0 步：盘点用户乐器池与确认目标版本
- 读取本地数据目录 `<data_dir>`（Windows 默认 `%APPDATA%\com.chimelight.skyduet`，macOS 默认 `~/Library/Application Support/com.chimelight.skyduet`，Linux 默认 `$XDG_DATA_HOME/com.chimelight.skyduet`）：
  1. 优先读取 `<data_dir>/inventory.json`；
  2. 若尚未生成，扫描 `<data_dir>/user_samples/` 下的子目录名并对照仓库 `data/instruments.json` 确认已采音乐器及其 `supportsSustain`、`baseOctave`、`minMidiC` / `maxMidiC`。
- 与用户明确：需要哪些版本（非延音独奏 / 延音独奏 / 动态合奏）、场景窗（`120s` 普通留影 / `60s` 音乐厅 / 自由时长）与轨数上限（默认 `<= 3` 轨留影）。

#### 第 1 步：提取参考锚点（可选，建议用于冷门曲或原曲对结构）
```bash
python skills/skyduet-arranger/scripts/extract_anchors.py \
  --input path/to/song.mid \
  --output work/anchors.json \
  --window-sec 120
```
输入支持 `.mid` / `.midi`、`.skyduet`、已有 MIR 缓存 `.json` 或音频 `.wav` / `.mp3` / `.flac`。锚点文件包含：估算 BPM、小节/拍网格、候选 12 大调与调内命中率、逐小节和弦与相对能量、人声/上声部旋律轮廓、以及推荐的 `120s` 全曲窗与 `60s` 音乐厅高光窗。

#### 第 2 步：编写编曲方案（中间 JSON 或直接构造 `.skyduet`）
结合 `references/sky_acoustics.md` 与 `references/arrangement_palette.md` 进行原生写作。中间编曲 JSON 推荐结构（也可直接传入标准 `.skyduet` v1.1）：

```json
{
  "title": "示例曲目 (动态合奏版)",
  "bpm": 80.0,
  "targetKey": 8,
  "playMode": "duet",
  "sourceType": "midi",
  "maxLimitMs": 120000,
  "leadBufferMs": 2000,
  "tailBufferMs": 3000,
  "highlightClip": { "maxLimitMs": 60000, "startMs": 45000, "endMs": 100000 },
  "tracks": [
    {
      "id": "track_piano",
      "name": "主唱与流动伴奏 · 常规钢琴",
      "instrumentId": "piano_standard",
      "role": "melody",
      "isAnchorTrack": true,
      "lockOctaveShift": false,
      "events": [
        { "timeSec": 0.22, "durationSec": 1.1, "keyIndex": 0, "role": "accomp", "section": "intro" },
        { "timeSec": 0.38, "durationSec": 1.1, "keyIndex": 4, "role": "accomp", "section": "intro" }
      ]
    },
    {
      "id": "track_violin",
      "name": "抒情接力领唱 · 凯旋小提琴",
      "instrumentId": "violin_triumph",
      "role": "melody",
      "applyLegato": true,
      "events": [
        { "timeSec": 24.0, "durationSec": 0.9, "keyIndex": 7, "role": "melody", "arcId": "arc1", "section": "verse_b" }
      ]
    }
  ]
}
```
要点提示：
- 锚点轨（`isAnchorTrack: true`）第 1 个音符与第 2 个音符建议拉开 **`>= 150ms`**，确保实机音频对拍窄带检测稳锁。
- 延音乐器轨标注 `"applyLegato": true` 并给连续乐句标 `"arcId"`，`render_and_compile.py` 会按音程分档自动处理连奏（三度及以上 `+95ms`、大小二度 `+30ms`、同音重弓 `-22ms`），并保留不同 `arcId` 之间的真实呼吸休止。
- 低音轨（如 `contrabass`）标注 `"lockOctaveShift": true`，导出时保留 `lockOctaveShift: true`；若需在 `#74` 合入前的客户端上立即实机演奏，可额外传 `--legacy-octave-lock` 启用兼容偏移编码。

#### 第 3 步：运行软体检雷达
```bash
python skills/skyduet-arranger/scripts/inspect_score.py \
  --input work/arrangement.json \
  --instruments data/instruments.json \
  --max-limit-sec 120 \
  --max-tracks 3
```
检查报告中的客观热点（仅提示、不报错卡死）：
- 时长与 120s / 60s 留影窗关系、轨数与 3 轨留影上限关系；
- 锚点轨起拍隔离度（首音到次音间隔是否 `< 150ms`）；
- 跨轨 / 伴奏 1.0s 余音期内的近音冲突热点（`m2 / M2 / tritone / M7 / m9`）；
- 伴奏低音域越过主旋律（声部交叉）与少音型高频抽搐（“缝纫机”检测）；
- 各段落音符密度曲线（确认是否存在真实段落推进，而非全程扁平）；
- 延音乐器乐句内断口（`>= 50ms` 静默）、相邻半音长叠音（`> 50ms`）与同音零间隙冲突；
- 协议字段、调内音高与键位合法性检查。

#### 第 4 步：真采样预渲染、亲耳复听与 `.skyduet` 原子导出
```bash
python skills/skyduet-arranger/scripts/render_and_compile.py \
  --input work/arrangement.json \
  --samples-dir "<data_dir>/user_samples" \
  --out-dir work/out \
  --prefix my_song_duet \
  --max-limit-ms 120000
```
该命令将原子产出（均经 `.tmp` 重命名）：
- `my_song_duet.skyduet`（规范 `.skyduet` v1.1，含 `maxLimitMs: 120000` 与按需 `lockOctaveShift: true`）；
- `my_song_duet_dry.wav`、`my_song_duet_reverb.wav`（无 `tanh` 线性大厅混响）；
- `my_song_duet_reverb.mp3`（自动调码率压至 `< 1.3 MB`，便于 Agent 直接读取试听；未装 `ffmpeg` 时跳过 MP3 并在摘要提示）。

**复听与迭代**：读取生成的试听音频逐段确认旋律清晰度、延音连贯度、律动层次与收尾自然度；若有瑕疵回到第 2 步微调，直到真实听感过关后再交由用户导入 SkyDuet。

---

### 场景 B：精修既有 `.skyduet` v1.1 工程（兼容原 `skyduet-arrange-polish`）

当用户提供现成的 `.skyduet` 文件（例如 MIDI 导入或旧谱）要求降噪、量化或重配乐器时：
1. **无损备份优先**：任何改写前，先在同一目录原子复制只读备份 `<原名>_backup_<YYYYMMDD_HHMM>.skyduet`。
2. **先体检再动刀**：直接对原 `.skyduet` 运行 `scripts/inspect_score.py`，向用户汇报 BPM、时长、调式命中率、短碎音（`< 80ms`）、疑似 `±12` 半音八度倍频毛刺、离调音比例及声部冲突热点。
3. **定向精修**：
   - 修复一闪而过的 `±12` 半音八度跳变与极短离调鬼音；
   - 柔和节拍量化（默认 `60%–75%` 柔和吸附，避免抒情句死板拍平）；
   - 整理人声主旋律单音线条，或结合 `inventory.json` 重配更契合的乐器并重算 `recordOrder` / `isAnchorTrack`；
   - 如需改为延音乐器版或合奏版，**不得机械拉伸旧谱**，须遵循硬底线第 2 条原生重写该声部。
4. **回写与实听复检**：通过 `render_and_compile.py` 校验结构、预渲染并亲耳试听，确认无误后原子回写目标 `.skyduet`，提示用户在 SkyDuet 中重新加载试听。

---

## 四、合规与安全红线

- **绝不提交侵权音频或模型（`NG-2`）**：严禁将游戏客户端解包音频、本地 `user_samples/` 录音、个人测试 MP3 或大型模型权重提交到仓库。
- **绝不泄露本机隐私信息（`INV-7`）**：文档、脚本、测试、提交信息与生成说明中一律使用相对路径、`<data_dir>`、`%APPDATA%` 或 `$HOME` 占位符，严禁写入真实用户名绝对路径或个人邮箱。
- **尊重固定属性（`INV-3`）**：`supportsSustain` 为乐器固定元数据属性，脚本不得探测或覆写客户端配置中的延音标记。
