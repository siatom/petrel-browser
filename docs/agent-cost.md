# Agent Token 成本说明与实测报告

本文档对应任务书 A10「性能与 token 报告」中的 token 部分，与 `docs/agent-performance.md`（性能门禁 P4）配套：性能看 `tests/perf`，成本看 `tests/evals` + C4 门禁。

- Token 契约常量：`src/shared/agent-budget.js`（`TOKEN_BUDGET` / `TOKEN_BUDGET_BOUNDS`）
- 预算执行：`src/main/agent-budget.js`（`estimateRequestTokens` / `planBudget` / `trimToBudget` / `createTaskBudget`）
- 请求构建与路由：`src/main/agent.js`（`buildRequest`）、`src/main/agent-tool-router.js`（`selectTools`）
- 结果外置：`src/main/agent-artifacts.js`、`src/shared/agent-tool-meta.js`（`get_tool_output`）
- 缓存与用量归一：`src/main/ai.js`（`cachedTokens` / `systemCachePrefix`）
- 会话压缩：`src/main/agent-compact.js`、`src/main/agent-store.js`（`sanitizeStoredSummary`）
- 评测与门禁：`tests/evals/{tasks,run-evals,baseline.json,c4-rules,c4-gate,c4-selftest}`

## 1. 估算口径

`estimateRequestTokens(request)` 按字符类别近似（CJK 1 字符 ≈ 1 token，拉丁/其他 4 字符 ≈ 1 token，`calibration = 1.0`，目标偏差 ≤15%），输出分段明细：

| 分段 | 含义 | 预算上限（标准模式） |
| --- | --- | --- |
| `system` / `skills` | 系统提示 + 注入技能（最多 3 个、每个 ≤1500 字符） | `segments.systemSkills = 2500` |
| `tools` | 本次请求下发的工具 schema | `segments.toolSchemas = 3000` |
| `autoContext` | 当前页快照摘要 + 标签页摘要（A3） | `segments.autoContext = 1200` |
| `toolResult` | 单次工具结果进入模型的正文 | `segments.toolResult = 800` |
| `history` | 历史消息（含摘要与折叠行） | `history.maxWindowRatio = 0.3` × 上下文窗口 |
| 合计 | 单次请求 | `request.maxWindowRatio = 0.5` × 上下文窗口 |

图像块（A5 截图）按固定估值计（`agent-budget.js` 中图像块固定 1024 tokens），不按 base64 字符数线性放大，也不随每步自动附图。

## 2. 单次请求成本控制

1. **工具路由（C3）**：`selectTools` 按意图 + 最近使用工具（`recentTools`，最多 10 个）+ 只读/风险过滤，最多下发 `toolRouting.maxTools = 15` 个工具 schema，避免 38 个工具全量进入请求。
2. **结果外置（C2）**：单个工具结果超过 `segments.toolResult = 800` tokens 时，`externalizeToolResult` 把全文写入 artifact 存储（会话级 ≤20 条 / ≤2MB），消息里只保留外置 JSON（`{ artifact, tool, totalChars, tokens, preview, hint }`，`hint` 提示"完整结果已外置为 artifact <id>，调用 `get_tool_output` 分段读取"）；模型需要细节时调用 `get_tool_output`（`id` + 可选 `offset` / `max_length`）。
3. **裁剪（T5）**：超出 `request` 预算时 `trimToBudget` 按保留优先级裁剪：`system-core → latest-user → recent-tool-results → conversation-summary → older-history`。
4. **前缀稳定（C3 缓存）**：`buildRequest` 把稳定前缀（核心提示 + 技能段）与动态段（autoContext / 当前页面）分离，并输出 `systemCachePrefix`。Anthropic 协议下匹配成功才把 `system` 拆成带 `cache_control: { type: 'ephemeral' }` 的稳定块 + 动态块，匹配失败退回单块；OpenAI / Gemini 的 `usage.cached_tokens` 与 Anthropic 的 `cache_read_input_tokens` 统一归一为 `cachedTokens`，并计算 `cacheHitRate = cachedTokens / inputTokens`。

## 3. 任务累计预算与状态

- 默认单任务上限 `task.defaultMaxInputTokens = 300000`，80%（`warnRatio`）写入告警并审计，100%（`pauseRatio`）停止本次运行（`C4-lite` 门禁）。
- S13 权限中心可配置 `budgets.taskMaxInputTokens`（`TOKEN_BUDGET_BOUNDS.maxTaskInputTokens` 允许 10000–5000000），改动经 `agent:manage` 的 `policy-set-budgets` 落盘并即时重建任务预算。
- 快照暴露：`snapshot().budget`（分段估算、裁剪次数、lastPreprocessMs）与 `snapshot().usage`（含 `cachedInputTokens` / `cacheHitRate`）。

## 4. 会话压缩（A6）与成本关系

- `shouldCompact`：历史 token 超过历史预算的 0.9 阈值时触发；`compactMessages` 保留最近 2 轮完整消息，更早轮次替换为结构化摘要（用户目标 / 已完成动作 / 关键事实 / 未决问题 / 约束）。
- 摘要本身是一次模型调用，受单次运行最多 2 次、20s 超时（`compactTimeoutMs` 可注入）、本地脱敏 → `beforeSend` 闸门 → 输出再脱敏约束；失败或超预算回退 `fallbackTrim` 并附提示。
- 摘要写入 `conv.summary` 持久化（`agent-store.js` 白名单校验，旧会话兼容），请求侧以 `role: 'summary'` 消息注入，不参与角色交替校验。

## 5. C4 Token 成本门禁

入口：`node tests/evals/c4-gate.cjs`（先跑评测，再判定；退出码 0=PASS / 1=FAIL / 2=执行错误），规则实现：`tests/evals/c4-rules.cjs` 的 `evaluateC4Gate(current, baseline, options)`。

| 规则 | 阈值 | 级别 |
| --- | --- | --- |
| `avgInputTokens` | 基线 × 1.10 | FAIL |
| `peakInputTokens` | 基线 × 1.10 | FAIL |
| `successRate` | 不得低于基线 | FAIL |
| `cacheHitRate` | 低于基线仅告警 | WARN |
| 单任务 `inputTokens` | 自身基线 × 1.10 | WARN |

基线由 `tests/evals/run-evals.cjs --write-baseline` 生成（禁止手改数字），规则自测 `node tests/evals/c4-selftest.cjs`（7 个场景，含"全量上下文/禁用压缩触发失败"、"阈值边界 +9.9% pass / +10.1% fail"、"CLI 退出码"）。`tests/evals/last-c4-gate.json` 为本地报告，已加入 `.gitignore`。

## 6. 最近一次实测（main `9898f3f`，29 个测试文件全绿）

`node tests/evals/run-evals.cjs` → 5/5 任务通过；`node tests/evals/c4-gate.cjs` → **verdict = PASS（失败 0 项）**。

| 指标 | 实测 | 基线 | 变化 | 判定 |
| --- | --- | --- | --- | --- |
| 平均输入 token（任务级） | 34172.8 | 31911.6 | +7.1% | PASS |
| 峰值输入 token（任务级） | 141252 | 132468 | +6.6% | PASS |
| 成功率 | 5/5 (1.0) | 5/5 (1.0) | 持平 | PASS |
| 缓存命中率 | 56.8% | 52.1% | +4.7pp | PASS |

逐任务（任务级 >10% 仅告警）：

| 任务 | inputTokens | 基线 | 变化 | cachedTokens | 命中率 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| page-read | 4567 | 3863 | +18.2% | 3534 | 77.4% | WARN |
| form-action | 8106 | 7725 | +4.9% | 6150 | 75.9% | PASS |
| network-debug | 9807 | 8751 | +12.1% | 7500 | 76.5% | WARN |
| confirm-deny | 7132 | 6751 | +5.6% | 5610 | 78.7% | PASS |
| long-conversation | 141252 | 132468 | +6.6% | 74214 | 52.5% | PASS |

说明：
- token 类数字由确定性估算得出（同一构建两次运行 0.0% 差异），可作回归门禁；耗时类指标（`totalMs`/`firstTokenMs`/`modelWaitMs`/`toolLocalMs`/`preprocessMs`/`peakEventLoopLagMs`）只记录不参与门禁，口径见 `tests/evals/README.md`。
- 当前两个 WARN 来自 C3 路由/前缀稳定改造后任务级请求结构变化（非全量上下文、非禁用压缩）；均值与峰值仍在门禁阈值内。
- 评测不调用真实供应商：`inputTokens` 取自与 C1 同一估算器，`cachedTokens` 为"稳定前缀 × 0.8"模拟，`outputTokens` 由 `estimateTokens` 估算；对 prompt/路由/预算改动敏感，绝对值不代表真实账单。

## 7. 已知限制与后续

1. **A9 trace 埋点接线后口径不变**：当前评测侧用真实 agent 的 action 审计 + `snapshot()` 还原步骤并写入 trace；`agent.js` 内部接线后，步骤级字段（`preprocessMs`、`route.hash`）可直接由主链路填入，门禁公式不变。
2. **摘要调用不计入 `conv.usage` / `taskBudget`**：A6 摘要是一次独立的低预算调用，当前仅在 `snapshot.compaction` 中计数；若后续纳入任务预算，需同步刷新 `baseline.json`。
3. **A11 记忆召回注入**：接入后每次请求最多注入 2 条、≤120 tokens 的记忆（L2 走 `beforeSend` 闸门），会小幅影响 `avgInputTokens`，届时用 `--write-baseline` 刷新基线并审阅 diff。
4. **耗时指标受本机负载影响**：本报告不把耗时数字作为验收依据，性能以 `tests/perf/gate.cjs`（P4）为准。

## 8. 复现命令

```bash
pnpm test                                  # 全量单测（自动发现 tests/*.test.cjs）
node tests/evals/run-evals.cjs             # 5 个回归任务（token/耗时/trace 明细）
node tests/evals/run-evals.cjs --json      # JSON 输出（门禁输入）
node tests/evals/c4-gate.cjs               # C4 token 门禁（PASS/FAIL）
node tests/evals/c4-selftest.cjs           # 门禁规则自测（7 场景）
node tests/perf/gate.cjs                   # P4 性能门禁
```
