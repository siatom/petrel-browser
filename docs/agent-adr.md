# ADR：红隼 Agent 数据分级、动作风险与预算契约

- 状态：已接受（冻结）
- 适用范围：`src/main/agent.js`、`src/main/ai.js`、`src/main/context/**`、`src/main/redact.js`、`src/main/agent-policy.js`、`src/main/agent-audit.js`、`src/main/agent-egress.js`、`src/main/agent-budget.js`、`src/main/agent-artifacts.js`
- 契约文件（唯一口径来源）：
  - `src/shared/agent-policy.js`（数据分级 L0–L3、动作风险 R0–R3、模式、优先级、硬规则、占位符约定）
  - `src/shared/agent-tool-meta.js`（36 个工具的元数据表）
  - `src/shared/agent-budget.js`（Token 预算默认上限与配置边界）
  - `src/shared/agent-perf-budget.js`（性能预算默认上限、场景与容差）

## 背景

红隼要成为浏览器一等公民并持续感知上下文，必须先把“什么数据能出站、什么操作要确认、一次任务最多花多少 token、采集对浏览器性能的影响上限”冻结成契约，再由各模块引用同一份常量。否则脱敏、策略、预算、采集会各自为政并返工。

## 决策

### D1 外发数据分级（2.1）

| 等级 | 含义 | 默认决策 | 站点规则可覆盖 | 严格模式 |
|---|---|---|---|---|
| L0 | 公开：系统提示、工具 schema、用户提问、模型输出 | allow | 否 | allow |
| L1 | 页面公共：标题、去敏感参数的 URL、正文文本 | allow | 是（可升为 confirm） | allow |
| L2 | 敏感：表单值、网络请求/响应、书签/历史/技能、其他标签页、截图、已保存账号用户名、剪贴板、控制台/存储/下载 | confirm（默认附脱敏版本） | 是 | confirm，且禁会话/站点级放行 |
| L3 | 机密：密码、Cookie、Authorization/Token/API Key、私钥、证件号、银行卡号、其他站点数据 | redact（本地脱敏为占位符后放行，原文永不出站） | 否（硬规则） | redact |

占位符统一为 `<已脱敏:类别#序号>`（`formatPlaceholder`）。网络抓包旧路径的 `[已脱敏]` 保持兼容，S3 抽取 `redact.js` 后原有行为不变。

### D2 动作风险分级（2.2）

- R0 只读：自动放行。
- R1 可逆本地变更：标准模式自动、严格模式确认；可持久放行。
- R2 影响外部网站或用户数据：默认确认；可持久放行（`fill_saved_login` 除外，逐次确认）。
- R3 不可逆/执行代码/破坏性：每次确认、不可持久放行。
- **工具数量口径更正**：计划文档写的“34 个工具”与代码事实不符，`src/main/agent.js` 的 `TOOLS` 实际为 **36 个**；元数据表以 36 个为准，并用测试断言“工具表与元数据表一一对应”。
- **边界工具归类**（默认最严）：
  - `set_security` 归 R2（涉及安全防护开关的变更），`dataLevel=L2`；
  - `close_tab` 归 R2（可能丢失页面状态），`click_element`/`type_text` 归 R2（影响外部网站）；
  - `scroll_page`/`switch_tab`/`open_panel`/`close_panel`/`zoom_page`/主题字体语言/广告拦截/性能/书签栏模式归 R1；
  - `navigate`、`run_page_script`、`clear_history`、`delete_skill` 归 R3；
  - `fill_saved_login` 专项：`alwaysConfirm=true`、`persistable=false`，风险记 R2，提交（`submit:true`）按 R3 语义逐次确认。

### D3 策略优先级（2.3）

`硬规则 > 无痕 > 严格模式 > 站点规则 > 会话授权 > 工具默认`。确认记忆：仅本次（默认）/ 本会话该站点 / 持久站点规则（仅 R1/R2，不涉及 L3、不对 R3 开放）。无痕标签禁止 L2 确认记忆与持久站点规则，且禁止会话授权。

### D4 模式默认值

- 隐私策略模式 `policy.mode`：`strict | standard`。**默认 strict**（新装、配置文件缺失或损坏均回退 strict，符合“默认最严”与“读取失败回退默认最严”）；用户可在权限中心显式切换到 standard。
  - strict：R1 → confirm；L2 外发每次确认且只发送脱敏版本；不启用会话/站点级放行。
  - standard：R1 → allow；L2 可经确认或会话/站点授权放行。
- 运行模式 `runtimeMode`（A8）：`readonly | standard | agent`。`readonly` 只允许 R0/R1 工具（`READONLY_TOOL_NAMES`），对 R2/R3 返回 deny；`agent` 放宽 L1/L2 的记忆粒度但仍守硬规则与预算。

### D5 不可覆盖硬规则（2.4）

1. L3 原文永不发往模型提供商；
2. R3 动作每实例必确认，拒绝即停、不重试；
3. 策略判定不读页面文本（只用工具元数据、站点归属、策略规则）；
4. 审计不落敏感原文；
5. 任何请求不得突破 Token 预算硬上限（单次请求、单任务累计两级）；
6. 空闲零开销、交互不卡顿（>50ms 同步阻塞视为缺陷）。

### D6 Token 预算（2.5）

默认值见 `src/shared/agent-budget.js`：系统提示+技能 ≤2.5k、工具 schema ≤3k、自动上下文 ≤1.2k、单次工具结果 ≤800，历史 ≤窗口 30%（最近 2 轮保留完整工具结果），单次请求 ≤窗口 50%，单任务累计默认 30 万（80% 警告、100% 暂停询问）。裁剪优先级：系统核心 > 最新用户消息 > 最近 2 轮工具结果 > 会话摘要 > 更早历史。估算按字符类别单遍扫描（CJK≈1/字、拉丁≈4 字符/token，带校准系数）。

### D7 性能预算（2.6）

默认值见 `src/shared/agent-perf-budget.js`：空闲零定时器/零监听/CPU≈0/RSS 增量 ≤15MB；启动增量 ≤30ms；页面加载影响 ≤20ms；快照脚本 p95 ≤50ms；事件循环延迟 p95 ≤20ms、同步长任务 ≤50ms；`buildRequest` p95 ≤30ms；工具本地 p95 ≤20ms；流式 ≥55fps、INP ≤200ms；截图 p95 ≤300ms 且 ≤300KB；事件环 ≤2000 条/5MB，快照 LRU 2 标签，artifact 会话 ≤20 条/2MB，控制台 ≤500 条，网络 ≤100 条，审计 ≤2000 条。基线重复 3 次变异 ≤15%，门禁相对劣化 >10% 或越过绝对上限即失败。

## 后果

- 新增数据源/工具必须同时登记元数据表、数据等级、代价档位，并受 S11 外发闸门、C1 预算与 P4 性能门禁约束；未登记的工具按未知工具拒绝。
- 默认 strict 会让 R1 动作与 L2 外发默认需要确认，用户可在权限中心切换 standard 以降低打扰；这是“默认最严”的有意取舍。
- `src/shared/agent-tool-meta.js` 与 `agent.js` 的 `TOOLS` 需保持同步，由测试断言兜底。
