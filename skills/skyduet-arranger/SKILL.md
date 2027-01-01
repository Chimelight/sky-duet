---
name: skyduet-arranger
description: Native SkyDuet (.skyduet v1.2) musical arrangement, score polishing, soft acoustic inspection, zero-velocity true-sample preview rendering, inventory.json acoustic/drum integration, and atomic inbox/ delivery workflow for Sky: Children of the Light.
---

# SkyDuet 外置 Agent 编曲与精修套件（唯一真源）

本 Skill 是 `SkyDuet`（`Chimelight/sky-duet`）面向外部 AI Agent 的**唯一权威编曲与乐谱精修规范**，同时覆盖「从零原生编曲」与「既有 `.skyduet`（v1.0 / v1.1 / v1.2）乐谱精修」。原 `.agents/skills/skyduet-arrange-polish/SKILL.md` 已收口为指向本目录的薄入口。

核心设计哲学：**「薄物理底线 + 软体检雷达 + 高艺术自由度」**。
绝不把编曲写成僵化 Linter 去扼杀不同曲风的表达可能；只守住 4 条工程与物理底线，其余听感与乐理问题一律通过客观软体检报告呈现，由 Agent 结合**亲耳实听**自主裁决。

---

## 一、四条硬底线（必须遵守）

1. **只用用户已有乐器，导出纯净 `.skyduet` v1.2 并原子投递至 `inbox/`**
   - 编曲前先读取本地 `<data_dir>/inventory.json`（由 SkyDuet 桌面端自动维护，涵盖全部内置与自定义乐器、已采音状态、来自 `user_samples/<id>/manifest.json` 的观察型 `acousticProfile` 及各打击乐 `drumProfiles` 映射；未生成时可扫描 `<data_dir>/user_samples/` 并对照仓库 `data/instruments.json`），只编用户实际拥有或已采音的乐器。
   - 导出严格遵循纯净 **Schema v1.2**：
     - `"schemaVersion": "1.2"`，**零旧版 `"playMode"` 字段**；
     - 无损保留 `sourceNotes`（`INV-2`），仅使用合法枚举值；
     - 规范写入歌曲聚合元信息 `meta.songId`（ASCII 安全 ID）、`meta.songTitle`、`meta.arrangementLabel`（同一首歌的多版本将自动归组）；
     - 使用 `duetClip.sceneMode`（`full_song` / `shared_memory` / `harmony_hall` / `custom`）及双场景槽位 `duetClip.sharedMemoryClip` / `duetClip.harmonyHallClip`；
     - 低音或固定音域轨原生启用 `mapping.lockOctaveShift: true`；
     - 所有写盘与投递到 `<data_dir>/inbox/` 的 `.skyduet` 必须**先写同目录 `.tmp` 再原子重命名**（`render_and_compile.py --inbox-dir` 已内置），严禁直接覆写 `projects/index.json`。
2. **严禁跨物理族硬转**
   - 绝不拿钢琴独奏谱通过“拉长时值/拆轨”等机械规则硬转成延音乐器独奏或合奏（实测发碎、生硬）。
   - 一首歌按需原生编配多达 3 种形态（共享同一个 `meta.songId`）：**非延音独奏版**（钢琴/竖琴/吉他等）、**延音乐器独奏版**（按慢起音与歌唱性原生写作）、**动态合奏版**（按曲风从用户已有乐器池动态选配，不写死固定配器）。
3. **默认适配光遇留影实机物理上限（按用户指令随时可放开）**
   - 普通共享记忆留影上限 **`120s`**（`sceneMode: "shared_memory"`，`maxLimitMs: 120000`，建议有效演奏时长 `<= 115s`，预留 `leadBufferMs: 2000`、`tailBufferMs: 3000`）；
   - 音乐厅留影高光切片上限 **`60s`**（`sceneMode: "harmony_hall"`，`maxLimitMs: 60000`，建议 `<= 55s`），可在同一份工程通过 `duetClip.harmonyHallClip` 同步留存高光窗口；
   - 同场景留影合奏上限 **最多 `3` 轨**（第 4 轨游戏限制录制；若用户明确要做长独奏或 4 人实时联机合奏，可主动放开）。
4. **必须真采样零力度预渲染并亲耳复听**
   - 交付前必须调用 `scripts/render_and_compile.py`，结合 `<data_dir>/inventory.json` 与 `<data_dir>/user_samples/` 执行**100% 恒定零力度、波谷去串音、无 `tanh` 削波、轻线性大厅混响**渲染，导出 `< 1.3 MB` 试听 MP3（或无 `ffmpeg` 时回退 WAV）。
   - **严禁未实际聆听渲染音频就脑补听感并宣称完成**；发现句中断裂、伴奏打架或律动塌陷，应迭代修改后再听一遍确认。

---

## 二、参考资料与本地脚本清单

动手前按需阅读两份核心参考文档：

- **物理边界与声学真相**：[`references/sky_acoustics.md`](references/sky_acoustics.md)（光遇零力度物理特性、120s/60s/3 轨实机上限、延音分档连奏参数、280ms 前键串音波谷裁切、`acousticProfile` 声学档案、校准后的 `drum_standard` 8 键音色表与 `lockOctaveShift` 原生锁八度）。
- **开放式编曲调色板**：[`references/arrangement_palette.md`](references/arrangement_palette.md)（一首歌 3 版原生定位、一唱一和 / 双主旋律复调 / 极简留白 / 段落密度档位推升等开放写法、常见听感雷区与动态选配思路）。

配套本地脚本（均位于 `skills/skyduet-arranger/scripts/`，核心路径零第三方强依赖，装有 `numpy` / `librosa` / `ffmpeg` 时自动增强）：

| 脚本 | 职责 | 关键原则 |
| :--- | :--- | :--- |
| `scripts/extract_anchors.py` | 轻量本地 MIR 参考锚点提取（支持 MIDI、`.skyduet`、缓存 MIR JSON 与音频），输出节拍、调性、和弦、旋律轮廓、小节能量与 120s/60s 高光窗 | **参考拐杖，非创作牢笼**；缺少可选音频库时自动降级，不崩溃 |
| `scripts/inspect_score.py` | 软体检雷达（支持编曲中间 JSON 与 `.skyduet` v1.0–v1.2），读取 `inventory.json` 核对已采乐器池、声学摘要与鼓映射 | **只提示热点，不硬拦创作**；由 Agent 结合实听自主裁决 |
| `scripts/render_and_compile.py` | 真采样零力度预渲染 + 分档连奏辅助 + 纯净 `.skyduet` v1.2 编译导出 + 原子投递 `inbox/` | 零 `playMode`、无 `tanh` 削波、支持 `acousticProfile` / `drumProfiles` 与全量 `.tmp` 原子写盘 |

---

## 三、标准工作流

### 场景 A：原生编曲（新歌编配）

#### 第 0 步：获取本地上下文路径并盘点乐器池
- 用户可在 SkyDuet 桌面端 **「设置 → 开发者模式 → 外置编曲上下文与 Skill 桥接」** 一键复制 `data_dir` / `inventory.json` / `inbox/` 路径；默认位置为：
  - Windows：`%APPDATA%\com.chimelight.skyduet`
  - macOS：`~/Library/Application Support/com.chimelight.skyduet`
  - Linux：`$XDG_DATA_HOME/com.chimelight.skyduet`
- 优先读取 `<data_dir>/inventory.json`：
  1. 确认已采音与自定义乐器（`sampled: true`、`archetype`、`supportsSustain`、`baseOctave`、`minMidiC` / `maxMidiC`、`customPitchesC`）；
  2. 参考每款乐器的观察型 `acousticProfile`（`referencePeakDb` 与逐键 `rawPeakDb` / `attackMs` / `decay20dbMs` / `sustainMidDipDb`，缺失为 `null` 时按默认声学规律处理）；
  3. 读取 `drumProfiles` 了解用户当前 8 键打击乐映射与音色标签。
- 与用户明确：需要哪些版本（非延音独奏 / 延音独奏 / 动态合奏）、主场景（`shared_memory` 120s / `harmony_hall` 60s / `full_song`）与轨数上限（默认 `<= 3` 轨留影）。

#### 第 1 步：提取参考锚点（可选，建议用于冷门曲或原曲对结构）
```bash
python skills/skyduet-arranger/scripts/extract_anchors.py \
  --input path/to/song.mid \
  --output work/anchors.json \
  --window-sec 120
```
输入支持 `.mid` / `.midi`、`.skyduet`、已有 MIR 缓存 `.json` 或音频 `.wav` / `.mp3` / `.flac`。锚点文件包含：估算 BPM、小节/拍网格、候选 12 大调与调内命中率、逐小节和弦与相对能量、人声/上声部旋律轮廓、以及推荐的 `120s` 全曲窗与 `60s` 音乐厅高光窗。

#### 第 2 步：编写编曲方案（中间 JSON 或直接构造纯净 `.skyduet` v1.2）
结合 `references/sky_acoustics.md` 与 `references/arrangement_palette.md` 进行原生写作。中间编曲 JSON 推荐结构（也可直接传入标准 `.skyduet` v1.2）：

```json
{
  "title": "示例曲目",
  "songId": "song_example",
  "songTitle": "示例曲目",
  "arrangementLabel": "动态合奏版",
  "bpm": 80.0,
  "targetKey": 8,
  "sceneMode": "shared_memory",
  "sourceType": "midi",
  "maxLimitMs": 120000,
  "leadBufferMs": 2000,
  "tailBufferMs": 3000,
  "sharedMemoryClip": { "startMs": 0, "endMs": 115000 },
  "harmonyHallClip": { "startMs": 45000, "endMs": 100000 },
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
- 低音轨（如 `contrabass`）标注 `"lockOctaveShift": true`，v1.2 客户端原生锁死设定八度、不再静默自动居中抬高。
- 同一首歌导出多个版本（如钢琴独奏 / 小提琴独奏 / 3 轨合奏）时，统一复用同一个 ASCII `songId` 与中文 `songTitle`，分别设置清晰的 `arrangementLabel`，投递至 `inbox/` 后曲库自动聚合到同一张歌曲卡片下。

#### 第 3 步：运行软体检雷达
```bash
python skills/skyduet-arranger/scripts/inspect_score.py \
  --input work/arrangement.json \
  --inventory "<data_dir>/inventory.json" \
  --max-limit-sec 120 \
  --max-tracks 3
```
检查报告中的客观热点（仅提示、不报错卡死）：
- v1.2 Schema 字段合法性（`sceneMode`、`songId`、双场景槽位、键位与鼓映射范围）；
- 时长与 120s / 60s 留影窗关系、轨数与 3 轨留影上限关系；
- 锚点轨起拍隔离度（首音到次音间隔是否 `< 150ms`）；
- 跨轨 / 伴奏 1.0s 余音期内的近音冲突热点（`m2 / M2 / tritone / M7 / m9`）；
- 伴奏低音域越过主旋律（声部交叉）与少音型高频抽搐（“缝纫机”检测）；
- 各段落音符密度曲线（确认是否存在真实段落推进，而非全程扁平）；
- 延音乐器乐句内断口（`>= 50ms` 静默）、相邻半音长叠音（`> 50ms`）与同音零间隙冲突；
- 结合 `inventory.json` 的观察型声学摘要（`inventoryAcousticSummary`）与未锁八度风险提示。

#### 第 4 步：真采样预渲染、亲耳复听与 `inbox/` 原子热投递
```bash
python skills/skyduet-arranger/scripts/render_and_compile.py \
  --input work/arrangement.json \
  --inventory "<data_dir>/inventory.json" \
  --out-dir work/out \
  --prefix my_song_duet \
  --max-limit-ms 120000
```
确认听感完全满意后，附带 `--inbox-dir "<data_dir>/inbox"` 一步原子投递进 SkyDuet 曲库（脚本内部自动先写 `.tmp`、`fsync` 再原子 `rename`，触发 SkyDuet 曲库聚焦/切回防抖扫描或点击顶部「刷新曲库」按钮即刻安全归组入库，零手动 `F5`、零 `index.json` 覆盖冲突）：
```bash
python skills/skyduet-arranger/scripts/render_and_compile.py \
  --input work/arrangement.json \
  --inventory "<data_dir>/inventory.json" \
  --out-dir work/out \
  --inbox-dir "<data_dir>/inbox" \
  --prefix my_song_duet \
  --skip-audio
```
产出文件说明（全量经 `.tmp` 原子重命名）：
- `work/out/my_song_duet.skyduet`（纯净 `.skyduet` v1.2：含 `sceneMode`、双场景槽位、`meta.songId`/`songTitle`/`arrangementLabel`、`lockOctaveShift` 及 `drumProfiles` 映射，零旧 `playMode`）；
- `work/out/my_song_duet_dry.wav`、`work/out/my_song_duet_reverb.wav`（无 `tanh` 线性大厅混响，自动利用 `inventory.json` 的 `acousticProfile` 校准乐器相对响度）；
- `work/out/my_song_duet_reverb.mp3`（自动调码率压至 `< 1.3 MB`，便于 Agent 直接读取试听；未装 `ffmpeg` 时跳过 MP3 并在摘要提示）；
- `<data_dir>/inbox/my_song_duet.skyduet`（传入 `--inbox-dir` 时原子投递，SkyDuet 校验入库后会自动清理该原文件；若文件损坏超稳定窗则安全移至 `inbox/failed/` 并写 `.error.txt`，永不静默丢稿）。

**复听与迭代**：读取生成的试听音频逐段确认旋律清晰度、延音连贯度、律动层次与收尾自然度；若有瑕疵回到第 2 步微调，直到真实听感过关后再投递至 `inbox/`。

---

### 场景 B：精修既有 `.skyduet` 工程（兼容原 `skyduet-arrange-polish`）

当用户提供现成的 `.skyduet` 文件（v1.0 / v1.1 / v1.2，例如 MIDI 导入或旧谱）要求降噪、量化或重配乐器时：
1. **无损备份优先**：任何改写前，先在同一目录原子复制只读备份 `<原名>_backup_<YYYYMMDD_HHMM>.skyduet`。
2. **先体检再动刀**：直接对原 `.skyduet` 运行 `scripts/inspect_score.py --inventory "<data_dir>/inventory.json"`，向用户汇报 BPM、时长、调式命中率、短碎音（`< 80ms`）、疑似 `±12` 半音八度倍频毛刺、离调音比例及声部冲突热点。
3. **定向精修**：
   - 修复一闪而过的 `±12` 半音八度跳变与极短离调鬼音；
   - 柔和节拍量化（默认 `60%–75%` 柔和吸附，避免抒情句死板拍平）；
   - 整理人声主旋律单音线条，或结合 `inventory.json` 重配更契合的乐器并重算 `recordOrder` / `isAnchorTrack`；
   - 如需改为延音乐器版或合奏版，**不得机械拉伸旧谱**，须遵循硬底线第 2 条原生重写该声部。
4. **回写与实听复检**：通过 `render_and_compile.py` 升级为纯净 v1.2、预渲染并亲耳试听；确认无误后原子回写目标 `.skyduet`（或在开发者模式编配台点击「从磁盘重载」），也可另存新版本投递至 `inbox/` 归入同一首歌。

---

## 四、合规与安全红线

- **绝不提交侵权音频或模型（`NG-2`）**：严禁将游戏客户端解包音频、本地 `user_samples/` 录音、个人测试 MP3 或大型模型权重提交到仓库。
- **绝不泄露本机隐私信息（`INV-7`）**：文档、脚本、测试、提交信息与生成说明中一律使用相对路径、`<data_dir>`、`%APPDATA%` 或 `$HOME` 占位符，严禁写入真实用户名绝对路径或个人邮箱。
- **尊重固定属性（`INV-3`）**：`supportsSustain` 为乐器固定元数据属性，脚本不得探测或覆写客户端配置中的延音标记。
