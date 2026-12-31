# ADR：A1 上下文事件总线与 Provider 契约

- 状态：已接受
- 适用范围：`src/main/context/events.js`、`src/main/context/providers/index.js`、`src/main/index.js`（仅生命周期发布点）、`tests/agent-context-events.test.cjs`
- 关联契约：`src/shared/agent-perf-budget.js`（`memory.eventRingMaxEntries=2000`、`memory.eventRingMaxBytes=5MB`、`throttle.eventBatchMs=250`）、`docs/agent-adr.md`（D1 数据分级 D7 性能预算）、`agent-todo.md` §2.6 PF1/PF3、§4 A1/A4/P2

## 背景

A 线后续任务（A2 页面快照、A3 上下文装配、A4 常驻数据源、A6/A11）都需要同一条浏览器生命周期事件流与统一的采集 Provider 抽象；同时 P 线硬约束要求“空闲零开销”（PF1）与“高频事件只入队 + 合批”（PF3）。如果每个数据源各自挂 `webContents` 监听、各自开定时器与缓冲，空闲开销与内存上限都会失控。因此 A1 先冻结事件命名、合批语义与 Provider 契约，后续 Provider 只能通过注册表声明并受同一套预算约束。

## 决策

### D1 事件模型与命名

事件类型统一为 `领域:动作`（小写，冒号分隔），以 `AGENT_EVENTS` 常量冻结，禁止在业务代码里写裸字符串：

| 常量 | 值 | 分类 | 高频 | 主要 payload（只放轻量字段） |
|---|---|---|---|---|
| `NAVIGATION_START` | `navigation:start` | navigation | 否 | `{ tabId, url, incognito }` |
| `NAVIGATION_FINISH` | `navigation:finish` | navigation | 否 | `{ tabId, url, title?, inPage?, incognito }` |
| `DOM_READY` | `dom:ready` | navigation | 是 | `{ tabId, url, incognito }` |
| `TITLE_UPDATE` | `title:update` | navigation | 是 | `{ tabId, title }` |
| `NETWORK_REQUEST` | `network:request` | network | 是 | 由 A4/CDP provider 发布 |
| `CONSOLE_MESSAGE` | `console:message` | console | 是 | 由 A4 provider 发布 |
| `TAB_ACTIVATE` | `tab:activate` | tab | 否 | `{ tabId, previousId, url, incognito }` |
| `TAB_CREATE` | `tab:create` | tab | 否 | `{ tabId, url, incognito }` |
| `TAB_CLOSE` | `tab:close` | tab | 否 | `{ tabId, url, incognito }` |
| `TAB_SLEEP` | `tab:sleep` | tab | 否 | `{ tabId, url, title, incognito }` |
| `TAB_WAKE` | `tab:wake` | tab | 否 | `{ tabId, url, incognito }` |
| `DOWNLOAD_START` | `download:start` | download | 否 | 待 A4 provider 发布 |
| `DOWNLOAD_DONE` | `download:done` | download | 否 | 待 A4 provider 发布 |
| `WINDOW_FOCUS` | `window:focus` | window | 否 | `{ focused: boolean }` |

- `EVENT_CATEGORIES` 按类别分组，供 A3/A4 按组订阅或裁剪；每个事件恰属一类。
- `HIGH_FREQUENCY_EVENTS`（`network:request`、`console:message`、`title:update`、`dom:ready`）为高频集合，`isHighFrequencyEvent(type)` 查询；高频事件不得在监听回调里做计算或 IPC。
- 事件对象形如 `{ seq, type, payload, at, bytes }`，`seq` 单调递增，`at` 来自可注入 `now`；`payload` 只允许轻量可序列化字段，禁止塞 DOM 节点、Buffer 大对象或原文敏感数据（敏感原文不出 Provider 边界，见 `docs/agent-adr.md` D1/D5）。
- 命名/字段变更须同步修改本 ADR 与 `AGENT_EVENTS` 常量；未知事件类型仍可发布（总线不强制白名单），但 Provider 订阅时只能引用 `AGENT_EVENTS`。

### D2 总线 API（`src/main/context/events.js`）

`createEventBus(options)` 可注入 `{ now, setTimer, clearTimer, maxEntries, maxBytes, batchMs, onError }`，默认取 `PERF_BUDGET.memory.eventRingMaxEntries/eventRingMaxBytes` 与 `PERF_BUDGET.throttle.eventBatchMs`（2000 / 5MB / 250ms）。

| API | 语义 |
|---|---|
| `publish(type, payload) → boolean` | 有订阅者时入环形缓冲并置脏、必要时排定唯一合批定时器，返回 `true`；无订阅者/已 dispose/类型非法时 O(1) 返回 `false`（不计 dropped、不分配）。 |
| `subscribe(types, handler) → unsubscribe` | `types` 为 `'*'`、单个事件字符串或非空数组；`handler(batch)` 在合批窗口到点或 `flush()` 时被调用一次，`batch` 为该窗口内匹配该订阅者的事件数组（保持发布顺序，只读）。`unsubscribe` 幂等；取消最后一个订阅者立即停表并清空缓冲。 |
| `subscriberCount()` | 当前订阅者数量。 |
| `stats()` | `{ subscribers, timerActive, buffered, dropped, bytes, flushedBatches, errors, lastError, timerSchedules, dispatched, dirty, active, maxEntries, maxBytes, batchMs }`。 |
| `flush() → number` | 手动立即合批派发（取消等待中的定时器），返回投递事件数；供测试与任务结束使用。 |
| `recent(types?, limit?)` | 从环形缓冲读取最近事件（按时间顺序，默认全部类型）；供快照/上下文装配复用已有缓冲，不额外采集。 |
| `dispose()` / `isDisposed()` | 取消定时器、清空缓冲与订阅者，之后 `publish` 返回 `false`、`subscribe` 抛错；幂等。 |

单例导出：`agentEvents`（懒加载门面）与 `getAgentEvents()`；`resetAgentEvents()` 仅测试用。门面在尚未创建实例时 `publish` 不分配任何对象状态之外的资源；`dispose()` 后下一次访问按需重建（新实例同样零缓冲、零定时器）。

### D3 惰性激活（PF1）

- **0 订阅者**：`publish` 在读取 `subscribers.size` 后立即返回；不估算字节、不分配环形数组、不排定时器。`stats().active/timerActive/buffered/bytes` 均为 0/false。
- **首个订阅者**：`subscribe` 时才分配定长环形缓冲（`new Array(maxEntries)`，槽位按需写入）；订阅本身不启动定时器。
- **首次（脏）publish**：置 `dirty=true` 并排定唯一一个 `batchMs` 定时器；定时器句柄调用 `unref()`，不阻止进程退出。
- **最后一个订阅者取消**：立即 `clearTimer`、释放环形缓冲引用、复位 `dirty`/`seq`/`dropped`/`bytes`；连续 20 轮订阅/取消后无残留定时器与缓冲（测试断言）。
- **dispose**：取消定时器、清空订阅者与缓冲；`index.js` 在主窗口 `closed` 时调用 `agentEvents.dispose()` 作为兜底释放。
- 模块 `require` 本身不创建定时器、不创建缓冲；`index.js` 的每个 `publish` 调用点在无订阅者时为一次 `Map.size` 判断 + 返回。

### D4 环形缓冲与合批（PF3）

- 环形缓冲定长 `maxEntries`（默认 2000），超限丢最旧并 `dropped++`；同时维护估算字节 `bytes`，超过 `maxBytes`（默认 5MB）继续从最旧驱逐，若单条事件自身超过上限则连自身一起丢弃（`publish` 返回 `false`、不排定时器）。
- 字节估算 `estimateEventBytes` 为有界浅层估算（深度 ≤3、对象键 ≤32、数组项 ≤32，字符串按 `length*2`），**不做 `JSON.stringify`**，循环引用安全。
- `publish` 路径只做：估算 → 写环形槽 → 更新计数 → 置脏 → 必要时排定时器；不做序列化、不发 IPC、不调用业务回调。
- 合批：同一合批窗口内所有事件在定时器到点后一次性派发；每个订阅者在一次派发中至多被调用一次，`batch` 按 `seq` 升序；订阅者按类型过滤只拿到匹配事件。窗口内 1000 次高频 `publish` 只产生 1 次 `setTimer` 与 1 次回调（测试断言）。
- 派发后事件仍留在环形缓冲作为最近历史（`buffered` 不清零），直到被驱逐、最后一个订阅者取消或 dispose；`flush()` 取消等待中的定时器并立即派发未派发事件（`seq > lastDispatchedSeq`）。
- 订阅者异常隔离：单个 handler 抛错由 `try/catch` 捕获，`errors++`、`lastError` 记录消息，并通过注入的 `onError` 或 `console.error` 输出（不吞掉错误信息），其余订阅者与后续派发不受影响；回调内取消订阅不影响本批次已快照的其他订阅者。

### D5 Provider 契约与注册表（`src/main/context/providers/index.js`）

`ContextProvider`（JSDoc `@typedef`）：

```js
{
  id,                 // 唯一非空字符串
  labelKey?,          // i18n 文案键
  dataLevel,          // 'L0' | 'L1' | 'L2'（与 docs/agent-adr.md D1 同级；L3 原文永不出 Provider）
  costTier,           // 'low' | 'medium' | 'high'（采集/刷新代价档位，供预算与降级）
  events: string[],   // 需要订阅的 AGENT_EVENTS 值，可为空（纯按需 Provider）
  autoActivate,       // 是否随上下文激活自动启动；默认关闭常驻采集
  start(ctx), refresh(ctx, batch), stop(), dispose(), snapshot()
}
```

- `validateProvider` 校验必填字段、枚举取值与生命周期方法均为函数；`events` 必须为字符串数组（可空）；`autoActivate` 必须为布尔值。
- `createProviderRegistry({ subscribe?, onError? } = {})`：
  - `register(provider)`：校验 + id 唯一（重复抛错），返回 `{ id, labelKey, dataLevel, costTier, events, autoActivate, started }` 描述符；**不启动、不订阅**。
  - `unregister(id)`：停止并 `dispose` 后移除，返回是否存在。
  - `get(id)` 返回 Provider 实例；`has(id)`、`size()`；`list()` 返回描述符数组（副本，含 `dataLevel/costTier/autoActivate/events/started`）。
  - `start(id, ctx)` / `startAll(ctx, { autoOnly? })`：`autoOnly: true` 只启动 `autoActivate=true` 的 Provider；`startAll` 对单个启动失败记录错误并继续，`start(id)` 向上抛出。已启动的 Provider 若声明了 `events` 且注册表注入了 `subscribe`，则按 `events` 订阅事件，合批回调触发 `refresh(ctx, batch)`（异常隔离并计入 `stats().errors/lastError`）；订阅失败回滚 `start`。
  - `stop(id)` / `stopAll()`：先释放订阅再调用 `stop()`（逆序），返回被停止的 id 列表。
  - `disposeAll()`：停止并 `dispose` 所有 Provider，清空注册表并释放全部订阅（连续开关场景回到基线）。
  - `stats()`：`{ providers, started, subscriptions, errors, lastError }`。
- 数据等级与代价档位只做声明与校验，真正的站点规则/外发闸门/预算裁剪由 S11/C1 按 `dataLevel` 执行；注册表不读取页面内容。
- A4 的 console/storage/network/download 等具体 Provider 在各自模块实现并注册，默认 `autoActivate=false`（默认关闭常驻采集），事件只进环形缓冲并按其自身容量上限（console ≤500 条、network ≤100 条）二次折叠。

### D6 `index.js` 接入点（仅发布事件，不改现有行为）

所有发布调用只是 `agentEvents.publish(type, lightPayload)`，无订阅者时为 O(1) 空操作，不改变原有状态机、时序与 IPC：

- 顶部 require：`const { agentEvents, AGENT_EVENTS } = require('./context/events');`
- `tab:create`：`createTab` 内 `tabs.set(id, tab)` 之后。
- `tab:activate`：`select()` 末尾（`previousId` 记录上一个活动标签）。
- `tab:close`：`close()` 内 `tabs.delete` 后、`disposeTab` 之后（url 在销毁视图前读取）。
- `tab:sleep` / `tab:wake`：`sleepTab()` 成功返回前 / `wakeTab()` 末尾。
- `navigation:start`：`ensureView` 的 `did-start-navigation`（仅主框架非同文档导航，url 取既有 `tab.pendingUrl`）。
- `dom:ready`：`ensureView` 的 `dom-ready`。
- `title:update`：`page-title-updated`。
- `navigation:finish`：`did-finish-load`（`inPage` 缺省）与 `did-navigate-in-page`（主框架，`inPage: true`，覆盖 SPA 路由切换）；`did-navigate` 未单独发布以免与 `did-finish-load` 重复。
- `window:focus`：主窗口 `focus` / `blur` 事件（`{ focused }`）。
- 主窗口 `closed`：调用 `agentEvents.dispose()` 释放潜在订阅/定时器。

未接入（留待 A4 Provider 或后续任务，避免本任务扩大 `index.js` 改动面）：`network:request`、`console:message`（需 CDP/`webContents` 监听与脱敏，由 A4 在 Provider 内接入）；`download:start`/`download:done`（`downloads.js` 非本任务授权文件，A4 可在 `createDownloads` 回调或 session `will-download`/`done` 处发布）；标签页 `error`/加载失败事件未单列类型。

### D7 与 PF1–PF3、A4 的关系

- **PF1 按需激活**：事件总线是后续订阅方（A2 快照缓存、A4 Provider）的激活闸门——侧栏关闭/任务结束只需取消订阅或 `dispose()`，缓冲与定时器随之释放；`index.js` 生命周期发布点常数开销，不随订阅数变化，也不因为发布事件而在空闲时产生定时器。
- **PF2/PF3 去抖合批**：`throttle.eventBatchMs=250` 即 PF3 的“≥250ms 合并”；高频事件（1k 次/秒）只入环与置脏，一次合批回调，避免逐事件 IPC/计算。
- **P2 采集层零开销**：A2/A4/P2 的测试可直接复用 `bus.stats()`（`timerActive/buffered/bytes/dropped/timerSchedules`）断言空闲零定时器、缓冲上限与监听释放。
- **A4 常驻数据源**：每个新数据源实现 `ContextProvider` 并注册；事件源 Provider 用 `events` 声明订阅类型，`refresh(ctx, batch)` 内只做摘要/折叠并遵守自身容量上限；数据出口仍须过 S11 外发闸门与 C1 预算，性能不足时按 PF8 降级采集而不是绕过闸门。
- 不做的范围：不引入事件持久化、不跨进程 IPC 广播（后续如需 renderer 展示只订阅 `stats` 或摘要）、不内置任何具体 Provider、不做通配模式匹配（仅精确类型或 `'*'`）。
