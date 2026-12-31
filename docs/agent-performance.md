# 海燕 Agent 性能基线与门禁说明（P1 基线与 P4 门禁）

> 对应计划：`agent-todo.md` §2.6 性能预算、§4 P1「性能预算契约与基线采集」、§4 P4「性能门禁与降级监控」；契约来源：`src/shared/agent-perf-budget.js`。
> 第 1–9 节为 P1 内容（**改造前**基线、采集方法、容差与噪声说明，保持原文事实）；第 10 节为 P4 交付的门禁脚本、降级控制模块、判定结果与未采项说明。
> 机器可读的唯一数值来源是 `tests/perf/baseline.json`（由脚本自动生成，请勿手工改数值）。

## 1. 结论摘要

- Node 级必采指标已全部采集并写入 `tests/perf/baseline.json`（预热 1 次 + 重复 3 次，取中位数，变异 = (max−min)/median）。
- Electron 级指标**已实际采集成功**（本机有可用桌面会话）：`--electron` 用独立 Electron 进程运行 `tests/perf/electron-harness.cjs`，每次硬超时 60s 并 `app.exit`，不弹窗（隐藏窗口 / 离屏窗口），使用临时 `userData` 不触碰用户真实配置。
- 核心稳定指标（空闲 RSS/事件循环 p95、Electron 启动到 ready、空闲/16 标签 RSS、长页面主进程事件循环 p95、模块 RSS 增量等）变异均 ≤15%；少数小数值/量化/GC 相关指标变异 >15%，已如实记录并标记 `gate` 字段（只做绝对上限或仅诊断，不做相对 10% 门禁）。
- `preprocess.buildRequestP95Ms`（`buildRequest`/`estimateTokens` 预处理）**改造前基线未采集**：函数在 `src/main/agent.js` 内部未导出，P1 不允许修改 `src` 暴露测试钩子。已写入 `notCollected`，待 P3 提供可测入口后按同一脚本对比，**没有伪造任何数值**。
- 五种场景覆盖情况：`idle`、`startup` 已由 Node + Electron 采集；`16-tabs`、`long-page` 已由 Electron 探针采集；`sidebar-open`、`single-task` 需完整应用 UI 与模型/Mock Provider 驱动，P1 未采集（原因见 §6）。

## 2. 指标定义与 §2.6 对照

| §2.6 预算项 | 默认上限（契约 key） | 基线指标名（`baseline.json → metrics`） | 状态 |
|---|---|---|---|
| 启动：冷启动增量（加载 agent/ai 模块） | ≤ 30ms（`startup.loadDeltaMs`） | `startup.agentModuleColdLoadMs`、`startup.aiModuleColdLoadMs`（改造前模块顶层加载耗时，非增量） | 已采（Node） |
| 空闲：额外内存（RSS 增量） | ≤ 15MB（`idle.rssDeltaMB`） | `startup.agentModuleRssDeltaMB`、`startup.aiModuleRssDeltaMB`（模块加载 RSS 增量）；`idle.rssMB`、`idle.heapUsedMB`、`electron.idle.totalRssMB`、`electron.idle.mainRssMB` | 已采 |
| 空闲：Agent 相关额外 CPU ≈0 | `idle.cpuPercent`（≈0） | `idle.cpuPercent`、`idle.cpuWallUserMs`、`idle.cpuWallSystemMs`、`electron.idle.cpuPercent` | 已采（受计时器 tick 量化，见 §7） |
| 主进程事件循环延迟 p95 | ≤ 20ms（`mainLoop.eventLoopDelayP95Ms`） | `idle.eventLoopDelayP95Ms`、`idle.eventLoopDelayP50Ms`、`electron.idle.eventLoopDelayP95Ms`、`electron.longPage.eventLoopDelayP95Ms` | 已采 |
| 单次同步长任务 | ≤ 50ms（`mainLoop.maxSyncTaskMs`） | `idle.eventLoopDelayMaxMs`（代理指标，仅诊断/绝对上限） | 已采（代理） |
| 页面加载 AI 注入对 FCP/LCP 影响 | ≤ 20ms（`pageLoad.fcpLcpDeltaMs`） | `electron.pageLoadFcpMs`、`electron.pageLoadLcpMs`（改造前无 AI 注入，为基线绝对值） | 已采（Electron 离屏窗口，预热后导航） |
| 16 标签场景内存 | 无独立上限（A4 常驻采集增量 ≤5MB 另行门禁） | `electron.tabs16.totalRssMB`、`electron.tabs16.rssDeltaMB` | 已采（Electron） |
| 长页面主进程事件循环延迟 | ≤ 20ms（`mainLoop.eventLoopDelayP95Ms`） | `electron.longPage.eventLoopDelayP95Ms`、`electron.longPage.loadMs`（诊断） | 已采（Electron，4000 节点页面） |
| 请求预处理 `buildRequest` p95 | ≤ 30ms（`preprocess.buildRequestP95Ms`） | —（待 P3） | **未采**，见 `notCollected` |
| 工具本地开销 p95 | ≤ 20ms（`toolLocal.p95Ms`） | —（待 S3/S9/C1 后） | **未采** |
| 页面内快照/扫描脚本 p95 | ≤ 50ms（`pageScript.p95Ms`） | —（A2 新增能力，改造前不存在） | **未采** |
| 流式渲染 ≥55fps、INP ≤200ms | `interaction.streamMinFps` / `interaction.inpMs` | —（需完整侧栏 UI + 模型流式输出） | **未采** |
| 截图 p95 ≤300ms、≤300KB | `screenshot.p95Ms` / `screenshot.maxBytes` | —（A5 未实现） | **未采** |
| 常驻采集/缓存上限（事件环、LRU、artifact、审计等） | `memory.*` | 非耗时/内存瞬时指标，由 P2/A4/C2/S9 单测断言容量上限 | 不适用基线采集 |

指标字段说明（`metrics[name]`）：`unit`、`value`（3 次样本中位数）、`samples`（3 个样本值，已四舍五入到 3 位小数）、`variance`（(max−min)/median；中位数为 0 且样本不全为 0 时为 `null`）、`scenario`（`idle` / `startup` / `16-tabs` / `long-page`）、`gate`（P4 判定方式，见 §7）、`budget`（`{ key, limit, unit }`，对应 `PERF_BUDGET` 的绝对上限）、`note`。

## 3. 采集环境（本次基线）

| 项目 | 值 |
|---|---|
| 采集时间（UTC） | 2026-12-31T17:22:55.441Z（`capturedAt`，本机时区 UTC+8） |
| 采集命令 | `node tests/perf/collect-baseline.cjs --electron` |
| 代码版本 | git `c8ed7ee`（改造前；采集中其他 agent 可能有未提交改动，见 §8 注意事项） |
| 操作系统 | Windows（`win32` x64，`os.release()` 10.0.26300） |
| CPU | AMD Ryzen 9 8945HX with Radeon Graphics，32 逻辑核 |
| 内存 | 31.3GB（采集时空闲 13.9GB） |
| 电源计划 | 平衡 |
| Node | v22.23.4 |
| Electron | 45.7.0（Chromium 156.0.8078.129，内置 Node 24.23.0） |
| 硬件加速 | `hardwareAcceleration: true`（`src/main/performance-settings.js` 默认值口径，未读取本机用户配置） |
| 后台节流 | `backgroundThrottling: true`（同上） |
| 共享机器 | 采集期间本机同时有其他 agent 的测试/构建进程，属于“共享/有负载机器”，噪声影响见 §8 |

## 4. 采集方法

### 4.1 通用口径（对齐 `PERF_BUDGET.measurement`）

- 每个指标**预热 1 次**（预热数据丢弃），随后**重复采集 3 次**形成 3 个样本。
- 结果取 3 个样本的**中位数**；变异 `variance = (max − min) / median`；契约要求关键稳定指标 ≤ 0.15（15%）。
- 计时用 `process.hrtime.bigint()` / `perf_hooks.monitorEventLoopDelay`；脚本零新增依赖，不改 `src`。

### 4.2 Node 级必采（`collectNodeMetrics()`）

1. **模块冷加载**（`startup.agentModuleColdLoadMs`、`startup.aiModuleColdLoadMs`）：
   - 每次测量启动一个全新 `node` 子进程（`NODE_OPTIONS` 置空），子进程内只对 `require('src/main/agent.js')` / `require('src/main/ai.js')` 前后用 `hrtime.bigint()` 计时，不包含 node 进程启动开销；同时记录 require 前后的 RSS 增量（`startup.*ModuleRssDeltaMB`）。
   - 为抵消 Windows 子进程调度抖动，**每个样本取 5 个独立子进程耗时的中位数**（`measurement.moduleLoadSubSamplesPerRun = 5`），再对 3 个样本取中位数与变异。预热阶段执行 1 次单子进程加载。
2. **空闲事件循环延迟 p95**（`idle.eventLoopDelayP95Ms` / `P50Ms` / `MaxMs`）：
   - 当前进程先 `require` 加载 `agent.js` 与 `ai.js`（模拟应用启动后模块已加载、空闲无任务），然后用 `perf_hooks.monitorEventLoopDelay({ resolution: 10 })` 采样 800ms 空闲窗口，窗口内无任何 Agent 任务，只保留一个 800ms `setTimeout`；读取 histogram 的 p50 / p95 / max（ns → ms）。
   - 预热 1 个 800ms 窗口后连续采 3 个窗口。
3. **空闲内存与 CPU 基线**（`idle.rssMB`、`idle.heapUsedMB`、`idle.cpuPercent`、`idle.cpuWallUserMs`、`idle.cpuWallSystemMs`）：
   - 在同一个 800ms 空闲窗口内：窗口起止调用 `process.cpuUsage()` 得到 user/system 微秒增量，`cpuPercent = (user + system) / 墙钟微秒 × 100%`（单核百分比）；窗口结束时用 `process.memoryUsage()` 读 `rss` 与 `heapUsed`（MB）。

### 4.3 Electron 级可选（`collectElectronMetrics()` + `tests/perf/electron-harness.cjs`）

- 触发方式：`node tests/perf/collect-baseline.cjs --electron`。父进程定位 `node_modules/electron` 的 electron 可执行文件，**清除 `ELECTRON_RUN_AS_NODE`** 环境变量（参考 `tests/login-autofill.test.cjs` 的运行方式），以 `--out <临时 json>` 启动探针。
- 每次 Electron 探针启动 = 一个独立进程 = 一个样本；父进程先预热启动 1 次（结果丢弃），再采集 3 次（`measurement.electronWarmupLaunches=1`、`electronRuns=3`），父进程对每个指标做中位数与变异计算。单次启动父进程等待上限 75s，探针内部 **60s 硬超时**自动写失败结果并 `app.exit(2)`；正常路径 `try/finally` 中销毁窗口、关闭本地 server、清理临时 `userData`、`app.exit(code)`。
- 不弹窗：全部 `BrowserWindow({ show:false })`；FCP/LCP 用 `webPreferences.offscreen:true` 离屏窗口。不访问外网：本地 `127.0.0.1` HTTP 服务提供两个页面（空白页、4000 行 `.row` 的长页面）。不触碰用户配置：`app.setPath('userData', os.tmpdir()/petrel-perf-electron-<pid>)`，退出时清理。
- 采集项：
  1. `electron.startupToReadyMs`：`app.whenReady()` 回调起始时 `process.uptime() × 1000`（含 Electron 二进制与探针脚本加载，**不是完整应用 `index.js` 启动**）。
  2. `electron.pageLoadFcpMs` / `electron.pageLoadLcpMs`：离屏窗口先做一次预热导航（避免把渲染进程冷启动算进页面加载），再重新导航到 `/blank?measure=1`，400ms 后用 `performance.getEntriesByType('paint')` 读 FCP、用页面内 `PerformanceObserver('largest-contentful-paint')` 读 LCP。
  3. 空闲（`electron.idle.totalRssMB` / `mainRssMB` / `cpuPercent` / `eventLoopDelayP95Ms`）：保留 1 个隐藏窗口，先调用一次 `app.getAppMetrics()` 重置 CPU 统计窗口，再用 `monitorEventLoopDelay` 采样 800ms；之后汇总所有进程 `memory.workingSetSize`（KB→MB）与 `cpu.percentCPUUsage`。
  4. 16 标签（`electron.tabs16.totalRssMB` / `rssDeltaMB`）：在已有 1 个隐藏窗口基础上再建 15 个隐藏窗口加载同一本地空白页，全部加载完成并静置 600ms 后汇总 RSS；`rssDeltaMB = 16 标签总 RSS − 1 窗口空闲总 RSS`。
  5. 长页面（`electron.longPage.eventLoopDelayP95Ms` / `loadMs`）：复用主窗口导航到 4000 行页面，`monitorEventLoopDelay` 覆盖加载 + 页面内 `scrollTo` 与节点计数脚本 + 400ms 静置；`loadMs` 为 `loadURL` 到 `did-finish-load` 的墙钟时间。
- 失败语义：找不到 Electron、探针非零退出、超时或 3 次中有失败时，`electron.collected=false` 并在 `electron.reason` 与 `notCollected` 写真实原因，绝不填假数值；某指标在部分运行中缺失时也不写入基线（记入 `notCollected`）。

## 5. 基线数值表（改造前，`tests/perf/baseline.json`）

### 5.1 核心稳定指标（变异 ≤15%）

| 指标 | 样本（ms / MB / %） | 中位数（value） | 变异 | gate | 预算上限 |
|---|---|---|---|---|---|
| `startup.aiModuleColdLoadMs` | 12.230 / 12.997 / 13.434 ms | **12.997 ms** | 9.3% | relative | —（P3 后按 `startup.loadDeltaMs` ≤30ms 判增量） |
| `startup.agentModuleRssDeltaMB` | 3.406 / 3.359 / 3.434 MB | **3.406 MB** | 2.2% | relative+absolute | 15MB（`idle.rssDeltaMB`） |
| `startup.aiModuleRssDeltaMB` | 3.387 / 3.516 / 3.441 MB | **3.441 MB** | 3.8% | relative+absolute | 15MB |
| `idle.rssMB` | 55.129 / 55.488 / 55.488 MB | **55.488 MB** | 0.7% | relative | — |
| `idle.eventLoopDelayP95Ms` | 16.048 / 16.056 / 16.089 ms | **16.056 ms** | 0.3% | relative+absolute | 20ms |
| `idle.eventLoopDelayP50Ms` | 15.499 / 15.524 / 15.376 ms | **15.499 ms** | 0.9% | diagnostic | — |
| `idle.cpuPercent` | 0 / 0 / 0 % | **0 %** | 0.0% | absolute-only | ≈0（见 §7） |
| `electron.startupToReadyMs` | 282.872 / 284.053 / 313.743 ms | **284.053 ms** | 10.9% | relative | — |
| `electron.idle.totalRssMB` | 396.230 / 397.043 / 396.641 MB | **396.641 MB** | 0.2% | relative | — |
| `electron.idle.mainRssMB` | 120.156 / 118.414 / 117.512 MB | **118.414 MB** | 2.2% | relative | — |
| `electron.idle.eventLoopDelayP95Ms` | 16.196 / 16.056 / 16.146 ms | **16.146 ms** | 0.9% | relative+absolute | 20ms |
| `electron.tabs16.totalRssMB` | 1704.500 / 1696.305 / 1704.480 MB | **1704.480 MB** | 0.5% | relative | — |
| `electron.tabs16.rssDeltaMB` | 1308.270 / 1299.262 / 1307.840 MB | **1307.840 MB** | 0.7% | relative | — |
| `electron.longPage.eventLoopDelayP95Ms` | 16.032 / 16.040 / 16.269 ms | **16.040 ms** | 1.5% | relative+absolute | 20ms |

### 5.2 已采但噪声较大 / 仅诊断指标（如实记录，不用于相对 10% 门禁）

| 指标 | 样本 | 中位数 | 变异 | gate | 说明 |
|---|---|---|---|---|---|
| `startup.agentModuleColdLoadMs` | 14.895 / 14.471 / 12.360 ms | **14.471 ms** | 17.5% | relative | 绝对值仅约 2.5ms 波动，但相对冷加载 14ms 被放大；共享机器有并行构建/测试负载。P3 后模块懒加载，门禁应主要断言“启动增量 ≤30ms”，相对基线仅作参考。 |
| `idle.eventLoopDelayMaxMs` | 16.122 / 16.458 / 21.922 ms | **16.458 ms** | 35.2% | absolute-only | 单次调度抖动即抬高 max；只做绝对上限 50ms 判定（`mainLoop.maxSyncTaskMs`）。 |
| `idle.heapUsedMB` | 6.076 / 7.373 / 6.722 MB | **6.722 MB** | 19.3% | diagnostic | 受 GC 时机影响，仅诊断。 |
| `electron.idle.cpuPercent` | 0.024 / 0.025 / 0.036 % | **0.025 %** | 48.0% | absolute-only | 绝对值极小（0.025%），相对变异大；只做绝对阈值判定。 |
| `electron.pageLoadFcpMs` / `electron.pageLoadLcpMs` | 16 / 16 / 20 ms（两者相同） | **16 ms** | 25.0% | absolute-only | 12–16ms 级小数值，1 个 Windows 计时器 tick（4ms）即 25%；门禁只按绝对增量 ≤20ms 判定。 |
| `electron.longPage.loadMs` | 120.575 / 107.158 / 102.965 ms | **107.158 ms** | 16.4% | diagnostic | 长页面加载参考值，受磁盘/负载影响，仅诊断。 |

> 补充记录：采集过程中另观察到 Electron 离屏窗口**冷启动首次导航**的 FCP 约 300–360ms（渲染进程进程启动开销），因此 FCP/LCP 基线采用“预热导航后重新导航”的口径（16ms 级），避免把进程启动混入页面加载指标；该口径已在 harness 中固定。

### 5.3 未采集项与原因（`baseline.json → notCollected`）

| 指标 / 场景 | 原因 |
|---|---|
| `preprocess.buildRequestP95Ms` | 改造前 `estimateTokens` / `buildRequest` 是 `agent.js` 内部函数未导出，且尚无 P3 可测入口；按任务约束不修改 `src`，待 P3 提供可测入口后以同一脚本对比。**不伪造数值。** |
| `toolLocal.p95Ms` | 工具本地开销（脱敏 + 预算 + 审计写）的独立入口在 S3/S9/C1 落地前不存在。 |
| `pageScript.p95Ms` | 页面快照/元素扫描脚本属 A2 新增能力，改造前无对应脚本；`read_page` 现有注入需真实页面与工具调用链，P1 未采集。 |
| `interaction.streamMinFps` / `interaction.inpMs` | 需真实侧栏 UI 与模型流式输出，P1 无稳定自动化入口且采集脚本不连接模型。 |
| `screenshot.p95Ms` / `screenshot.maxBytes` | A5 未实现。 |
| 场景 `sidebar-open` | 需完整应用 UI（renderer 构建产物 + 主进程 `index.js` + 侧栏 Vue）；P1 探针只采集框架级指标，不启动完整应用。 |
| 场景 `single-task` | 需真实模型凭据或 Mock Provider 驱动 agent 运行循环；P1 脚本不连接模型。 |
| `electron.*`（未指定 `--electron` 时） | 本次最终基线已用 `--electron` 实际采集；不带参数运行时会在 `notCollected` 标注“未尝试”。 |

## 6. 已知测量偏差与噪声来源

1. **Windows 计时器粒度 15.625ms**：`monitorEventLoopDelay` 在完全空闲时也量化到约 **15.5（p50）/ 16.1（p95）ms**，这不是事件循环被阻塞，而是系统计时器 tick 底噪。预算 `eventLoopDelayP95Ms ≤20ms` 在本机几乎贴着底噪，因此 P4 判定必须同时看“相对基线劣化”与“绝对上限”，必要时以超出底噪的增量（p95 − p50 ≈ 0.5ms 基线）判断；真实阻塞会表现为 p95/max 跳到 31ms（多一个 tick）以上。Linux/macOS 计时器粒度更细，绝对上限可正常使用。
2. **CPU 量化**：Windows 上 CPU 时间以约 15.6ms 为 tick 计量，800ms 窗口内 1 个 tick ≈ **1.95%**，空闲 CPU 样本呈 0 / 1.95% / 3.8% 离散取值。因此 `idle.cpuPercent` 只做绝对阈值判定（见 §7），不适用 10% 相对门禁。
3. **小数值被相对误差放大**：FCP/LCP 16ms 级、模块冷加载 14ms 级、`electron.idle.cpuPercent` 0.025% —— 一个 tick / 一次调度抖动就会超过 15% 变异；已在 `gate` 字段中降级为 `absolute-only` 或 `diagnostic`。
4. **共享机器负载**：采集时本机同时运行其他 agent 的测试/构建；`capturedAt` 时刻空闲内存 13.9GB。噪声敏感的指标建议在空闲基准机上复测（见 §9 的刷新流程）。
5. **Node 进程 vs Electron 主进程**：Node 级空闲指标在独立 `node` 进程（已加载 agent/ai）采样，RSS 绝对值（约 55MB）明显小于 Electron 主进程（约 118MB）与多进程总 RSS（约 397MB），两者不可直接混用；跨进程门禁以 Electron 指标为准，Node 指标用于启动/模块级回归与快速冒烟。
6. **`hardwareAcceleration` / `backgroundThrottling`**：记录的是 `performance-settings.js` 默认口径（均为 `true`），未读取本机用户实际配置；若基准机修改了性能设置，应在刷新基线时同步更新 `environment`。
7. **`--electron` 采集耗时**：本机单次 Electron 探针约 6.7–6.8s，整个 `--electron` 采集（Node 4 窗口 + 4 次 Electron 启动）约 **39–41s**。普通 `pnpm test` 不应默认运行 Electron 采集。

## 7. 容差与 P4 门禁使用方式

- 基线稳定性容差：同一构建重复 3 次，关键指标变异 ≤ `PERF_BUDGET.measurement.baselineMaxVariance`（0.15）。
- 回归门禁：相对基线劣化 > `PERF_BUDGET.measurement.regressionMaxRatio`（0.10）**或**越过 `PERF_BUDGET` 绝对上限即失败。
- 每条基线指标带 `gate` 字段，P4 门禁（`tests/perf/gate.cjs`，P4 已交付，详见 §10；原计划的 `gate.test.cjs` 改名并放在 `tests/perf/` 下，不纳入 `pnpm test` 自动发现）按字段执行：

| `gate` | 判定 |
|---|---|
| `relative` | `current.value ≤ baseline.value × (1 + 0.10)`；如有 `budget.limit` 时仅当门禁口径明确时附加（当前此类的绝对上限由 P3 后的懒加载/单任务用例单独断言）。 |
| `relative+absolute` | 同时满足 `current.value ≤ baseline.value × 1.10` 且 `current.value ≤ budget.limit`（如事件循环 p95：≤ 基线 16.1×1.1≈17.7ms 且 ≤20ms；模块 RSS 增量 ≤15MB）。 |
| `absolute-only` | 只判绝对阈值：`idle.eventLoopDelayMaxMs ≤ 50ms`；`pageLoadFcpMs`/`pageLoadLcpMs` 以“有 AI 注入 vs 无 AI 注入的绝对增量 ≤20ms”判定（改造前基线仅作记录）；空闲 CPU 采用绝对阈值 **≤ 2%**（Node 800ms 窗口，约 1 个 tick；`≈0` 的工程口径）与 Electron `≤ 1%`（3 进程合计、800ms 窗口）。 |
| `diagnostic` | 仅记录/报告，不参与失败判定（`idle.heapUsedMB`、`idle.eventLoopDelayP50Ms`、`idle.cpuWall*`、`electron.longPage.loadMs`）。 |

- 尚未有可测入口的项（`preprocess.buildRequestP95Ms`、`toolLocal.p95Ms`、`pageScript.p95Ms`、`interaction.*`、`screenshot.*`）：P3/P4 接入后以绝对预算上限（30/20/50/55fps/200ms/300ms/300KB）为门禁，并在 `baseline.json` 旧条目旁**新增**改造后基线，不覆盖改造前的未采说明。
- 基线读取与当前采集示例（P4 可参考）：

```js
const fs = require('node:fs');
const path = require('node:path');
const { PERF_BUDGET } = require('../../src/shared/agent-perf-budget.js');
const { collectNodeMetrics, collectElectronMetrics } = require('./collect-baseline.cjs');

const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, 'baseline.json'), 'utf8'));

async function runGate() {
  const current = await collectNodeMetrics(); // 需要 Electron 指标时再 await collectElectronMetrics()
  const ratioLimit = 1 + PERF_BUDGET.measurement.regressionMaxRatio; // 1.10
  const failures = [];
  for (const [name, base] of Object.entries(baseline.metrics)) {
    const now = current.metrics[name];
    if (!now || base.gate === 'diagnostic') continue;
    if (base.gate === 'relative' || base.gate === 'relative+absolute') {
      if (now.value > base.value * ratioLimit) failures.push(`${name} 相对基线劣化 ${((now.value / base.value - 1) * 100).toFixed(1)}%`);
    }
    if (base.gate !== 'relative' && base.budget && now.value > base.budget.limit && name !== 'idle.cpuPercent') {
      failures.push(`${name} 越过绝对上限 ${base.budget.limit}${base.unit}（当前 ${now.value}）`);
    }
  }
  if (failures.length) throw new Error('性能门禁失败：\n' + failures.join('\n'));
}
```

- P4 已交付 `tests/perf/gate.cjs` 与 `tests/perf/gate-selftest.cjs`（见 §10）；`tests/perf/*.test.cjs` 仍**不会**被 `scripts/run-tests.mjs` 自动发现（它只非递归读取 `tests/*.test.cjs`），门禁脚本需由 `node tests/perf/gate.cjs` 单独运行。建议维护者在 `package.json` 增加 `test:perf`（`node tests/perf/gate.cjs`）与 `test:perf:electron`（`node tests/perf/gate.cjs --electron --allow-missing-electron`）两个入口（不放在默认 `pnpm test` 中，避免 40s 级 Electron 采集拖慢日常单测）；本波次按任务约束未修改 `package.json`。

## 8. 复现命令与参数

```bash
# 1) 仅 Node 级采集并写入 tests/perf/baseline.json（约 7s）
node tests/perf/collect-baseline.cjs

# 2) Node + Electron 级完整采集（本机约 39–41s；需要桌面会话，不弹窗）
node tests/perf/collect-baseline.cjs --electron

# 3) 只输出 JSON 到 stdout（过程日志走 stderr），不写文件
node tests/perf/collect-baseline.cjs --json
node tests/perf/collect-baseline.cjs --electron --json

# 4) 可选参数
#    --out <path>              指定写出路径（默认 tests/perf/baseline.json）
#    --runs <n>                重复次数（默认 3，与契约一致；仅调试用）
#    --idle-ms <ms>            空闲窗口长度（默认 800）
#    --module-subsamples <n>   每个冷加载样本的子进程数（默认 5）

# 5) 单独运行 Electron 探针（输出到指定 json；60s 硬超时）
env -u ELECTRON_RUN_AS_NODE "node_modules/electron/dist/electron.exe" tests/perf/electron-harness.cjs --out tests/perf/_one.json

# 6) 单独校验脚本可采集（不落盘）
node tests/perf/collect-baseline.cjs --json > /dev/null
```

注意：采集脚本不会修改 `src`、`package.json` 或用户配置；Electron 探针使用临时 `userData` 并于退出时清理。共享机器上并发构建会放大噪声，刷新基线建议在空闲基准机或至少无并行测试时运行一次完整 `--electron`。

## 9. 文件、模块导出与基线维护

| 文件 | 作用 |
|---|---|
| `tests/perf/collect-baseline.cjs` | 采集主脚本 + 可复用模块（CLI：`--json` / `--electron` / `--out` / `--runs` / `--idle-ms` / `--module-subsamples`） |
| `tests/perf/electron-harness.cjs` | Electron 主进程探针（由 `electron` 可执行文件运行，单次启动 60s 硬超时、`app.exit`、不弹窗） |
| `tests/perf/baseline.json` | 改造前基线（机器可读，自动生成；P4 **未修改**其数值） |
| `tests/perf/gate.cjs` | **P4** 性能门禁脚本（Node 侧现测 + 可选 Electron；见 §10） |
| `tests/perf/gate-selftest.cjs` | **P4** 人为退化自测（等价 `gate.cjs --self-test-degrade`；见 §10.5） |
| `tests/perf/collect-after-baseline.cjs` | **P4** “改造后基线”采集入口（默认写 `tests/perf/baseline.after.json`，不覆盖 `baseline.json`；见 §10.8） |
| `tests/perf/last-gate.json` | **P4** 最近一次门禁报告（脚本自动生成，已加入 `.gitignore`，不提交） |
| `src/main/context/runtime-mode.js` | **P4** 自动降级与手动“性能优先”控制模块（纯状态机，无定时器；见 §10.6） |
| `tests/agent-runtime-mode.test.cjs` | **P4** 降级模块单元测试（`node:test`，纳入 `pnpm test` 自动发现） |
| `docs/agent-performance.md` | 本文档（指标定义、方法、环境、数值、容差、门禁用法、P4 门禁与降级策略） |

`tests/perf/collect-baseline.cjs` 导出（供 P4 门禁复用）：

```js
const {
  collectNodeMetrics,      // async ({ runs, warmupRuns, idleMs, moduleSubSamples, logger }) -> { metrics, notCollected, meta }
  collectElectronMetrics,  // async ({ runs, warmupRuns, timeoutMs, logger }) -> { collected, reason?, metrics, notCollected, meta }
  buildBaseline,           // ({ nodeResult, electronResult, environment, capturedAt, command }) -> baseline 对象
  writeBaseline,           // (baseline, filePath = tests/perf/baseline.json) -> 原子写入（tmp + rename）
  environmentInfo,         // () -> 当前机器环境描述
  median, varianceOf, makeMetric, // 纯函数
  MODULE_TARGETS, ELECTRON_METRIC_DEFS, DEFAULT_OUT, HARNESS,
} = require('./collect-baseline.cjs');
```

维护规则：

- **不要手工改 `baseline.json` 的数值**；需要更新时重跑脚本（整文件重写）。
- 刷新基线时机：P3 完成懒加载/热路径优化后新增“改造后基线”对比（或在独立分支刷新 `baseline.json` 并保留改造前副本，如 `tests/perf/baseline.pre-p3.json`），并在提交说明里附 `capturedAt`、命令与 git commit。P4 已提供独立采集入口 `tests/perf/collect-after-baseline.cjs`（默认写 `tests/perf/baseline.after.json`，拒绝覆盖 `tests/perf/baseline.json`），并在 `gate.cjs --baseline <path>` 支持切换基线（见 §10.8）。
- 若某指标门禁需要调整 `gate`/阈值，应同步修改 `collect-baseline.cjs` 中对应定义与本文档，再重新采集；契约绝对上限变更只能改 `src/shared/agent-perf-budget.js`。P4 门禁自有的绝对阈值/代理指标定义在 `tests/perf/gate.cjs` 的 `ABSOLUTE_THRESHOLDS` 与 `P4_METRIC_DEFS`，调整时同步更新 §10。
- P4 门禁已在 `tests/perf/gate.cjs` 实现，本文档 §10.7 记录“最近一次门禁结果”。

---

# P4 性能门禁与降级监控（P4 交付）

> 对应 `agent-todo.md` §4 P4：① 把 2.6 性能预算做成回归门禁；② 性能可观测（trace/耗时明细由后续波次接线，本波次交付预算字段与降级状态）；③ 自动降级与手动“性能优先”；④ 文档。
> 本波次**只新增模块、门禁脚本、单测与文档**，不修改 `src/main/agent.js`、`src/main/index.js`、侧栏等主链路文件，也不修改 `tests/perf/baseline.json` 的数值。

## 10.1 交付物、命令与接线状态

| 文件 | 说明 |
|---|---|
| `tests/perf/gate.cjs` | 性能门禁脚本与可复用模块（`evaluateGate` / `collectCurrentNodeMetrics` / `runGate` / `runDegradeSelfTest`）；`node tests/perf/gate.cjs` 单跑，**不**放进 `tests/*.test.cjs` 自动发现 |
| `tests/perf/gate-selftest.cjs` | 人为退化自测（3 类退化 + 对照组 + Electron 缺失/允许跳过 + CLI 退出码端到端）；等价 `node tests/perf/gate.cjs --self-test-degrade` |
| `tests/perf/collect-after-baseline.cjs` | “改造后基线”采集入口（复用 P1 采集口径，默认写 `tests/perf/baseline.after.json`，拒绝覆盖 `baseline.json`） |
| `tests/perf/last-gate.json` | 每次运行门禁自动写出的完整报告（已加入 `.gitignore`，本地输出不提交） |
| `src/main/context/runtime-mode.js` | 降级控制模块：`createDegradeController` / `applyDegradeToContextOptions` / `createLagSampler`（纯状态机，无定时器，空闲零开销） |
| `tests/agent-runtime-mode.test.cjs` | 降级模块单测（`node:test` + `node:assert/strict`，19 个用例，已纳入 `pnpm test`） |

常用命令：

```bash
node tests/perf/gate.cjs                                  # Node 侧现测门禁（默认 < 10s；退出码 0=pass 1=fail 2=error）
node tests/perf/gate.cjs --json                           # stdout 仅输出机器可读 JSON（日志走 stderr），同时写 tests/perf/last-gate.json
node tests/perf/gate.cjs --electron --allow-missing-electron   # 追加 Electron 级采集（约 40s；无桌面会话时 electron.* 标 skip 不算失败）
node tests/perf/gate.cjs --current <file.json>            # 用给定当前值判定（不现采）
node tests/perf/gate.cjs --baseline <file.json>           # 切换基线（如 tests/perf/baseline.after.json）
node tests/perf/gate.cjs --self-test-degrade              # 人为退化自测
node tests/perf/gate-selftest.cjs                         # 同上（独立脚本入口）
node tests/agent-runtime-mode.test.cjs                    # 降级模块单测
```

接线状态（宿主接线已随 `wt-host` 合入，main `7484708` 起）：
- `src/main/index.js`：`ensureDegrade()` 创建 `createDegradeController({ thresholds, onEvent })`（阈值来自 S13 策略 `performance.degradeThresholds`，变更时重建控制器），`powerMonitor` 的低电量/后台节流映射为 `setPowerState`，事件循环延迟由 `createLagSampler` 采样；侧栏打开时才挂载信号与采样，关闭即卸载（`deactivateAgentHost()`）。
- 降级效果落点：`handleDegradeChange()` → `syncCollectors()`，降级时 `providerRegistry.stopAll()`（暂停常驻采集）；`agentBrowser.autoContext()` 通过 `applyDegradeToContextOptions({}, degradeSnapshot())` 判定关闭 A2 快照自动注入（`diffHistory`/`autoCollect` 为 false 时 `snapshot=null`）。
- 手动“性能优先”开关（S13 设置页）调用 `setPreferPerformance(true|false)`；`snapshot()` 经 `mergeDegradeState` 合并进 `agent:state` 供侧栏显示降级标识。
- **已知限制（降级缓冲缩短未逐模块接线）**：`applyDegradeToContextOptions` 的 `bufferFactor`/容量缩减当前只作用于 `autoContext()` 的注入判定；事件环形缓冲（`context/events.js`）、artifact 外置层（`agent-artifacts.js`）与各 collector 的容量上限仍由其内部 `PERF_BUDGET` 常量静态约束（正常状态同样不越限），不会随降级动态减半。安全性（闸门/脱敏/确认）与 Token 预算硬规则不受降级影响。
- `package.json` 已提供 `test:perf`（`node tests/perf/gate.cjs`）。

## 10.2 预算与门禁指标表（key / 上限 / 基线指标 / 门禁方式 / 采集方式）

| PERF_BUDGET key | 绝对上限 | baseline 指标名 | `gate` 字段 | 门禁方式（P4 实现） | 当前采集方式 |
|---|---|---|---|---|---|
| `idle.timerCount` | 0 | —（P4 自有 `idle.agentTimers`） | —（`absolute-only`） | 空闲定时器数必须 = 0 | Node 空闲子进程（加载 agent/ai 后静置 300ms + 3×800ms 窗口，统计 `process.getActiveResourcesInfo()` 中 Timeout/Interval） |
| `idle.listenerCount` | 0 | —（P4 自有 `idle.agentListeners`） | —（`absolute-only`） | 空闲残留监听必须 = 0 | 同上，读取 `agentEvents.subscriberCount()` |
| `idle.rssDeltaMB` | 15MB | `startup.agentModuleRssDeltaMB`、`startup.aiModuleRssDeltaMB` | `relative+absolute` | 相对 ≤ 基线×1.10 且 ≤15MB | 全新子进程 require 前后 RSS 增量（每模块 5 个子进程取中位数） |
| `idle.cpuPercent` | ≈0（工程阈值见下） | `idle.cpuPercent` | `absolute-only` | Node 800ms 窗口 ≤ 2%（约 1 个 tick，docs §7） | Node 空闲子进程 `process.cpuUsage()` / 墙钟（3 窗口取中位数）；Electron 版 `electron.idle.cpuPercent` ≤ 1%（仅 `--electron`） |
| `startup.loadDeltaMs` | 30ms | `startup.agentModuleColdLoadMs`、`startup.aiModuleColdLoadMs` | `relative`（P4 附加绝对上限 30ms） | 相对基线（容差随基线变异放宽）且模块冷加载 ≤ 30ms | 全新子进程 `require` 计时（不含 node 启动；每模块 5 个子进程取中位数） |
| `mainLoop.eventLoopDelayP95Ms` | 20ms | `idle.eventLoopDelayP95Ms` | `relative+absolute` | 相对 ≤ 基线×1.10（16.056×1.1≈17.66ms）且 ≤ 20ms | Node 空闲子进程 `monitorEventLoopDelay` 3×800ms 窗口取 p95 中位数 |
| `mainLoop.eventLoopDelayP95Ms` | 20ms | `electron.idle.eventLoopDelayP95Ms`、`electron.longPage.eventLoopDelayP95Ms` | `relative+absolute` | 同上 | Electron 探针（仅 `--electron`） |
| `mainLoop.maxSyncTaskMs` | 50ms | `idle.eventLoopDelayMaxMs` | `absolute-only` | 3 个空闲窗口中事件循环延迟最大值 ≤ 50ms（代理指标） | Node 空闲子进程（取 3 窗口 max 的组内最大值） |
| `pageLoad.fcpLcpDeltaMs` | 20ms | `electron.pageLoadFcpMs`、`electron.pageLoadLcpMs` | `absolute-only` | 改造前无 AI 注入，当前按绝对值 ≤ 20ms 判定；AI 注入接入后改为“有/无注入增量 ≤ 20ms” | Electron 离屏探针（仅 `--electron`） |
| `pageScript.p95Ms` | 50ms | —（P4 自有 `pageScript.snapshotScriptP95Ms`） | —（`absolute-only`） | p95 ≤ 50ms | Node 合成 DOM 夹具（130 个可交互元素 + 隐藏元素，1600 节点、8000 字正文）中直接执行真实注入脚本 `snapshotScript`，3 次预热 + 50 次采样取 p95 |
| `pageScript.maxElements` | 80 | —（由快照单测与门禁夹具自检断言） | — | 元素数不得超过硬上限 80 | `gate.cjs` 夹具自检（`elements.length ≤ 80`）+ `tests/page-snapshot.test.cjs` |
| `preprocess.buildRequestP95Ms` | 30ms | —（P4 自有 `preprocess.planBudgetTrimP95Ms`，**代理**） | —（`absolute-only`） | p95 ≤ 30ms | `planBudget` + `selectTools` + `trimToBudget`（小上下文窗口 16000、49 条消息、12 轮大工具结果触发折叠/移除/截断），3 次预热 + 50 次采样取 p95 |
| `memory.eventRingMaxEntries` / `eventRingMaxBytes` / `snapshotLruTabs` / `artifactSessionMaxEntries` / `artifactSessionMaxBytes` / `consoleLogMaxEntries` / `networkCaptureMaxRecords` | 见契约 | —（非耗时指标，不做基线对比） | — | 单测断言容量上限；降级输出 `applyDegradeToContextOptions` 始终夹紧到这些上限 | `tests/agent-runtime-mode.test.cjs`（夹紧/下限/降级系数）与各模块既有单测 |
| `toolLocal.p95Ms` | 20ms | —（`notCollected`） | — | 暂无法采集（见 §10.9） | 未采（不伪造数值） |
| `interaction.inpMs` / `interaction.streamMinFps` | 200ms / 55fps | —（`notCollected`） | — | 需完整应用 UI + 模型流式输出 | 未采 |
| `screenshot.p95Ms` / `screenshot.maxBytes` | 300ms / 300KB | —（`notCollected`） | — | A5 截图能力未接入 | 未采 |

> `relative` 类但无绝对上限的基线指标（`idle.rssMB`、`electron.startupToReadyMs`、`electron.idle.totalRssMB`、`electron.idle.mainRssMB`、`electron.tabs16.*RssMB`）只按相对门禁判定；`diagnostic` 指标（`idle.heapUsedMB`、`idle.eventLoopDelayP50Ms`、`idle.cpuWallUserMs`、`idle.cpuWallSystemMs`、`electron.longPage.loadMs`）仅报告、状态标 `skip`，不参与失败判定。`electron.*` 默认（未指定 `--electron`）全部标 `skip`。

## 10.3 采集方法（Node 侧默认，不依赖 Electron）

`collectCurrentNodeMetrics()`（`tests/perf/gate.cjs`）每次运行执行 4 组采集，默认总耗时约 4.5–10s（随机器负载波动；空闲机器约 4–5s）：

1. **模块冷加载**（`startup.agentModuleColdLoadMs` / `startup.aiModuleColdLoadMs` / `...RssDeltaMB`）：与 P1 `collect-baseline.cjs` 完全同口径——每个样本启动 5 个全新 `node` 子进程（`NODE_OPTIONS` 置空），子进程只对 `require(文件)` 前后用 `hrtime.bigint()` 计时并记录 RSS 增量，取 5 个耗时/RSS 的中位数（与 P1 的差异：P1 采 3 轮取中位数，门禁为控制耗时只采 1 轮 5 子进程中位数；脚本内 `collectOptions.coldSubSamples` 可调）。
2. **空闲子进程**（`idle.rssMB`、`idle.heapUsedMB`、`idle.cpuPercent`、`idle.cpuWallUserMs`、`idle.cpuWallSystemMs`、`idle.eventLoopDelayP50Ms/P95Ms/MaxMs`、`idle.agentTimers`、`idle.agentListeners`）：一个独立 `node` 子进程内 `require` `context/events`、`agent.js`、`ai.js` 后静置 300ms，再连续采 3 个 800ms 空闲窗口（`monitorEventLoopDelay({ resolution: 10 })` + `process.cpuUsage()` + `process.memoryUsage()`）。RSS/CPU/P50/P95 取 3 窗口中位数；`idle.eventLoopDelayMaxMs` 取 3 窗口 max 的最大值（对应“单次同步长任务”代理）。窗口结束后统计 `process.getActiveResourcesInfo()` 中 `Timeout`/`Interval` 数量与 `agentEvents.stats()`（`subscribers`、`timerActive`、`active`、`buffered`）。
3. **预处理代理 p95**（`preprocess.planBudgetTrimP95Ms`）：3 次预热 + 50 次采样，每次完整执行一次“单步预处理”的纯 CPU 路径：`planBudget({ kind:'task', contextWindow: 16000 })` → `selectTools({ text, available: 44 个工具（TOOL_NAMES 当前 44 项；夹具沿用 [...TOOL_NAMES, 'get_tool_output'] 的旧写法，toolByName 去重后仍 44 个）, recentTools:['read_page'], maxTools: plan.toolRouting.maxTools })` → `trimToBudget({ system(8649 字，核心 1440 字) , tools: 路由后 10 个工具 schema, messages: 摘要 + 12 轮工具调用共 49 条 }, plan, { systemCore })`。夹具实测会走到：工具结果折叠（foldedToolResults=12）、整轮历史移除（removedTurns=10）、系统尾巴截断、消息截断，最终 `withinBudget=true`。**不包含**脱敏与请求序列化（见 §10.9）。
4. **页面注入脚本 p95**（`pageScript.snapshotScriptP95Ms`）：3 次预热 + 50 次采样，在 Node 中构造合成 DOM 夹具（130 个可交互元素：链接/按钮/文本输入/密码框/复选框/文本域/下拉/role=button，另有 10 个隐藏元素、8 个 meta、1 个 form、`getElementsByTagName('*')` 1600 节点、正文 8000 字），把真实 `snapshotScript`（`src/main/page-snapshot.js` 导出，与页面注入同一函数）挂在 `globalThis.window/document` 垫片上执行并计时。`requestIdleCallback` 垫片同步回调，只测 `collect()` 的查询/遍历/描述/序列化开销，不含空闲帧等待与 Chromium 布局/渲染。夹具自检要求 `elements.length ∈ [1, 80]`、文本非空、表单被采集（实测 80 元素、4000 字截断文本、1 个 form）。

Electron 级（`--electron`）：复用 P1 的 `collectElectronMetrics()`（1 次预热 + 3 次独立 Electron 进程，单次父进程等待上限 75s、探针内 60s 硬超时，不弹窗、临时 `userData`），返回的 `electron.*` 指标并入当前值。默认不启用；找不到 Electron/探针失败/超时则 `electron.collected=false` 并在报告 `electron.reason` 写真实原因，绝不伪造数值。

超时保护：冷加载子进程 60s/次；空闲子进程总超时 30s；Electron 单次 75s。

> 运行时环境注意事项：共享机器上有并行构建/测试时，冷加载子进程会被调度延迟放大数倍（例如 `startup.agentModuleColdLoadMs` 空闲时可 30ms 左右，机器繁忙时实测出现过 80–190ms），空闲指标也会被拖高。门禁应在无并行构建/测试的机器上运行；数值异常偏高时先看报告里的 `env` 与详情（如 `startup.*` 的 5 个子进程样本可在 `--json` 报告中复查）再判断是否真实回归。

## 10.4 判定规则

对 `baseline.metrics` 逐个按 `gate` 字段判定（`evaluateGate()`，严格沿用 §7；`baseline.json` 未改）：

- **`relative`**：`value > baseline.value × (1 + 容差)` 即失败。容差 = `max(regressionMaxRatio=10%, 基线自身变异 variance)`，变异贡献上限 50%——这是“超过噪声阈值”的落地方式：当基线自身的 3 次采样变异已大于 10% 时，10% 门禁会被基线噪声误伤，故按基线自身变异放宽。当前唯一触发放宽的是 `startup.agentModuleColdLoadMs`（基线变异 17.5% → 容差 17.5%，阈值 17.006ms）；其余 `relative` 指标变异均 <10%，容差即 10%。
- **`relative+absolute`**：相对门禁通过 **且** 不超过绝对上限（优先取 docs §7 明确的 `ABSOLUTE_THRESHOLDS`，否则取 `baseline.metrics[name].budget.limit`）。两者任一不满足即失败；`limit` 字段报告两者的较小值（生效阈值）。
- **`absolute-only`**：只判绝对阈值，不做相对门禁：
  - `idle.eventLoopDelayMaxMs ≤ 50ms`（`mainLoop.maxSyncTaskMs` 代理）；
  - `idle.cpuPercent ≤ 2%`、`electron.idle.cpuPercent ≤ 1%`（docs §7 的 ≈0 工程口径）；
  - `electron.pageLoadFcpMs` / `electron.pageLoadLcpMs ≤ 20ms`（改造前基线仅作记录；当前按绝对值，AI 注入接入后应改增量）。
- **`relative` 且文档明确主要断言绝对值的 `startup.*ColdLoadMs`**：在相对门禁之外附加 `≤ startup.loadDeltaMs = 30ms`（§5.2 注：“P3 后门禁应主要断言启动增量 ≤30ms”；当前以模块冷加载耗时作代理）。`limit` 报告两者较小值，详情同时写明两条。
- **`diagnostic`**：状态 `skip`，仅记录当前值与相对变化，不参与失败判定。
- **P4 自有指标**（不在 baseline 中）：`idle.agentTimers ≤ 0`、`idle.agentListeners ≤ 0`、`preprocess.planBudgetTrimP95Ms ≤ 30ms`、`pageScript.snapshotScriptP95Ms ≤ 50ms`，纯绝对上限判定（上限取自 `PERF_BUDGET`）。
- **`skip` 语义**：`electron.*` 在未指定 `--electron` 时为 `skip`（详情写明原因）；`--current` 数据缺少 `electron.*` 时 `skip`；当前值显式为 `null` 时 `skip`；**Node 侧基线指标或 P4 指标缺失时判 `fail`**（采集缺失不得静默通过）。
- **Electron 必需性**：`--electron` 且采集失败时，若未加 `--allow-missing-electron` → 追加 `electron.collection` 失败项（verdict=fail）；加了则 `electron.*` 全部 `skip`，不算失败。
- **verdict / 退出码**：存在 `fail` → `verdict=fail`、退出码 1；全部 `pass`/`skip` → `verdict=pass`、退出码 0；参数错误/基线不可读/采集异常 → `verdict=error`、退出码 2。
- **报告 JSON**（`--json` stdout 与 `tests/perf/last-gate.json` 同构）：
  `{ schemaVersion, tool, checkedAt, baseline:{path,capturedAt,command,gitCommit,metrics}, current:{source:'collected'|'file',path,detail}, env:{node,platform,arch,cpus,totalMemoryGB,freeMemoryGB,electron,powerPlan,gitCommit}, options, electron:{requested,collected,reason}, rules, summary:{total,pass,fail,skip}, results:[{metric,value,baseline,limit,gate,status:'pass'|'fail'|'skip',detail,unit,scenario?,p4?,relativeLimit?,absoluteLimit?,baselineVariance?,note?,budgetKey?}], warnings:[], failures:[], verdict:'pass'|'fail'|'error', durationMs }`。
- `tests/perf/last-gate.json` 已加入 `.gitignore`（本地输出，不提交）；需要存档时用 `--out <path>` 指定仓库内路径并随提交评审。

## 10.5 人为退化自测（验收：退化能被门禁捕获失败）

`tests/perf/gate-selftest.cjs`（或 `node tests/perf/gate.cjs --self-test-degrade`）**不修改生产代码**，通过向 `evaluateGate()` 注入超阈值样本、以及用临时 `--current` 文件走真实 CLI，验证以下场景（基准为 `tests/perf/baseline.json`）：

| 场景 | 注入的退化样本 | 期望结果 |
|---|---|---|
| 对照组 | 当前值 = 基线值（+ P4 正常参考值 0/0/1.2ms/0.8ms） | `pass`，无失败项 |
| 每步全量快照 | `pageScript.snapshotScriptP95Ms = 180`（>50）、`preprocess.planBudgetTrimP95Ms = 46`（>30），同时把 `idle.heapUsedMB`（diagnostic）抬到 99 | `fail`，失败项 = 上述两个指标；diagnostic 指标**不**判失败 |
| 不释放监听/事件订阅泄漏 | `idle.agentTimers = 2`（>0）、`idle.agentListeners = 12`（>0）、`idle.cpuPercent = 5.9`（>2） | `fail`，失败项 = 上述三个指标 |
| 同步大文本脱敏阻塞主线程 | `idle.eventLoopDelayP95Ms = 42`（>17.66 且 >20）、`idle.eventLoopDelayMaxMs = 180`（>50） | `fail`，失败项 = 上述两个指标（p95 的详情同时给出相对劣化与绝对上限） |
| Electron 失败且未允许跳过 | 去掉 `electron.*`，`electronRequested=true, electronCollected=false, allowMissingElectron=false` | `fail`，失败项 = `electron.collection` |
| Electron 失败但允许跳过 | 同上但 `allowMissingElectron=true` | `pass`，全部 `electron.*` 状态为 `skip` |
| CLI 端到端 ×3 | 临时 `--current` 文件：对照组 / 同步阻塞退化 / 监听定时器泄漏退化，`--json --allow-missing-electron --out <tmp>` | 退出码分别为 0 / 1 / 1；JSON 含 `checkedAt/env/results/failures` 且写出报告文件 |

最近一次自测输出摘要（本机实跑，9 个场景全部 OK，退出码 0）：对照组 `verdict=pass`；每步全量快照失败项 `preprocess.planBudgetTrimP95Ms, pageScript.snapshotScriptP95Ms`；监听泄漏失败项 `idle.cpuPercent, idle.agentTimers, idle.agentListeners`；同步阻塞失败项 `idle.eventLoopDelayMaxMs, idle.eventLoopDelayP95Ms`（`idle.eventLoopDelayP95Ms: 相对基线劣化 +161.6%（容差 10.0%）；越过绝对上限 20ms（当前 42ms）`）；Electron 失败未允许 → `electron.collection`；允许跳过 → pass；CLI 退出码 0/1/1 符合预期。

## 10.6 自动降级与手动“性能优先”（`src/main/context/runtime-mode.js`）

**设计约束**：纯状态机，模块不创建任何定时器/监听（`require` 与创建实例零句柄、空闲零开销）；时间 `now` 与事件循环延迟样本 `sample(ms)` 由调用方注入；事件循环延迟采样器 `createLagSampler()` 默认不启动，仅 `start()` 后才 `require('node:perf_hooks').monitorEventLoopDelay` 并创建 **unref()** 的 interval，`stop()`/`dispose()` 清理全部句柄。

**状态与触发**（`state: 'normal' | 'degraded'`，`level: 0 | 1 | 2`）：

| 触发源 | 进入降级条件 | `reason`（按优先级） | `level` |
|---|---|---|---|
| 手动“性能优先” | `setPreferPerformance(true)` 立即生效 | `prefer-performance` | 1（或与延迟叠加时 2） |
| 低电量 | `setPowerState({ lowPower: true })` 立即生效 | `low-power` | 1 |
| 后台节流 | `setPowerState({ backgroundThrottled: true })` 立即生效 | `background-throttled` | 1 |
| 高负载 | `setPowerState({ heavyLoad: true })` 立即生效 | `heavy-load` | 1 |
| 事件循环延迟持续超标（自动判定） | 最近 `windowSamples=20` 个样本的 p95 > `lagThresholdMs=20ms`（取自 `PERF_BUDGET.mainLoop.eventLoopDelayP95Ms` / `degrade.eventLoopDelaySustainedMs`），且窗口内超标样本数 ≥ `minOverSamples=3`（`degrade.sustainedSamples`）；该条件自 `overSince` 起**持续 `sustainMs=30s`** 才降级 | `event-loop-lag` | 2 |

- **防抖**：条件在 `sustainMs` 内中断（窗口 p95 回落到 ≤20ms 或超标样本 <3）会重置 `overSince`，短暂毛刺/累计毛刺不降级。
- **恢复**：仅当事件循环 p95 ≤ `recoverRatio(0.6) × lagThresholdMs = 12ms` 并**持续 `recoverMs=30s`** 才清除延迟标记；外部信号/性能优先解除后不立即恢复，仍按（可能已解除的）延迟标记与其余触发源判定；全部触发源解除才回到 `normal`。
- **事件**：`onEvent(type, snapshot)` 在 `degrade` / `recover` / `reason-change` / `preference` / `power` 时回调；回调抛错被捕获计数（`eventErrors`），不影响状态机、不向外传播。
- **`snapshot()` 字段**（至少包含）：`state`、`level`、`reason`、`reasons[]`、`preferPerformance`、`autoCollect`、`bufferFactor`、`diffHistory`、`screenshotPrefetch`、`since`（进入当前状态时间）、`reasonSince`、`hardRulesIntact`（恒 `true`）、`hardRules`（冻结：`safetyGate/redaction/confirm/tokenBudgetCeiling` 恒 `true`，接口无任何关闭入口）、`actions[]`（`DEGRADE_ACTIONS` 全部 4 项）、`thresholds`、`signals.{power,lag}`、`transitions`、`samplesSeen`、`eventErrors`、`disposed`。
- **降级效果**（纯配置输出）：`autoCollect=false`（暂停常驻采集）、`bufferFactor=0.5`（缩短缓冲/缓存）、`diffHistory=false`（关闭快照 diff 历史）、`screenshotPrefetch=false`（关闭截图预取）。硬件/安全硬规则不受影响：安全闸门、脱敏、确认、Token 预算上限不在本模块控制范围，`snapshot().hardRulesIntact` 与 `applyDegradeToContextOptions().hardRulesIntact` 恒为 `true`。

**`applyDegradeToContextOptions(options, snapshot)`**（纯函数，供采集层/Provider/快照层/artifact 消费）：始终把入参夹紧到 `PERF_BUDGET.memory` 契约上限（正常状态也不允许突破），降级时再按 `bufferFactor` 缩小并保底：

| 输出字段 | normal 默认 | degraded（factor=0.5） | 范围（契约夹紧） |
|---|---|---|---|
| `eventBufferMax` | 2000（`eventRingMaxEntries`） | 1000 | 1–2000；降级保底 `max(100, thresholds.minEventBufferEntries)` |
| `eventBufferMaxBytes` | 5MB（`eventRingMaxBytes`） | 2.5MB | 256KB–5MB |
| `snapshotCacheTabs` | 2（`snapshotLruTabs`） | 1 | 1–2 |
| `artifactMaxEntries` | 20（`artifactSessionMaxEntries`） | 10 | 1–20 |
| `artifactMaxBytes` | 2MB（`artifactSessionMaxBytes`） | 1MB | 256KB–2MB |
| `consoleLogMaxEntries` | 500 | 250 | 1–500 |
| `networkCaptureMaxRecords` | 100 | 50 | 1–100 |
| `autoCollect` / `diffHistory` / `screenshotPrefetch` | `true`（尊重入参 `false`） | `false` | — |
| `hardRulesIntact` / `hardRules` | `true` / 冻结常量 | `true` / 冻结常量 | 不可关闭 |
| `degraded` / `reason` / `bufferFactor` / `actions` | `false` / `null` / `1` / `[]` | `true` / 触发原因 / 0.5 / 4 项 | — |

**单测覆盖**（`tests/agent-runtime-mode.test.cjs`，19 个用例，全部通过）：初始 normal 与 `snapshot()` 字段/副本语义；连续超标样本经 30s 滞后降级；毛刺防抖（重置 `overSince`、瞬时钟前进不降级）；0.6× 恢复阈值与 30s 恢复滞后；窗口/持续/恢复阈值边界（`sustainMs=0`、`recoverMs=0`、窗口滚动、恰等于上限不算超标、非法样本忽略）；`setPowerState` 三信号触发/叠加/解除与 `reasonSince`；`setPreferPerformance` 立即降级、关闭恢复、与延迟/电源叠加的优先级；`applyDegradeToContextOptions` 默认值/降级系数/上下限夹紧/自定义系数；`onEvent` 事件序列与抛错隔离；`dispose()` 幂等与安全空操作；`hardRulesIntact` 恒 `true` 且无关闭入口；**子进程计数**证明 `require` + 创建控制器 + 采样/降级/恢复/dispose 全程 0 定时器、0 残留句柄；`createLagSampler` 默认不启动、`start()` 才创建 1 个 unref interval、`stop()`/`dispose()` 清理且回调异常不影响采样。

## 10.7 最近一次门禁结果（真实运行）

### 10.7.1 默认 Node 侧门禁（本机实跑，真实输出摘要）

- 命令：`node tests/perf/gate.cjs --json`（stdout 为完整 JSON，同时写 `tests/perf/last-gate.json`）。
- 运行时间（UTC）：`2026-12-31T18:13:01.420Z`（本机 UTC+8 2027-01-01 02:13）；代码 git `2324901`（main）+ 本分支未提交的新增文件；耗时 **4450ms**。
- 基线：`tests/perf/baseline.json`（P1 改造前基线，`capturedAt 2026-12-31T17:22:55.441Z`，git `c8ed7ee`，数值未改）。
- 环境：Node v22.23.4 / win32 x64 / AMD Ryzen 9 8945HX（32 逻辑核）/ 31.3GB；**共享机器**（同期存在其他 agent 的测试/构建负载）。
- **verdict = FAIL**（退出码 1）：`pass 9 / fail 3 / skip 15`（共 27 项；其中 11 项 `electron.*` 因未指定 `--electron` 全部 `skip`，4 项 `diagnostic` 指标 `skip`）。

| 状态 | 指标 | 当前值 | 基线 | 生效阈值 | 方式 | 说明 |
|---|---|---|---|---|---|---|
| PASS | `idle.rssMB` | 52.984 MB | 55.488 MB | 61.037 MB | relative | 相对基线 −4.5% |
| PASS | `idle.cpuPercent` | 0 % | 0 % | 2 % | absolute-only | 3×800ms 窗口中位数 0% |
| PASS | `idle.eventLoopDelayP95Ms` | 16.073 ms | 16.056 ms | 17.662 ms | relative+absolute | 相对 +0.1%；绝对上限 20ms |
| SKIP | `idle.eventLoopDelayP50Ms` | 15.516 ms | 15.499 ms | — | diagnostic | 仅报告（+0.1%） |
| PASS | `idle.eventLoopDelayMaxMs` | 16.597 ms | 16.458 ms | 50 ms | absolute-only | 3 窗口 max 的最大值 |
| SKIP | `idle.heapUsedMB` | 6.988 MB | 6.722 MB | — | diagnostic | 仅报告（+4.0%） |
| SKIP | `idle.cpuWallUserMs` / `idle.cpuWallSystemMs` | 0 / 0 ms | 0 / 0 ms | — | diagnostic | 仅报告 |
| **FAIL** | `startup.agentModuleColdLoadMs` | 39.767 ms | 14.471 ms | 17.006 ms（且 ≤30ms） | relative（+ 启动增量上限 30ms） | 相对基线劣化 **+174.8%**（容差 17.5% = 基线自身变异 17.5% 抬升噪声阈值）；同时越过 `startup.loadDeltaMs` ≤30ms |
| **FAIL** | `startup.aiModuleColdLoadMs` | 21.435 ms | 12.997 ms | 14.297 ms | relative（+ 启动增量上限 30ms） | 相对基线劣化 **+64.9%**（容差 10.0%）；≤30ms 绝对预算内，但相对基线超限 |
| **FAIL** | `startup.agentModuleRssDeltaMB` | 4.918 MB | 3.406 MB | 3.747 MB（且 ≤15MB） | relative+absolute | 相对基线劣化 **+44.4%**（容差 10.0%）；绝对上限 15MB 内 |
| PASS | `startup.aiModuleRssDeltaMB` | 3.539 MB | 3.441 MB | 3.785 MB | relative+absolute | 相对 +2.8% |
| PASS | `idle.agentTimers`（P4） | 0 个 | — | 0 个 | absolute-only | 空闲子进程 `Timeout`/`Interval` 资源数 0；`agentEvents` `timerActive=false, active=false, buffered=0` |
| PASS | `idle.agentListeners`（P4） | 0 个 | — | 0 个 | absolute-only | `agentEvents.subscriberCount() === 0` |
| PASS | `preprocess.planBudgetTrimP95Ms`（P4 代理） | 1.112 ms | — | 30 ms | absolute-only | 50 次采样；夹具 49 条消息、12 轮工具结果，`removedTurns=10, foldedToolResults=12, truncatedSystem=true, truncatedMessages=1`，`totalTokens=5790, withinBudget=true` |
| PASS | `pageScript.snapshotScriptP95Ms`（P4 代理） | 0.395 ms | — | 50 ms | absolute-only | 50 次采样；夹具 130 可交互元素/1600 节点/8000 字正文，采到 80 元素、4000 字截断文本、1 个 form |
| SKIP | `electron.*`（11 项） | — | 见基线 | — | 各基线 gate | 未指定 `--electron`，全部 `skip`（详情写明原因） |

失败项原文（来自门禁输出）：

```
startup.agentModuleColdLoadMs: 相对基线劣化 +174.8%（容差 17.5%（10% 回归上限，基线自身变异 17.5% 抬升噪声阈值））；越过 启动加载增量预算 ≤30ms（P3 后按懒加载增量判定；当前以模块冷加载耗时作代理）（当前 39.767ms）
startup.agentModuleRssDeltaMB: 相对基线劣化 +44.4%（容差 10.0%）；绝对上限 15MB（当前 4.918MB）
startup.aiModuleColdLoadMs: 相对基线劣化 +64.9%（容差 10.0%）；启动加载增量预算 ≤30ms（P3 后按懒加载增量判定；当前以模块冷加载耗时作代理）（当前 21.435ms）
```

**结论与解读**：

- 3 项失败全部集中在**启动路径的模块加载成本**（`require` `agent.js` 的耗时与 RSS 增量）。P1 采集改造前基线（`c8ed7ee`）之后，阶段 1–3 已把 `redact`、`agent-policy`、`agent-artifacts`、`agent-egress`、`agent-audit`、`agent-budget`、`agent-prompt`、`agent-tool-router`、`agent-context-assembly`、`context/events` 等模块接入 `agent.js` 顶层 `require`，而计划中的 P3（模块懒加载/热路径优化）尚未合入。这是门禁按设计捕获到的**真实回归**，不是测试噪声（空闲指标与基线一致，说明不是常驻开销）。
- **空闲与 P4 指标全部通过**：`idle.agentTimers=0`、`idle.agentListeners=0`、`idle.cpuPercent=0%`、`idle.eventLoopDelayP95Ms=16.073ms` 与基线（16.056ms）一致，证明无 Agent 常驻开销；预处理代理 p95 1.112ms（≤30ms）、快照脚本代理 p95 0.395ms（≤50ms）均远低于预算；`idle.rssMB` 52.984MB 低于基线 55.488MB。
- 共享机器负载会放大冷加载数值：同一 main 在更早一次（负载更高时）运行得到 `startup.agentModuleColdLoadMs=30.875ms`、`startup.aiModuleColdLoadMs=17.234ms`、`startup.agentModuleRssDeltaMB=5.297MB`（同样 3 项失败），在负载很高时还出现过 80–190ms 的冷加载读数；空闲时手动探针约 30–31ms / 14–15ms。无论噪声如何，3 项均高于相对阈值，结论不变；在空闲机器上复测可获得更稳定的当前值。
- 本波次**不修改 `baseline.json` 数值、不放宽门禁**。处理路径（二选一，需评审）：(a) P3 懒加载/热路径把启动加载降到预算内（`agent.js` 冷加载 ≤17.0ms 且 ≤30ms、`ai.js` ≤14.3ms、`agentModuleRssDeltaMB` ≤3.75MB）；(b) 若确认为阶段 1–3 的有意增长且评审接受，用 `tests/perf/collect-after-baseline.cjs` 生成 `tests/perf/baseline.after.json` 并以 `--baseline` 切换（见 §10.8）。在此之前 `node tests/perf/gate.cjs` 在 main 上如实返回 `verdict=fail`（退出码 1）。

### 10.7.2 可选 Electron 级门禁（`--electron` 实跑）

- 命令：`node tests/perf/gate.cjs --electron --allow-missing-electron --json --out <临时路径>`；`checkedAt 2026-12-31T18:13:55.035Z`，耗时 **43630ms**；Electron 级采集成功（1 次预热 + 3 次独立进程，单次 9.6–10.1s），11 项 `electron.*` 全部纳入判定。
- **verdict = FAIL**（退出码 1）：`pass 18 / fail 4 / skip 5`。除 §10.7.1 的 3 项 Node 启动失败外，另有 `electron.startupToReadyMs = 384.525ms` 相对基线 284.053ms 劣化 **+35.4%**（容差 10.9% = 基线自身变异 10.9%）→ 判失败。该指标为 Electron 二进制 + 探针脚本加载到 `app.whenReady()`，对共享机器负载敏感（同次运行 Node 冷加载也升到 40.4ms），**需在空闲机器复测**确认是否为真实回归。
- 其余 Electron 指标全部通过：`electron.idle.totalRssMB=394.746MB`（−0.5%）、`electron.idle.mainRssMB=118.645MB`（+0.2%）、`electron.idle.cpuPercent=0.026%`（≤1%）、`electron.idle.eventLoopDelayP95Ms=16.245ms`（+0.6%，≤20ms）、`electron.longPage.eventLoopDelayP95Ms=16.409ms`（+2.3%，≤20ms）、`electron.pageLoadFcpMs=16ms` / `LcpMs=16ms`（≤20ms）、`electron.tabs16.totalRssMB=1694.434MB`（−0.6%）、`electron.tabs16.rssDeltaMB=1298.539MB`（−0.7%）；`electron.longPage.loadMs=148.231ms`（+38.3%）为 `diagnostic`，仅报告不判定。
- 该次 Electron 报告用 `--out` 写到临时文件，未覆盖默认的 `tests/perf/last-gate.json`（默认报告为 §10.7.1 的 Node 侧运行）。

### 10.7.3 P3（模块懒加载/热路径）落地后的门禁结果（真实运行）

- 命令：`node tests/perf/gate.cjs --json`；`checkedAt 2026-12-31T18:29:39.576Z`；耗时 **4283ms**；共享机器（同期有其他 agent 负载）。
- 代码：分支 `feat/wt-p3-hotpath`（基于 main `b36863f`，改动未提交时测得；`tests/perf/baseline.json` 与 `tests/perf/gate.cjs` 判定规则/阈值**均未修改**）。
- **verdict = PASS**（退出码 0）：`pass 12 / fail 0 / skip 15`（共 27 项；11 项 `electron.*` 未指定 `--electron` → `skip`，4 项 `diagnostic` → `skip`）。

| 状态 | 指标 | P3 前（§10.7.1） | P3 后（本次） | 基线 | 生效阈值 | 变化 |
|---|---|---|---|---|---|---|
| **PASS** | `startup.agentModuleColdLoadMs` | 46.805 ms（FAIL） | 9.412 ms | 14.471 ms | 17.006 ms（且 ≤30ms） | 相对基线 −35.0%，≤30ms 启动增量预算；较 P3 前 −79.9% |
| **PASS** | `startup.agentModuleRssDeltaMB` | 5.285 MB（FAIL） | 1.27 MB | 3.406 MB | 3.747 MB | 相对基线 −62.7%；较 P3 前 −76.0% |
| **PASS** | `startup.aiModuleColdLoadMs` | 17.061 ms（FAIL） | 8.271 ms | 12.997 ms | 14.297 ms | 相对基线 −36.4%；较 P3 前 −51.5% |
| PASS | `startup.aiModuleRssDeltaMB` | 3.676 MB | 1.297 MB | 3.441 MB | 3.785 MB | 相对基线 −62.3% |
| PASS | `idle.rssMB` | 52.996 MB | 49.422 MB | 55.488 MB | 61.037 MB | 相对基线 −10.9% |
| PASS | `idle.cpuPercent` | 0 % | 0 % | 0 % | 2 % | 3×800ms 窗口中位数 0% |
| PASS | `idle.eventLoopDelayP95Ms` | 16.171 ms | 16.196 ms | 16.056 ms | 17.662 ms（且 ≤20ms） | +0.9% |
| PASS | `idle.eventLoopDelayMaxMs` | 16.458 ms | 16.531 ms | 16.458 ms | 50 ms | 3×800ms 窗口 |
| PASS | `idle.agentTimers`（P4） | 0 个 | 0 个 | — | 0 个 | `agentEvents` 空闲 `timerActive=false, active=false, buffered=0` |
| PASS | `idle.agentListeners`（P4） | 0 个 | 0 个 | — | 0 个 | `agentEvents.subscriberCount() === 0` |
| PASS | `preprocess.planBudgetTrimP95Ms`（P4 代理） | 1.029 ms | 0.621 ms | — | 30 ms | 50 次采样（夹具同 §10.7.1） |
| PASS | `pageScript.snapshotScriptP95Ms`（P4 代理） | 0.264 ms | 0.300 ms | — | 50 ms | 50 次采样（合成 DOM 夹具） |
| SKIP | 其余 `idle.*` diagnostic（`heapUsedMB` 5.184MB / `eventLoopDelayP50Ms` 15.565ms / `cpuWall*` 0） | — | — | — | — | 仅报告 |
| SKIP | `electron.*`（11 项） | — | — | 见基线 | — | 未指定 `--electron` |

- 说明：P3 前（§10.7.3 表左列）为同一 worktree 内 P3 改动前的真实采集（`checkedAt 2026-12-31T18:19:17.893Z`，`verdict=FAIL`，pass 9 / fail 3 / skip 15，耗时 4388ms）；本次 P3 后列见上。两次都在共享机器上测得，冷加载绝对值随负载波动（早些时候空闲探针 `coldprobe` 得到 agent ≈4.0–5.6ms / ai ≈4.6–5.7ms，RSS 增量 ≈0.85MB / 0.56MB；门禁 5 次子进程取中位数的口径下为 9.4ms / 8.3ms），但均显著低于相对阈值与 ≤30ms 绝对预算。
- 门禁提示（非失败）：`startup.agentModuleColdLoadMs 基线自身变异 17.5% > 15%，相对门禁按噪声阈值放宽并以绝对上限兜底`——属于基线自身噪声说明，与 P3 改动无关。
- 自测：`node tests/perf/gate-selftest.cjs` → 9 个场景全部通过（输出同 §10.5），判定逻辑未被改动。

### 10.7.4 P3 之前的历史记录

- 上表「P3 前」列即 §10.7.1 的三项 FAIL 现场（`startup.agentModuleColdLoadMs / agentModuleRssDeltaMB / aiModuleColdLoadMs`），保留作为回归对照；Electron 级 `--electron` 实跑见 §10.7.2。

## 10.8 基线切换与“改造后基线”

- 默认门禁对比 `tests/perf/baseline.json`（P1 改造前基线，数值未改）。本仓库在 P1 之后已合入阶段 1–3 多个模块；`startup.agentModuleColdLoadMs` / `startup.aiModuleColdLoadMs` / `startup.agentModuleRssDeltaMB` 相对改造前基线已明显增长，而 P3（模块懒加载/热路径优化）尚未合入。这属于**门禁按设计捕获到的真实回归**，本波次不修改基线数值、也不放宽门禁来掩盖它。
- 有意变更（例如 P3 完成）评审通过后，可用 `node tests/perf/collect-after-baseline.cjs [--electron]` 生成 `tests/perf/baseline.after.json`（独立文件，不覆盖 `baseline.json`），再用 `node tests/perf/gate.cjs --baseline tests/perf/baseline.after.json` 对比；是否提交 `baseline.after.json` 由维护者评审决定，提交说明需附 `capturedAt`、命令与 git commit。
- 在 P3 落地或基线刷新之前，`node tests/perf/gate.cjs` 在 main 上会如实返回 `verdict=fail`（退出码 1）；`tests/perf/gate-selftest.cjs` 与 `pnpm test` 不受影响（自测只校验判定逻辑本身）。
- **更新（P3 落地）**：P3 模块懒加载/热路径改造合入后（分支 `feat/wt-p3-hotpath`），同一份 `baseline.json` 与判定规则下 `node tests/perf/gate.cjs` 已恢复 `verdict=pass`（pass 12 / fail 0 / skip 15），无需切换或放宽基线，实测见 §10.7.3。

## 10.9 P4 未采集 / 代理口径与遗留项

| 项 | 当前做法 | 原因 / 后续如何纳入 |
|---|---|---|
| `preprocess.buildRequestP95Ms` | 用 `preprocess.planBudgetTrimP95Ms` 代理（`planBudget + selectTools + trimToBudget` p95，实测约 1–5ms） | `buildRequest` 定义在 `src/main/agent.js` 内部未导出，且本波次禁止修改主链路为其暴露测试钩子；代理不含脱敏与请求序列化。后续若 `agent.js` 导出可测入口（或经 `createAgent` mock 驱动），可把 `buildRequest` 完整预处理纳入同一门禁指标。 |
| `pageScript.p95Ms` | 用 `pageScript.snapshotScriptP95Ms` 代理：Node 合成 DOM 夹具内执行真实注入脚本（实测约 0.6–2.4ms） | 不含 Chromium DOM 布局/样式计算与 `requestIdleCallback` 等待；真实页面内执行仍需 `--electron` 阶段的页面探针。夹具已覆盖 80 元素硬上限、文本截断、表单聚合路径。 |
| `toolLocal.p95Ms` | 未采 | 工具本地开销 = 脱敏 + 预算 + 审计写，需要工具调用链驱动（审计异步写/加密落盘、artifact 外置）；不触碰主链路前提下无法稳定隔离入口，留待集成/E2E 波次。 |
| `interaction.streamMinFps` / `interaction.inpMs` | 未采 | 需完整侧栏 UI 构建产物 + 模型流式输出（renderer 帧率/INP 需真实浏览器会话），Node 侧无法量测。 |
| `screenshot.p95Ms` / `screenshot.maxBytes` | 未采 | A5 截图能力尚未接入。 |
| 场景 `sidebar-open` / `single-task` | 未采 | 需完整应用 UI 与 Mock Provider 驱动运行循环；可观测性字段（预算、降级状态）已在本波次准备好，待接线后由完整应用 E2E 采集。 |
| Electron 级指标（`electron.*`） | 门禁支持 `--electron`（复用 P1 `collectElectronMetrics`），默认 Node 侧运行时不采集 → `skip` | 默认门禁控制在 20s 内且不依赖桌面会话；Electron 采集约 40s，需要桌面会话，由 CI/维护者按需执行 `node tests/perf/gate.cjs --electron --allow-missing-electron`。本波次已实跑一次，结果见 §10.7.2。 |
| 侧栏降级标识 / 性能可观测（每任务耗时明细、峰值延迟、与 A9 trace 共用数据结构） | 本波次只提供 `runtime-mode.js` 的状态与事件，不改侧栏/主链路 | 待集成波次接线（见 §10.1）：`snapshot()` 直接作为侧栏降级标识数据源；每任务耗时明细由后续任务/trace 波次接入。 |

其它约束核对：

- 未修改：`src/main/agent.js`、`src/main/index.js`、`src/main/agent-policy-store.js`、`src/renderer/**`、`src/preload/**`、`src/shared/i18n/**`、`src/shared/agent-tool-meta.js`、`package.json`、`tests/perf/baseline.json` 及任何既有 `tests/*.test.cjs`；仅 `.gitignore` 追加 `tests/perf/last-gate.json`。
- 无新增依赖；新增代码均为 CommonJS、中文注释；`src/main/context/runtime-mode.js` 无定时器/监听（空闲零开销，单测以子进程计数验证）。

## 10.10 P3 热路径与 P2 采集零空闲收口（实现要点与测量方法）

**P2 采集层零空闲（验收）**

- `src/main/context/events.js`（A1 事件总线）：无订阅者时 `publish` 为 O(1) 空操作，不分配环形缓冲、不创建合批定时器；`stats()` 暴露 `subscribers/timerActive/active/buffered`，取消订阅后缓冲与定时器全部释放。门禁 `idle.agentTimers=0`、`idle.agentListeners=0` 与 `tests/agent-perf-hotpath.test.cjs` 子进程探针双重验证。
- `src/main/context/providers/builtin.js`：5 个内置 Provider（console/storage/network/tabs/downloads）全部 `autoActivate=false`，注册后 `registry.stats().started=0, subscriptions=0`，未启动时零监听零定时器（`tests/agent-context-providers.test.cjs` + 本次新增探针复核）。
- `src/main/index.js` 启动路径：不再在模块顶层 `require('./agent' | './ai' | './agent-policy-actions' | './page-snapshot')`，也不在启动时创建 Agent 实例；Agent 实例改为 `ensureAgent()` 按需创建——首次打开侧栏（`toggleAgent`）、查询 `state`、发消息或策略/审计动作时才加载 `agent.js` 并实例化（存储初始化、策略/设置读取、审计存储、事件订阅随之延后到真正使用）。`require('./ai').openAI(...)` 仍保留在原 `setImmediate` 启动后流程（翻译/AI 设置依赖该服务），但模块解析不再在启动首帧同步发生。

**P3 懒加载（PF7，门禁三项 FAIL → PASS 的主因）**

- `src/main/agent.js` 顶层只保留 `node:crypto` / `node:fs` / `node:path` 与少量常量；`agent-store / agent-settings / network-capture / redact / agent-policy / agent-policy-store / agent-artifacts / agent-egress / agent-audit / agent-budget / agent-compact / agent-prompt / agent-tool-router / agent-context-assembly / context/events / shared/agent-budget / shared/agent-perf-budget / i18n / ai(supportsVision)` 一律改为 `lazyModule(id)` 首次使用 `require` 并缓存；`t()` 改为薄包装（首次取文案时加载 i18n，317 处调用点不变）。对外导出仍为 `{ createAgent }`，运行期行为不变。
- 内置工具 schema、系统提示词与 5 个页面注入脚本（约 40KB）从 `agent.js` 拆到新模块 `src/main/agent-tools.js`，只在首次 `buildRequest`（取 `TOOLS`/`SYSTEM_PROMPT`）或首次页面工具调用时加载。`tests/agent-policy.test.cjs` 与 `tests/screenshot.test.cjs` 原先直接扫描 `agent.js` 源码校验工具表，现改为校验 `agent-tools.js`（并断言 `agent.js` 不再内联 `TOOLS`）。
- `src/main/ai.js` 顶层移除 `encrypted-settings`（会 `require('electron')` 解析 safeStorage）与 `i18n`（约 160KB 中英文 JSON 语言包）：前者只在 `openAI()` 打开设置文件时加载，后者经 `t()` 薄包装按需加载；`presets`（1.5KB 纯数据）保留。导出仍为 `{ openAI, chatAI, supportsVision }`。
- 测量方法：与 `tests/perf/gate.cjs` 同口径（独立子进程 `require(target)` 前后 `hrtime`/`rss`，5 次取中位数）；另用临时 `coldprobe` 探针复测（agent ≈4.0–5.6ms / +0.85MB，ai ≈4.6–5.7ms / +0.56MB）。

**P3 预处理复用（PF5）**

- 新增 `src/main/agent-preprocess-cache.js`（纯内存、无定时器、无 IO）：`hashText`（FNV-1a 32 位 + 长度，仅作缓存键）+ `createPreprocessCache`（默认 256 条 LRU，`snapshot()` 给出 `entries/hits/misses/sets/evictions/hitRate`）。
- `agent.js` `buildRequest`：① 工具路由与已选 schema 列表按「运行模式 + maxTools + 最近用户消息 hash + 最近工具」缓存；② 技能段按「技能内容 + 当前页 URL/标题」缓存；③ 稳定前缀（core+skills）与其 `promptPrefixHash` 按内容指纹缓存（每步不再重复拼接/哈希系统前缀）。`snapshot().budget.preprocessCache` 暴露命中统计；`budget.lastPreprocessMs` 继续记录完整 `buildRequest` 耗时（含裁剪）。
- `src/main/agent-budget.js`：`valueTokens` 对对象/工具 schema 的估算结果按「对象身份（WeakMap）+ 估算配置签名」缓存，同一 schema 对象在后续每步 `trimToBudget` 中不再重复 `JSON.stringify`；配置（校准系数等）变化自动失效。导出新增 `tokenMemoStats()` / `resetTokenMemoStats()`（仅诊断与测试用）。
- 验收测试：`tests/agent-perf-hotpath.test.cjs` 以 8 轮连续请求实测 `snapshot.budget.lastPreprocessMs`（p95 ≤ 30ms，且断言同内容第二次请求命中缓存、稳定前缀 hash 一致）；同文件覆盖 `hashText`/LRU 与 token 估算命中。

**P3 异步落盘与合并写（PF4）**

- `src/main/agent-store.js` 原已是「每文件单 worker + 最新覆盖 + `flush()`」合并写；本次补充文档化与可测性：`createAgentStore(dataDir, { encryption })` 支持注入假 safeStorage（生产不传，默认 Electron safeStorage 探测），单测证明 60 次连续保存只落盘常数次（≤4 次写文件）、`flush()` 后重开读取为最后一次状态、删除生效。
- `agent.js` 选择态 `saveSelection()` 改为 30ms 防抖 + 异步 tmp/rename 写（不再在交互路径调用 `writeFileSync`，`flush()` 等待写完成）；会话保存沿用 400ms 防抖 + `unref()` 定时器 + `touchConversation` 脏标记（仅写变更会话）。

**P3 渲染节流（PF6）**

- 流式增量沿用主进程 `80ms` 合批（`flushDelta`）；`AgentSidebar.vue` 以 `messageIndex`（id→消息，O(1)）定位目标消息节点，取消每次增量对整份消息列表的 `find`，Markdown 渲染继续走 `mdCache` 只重算变化消息。
- `index.js` 的 `onChange` 改为 `queueAgentState`（30ms 尾随防抖 + `unref()` 定时器，只推最新一份 snapshot），工具结果/状态连续变更合并为单次 `agent:state` IPC；`toggleAgent` 打开侧栏前 `flushAgentState()` 立即送达待发状态。
- Node 侧无法量测 Chromium 帧率/INP（见 §10.9），上述为可直接单测/代码审查的节流与更新范围收敛；真实帧率仍待 Electron/E2E 波次。

**页面侧**

- A2 `page-snapshot.js` 的 `snapshotCache`（2 标签 LRU）已接线到 `agentBrowser.autoContext()`（只读缓存、不触发页面注入，`index.js` 改为按需 require）；`read_page` 仍每次注入独立脚本以刷新 `data-petrel-agent-ref` 引用（模型每步依赖最新 ref，复用旧解析结果会导致点击/输入定位到已变化元素，因此不做跨步复用）。
- 测试与遗留：`tests/agent-perf-hotpath.test.cjs` 9 项全过；`node scripts/run-tests.mjs` 29/29；`pnpm typecheck`、`pnpm build`、Electron `tests/login-autofill.test.cjs` 13/13 通过。未改 `tests/perf/gate.cjs` 阈值与 `tests/perf/baseline.json`、未改 `package.json` / `tests/e2e/**` / `tests/evals/**`。

## 11. S14 安全集成测试与 Electron E2E（交叉引用）

§10.9 中「留待集成/E2E 波次」的完整应用驱动入口已由 S14 补齐（仅测试与文档，不改主链路，不采集性能基线指标）：

- `pnpm test`：`tests/security-matrix.test.cjs`（纯 Node，真实 `createAgent` + 假模型）覆盖出站零泄漏、L2 外发确认、策略优先级、确认拒绝与首拒即止、脱敏占位符一致性、设置生效、审计完整性七组安全矩阵。
- `pnpm test:e2e`（`tests/e2e/run-e2e.cjs`，需先 `pnpm build`）：真实 Electron 主进程 + 真实渲染层与 preload，在离屏隐藏窗口、临时 `userData`、不访问外网下验证确认条交互、外发预览（`kind: 'egress'`）与权限中心设置生效，详见 `tests/e2e/README.md`。
- 若后续要把 `sidebar-open` / `single-task` 等场景指标接入门禁，可复用 `tests/e2e/run-e2e.cjs` 的真实窗口与 `service.payloads` 捕获点，在用例内读取 `agent.snapshot().budget` / `context` 等可观测字段。
