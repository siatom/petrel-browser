# Agent 改造验收与回归报告

本报告汇总 `agent-todo.md` 交付物的验证证据：功能单测、类型检查、构建、Electron 测试、性能门禁（P4）、Token 门禁（C4）、评测基线（A9）与端到端冒烟。性能细项见 `docs/agent-performance.md`，Token 细项见 `docs/agent-cost.md`。

> 最近一次全量刷新：**main `603b32c`**（P2/P3 热路径合入后）。每次合入后应按第 2 节命令重跑并更新本表。

## 1. 验收矩阵（main `603b32c`）

| # | 检查项 | 命令 | 结果 | 关键证据 |
| --- | --- | --- | --- | --- |
| 1 | 全量单测 | `pnpm test` | **通过** | `33/33 个测试文件通过，用时 11718ms` |
| 2 | 类型检查 | `pnpm typecheck` | **通过** | `vue-tsc --noEmit` 无输出（退出码 0） |
| 3 | 渲染层构建 | `pnpm build` | **通过** | `✓ built in 2.07s`，产出 `dist/renderer/**` |
| 4 | Electron 登录填充 | `env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron tests/login-autofill.test.cjs` | **通过** | `13/13 项测试通过`（含"任何模型请求与工具结果都不包含密码明文"） |
| 5 | P4 性能门禁 | `node tests/perf/gate.cjs` | **PASS** | `verdict = PASS（pass 12 / fail 0 / skip 15，共 27 项）` |
| 6 | P4 门禁自测 | `node tests/perf/gate-selftest.cjs` | **通过** | 9 场景全过 |
| 7 | A9 回归评测 | `node tests/evals/run-evals.cjs` | **通过** | 5/5 任务通过，`基线回归：无`，退出码 0 |
| 8 | C4 Token 门禁 | `node tests/evals/c4-gate.cjs` | **PASS** | `verdict = PASS（失败 0 项）`，avgInput +7.1%、peak +6.6%、成功率持平 |
| 9 | C4 门禁自测 | `node tests/evals/c4-selftest.cjs` | **通过** | 7/7 场景（含"全量上下文/禁用压缩触发失败"、阈值边界、CLI 退出码） |

### 1.1 P4 性能门禁关键指标（main `603b32c` 实测）

| 指标 | 实测 | 基线 | 阈值/上限 | 状态 |
| --- | --- | --- | --- | --- |
| `startup.agentModuleColdLoadMs` | 8.027ms | 14.471ms | 17.006ms（绝对上限 30ms） | PASS |
| `startup.aiModuleColdLoadMs` | 8.247ms | 12.997ms | 14.297ms（绝对上限 30ms） | PASS |
| `startup.agentModuleRssDeltaMB` | 1.246MB | 3.406MB | 3.747MB（绝对上限 15MB） | PASS |
| `startup.aiModuleRssDeltaMB` | 1.223MB | 3.441MB | 3.785MB | PASS |
| `idle.agentTimers` | 0 | — | ≤0 个 | PASS |
| `idle.agentListeners` | 0 | — | ≤0 个 | PASS |
| `idle.cpuPercent` | 0% | 0 | 绝对上限 | PASS |
| `idle.rssMB` | 49.289MB | 55.488MB | — | PASS |
| `preprocess.planBudgetTrimP95Ms` | 0.75ms | — | ≤30ms | PASS |
| `pageScript.snapshotScriptP95Ms` | 0.392ms | — | ≤50ms | PASS |

说明：`--electron` 场景（`electron.startupToReadyMs` 等）在默认 Node 侧门禁中为 skip，可按 `docs/agent-performance.md` 用 `--electron --allow-missing-electron` 纳入采集。

### 1.2 C4 Token 门禁逐任务（main `603b32c`）

| 任务 | inputTokens | 基线 | 变化 | cachedTokens | 命中率 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| page-read | 4567 | 3863 | +18.2% | 3534 | 77.4% | WARN（仅报告） |
| form-action | 8106 | 7725 | +4.9% | 6150 | 76.0% | PASS |
| network-debug | 9807 | 8751 | +12.1% | 7500 | 76.5% | WARN（仅报告） |
| confirm-deny | 7132 | 6751 | +5.6% | 5610 | 78.7% | PASS |
| long-conversation | 141252 | 132468 | +6.6% | 74214 | 52.5% | PASS |

## 2. 刷新流程（每次合入后）

```bash
pnpm test                                   # 1) 全量单测（自动发现 tests/*.test.cjs）
pnpm typecheck && pnpm build                # 2) 类型检查 + 构建
env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron tests/login-autofill.test.cjs
node tests/perf/gate.cjs                    # 3) P4 性能门禁（要求 verdict = PASS）
node tests/perf/gate-selftest.cjs
node tests/evals/run-evals.cjs              # 4) A9 评测（要求结论：通过，退出码 0）
node tests/evals/c4-gate.cjs                # 5) C4 Token 门禁（要求 verdict = PASS）
node tests/evals/c4-selftest.cjs
pnpm test:e2e 2>/dev/null || node tests/e2e/run-e2e.cjs   # 6) Electron E2E（S14/A10，合入后可用）
```

判定口径：
- 门禁类（3/4/5/6）以退出码与 `verdict` 为准；文档类改动不得使门禁退化。
- 任何 `test`/`typecheck`/`build`/Electron 测试失败都必须先修复，不允许以"本地环境差异"跳过。
- 基线更新只允许通过 `node tests/evals/run-evals.cjs --write-baseline` 与 `docs/agent-performance.md` 规定的基线流程，禁止手改 `baseline.json`。

## 3. 交付物对照（agent-todo.md）

| 线 | 任务 | 状态 | 位置 |
| --- | --- | --- | --- |
| S | S1–S12 安全基座（分级/脱敏/元数据/策略/闸门/确认/审计/出站） | 已完成（阶段 1–3 合入） | `src/shared/agent-*.js`、`src/main/agent*.js`、`AgentSidebar.vue` |
| S | S13 权限中心 | 已完成 | `AgentSecuritySettings.vue`、`agent-policy-actions.js`、`tests/agent-security-settings.test.cjs` |
| S | S14 安全矩阵 + E2E + 文档 | 本轮交付（见第 4 节） | `tests/security-matrix.test.cjs`、`tests/e2e/`、`README.md` |
| A | A1 事件总线 / A2 快照 / A3 上下文装配 | 已完成 | `context/events.js`、`page-snapshot.js`、`agent-context-assembly.js` |
| A | A4 常驻数据源（控制台/存储/网络/标签/下载） | 模块 + 宿主/工具接线（本轮） | `context/providers/*`、`index.js`、`agent-tools.js` |
| A | A5 截图与多模态 | 已完成 | `agent-screenshot.js`、`ai.js`、`tests/screenshot.test.cjs` |
| A | A6 会话压缩与摘要 | 已完成 | `agent-compact.js`、`agent-store.js`、`tests/agent-compact.test.cjs` |
| A | A7 一等公民入口 | 模块层已合入；接线本轮 | `selection-popup.js`、`agent-entries.js`、`SelectionPopup.vue`、`index.js`、`AgentSidebar.vue` |
| A | A8 运行模式（只读/标准/代理） | 能力矩阵 + 动作已合入；动态裁剪与 UI 本轮 | `shared/agent-policy.js`、`agent.js`、`AgentSidebar.vue`、`AgentSecuritySettings.vue` |
| A | A9 trace 与评测基线 | 模块 + 评测已合入；主链路埋点本轮 | `agent-trace.js`、`tests/evals/*`、`agent.js` |
| A | A10 收口（E2E/报告/README） | 本轮 | `README.md`、`docs/agent-cost.md`、本文件 |
| A | A11 长期记忆 | 模块已合入；工具与召回本轮 | `agent-memory.js`、`agent.js`、`index.js` |
| C | C1 预算管理器 / C2 结果外置 / C3 路由与缓存 | 已完成 | `agent-budget.js`、`agent-artifacts.js`、`agent-tool-router.js`、`ai.js` |
| C | C4 Token 门禁与展示 | 门禁已合入（`9898f3f`）；侧栏展示与超预算继续/停止本轮 | `tests/evals/c4-*.cjs`、`AgentSidebar.vue`、`agent.js` |
| P | P1 基线 / P2 零空闲 / P3 热路径 | 已完成（`603b32c` 门禁 PASS） | `tests/perf/*`、`agent-tools.js`、`agent-preprocess-cache.js`、`docs/agent-performance.md` |
| P | P4 门禁与降级监控 | 门禁已 PASS；降级控制接线本轮 | `context/runtime-mode.js`、`index.js`、`AgentSidebar.vue` |

## 4. 待合入波次（本轮接线完成后刷新）

以下工作正在独立 worktree 开发，合入后需重跑第 2 节全部命令并更新第 1、3 节：

1. `wt-core`：`agent.js` 核心接线（A9 trace 埋点/查询、A11 记忆工具与召回、A4 三类 provider 工具、A8 动态运行模式、C4 `continueTask`、`dispose`）。
2. `wt-host`：`index.js` 宿主接线（provider 注册表与事件上游、降级控制器与 `powerMonitor`/lag 采样、记忆 safeStorage 加密、划词浮条 + 右键 AI 菜单 + 地址栏 `?`/`ai ` 命令、`trace-*`/`task-continue` 管理动作）。
3. `wt-ui`：渲染层（运行模式切换、降级徽标、成本与预算展示、超预算继续/停止、上下文 chips、设置页运行模式分组）。
4. `wt-e2e`：`tests/security-matrix.test.cjs`（24 项，已 24/24 通过）、`tests/e2e/run-e2e.cjs`、`package.json` `test:e2e`、README 更新。
