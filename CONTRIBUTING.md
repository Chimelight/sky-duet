简体中文 | [English](CONTRIBUTING.en.md)

# Contributing to SkyDuet

感谢对 **SkyDuet** 的关注与支持。本项目面向《光·遇》（Sky: Children of the Light）Steam PC 端，坚持规范工程流程与非侵入式设计原则。

## 一、开发前提

- Rust stable（建议通过 `rustup` 安装，遵循根目录 `rust-toolchain.toml`）
- Node.js 22+ 与 `pnpm` 9+
- Python 3.11+（可选，用于运行离线 AI 音频扒谱插件单元测试）
- 如需在 Windows 实机联调 `SendInput` 与 WASAPI 回环，使用 Windows 10/11 64 位环境

## 二、本地开发与检查

```bash
# 1. 运行全量 Rust 单元测试
cargo test --workspace

# 2. 运行离线 AI 音频扒谱插件单元测试
python3 -m unittest discover -s plugins/audio-transcriber/tests -v

# 3. 格式与静态检查
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings

# 4. 前端类型检查与构建
cd apps/desktop && pnpm install && pnpm build

# 5. 启动 Tauri 2 本地开发窗口
cd apps/desktop && pnpm tauri dev
```

## 三、提交与 PR 规范

- 提交信息与 PR 标题请遵循 Conventional Commits（如 `feat(studio): ...`、`fix(win): ...`、`docs: ...`），便于发版时由 `git-cliff` 自动生成更新日志。
- 涉及用户可见 UI 文案改动时，请同步维护简体中文（`zh-CN`）与英文（`en-US`）双语词典，保持键位与语义对等、避免硬编码遗漏；面向用户的界面文案与仓库文档改动在提交前需经过独立审校，确保表达自然准确、用词前后一致。
- 涉及《光·遇》乐器元数据更新（`data/instruments.json`）时，请注明是否在 Steam 实机验证及对应游戏版本。
- 严禁提交任何游戏客户端解包音频素材、内存读写或进程注入代码；仓库附带的游戏内乐器图标仅通过公开 Wiki 署名引用，具体来源与许可信息见 `THIRD_PARTY_NOTICES.md`。
