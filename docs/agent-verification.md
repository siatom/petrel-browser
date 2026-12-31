# Agent 改造验收与回归报告

本报告汇总 `agent-todo.md` 交付物的验证证据：功能单测、类型检查、构建、Electron 测试、性能门禁（P4）、Token 门禁（C4）、评测基线（A9）与端到端冒烟。性能细项见 `docs/agent-performance.md`，Token 细项见 `docs/agent-cost.md`。

> 最近一次全量刷新：**main `c6c9fb0`**（`wt-core` 核心接线合入后，全部开发波次已并入 main）。每次改动后按第 2 节命令重跑并更新本表（也可一键执行 `node scripts/verify-agent.mjs --with-e2e`）。

## 1. 验收矩阵（main `c6c9fb0`）

一键执行：`node scripts/verify-agent.mjs --with-e2e` → 结论：**全部通过**（11 项）。

| # | 检查项 | 命令 | 结果 | 关键证据 |
| --- | --- | --- | --- | --- |
| 1 | 全量单测 | `pnpm test` | **通过** | `36/36 个测试文件通过，用时 11703ms`（另有 `tests/login-autofill.test.cjs` 单独在 Electron 中运行） |
| 2 | 类型检查 | `pnpm typecheck` | **通过** | `vue-tsc --noEmit` 无输出（退出码 0） |
| 3 | 渲染层构建 | `pnpm build` | **通过** | `✓ built in 1.62s`，产出 `dist/renderer/**` |
| 4 | Electron 登录填充 | `env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron tests/login-autofill.test.cjs` | **通过** | `13/13 项测试通过`（含"任何模型请求与工具结果都不包含密码明文"） |
| 5 | P4 性能门禁 | `node tests/perf/gate.cjs` | **PASS** | `verdict = PASS（pass 12 / fail 0 / skip 15，共 27 项）` |
| 6 | P4 门禁自测 | `node tests/perf/gate-selftest.cjs` | **通过** | `[selftest] 全部通过（9 个场景）` |
| 7 | A9 回归评测 | `node tests/evals/run-evals.cjs` | **通过** | 5/5 任务通过，`基线回归：无`，退出码 0 |
| 8 | C4 Token 门禁 | `node tests/evals/c4-gate.cjs` | **PASS** | `verdict = PASS（失败 0 项）`，avgInput 34295.8（+7.5%）、peak 141252（+6.6%）、成功率 5/5、命中率 56.9% |
| 9 | C4 门禁自测 | `node tests/evals/c4-selftest.cjs` | **通过** | `[c4-selftest] 全部通过（7/7 个场景）` |
| 10 | S14 安全矩阵 | `node tests/security-matrix.test.cjs` | **通过** | `tests 24 / pass 24 / fail 0`（出站零泄漏、L2 外发确认、策略优先级、拒绝即止、占位符一致性、设置生效、审计完整性 7 组） |
| 11 | S14 Electron E2E | `pnpm test:e2e`（或 `node tests/e2e/run-e2e.cjs`，需先 `pnpm build`） | **通过** | `10/10 项测试通过，总耗时 1.8s`（真实 Electron + 真实 dist + 真实 preload：确认条 R2/R3、L2 外发预览脱敏版/原样发送、权限中心（设置 AI 分类四页签：模型 / 智能体 / 隐私与权限 / 审计日志，任务 Token 预算与性能开关在智能体页签，移除翻译设置卡片）/严格模式/关闭表单值类别/恢复默认（二次确认）、`petrel://ai` 同款四页签与元素 ID 去重、设置页右上角「恢复默认」图标按钮位于关闭按钮左侧并按分类恢复/无默认项禁用） |

### 1.1 P4 性能门禁关键指标（main `c6c9fb0` 实测）

| 指标 | 实测 | 基线 | 阈值/上限 | 状态 |
| --- | --- | --- | --- | --- |
| `startup.agentModuleColdLoadMs` | 7.707ms | 14.471ms | 17.006ms（绝对上限 30ms） | PASS |
| `startup.aiModuleColdLoadMs` | 4.675ms | 12.997ms | 14.297ms（绝对上限 30ms） | PASS |
| `startup.agentModuleRssDeltaMB` | 1.277MB | 3.406MB | 3.747MB（绝对上限 15MB） | PASS |
| `startup.aiModuleRssDeltaMB` | 1.223MB | 3.441MB | 3.785MB | PASS |
| `idle.agentTimers` | 0 | — | ≤0 个 | PASS |
| `idle.agentListeners` | 0 | — | ≤0 个 | PASS |
| `idle.cpuPercent` | 0% | 0 | ≤2% | PASS |
| `idle.rssMB` | 49.539MB | 55.488MB | 61.037MB | PASS |
| `idle.eventLoopDelayP95Ms` | 16.114ms | 16.056ms | 17.662ms（绝对上限 20ms） | PASS |
| `preprocess.planBudgetTrimP95Ms` | 0.726ms | — | ≤30ms | PASS |
| `pageScript.snapshotScriptP95Ms` | 0.294ms | — | ≤50ms | PASS |

说明：`--electron` 场景（`electron.startupToReadyMs` 等）在默认 Node 侧门禁中为 skip，可按 `docs/agent-performance.md` 用 `--electron --allow-missing-electron` 纳入采集。

### 1.2 C4 Token 门禁逐任务（main `c6c9fb0`）

| 任务 | inputTokens | 基线 | 变化 | cachedTokens | 命中率 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| page-read | 4567 | 3863 | +18.2% | 3534 | 77.4% | WARN（仅报告） |
| form-action | 8106 | 7725 | +4.9% | 6150 | 75.9% | PASS |
| network-debug | 10422 | 8751 | +19.1% | 7992 | 76.7% | WARN（仅报告） |
| confirm-deny | 7132 | 6751 | +5.6% | 5610 | 78.7% | PASS |
| long-conversation | 141252 | 132468 | +6.6% | 74214 | 52.5% | PASS |

说明：`wt-core` 起工具总数 38→44（新增 `get_console_logs`/`get_storage_summary`/`list_downloads`/`save_memory`/`list_memories`/`delete_memory`），系统提示与工具路由略有增量，平均输入 token 相对基线 +7.5%，仍在 C4 的 +10% 失败阈值内；`page-read` 与 `network-debug` 两个任务超过 +10% 仅记为警告（按 C4 规则任务级超限不判失败），后续若继续增长可收紧工具 schema 或路由关键词。

## 2. 刷新流程（每次改动后）

一键执行（推荐）：

```bash
node scripts/verify-agent.mjs --with-e2e     # 全量验收（11 项），等价于依次执行下方命令
```

分步执行：

```bash
pnpm test                                   # 1) 全量单测（自动发现 tests/*.test.cjs，含 security-matrix）
pnpm typecheck && pnpm build                # 2) 类型检查 + 构建（E2E 依赖 dist）
env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron tests/login-autofill.test.cjs
node tests/perf/gate.cjs                    # 3) P4 性能门禁（要求 verdict = PASS）
node tests/perf/gate-selftest.cjs
node tests/evals/run-evals.cjs              # 4) A9 评测（要求结论：通过，退出码 0）
node tests/evals/c4-gate.cjs                # 5) C4 Token 门禁（要求 verdict = PASS）
node tests/evals/c4-selftest.cjs
pnpm test:security                          # 6) S14 安全矩阵（24 项）
pnpm test:e2e                               # 7) S14 Electron E2E（9 项，需真实桌面会话）
# 其它可用脚本：pnpm test:perf / pnpm test:evals / pnpm test:c4 / pnpm test:verify（--with-e2e 用 node 直接传参）
```

判定口径：
- 门禁类（3/4/5）以退出码与 `verdict` 为准；文档类改动不得使门禁退化。
- 任何 `test`/`typecheck`/`build`/Electron/E2E 测试失败都必须先修复，不允许以"本地环境差异"跳过。
- 基线更新只允许通过 `node tests/evals/run-evals.cjs --write-baseline` 与 `docs/agent-performance.md` 规定的基线流程，禁止手改 `baseline.json`。

## 3. 交付物对照（agent-todo.md）

| 线 | 任务 | 状态 | 位置 |
| --- | --- | --- | --- |
| S | S1–S12 安全基座（分级/脱敏/元数据/策略/闸门/确认/审计/出站） | 已完成 | `src/shared/agent-*.js`、`src/main/agent*.js`、`AgentSidebar.vue` |
| S | S13 权限中心（含运行模式分组；设置「AI」分类与 `petrel://ai` 共用 `AISettingsTabs.vue` 四页签：模型 / 智能体（分组展示：模型与位置、运行限制、任务 Token 预算、性能与降级）/ 隐私与权限（策略模式、运行模式、敏感数据类别、站点规则 4 张卡片，「恢复默认」改由设置页右上角图标按钮触发）/ 审计日志，已移除翻译设置卡片；设置页统一称「智能体」，不再出现「海燕 Agent」） | 已完成 | `AgentSecuritySettings.vue`、`AISettings.vue`、`AIAgentSettings.vue`、`AgentAuditLog.vue`、`AISettingsTabs.vue`、`agent-policy-actions.js`、`tests/agent-security-settings.test.cjs`、`tests/agent-runtime-mode-action.test.cjs` |
| S | S14 安全矩阵 + Electron E2E + 文档 | 已完成 | `tests/security-matrix.test.cjs`、`tests/e2e/run-e2e.cjs`、`tests/e2e/README.md`、`README.md` |
| A | A1 事件总线 / A2 快照 / A3 上下文装配 | 已完成 | `context/events.js`、`page-snapshot.js`、`agent-context-assembly.js` |
| A | A4 常驻数据源（控制台/存储/网络/标签/下载） | 已完成 | `context/providers/*`、`agent-host.js`、`index.js`、`preload/shell.js`、`agent.js`（`get_console_logs`/`get_storage_summary`/`list_downloads`）、`tests/agent-host-wiring.test.cjs`、`tests/agent-core-wiring.test.cjs` |
| A | A5 截图与多模态 | 已完成 | `agent-screenshot.js`、`ai.js`、`tests/screenshot.test.cjs` |
| A | A6 会话压缩与摘要 | 已完成 | `agent-compact.js`、`agent-store.js`、`tests/agent-compact.test.cjs` |
| A | A7 一等公民入口 | 已完成 | `selection-popup.js`、`agent-entries.js`、`SelectionPopup.vue`、`preload/selection-watch.js`、`index.js`（划词浮条 / 右键 4 项 / 地址栏 `?` `ai ` 命令）、`AgentSidebar.vue`（上下文 chips）、`tests/selection-popup.test.cjs`、`tests/agent-entries.test.cjs` |
| A | A8 运行模式（只读/标准/代理） | 已完成 | `shared/agent-policy.js`（`RUNTIME_MODE_CAPS`）、`agent.js`（`setRuntimeMode` + 按 caps 裁剪工具/预算/截图/记忆召回）、`agent-settings.js`（`runtimeMode` 持久化）、`agent-policy-actions.js`（`set-runtime-mode`）、`AgentSidebar.vue`、`AgentSecuritySettings.vue` |
| A | A9 trace 与评测基线 | 已完成 | `agent-trace.js`、`agent.js`（任务/决策埋点、`traceTasks`/`traceTask`/`traceExport`/`traceStats`/`traceClear`、`snapshot().trace`）、`tests/evals/*` |
| A | A10 收口（E2E/报告/脚本/README） | 已完成 | `tests/e2e/*`、`docs/agent-cost.md`、`docs/agent-verification.md`、`scripts/verify-agent.mjs`、`README.md` |
| A | A11 长期记忆 | 已完成 | `agent-memory.js`、`agent.js`（`save_memory`/`list_memories`/`delete_memory`、无痕拒绝、`recallMemorySection` 预算内召回）、`index.js`（`memoryFile`/`createMemoryEncryption`）、`tests/agent-memory.test.cjs`、`tests/agent-core-wiring.test.cjs` |
| C | C1 预算管理器 / C2 结果外置 / C3 路由与缓存 | 已完成 | `agent-budget.js`、`agent-artifacts.js`、`agent-tool-router.js`、`ai.js` |
| C | C4 Token 门禁与展示 | 已完成 | `tests/evals/c4-*.cjs`、`AgentSidebar.vue`（成本/预算条与超预算继续/停止）、`agent.js`（`continueTask`）、`agent-budget.js`（`createTaskBudget().extend`） |
| P | P1 基线 / P2 零空闲 / P3 热路径 | 已完成（门禁 PASS） | `tests/perf/*`、`agent-tools.js`、`agent-preprocess-cache.js`、`docs/agent-performance.md` |
| P | P4 门禁与降级监控 | 已完成（门禁 PASS） | `context/runtime-mode.js`、`agent-host.js`、`index.js`（`powerMonitor`/lag 采样/`syncCollectors`/`degrade` 状态合并）、`AgentSidebar.vue`（降级标识） |

## 4. 波次合并记录

所有开发分支已合入 main 并清理 worktree/分支（主目录始终留在 `main`）：

| 波次 | 内容 | 合入提交 |
| --- | --- | --- |
| wt-p3-hotpath | P2/P3 热路径与模块懒加载、零空闲收口 | `603b32c` |
| wt-a7 | A7 划词浮条与入口模块层 | `d4d357e` |
| wt-host | 宿主接线：A4 provider / P4 降级 / A7 入口 / 记忆加密 | `972da9d` |
| wt-ui | 渲染层：模式切换 / 降级徽标 / 成本预算 / 上下文 chips / 设置页运行模式 | `4850b14` |
| wt-e2e + wt-fix-e2e | S14 安全矩阵与 Electron E2E，及其运行模式分组适配 | `d56d127`、`5e1332f` |
| wt-docs3 | 验收报告与验收脚本入口 | `7484708` |
| wt-core | 核心接线：A9 trace / A11 记忆 / A4 工具 / A8 动态运行模式 / C4 继续任务 / `dispose()` | `c6c9fb0` |

合并后修正：解决 `wt-core` 与 UI 波次的 i18n 键冲突（取并集，中英各 1321 个键），并顺带修复英文 `agent.entry.selectionBlock` 误写为 `/n` 的换行转义（应还原为 `\n`）。
