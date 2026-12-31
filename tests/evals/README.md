# A9 回归任务集与评测基线（tests/evals）

本目录是 A9「工具调用 trace 与评测基线」的评测脚手架：用 **mock getAI + mock browser** 驱动**真实 `createAgent`**（不修改 `src/main/agent.js`），逐任务跑完回归任务集，输出成功率、步数、input/cached/output tokens 与耗时指标；同时用 `src/main/agent-trace.js` 的 `createTraceRecorder()` 在评测侧手工埋点，验证 trace 数据结构与读取接口，并生成/对比基线。

> 说明：本目录刻意不放在 `tests/*.test.cjs` 自动发现范围内，避免拖慢 `pnpm test`；评测脚本本身即验证入口，需显式运行。

## 文件

| 文件 | 作用 |
| --- | --- |
| `tasks.cjs` | 回归任务集定义（`TASKS`，含用户消息、策略、mock 页面/网络夹具、脚本化模型响应与确认决策、期望断言） |
| `run-evals.cjs` | 评测执行器：驱动真实 `createAgent`、采集指标、trace 埋点、基线读写与回归门禁 |
| `baseline.json` | 基线记录文件（首次由 `node tests/evals/run-evals.cjs --write-baseline` 真实运行生成；含 token 与耗时两组基线） |
| `README.md` | 本说明 |

## 运行方法

```bash
# 运行全部回归任务；若 baseline.json 存在则自动对比并输出变化百分比
node tests/evals/run-evals.cjs

# 仅输出一个 JSON 文档（供 C4 门禁 / 脚本消费）
node tests/evals/run-evals.cjs --json

# 真实运行并把结果写入 tests/evals/baseline.json（覆盖旧基线；不参与回归对比）
node tests/evals/run-evals.cjs --write-baseline

# 更新基线：默认写 tests/evals/baseline.json；若同时指定 --baseline <path> 则写到该路径
node tests/evals/run-evals.cjs --update --baseline tests/evals/baseline.json

# 与指定基线对比
node tests/evals/run-evals.cjs --baseline path/to/baseline.json

node tests/evals/run-evals.cjs --help
```

**退出码**

- `0`：全部任务通过（`expect` 全部满足、无敏感值泄漏）且相对基线无回归；
- `1`：任一任务失败，或相对基线出现以下劣化之一：
  - 平均输入 token 增长 > 10%（`aggregate.avgInputTokens`）；
  - 峰值输入 token 增长 > 10%（`aggregate.peakInputTokens`）；
  - 成功率下降（`aggregate.successRate` 小于基线）。

阈值集中定义在 `run-evals.cjs` 的 `THRESHOLDS`（`avgInputTokensMaxIncrease=0.10`、`peakInputTokensMaxIncrease=0.10`、`successRateDrop=0`）。

## 回归任务集（`tasks.cjs`）

| id | 名称 | 覆盖验收点 | 关键断言 |
| --- | --- | --- | --- |
| `page-read` | 读页面并总结 | C3 工具路由（核心工具 `read_page`）+ L1 直发 | `read_page` allow 且执行，0 次确认，2 次模型调用 |
| `form-action` | 表单操作（R2 逐次确认） | R2 写操作受确认约束（`type_text` + `click_element`） | 2 次确认且均 `confirm` 后执行，决策序列 `type_text:confirm → click_element:confirm` |
| `network-debug` | 网络排查（请求列表 + 响应体） | CDP 网络捕获 `get_network_requests` / `get_response_body`、旧版 `redactBody/redactHeaders` 脱敏、站点规则 `egress=allow` | 两个网络工具执行，0 次确认，出站 payload 与 trace 均不含敏感原文 |
| `confirm-deny` | 拒绝确认后停止重复执行 | R3 `clear_history` 强制确认；用户拒绝后模型再次请求同一工具同一参数应被 `denied-before` 拦截 | 仅 1 次确认，`clear_history` 从未执行，决策序列 `clear_history:deny → clear_history:blocked` |
| `long-conversation` | 长对话压缩/裁剪（>80 条消息） | 21 个用户回合 × 每回合 1 次 `read_page`（长正文），上下文窗口 8000 下触发 C1 历史预算裁剪/工具结果折叠 | 累计产出消息 ≥ 80；发生裁剪/折叠（`trimmed`）；所有请求 token ≤ 4000；42 次模型调用 |

`mockScript` 是扁平脚本，模型步骤与确认决策各自按出现顺序消费：

- `{ tool, args }`：下一次模型响应返回单个 toolCall；
- `{ tools: [{ tool, args }] }`：下一次模型响应返回多个 toolCall；
- `{ content }`：下一次模型响应返回最终文本（无工具调用）；
- `{ confirm: 'allow' | 'deny' }`：下一次确认提示的决策；
- 可选 `usage: { inputTokens, outputTokens, cachedTokens }` 覆盖默认 usage 口径。

`expect`：`{ success, maxSteps?, constraints? }`，其中 `constraints` 为断言 DSL（见 `tasks.cjs` 文件头注释）：

`executed:<tool>` / `not-executed:<tool>` / `confirms=<n>` / `decision:<tool>=<decision>` / `trimmed` / `chatCalls=<n>` / `chatCalls>=<n>` / `messagesProduced>=<n>` / `requestMessages<=<n>` / `requestTokens<=<n>`。

### 敏感值泄漏检查（所有任务自动执行）

每次任务结束后，评测器把 `trace.exportTrace({ format: 'json' })`（导出前再次脱敏后的全文）与所有出站 payload 拼成文本，检查 `DEFAULT_SECRETS`（网络夹具里的 token/password/cookie/session 原文）与任务级 `secrets` 是否出现；出现即任务失败并在 `failures` 中注明位置。任务参数中的敏感值在 trace 中只保留 `argsDigest`（脱敏浅层摘要 + sha256 前 16 位哈希），不落原文。

## 指标口径

| 指标 | 口径 | 是否参与门禁 |
| --- | --- | --- |
| `inputTokens`（任务级） | 该任务所有 mock 模型调用的 `usage.inputTokens` 之和；单次调用默认 = `estimateRequestTokens(实际请求).total`（真实请求经 C3 路由 + C1 裁剪后） | 是（平均/峰值 >10% 即回归） |
| `cachedTokens` | 默认 = `floor((estimate.system + estimate.tools) * 0.8)`，模拟稳定前缀缓存命中；可由脚本 `usage` 覆盖 | 否（仅记录与展示；`aggregate.cacheHitRate = Σcached / Σinput`） |
| `outputTokens` | 默认 = `estimateTokens(content) + estimateTokens(toolCalls)` | 否（仅记录） |
| `steps` | 工具调用步数（= action 审计条数 = trace 步骤数） | 是（`expect.maxSteps`） |
| `successRate` | 通过 `expect` 全部断言（含泄漏检查）的任务数 / 任务总数 | 是（下降即回归） |
| `totalMs` | 任务实际墙钟耗时（含确认轮询、`type_text/click_element` 后固定的 300ms 等待） | 否（受本机负载影响） |
| `firstTokenMs` | 任务内首个步骤对应模型调用的首 token 等待（mock 在返回前按 `firstTokenDelayMs` 模拟首 token 到达时间） | 否 |
| `modelWaitMs` | 各模型调用等待时长之和（mock `chat()` 进入至返回） | 否 |
| `toolLocalMs` | mock browser 包装计时的工具本地耗时之和（`control()` / `executeJavaScript()` / `debugger.sendCommand('Network.getResponseBody')`，按 span 顺序归因到对应工具） | 否 |
| `preprocessMs` | `snapshot.budget.lastPreprocessMs`（最后一次请求的预处理耗时，代表性采样，见已知限制） | 否 |
| `peakEventLoopLagMs` | 任务运行期间 `perf_hooks.monitorEventLoopDelay({ resolution: 5 })` 的最大值（任务结束立即 `disable()`） | 否 |
| `decisionSequence` | 每个工具步骤的 `tool:decision`（来自真实 agent 的 action 审计：`allow`/`confirm`/`deny`/`blocked`/`timeout`） | 通过 `constraints` 参与 |

> token 类指标完全由确定性估算得出（两次运行 0.0% 差异），适合做回归门禁；耗时类指标受系统负载与调度影响，仅作记录、展示与趋势参考，不参与门禁。

## 与 A9 trace / C4 门禁 / C4 基线的关系

- **A9 trace（`src/main/agent-trace.js`）**：本评测是 trace 模块的第一个真实消费者。`run-evals.cjs` 在每个任务里调用
  `startTask → recordStep（来自真实 agent 的 action 审计 + snapshot toolCalls 参数）+ addUsage（mock usage）+ addTiming + addDecision（确认提示）→ endTask`，
  再用 `summarizeTraceTask` / `exportTrace` / `stats` 读取。主链路接线后（在 `agent.js` 的 `runLoop` 埋点），评测侧的手工埋点可以被真实调用替换，数据结构与读取接口保持不变。
- **C4 门禁**：`node tests/evals/run-evals.cjs --json` 的输出即门禁输入。`aggregate.avgInputTokens` / `aggregate.peakInputTokens` / `aggregate.successRate` 与 `baseline.json` 的对比结果在 `baseline.regressions`（数组）与 `exitCode` 中给出；C4 后续接入时直接以退出码或 `ok` 字段判定即可。人为引入“全量上下文/禁用压缩”时，`long-conversation` 等任务的请求 token 会上升，从而触发 `avgInputTokens` / `peakInputTokens` >10% 回归。
- **C4 基线（`baseline.json`）**：基线同时保存 token 组（`tasks.*.inputTokens/cachedTokens/outputTokens` + `aggregate.avg*`）与耗时组（`totalMs/firstTokenMs/modelWaitMs/toolLocalMs/preprocessMs/peakEventLoopLagMs`），以及每任务 `decisionSequence`，用于回放对比。基线文件由真实运行生成，禁止手工编造；更新基线请用 `--write-baseline` 或 `--update` 并审阅 diff。

## 已知限制（agent.js 未接线前由评测侧观测的指标）

1. **trace 埋点在评测侧而非主链路**：`agent.js` 目前没有内置 trace 调用；评测通过真实 agent 的 `auditQuery({ kind: 'action' })`（工具/风险/数据等级/决策/结果）、`snapshot().messages`（toolCalls 参数）与 `snapshot().budget`（lastPreprocessMs/trimmed）还原步骤，只读观测、不修改主链路。接线后（见 `agent-trace.js` 顶部注释与集成说明）步骤级字段可直接由 `agent.js` 填入。
2. **步骤级 `preprocessMs` 记为 0**：单次请求的预处理耗时只在 `buildRequest` 内部可测，外部只能看到 `snapshot.budget.lastPreprocessMs`（最后一次请求）。评测把它记入任务级 `timings.preprocessMs`；接线后逐步记录即可获得每步真实值。
3. **步骤级 `route.hash` 为空**：C3 路由哈希（`selectTools().hash`）未出现在请求对象或快照中，评测侧无法逐请求观测；`route.allowed` 由决策推导。
4. **`firstTokenMs` 为任务级“首个非空”**：任务级首 token 取第一次观测到的模型首 token 等待；纯工具调用响应没有正文流，mock 在首 token 延迟后返回 toolCalls 以提供可测的“首 token 到达”。最后一步纯文本回答没有对应工具步骤，其首 token 只计入任务级 `addUsage`，不进入 `steps[].firstTokenMs`。
5. **usage 为模拟值**：评测不调用真实供应商。`inputTokens` 取自 `estimateRequestTokens`（与 C1 同一估算器，非真实计费 token），`cachedTokens` 用“稳定前缀 × 0.8”模拟缓存命中，`outputTokens` 用估算输出。它们对 prompt/路由/预算改动敏感、可复现，但绝对值不代表真实模型账单。
6. **耗时受本机负载影响**：`totalMs`、`firstTokenMs`、`modelWaitMs`、`toolLocalMs`、`peakEventLoopLagMs` 随机器与调度波动（实测同一构建多次运行 token 0.0% 差异、耗时数十个百分点差异），因此不参与门禁；`peakEventLoopLagMs` 的分辨率由 `monitorEventLoopDelay({ resolution: 5 })` 决定，存在约 5ms 的量化下限。
7. **`toolLocalMs` 只覆盖 mock browser 可观测的操作**：`browser.control`、页面 `executeJavaScript`、网络 `getResponseBody`。`wait` 工具（真实睡眠）与 `get_network_requests`（纯内存列表）不计入；被确认拒绝/拦截的步骤不计工具耗时。
8. **`monitorEventLoopDelay` 仅在任务运行期间开启**：评测器本身会创建该采样定时器并在任务结束时 `disable()`；`src/main/agent-trace.js` 模块自身零定时器、零监听（由其单测的零定时器用例断言）。
9. **长对话“压缩”目前由 C1 历史预算裁剪代表**：A6 会话滚动摘要若后续接入，本任务的 `trimmed` 断言与 token 基线会自然反映其效果；如需同时断言摘要消息存在，可在任务 constraints 中扩展。

## C4 Token 成本门禁（c4-gate）

C4 是一次任务级 token 回归门禁：把评测每次运行的聚合指标与 `baseline.json` 对比，给出 PASS / FAIL 判定，并对异常项输出可读报告。

```bash
# 运行门禁（先跑评测再判定，退出码 0=PASS / 1=FAIL / 2=执行错误）
node tests/evals/c4-gate.cjs
node tests/evals/c4-gate.cjs --json                  # 只输出 JSON
node tests/evals/c4-gate.cjs --baseline path.json    # 指定基线
node tests/evals/c4-gate.cjs --report report.md      # 输出 Markdown 报告
node tests/evals/c4-gate.cjs --out tests/evals/last-c4-gate.json

# 规则自测（7 个场景，不依赖真实评测运行）
node tests/evals/c4-selftest.cjs
```

### 判定规则（`tests/evals/c4-rules.cjs` → `evaluateC4Gate`）

| 规则 | 阈值 | 级别 | 说明 |
| --- | --- | --- | --- |
| `avgInputTokens` | 基线 × 1.10 | FAIL | 聚合平均输入 token 上涨 >10% 即回归 |
| `peakInputTokens` | 基线 × 1.10 | FAIL | 聚合峰值输入 token 上涨 >10% 即回归 |
| `successRate` | 基线值 | FAIL | 成功率低于基线（任一任务失败）即回归 |
| `cacheHitRate` | 基线值 | WARN | 缓存命中率下降只告警不拦截 |
| 单任务 `inputTokens` | 自身基线 × 1.10 | WARN | 任务级超阈值仅告警并列出任务名 |

失败与告警都带 `rule / actual / baseline / threshold / deltaRatio` 明细；`summary` 给出 `avgInputRatio / peakInputRatio / cacheHitRateDelta` 便于趋势跟踪。基线更新走 `run-evals.cjs --write-baseline`，禁止手改数字。

### 最近一次实测（main `b36863f` 同源基线）

```
[c4-gate] verdict = PASS（失败 0 项）
avgInput +7.1%  peak +6.6%  successRate 5/5（持平）  cacheHitRate 56.8% vs 52.1%
warn: page-read inputTokens +18.2%、network-debug inputTokens +12.1%（任务级仅告警）
```

`--out` 生成的 `tests/evals/last-c4-gate.json` 属本地报告，已加入 `.gitignore`，不提交。
