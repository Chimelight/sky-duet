简体中文 | [English](README.en.md)

# SkyDuet

《光·遇》（Sky: Children of the Light）Steam PC 端自动演奏与单人留影叠轨合奏桌面助手。

## 核心能力

- **多格式乐谱导入与外置 AI 编曲桥接**：曲库支持直接拖入标准 MIDI（`.mid` / `.midi`）、Sky Studio 琴谱（`.json` / `.txt`）以及 `.skyduet` 工程文件；高质量音频转谱与多轨原生编曲由外置 Agent Skill 套件（[`skills/skyduet-arranger/`](skills/skyduet-arranger/SKILL.md)）衔接——客户端自动原子导出含全量乐器画像、采音声学档案与鼓档映射的 `inventory.json`，并通过无常驻线程的 `inbox/` 投递目录完成校验入库，配合编配台的路径复制与磁盘安全热重载形成精修闭环。历史版本已生成的 `audio_ai` 工程保持平滑可读与正常演奏（若曾安装过旧版内置离线 AI 环境，可自行手动删除 `%LOCALAPPDATA%\SkyDuet-AI` 释放磁盘空间，客户端不会静默删除该目录）。
- **内置 37 款《光·遇》真实可演奏乐器与游戏内图标**：预置 37 款《光·遇》可演奏乐器的音域、延音画像与游戏内透明图标（署名来源见 `THIRD_PARTY_NOTICES.md`），支持运行期新增季节乐器、上传自定义本地图标及 8 键鼓听感标定（含校准后的 `drum_standard` 映射）；内置自动采音（Auto-Sampler）可通过单会话 Windows WASAPI Loopback 逐键录制真实音色并沉淀 `manifest.json` 声学档案，本地试听优先播放自采真实音色。
- **歌曲聚合曲库与双场景留影叠轨合奏**：曲库按歌曲（`songId`）自动聚合同一首歌的多个编排版本并支持在工作台即时切换，彻底取代旧版割裂的演奏模式开关；`.skyduet` v1.2 内置「公共共享空间（120s）」与「音乐大厅留影（60s）」双场景独立窗口槽位及 3 轨留影上限提示，支持任意单轨独奏与多轨叠录合奏。
- **无损轨道编排、八度锁定与旋律转鼓**：`.skyduet` v1.2 采用无损原始音符（`sourceNotes`）与动态映射层解耦，支持增删、复制、合并、拆分轨道与低音轨显式原八度锁定（`lockOctaveShift`），并提供 4 种热切换模式：`melody_15key`、`pitched_8key`、`gm_drum_8key` 以及 `melody_to_drum_8key`（支持用 8 键鼓敲全曲主旋律）。
- **自动 Highlight 推荐**：综合旋律密度、副歌自相似度、多轨丰满度与乐句边界评分，在当前留影场景窗（120s / 60s）内输出 Top 3 候选片段。
- **听音校准场景 Key & 音频回环自动对拍**：基于 YIN 基频检测与结合锚点轨乐器八度换算的窄带谐波音头识别，不读取也不注入游戏内存，通过系统按键模拟与 WASAPI 音频回环完成场景大调识别与留影多层叠录毫秒级锚点对拍。
- **双窗口、独立穿透热键与中英双语桌面界面**：Tauri 2 + React + TypeScript + Tailwind CSS，支持跟随系统浅/深双主题与简体中文 / English 实时切换（主工作台、三态透明悬浮窗及软件内更新日志同步生效）；悬浮窗拆分独立手动穿透热键 `Alt+L` 并与演奏自动锁定分离；导入与自定义图标选择接入原生文件对话框，在 Windows 管理员提权下同样可用。
- **软件内更新与一键脱敏反馈**：支持软件内自动/手动检查 GitHub Releases 新版本（含可选 Alpha 预览版通道），流式下载并核对 `SHA256SUMS.txt` 后拉起安装；开发排障工具（日志、PAT、`inventory.json`/`inbox/` 上下文路径与 `.skyduet` 热重载）统一收拢在开发者模式，普通用户可一键生成脱敏诊断报告并预填或直发 GitHub Issue。

## 安全与隐私

- **不读内存、不注入**：仅调用操作系统原生按键模拟与音频输出回环接口，不修改游戏进程与游戏文件。
- **离线本地处理**：曲谱解析、编配映射与本地试听全部在本机运行，不上传用户的乐谱或工程文件。
- **自动路径与令牌脱敏**：一键诊断上报自动将本机用户目录替换为 `%USERPROFILE%` / `$HOME`，并脱敏 GitHub Token 与 Bearer 凭据。
- **独立密钥文件隔离**：可选配置的 GitHub Fine-grained PAT 仅存放在数据目录下的独立文件 `github_token.secret`，不会写入 `settings.json` 或运行日志。

## 仓库结构

```text
sky-duet/
├── docs/                  # 调研报告、数据字典、PRD V1.0、UI 规范、架构设计与阶段验证报告
├── THIRD_PARTY_NOTICES.md # 第三方素材署名与许可声明（含游戏内乐器图标来源）
├── data/instruments.json  # 内置 37 款《光·遇》真实可演奏乐器基线画像（支持运行期新增自定义乐器与本地图标）
├── skills/skyduet-arranger/ # 面向外置 AI Agent 的《光·遇》原生多轨编曲 Skill 套件、声学参考与 Python 单测
├── crates/
│   ├── skyduet-core/      # 零系统依赖纯 Rust 编配、移调、Highlight、DSP 与离线试听核心库
│   └── skyduet-platform/  # 跨平台调度器、防卡键守卫、自动采音器与 Windows SendInput/WASAPI 驱动
└── apps/desktop/          # Tauri 2 + React 桌面主工作台与三态悬浮窗客户端
```

## 快速开发与运行

### 1. 运行核心算法、平台层与编曲 Skill 测试（macOS / Windows 通用）

```bash
cargo test --workspace
python3 -m unittest discover -s skills/skyduet-arranger/tests -v
```

### 2. 命令行试跑任意 MIDI / Sky JSON 并导出离线试听 WAV

```bash
cargo run --bin skyduet-poc -- --demo
# 或指定任意本地曲谱：
cargo run --bin skyduet-poc -- /path/to/song.mid
```

### 3. 本地启动桌面客户端（macOS 编配与试听预览 / Windows 实机联调）

```bash
cd apps/desktop
pnpm install
pnpm tauri dev
```

### 4. 构建 Windows 安装包

在 Windows 10/11 本机执行 `cd apps/desktop && pnpm tauri build`，或推送 `v*` 标签 / 手动触发 `.github/workflows/release.yml` 自动产出 NSIS `.exe` 安装包、绿色便携 `.zip` 与 `SHA256SUMS.txt`。

## 协作与 GitHub Issue 工作流

- 新需求与缺陷修复均以 GitHub Issue 为起点：提交 Issue 后先完成方案诊断并经维护者确认，再推进实现并通过 PR / Commit 关联 `Closes #<N>`。
- 提交前需通过 `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`、`python3 -m unittest discover -s skills/skyduet-arranger/tests -v` 与 `cd apps/desktop && pnpm build`，更多贡献规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。
