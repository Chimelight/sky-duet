# SkyDuet

《光·遇》（Sky: Children of the Light）Steam PC 端自动演奏与单人留影叠轨合奏桌面助手。

## 核心能力

- **离线 AI 音频一键转多轨乐谱（V2 Sidecar）**：直接拖入 `.mp3` / `.wav` / `.flac` / `.m4a` / `.ogg`，内置免费离线开源模型（Demucs 4 轨分离 + Basic Pitch ONNX 音符识别 + 三频段鼓点检测 + 光遇碎音过滤）自动生成带第 10 通道鼓轨的标准多轨 `.mid`，主安装包仍保持轻量，设置页支持国内清华镜像源一键初始化。
- **双演奏模式**：支持「公共现场完整独奏（无时长上限，多轨主旋律优先精简合并）」与「留影叠轨合奏（Shared Memory Duets，可配置 60s / 30s 窗口）」。
- **自由轨道编排与旋律转鼓**：`.skyduet` v1.1 采用无损原始音符（`sourceNotes`）与动态映射层解耦，支持增删、复制、合并、拆分轨道，并提供 4 种热切换模式：`melody_15key`、`pitched_8key`、`gm_drum_8key` 以及 `melody_to_drum_8key`（支持用 8 键鼓敲全曲主旋律）。
- **自动 Highlight 推荐**：综合旋律密度、副歌自相似度、多轨丰满度与乐句边界评分，在留影窗口内输出 Top 3 候选片段。
- **一键实机自动采音（Auto-Sampler）**：通过 Windows WASAPI Loopback 自动逐键录制你已拥有的游戏内真实乐器音色，并自动判定八度档位与延音特性；本地试听引擎优先播放自采真实音色。
- **听音校准场景 Key & 音频回环自动对拍**：基于 YIN 基频检测与窄带谐波音头识别，免读内存完成场景大调识别与留影多层叠录毫秒级锚点对拍。
- **双窗口桌面界面**：Tauri 2 + React + TypeScript + Tailwind CSS，支持跟随系统浅/深双主题，提供桌面主工作台与游戏内三态透明穿透悬浮窗。

## 仓库结构

```text
sky-duet/
├── docs/                  # 调研报告、数据字典、PRD V1.0、UI 规范、架构设计与阶段验证报告
├── data/instruments.json  # 内置 32 款主流光遇乐器基线画像（支持运行期新增自定义乐器）
├── crates/
│   ├── skyduet-core/      # 零系统依赖纯 Rust 编配、移调、Highlight、DSP 与离线试听核心库
│   └── skyduet-platform/  # 跨平台调度器、防卡键守卫、自动采音器与 Windows SendInput/WASAPI 驱动
├── plugins/
│   └── audio-transcriber/ # 离线 AI 音频分轨与扒谱 Sidecar 插件脚本及单元测试
└── apps/desktop/          # Tauri 2 + React 桌面主工作台与三态悬浮窗客户端
```

## 快速开发与运行

### 1. 运行核心算法与平台层测试（macOS / Windows 通用）

```bash
cargo test --workspace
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
