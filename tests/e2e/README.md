# S14 Electron E2E（tests/e2e）

本目录是燕灵 Agent 安全相关的端到端测试：用**真实 Electron 主进程 + 真实渲染层构建产物 + 真实 preload** 驱动真实界面，验证三件事：

1. **确认条交互**：动作确认条（`kind: 'action'`）的风险徽标、来源、参数摘要、按钮集合与点击后的真实结果（允许 / 拒绝）；
2. **外发预览**：敏感数据外发确认（`kind: 'egress'`）的标题、类别与数量、「只发送脱敏版 / 原样发送 / 拒绝」按钮，以及最终发送给模型的 payload 与审计；
3. **权限中心设置生效**：设置「AI」分类与 `petrel://ai` 页面分为四个页签（模型 / 智能体 / 隐私与权限 / 审计日志，无翻译设置卡片），切换策略模式、关闭敏感类别开关、恢复默认（设置页右上角图标按钮 + 二次确认）后真实 Agent 行为的变化，以及独立「审计日志」页签从真实审计日志加载条目。

> 本目录刻意不使用 `*.test.cjs` 命名，**不会**被 `pnpm test`（`scripts/run-tests.mjs` 自动发现 `tests/*.test.cjs`）执行；纯 Node 的安全矩阵见 `tests/security-matrix.test.cjs`。

## 运行

```bash
# 1) 先生成渲染层产物（E2E 不自动构建）
pnpm build

# 2) 运行 E2E（任选其一）
pnpm test:e2e
node tests/e2e/run-e2e.cjs
env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron tests/e2e/run-e2e.cjs
```

- 前两种方式等价：`run-e2e.cjs` 检测到当前是普通 Node 时会用 `require('electron')` 解析出的 Electron 二进制重新拉起自身（并移除 `ELECTRON_RUN_AS_NODE`），Electron 完全退出后再由父进程彻底删除临时目录。
- 直接以 `electron` 启动时，若退出瞬间 Chromium 子进程仍占用缓存文件，会在系统临时目录留下 `petrel-e2e-*` 目录（约 2~3 MB，仅缓存文件）；手动清理或改用前两种方式即可。
- 未执行 `pnpm build` 时脚本会直接以退出码 1 结束并提示先构建。
- 输出：每个用例一行 `PASS/FAIL 名称 (耗时)`，失败时打印断言堆栈；末尾输出 `X/Y 项测试通过，总耗时 Zs`。全部通过退出码 0，否则 1。

## 运行环境与约束

| 项 | 说明 |
| --- | --- |
| 窗口 | `show: false` 离屏隐藏窗口（1280×820），不抢焦点、不弹可见界面 |
| 数据隔离 | `app.setPath('userData', <临时目录>/user-data)`；策略、审计、对话、模型选择全部写入系统临时目录，不读写用户真实数据 |
| 网络 | 不访问外网：模型调用由脚本化假服务承接；不起真实标签页/BrowserView |
| 耗时 | 约 1.5~2.5s（含 Electron 启动），远低于 60s |
| 依赖 | 无新增依赖；CommonJS；仅在已有 devDependencies 的 Electron 运行时下执行 |
| 平台 | Windows / macOS / Linux 均可（路径均用 `path.join`；清理逻辑对平台无特判） |

## 真实与桩的边界

**真实实现（非 mock）**

- 渲染层：`dist/renderer/index.html` 及其异步 chunk（`AgentSidebar`、`SettingsPanel`、`AISettingsTabs`、`AISettings`、`AIAgentSettings`、`AgentSkillsSettings`、`AgentSecuritySettings`、`AgentAuditLog`、`ConfirmDialog`），由 `pnpm build` 生成；
- 预加载：`src/preload/shell.js`（`window.browser` 桥）；
- 主进程 Agent 与安全链路：`src/main/agent.js` 的 `createAgent`（确认队列、`confirmTool`、动作闸门、外发闸门 `agent-egress.js`、脱敏 `redact.js`、审计 `agent-audit.js`、工具路由、预算）、`src/main/agent-policy-actions.js` 的 `handleAgentPolicyAction`（S13 权限中心全部动作）、`src/main/agent-policy-store.js`（策略文件读写）、`src/shared/i18n` 文案。

**桩（仅替换外部边界）**

| 边界 | 桩实现 | 说明 |
| --- | --- | --- |
| AI 服务 `getAI()` | 脚本化假模型 | 真实调用 `request.beforeSend` 并消费 `{ payload } / { error }`，记录最终发送的 payload；被拒绝时请求不会进入 payload 列表 |
| `browser.control(name, args)` / `browser.page()` | 假浏览器 | `list_bookmarks` 返回含订阅 Token、`Authorization`、`Cookie`、邮箱的夹具；`read_page` 注入脚本返回含 `password=` 正文与普通/邮箱/密码表单的页面数据 |
| 页面外壳 IPC `browser:state` / `browser:action` | 最小状态机 | 初始状态 `agent.open=true`（侧栏挂载）、`panel=null`；`browser:action` 记录动作，`open-settings` / `close-panel` 推送等价的面板状态 |
| 设置页其他分区读取的 IPC（`font:list`、`ai:settings`、`download:settings` 等） | 返回安全空数据 | 仅避免设置面板其他分区挂载时报未注册错误，不参与断言 |
| `agent:manage` 路由 | 与 `src/main/index.js` 的 `manageAgent` 对齐 | `state / send / confirm-tool / reset / policy-* / audit-*` 全部委托真实 Agent 与真实策略动作处理 |

打开设置页的方式：真实应用中由主进程 `togglePanel('settings')` 后 `publish({ panel: 'settings' })`；E2E 桩直接向渲染层推送 `browser:state { panel: 'settings' }`（发送消息、确认按钮、设置页所有交互均通过真实 DOM 事件完成）。

## 用例清单（10 项）

| # | 用例 | 关键断言 |
| --- | --- | --- |
| 1 | 确认条交互：R2 外部操作（`open_tab`） | 经侧栏输入框真实提交；确认条标题「新建标签页」、徽标 `data-level=R2`「外部」、来源 `example.com`、参数摘要 `{"url":...}`、无 alwaysConfirm 提示；按钮依次为 拒绝/本会话允许/始终允许该站点/允许本次；点击「允许本次」后 `confirm-tool` 的 id 与待确认项一致、decision=`allow`、`browser.control('open_tab')` 恰好执行 1 次、策略文件未写入站点规则、确认条消失、侧栏显示助手回复 |
| 2 | 确认条交互：R3 高危操作（`clear_history`） | 徽标 R3「高危」、提示「此操作每次执行前都需要确认」、仅「拒绝/允许本次」两个按钮（无 `.is-grant`）；点击拒绝后 `clear_history` 未执行、仅回传一次拒绝结果（payload +2）、审计 `decision=deny / outcome=denied / risk=R3` |
| 3 | 外发预览：L2 书签（`kind: 'egress'`，只发送脱敏版） | 确认条标题「外发确认」、`egressLevel=L2`「敏感」、来源 `example.com`、文案「将向模型发送以下敏感内容（https://example.com）…」、类别含「书签/历史/技能 ×n」；按钮依次为 拒绝/本会话允许/始终允许该站点/原样发送/只发送脱敏版；确认载荷与确认条 DOM 零 L3/L2 原文；点击后最终 payload 不含 Token/Authorization/Cookie/邮箱原文，工具结果含 `<已脱敏:token#…>` 等占位符；审计 `kind=egress / egressLevel=L2 / decision=confirm / outcome=redacted`，全量审计无原文；未写站点规则 |
| 4 | 外发预览：L2 书签（原样发送） | 点击「原样发送」后最终 payload 保留 L2 邮箱原文，但 L3（Token/Authorization/Cookie）仍为占位符；审计 `decision=confirm`（`allow-raw` 不在审计 decision 白名单，落盘回退为 `plan.action`）、`outcome=redacted`、`grantScope=once`；未写站点规则 |
| 5 | 权限中心：并入 AI 分类与数据加载 | 导航中不再有独立的「AI 权限与隐私」项；「AI」分类内分为「模型」「智能体」「隐私与权限」「审计日志」四个页签，默认显示「模型」页签（仅模型提供商，且不再有翻译设置卡片/入口）；切到「智能体」页签显示三张卡片「智能体 / 任务 Token 预算 / 性能与降级」（智能体卡片含「模型与位置」「运行限制」两个分组，预算输入框加载策略默认值且可编辑，性能开关默认关闭，两个降级阈值输入框，保留「打开性能设置」入口）并隐藏模型配置；切到「隐私与权限」页签显示权限中心（4 个卡片：运行模式/策略模式/敏感数据类别/站点规则，不再含「恢复默认」卡片、任务 Token 预算/性能开关/审计日志）并隐藏模型、智能体与审计日志；策略模式选项「严格模式/标准模式」且初始激活标准模式；运行模式选项「只读模式/标准模式/代理模式」且初始激活标准模式；敏感类别开关 10 个（契约全部 L2 类别）；切到「审计日志」页签后显示独立审计卡片（标题仅「审计日志」）并隐藏其余页签，审计列表从真实审计日志加载出条目并显示「共 N 条」；切回隐私与权限页签后权限分区恢复可见 |
| 6 | 权限中心：切换严格模式并生效 | 点击「严格模式」→ `set-policy-mode {mode:'strict'}`；策略文件 `mode=strict`、`agent.snapshot().policy.mode=strict`、状态「已保存并生效」；严格模式下发送 `set_theme`（R1）出现确认条：徽标 R1「本地」、参数 `{"mode":"dark"}`、仅「拒绝/允许本次」两个按钮、`scopes=['once']`；拒绝后未执行且审计 `reason=strict-mode / outcome=denied` |
| 7 | 权限中心：关闭「表单值」类别开关并生效 | 关闭开关 → `policy-set-switches {switches:{formValues:false}}`，策略文件 `switches.formValues=false`，UI 同步；随后 `read_page` 含普通表单值的结果触发外发闸门直接拒绝：不弹确认、只发出 1 次请求、侧栏 `.agent-error` 显示「敏感数据外发已被策略拒绝」、模型未再被调用、审计 `kind=egress / decision=deny / outcome=blocked / categories=['formValues']` |
| 8 | 权限中心：恢复默认（二次确认） | 点击设置页右上角「恢复默认」图标按钮（位于关闭按钮左侧）弹出 ConfirmDialog「恢复默认策略」，按钮为 取消/确认恢复；取消后策略不变且未调用 `policy-reset`；确认后 `policy-reset` 将策略恢复为 `defaultPolicySettings()`（standard、全部类别允许、无站点规则、默认预算与性能开关），并追加 `set-runtime-mode('standard')`，运行实例同步、UI 开关与模式同步；系统审计含 `kind=system / tool=policy / reason=policy-set-switches` 与 `reason=policy-reset`，全量审计无原文 |
| 9 | petrel://ai 四页签布局 | `#ai-panel` 与设置 AI 分类一致：四个页签「模型 / 智能体 / 隐私与权限 / 审计日志」，默认显示「模型」页签（仅模型提供商，无任务 Token 预算/性能开关/智能体卡片）且无翻译设置卡片/入口；切到「智能体」页签显示「智能体 / 任务 Token 预算 / 性能与降级」三张卡片并隐藏模型配置；切到「隐私与权限」页签显示 4 张卡片并隐藏模型与智能体配置；切到「审计日志」页签显示独立审计卡片（仅「审计日志」标题）并隐藏其余页签，从真实审计日志加载条目并显示「共 N 条」；与设置面板同时挂载时 `agent-security` / 预算 / 降级阈值相关元素 ID 全部唯一（`ai-agent-token-budget` 与 `settings-ai-agent-token-budget`、`ai-agent-degrade-delay` 与 `settings-ai-agent-degrade-delay` 等），label 指向带前缀 ID |
| 10 | 设置页：右上角「恢复默认」图标按钮 | 按钮位于标题栏、关闭按钮左侧且右对齐，`aria-label=恢复默认`；遍历 11 个分类均可见并位于关闭按钮左侧，仅「默认浏览器」禁用；在「外观」点击后动作日志含 `theme-set:'system'`、`language-set:'system'`、`bookmark-bar-mode:'home'`；「AI」分类在「智能体」页签可用、切到「审计日志」页签禁用，切回「隐私与权限」后恢复 |

## 新增用例

在 `run-e2e.cjs` 的 `runTests()` 中追加 `await test('名称', async () => { ... })` 即可：

- 页面交互统一走 `pageEval()`（`webContents.executeJavaScript`）与 `waitFor()` 轮询；确认条读取用 `readConfirm()`，设置页读取/操作用 `openAgentSecurityPanel` / `clickMode` / `toggleCategorySwitch` / `clickResetButton` / `readDialog`。
- 触发一轮 Agent 运行：`sendViaUi('用户文本')`（走真实输入框与发送按钮）或 `sendFromMain('用户文本')`（等价于 `agent:manage('send')`）；文本需包含与目标工具对应的意图关键词（如 `标签`、`书签`、`设置 主题`、`清除历史记录`、`读取页面内容`），否则工具路由不会下发该工具。
- 用 `service.script(第一轮响应, 第二轮响应, ...)` 预置假模型的逐轮返回；`service.payloads` 为最终发送给模型的请求列表（被外发闸门拒绝/取消的请求不会出现）。
- 每个用例开始可调用 `resetConversation()` 清空对话，避免历史消息影响外发分类与请求次数断言。
- `auditItems()` 返回按时间倒序的审计条目（`[0]` 为最新）。

## 已知限制

- 不启动真实 `BrowserView`、真实网络与真实模型；页面数据、书签/历史控制通道与模型输出均为脚本化夹具，因此不覆盖真实网页 DOM 差异与真实模型输出格式。
- 不做像素/视觉回归：只断言 DOM 结构、文案、`title`/`aria-label` 与交互结果。
- 确认超时（120s）与 `onConfirm` 注入路径由 `tests/security-matrix.test.cjs` 用更短路径覆盖，E2E 不等待真实超时。
- 设置页通过主进程推送的 `browser:state { panel: 'settings' }` 打开，不覆盖原生 tools 菜单的点击链路。
- 依赖 `pnpm build` 产物；未构建时脚本直接失败退出。
