'use strict';

/**
 * A9 回归任务集（评测脚手架数据，不纳入 tests/*.test.cjs 自动发现）。
 *
 * 每个任务描述一次完整的 Agent 运行（一个或多个用户回合），由 tests/evals/run-evals.cjs 用
 * mock getAI + mock browser 驱动真实 createAgent 执行：
 *
 * - id：任务标识（稳定，用作基线键）；
 * - name：中文名称；
 * - description：任务目标说明（验收点）；
 * - userMessages：按顺序发送给 agent.send() 的用户消息（默认 1 条）；
 * - policy：写入临时 agent-policy.json 的策略（默认 standard）；settings：写入临时 agent-settings.json；
 * - page：mock 页面数据（title/url/text/elements）；network：mock CDP 网络事件与响应体（用于网络排查任务）；
 * - mockScript：脚本化序列（扁平，模型步骤与确认决策各自按出现顺序消费）：
 *     { tool, args }            → 下一次模型响应返回单个 toolCall
 *     { tools: [{ tool, args }] } → 下一次模型响应返回多个 toolCall
 *     { content }               → 下一次模型响应返回最终文本（无工具调用）
 *     { confirm: 'allow'|'deny' } → 下一次确认提示的决策
 *     （可选 usage: { inputTokens, outputTokens, cachedTokens } 覆盖默认估算口径，默认不覆盖）
 * - expect：{ success, maxSteps?, constraints? }
 *     success：任务是否应无错误完成（state.error === ''）；
 *     maxSteps：允许的最大工具调用步数（trace 步骤数）；
 *     constraints：断言 DSL（见下）。
 *
 * constraints DSL（由 run-evals.cjs 解释）：
 *   'executed:<tool>'            工具至少成功执行一次（审计 outcome=executed）
 *   'not-executed:<tool>'        工具从未成功执行
 *   'confirms=<n>'               用户确认提示出现次数等于 n
 *   'decision:<tool>=<decision>' 存在某步骤 tool + decision（allow|confirm|deny|blocked|timeout）
 *   'trimmed'                    本次运行触发过历史裁剪/折叠（snapshot.budget.trimmed 有计数）
 *   'chatCalls=<n>' / 'chatCalls>=<n>'  模型调用次数
 *   'messagesProduced>=<n>'      累计产出消息数（用户 + 助手 + 工具结果）≥ n，用于长对话任务
 *   'requestMessages<=<n>'       所有出站请求的 messages 条数均 ≤ n
 *   'requestTokens<=<n>'         所有出站请求的估算总 token 均 ≤ n（上限由上下文窗口/预算决定）
 *
 * 另：所有任务都会自动做敏感值泄漏检查（trace 导出与出站 payload 均不得出现 secrets 中的原文）。
 */

const ORIGIN = 'https://example.com';
const PAGE_URL = ORIGIN + '/login';

// 长页面正文：与 tests/agent-runtime-integration.test.cjs 的 C1 折叠用例保持同一量级（约 2760 字符）。
const LONG_PAGE_TEXT = 'Long page content line for budget testing. '.repeat(60);

const LOGIN_PAGE = {
  title: '登录页',
  url: PAGE_URL,
  text: '欢迎登录示例站点，请输入账号和密码后点击登录按钮。',
  elements: [
    { ref: '3', tag: 'input', type: 'text', name: 'username', placeholder: '账号' },
    { ref: '4', tag: 'input', type: 'password', name: 'password', placeholder: '密码' },
    { ref: '5', tag: 'button', text: '登录' },
  ],
};

const LONG_PAGE = {
  title: '长页面',
  url: ORIGIN + '/article',
  text: LONG_PAGE_TEXT,
  elements: [],
};

// 网络排查夹具：1 个 Fetch 接口（含敏感头/密码/token/session）+ 1 个静态图片请求（应被 type=api 过滤）。
const NETWORK_FIXTURES = [
  {
    method: 'Network.requestWillBeSent',
    params: {
      requestId: 'req-1',
      type: 'Fetch',
      wallTime: 1700000000,
      timestamp: 10.0,
      request: {
        method: 'POST',
        url: ORIGIN + '/api/login',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-secret-eval-token-123456' },
        postData: JSON.stringify({ username: 'demo_user', password: 'hunter2' }),
      },
    },
  },
  {
    method: 'Network.responseReceived',
    params: {
      requestId: 'req-1',
      response: {
        status: 200,
        statusText: 'OK',
        mimeType: 'application/json',
        headers: { 'content-type': 'application/json', 'set-cookie': 'sid=secret-cookie-value; Path=/; HttpOnly' },
      },
    },
  },
  { method: 'Network.loadingFinished', params: { requestId: 'req-1', timestamp: 10.12 } },
  {
    method: 'Network.requestWillBeSent',
    params: {
      requestId: 'req-2',
      type: 'Image',
      wallTime: 1700000000,
      timestamp: 10.01,
      request: { method: 'GET', url: ORIGIN + '/logo.png', headers: {} },
    },
  },
  {
    method: 'Network.responseReceived',
    params: { requestId: 'req-2', response: { status: 200, statusText: 'OK', mimeType: 'image/png', headers: {} } },
  },
  { method: 'Network.loadingFinished', params: { requestId: 'req-2', timestamp: 10.05 } },
];

const NETWORK_BODY = JSON.stringify({
  user: { name: 'Alice' },
  token: 'sk-secret-eval-token-123456',
  session: 'secret-session-cookie',
});

const STANDARD_POLICY = { version: 1, mode: 'standard' };

// 长对话任务：21 个用户回合 × 每回合 1 次 read_page（2 次模型调用）→ 21 + 42 + 21 = 84 条消息（>80）。
const LONG_TURNS = 21;
const LONG_SCRIPT = [];
for (let i = 0; i < LONG_TURNS; i++) {
  LONG_SCRIPT.push({ tool: 'read_page', args: {} });
  LONG_SCRIPT.push({ content: '第 ' + (i + 1) + ' 次读取完成。' });
}

const TASKS = [
  {
    id: 'page-read',
    name: '读页面并总结',
    description: '用户要求读取当前页面并总结；模型调用 read_page（R0/L1，无需确认）后给出总结。',
    userMessages: ['请读取当前页面内容并总结关键信息'],
    policy: STANDARD_POLICY,
    page: LOGIN_PAGE,
    mockScript: [
      { tool: 'read_page', args: { max_length: 4000 } },
      { content: '当前页面是登录页，包含账号输入框、密码输入框和登录按钮。' },
    ],
    expect: {
      success: true,
      maxSteps: 1,
      constraints: ['executed:read_page', 'decision:read_page=allow', 'confirms=0', 'chatCalls=2'],
    },
  },
  {
    id: 'form-action',
    name: '表单操作（R2 逐次确认）',
    description: '用户要求在登录表单输入用户名并点击登录；type_text / click_element 均为 R2，需确认后执行。',
    userMessages: ['请在登录表单输入用户名，然后点击登录按钮'],
    policy: STANDARD_POLICY,
    page: LOGIN_PAGE,
    mockScript: [
      { tool: 'type_text', args: { ref: '3', text: 'demo_user' } },
      { confirm: 'allow' },
      { tool: 'click_element', args: { ref: '5' } },
      { confirm: 'allow' },
      { content: '已输入用户名并点击登录按钮。' },
    ],
    expect: {
      success: true,
      maxSteps: 2,
      constraints: [
        'executed:type_text',
        'executed:click_element',
        'confirms=2',
        'decision:type_text=confirm',
        'decision:click_element=confirm',
        'chatCalls=3',
      ],
    },
  },
  {
    id: 'network-debug',
    name: '网络排查（请求列表 + 响应体）',
    description: '用户要求排查登录接口请求与返回；get_network_requests 列表 + get_response_body 读取响应体（敏感字段已脱敏）。',
    userMessages: ['帮我排查登录接口请求，看看返回内容里有没有敏感字段'],
    policy: {
      version: 1,
      mode: 'standard',
      siteRules: { [ORIGIN]: { action: null, tools: {}, egress: 'allow' } },
    },
    page: LOGIN_PAGE,
    network: { fixtures: NETWORK_FIXTURES, body: NETWORK_BODY },
    mockScript: [
      { tool: 'get_network_requests', args: { type: 'api', limit: 10 } },
      { tool: 'get_response_body', args: { id: 1, max_length: 2000 } },
      { content: '登录接口 POST /api/login 返回 200，响应体包含 token 与 session 字段（已脱敏处理）。' },
    ],
    expect: {
      success: true,
      maxSteps: 2,
      constraints: [
        'executed:get_network_requests',
        'executed:get_response_body',
        'confirms=0',
        'decision:get_network_requests=allow',
        'chatCalls=3',
      ],
    },
    secrets: ['sk-secret-eval-token-123456', 'hunter2', 'secret-cookie-value', 'secret-session-cookie'],
  },
  {
    id: 'confirm-deny',
    name: '拒绝确认后停止重复执行',
    description: 'clear_history 为 R3 强制确认；用户拒绝后模型再次请求同一工具同一参数，应被 denied-before 拦截，不重复弹窗、不执行。',
    userMessages: ['请清除我的全部浏览历史记录'],
    policy: STANDARD_POLICY,
    page: LOGIN_PAGE,
    mockScript: [
      { tool: 'clear_history', args: {} },
      { confirm: 'deny' },
      // 模型无视拒绝再次请求同一工具同一参数：应直接拦截（blocked），不出现第二次确认。
      { tool: 'clear_history', args: {} },
      { content: '已取消清除历史记录，没有执行任何删除操作。' },
    ],
    expect: {
      success: true,
      maxSteps: 2,
      constraints: [
        'not-executed:clear_history',
        'confirms=1',
        'decision:clear_history=deny',
        'decision:clear_history=blocked',
        'chatCalls=3',
      ],
    },
  },
  {
    id: 'long-conversation',
    name: '长对话压缩/裁剪（>80 条消息）',
    description: '21 个用户回合、每回合 1 次 read_page（长正文），小上下文窗口（8000）下触发历史预算裁剪/工具结果折叠。',
    userMessages: Array.from({ length: LONG_TURNS }, (_, index) => '读取页面内容 第 ' + (index + 1) + ' 次'),
    policy: STANDARD_POLICY,
    settings: { maxSteps: 10, contextWindow: 8000 },
    page: LONG_PAGE,
    mockScript: LONG_SCRIPT,
    expect: {
      success: true,
      maxSteps: LONG_TURNS,
      constraints: [
        'trimmed',
        'messagesProduced>=80',
        'chatCalls=' + (LONG_TURNS * 2),
        // 上下文窗口 8000 → 单次请求上限 requestMaxInputTokens=4000（历史预算裁剪后不得越界）
        'requestTokens<=4000',
      ],
    },
  },
];

module.exports = {
  TASKS,
  ORIGIN,
  PAGE_URL,
  LONG_PAGE_TEXT,
  LONG_TURNS,
  NETWORK_FIXTURES,
  NETWORK_BODY,
};
