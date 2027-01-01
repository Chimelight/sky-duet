---
name: tauri-engineering-guard
description: Tauri 2 + Windows desktop concurrency, anti-freeze, resource lifecycle, and anti-blindspot testing guardrails for SkyDuet (synthesized from high-star Tauri 2 repos clash-verge-rev, Handy, and screenpipe).
---

# SkyDuet Tauri 桌面并发、工程契约与测试防漏规范

更新：2027-01-01

适用范围：`Chimelight/sky-duet` 全仓开发与独立审校（Helium / Reviewer）。本规范吸收高星 Tauri 2 桌面项目工程实践（`clash-verge-rev/clash-verge-rev` 167k⭐、`cjpais/Handy` 44k⭐、`mediar-ai/screenpipe` 22.9k⭐）并结合本仓 Windows 实机复盘沉淀。凡改动 `apps/desktop/src-tauri/`、`crates/skyduet-platform/`、`apps/desktop/src/lib/bridge.ts` 或桌面窗口/热键/子进程/音频链路时，开发与审校均须逐条核对。

## 一、架构归属与单权威原则（源自 `clash-verge-rev`）

1. **单权威归属（Single Authoritative Owner）**：每项规则、可变状态与持久化格式只有一个权威所有者；契约被破坏时必须在所有者处修复，禁止以「改动更小」为由在下游消费端堆砌 workaround。
2. **仅在真实成功后触发成功副作用**：前端不得把乐观展示当作后端操作成功；后端仅在持久化与状态提交成功后对外广播事件，失败时需准确返回当前真实状态与错误。
3. **旧数据兼容与重启存活**：凡涉及持久化格式或默认目录变更，必须显式检查「旧版本落盘文件加载」与「保存并重启后的存活状态」，只保存增量自定义项，绝不将内置基线全量写死并覆盖后续版本更新。

## 二、主线程零阻塞与防死锁红线（Rust / Tauri 2）

1. **禁止在主线程同步建窗（防 `wry#583` 死锁）**
   - 严禁在同步 `#[tauri::command]`、窗口事件回调或全局热键回调中直接调用 `WebviewWindowBuilder::build()`（或其包装函数 `ensure_overlay_window`）。
   - 所有窗口创建与显示切换命令必须声明为 `async fn`，通过 `tauri::async_runtime::spawn_blocking` 投递到工作线程，并加串行化互斥锁防止并发双击触发 `WindowLabelAlreadyExists`。

2. **阻塞型命令一律异步化（`async fn` + `spawn_blocking`）**
   - 同步 `#[tauri::command]` 仅允许极轻量的纯内存只读操作。
   - 凡涉及以下任一行为的命令，**MUST** 声明为 `async fn` 并将阻塞段放入 `tauri::async_runtime::spawn_blocking`：
     - 窗口创建/销毁/定位与跨进程窗口聚焦（`AttachThreadInput`、`sleep`）；
     - 文件系统读写、目录遍历、WAV/图标编解码、工程分析与 JSON 落盘；
     - 子进程拉起与外部程序/URL 打开；
     - WASAPI / Win32 COM 调用（WebView2 主线程为 Win32 STA，WASAPI 等 MTA COM 必须在独立工作线程运行，禁止在主线程 `initialize_mta()`）。

3. **固定锁序、挂起前释锁与子进程安全回收**
   - 运行路径代码（非 `#[cfg(test)]`）禁止使用 `.lock().unwrap()`，一律使用 `.lock().map_err(...)` 或显式降级，防止单次线程异常引发全应用锁中毒。
   - 严禁持 `Mutex` 执行磁盘 I/O、网络请求、子进程调用、`.await` 或事件广播；须先短时锁克隆所需快照并释放锁后再执行耗时操作。
   - 所有带超时的外部子进程（`run_command_with_timeout` 等）读取 `stdout` / `stderr` 必须使用限时通道回收，禁止无超时 `.join()`，防止 Windows 孙进程继承管道句柄永久挂死；Windows 超时强杀须优先清理进程树。
   - 诊断报告、日志刷新与状态探测优先走非阻塞缓存快路径，禁止无缓存遍历 GB 级目录或阻塞等待外部解释器；未安装/探测失败态应设短 TTL 负缓存。

4. **应用退出与后台线程生命周期**
   - 所有后台常驻线程（如 Windows 全局热键轮询线程）必须绑定退出原子标志（`Arc<AtomicBool>`），随主窗关闭优雅退出。
   - 主窗关闭（`CloseRequested`）负责停止回放、置位退出标志与销毁子窗口（`overlay`）；主窗销毁（`Destroyed`）负责调用 `app.exit(0)` 收尾，杜绝无窗口僵尸进程滞留占用 WebView2 `UserDataFolder` 与全局热键。

## 三、前端 IPC 超时、启动解耦与资源防泄漏（TypeScript / React）

1. **全量 IPC 超时契约与错误收口**
   - 前端禁止直接裸调 `@tauri-apps/api/core` 的 `invoke(...)`；统一经 `apps/desktop/src/lib/bridge.ts` 的 `invokeWithTimeout` 发起请求并按命令分级设置超时（常规 `12s`、诊断/网络探测 `25s`，仅带进度事件的长任务豁免短超时）。
   - 所有超时定时器必须在 `finally` 中 `clearTimeout`，超时或失败时必须释放按钮 loading 状态与全屏模态框关闭锁，并弹出可读错误提示，禁止静默吞错。

2. **首屏启动解耦与时序防覆写**
   - 设备枚举（`listAudioDevices`）、自定义图标拉取（`listCustomInstrumentIcons`）等易受驱动/磁盘影响的调用，必须与核心首屏数据拆开独立异步加载并各自 `.catch()`，不得放进阻塞首屏渲染的同一个 `Promise.all`。
   - 异步返回写入前需注意避免旧响应覆盖新状态；每个定时器、事件监听、缓存键须在刷新/重试/卸载时 100% 清理。

3. **图片/资源瞬态自愈**
   - 静态图片/图标加载组件须为 `<img>` 提供显式 `key` 隔离，并为瞬态加载错误提供有限次退避重试与窗口恢复可见重试，且仅在降级态按需挂载监听、卸载时完全清理。

## 四、分层证据与自动化测试防盲区门禁（源自 `clash-verge-rev` & `screenpipe`）

1. **证据边界诚实原则**
   - 静态检查、前端 Mock、浏览器 E2E、本机实跑与云端 CI 证明的是不同层面的事实：**绝不把浏览器 Mock 全绿宣称为「Windows 原生已验证」**。
   - 审校必须显式检查条件编译（`#[cfg(windows)]`）之后的平台分支控制流；一端通过不代表另一端正确，未覆盖的原生路径必须在交付中明确标出。
   - 凡缺陷修复，必须证明新增或已有自动化测试**在修复前确实会暴露原故障**（而非只测快乐路径）。

2. **必跑的 4 层自动化门禁**
   - **Rust 源码契约测试（架构适应度函数）**：静态校验全部窗口/诊断/WASAPI/键位/重 I/O 命令为 `async fn`、热键 `toggle_overlay` 不在主线程同步建窗、运行路径零 `.lock().unwrap()`。
   - **Rust 真实边界与并发回归测试（Ubuntu + Windows CI）**：覆盖孙进程继承管道句柄超时回收、多线程并发压测、旧版 `custom_instruments.json` 覆盖保护、历史别名规范化、内置与自定义乐器属性不被采音覆写。
   - **前端超时、恢复与内存泄漏测试（Vitest + Playwright CI）**：Vitest 必测永不 settle 的 `invoke` 按时 reject 且零定时器泄漏并维持核心逻辑覆盖率 `>= 75%`；Playwright 必测失败/超时后 UI 恢复、静默期零 IPC 轮询（`E2E-9`）及 Chromium CDP 0 DOM/0 监听器泄漏（`E2E-10`）。
   - **原生边界校验**：涉及窗口、热键、退出生命周期或打包更新的变更，除在 `windows-latest` CI 全量编测通过外，涉及游戏内 WASAPI/按键交互的改动须在发正式版前于 Windows 实机冒烟。

## 五、独立审校（Helium）检查清单

委派独立只读审校时，须逐条核对以下 6 项并按严重度给出带文件行号的结论（无问题时亦须写明尚未覆盖的原生验证缺口）：
1. 新增或修改的 `#[tauri::command]`、热键与窗口回调是否全部遵守异步、固定锁序、挂起前释锁与无 `.lock().unwrap()` 要求；
2. 持久化与跨窗事件是否正确处理旧数据迁移、重启存活及跨窗状态同步；
3. 前端是否引入无超时 `invoke`、未清理的定时器/事件监听、模态框锁死或静默吞错；
4. 新增双语文案（`zh-CN.json` / `en-US.json`）键集合是否 100% 一致、措辞自然克制且无内部 key 泄露；
5. 每个修复的实机 Bug 是否具备能复现原缺陷的自动化回归测试，而非仅覆盖快乐路径；
6. 凡新增外部输入解析（如 `inbox/`、JSON / MIDI / 清单文件或外部命令参数），必核查全部数值字段是否有界、下游是否用于数组分配或除法（防 OOM / 除零 / 溢出）；凡修改默认标签、增益、阈值或枚举定义，必执行 `git grep` 核对未改动的全部下游消费文件是否存在语义漂移。
