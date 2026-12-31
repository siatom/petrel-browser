# 海燕 Agent 外发通道与敏感数据盘点（S1）

> **阅读提示（交付后更新）**：本文件 §1–§6 是 S1 阶段对**改造前代码**的基线盘点（当时 36 个工具、无出站闸门/审计/预算），保留作为对照与交接记录；**改造后的实际通道、模块与工具数以 §7 为准**。工具清单的单一事实来源是 `src/shared/agent-tool-meta.js` 与 `src/main/agent-tools.js` 的 `TOOLS`（P3 懒加载后已从 `agent.js` 拆出），当前 44 个（A4 的 3 个 provider 只读工具与 A11 的 3 个记忆工具已随 `wt-core` 合入）。

- 任务：S1 盘点外发通道与敏感数据（`agent-todo.md` §4 S1）
- 契约依据：`docs/agent-adr.md`（D1–D6）、`src/shared/agent-policy.js`（数据等级 L0–L3、动作风险 R0–R3）、`src/shared/agent-tool-meta.js`（36 个工具元数据）
- 代码基线：分支 `feat/agent-first-class`，盘点对象为当前 `src/main/agent.js`、`ai.js`、`network-capture.js`、`agent-store.js`、`passwords.js`、`index.js` 的 `agentBrowser`/`createAgent` 装配。
- 口径：本文件所有行号/函数名均来自当前代码；"契约分级"取自 `agent-tool-meta.js` 的 `risk`/`dataLevel`，不是现状实现等级。

> **现状一句话**：`runLoop` 每步调用 `buildRequest()` 组装 `{ system, messages, tools }`（agent.js:1317-1339），随后 `service.chat(model, request, ...)`（agent.js:1596）直接发出。整条链路**没有统一出站检测/脱敏闸门、没有审计、没有 token 预算裁剪、没有出站确认**；只有 `MAX_OUTPUT=14000` 的字符硬截断、`tool` 内容的 `truncate`、历史按条数 `80` 裁剪，以及网络抓包/密码注入两处局部保护。

---

## 1. 外发通道总表

| 通道 | 数据来源 | 流向 / 发送位置（精确到函数） | 当前是否脱敏 | 当前规模上限 | 契约分级（agent-policy.js） | 备注 |
|---|---|---|---|---|---|---|
| 系统提示核心（14 条规则） | `agent.js:76-92` 常量 `SYSTEM_PROMPT` | `buildSystemPrompt()`（agent.js:1309-1315）→ `buildRequest()`（1317-1339）→ `runLoop()` 的 `service.chat`（1596）→ `ai.js` `openAI().chat`（681-689）→ `chatAI()`（364-515）→ `fetch`（490-493） | 否（静态文案） | 固定 14 条规则；无 token 预算 | L0 公开 | 每步完整重发；无 Prompt Caching 标记 |
| 当前页面信息（标题 / URL / loading） | `index.js` `agentPageInfo()`（2167-2171），取自活动标签页 `webContents.getURL()/getTitle()/isLoading()` | `buildSystemPrompt()` 拼接 `当前页面：标题/URL/状态`（agent.js:1310-1314）→ 同上经 `buildRequest` → `service.chat` | 否。URL 原样拼接，**未去除 query/hash 中的敏感参数**，未过滤用户信息 | 标题/URL 页面自定长度，无单独上限；每步重发 | L1 页面公共（ADR 要求"去敏感参数的 URL"） | **现状与 L1 定义有差距**：`https://x.com/?token=...`、`?email=...` 会原样外发 |
| 技能文本 | 内存 `skills[]`（来自 `userData/agent/skills.bin`，加密存储） | `buildSkillsPrompt()`（agent.js:1277-1307）→ `buildSystemPrompt()` → `buildRequest` → `service.chat` | 否 | 匹配当前页技能最多 5 个，每个 `instructions` 截 4000 字符；未匹配技能最多列 20 条名称+描述；整段 `truncate(..., 12000)`；每步重发 | L2 敏感（`user-data:skills`） | 技能正文含操作步骤/选择器，未脱敏直发；`save_skill` 写入的内容下一步即进入系统提示 |
| 会话历史（messages） | 内存 `messages[]`（`send` 追加 user、`runLoop` 追加 assistant/tool；落盘在 `userData/agent/conversations/*.bin` 加密） | `buildRequest()`（agent.js:1317-1338）→ `service.chat` | 否 | 组装时最多取最近 **80 条**并从 `user` 边界截断；`tool` 消息内容 `truncate(content, MAX_OUTPUT=14000)`；user 消息入队时已截 8000（agent.js:1735）；assistant 内容不截；**无 token 预算**，每轮完整工具结果反复重发 | 混合：L0（问答）+ L1（页面文本）+ L2（工具结果/技能/历史） | 历史中的工具结果含页面正文、网络数据、脚本返回值，恢复会话后再次外发；未做 L1/L2/L3 分流 |
| 工具 schema（36 个） | `agent.js:94-492` 常量 `TOOLS` | `buildRequest()` 返回 `tools: TOOLS` → `chatAI()` 分别转为 OpenAI `tools` / Anthropic `input_schema` / Gemini `functionDeclarations` / Ollama `tools`（ai.js:393-483） | 否（仅名称/描述/参数 schema，无业务数据） | 36 个全量每步发送；无路由、无 token 上限 | L0 公开 | 每步重发全量 schema；未按运行模式裁剪 |
| 用户输入 | 渲染层 → `manageAgent(event,'send')`（index.js:2619）→ `agent.send(text)` | `send()`（agent.js:1727-1748）入队 `messages` 截 8000 字符 → `buildRequest` → `service.chat` | 否（用户主动输入） | 单条 8000 字符 | L0 公开 | 会话标题取前 40 字符落盘（加密） |
| 36 个工具输出（通用通道） | 页面注入脚本 / `browser.control` / `browser.snapshot` / `network` / `skills` / `passwords`（每题见 §2） | `runTool()`（agent.js:1454-1525）→ `json(value, limit=MAX_OUTPUT)`（503-514，超长包成 `{truncated:true,content:...}`）→ `messages.push({role:'tool', ...})`（1684-1691）→ 下一步 `buildRequest` → `service.chat` | 仅 2 个网络工具已脱敏；`fill_saved_login` 密码不外发；其余原样 | `MAX_OUTPUT=14000` 字符硬截断（包裹后可能略超 14000）；`call.result` 仅留存展示用前 600 字符 | L0–L2（按工具元数据；`read_page`/`run_page_script` 实际可达 L2/L3） | 无统一 `redactToolResult`；`run_page_script` 可返回 cookie/token 等 L3 原文 |
| 网络抓包（get_network_requests / get_response_body） | `network-capture.js` `createNetworkCapture()`（121-357），CDP `Network` 域；`followPage()`（agent.js:1445-1452）在每步与每次工具执行前 `follow(browser.page())` | 采集：`onMessage`（135-206）→ 内存 `records`；读取：`list()`（288-320）/ `body()`（322-354）→ `runTool` → `json` → `messages` → `buildRequest` | **是（局部）**：采集时 `redactHeaders`/`redactBody`/`redactUrl`（8-110），响应体读取时 `redactBody`（351）；标记为旧式 `[已脱敏]`，未改用 `<已脱敏:类别#序号>` | 内存环形 100 条（`MAX_RECORDS`）；`list` 默认 20 / 最大 50 条，`requestBody` 预览 1000；`postData` 脱敏后截 4000；`get_response_body` 默认 8000 / 最大 20000 字符；二进制不返回内容；JSON 解析上限 1MB | L2 敏感（网络请求/响应；命中密钥的字段按 L3 脱敏） | 仅当前活动标签页、仅 Agent 运行期间；只按关键词脱敏（未覆盖邮箱/手机号/证件号/银行卡）；响应体不缓存，读取时现取现脱敏 |
| 页面脚本结果（run_page_script） | 页面上下文 `page.executeJavaScript`（`runPageTool`，agent.js:1348-1359） | `runTool('run_page_script')` → `json(result)` → `messages` → `buildRequest` → `service.chat` | **否**。返回值 JSON 序列化后原样入历史 | 入参 `code` ≤20000 字符；执行超时 8 秒；结果 JSON 截 `MAX_OUTPUT=14000` | L2 敏感（元数据）；实际可返回 document.cookie、localStorage、token 等 L3 内容 | 执行前需用户确认（R3），但**确认后的输出不脱敏直接进模型与历史**；注入页面后只读不回写全局 |
| 登录凭据（fill_saved_login） | `src/main/passwords.js` `openPasswords(file)`（57-191），`userData/passwords.bin`（safeStorage 加密） | `fillSavedLogin()`（agent.js:1364-1419）：`browser.savedLogins()` → `passwords.autofillCandidates`（仅用户名/来源）→ `browser.savedLoginCredential(id)`（`autofillCredential` 按来源校验返回明文）→ `requestConfirm`（1401-1404）→ `pageExec(page, fillSavedLoginScript, {username, password, submit})`（1409-1413）→ 结果 `{ok, filled, submitted, mode, ..., username, origin}` | 密码**只在主进程→页面脚本之间使用，不进入工具结果与 messages**；输出中的 `username`/`origin` 及候选账号列表不脱敏 | 候选账号 `autofillCandidates` 最多 12 条；结果 `json` 截 14000（实际数百字符） | 凭据密码属 L3（本地注入、永不出站）；返回的用户名/来源属 L2（`savedUsernames`） | 逐次确认（`alwaysConfirm=true`、`persistable=false`），`submit:true` 按 R3 语义；无痕标签直接拒绝（index.js:2242/2250）；确认文案展示 username+origin |
| 后续 A 线新增数据源（**尚未实现，规划中**） | 见右列 | 计划经 `ContextAssembler`/provider → `beforeSend` 出站闸门 → `ai.js`（S10/S11）；当前均无代码、无通道 | 规划要求先脱敏/确认 | 规划上限见 agent-todo.md §2.5/§2.6 | 截图 L2（`screenshot`）；控制台 L2（`console`）；存储 L2（`storage`，值可能含 L3 需脱敏）；下载 L2（`downloads`）；后台标签页 L2（`otherTabs`）；长期记忆 L2（入库前脱敏、召回再过闸门）；artifact 外置内容按源数据分级 | 包括 `capture_screenshot`（A5）、`get_console_logs`（A4）、`get_storage_summary`（A4）、`list_downloads`（A4）、后台标签快照（A2/A4）、长期记忆召回（A11）、`read_artifact_range`（C2）；**未过闸门前不得上线** |
| 非 Agent 模型通道（旁路） | 划词/面板翻译文本（`translation.js:23`）、其他调用 `openAI().translate/generate/test` 的路径 | `ai.js` `requestAI()`（119-158）直接 `fetch`；`openAI().translate`（673-680）、`generate`（661-672）、`test`（646-660） | 否 | `generate/translate`：单段文本 + `max_tokens 8192`、超时 29s；无长度上限 | 未纳入（ADR/todo §7 记为后续加固项） | 不走 `chatAI`、不经 Agent 出站闸门；S10 只覆盖 `chatAI`/`service.chat`，此处需在 S10 后补 |

> 说明：`snapshot()`（agent.js:1215-1275）经 `onChange` → `send('agent:state', ...)`（index.js:3658）推送到渲染层，含 messages、skills、tabs 等；这是进程内 IPC 通道，**不流向模型提供商**，但会把工具结果展示到侧栏（`call.result` 截 600），本表不计入外发通道。

---

## 2. 36 个工具逐工具清单

- 工具清单以 `src/main/agent.js` 的 `TOOLS`（94-492 行，共 **36** 个）为准；`src/shared/agent-tool-meta.js` 的 `TOOL_NAMES` 同为 36 个，已校验一一对应（见 §5）。
- "单次输出规模上限"列出两列口径：**元数据** = `outputProfile.typicalChars / maxChars`；**代码实际** = 代码中的实际截断。所有工具输出统一经 `json(value, MAX_OUTPUT=14000)`（agent.js:503-514），超长会被包裹为 `{"truncated":true,"content":"<前 14000 字符>"}`，因此**任何单次工具输出的硬上限约 14000 字符**（含包裹开销略超），低于元数据 `maxChars=20000` 的档位。
- "当前确认/脱敏"为**现状**：确认仅 `CONFIRM_TOOLS = {run_page_script, clear_history, navigate}`（agent.js:495，`runLoop` 1656-1672 拦截，超时 `CONFIRM_TIMEOUT=120s`）与 `fill_saved_login`（`fillSavedLogin` 内 `requestConfirm`）；脱敏仅网络抓包两工具与 `fill_saved_login` 密码隔离。
- 分组：read 1、settings 10、browser 5、bookmarks 6、history 2、page 7、network 2、skills 3，合计 36。

| 工具（分组） | 输入参数 | 输出内容 | 是否含敏感数据及类别 | 单次输出规模上限（元数据 / 代码实际） | 当前确认/脱敏 | risk | dataLevel |
|---|---|---|---|---|---|---|---|
| `get_browser_state`（read） | 无 | `browser.snapshot()`：theme、language、font、performance、adblock、security（含 encryptionAvailable、savedPasswords 数量）、bookmarkBarMode、zoomFactor、panel、agentOpen、bookmarksCount、tabs[]（id/title/url/active/loading/incognito）、currentPage（title/url/loading） | 是：全部标签页标题/URL（otherTabs）、安全设置概览、书签数量等，均未脱敏 | 1200 / 4000；实际 `json` 14000 硬截断 | 无确认 / 无脱敏 | R0 | L2 |
| `list_bookmarks`（bookmarks） | `query`? 关键词 | total、folderCount、全部 `folders[]`（id/title/path）、`bookmarks` ≤60 条（title/url/folder） | 是：书签标题/URL/文件夹路径（user-data:bookmarks），未脱敏 | 2500 / 12000；实际 `json` 14000 | 无确认 / 无脱敏 | R0 | L2 |
| `search_history`（history） | `query`（必填）、`limit`（默认 10，最大 30） | `rows` ≤limit 条（title/url/visitedAt） | 是：浏览历史标题/URL/时间（user-data:history），未脱敏 | 2000 / 10000；实际 `json` 14000 | 无确认 / 无脱敏 | R0 | L2 |
| `list_skills`（skills） | 无 | count、`skills[]`（id/name/description≤400/sites/enabled；**不返回 instructions**） | 是：用户技能元数据（user-data:skills），未脱敏 | 600 / 4000 | 无确认 / 无脱敏 | R0 | L2 |
| `get_network_requests`（network） | `type`（api/all，默认 api）、`url_contains`?、`limit`（默认 20，最大 50） | capturing、note、total、`requests[]` ≤50：id/method/url/type/status/statusText/mimeType/startedAt/durationMs/failed/errorText/redirected/requestBody（脱敏后预览 ≤1000） | 是：网络请求 URL/方法/状态/请求体（L2）；密钥类字段已脱敏为 `[已脱敏]`（L3 保护） | 3000 / 20000；内存环形 100 条；`json` 14000 | 无确认 / **已脱敏**（`redactUrl`/`redactHeaders`/`redactBody`） | R0 | L2 |
| `get_response_body`（network） | `id`（必填）、`max_length`（默认 8000，最大 20000） | id/method/url(脱敏)/status/statusText/mimeType/responseHeaders(脱敏，每值≤400)/truncated/totalLength/body（脱敏后 ≤max_length，超出追加 `…(已截断)`）；二进制仅返回 base64Encoded/byteLength/note | 是：响应体与响应头（L2）；敏感字段已脱敏为 `[已脱敏]`（L3 保护） | 8000 / 20000；body ≤20000 字符；`json` 14000 | 无确认 / **已脱敏**（`redactBody`） | R0 | L2 |
| `read_page`（page） | `selector`?、`max_length`?（默认 4000，范围 200–20000） | title、url、text（空白折叠后 ≤max_length）、`elements` ≤80（ref/tag/text≤80/href/type/name/label≤60/placeholder≤60/value≤80/checked/select value+options≤20/id/role）；元素打 `data-petrel-agent-ref` 供后续定位 | 是：页面正文（L1）、URL 原样含 query、input/textarea/select 真实值（L2 formValues；password 框不取值），**全部未脱敏** | 4000 / 20000；`json` 14000 实际硬截断 | 无确认 / 无脱敏 | R0 | L1 |
| `click_element`（page） | `ref` | ok、tag、text≤80；或 error（ref 不存在等） | 是：被点击元素文本（页面数据，量小） | 200 / 1000 | 无确认 / 无脱敏 | R2 | L1 |
| `type_text`（page） | `ref`、`text`、`submit`?（默认 false） | ok、submitted（不回显 text） | 输入 `text` 由模型提供并写入页面，可能为敏感值；输出仅布尔，无敏感数据 | 200 / 1000 | 无确认 / 无脱敏 | R2 | L1 |
| `scroll_page`（page） | `direction`（up/down/top/bottom）、`amount`?（默认 600，范围内 50–5000） | ok、scrollY、pageHeight、viewportHeight | 否（仅滚动几何信息） | 160 / 400 | 无确认 / 无脱敏 | R1 | L1 |
| `wait`（page） | `ms`?（默认 1000，范围 100–10000） | ok、waited | 否 | 60 / 200 | 无确认 / 无脱敏 | R0 | L0 |
| `run_page_script`（page） | `code`（≤20000 字符） | 页面脚本返回值 `JSON.stringify` 后的任意内容；`undefined`→null；超 8 秒返回错误 | 是：可读取 DOM、Cookie、localStorage、全局变量、接口数据，**实际可达 L3**，输出**未脱敏** | 2000 / 20000；`json` 14000 硬截断 | **需确认**（CONFIRM_TOOLS，R3 逐次；确认详情展示 code 前 1200 字符）/ **不脱敏** | R3 | L2 |
| `fill_saved_login`（page） | `username`?、`submit`?（默认 false） | ok、filled、submitted、mode（password/username-only）、usernameFieldFound、passwordFieldFound、url、username、origin；多账号/账号不存在时返回 `candidates[]`（username/origin，最多 12 条）；错误时 error | 是：已保存账号用户名与来源站点（L2 savedUsernames）；**密码明文只在主进程→页面脚本使用，不进入结果/历史/模型**（L3 本地使用） | 400 / 2000 | **需确认**（`fillSavedLogin` 内 `requestConfirm`，逐次确认；`submit:true` 按 R3 语义；无痕拒绝）/ 不返回密码，用户名原样 | R2 | L2 |
| `navigate`（browser） | `url`（http/https） | ok、url；或 error（无效网址/无标签页） | 是：目标 URL 与结果 URL（页面公共数据） | 120 / 400 | **需确认**（CONFIRM_TOOLS，确认详情展示完整 url）/ 无脱敏 | R3 | L1 |
| `open_tab`（browser） | `url` | ok、url；或 error | 是：URL | 120 / 400 | 无确认 / 无脱敏 | R2 | L1 |
| `close_tab`（browser） | 无 | ok；或 error | 否 | 120 / 400 | 无确认 / 无脱敏 | R2 | L1 |
| `switch_tab`（browser） | `index`?（从 1 起）/ `title`? / `url`? | ok、id、title、url；或 error | 是：目标标签页标题/URL（otherTabs） | 200 / 600 | 无确认 / 无脱敏 | R1 | L1 |
| `page_history`（browser） | `action`（back/forward/reload） | ok；或 error | 否 | 120 / 400 | 无确认 / 无脱敏 | R2 | L1 |
| `clear_history`（history） | `range`?（15m/1h/24h/7d/4w/all，默认 all）、`after`?、`before`?、`site`? | ok、deleted、range、since?、before?、site?；或 error | 否（仅返回删除范围与条数，属删除操作元数据） | 200 / 800 | **需确认**（CONFIRM_TOOLS，确认文案含 site/range/after/before）/ 无脱敏 | R3 | L0 |
| `set_theme`（settings） | `mode`（system/light/dark） | ok、theme、dark | 否 | 80 / 300 | 无确认 / 无脱敏 | R1 | L0 |
| `set_language`（settings） | `language`（zh-CN/en-US/system） | ok、language、preference | 否 | 80 / 300 | 无确认 / 无脱敏 | R1 | L0 |
| `set_font`（settings） | `size`?/`standard`?/`serif`?/`sansSerif`?/`monospace`?/`math`? | ok、font（完整字体设置对象） | 否（本地设置，无用户网页数据） | 120 / 400 | 无确认 / 无脱敏 | R1 | L0 |
| `set_adblock`（settings） | `enabled`（boolean） | ok、adblock（开关状态） | 否 | 80 / 300 | 无确认 / 无脱敏 | R1 | L0 |
| `set_performance`（settings） | `hardwareAcceleration`?/`backgroundThrottling`?/`tabSleep`?/`tabSleepMinutes`?（5/15/30/60） | ok、performance 概览、note?（需重启提示） | 否 | 240 / 800 | 无确认 / 无脱敏 | R1 | L0 |
| `set_security`（settings） | `httpsFirst`?/`dnsMode`?/`dnsProvider`?/`dnsCustomUrl`?/`sendDnt`?/`blockThirdPartyCookies`?/`clearOnExit`?/`clearCacheOnExit`?/`clearCookiesOnExit`?/`clearHistoryOnExit`?/`passwordAutofill`?/`passwordSavePrompt`?/`reset`? | ok、security（`agentSecurityState()`：防护开关、DoH 配置、encryptionAvailable、savedPasswords 数量、adblockEnabled、permissionsBlocked 等）；或 error | 是：安全设置全量概览与已保存密码数量（security-overview），不含密码 | 900 / 3000 | 无确认 / 无脱敏 | R2 | L2 |
| `set_bookmark_bar_mode`（settings） | `mode`（home/always/never） | ok、bookmarkBarMode | 否 | 80 / 300 | 无确认 / 无脱敏 | R1 | L0 |
| `zoom_page`（settings） | `action`（in/out/reset） | ok、zoomFactor；或 error | 否 | 100 / 300 | 无确认 / 无脱敏 | R1 | L0 |
| `open_panel`（settings） | `panel`（settings/history/downloads/bookmarks/passwords/ai/translation/engines/about） | ok、panel；或 error | 否 | 80 / 300 | 无确认 / 无脱敏 | R1 | L0 |
| `close_panel`（settings） | 无 | ok、panel | 否 | 80 / 300 | 无确认 / 无脱敏 | R1 | L0 |
| `add_bookmark`（bookmarks） | `url`?、`title`? | ok、url、title（已存在时 `existed:true`）；或 error | 是：书签 URL/标题 | 200 / 800 | 无确认 / 无脱敏 | R2 | L1 |
| `remove_bookmark`（bookmarks） | `url`? | ok、url；或 error | 否（仅回显 URL，归为本地变更元数据） | 120 / 400 | 无确认 / 无脱敏 | R2 | L0 |
| `update_bookmark`（bookmarks） | `url`?、`title`?、`new_url`? | ok、bookmark（title/url）或 `unchanged:true`；或 error | 否（书签元数据回显） | 200 / 800 | 无确认 / 无脱敏 | R2 | L0 |
| `create_bookmark_folder`（bookmarks） | `title`、`parent`? | ok、folder（id/title/path）或 `existed:true`；或 error | 否（文件夹路径回显） | 200 / 800 | 无确认 / 无脱敏 | R2 | L0 |
| `move_bookmark`（bookmarks） | `url`? 或 `folder`?（二选一）、`target`? | ok、type、title、url?、folder 或 `unchanged:true`；或 error | 否（书签/文件夹路径回显） | 160 / 600 | 无确认 / 无脱敏 | R2 | L0 |
| `save_skill`（skills） | `id`?、`name`、`description`?、`sites`?（最长 20 个/各 200 字）、`instructions`（≤8000）、`enabled`? | ok、skill（id/name/sites/enabled）；或 error | 是：技能内容为用户数据；落盘 `skills.bin`（加密），启用后 `instructions` 会注入系统提示并随每步外发 | 300 / 2000 | 无确认 / 无脱敏 | R2 | L2 |
| `delete_skill`（skills） | `id` | ok；或 error | 否 | 80 / 300 | **现状无确认/无脱敏**（元数据 `alwaysConfirm=true`，但未接入 `CONFIRM_TOOLS` 或 `runTool`，当前静默执行） | R3 | L0 |

---

## 3. 本地敏感数据源清单

| 数据源 | 文件位置 / 内存位置 | 存储方式 | 是否加密 | 是否会被发给模型 |
|---|---|---|---|---|
| 密码库 | `userData/passwords.bin`（`passwords.js` `openPasswords`，57-191；index.js:3802 打开） | `safeStorage.encryptStringAsync(JSON)`，`mode 0o600`，tmp + rename 原子写；条目 `{id, origin, username, password, updatedAt}`；加密不可用（或 Linux `basic_text`）时直接抛错拒绝打开 | **是**（系统 safeStorage） | 密码：**否**，只在 `fill_saved_login` 时由主进程解密后经 `pageExec` 注入页面；用户名/来源：**是**，候选列表与结果 `username`/`origin` 发给模型（L2） |
| Agent 会话与元数据 | `userData/agent/conversations/<id>.bin`、`userData/agent/meta.bin`（`agent-store.js`） | `safeStorage.encryptStringAsync(JSON)` + `PBE1` 魔数前缀；异步队列写、tmp + rename、`mode 0o600`；存储截断：最多 `MAX_MESSAGES=200` 条、tool 内容 12000、其他消息 12000（`serializeConversation`，agent.js:883-896） | **是**（不可用时 `encode` 抛错，**不落盘明文**，侧栏提示 `storageWarning`；旧明文 `conversations.json` 仅在加密可用时迁移并删除） | **是**：会话恢复后历史会经 `buildRequest` 再次外发（含页面文本、网络/脚本结果） |
| 技能库 | `userData/agent/skills.bin`（`agent-store.js` `saveSkills`） | 同上（safeStorage + `PBE1`，异步原子写）；旧 `skills.json` 仅在加密可用时迁移删除 | **是** | **是**：匹配/列出的技能正文经 `buildSkillsPrompt()` 注入系统提示；`list_skills` 返回描述与站点 |
| 模型选择 | `userData/agent-model.json`（`agent.js` `loadSelection` 923-934 / `saveSelection` 936-944） | 明文 JSON，`fs.writeFileSync` 同步写；内容 `{providerId, model}` | **否（明文）** | `model` 字段本身作为请求体 `model` 发往提供商；不含密钥 |
| Agent 设置 | `userData/agent-settings.json`（`agent-settings.js` `loadAgentSettings`/`saveAgentSettings`） | 明文 JSON，tmp + rename 同步写；内容 `{maxSteps, contextWindow}` | **否（明文）** | 否（`maxSteps` 控制循环步数上限） |
| AI 提供商配置（密钥） | `userData/ai.bin`、`userData/translation.bin`（`ai.js` `openAI` 517-691，`encrypted-settings.js` `openEncryptedSettings`） | `safeStorage.encryptStringAsync`，`mode 0o600`，tmp + rename；含 `endpoint`/`key`/`models` | **是**；加密不可用时抛错、不落盘 | API key 只作为请求头（`Authorization: Bearer` / `x-api-key` / `x-goog-api-key`）发往配置的 endpoint，不进入 prompt；`endpoint`/模型名发往自身 |
| 网络抓包记录 | 内存：`network-capture.js` `records[]`、`latest Map`（最多 100 条） | 仅 Agent 运行期间 CDP 采集，不落盘；`stop()/detach()` 或页面切换时 `reset()`；响应体不缓存，`get_response_body` 时现取现脱敏 | 不落盘（内存）；内容采集时已脱敏（`[已脱敏]`） | **是**（脱敏后）：`get_network_requests`/`get_response_body` 输出进入历史并外发 |
| Cookie / 站点存储 / 缓存 | Electron `session.fromPartition('persist:petrel')`（index.js:3554）对应 Chromium 用户数据目录；无痕标签使用 `privateSessions.acquire()` 独立内存 session，关闭即释放（index.js:1252/3169） | Chromium 自身 profile 持久化（磁盘）；Electron 默认 Cookie 存储 | 否（Chromium profile，依赖系统磁盘）；无痕 session 不落盘 | Agent 工具不直接读取 Cookie；**间接通道**：网络抓包会捕获 Cookie 头但已 `[已脱敏]`；`run_page_script` 可在页面内读 `document.cookie`/`localStorage` 并**原样**经工具结果外发 |
| 书签 | `userData/bookmarks.json`（index.js:899） | 明文 JSON（`saveBookmarks`） | 否 | **是**：`list_bookmarks` 输出标题/URL/文件夹路径（≤60 条）；`get_browser_state` 返回书签数量；增删改通过工具可写 |
| 浏览历史 | `userData/history.sqlite`（index.js:3544） | SQLite 明文 | 否 | **是**：`search_history` 输出标题/URL/时间（≤30 条）；`clear_history` 可删除 |
| 下载记录 | `userData/downloads.json`（index.js:3744-3746） | 明文 JSON（`createDownloads`） | 否 | 当前**无工具读取**；A4 `list_downloads` 计划接入（L2 `downloads`） |
| 浏览器设置与安全/性能配置 | `userData/security-settings.json`、`performance-settings.json`、`font-settings.json`、`ui-settings.json`、`theme-mode`、`bookmark-bar-mode`、`adblock-settings.json`、`adblock-engine.bin`、`agent-width`、`agent-position`、`i18n` 语言文件 | 明文 JSON/文本/缓存（部分二进制缓存） | 否 | **部分会**：`get_browser_state`、`set_security`、`set_performance`、`set_font`、`set_language`、`set_theme` 等把设置概览返回给模型；不含密钥 |
| 渲染层状态快照 | 内存 `snapshot()`（agent.js:1215-1275）→ IPC `agent:state` | 进程内推送，不落盘 | 不适用 | 否（仅到渲染进程；但包含对话消息、技能、标签页信息，属本地敏感面） |

---

## 4. 当前数据流（Mermaid）

```mermaid
flowchart TD
  U["用户输入<br/>send() 截 8000 字符"] --> MEM[("内存 messages[]<br/>上限 200 条")]
  MEM --> BR["buildRequest()<br/>最近 80 条、从 user 边界截断<br/>tool 内容 truncate(14000)"]
  PAGE["browser.pageInfo()<br/>标题 + 完整 URL + loading<br/>未去敏感参数"] --> SP
  SYS["SYSTEM_PROMPT<br/>14 条规则"] --> SP["buildSystemPrompt()"]
  SKB[("skills.bin<br/>safeStorage 加密")] --> SK["buildSkillsPrompt()<br/>匹配技能≤5 每条≤4000<br/>整段≤12000"]
  SK --> SP
  SP --> BR
  TOOLS["TOOLS 常量<br/>36 个 schema 全量"] --> BR
  BR --> PAYLOAD["请求 payload<br/>system + messages + tools"]
  PAYLOAD -->|"现状：无统一出站闸门 / 无检测脱敏 / 无审计 / 无 token 预算裁剪"| CHAT["ai.js openAI().chat<br/>→ chatAI()"]
  CHAT -->|"fetch POST 到配置 endpoint"| LLM["模型提供商"]
  LLM --> RESP["流式文本 + toolCalls + usage"]
  RESP --> AM["assistant 消息写入 messages"]
  AM -->|"有 toolCalls"| CF{"需要确认？<br/>CONFIRM_TOOLS = run_page_script / clear_history / navigate<br/>fill_saved_login 在 fillSavedLogin 内确认"}
  CF -->|"是"| CONF["侧栏确认条（120s 超时）"] --> RUN["runTool()"]
  CF -->|"否（其余 32 个工具）"| RUN
  RUN --> SRC["数据来源<br/>pageExec 注入脚本（read_page/脚本/登录）<br/>browser.control / browser.snapshot<br/>network-capture（脱敏）<br/>passwords（仅注入）/ skills"]
  NET["network-capture CDP<br/>每步 followPage() attach"] -.-> SRC
  SRC --> OUT["json() 结果<br/>MAX_OUTPUT=14000 硬截断<br/>仅网络脱敏、密码不外发，其余原样"]
  OUT --> TMSG["tool 消息写入 messages<br/>call.result 展示截 600"] --> MEM
  MEM -.-> STORE[("userData/agent/*.bin<br/>safeStorage 加密、截断落盘")]
  MEM -.-> SNAP["snapshot() → agent:state<br/>推送渲染进程（非模型外发）"]
```

**图中标注的现状缺口**：
1. **无统一出站闸门**：`buildRequest` 产出的 payload 直接交给 `service.chat`（agent.js:1595-1596），`ai.js` `chatAI` 内直接 `fetch`（ai.js:490-493），没有 `beforeSend`/payload 扫描（S10/S11 尚未实现）。
2. **历史/技能/系统提示直发**：`messages`、`buildSkillsPrompt()`、`pageInfo()` 的值未脱敏、未分级、未确认；历史中旧工具结果每步重发。
3. **无审计**：无 `agent-audit.js`，确认/拒绝/自动动作均无记录。
4. **无预算裁剪**：只有"最近 80 条"按条数裁剪与 `14000` 字符截断；无 token 预算、无历史折叠、无 artifact 外置、无缓存前缀。

---

## 5. 无遗漏自检

### 5.1 工具表与元数据表比对（TOOL_NAMES 36 个 → 文档工具表）

在仓库根目录执行（Git Bash / POSIX shell）：

```bash
node -e 'const fs=require("fs");const {TOOL_NAMES,TOOL_META}=require("./src/shared/agent-tool-meta.js");const doc=fs.readFileSync("docs/agent-data-flow.md","utf8");const rows=new Map();for(const line of doc.split(/\r?\n/)){const m=/^\|\s*`([a-z_]+)`/.exec(line);if(m)rows.set(m[1],line.split("|").map(s=>s.trim()));}const miss=TOOL_NAMES.filter(n=>!rows.has(n));const bad=TOOL_NAMES.filter(n=>{if(!rows.has(n))return false;const c=rows.get(n);return c[7]!==TOOL_META[n].risk||c[8]!==TOOL_META[n].dataLevel;});console.log("TOOL_NAMES="+TOOL_NAMES.length+", documented="+TOOL_NAMES.filter(n=>rows.has(n)).length+", missing="+JSON.stringify(miss)+", risk/dataLevel mismatch="+JSON.stringify(bad));process.exit(miss.length||bad.length?1:0);'
```

实际执行结果（退出码 0）：

```text
TOOL_NAMES=36, documented=36, missing=[], risk/dataLevel mismatch=[]
```

### 5.2 `agent.js` 的 `TOOLS` 与 `TOOL_NAMES` 双向比对

```bash
node -e 'const fs=require("fs");const src=fs.readFileSync("src/main/agent-tools.js","utf8");const names=[...src.slice(src.indexOf("const TOOLS = ["),src.indexOf("module.exports")).matchAll(/name: '\''([a-z_]+)'\'',/g)].map(m=>m[1]);const meta=require("./src/shared/agent-tool-meta.js");const miss=names.filter(n=>!meta.isKnownTool(n));const extra=meta.TOOL_NAMES.filter(n=>!names.includes(n));console.log("TOOLS="+names.length+", TOOL_NAMES="+meta.TOOL_NAMES.length+", onlyInTOOLS="+JSON.stringify(miss)+", onlyInMeta="+JSON.stringify(extra));process.exit(miss.length||extra.length?1:0);'
```

实际执行结果（退出码 0）：

```text
TOOLS=36, TOOL_NAMES=36, onlyInTOOLS=[], onlyInMeta=[]
```

结论：**36/36 覆盖，无遗漏**；§2 工具表的 `risk`/`dataLevel` 两列与 `src/shared/agent-tool-meta.js` 逐项一致。

---

## 6. 口径差异与缺失通道

### 6.1 "34 个工具"与代码 36 个工具的口径差异

- 计划文档 `agent-todo.md` §1（现状基线行）、§1 Token 成本表（"全部 34 个工具 schema"、"34 个工具 schema"、"全量 34 工具 schema"）、§4 S5（"对 34 个工具穷举判定"）仍写 **34 个**，并按"22 浏览器控制 + 7 页面工具 + 2 网络 + 3 技能"拆分（22+7+2+3=34）。
- 代码事实：`src/main/agent.js` 的 `TOOLS`（94-492 行）实际为 **36 个**；`src/shared/agent-tool-meta.js` 的 `TOOL_META`/`TOOL_NAMES` 也为 **36 个**，二者一一对应（§5 已验证）。
- 差异来源：计划中的"22 浏览器控制"实际上对应 元数据分组 `read`(1: `get_browser_state`) + `settings`(10) + `browser`(5) + `bookmarks`(6) 共 22 个，**漏计了 `history` 分组的 2 个工具**（`search_history`、`clear_history`）；页面 7（`read_page`、`click_element`、`type_text`、`scroll_page`、`wait`、`run_page_script`、`fill_saved_login`）、网络 2、技能 3 与计划一致。22 + 2(history) + 7 + 2 + 3 = **36**。
- 结论：后续策略穷举、工具路由、只读模式裁剪（`READONLY_TOOL_NAMES`）、确认测试一律以 **36 个**为准；`docs/agent-adr.md` D2 已注明该更正。本文件 §2 清单为 36 行。

### 6.2 当前缺失通道 / 缺口（按影响排序）

1. **无统一出站检测与分流**：`buildRequest()` → `service.chat()` 直连，`ai.js` `chatAI`/`openAI().chat` 无 `beforeSend` 钩子；L3 扫描、L2 确认、占位符替换全部缺失。
2. **系统提示中的页面 URL 未去敏**：`buildSystemPrompt()` 拼接 `info.url` 原文（含 query/hash），不符合 L1"去敏感参数的 URL"；每步重发。
3. **历史消息直发且含敏感工具结果**：`read_page`（表单值/正文/URL）、`run_page_script`（可达 cookie/localStorage/token）、`get_browser_state`（全部标签页 URL）、`list_bookmarks`/`search_history`、`list_skills` 结果均原样进入 `messages` 并反复重发；恢复会话后历史同样不经任何检查。
4. **技能正文直发**：`buildSkillsPrompt()` 把 `instructions`（最多 5×4000 字符，整段 12000）原样注入系统提示，属 L2 未确认、未脱敏。
5. **`run_page_script` 输出不脱敏**：R3 确认只能控制"是否执行"，执行后的返回值（可含 L3）直接进模型；确认详情仅展示 code 前 1200 字符。
6. **确认覆盖不足**：现状仅 `run_page_script`/`clear_history`/`navigate`/`fill_saved_login` 4 类确认；元数据中标为 R2/R3 的 `click_element`、`type_text`、`open_tab`、`close_tab`、`page_history`、书签增删改/移动、`set_security`、`save_skill` 及 R3 `delete_skill`（`alwaysConfirm=true`）当前**均无确认**，其中 `delete_skill` 与契约存在直接差距（需在 S7 接入 `resolveDecision` 修复）。
7. **无审计**：确认/拒绝/自动执行与脱敏结果均无记录（S9 待实现）。
8. **无 Token 预算与裁剪**：仅 `MAX_OUTPUT=14000` 字符截断、最近 80 条与 `MAX_MESSAGES=200` 条数限制；`estimateTokens` 仅用于展示/兜底，不驱动裁剪；每步重发 36 个工具 schema、完整系统提示、最近 2 轮及更早的完整工具结果（单轮可达 14000 字符），无 artifact 外置、无历史折叠、无 Prompt Cache 标记。
9. **`fill_saved_login` 返回的已保存用户名（L2）无出站确认**：候选 `candidates[]` 与结果 `username`/`origin` 直接发给模型。
10. **网络脱敏为旧式局部脱敏**：标记为 `[已脱敏]`，规则仅匹配关键词（password/token/cookie/authorization/api key 等），不含邮箱/手机号/证件号/银行卡/地址；尚未抽到统一 `redact.js`（S3/S4 待做）。
11. **工具输出规模口径不一致**：`outputProfile.maxChars` 为 20000 的工具（`read_page`、`run_page_script`、`get_network_requests`、`get_response_body`）实际都会被 `json()` 的 `MAX_OUTPUT=14000` 包裹截断；C1/C2 改写时需统一字符/token 口径。
12. **非 Agent 模型通道旁路**：`translation.js:23` 走的 `ai.translate` → `requestAI`（以及 `generate`/`test`）不经过 `chatAI`，当前无出站检测；S10 需明确其范围或在后续加固。
13. **A 线新数据源尚未接入**：截图、控制台、存储、下载、后台标签页、长期记忆、artifact 展开当前均无代码与通道；按 `agent-todo.md` 强制原则 1，接入前必须先过 S11 出站闸门、C1 预算与 P1/P2 性能上限，并在 `agent-tool-meta.js` 登记 `risk`/`dataLevel`/`outputProfile`，否则按未知工具拒绝。
14. **存储与敏感落盘现状可接受项**：`passwords.bin`、`agent/conversations/*.bin`、`agent/skills.bin`、`ai.bin`、`translation.bin` 均由 `safeStorage` 加密；`agent-model.json` 与 `agent-settings.json` 为明文（仅模型选择与步数/窗口，不含密钥或用户内容），记录备查。


---

## 7. 交付后数据流（当前实现，替代 §4 的缺口说明）

§4 的"现状缺口"已在阶段 1–3、阶段 4–6 中逐项关闭，改造后的真实链路如下：

1. **唯一模型出口与出站闸门**：`agent.js` `buildRequest()` 组装请求后，经 `ai.js` 的 `request.beforeSend`（`createEgressGate`，`agent-egress.js`）统一扫描 `system/messages/tools`：L3 命中脱敏为占位符并阻断、L2 命中进入确认队列（`confirm` 事件 + 侧栏外发预览，超时/拒绝即止、`deniedKeys` 记忆拒绝），其余放行；`ai.js` 仅在 `beforeSend` 之后发起 `fetch`，不会旁路。
2. **预算与路由（C1/C2/C3）**：`planBudget` 分配分段预算（systemSkills 2500 / toolSchemas 3000 / autoContext 1200 / toolResult 800；history ≤ 窗口 30%；request ≤ 窗口 50%），`selectTools` 按意图与最近工具最多选 15 个 schema，`trimToBudget` 按保留优先级裁剪；单次工具结果超过 800 tokens 由 `externalizeToolResult` 外置为 artifact（会话级 ≤20 条 / ≤2MB），消息中只留外置 JSON，模型按需调用 `get_tool_output` 分段读取；稳定前缀 + `systemCachePrefix` 支撑 Anthropic 缓存断点，`cachedTokens` 三协议归一。
3. **会话压缩（A6）**：历史超过历史预算 0.9 阈值时，`agent-compact.js` 保留最近 2 轮并把更早轮次折叠为结构化摘要（每运行最多 2 次摘要、20s 超时、失败回退 `fallbackTrim`），摘要经脱敏与 `beforeSend` 闸门后调用模型，并持久化到会话（`agent-store.js` 白名单校验）。
4. **自动上下文（A2/A3）**：当前页快照摘要与标签页摘要经 `agent-context-assembly.js` 注入系统提示动态段（默认 ≤1.2k tokens，只读模式 600），无痕标签不注入，内容先经统一脱敏。
5. **常驻数据源与记忆（A4/A11）**：控制台/存储/网络/标签/下载由 `context/providers/*` 在 `agentEvents` 事件总线上按需采集（默认 `autoActivate=false`，侧栏打开且未降级时启动、关闭即停，环形缓冲 + ≥250ms 合批）；长期记忆 `agent-memory.js` 入库前脱敏、加密落盘（`userData/agent/memory.bin`），召回每次最多 2 条 ≤120 tokens 并计入预算、经出站闸门；无痕模式不读不写。
6. **截图与视觉（A5）**：`capture_screenshot` 属 R1/L2，必须经出站/动作确认；压缩后 ≤300KB、≤1280 宽，图像块按固定估值计 token，模型不支持视觉时自动降级为文本说明。
7. **运行模式（A8）与降级（P4）**：`RUNTIME_MODE_CAPS` 在 `buildRequest`/`runTool` 裁剪工具集、autoContext 预算、采集与截图能力；`createDegradeController` 依据电量/事件循环延迟/性能优先开关停止采集、缩短缓冲并暴露 `degrade` 状态，硬规则不受降级影响（`hardRulesIntact: true`）。
8. **可观测性（A9）与门禁（P4/C4）**：`agent-trace.js` 记录每任务步骤/决策/token/耗时（脱敏摘要，不落原文）；`tests/evals/` 5 个回归任务 + `baseline.json` 产出 token 与耗时基线，`tests/evals/c4-gate.cjs` 与 `tests/perf/gate.cjs` 分别作为 token 与性能门禁；证据汇总见 `docs/agent-verification.md`、`docs/agent-cost.md` 与 `docs/agent-performance.md`。
