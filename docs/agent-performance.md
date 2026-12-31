# 海燕 Agent 性能基线与门禁说明（P1）

> 对应计划：`agent-todo.md` §2.6 性能预算、§4 P1「性能预算契约与基线采集」、§6 性能门禁；契约来源：`src/shared/agent-perf-budget.js`。
> 本文记录**改造前**（任何 Agent 行为改动之前）的实测基线、采集方法、容差与 P4 门禁的复用方式。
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
- 每条基线指标带 `gate` 字段，P4 门禁（`tests/perf/gate.test.cjs`，由 P4 新建）按字段执行：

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

- 说明：`tests/perf/*.test.cjs` 目前**不会**被 `scripts/run-tests.mjs` 自动发现（它只非递归读取 `tests/*.test.cjs`）。P4 新建门禁测试后，需要由 P4/维护者在 `package.json` 增加独立脚本或扩展 `run-tests.mjs`，并建议提供 `pnpm test:perf` 与 `pnpm test:perf:electron` 两个入口（不放在默认 `pnpm test` 中，避免 40s 级 Electron 采集拖慢日常单测）。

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
| `tests/perf/baseline.json` | 改造前基线（机器可读，自动生成） |
| `docs/agent-performance.md` | 本文档（指标定义、方法、环境、数值、容差、门禁用法） |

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
- 刷新基线时机：P3 完成懒加载/热路径优化后新增“改造后基线”对比（或在独立分支刷新 `baseline.json` 并保留改造前副本，如 `tests/perf/baseline.pre-p3.json`），并在提交说明里附 `capturedAt`、命令与 git commit。
- 若某指标门禁需要调整 `gate`/阈值，应同步修改 `collect-baseline.cjs` 中对应定义与本文档，再重新采集；契约绝对上限变更只能改 `src/shared/agent-perf-budget.js`。
- P4 完成 `tests/perf/gate.test.cjs` 后，在本文档补充“最近一次门禁结果”一节（P4 文档要求）。
