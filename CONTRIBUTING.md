# Contributing to SkyDuet

感谢对 **SkyDuet** 的关注与支持。本项目面向《光·遇》（Sky: Children of the Light）Steam PC 端，坚持规范工程流程与非侵入式设计原则。

## 一、开发前提

- Rust stable（建议通过 `rustup` 安装，遵循根目录 `rust-toolchain.toml`）
- Node.js 22+ 与 `pnpm` 9+
- 如需在 Windows 实机联调 `SendInput` 与 WASAPI 回环，使用 Windows 10/11 64 位环境

## 二、本地开发与检查

```bash
# 1. 运行全量 Rust 单元测试
cargo test --workspace

# 2. 格式与静态检查
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings

# 3. 前端类型检查与构建
cd apps/desktop && pnpm install && pnpm build

# 4. 启动 Tauri 2 本地开发窗口
cd apps/desktop && pnpm tauri dev
```

## 三、提交与 PR 规范

- 提交信息与 PR 标题请遵循 Conventional Commits（如 `feat(studio): ...`、`fix(win): ...`、`docs: ...`），便于发版时由 `git-cliff` 自动生成更新日志。
- 涉及《光·遇》乐器元数据更新（`data/instruments.json`）时，请注明是否在 Steam 实机验证及对应游戏版本。
- 严禁提交任何游戏客户端解包音频素材、内存读写或进程注入代码。
