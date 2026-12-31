'use strict';

// C1 Token 预算管理器单测：估算 / 校准系数 / 预算分配 / 确定性裁剪（配对合法性）/ 任务累计预算 / 校准器 / 性能。
const assert = require('node:assert');
const {
  FALLBACK_CONTEXT_WINDOW,
  MIN_PLAN_CONTEXT_WINDOW,
  DEFAULT_SYSTEM_CORE_CHARS,
  DEFAULT_BUDGET_CONFIG,
  estimateTextTokens,
  estimateTokens,
  estimateRequestTokens,
  planBudget,
  trimToBudget,
  createTaskBudget,
  normalizeBudgetConfig,
  createUsageCalibrator,
} = require('../src/main/agent-budget');
const { TOKEN_BUDGET, TOKEN_BUDGET_BOUNDS } = require('../src/shared/agent-budget');

const SEGMENTS = Object.freeze({ systemSkills: 2500, toolSchemas: 3000, autoContext: 1200, toolResult: 800 });

function userMsg(text) {
  return { role: 'user', content: text };
}

// 一轮完整工具调用：user → assistant(toolCalls) → tool → assistant(最终回答)
function toolRound(index, options = {}) {
  const id = 'call-' + index;
  const name = options.name || 'read_page';
  const toolMessage = {
    role: 'tool',
    toolCallId: id,
    name,
    content: options.content !== undefined ? options.content : '页面正文'.repeat(50),
  };
  if (options.artifactId !== undefined) toolMessage.artifactId = options.artifactId;
  if (options.truncated) toolMessage.truncated = true;
  if (options.omitToolName) delete toolMessage.name;
  return [
    userMsg(options.user !== undefined ? options.user : '第 ' + index + ' 轮：请读取页面'),
    { role: 'assistant', content: '', toolCalls: [{ id, name, arguments: { limit: 4000 } }] },
    toolMessage,
    { role: 'assistant', content: options.answer !== undefined ? options.answer : '这是第 ' + index + ' 轮的回答。' },
  ];
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

// 协议配对合法性断言：
// - 每条 tool 消息之前必须存在带同 toolCallId 的 assistant.toolCalls（被保留的 assistant 内）；
// - user 消息之前不得残留未配对的 assistant.toolCalls；
// - 末尾未配对的 toolCalls 只允许出现在最后一条 assistant（模型正在等待工具结果）。
function assertPairing(messages, label = '') {
  const callIndex = new Map();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
      for (const call of message.toolCalls) callIndex.set(call.id, i);
    } else if (message.role === 'tool') {
      assert.ok(callIndex.has(message.toolCallId), `${label}: tool ${message.toolCallId} 缺少配对的 assistant.toolCalls`);
      assert.ok(callIndex.get(message.toolCallId) < i, `${label}: tool ${message.toolCallId} 出现在 assistant 调用之前`);
    } else if (message.role === 'user' || message.role === 'summary' || message.summary === true) {
      const pending = new Set();
      for (let k = 0; k < i; k++) {
        const prev = messages[k];
        if (prev.role === 'assistant' && Array.isArray(prev.toolCalls)) {
          for (const call of prev.toolCalls) pending.add(call.id);
        } else if (prev.role === 'tool') {
          pending.delete(prev.toolCallId);
        }
      }
      assert.strictEqual(pending.size, 0, `${label}: user/summary 之前存在未配对的 assistant.toolCalls: ${[...pending].join(',')}`);
    }
  }
  const pending = new Set();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
      for (const call of message.toolCalls) pending.add(call.id);
    } else if (message.role === 'tool') {
      pending.delete(message.toolCallId);
    }
  }
  if (pending.size) {
    const last = messages[messages.length - 1];
    assert.ok(last && last.role === 'assistant' && Array.isArray(last.toolCalls), `${label}: 未配对 toolCalls 只能留在最后一条等待结果的 assistant`);
    for (const id of pending) {
      assert.ok(last.toolCalls.some(call => call.id === id), `${label}: 未配对 toolCalls(${id}) 必须属于最后一条 assistant`);
    }
  }
}

function assertEstimateMatches(request, options) {
  const expected = estimateRequestTokens(request, options);
  return expected;
}

// ---------------------------------------------------------------------------
// 1. 估算：文本 / 任意值 / 校准系数 / 边界输入
// ---------------------------------------------------------------------------

function testEstimate() {
  // 文本：纯中文、纯英文、混合、标点、空
  assert.strictEqual(estimateTextTokens(''), 0);
  assert.strictEqual(estimateTextTokens('你好世界'), 4);
  assert.strictEqual(estimateTextTokens('abcdefgh'), 2);
  assert.strictEqual(estimateTextTokens('abcdefghi'), 3);
  assert.strictEqual(estimateTextTokens('你好abcd'), 3);
  assert.strictEqual(estimateTextTokens('，。！？'), 4);
  assert.strictEqual(estimateTextTokens('a'), 1);
  // 非字符串安全返回 0
  assert.strictEqual(estimateTextTokens(null), 0);
  assert.strictEqual(estimateTextTokens(undefined), 0);
  assert.strictEqual(estimateTextTokens(123), 0);
  assert.strictEqual(estimateTextTokens({ a: 1 }), 0);

  // 校准系数与字符类别配置覆盖（顶层或 estimate 子对象）
  assert.strictEqual(estimateTextTokens('你好世界', { calibration: 1.5 }), 6);
  assert.strictEqual(estimateTextTokens('abcdefgh', { calibration: 1.5 }), 3);
  assert.strictEqual(estimateTextTokens('你好世界', { estimate: { calibration: 1.5 } }), 6);
  assert.strictEqual(estimateTextTokens('你好世界', { estimate: { cjkPerToken: 2 } }), 2);
  assert.strictEqual(estimateTextTokens('abcdefgh', { latinCharsPerToken: 2 }), 4);
  assert.strictEqual(estimateTextTokens('αβγδ'), 1); // 其他字符默认 4 字符/token
  assert.strictEqual(estimateTextTokens('αβγδ', { otherCharsPerToken: 2 }), 2);
  // 非法配置回退契约默认
  assert.strictEqual(estimateTextTokens('你好世界', { calibration: -1, cjkPerToken: 0, latinCharsPerToken: NaN }), 4);
  assert.strictEqual(estimateTextTokens('你好世界', { calibration: 'x' }), 4);
  assert.strictEqual(estimateTextTokens('你好世界', null), 4);

  // 任意值：小常量、字符串、对象/数组（与一次 JSON.stringify 后扫描一致）
  assert.strictEqual(estimateTokens(undefined), 0);
  assert.strictEqual(estimateTokens(null), 1);
  assert.strictEqual(estimateTokens(true), 1);
  assert.strictEqual(estimateTokens(false), 1);
  assert.strictEqual(estimateTokens(42), 2);
  assert.strictEqual(estimateTokens(3.14159), 2);
  assert.strictEqual(estimateTokens('hello world'), estimateTextTokens('hello world'));
  assert.strictEqual(estimateTokens('hello world', { calibration: 2 }), estimateTextTokens('hello world', { calibration: 2 }));
  const object = { a: 1, b: '中文', c: [1, 2, 3], d: { nested: true } };
  assert.strictEqual(estimateTokens(object), estimateTextTokens(JSON.stringify(object)));
  const array = ['x'.repeat(100), '中文'.repeat(10)];
  assert.strictEqual(estimateTokens(array), estimateTextTokens(JSON.stringify(array)));
  assert.strictEqual(estimateTokens([]), estimateTextTokens('[]'));

  // 异常输入不抛异常：循环引用、超深对象、BigInt、抛错 getter、函数/Symbol
  const cyclic = { name: '循环', list: [1, 2] };
  cyclic.self = cyclic;
  const cyclicTokens = estimateTokens(cyclic);
  assert.ok(Number.isFinite(cyclicTokens) && cyclicTokens > 0);
  const cyclicArray = [];
  cyclicArray.push(cyclicArray);
  assert.ok(Number.isFinite(estimateTokens(cyclicArray)) && estimateTokens(cyclicArray) > 0);

  const deep = [];
  let cursor = deep;
  for (let i = 0; i < 6000; i++) {
    const next = [];
    cursor.push(next);
    cursor = next;
  }
  const deepTokens = estimateTokens(deep);
  assert.ok(Number.isFinite(deepTokens) && deepTokens >= 0);

  assert.ok(Number.isFinite(estimateTokens({ big: 10n })) && estimateTokens({ big: 10n }) > 0);
  assert.ok(Number.isFinite(estimateTokens({ run() {} })) && estimateTokens({ run() {} }) > 0); // 函数属性被忽略，对象仍可估算
  const throwing = { get bad() { throw new Error('getter'); }, ok: 'good' };
  assert.ok(Number.isFinite(estimateTokens(throwing)) && estimateTokens(throwing) > 0);
  assert.strictEqual(estimateTokens(() => {}), 0);
  assert.strictEqual(estimateTokens(Symbol('s')), 0);
  assert.strictEqual(estimateTokens(10n), estimateTextTokens('10'));
}

// ---------------------------------------------------------------------------
// 2. estimateRequestTokens 分段估算
// ---------------------------------------------------------------------------

function testEstimateRequest() {
  const zeros = { system: 0, tools: 0, messages: 0, total: 0 };
  assert.deepStrictEqual(estimateRequestTokens(), zeros);
  assert.deepStrictEqual(estimateRequestTokens(null), zeros);
  assert.deepStrictEqual(estimateRequestTokens({}), zeros);
  assert.deepStrictEqual(estimateRequestTokens({ system: '', messages: [], tools: [] }), zeros);
  assert.deepStrictEqual(estimateRequestTokens({ system: undefined, messages: undefined, tools: undefined }), zeros);
  assert.deepStrictEqual(estimateRequestTokens({ system: 'abc' }), { system: 1, tools: 0, messages: 0, total: 1 });
  assert.deepStrictEqual(estimateRequestTokens({ messages: [null, undefined, { role: 'user', content: '' }] }), zeros);

  const system = '系统提示：' + '规则内容。'.repeat(20);
  const tools = [
    { name: 'read_page', description: '读取当前页面正文与可交互元素', parameters: { type: 'object', properties: { limit: { type: 'number' } }, required: [] } },
    { name: 'click_element', description: '点击元素', parameters: { type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'] } },
  ];
  const messages = [
    { role: 'user', content: '请读取当前页面' },
    { role: 'assistant', content: '好的', toolCalls: [{ id: 'call-1', name: 'read_page', arguments: { limit: 4000 } }] },
    { role: 'tool', toolCallId: 'call-1', name: 'read_page', content: '页面正文'.repeat(50) },
    { role: 'assistant', content: '页面介绍……' },
  ];
  const estimate = estimateRequestTokens({ system, tools, messages });
  const expectedSystem = estimateTextTokens(system);
  const expectedTools = tools.reduce((sum, tool) => sum
    + estimateTextTokens(tool.name)
    + estimateTextTokens(tool.description)
    + estimateTextTokens(JSON.stringify(tool.parameters)), 0);
  const expectedMessages = estimateTextTokens(messages[0].content)
    + estimateTextTokens(messages[1].content) + estimateTextTokens('read_page') + estimateTextTokens(JSON.stringify({ limit: 4000 }))
    + estimateTextTokens('read_page') + estimateTextTokens(messages[2].content)
    + estimateTextTokens(messages[3].content);
  assert.deepStrictEqual(estimate, {
    system: expectedSystem,
    tools: expectedTools,
    messages: expectedMessages,
    total: expectedSystem + expectedTools + expectedMessages,
  });

  // toolCalls.arguments 为 JSON 字符串时按文本估算；缺失 name/content 安全为 0
  const stringArgs = estimateRequestTokens({
    messages: [{ role: 'assistant', content: '', toolCalls: [{ id: 'x', name: 'read_page', arguments: '{"limit":10}' }] }],
  });
  assert.deepStrictEqual(stringArgs, {
    system: 0,
    tools: 0,
    messages: estimateTextTokens('read_page') + estimateTextTokens('{"limit":10}'),
    total: estimateTextTokens('read_page') + estimateTextTokens('{"limit":10}'),
  });
  assert.strictEqual(estimateRequestTokens({ messages: [{ role: 'assistant' }] }).messages, 0);
  assert.strictEqual(estimateRequestTokens({ messages: [{ role: 'tool' }] }).messages, 0);

  // 校准系数作用于全部段
  const calibrated = estimateRequestTokens({ system, tools, messages }, { calibration: 1.2 });
  const calibratedSystem = estimateTextTokens(system, { calibration: 1.2 });
  assert.strictEqual(calibrated.system, calibratedSystem);
  const calibratedExpected = estimateRequestTokens({ system, tools, messages });
  assert.ok(calibrated.total > calibratedExpected.total);
  assert.strictEqual(calibrated.total, calibrated.system + calibrated.tools + calibrated.messages);
}

// ---------------------------------------------------------------------------
// 3. 预算配置与 planBudget
// ---------------------------------------------------------------------------

function testNormalizeBudgetConfig() {
  const defaults = normalizeBudgetConfig();
  assert.deepStrictEqual(defaults, {
    taskMaxInputTokens: 300000,
    requestMaxInputTokens: null,
    historyMaxTokens: null,
    historyWindowRatio: 0.3,
    segments: { toolResult: 800, autoContext: 1200 },
  });
  assert.deepStrictEqual(normalizeBudgetConfig(null), defaults);
  assert.deepStrictEqual(normalizeBudgetConfig('bad'), defaults);
  assert.deepStrictEqual(normalizeBudgetConfig(DEFAULT_BUDGET_CONFIG), defaults);

  // DEFAULT_BUDGET_CONFIG 冻结且与契约一致
  assert.ok(Object.isFrozen(DEFAULT_BUDGET_CONFIG));
  assert.ok(Object.isFrozen(DEFAULT_BUDGET_CONFIG.segments));
  assert.strictEqual(DEFAULT_BUDGET_CONFIG.taskMaxInputTokens, TOKEN_BUDGET.task.defaultMaxInputTokens);
  assert.strictEqual(DEFAULT_BUDGET_CONFIG.requestMaxInputTokens, null);
  assert.strictEqual(DEFAULT_BUDGET_CONFIG.historyMaxTokens, null);
  assert.strictEqual(DEFAULT_BUDGET_CONFIG.segments.toolResult, TOKEN_BUDGET.segments.toolResult);
  assert.strictEqual(DEFAULT_BUDGET_CONFIG.segments.autoContext, TOKEN_BUDGET.segments.autoContext);
  assert.strictEqual(DEFAULT_BUDGET_CONFIG.historyWindowRatio, TOKEN_BUDGET.history.maxWindowRatio);

  // 合法覆盖
  const partial = normalizeBudgetConfig({
    taskMaxInputTokens: 500000,
    requestMaxInputTokens: 80000,
    historyMaxTokens: 50000,
    historyWindowRatio: 0.2,
    segments: { toolResult: 1500, autoContext: 2000 },
  });
  assert.deepStrictEqual(partial, {
    taskMaxInputTokens: 500000,
    requestMaxInputTokens: 80000,
    historyMaxTokens: 50000,
    historyWindowRatio: 0.2,
    segments: { toolResult: 1500, autoContext: 2000 },
  });

  // 边界值：恰好等于上下限合法，越界/非整数/类型不符回退默认
  const task = TOKEN_BUDGET_BOUNDS.maxTaskInputTokens;
  assert.strictEqual(normalizeBudgetConfig({ taskMaxInputTokens: task.min }).taskMaxInputTokens, task.min);
  assert.strictEqual(normalizeBudgetConfig({ taskMaxInputTokens: task.max }).taskMaxInputTokens, task.max);
  for (const bad of [task.min - 1, task.max + 1, 0, -1, 300000.5, '300000', NaN, Infinity, null]) {
    assert.strictEqual(normalizeBudgetConfig({ taskMaxInputTokens: bad }).taskMaxInputTokens, 300000, 'taskMaxInputTokens=' + String(bad));
  }
  const request = TOKEN_BUDGET_BOUNDS.maxRequestInputTokens;
  assert.strictEqual(normalizeBudgetConfig({ requestMaxInputTokens: request.min }).requestMaxInputTokens, request.min);
  assert.strictEqual(normalizeBudgetConfig({ requestMaxInputTokens: request.max }).requestMaxInputTokens, request.max);
  for (const bad of [request.min - 1, request.max + 1, 0, -5, 64000.5, '64000', NaN]) {
    assert.strictEqual(normalizeBudgetConfig({ requestMaxInputTokens: bad }).requestMaxInputTokens, null, 'requestMaxInputTokens=' + String(bad));
  }
  const toolResult = TOKEN_BUDGET_BOUNDS.toolResultTokens;
  assert.strictEqual(normalizeBudgetConfig({ segments: { toolResult: toolResult.min } }).segments.toolResult, toolResult.min);
  assert.strictEqual(normalizeBudgetConfig({ segments: { toolResult: toolResult.max } }).segments.toolResult, toolResult.max);
  for (const bad of [toolResult.min - 1, toolResult.max + 1, 800.5, '800', -1]) {
    assert.strictEqual(normalizeBudgetConfig({ segments: { toolResult: bad } }).segments.toolResult, 800, 'toolResult=' + String(bad));
  }
  const autoContext = TOKEN_BUDGET_BOUNDS.autoContextTokens;
  assert.strictEqual(normalizeBudgetConfig({ segments: { autoContext: autoContext.min } }).segments.autoContext, autoContext.min);
  assert.strictEqual(normalizeBudgetConfig({ segments: { autoContext: autoContext.max } }).segments.autoContext, autoContext.max);
  for (const bad of [autoContext.min - 1, autoContext.max + 1, 1200.5, '1200', 0]) {
    assert.strictEqual(normalizeBudgetConfig({ segments: { autoContext: bad } }).segments.autoContext, 1200, 'autoContext=' + String(bad));
  }
  assert.strictEqual(normalizeBudgetConfig({ historyMaxTokens: 100 }).historyMaxTokens, 100);
  assert.strictEqual(normalizeBudgetConfig({ historyMaxTokens: 2000000 }).historyMaxTokens, 2000000);
  for (const bad of [99, 2000001, 0, -100, 50000.5, '50000', NaN]) {
    assert.strictEqual(normalizeBudgetConfig({ historyMaxTokens: bad }).historyMaxTokens, null, 'historyMaxTokens=' + String(bad));
  }
  const ratio = TOKEN_BUDGET_BOUNDS.historyWindowRatio;
  assert.strictEqual(normalizeBudgetConfig({ historyWindowRatio: ratio.min }).historyWindowRatio, ratio.min);
  assert.strictEqual(normalizeBudgetConfig({ historyWindowRatio: ratio.max }).historyWindowRatio, ratio.max);
  for (const bad of [ratio.min - 0.01, ratio.max + 0.01, 0, -1, '0.2', NaN, Infinity]) {
    assert.strictEqual(normalizeBudgetConfig({ historyWindowRatio: bad }).historyWindowRatio, 0.3, 'historyWindowRatio=' + String(bad));
  }
  // segments 非对象安全回退
  assert.deepStrictEqual(normalizeBudgetConfig({ segments: null }).segments, { toolResult: 800, autoContext: 1200 });
  // 不修改入参
  const input = { taskMaxInputTokens: 10, segments: { toolResult: 99999 } };
  const before = clone(input);
  normalizeBudgetConfig(input);
  assert.deepStrictEqual(input, before);
}

function testPlanBudget() {
  // 128k 默认预算
  const plan = planBudget({ contextWindow: 128000 });
  assert.strictEqual(plan.kind, 'chat');
  assert.strictEqual(plan.contextWindow, 128000);
  assert.strictEqual(plan.contextWindowFallback, false);
  assert.deepStrictEqual(plan.segments, { systemSkills: 2500, toolSchemas: 3000, autoContext: 1200, toolResult: 800 });
  assert.strictEqual(plan.historyMaxTokens, 38400);
  assert.strictEqual(plan.requestMaxInputTokens, 64000);
  assert.strictEqual(plan.taskMaxInputTokens, 300000);
  assert.strictEqual(plan.recentFullToolRounds, 2);
  assert.deepStrictEqual(plan.skills, { maxInjected: 3, maxCharsPerSkill: 1500 });
  assert.deepStrictEqual(plan.toolRouting, { maxTools: 15 });
  assert.strictEqual(plan.warnRatio, 0.8);
  assert.strictEqual(plan.pauseRatio, 1);
  // 其它窗口按比例推导
  const plan200k = planBudget({ contextWindow: 200000, kind: 'task' });
  assert.strictEqual(plan200k.kind, 'task');
  assert.strictEqual(plan200k.historyMaxTokens, 60000);
  assert.strictEqual(plan200k.requestMaxInputTokens, 100000);
  assert.strictEqual(planBudget({ contextWindow: 131072 }).historyMaxTokens, Math.floor(131072 * 0.3 + 1e-9));
  assert.ok(Object.isFrozen(TOKEN_BUDGET.trimPriority));

  // 缺失/非法窗口 → 回退 128000 并在返回中体现
  assert.strictEqual(FALLBACK_CONTEXT_WINDOW, 128000);
  assert.strictEqual(MIN_PLAN_CONTEXT_WINDOW, 1000);
  for (const bad of [undefined, null, 0, -100, 500, 999, NaN, Infinity, -Infinity, '128000', {}, []]) {
    const fallback = planBudget({ contextWindow: bad });
    assert.strictEqual(fallback.contextWindow, 128000, 'contextWindow=' + String(bad));
    assert.strictEqual(fallback.contextWindowFallback, true);
    assert.strictEqual(fallback.historyMaxTokens, 38400);
    assert.strictEqual(fallback.requestMaxInputTokens, 64000);
  }
  const noArgs = planBudget();
  assert.strictEqual(noArgs.kind, 'chat');
  assert.strictEqual(noArgs.contextWindow, 128000);
  assert.strictEqual(noArgs.contextWindowFallback, true);
  assert.strictEqual(planBudget(null).contextWindowFallback, true);

  // config 覆盖（合法）
  const configured = planBudget({
    contextWindow: 128000,
    config: {
      taskMaxInputTokens: 500000,
      requestMaxInputTokens: 80000,
      historyMaxTokens: 50000,
      segments: { toolResult: 1500, autoContext: 2000 },
    },
  });
  assert.strictEqual(configured.taskMaxInputTokens, 500000);
  assert.strictEqual(configured.requestMaxInputTokens, 80000);
  assert.strictEqual(configured.historyMaxTokens, 50000);
  assert.deepStrictEqual(configured.segments, { systemSkills: 2500, toolSchemas: 3000, autoContext: 2000, toolResult: 1500 });
  // config 的 historyWindowRatio
  assert.strictEqual(planBudget({ contextWindow: 128000, config: { historyWindowRatio: 0.2 } }).historyMaxTokens, 25600);
  // config 越界全部回退默认
  const invalidConfig = planBudget({
    contextWindow: 128000,
    config: {
      taskMaxInputTokens: 1,
      requestMaxInputTokens: 10,
      historyMaxTokens: 5,
      historyWindowRatio: 0.9,
      segments: { toolResult: 99999, autoContext: 1 },
    },
  });
  assert.strictEqual(invalidConfig.taskMaxInputTokens, 300000);
  assert.strictEqual(invalidConfig.requestMaxInputTokens, 64000);
  assert.strictEqual(invalidConfig.historyMaxTokens, 38400);
  assert.deepStrictEqual(invalidConfig.segments, { systemSkills: 2500, toolSchemas: 3000, autoContext: 1200, toolResult: 800 });

  // overrides 覆盖 segments/request/history/task/recentFullToolRounds
  const overridden = planBudget({
    contextWindow: 128000,
    overrides: {
      segments: { systemSkills: 2000, toolSchemas: 2500, autoContext: 900, toolResult: 600 },
      requestMaxInputTokens: 70000,
      historyMaxTokens: 40000,
      taskMaxInputTokens: 400000,
      recentFullToolRounds: 1,
    },
  });
  assert.deepStrictEqual(overridden.segments, { systemSkills: 2000, toolSchemas: 2500, autoContext: 900, toolResult: 600 });
  assert.strictEqual(overridden.requestMaxInputTokens, 70000);
  assert.strictEqual(overridden.historyMaxTokens, 40000);
  assert.strictEqual(overridden.taskMaxInputTokens, 400000);
  assert.strictEqual(overridden.recentFullToolRounds, 1);
  assert.strictEqual(planBudget({ contextWindow: 128000, overrides: { recentFullToolRounds: 0 } }).recentFullToolRounds, 0);

  // overrides 越界回退（有 config 时回退到 config 值）
  const badOverrides = planBudget({
    contextWindow: 128000,
    overrides: {
      segments: { systemSkills: -1, toolSchemas: 0, autoContext: 10, toolResult: 99999 },
      requestMaxInputTokens: 10,
      historyMaxTokens: 1,
      taskMaxInputTokens: 1e9,
      recentFullToolRounds: -2,
    },
  });
  assert.deepStrictEqual(badOverrides.segments, { systemSkills: 2500, toolSchemas: 3000, autoContext: 1200, toolResult: 800 });
  assert.strictEqual(badOverrides.requestMaxInputTokens, 64000);
  assert.strictEqual(badOverrides.historyMaxTokens, 38400);
  assert.strictEqual(badOverrides.taskMaxInputTokens, 300000);
  assert.strictEqual(badOverrides.recentFullToolRounds, 2);
  const fallbackToConfig = planBudget({
    contextWindow: 128000,
    config: { segments: { toolResult: 1500 } },
    overrides: { segments: { toolResult: 50, autoContext: 9999 } },
  });
  assert.deepStrictEqual(fallbackToConfig.segments, { systemSkills: 2500, toolSchemas: 3000, autoContext: 1200, toolResult: 1500 });
  // overrides 优先于 config
  const overrideWins = planBudget({
    contextWindow: 128000,
    config: { segments: { toolResult: 1500, autoContext: 2000 } },
    overrides: { segments: { toolResult: 600, autoContext: 800 } },
  });
  assert.strictEqual(overrideWins.segments.toolResult, 600);
  assert.strictEqual(overrideWins.segments.autoContext, 800);
}

// ---------------------------------------------------------------------------
// 4. trimToBudget
// ---------------------------------------------------------------------------

function testTrimEdges() {
  const plan = planBudget({ contextWindow: 128000 });
  const emptyResult = trimToBudget(undefined, undefined);
  assert.deepStrictEqual(emptyResult.request, { system: '', messages: [], tools: [] });
  assert.deepStrictEqual(emptyResult.estimate, { system: 0, tools: 0, messages: 0, total: 0 });
  assert.deepStrictEqual(emptyResult.trimmed, {
    removedTurns: 0,
    foldedToolResults: 0,
    truncatedSystem: false,
    truncatedMessages: 0,
    droppedTools: [],
  });
  assert.strictEqual(emptyResult.withinBudget, true);

  const emptyObject = trimToBudget({}, plan);
  assert.deepStrictEqual(emptyObject.request, { system: '', messages: [], tools: [] });
  assert.strictEqual(emptyObject.withinBudget, true);

  // 输出结构固定为 { system, messages, tools }，不携带入参多余字段
  const extra = trimToBudget({ system: 'x', messages: [], tools: [], extra: 1, contextWindow: 999999 }, plan);
  assert.deepStrictEqual(Object.keys(extra.request).sort(), ['messages', 'system', 'tools']);
  assert.strictEqual('extra' in extra.request, false);

  // budget 可直接传 planBudget 的入参（{ contextWindow }）
  const viaInput = trimToBudget({ system: 'abcd', messages: [], tools: [] }, { contextWindow: 128000 });
  assert.strictEqual(viaInput.estimate.system, 1);
  assert.strictEqual(viaInput.withinBudget, true);

  // 预算内小请求原样保留
  const small = {
    system: '系统核心：规则。'.repeat(20),
    tools: [{ name: 'read_page', description: '读取页面', parameters: { type: 'object', properties: {} } }],
    messages: [userMsg('你好'), ...toolRound(1)],
  };
  const before = clone(small);
  const smallResult = trimToBudget(small, plan);
  assert.deepStrictEqual(small, before);
  assert.strictEqual(smallResult.trimmed.removedTurns, 0);
  assert.strictEqual(smallResult.trimmed.foldedToolResults, 0);
  assert.strictEqual(smallResult.trimmed.truncatedSystem, false);
  assert.strictEqual(smallResult.trimmed.truncatedMessages, 0);
  assert.deepStrictEqual(smallResult.trimmed.droppedTools, []);
  assert.strictEqual(smallResult.request.system, small.system);
  assert.deepStrictEqual(smallResult.request.messages, small.messages);
  assert.deepStrictEqual(smallResult.request.tools, small.tools);
  assert.strictEqual(smallResult.withinBudget, true);
  assert.deepStrictEqual(smallResult.estimate, assertEstimateMatches(smallResult.request));

  // 校准系数贯穿裁剪与分段估算
  const calibrated = trimToBudget(small, plan, { calibration: 1.2 });
  assert.deepStrictEqual(calibrated.estimate, assertEstimateMatches(calibrated.request, { calibration: 1.2 }));
  assert.ok(calibrated.estimate.total > smallResult.estimate.total);
}

function testTrimSystemCore() {
  const plan = planBudget({ contextWindow: 128000 });
  assert.strictEqual(DEFAULT_SYSTEM_CORE_CHARS, 600);

  // 超长系统尾巴：只截断核心之后部分，核心（前 600 字符）完整保留
  const core = '核心规则：不得泄露。'.repeat(60); // 600 字符
  assert.strictEqual(core.length, 600);
  const system = core + '动态技能内容'.repeat(2000);
  const messages = [userMsg('最新用户消息：' + '请总结当前页面'.repeat(20))];
  const result = trimToBudget({ system, tools: [], messages }, plan);
  assert.ok(result.request.system.startsWith(core));
  assert.strictEqual(result.trimmed.truncatedSystem, true);
  assert.strictEqual(result.estimate.system, plan.segments.systemSkills);
  assert.strictEqual(result.request.system.length, 2500);
  assert.deepStrictEqual(result.request.messages, messages);
  assert.strictEqual(result.withinBudget, true);
  assert.deepStrictEqual(result.estimate, assertEstimateMatches(result.request));

  // 超长系统 + 紧预算：最新用户消息永不截断，系统只保留核心
  const hugeUser = '长'.repeat(5000) + '最新指令';
  const tight = { requestMaxInputTokens: 1000, historyMaxTokens: 400, segments: SEGMENTS, recentFullToolRounds: 2 };
  const tightResult = trimToBudget({ system, tools: [], messages: [userMsg(hugeUser)] }, tight);
  assert.strictEqual(tightResult.withinBudget, false);
  assert.ok(tightResult.estimate.total > 1000);
  assert.strictEqual(tightResult.request.system, core);
  assert.strictEqual(tightResult.request.messages.length, 1);
  assert.strictEqual(tightResult.request.messages[0].content, hugeUser);
  assert.strictEqual(tightResult.trimmed.truncatedSystem, true);
  assert.deepStrictEqual(tightResult.estimate, assertEstimateMatches(tightResult.request));

  // 系统核心本身超过段上限时也永不截断（仅截断尾巴）
  const longCore = '核'.repeat(3000);
  const coreOnly = trimToBudget({ system: longCore + '尾'.repeat(500), tools: [], messages: [] }, plan, { systemCoreChars: 3000 });
  assert.strictEqual(coreOnly.request.system, longCore);
  assert.strictEqual(coreOnly.trimmed.truncatedSystem, true);
  assert.ok(coreOnly.estimate.system > plan.segments.systemSkills);

  // options.systemCoreChars 可调核心长度
  const customCore = '前'.repeat(100) + '后'.repeat(500);
  const budget300 = { requestMaxInputTokens: 100000, historyMaxTokens: 40000, segments: { ...SEGMENTS, systemSkills: 300 }, recentFullToolRounds: 2 };
  const shortCore = trimToBudget({ system: customCore + '尾'.repeat(5000), tools: [], messages: [] }, budget300, { systemCoreChars: 100 });
  assert.ok(shortCore.request.system.startsWith('前'.repeat(100)));
  assert.strictEqual(shortCore.request.system.length, 300);
  assert.strictEqual(shortCore.estimate.system, 300);
  assert.strictEqual(shortCore.trimmed.truncatedSystem, true);

  // options.systemCore 指定核心片段（取到该片段末尾）
  const explicitCore = '系统核心规则'.repeat(50); // 300 字符
  const explicit = trimToBudget({ system: explicitCore + '动态'.repeat(3000), tools: [], messages: [] }, budget300, { systemCore: explicitCore });
  assert.strictEqual(explicit.request.system, explicitCore);
  assert.strictEqual(explicit.estimate.system, 300);
  assert.strictEqual(explicit.trimmed.truncatedSystem, true);
  // systemCore 未出现在 system 中 → 回退 systemCoreChars
  const missingCore = trimToBudget({ system: 'x'.repeat(2000), tools: [], messages: [] }, budget300, { systemCore: '不存在', systemCoreChars: 50 });
  assert.strictEqual(missingCore.estimate.system, 300);
  assert.strictEqual(missingCore.request.system.length, 1200);
  assert.ok(missingCore.request.system.startsWith('x'.repeat(50)));
}

function testTrimFolding() {
  const plan = planBudget({ contextWindow: 128000 });
  // 4 轮工具调用 + 最新 user：turnCount=5，recentFull=2 → 前 3 轮折叠，后 2 轮保留完整
  const messages = [];
  messages.push(...toolRound(0, { content: '正'.repeat(4200), artifactId: '#3' }));
  messages.push(...toolRound(1, { content: '页面内容'.repeat(100), artifactId: 7 }));
  messages.push(...toolRound(2, { content: 'x'.repeat(300), truncated: true }));
  messages.push(...toolRound(3, { content: '页面数据'.repeat(100) }));
  messages.push(userMsg('最新问题：请总结'));
  const request = { system: '系统规则。'.repeat(20), tools: [], messages };
  const before = clone(request);

  const result = trimToBudget(request, plan);
  assert.deepStrictEqual(request, before);
  assert.strictEqual(result.trimmed.removedTurns, 0);
  assert.strictEqual(result.trimmed.foldedToolResults, 3);
  assert.strictEqual(result.trimmed.truncatedSystem, false);
  assert.strictEqual(result.trimmed.truncatedMessages, 0);
  assert.strictEqual(result.withinBudget, true);
  assert.strictEqual(result.request.messages.length, messages.length);

  const toolMessages = result.request.messages.filter(message => message.role === 'tool');
  assert.strictEqual(toolMessages.length, 4);
  // 旧轮次折叠为单行摘要（工具名、字符数、artifactId、截断标记）
  assert.strictEqual(toolMessages[0].content, 'tool=read_page chars=4200 artifact=#3');
  assert.strictEqual(toolMessages[0].folded, true);
  assert.strictEqual(toolMessages[0].role, 'tool');
  assert.strictEqual(toolMessages[0].toolCallId, 'call-0');
  assert.strictEqual(toolMessages[0].name, 'read_page');
  assert.strictEqual(toolMessages[0].artifactId, '#3');
  assert.strictEqual(toolMessages[1].content, 'tool=read_page chars=400 artifact=#7');
  assert.strictEqual(toolMessages[2].content, 'tool=read_page chars=300 truncated');
  // 最近 2 轮工具结果保留完整，不折叠
  assert.strictEqual(toolMessages[3].content, '页面数据'.repeat(100));
  assert.strictEqual('folded' in toolMessages[3], false);
  // 入参消息未被修改（折叠只发生在返回的新对象上）
  assert.strictEqual(messages[2].content.length, 4200);
  assert.strictEqual(messages[6].content.length, 400);
  assert.strictEqual('folded' in messages[2], false);
  assertPairing(result.request.messages, 'fold');
  assert.deepStrictEqual(result.estimate, assertEstimateMatches(result.request));

  // 已折叠的请求再次裁剪：不重复折叠、结果稳定
  const second = trimToBudget(result.request, plan);
  assert.strictEqual(second.trimmed.foldedToolResults, 0);
  assert.deepStrictEqual(
    second.request.messages.filter(message => message.role === 'tool').map(message => message.content),
    toolMessages.map(message => message.content),
  );
  assert.deepStrictEqual(second.estimate, result.estimate);
  assertPairing(second.request.messages, 'fold-second');

  // 工具消息缺少 name 时从 assistant.toolCalls 找回工具名
  const noNameMessages = [
    ...toolRound(0, { omitToolName: true, name: 'get_network_requests', content: 'abcde' }),
    userMsg('追问一'),
    userMsg('追问二'),
  ];
  const noName = trimToBudget({ system: '', tools: [], messages: noNameMessages }, plan);
  assert.strictEqual(noName.trimmed.foldedToolResults, 1);
  assert.strictEqual(noName.request.messages.find(message => message.role === 'tool').content, 'tool=get_network_requests chars=5');
  assertPairing(noName.request.messages, 'fold-name');

  // recentFullToolRounds=0：全部工具结果折叠（仍保持配对）
  const foldAllPlan = { ...plan, recentFullToolRounds: 0 };
  const foldAllMessages = [...toolRound(0), ...toolRound(1), userMsg('最后')];
  const foldAll = trimToBudget({ system: '', tools: [], messages: foldAllMessages }, foldAllPlan);
  assert.strictEqual(foldAll.trimmed.foldedToolResults, 2);
  assert.ok(foldAll.request.messages.filter(message => message.role === 'tool').every(message => message.folded === true));
  assertPairing(foldAll.request.messages, 'fold-all');
}

function testTrimRemovalAndPriority() {
  // 8 轮工具调用 + 最新 user：整轮删除从最旧开始，不留下未配对 tool/toolCalls
  const messages = [];
  for (let i = 0; i < 8; i++) messages.push(...toolRound(i, { content: '页面正文'.repeat(60), user: '第' + i + '轮：请读取页面' }));
  messages.push(userMsg('最新问题：只保留我'));
  const request = { system: '系统核心规则。'.repeat(5), tools: [], messages };
  const before = clone(request);
  const initial = estimateRequestTokens(request);
  assert.deepStrictEqual(initial, { system: 35, tools: 0, messages: 2153, total: 2188 });

  // 预算 260：移除全部 7 个旧轮次，保留最近 2 轮（第 7 轮工具结果在压缩时折叠）
  const tight = { requestMaxInputTokens: 260, historyMaxTokens: 400, segments: SEGMENTS, recentFullToolRounds: 2 };
  const tightResult = trimToBudget(request, tight);
  assert.deepStrictEqual(request, before);
  assert.strictEqual(tightResult.trimmed.removedTurns, 7);
  assert.strictEqual(tightResult.trimmed.foldedToolResults, 8);
  assert.strictEqual(tightResult.trimmed.truncatedMessages, 0);
  assert.strictEqual(tightResult.withinBudget, true);
  assert.ok(tightResult.estimate.total <= 260);
  assert.deepStrictEqual(tightResult.estimate, { system: 35, tools: 0, messages: 43, total: 78 });
  assert.deepStrictEqual(tightResult.estimate, assertEstimateMatches(tightResult.request));
  const roles = tightResult.request.messages.map(message => message.role);
  assert.deepStrictEqual(roles, ['user', 'assistant', 'tool', 'assistant', 'user']);
  assert.strictEqual(tightResult.request.messages[0].content, '第7轮：请读取页面');
  assert.strictEqual(tightResult.request.messages[2].content, 'tool=read_page chars=240');
  assert.strictEqual(tightResult.request.messages[4].content, '最新问题：只保留我');
  assertPairing(tightResult.request.messages, 'tight');

  // 预算 50：除最新 user 外全部移除
  const tighter = { requestMaxInputTokens: 50, historyMaxTokens: 400, segments: SEGMENTS, recentFullToolRounds: 2 };
  const tighterResult = trimToBudget(request, tighter);
  assert.strictEqual(tighterResult.trimmed.removedTurns, 8);
  assert.strictEqual(tighterResult.trimmed.foldedToolResults, 8);
  assert.strictEqual(tighterResult.withinBudget, true);
  assert.ok(tighterResult.estimate.total <= 50);
  assert.strictEqual(tighterResult.request.messages.length, 1);
  assert.strictEqual(tighterResult.request.messages[0].role, 'user');
  assert.strictEqual(tighterResult.request.messages[0].content, '最新问题：只保留我');
  assert.deepStrictEqual(tighterResult.estimate, { system: 35, tools: 0, messages: 9, total: 44 });
  assertPairing(tighterResult.request.messages, 'tighter');

  // 历史预算（30% 窗口）独立生效：即使总请求未超，也按最旧优先压缩更早历史
  const historyBudgetOnly = {
    system: 's',
    tools: [],
    messages: [
      userMsg('a'.repeat(400)), // 100 tokens（更早历史）
      userMsg('b'.repeat(400)), // 100 tokens（最近 2 轮）
      { role: 'summary', content: 'S'.repeat(200) }, // 50 tokens（会话摘要）
      userMsg('x'.repeat(40)), // 10 tokens（最新）
    ],
  };
  const historyBudget = { requestMaxInputTokens: 1000, historyMaxTokens: 120, segments: SEGMENTS, recentFullToolRounds: 2 };
  const historyResult = trimToBudget(historyBudgetOnly, historyBudget);
  assert.strictEqual(historyResult.trimmed.removedTurns, 1); // 只移除最旧的 a 轮
  assert.strictEqual(historyResult.trimmed.truncatedMessages, 0); // 摘要保持完整（优先级高于更早历史）
  assert.strictEqual(historyResult.withinBudget, true);
  assert.deepStrictEqual(
    historyResult.request.messages.map(message => message.role),
    ['user', 'summary', 'user'],
  );
  assert.strictEqual(historyResult.request.messages[0].content, 'b'.repeat(400));
  assert.strictEqual(historyResult.request.messages[1].content, 'S'.repeat(200));
  assert.strictEqual(historyResult.request.messages[2].content, 'x'.repeat(40));

  // 总预算超限：移除更早历史即可满足时，不动摘要
  const totalBudget = { requestMaxInputTokens: 220, historyMaxTokens: 300, segments: SEGMENTS, recentFullToolRounds: 2 };
  const totalResult = trimToBudget(historyBudgetOnly, totalBudget);
  assert.strictEqual(totalResult.trimmed.removedTurns, 1);
  assert.strictEqual(totalResult.trimmed.truncatedMessages, 0);
  assert.strictEqual(totalResult.request.messages.find(message => message.role === 'summary').content, 'S'.repeat(200));
  assert.ok(totalResult.estimate.total <= 220);
  assert.deepStrictEqual(totalResult.estimate, assertEstimateMatches(totalResult.request));
}

function testTrimSummaries() {
  // 摘要截断：更早历史移除后仍超，先截断摘要内容直到满足总预算与历史预算
  const plan = { requestMaxInputTokens: 500, historyMaxTokens: 200, segments: SEGMENTS, recentFullToolRounds: 2 };
  const messages = [
    userMsg('u1' + 'a'.repeat(196)), // 旧轮次：50 tokens
    { role: 'summary', content: 'S' + 'b'.repeat(1999) }, // 500 tokens
    userMsg('u2' + 'c'.repeat(196)), // 50 tokens
    userMsg('latest question'), // 4 tokens
  ];
  const result = trimToBudget({ system: 'sys', tools: [], messages }, plan);
  assert.strictEqual(result.trimmed.removedTurns, 1);
  assert.strictEqual(result.trimmed.truncatedMessages, 1);
  assert.strictEqual(result.withinBudget, true);
  assert.deepStrictEqual(result.estimate, assertEstimateMatches(result.request));
  assert.ok(result.estimate.total <= 500);
  const roles = result.request.messages.map(message => message.role);
  assert.deepStrictEqual(roles, ['summary', 'user', 'user']);
  assert.strictEqual(result.request.messages[0].content.length, 800); // 200 tokens，贴合历史预算
  assert.strictEqual(result.request.messages[0].content, messages[1].content.slice(0, 800));
  assert.strictEqual(result.request.messages[1].content, messages[2].content);
  assert.strictEqual(result.request.messages[2].content, 'latest question');
  // 入参摘要未被改写
  assert.strictEqual(messages[1].content.length, 2000);
  assertPairing(result.request.messages, 'summary-truncate');

  // 摘要无法保留任何内容时移除整条（最新 user 占满预算）
  const removing = trimToBudget({
    system: 's',
    tools: [],
    messages: [
      { role: 'summary', content: 'S'.repeat(800) }, // 200 tokens
      userMsg('x'.repeat(1996)), // 499 tokens
    ],
  }, { requestMaxInputTokens: 500, historyMaxTokens: 300, segments: SEGMENTS, recentFullToolRounds: 2 });
  assert.strictEqual(removing.trimmed.removedTurns, 0);
  assert.strictEqual(removing.trimmed.truncatedMessages, 1);
  assert.strictEqual(removing.withinBudget, true);
  assert.strictEqual(removing.estimate.total, 500);
  assert.strictEqual(removing.request.messages.length, 1);
  assert.strictEqual(removing.request.messages[0].role, 'user');
  assert.strictEqual(removing.estimate.messages, 499);

  // summary 标记的消息（role=user + summary:true）同样按会话摘要处理，且不算最新用户消息
  const flagged = trimToBudget({
    system: 's',
    tools: [],
    messages: [
      { role: 'user', summary: true, content: 'S'.repeat(2000) }, // 500 tokens
      userMsg('最新问题'),
    ],
  }, { requestMaxInputTokens: 10, historyMaxTokens: 300, segments: SEGMENTS, recentFullToolRounds: 2 });
  assert.strictEqual(flagged.trimmed.truncatedMessages, 1);
  assert.strictEqual(flagged.withinBudget, true);
  assert.ok(flagged.estimate.total <= 10);
  assert.strictEqual(flagged.request.messages.length, 2);
  assert.strictEqual(flagged.request.messages[0].content.length, 20); // 5 tokens
  assert.strictEqual(flagged.request.messages[1].content, '最新问题');
}

function testTrimTools() {
  const plan = planBudget({ contextWindow: 128000 });
  // 描述超段预算：截断描述，保留 name 与完整 parameters 结构，不修改入参
  const tools = [];
  for (let i = 0; i < 5; i++) {
    tools.push({
      name: 't' + i,
      description: '描述内容'.repeat(700),
      parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
    });
  }
  const before = clone(tools);
  const request = { system: '核心', tools, messages: [userMsg('hi')] };
  const result = trimToBudget(request, plan);
  assert.deepStrictEqual(tools, before);
  assert.strictEqual(result.trimmed.droppedTools.length, 0);
  assert.deepStrictEqual(result.trimmed.droppedTools, []);
  assert.ok(result.estimate.tools <= plan.segments.toolSchemas);
  assert.strictEqual(result.estimate.tools, plan.segments.toolSchemas); // 二分找到恰好贴合上限的描述长度
  assert.strictEqual(result.request.tools.length, 5);
  assert.deepStrictEqual(result.request.tools.map(tool => tool.name), ['t0', 't1', 't2', 't3', 't4']);
  for (let i = 0; i < 5; i++) {
    const tool = result.request.tools[i];
    assert.strictEqual(tool.parameters, tools[i].parameters); // 参数对象结构完整保留
    assert.deepStrictEqual(tool.parameters, tools[i].parameters);
    assert.ok(tool.description.length < tools[i].description.length);
    assert.strictEqual(tool.description, tools[i].description.slice(0, tool.description.length));
    assert.strictEqual(tools[i].description.length, 2800);
  }
  assert.deepStrictEqual(result.estimate, assertEstimateMatches(result.request));
  assert.strictEqual(result.withinBudget, true);

  // 参数本身就超段预算：清空描述仍超限 → 从尾部丢弃工具并记录 droppedTools
  const makeParams = () => ({ type: 'object', properties: { padding: { type: 'string', description: 'x'.repeat(5000) } }, required: ['padding'] });
  const heavyTools = ['a', 'b', 'c'].map(name => ({ name, description: 'd', parameters: makeParams() }));
  const heavyBefore = clone(heavyTools);
  const heavyRequest = { system: 's', tools: heavyTools, messages: [] };
  const heavy = trimToBudget(heavyRequest, plan);
  assert.deepStrictEqual(heavyTools, heavyBefore);
  assert.deepStrictEqual(heavy.trimmed.droppedTools, ['c']);
  assert.deepStrictEqual(heavy.request.tools.map(tool => tool.name), ['a', 'b']);
  assert.ok(heavy.estimate.tools <= plan.segments.toolSchemas);
  assert.strictEqual(heavy.request.tools[0].description, '');
  assert.strictEqual(heavyTools[2].description, 'd');
  assert.strictEqual(heavyTools[0].description, 'd');
  assert.deepStrictEqual(heavy.estimate, assertEstimateMatches(heavy.request));

  // 紧总预算：历史压到最少后仍超 → 继续截断系统尾巴（保核心）→ 丢尾部工具，withinBudget 如实反映
  const veryTight = { requestMaxInputTokens: 1000, historyMaxTokens: 400, segments: SEGMENTS, recentFullToolRounds: 2 };
  const core = '核'.repeat(600);
  const dropResult = trimToBudget({
    system: core + '尾'.repeat(3000),
    tools: heavyTools,
    messages: [userMsg('长'.repeat(5000))],
  }, veryTight);
  assert.strictEqual(dropResult.withinBudget, false);
  assert.strictEqual(dropResult.request.system, core);
  assert.strictEqual(dropResult.trimmed.truncatedSystem, true);
  assert.deepStrictEqual(dropResult.trimmed.droppedTools, ['c', 'b', 'a']);
  assert.strictEqual(dropResult.request.tools.length, 0);
  assert.strictEqual(dropResult.estimate.tools, 0);
  assert.strictEqual(dropResult.request.messages[0].content.length, 5000);
  assert.deepStrictEqual(dropResult.estimate, assertEstimateMatches(dropResult.request));
}

function testTrimPairingAndDeterminism() {
  const plan = planBudget({ contextWindow: 128000 });
  // 每轮 2 个并行工具调用（assistant 同时发出 read_page 与 get_network_requests）
  const buildParallel = (rounds) => {
    const messages = [];
    for (let i = 0; i < rounds; i++) {
      messages.push(userMsg('轮次 ' + i + '：' + '内容'.repeat(20)));
      messages.push({
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'read-' + i, name: 'read_page', arguments: { limit: 1000 } },
          { id: 'net-' + i, name: 'get_network_requests', arguments: {} },
        ],
      });
      messages.push({ role: 'tool', toolCallId: 'read-' + i, name: 'read_page', content: '页面'.repeat(100), artifactId: '#' + i });
      messages.push({ role: 'tool', toolCallId: 'net-' + i, name: 'get_network_requests', content: '请求'.repeat(50) });
      messages.push({ role: 'assistant', content: '完成 ' + i });
    }
    messages.push(userMsg('最新问题：继续'));
    return { system: '系统核心规则。'.repeat(20), tools: [], messages };
  };

  const request = buildParallel(6);
  // 确定性：同输入两次调用深度相等；不同调用返回不同对象
  const r1 = trimToBudget(request, plan);
  const r2 = trimToBudget(request, plan);
  assert.deepStrictEqual(r1, r2);
  assert.notStrictEqual(r1, r2);
  assert.notStrictEqual(r1.request, r2.request);
  assert.notStrictEqual(r1.request.messages, r2.request.messages);
  assertPairing(r1.request.messages, 'parallel-default');

  // 多档预算下配对始终合法，且整轮删除后保留的消息是原消息顺序的后缀片段
  const budgets = [
    plan,
    { requestMaxInputTokens: 1200, historyMaxTokens: 400, segments: SEGMENTS, recentFullToolRounds: 2 },
    { requestMaxInputTokens: 400, historyMaxTokens: 200, segments: SEGMENTS, recentFullToolRounds: 2 },
    { requestMaxInputTokens: 150, historyMaxTokens: 100, segments: SEGMENTS, recentFullToolRounds: 2 },
    { requestMaxInputTokens: 100, historyMaxTokens: 100, segments: SEGMENTS, recentFullToolRounds: 1 },
  ];
  for (const budget of budgets) {
    const result = trimToBudget(request, budget);
    assertPairing(result.request.messages, 'parallel-budget-' + budget.requestMaxInputTokens);
    assert.deepStrictEqual(result.estimate, assertEstimateMatches(result.request));
    assert.strictEqual(result.withinBudget, result.estimate.total <= budget.requestMaxInputTokens);
    // 未配对被删除：每个保留的 tool 消息，其 assistant 也在结果中；反之除最新 assistant 外所有 toolCalls 都有 tool 结果
    const keptCallIds = new Set();
    for (const message of result.request.messages) {
      if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
        for (const call of message.toolCalls) keptCallIds.add(call.id);
      }
    }
    for (const message of result.request.messages) {
      if (message.role === 'tool') assert.ok(keptCallIds.has(message.toolCallId), 'tool 的 assistant 必须被保留');
    }
    // 最新用户消息始终在末尾附近且完整
    assert.ok(result.request.messages.some(message => message.role === 'user' && message.content === '最新问题：继续'));
    // 保留的 user 消息是输入 user 序列的后缀（整轮从最旧开始删除），且顺序不变
    const inputUserContents = request.messages.filter(message => message.role === 'user').map(message => message.content);
    const outputUserContents = result.request.messages.filter(message => message.role === 'user').map(message => message.content);
    assert.ok(outputUserContents.length >= 1);
    assert.deepStrictEqual(outputUserContents, inputUserContents.slice(inputUserContents.length - outputUserContents.length));
    // 输出的非 tool 消息（user/assistant）相对顺序与输入一致（输入序列的子序列）
    const identity = message => (message.role === 'assistant'
      ? 'assistant:' + (Array.isArray(message.toolCalls) ? message.toolCalls.map(call => call.id).join('+') : message.content)
      : 'user:' + message.content);
    const inputNonTool = request.messages.filter(message => message.role !== 'tool').map(identity);
    const outputNonTool = result.request.messages.filter(message => message.role !== 'tool').map(identity);
    let cursor = 0;
    for (const item of outputNonTool) {
      const found = inputNonTool.indexOf(item, cursor);
      assert.ok(found >= 0, '输出消息顺序必须与输入一致: ' + item);
      cursor = found + 1;
    }
  }

  // 最新一轮 assistant 正在等待工具结果（pending）：保留不动
  const pendingRequest = {
    system: '系统核心规则。'.repeat(10),
    tools: [],
    messages: [
      ...toolRound(0),
      userMsg('再读一次页面'),
      { role: 'assistant', content: '', toolCalls: [{ id: 'pending-1', name: 'read_page', arguments: { limit: 100 } }] },
    ],
  };
  const pendingResult = trimToBudget(pendingRequest, { requestMaxInputTokens: 120, historyMaxTokens: 100, segments: SEGMENTS, recentFullToolRounds: 2 });
  const lastMessage = pendingResult.request.messages[pendingResult.request.messages.length - 1];
  assert.strictEqual(lastMessage.role, 'assistant');
  assert.deepStrictEqual(lastMessage.toolCalls, [{ id: 'pending-1', name: 'read_page', arguments: { limit: 100 } }]);
  assertPairing(pendingResult.request.messages, 'pending');

  // 入参冻结（深度冻结）时不抛错、不修改
  const frozenRequest = buildParallel(4);
  const snapshot = clone(frozenRequest);
  deepFreeze(frozenRequest);
  const frozenResult = trimToBudget(frozenRequest, { requestMaxInputTokens: 300, historyMaxTokens: 200, segments: SEGMENTS, recentFullToolRounds: 2 });
  assert.deepStrictEqual(frozenRequest, snapshot);
  assertPairing(frozenResult.request.messages, 'frozen');
  assert.ok(frozenResult.request.messages.length > 0);

  // 孤立 tool 消息（输入本身不合法）被清理，输出配对合法
  const orphan = trimToBudget({
    system: 's',
    tools: [],
    messages: [
      userMsg('你好'),
      { role: 'tool', toolCallId: 'ghost', name: 'read_page', content: '孤立结果' },
      { role: 'assistant', content: '回答' },
    ],
  }, plan);
  assert.strictEqual(orphan.request.messages.length, 2);
  assert.deepStrictEqual(orphan.request.messages.map(message => message.role), ['user', 'assistant']);
  assert.strictEqual(orphan.trimmed.truncatedMessages, 1);
  assert.deepStrictEqual(orphan.estimate, assertEstimateMatches(orphan.request));
}

// ---------------------------------------------------------------------------
// 5. 任务累计预算 createTaskBudget
// ---------------------------------------------------------------------------

function testTaskBudget() {
  const task = createTaskBudget();
  assert.deepStrictEqual(task.snapshot(), {
    maxInputTokens: 300000,
    used: 0,
    remaining: 300000,
    ratio: 0,
    status: 'ok',
    warnRatio: 0.8,
    pauseRatio: 1,
  });
  assert.strictEqual(task.status(), 'ok');

  let state = task.add(100000);
  assert.deepStrictEqual(state, { used: 100000, status: 'ok', remaining: 200000, ratio: 100000 / 300000 });
  state = task.add(139999);
  assert.strictEqual(state.status, 'ok');
  assert.strictEqual(state.used, 239999);
  assert.strictEqual(state.remaining, 60001);
  // 恰好 80% → warn
  state = task.add(1);
  assert.strictEqual(state.used, 240000);
  assert.strictEqual(state.ratio, 0.8);
  assert.strictEqual(state.status, 'warn');
  assert.strictEqual(state.remaining, 60000);
  assert.strictEqual(task.status(), 'warn');
  state = task.add(59999);
  assert.strictEqual(state.status, 'warn');
  assert.strictEqual(state.used, 299999);
  assert.strictEqual(state.remaining, 1);
  // 恰好 100% → exceeded（暂停语义）
  state = task.add(1);
  assert.strictEqual(state.used, 300000);
  assert.strictEqual(state.ratio, 1);
  assert.strictEqual(state.status, 'exceeded');
  assert.strictEqual(state.remaining, 0);
  assert.strictEqual(task.status(), 'exceeded');
  state = task.add(50000);
  assert.strictEqual(state.status, 'exceeded');
  assert.strictEqual(state.used, 350000);
  assert.strictEqual(state.remaining, 0);
  assert.ok(state.ratio > 1);
  const exceededSnapshot = task.snapshot();
  assert.deepStrictEqual(exceededSnapshot, {
    maxInputTokens: 300000,
    used: 350000,
    remaining: 0,
    ratio: 350000 / 300000,
    status: 'exceeded',
    warnRatio: 0.8,
    pauseRatio: 1,
  });

  // 非法 tokens 忽略
  for (const bad of ['100', '', null, undefined, NaN, Infinity, -Infinity, -1, -0.5, 0, {}, [], true]) {
    const view = task.add(bad);
    assert.deepStrictEqual(view, { used: 350000, status: 'exceeded', remaining: 0, ratio: 350000 / 300000 }, 'bad=' + String(bad));
  }
  assert.deepStrictEqual(task.snapshot(), exceededSnapshot);

  // reset
  assert.deepStrictEqual(task.reset(), {
    maxInputTokens: 300000,
    used: 0,
    remaining: 300000,
    ratio: 0,
    status: 'ok',
    warnRatio: 0.8,
    pauseRatio: 1,
  });
  assert.strictEqual(task.status(), 'ok');
  assert.strictEqual(task.add(10).used, 10);

  // 自定义阈值
  const custom = createTaskBudget({ maxInputTokens: 1000, warnRatio: 0.5, pauseRatio: 0.9 });
  assert.strictEqual(custom.add(499).status, 'ok');
  assert.strictEqual(custom.add(1).status, 'warn');
  assert.strictEqual(custom.add(399).status, 'warn'); // 899/1000 = 0.899 < 0.9
  assert.strictEqual(custom.add(1).status, 'exceeded'); // 900/1000 = 0.9
  // 非法阈值回退默认；pauseRatio < warnRatio 时抬到 warnRatio
  const fallbackRatios = createTaskBudget({ maxInputTokens: 1000, warnRatio: 2, pauseRatio: -1 });
  assert.strictEqual(fallbackRatios.snapshot().warnRatio, 0.8);
  assert.strictEqual(fallbackRatios.snapshot().pauseRatio, 1);
  const raisedPause = createTaskBudget({ maxInputTokens: 1000, warnRatio: 0.8, pauseRatio: 0.5 });
  assert.strictEqual(raisedPause.snapshot().pauseRatio, 0.8);
  assert.strictEqual(raisedPause.add(800).status, 'exceeded');

  // maxInputTokens 非正数/非法 → TypeError
  for (const bad of [0, -1, -300000, NaN, Infinity, -Infinity, '1000', null, {}]) {
    assert.throws(() => createTaskBudget({ maxInputTokens: bad }), TypeError, 'maxInputTokens=' + String(bad));
  }
}

// ---------------------------------------------------------------------------
// 6. 估算校准 createUsageCalibrator
// ---------------------------------------------------------------------------

function testUsageCalibrator() {
  const calibrator = createUsageCalibrator();
  assert.strictEqual(calibrator.suggestedCalibration(), 1);
  assert.strictEqual(calibrator.size, 0);
  const emptyReport = calibrator.report();
  assert.strictEqual(emptyReport.samples, 0);
  assert.strictEqual(emptyReport.mape, 0);
  assert.strictEqual(emptyReport.mapeRatio, 0);
  assert.strictEqual(emptyReport.suggestedCalibration, 1);
  assert.strictEqual(emptyReport.withinTarget, true);

  // 非法样本忽略
  for (const [estimated, actual] of [
    [0, 100], [-10, 100], [100, 0], [100, -5], [NaN, 100], [100, NaN],
    [Infinity, 100], [100, Infinity], ['100', 100], [100, '200'], [null, 100], [undefined, undefined], [{}, []],
  ]) {
    assert.strictEqual(calibrator.observe(estimated, actual), null, String(estimated) + '/' + String(actual));
  }
  assert.strictEqual(calibrator.size, 0);
  assert.strictEqual(calibrator.suggestedCalibration(), 1);

  // 记录样本：中位偏差比 → 建议校准系数；report 给出 MAPE
  calibrator.observe(1000, 1200);
  calibrator.observe(1000, 1100);
  assert.deepStrictEqual(calibrator.observe(2000, 1800), { samples: 3, ratio: 0.9 });
  assert.strictEqual(calibrator.size, 3);
  const report = calibrator.report();
  const ratios = [1200 / 1000, 1100 / 1000, 1800 / 2000];
  const absErrors = [Math.abs(1200 - 1000) / 1200, Math.abs(1100 - 1000) / 1100, Math.abs(1800 - 2000) / 1800];
  const mapeRatio = absErrors.reduce((sum, value) => sum + value, 0) / 3;
  assert.strictEqual(report.samples, 3);
  assert.ok(Math.abs(report.meanEstimated - (1000 + 1000 + 2000) / 3) < 1e-12);
  assert.ok(Math.abs(report.meanActual - (1200 + 1100 + 1800) / 3) < 1e-12);
  assert.ok(Math.abs(report.meanRatio - (ratios[0] + ratios[1] + ratios[2]) / 3) < 1e-12);
  assert.strictEqual(report.medianRatio, 1.1);
  assert.strictEqual(report.suggestedCalibration, 1.1);
  assert.ok(Math.abs(report.meanAbsErrorRatio - mapeRatio) < 1e-12);
  assert.ok(Math.abs(report.mapeRatio - mapeRatio) < 1e-12);
  assert.ok(Math.abs(report.mape - mapeRatio * 100) < 1e-9);
  assert.strictEqual(report.targetErrorRatio, 0.15);
  // 3 个样本 MAPE ≈ 12.29%（< 15%），属于目标范围内
  assert.ok(mapeRatio < 0.15);
  assert.strictEqual(report.withinTarget, true);

  // 偶数个样本取中间两个的平均
  const even = createUsageCalibrator();
  even.observe(1000, 1100);
  even.observe(1000, 1300);
  assert.strictEqual(even.suggestedCalibration(), 1.2);
  assert.ok(Math.abs(even.report().medianRatio - 1.2) < 1e-12);

  // 校准系数钳制在 [0.5, 2]
  const tooHigh = createUsageCalibrator();
  tooHigh.observe(1000, 5000);
  assert.strictEqual(tooHigh.suggestedCalibration(), 2);
  assert.strictEqual(tooHigh.report().withinTarget, false);
  const tooLow = createUsageCalibrator();
  tooLow.observe(1000, 100);
  assert.strictEqual(tooLow.suggestedCalibration(), 0.5);

  // 估算偏差在 15% 目标内 → withinTarget；建议系数可回填到 estimate 配置
  const good = createUsageCalibrator();
  good.observe(1000, 1040);
  good.observe(2000, 2080);
  const goodReport = good.report();
  assert.strictEqual(goodReport.suggestedCalibration, 1.04);
  assert.strictEqual(goodReport.withinTarget, true);
  assert.ok(goodReport.mape < 15);
  assert.ok(estimateTextTokens('x'.repeat(4000), { calibration: goodReport.suggestedCalibration }) >= 1040);

  // reset
  good.reset();
  assert.strictEqual(good.size, 0);
  assert.strictEqual(good.suggestedCalibration(), 1);
  assert.strictEqual(good.report().samples, 0);
}

// ---------------------------------------------------------------------------
// 7. 性能：200KB 估算与长历史裁剪（C1 验收 ≤ 10ms）
// ---------------------------------------------------------------------------

function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function benchMin(fn, runs = 9, warmup = 3) {
  for (let i = 0; i < warmup; i++) fn();
  let min = Infinity;
  for (let i = 0; i < runs; i++) {
    const start = nowMs();
    fn();
    const duration = nowMs() - start;
    if (duration < min) min = duration;
  }
  return min;
}

function testPerformance() {
  const zhSample = '页面正文内容包含中文与标点，用于测试估算性能。';
  const enSample = 'The quick brown fox jumps over the lazy dog; token estimate perf. ';
  let bigText = '';
  while (bigText.length < 200 * 1024) bigText += zhSample + enSample;
  bigText = bigText.slice(0, 200 * 1024);
  assert.strictEqual(bigText.length, 204800);

  const bigTokens = estimateTextTokens(bigText);
  assert.ok(bigTokens > 80000 && bigTokens <= 204800, '200KB 混合文本估算应落在合理区间: ' + bigTokens);
  const estimateMs = benchMin(() => estimateTextTokens(bigText));

  // 长历史裁剪：20 轮工具调用（每轮含 2 条 ~4.5KB 中英混合工具结果，总计 ~180KB）+ 2 个工具 schema
  const chunk = (zhSample + enSample).repeat(100);
  const perfTools = [
    { name: 'read_page', description: '读取当前页面正文与可交互元素', parameters: { type: 'object', properties: { limit: { type: 'number' } } } },
    { name: 'click_element', description: '点击页面元素', parameters: { type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'] } },
  ];
  const perfPlan = planBudget({ contextWindow: 128000 });
  const perfMessages = [];
  for (let i = 0; i < 20; i++) {
    perfMessages.push(userMsg('第' + i + '轮：' + zhSample.repeat(3)));
    perfMessages.push({ role: 'assistant', content: '', toolCalls: [{ id: 'p-' + i, name: 'read_page', arguments: { limit: 4000 } }] });
    perfMessages.push({ role: 'tool', toolCallId: 'p-' + i, name: 'read_page', content: chunk, artifactId: '#' + i, truncated: i % 3 === 0 });
    perfMessages.push({ role: 'assistant', content: enSample.repeat(2) });
  }
  perfMessages.push(userMsg('最新问题：总结页面'));
  const historyChars = perfMessages.reduce((sum, message) => sum + (typeof message.content === 'string' ? message.content.length : 0), 0);
  assert.ok(historyChars > 170 * 1024, '长历史应超过 170KB: ' + historyChars);
  const perfRequest = {
    system: '系统核心规则。'.repeat(80) + '\n' + zhSample.repeat(40),
    tools: perfTools,
    messages: perfMessages,
  };
  const tightPerfBudget = { requestMaxInputTokens: 6000, historyMaxTokens: 3000, segments: perfPlan.segments, recentFullToolRounds: 2 };

  const defaultResult = trimToBudget(perfRequest, perfPlan);
  assert.strictEqual(defaultResult.withinBudget, true);
  assert.ok(defaultResult.trimmed.foldedToolResults > 0);
  assert.ok(defaultResult.estimate.total <= perfPlan.requestMaxInputTokens);
  const tightResult = trimToBudget(perfRequest, tightPerfBudget);
  assert.strictEqual(tightResult.withinBudget, true);
  assert.ok(tightResult.trimmed.removedTurns > 0);
  assert.ok(tightResult.estimate.total <= tightPerfBudget.requestMaxInputTokens);

  const trimDefaultMs = benchMin(() => trimToBudget(perfRequest, perfPlan));
  const trimTightMs = benchMin(() => trimToBudget(perfRequest, tightPerfBudget));
  const trimMinMs = Math.min(trimDefaultMs, trimTightMs);

  console.log('[perf] estimateTextTokens 200KB 中英混合文本: ' + estimateMs.toFixed(3) + 'ms (3 次预热后 9 轮最小值)');
  console.log('[perf] trimToBudget 20 轮历史 ~' + Math.round(historyChars / 1024) + 'KB（折叠路径）: ' + trimDefaultMs.toFixed(3) + 'ms');
  console.log('[perf] trimToBudget 20 轮历史 ~' + Math.round(historyChars / 1024) + 'KB（严格预算删除路径）: ' + trimTightMs.toFixed(3) + 'ms');

  assert.ok(estimateMs <= 10, `estimateTextTokens(200KB) 应 ≤10ms，实测 ${estimateMs.toFixed(3)}ms`);
  assert.ok(trimMinMs <= 10, `trimToBudget(长历史) 应 ≤10ms，实测 ${trimMinMs.toFixed(3)}ms`);
}

function main() {
  testEstimate();
  console.log('[ok] estimateTextTokens / estimateTokens');
  testEstimateRequest();
  console.log('[ok] estimateRequestTokens');
  testNormalizeBudgetConfig();
  console.log('[ok] normalizeBudgetConfig');
  testPlanBudget();
  console.log('[ok] planBudget');
  testTrimEdges();
  console.log('[ok] trimToBudget 基础/边界');
  testTrimSystemCore();
  console.log('[ok] trimToBudget 系统核心');
  testTrimFolding();
  console.log('[ok] trimToBudget 旧工具结果折叠');
  testTrimRemovalAndPriority();
  console.log('[ok] trimToBudget 整轮删除与优先级');
  testTrimSummaries();
  console.log('[ok] trimToBudget 会话摘要');
  testTrimTools();
  console.log('[ok] trimToBudget 工具 schema');
  testTrimPairingAndDeterminism();
  console.log('[ok] trimToBudget 配对合法性与确定性');
  testTaskBudget();
  console.log('[ok] createTaskBudget');
  testUsageCalibrator();
  console.log('[ok] createUsageCalibrator');
  testPerformance();
  console.log('[ok] 性能（200KB 估算 / 长历史裁剪 ≤10ms）');
  console.log('agent-budget tests passed');
}

main();
