简体中文 | [English](README.en.md)

# SkyDuet

《光·遇》（Sky: Children of the Light）Steam PC 端自动演奏与单人留影叠轨合奏桌面助手。

## 核心能力

- **离线 AI 音频一键转多轨乐谱（V2 Sidecar）**：直接拖入 `.mp3` / `.wav` / `.flac` / `.m4a` / `.ogg`，内置免费离线开源模型（Demucs 4 轨分离 + Basic Pitch ONNX 音符识别 + 三频段鼓点检测 + 光遇碎音过滤）自动生成带第 10 通道鼓轨的标准多轨 `.mid`。主安装包保持轻量，设置页支持国内清华镜像源与可选 CUDA 一键初始化。
- **内置 37 款《光·遇》真实可演奏乐器与游戏内图标**：预置 37 款《光·遇》可演奏乐器的音域、延音画像与游戏内透明图标（署名来源见 `THIRD_PARTY_NOTICES.md`），支持运行期新增季节乐器、上传自定义本地图标及 8 键鼓听感标定；内置自动采音（Auto-Sampler）可通过 Windows WASAPI Loopback 逐键录制游戏内真实乐器音色，本地试听优先播放自采真实音色。
- **双演奏模式**：支持「公共现场完整独奏（无时长上限，多轨主旋律优先精简合并）」与「留影叠轨合奏（Shared Memory Duets，可配置 60s / 30s 窗口）」。
- **自由轨道编排与旋律转鼓**：`.skyduet` v1.1 采用无损原始音符（`sourceNotes`）与动态映射层解耦，支持增删、复制、合并、拆分轨道，并提供 4 种热切换模式：`melody_15key`、`pitched_8key`、`gm_drum_8key` 以及 `melody_to_drum_8key`（支持用 8 键鼓敲全曲主旋律）。
- **自动 Highlight 推荐**：综合旋律密度、副歌自相似度、多轨丰满度与乐句边界评分，在留影窗口内输出 Top 3 候选片段。
- **听音校准场景 Key & 音频回环自动对拍**：基于 YIN 基频检测与窄带谐波音头识别，不读取也不注入游戏内存，通过系统按键模拟与 WASAPI 音频回环完成场景大调识别与留影多层叠录毫秒级锚点对拍。
- **双窗口与中英双语桌面界面**：Tauri 2 + React + TypeScript + Tailwind CSS，支持跟随系统浅/深双主题，内置简体中文 / English 实时切换（主工作台与游戏内三态透明穿透悬浮窗同步生效）。
- **本地工程协同、软件内更新与一键脱敏反馈**：编配台支持一键复制本地 `.skyduet` 路径并从磁盘安全热重载（配合外部编辑器或本地 AI 工具二次精修，文件损坏时保留当前内存工程）；支持软件内自动/手动检查 GitHub Releases 新版本（含可选 Alpha 预览版通道），流式下载并核对 `SHA256SUMS.txt` 后拉起安装；支持一键生成脱敏诊断报告并预填或直发 GitHub Issue。

## 安全与隐私

- **不读内存、不注入**：仅调用操作系统原生按键模拟与音频输出回环接口，不修改游戏进程与游戏文件。
- **离线本地处理**：V2 AI 音频分轨与扒谱全部在本地隔离环境运行，不上传用户的音频或乐谱文件。
- **自动路径与令牌脱敏**：一键诊断上报自动将本机用户目录替换为 `%USERPROFILE%` / `$HOME`，并脱敏 GitHub Token 与 Bearer 凭据。
- **独立密钥文件隔离**：可选配置的 GitHub Fine-grained PAT 仅存放在数据目录下的独立文件 `github_token.secret`，不会写入 `settings.json` 或运行日志。

## 仓库结构

```text
sky-duet/
├── docs/                  # 调研报告、数据字典、PRD V1.0、UI 规范、架构设计与阶段验证报告
├── THIRD_PARTY_NOTICES.md # 第三方素材署名与许可声明（含游戏内乐器图标来源）
├── data/instruments.json  # 内置 37 款《光·遇》真实可演奏乐器基线画像（支持运行期新增自定义乐器与本地图标）
├── crates/
│   ├── skyduet-core/      # 零系统依赖纯 Rust 编配、移调、Highlight、DSP 与离线试听核心库
│   └── skyduet-platform/  # 跨平台调度器、防卡键守卫、自动采音器与 Windows SendInput/WASAPI 驱动
├── plugins/
│   └── audio-transcriber/ # 离线 AI 音频分轨与扒谱 Sidecar 插件脚本及单元测试
└── apps/desktop/          # Tauri 2 + React 桌面主工作台与三态悬浮窗客户端
```

## 快速开发与运行

### 1. 运行核心算法、平台层与离线插件测试（macOS / Windows 通用）

```bash
cargo test --workspace
python3 -m unittest discover -s plugins/audio-transcriber/tests -v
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
- 提交前需通过 `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`、`python3 -m unittest discover -s plugins/audio-transcriber/tests -v` 与 `cd apps/desktop && pnpm build`，更多贡献规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。
