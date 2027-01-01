# SkyDuet 架构边界、Non-Goals 与硬不变量清单

更新：2027-01-01

本文件是 `SkyDuet` 的架构权威基线与裁决依据。Investigator 在评估 Issue 合理性、做出「改道」或「建议拒绝（wontfix）」裁决，以及判定「权威所有者根治 vs 消费端补丁」时，**必须引用本文的具体条款编号（`NG-*` / `INV-*`）**，不得凭主观直觉拍板。

## 一、架构边界与 8 模块单一权威归属

以下 8 个模块与 Commit Scope 白名单一一对应；每个能力或状态仅有一个权威所有者，禁止将权威层的契约缺陷下放给下游消费端打补丁：

| Scope | 权威代码位置 | 单一权威职责 | 禁止越界边界 |
| :--- | :--- | :--- | :--- |
| `core` | `crates/skyduet-core/` | 平台无关乐谱模型（`.skyduet` v1.2，含双场景 120s/60s 槽位、歌曲聚合与 `lockOctaveShift`）、MIDI/SkyJSON 解析、分合轨、移调、映射、Highlight 推荐与基础 DSP | 严禁引入 Windows/macOS 专属 API、文件 UI 逻辑或持久化路径拼接 |
| `tauri` | `apps/desktop/src-tauri/`、`crates/skyduet-platform/`（窗口/IPC/热键/持久化/Win32 调度） | Tauri 2 命令层、异步建窗与跨窗事件广播、热键与 `SendInput` / `SafeKeyGuard`、配置与工程持久化、诊断脱敏 | 严禁阻塞主线程、严禁运行时 `.lock().unwrap()`、严禁绕过 `SafeKeyGuard` 直接发键 |
| `ui` | `apps/desktop/src/`（不含词典正文） | React 18 主工作台与三态悬浮窗视图、交互状态、经 `bridge.ts` 消费后端事件与命令 | 严禁直接绕过 `invokeWithTimeout` 调用 Tauri IPC、严禁高频空闲轮询、严禁在视图层糊补丁掩盖后端状态缺陷 |
| `ai` | `skills/skyduet-arranger/` 与 `inventory.json` / `inbox/` 轻桥接接口 | 面向外置 AI Agent 的 `.skyduet` v1.2 编曲、声学体检、预渲染精修工作流与零常驻线程工程桥接协议 | 严禁侵入确定性编配核心（`NG-3`）、严禁在桌面端内置重型黑盒推理运行时或引入常驻文件监听线程 |
| `audio` | `crates/skyduet-platform/`（WASAPI/自动采音）、`apps/desktop/src/lib/auditionEngine.ts` | WASAPI 回环采音、音高/节拍音频触发、本地 `AuditionEngine` 多轨试听与 LRU 采样缓存 | 严禁探测或覆写乐器 `supportsSustain` 固定属性（`INV-3`）、严禁提交游戏解包音频（`NG-2`） |
| `i18n` | `apps/desktop/src/locales/zh-CN.json`、`en-US.json` 及词典加载逻辑 | 面向用户的双语文案字典、系统语言检测与跨窗语言同步 | 严禁硬编码用户可见文案、严禁中英文键位或语义失配 |
| `deps` | `Cargo.toml`、`Cargo.lock`、`apps/desktop/package.json`、`pnpm-lock.yaml`、工具链版本文件 | Rust / Node 依赖版本升级与锁文件维护 | 严禁为次要功能引入重型黑盒依赖或破坏离线/跨平台构建 |
| `release` | `.github/workflows/release.yml`、`cliff.toml`、安装包与签名校验清单 | 发版打包（NSIS / 便携包）、`SHA256SUMS.txt` 校验、版本号同步与更新日志生成 | 严禁绕过 `SHA256SUMS.txt` 完整性校验或破坏静默覆写升级路径 |

## 二、Non-Goals 清单（`NG-1` ~ `NG-6`）

以下方向明确不在 `SkyDuet` 目标范围内；Investigator 给出「改道」或「建议拒绝（wontfix）」结论时可直接引用编号：

- **`NG-1`（严守非侵入式边界）**：不做任何游戏进程内存读写、DLL 注入、封包篡改或绕过反作弊机制；所有游戏按键投递必须走标准 Win32 `SendInput`（扫描码模式）并由 `SafeKeyGuard` 保障零卡键。
- **`NG-2`（严禁侵权游戏素材）**：不内置或向仓库提交受版权保护的游戏客户端解包音频或专有二进制资源；本地试听仅使用用户本地自动采音（`user_samples/`）与内置 Web Audio 合成回退，内置乐器图标仅通过公开 Wiki 署名引用（见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)）。
- **`NG-3`（拒绝黑盒替代确定性编配核心）**：不引入难以解释、难以维护的重型端到端黑盒依赖替代可控、确定性的乐谱编配与映射核心（参考 Issue `#41` 调研结论）。
- **`NG-4`（守护普通用户默认简洁体验）**：不为了极小众边缘场景破坏普通用户默认界面的清晰与克制；原始日志、PAT 配置、底层工程路径热重载等排障能力统一收拢进开发者模式（`developerMode`）。
- **`NG-5`（拒绝下游补丁掩盖权威层缺陷）**：不以“改动小”“见效快”为由在下游消费端（前端页面、临时兼容分支）堆砌补丁来掩盖权威层的数据模型或状态契约缺陷。
- **`NG-6`（不破坏既有用户磁盘数据兼容）**：不破坏旧版本用户磁盘持久化配置与工程文件（`.skyduet`、`settings.json`、`custom_instruments.json`、`instrument_overrides.json`）的平滑读取与升级兼容。

## 三、硬不变量与机器门禁对照表（`INV-1` ~ `INV-7`）

> **机器门禁优先原则**：凡能用脚本、Linter、编译期类型约束、源码契约单测或自动化 E2E 静态拦截的红线，优先收进本地 Hook 与 CI 门禁，不只靠文档口头约束。

| 编号 | 硬不变量定义 | 机器门禁 / CI 拦截落地 |
| :--- | :--- | :--- |
| **`INV-1`** | **`skyduet-core` 平台无关**：纯 Rust 编配、映射、移调、Highlight 与 DSP 核心严禁依赖 Windows 或 macOS 专属 API，保证任意平台独立单测。 | CI `rust-check` 在 `windows-latest` 执行全 workspace `cargo clippy --workspace --all-targets -- -D warnings` 与 `cargo test --workspace`，并在 `ubuntu-latest` 对平台无关 crate（`skyduet-core`、`skyduet-platform`）执行 `cargo clippy -p skyduet-core -p skyduet-platform --all-targets -- -D warnings` 与 `cargo test -p skyduet-core -p skyduet-platform`。 |
| **`INV-2`** | **`.skyduet` v1.2 无损轨道模型与向后兼容**：导入的原始音符必须始终保留在 `sourceNotes`，与动态映射规则（`melody_15key`、`pitched_8key`、`gm_drum_8key`、`melody_to_drum_8key`）、双场景留影槽位及 `lockOctaveShift` 解耦，同时平滑兼容读取旧版 v1.0 / v1.1 工程。 | `crates/skyduet-core` 编配与序列化回归单测 + `skills/skyduet-arranger/tests` Python 单测持续验证 `sourceNotes` 无损保留、v1.2 纯净导出与旧版结构兼容反序列化。 |
| **`INV-3`** | **乐器延音支持为固定属性**：全部内置与自定义乐器的 `supportsSustain` 均为固定元数据属性；Auto-Sampler 不得自动探测该属性，也不得覆写 `instrument_overrides.json` 中的延音标记。 | `crates/skyduet-platform` 与 `apps/desktop/src-tauri/src/lib.rs` 采音及配置覆盖单测强制校验不探测、不覆写且清理冗余覆盖项。 |
| **`INV-4`** | **Tauri 2 主线程零阻塞、异步建窗与退出零残留**：耗时 IPC 与悬浮窗建窗统一走 `async fn` + `spawn_blocking`（串行 `overlay_window_lock`），运行时路径零 `.lock().unwrap()`，主窗口关闭干净退出并释放资源。 | `apps/desktop/src-tauri/src/lib.rs` 源码契约单测（拦截同步重命令、`test_dispatch_toggle_overlay_does_not_build_window_synchronously`、`test_no_lock_unwrap_in_runtime_paths`）+ Windows 实机巡检（`pnpm test:desktop:win`）验证多状态退出零残留。 |
| **`INV-5`** | **前端全量 `invokeWithTimeout` 与事件驱动防泄漏**：全部 Tauri IPC 调用经 `apps/desktop/src/lib/bridge.ts` 超时兜底，状态同步走事件驱动、严禁高频空闲轮询，资源释放零泄漏。 | `apps/desktop/src/lib/__tests__/bridge.test.ts` + Vitest 核心模块 `>= 75%` 覆盖率门禁（`pnpm test:coverage`）+ Playwright `E2E-9`（零空闲轮询）与 `E2E-10`（Chromium CDP 堆/DOM/监听器 0 泄漏门禁）。 |
| **`INV-6`** | **双语文案对等与独立盲审门禁**：`zh-CN.json` / `en-US.json` 键位与语义对等、无硬编码遗漏；双语文案、仓库文档及关键 UX / 回归测试提交前必经干净上下文的只读 **Gemini Helium** 独立审校。 | TypeScript 编译期双语字典类型校验（`pnpm build`）+ Windows 实机巡检 i18n 漏键扫描 + 干净上下文 Helium Reviewer 独立审校门禁。 |
| **`INV-7`** | **机器门禁优先与提交隐私红线**：Commit / PR 标题遵守中文为主 Conventional Commits 与 8 模块 scope 白名单，严禁本机绝对用户路径泄露及公开文档硬编码具体个人邮箱/数字 noreply ID；复杂单未获维护者确认前禁止直接动码；新增红线凡可自动化校验者须同步补入脚本或测试门禁。 | 本地 `.githooks/commit-msg`（`pnpm install` 经 `scripts/setup-githooks.mjs` 自动配置）+ 三项治理脚本 `--self-test` + `skills/skyduet-arranger/tests` 单测 + CI `governance-check` / Release `preflight`（PR `--title`、PR 关联 Issue 分诊门禁、`main` `--range`、正式版双语发布说明与 `CHANGELOG.md` 门禁、全仓绝对路径扫描及公开文档/Skill 隐私扫描）。 |

## 四、条款维护规则

- 任何对 `NG-*` 或 `INV-*` 的增删改均须经维护者明确确认，并同步评估是否需要更新 [`AGENTS.md`](../AGENTS.md) 摘要与对应的 CI / 单测机器门禁。
- Investigator 在 Issue 评论区引用条款时，使用标准编号格式（如「依据 `docs/ARCHITECTURE.md` 中的 `NG-5` 与 `INV-4`」），确保判断可追溯、可复核。
