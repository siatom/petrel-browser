'use strict';

// A9 工具调用 trace 模块单测（node:test + node:assert/strict，纯 Node，不依赖 Electron）。
// 覆盖：环形上限（maxTasks/maxSteps 与 dropped 计数）、参数脱敏摘要、token 累加（cached 缺失按 0 / estimated 标记）、
// 耗时合并口径、endTask 冻结与 status 白名单、listTasks 过滤与排序、exportTrace（json/jsonl 可解析且脱敏）、
// stats 成功率/均值/占比与 0 任务防除零、summarizeTraceTask、computeTokenSectionRatios 缺失回退、
// peek 深拷贝隔离、clear/dispose、零定时器零监听（子进程）、1000 步写入性能。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const {
  createTraceRecorder,
  summarizeTraceTask,
  computeTokenSectionRatios,
  TRACE_STATUSES,
  TRACE_DECISIONS,
  TRACE_OUTCOMES,
  TRACE_FORMATS,
  TRACE_VERSION,
  MAX_TRACE_TASKS,
  MAX_TRACE_STEPS,
} = require('../src/main/agent-trace');
const { estimateRequestTokens, trimToBudget, planBudget } = require('../src/main/agent-budget');

const ROOT = path.resolve(__dirname, '..');
const TOKEN_RAW = 'sk-secret-abcdef123456';
const EMAIL_RAW = 'alice@example.com';
const PHONE_RAW = '13800138000';
const BANK_RAW = '6222021234567890123';

function fakeClock(start = 1000, step = 10) {
  let now = start;
  return () => {
    const value = now;
    now += step;
    return value;
  };
}

function assertNoRawSecrets(text, label) {
  const source = typeof text === 'string' ? text : JSON.stringify(text);
  for (const raw of [TOKEN_RAW, EMAIL_RAW, PHONE_RAW, BANK_RAW, 'token=abc', 'abc']) {
    if (raw === 'abc') continue; // 'abc' 过短，只断言 token=abc 与完整密钥原文
    assert.ok(!source.includes(raw), `${label} 不应包含敏感原文：${raw}`);
  }
}

test('常量：白名单与默认上限', () => {
  assert.deepEqual([...TRACE_STATUSES], ['completed', 'error', 'cancelled', 'exceeded']);
  assert.deepEqual([...TRACE_DECISIONS], ['allow', 'confirm', 'deny', 'blocked', 'timeout']);
  assert.ok(TRACE_OUTCOMES.includes('executed'));
  assert.deepEqual([...TRACE_FORMATS], ['json', 'jsonl']);
  assert.equal(TRACE_VERSION, 1);
  assert.equal(MAX_TRACE_TASKS, 20);
  assert.equal(MAX_TRACE_STEPS, 60);
});

test('startTask：初始结构与 goal 脱敏截断', () => {
  const recorder = createTraceRecorder({ now: fakeClock() });
  const id = recorder.startTask({
    goal: '请读取页面 ' + EMAIL_RAW + ' token=' + TOKEN_RAW + ' ' + '很长'.repeat(200),
    model: 'gpt-test',
    protocol: 'openai',
  });
  assert.equal(id, 't1');
  assert.equal(recorder.current, 't1');
  assert.equal(recorder.size, 1);
  const task = recorder.getTask(id);
  assert.equal(task.id, 't1');
  assert.equal(task.status, 'running');
  assert.equal(task.model, 'gpt-test');
  assert.equal(task.protocol, 'openai');
  assert.ok(task.goal.length <= 201, 'goal 应被截断：' + task.goal.length);
  assert.ok(task.goal.endsWith('…'));
  assertNoRawSecrets(task.goal, 'task.goal');
  assert.deepEqual(task.steps, []);
  assert.deepEqual(task.tokens, { input: 0, output: 0, cached: 0, estimated: false, calls: 0 });
  assert.deepEqual(task.timings, {
    preprocessMs: 0,
    modelWaitMs: 0,
    firstTokenMs: null,
    totalMs: 0,
    peakEventLoopLagMs: 0,
    toolLocalMs: 0,
  });
  assert.deepEqual(task.decisions, []);
  assert.deepEqual(task.artifacts, []);
  assert.equal(task.error, '');
  assert.equal(task.endedAt, null);
});

test('环形上限：maxTasks 淘汰最旧并计 tasksDropped', () => {
  const recorder = createTraceRecorder({ maxTasks: 3, now: fakeClock() });
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(recorder.startTask({ goal: '任务' + i }));
  assert.deepEqual(ids, ['t1', 't2', 't3', 't4', 't5']);
  assert.equal(recorder.size, 3);
  assert.equal(recorder.getTask('t1'), null);
  assert.equal(recorder.getTask('t2'), null);
  assert.ok(recorder.getTask('t3'));
  assert.ok(recorder.getTask('t5'));
  const view = recorder.peek();
  assert.equal(view.tasks.length, 3);
  assert.equal(view.tasksDropped, 2);
  assert.equal(view.current, 't5');
  assert.equal(view.maxTasks, 3);
  assert.equal(recorder.stats().tasksDropped, 2);

  // 默认 maxTasks=20
  const big = createTraceRecorder();
  for (let i = 0; i < 25; i++) big.startTask({ goal: 'g' + i });
  assert.equal(big.size, 20);
  assert.equal(big.peek().tasksDropped, 5);
});

test('环形上限：maxSteps 淘汰最旧并计 stepsDropped（index 单调递增）', () => {
  const recorder = createTraceRecorder({ maxSteps: 3, now: fakeClock() });
  const id = recorder.startTask({ goal: '长任务' });
  for (let i = 1; i <= 5; i++) {
    const step = recorder.recordStep(id, { tool: 'read_page', args: { ref: i }, decision: 'allow' });
    assert.equal(step.index, i, 'index 应单调递增（含被淘汰的步骤）');
  }
  const task = recorder.getTask(id);
  assert.equal(task.steps.length, 3);
  assert.equal(task.stepsDropped, 2);
  assert.deepEqual(task.steps.map(step => step.index), [3, 4, 5]);
  const stats = recorder.stats();
  assert.equal(stats.stepsDropped, 2);
  assert.equal(stats.steps.total, 3);
  assert.equal(stats.steps.max, 3);

  // 默认 maxSteps=60
  const big = createTraceRecorder();
  const bigId = big.startTask({ goal: 'g' });
  for (let i = 0; i < 70; i++) big.recordStep(bigId, { tool: 'wait', args: { ms: i } });
  assert.equal(big.getTask(bigId).steps.length, MAX_TRACE_STEPS);
  assert.equal(big.getTask(bigId).stepsDropped, 10);
});

test('recordStep：字段归一化与默认值', () => {
  const recorder = createTraceRecorder({ now: fakeClock() });
  const id = recorder.startTask({ goal: 'g' });
  const step = recorder.recordStep(id, {
    tool: 'click_element',
    args: { ref: 7 },
    risk: 'R2',
    dataLevel: 'L1',
    route: { allowed: true, hash: 'hash-abc' },
    decision: 'confirm',
    reason: 'user-confirmed',
    outcome: 'executed',
    localMs: 2.3456,
    preprocessMs: 1.1111,
    modelWaitMs: 30.5555,
    firstTokenMs: 12.3456,
    inputTokens: 100.4,
    cachedTokens: 50.6,
    outputTokens: 10.2,
    artifactId: 'a3',
  });
  assert.equal(step.index, 1);
  assert.equal(step.tool, 'click_element');
  assert.equal(step.risk, 'R2');
  assert.equal(step.dataLevel, 'L1');
  assert.deepEqual(step.route, { allowed: true, hash: 'hash-abc' });
  assert.equal(step.decision, 'confirm');
  assert.equal(step.outcome, 'executed');
  assert.equal(step.localMs, 2.346);
  assert.equal(step.preprocessMs, 1.111);
  assert.equal(step.modelWaitMs, 30.556);
  assert.equal(step.firstTokenMs, 12.346);
  assert.equal(step.inputTokens, 100);
  assert.equal(step.cachedTokens, 51);
  assert.equal(step.outputTokens, 10);
  assert.equal(step.artifactId, 'a3');
  assert.equal(step.error, undefined);
  const task = recorder.getTask(id);
  assert.deepEqual(task.artifacts, [{ id: 'a3', tool: 'click_element', stepIndex: 1 }]);

  // 缺省 / 非法字段走安全默认值
  const bare = recorder.recordStep(id, { tool: 'weird tool name!', args: null, risk: 'RX', dataLevel: 'L9', decision: 'maybe', route: null });
  assert.equal(bare.tool, 'weirdtoolname');
  assert.equal(bare.risk, '');
  assert.equal(bare.dataLevel, '');
  assert.equal(bare.decision, 'blocked', '未知决策保守落为 blocked');
  assert.equal(bare.outcome, 'executed');
  assert.equal(bare.route.allowed, false, 'decision 为 blocked 时默认 route.allowed=false');
  assert.equal(bare.route.hash, '');
  assert.equal(bare.firstTokenMs, null);
  assert.equal(bare.artifactId, null);
  assert.equal(recorder.recordStep('missing', { tool: 'wait' }), null);
  assert.equal(recorder.recordStep(null, { tool: 'wait' }), null);
});

test('recordStep：argsDigest 脱敏摘要（token=abc / 邮箱 / 长数字不出现原文）', () => {
  const recorder = createTraceRecorder({ now: fakeClock() });
  const id = recorder.startTask({ goal: '表单填写' });
  const step = recorder.recordStep(id, {
    tool: 'type_text',
    args: {
      ref: 3,
      text: '我的密码是 hunter2',
      token: 'abc',
      note: '联系 ' + EMAIL_RAW + ' token=' + TOKEN_RAW,
      phone: PHONE_RAW,
      card: BANK_RAW,
    },
  });
  assert.ok(step.argsDigest && typeof step.argsDigest === 'object');
  assert.match(step.argsDigest.hash, /^[0-9a-f]{16}$/);
  assert.ok(Array.isArray(step.argsDigest.keys));
  assert.ok(step.argsDigest.keys.includes('token') && step.argsDigest.keys.includes('note'));
  // 敏感键值只保留长度，不落原文
  assert.ok(step.argsDigest.brief.includes('token=<3字>'), 'token 键应只保留长度：' + step.argsDigest.brief);
  assert.ok(step.argsDigest.brief.includes('text=<'), 'text 键应只保留长度：' + step.argsDigest.brief);
  assert.ok(!step.argsDigest.brief.includes('hunter2'), 'text 原文不应进入摘要');
  assert.ok(!JSON.stringify(step).includes('hunter2'), '步骤 JSON 不应出现 text 原文');
  assert.ok(!JSON.stringify(step).includes('"abc"'), 'token 原文不应出现');
  assert.ok(!JSON.stringify(step).includes(EMAIL_RAW), '邮箱原文不应出现');
  assert.ok(!JSON.stringify(step).includes(TOKEN_RAW), '密钥原文不应出现');
  assert.ok(!JSON.stringify(step).includes(PHONE_RAW), '手机号原文不应出现');
  assert.ok(!JSON.stringify(step).includes(BANK_RAW), '银行卡号原文不应出现');
  assert.ok(step.argsDigest.brief.includes('<已脱敏:email#'), '邮箱应替换为占位符：' + step.argsDigest.brief);
  assert.ok(step.argsDigest.brief.includes('<已脱敏:phone#'), '手机号应替换为占位符：' + step.argsDigest.brief);
  assert.ok(step.argsDigest.brief.includes('<已脱敏:bankCard#'), '银行卡应替换为占位符：' + step.argsDigest.brief);
  assert.ok(step.argsDigest.brief.includes('token=<已脱敏:token#'), '键值对中的 token 应占位：' + step.argsDigest.brief);

  // 预计算 argsDigest 也会再次脱敏 brief
  const second = recorder.recordStep(id, {
    tool: 'read_page',
    argsDigest: { hash: 'x'.repeat(16), keys: ['a'], brief: 'email ' + EMAIL_RAW, chars: 99 },
  });
  assert.equal(second.argsDigest.hash, 'x'.repeat(16));
  assert.ok(!JSON.stringify(second).includes(EMAIL_RAW));

  // 导出 JSON / JSONL 全文再次脱敏，不出现原文
  const jsonText = recorder.exportTrace({ format: 'json' });
  assertNoRawSecrets(jsonText, 'trace JSON 导出');
  assertNoRawSecrets(recorder.exportTrace({ format: 'jsonl' }), 'trace JSONL 导出');
});

test('addUsage：累加、cached 缺失按 0、estimated 标记保留', () => {
  const recorder = createTraceRecorder({ now: fakeClock() });
  const id = recorder.startTask({ goal: 'g' });
  assert.equal(recorder.addUsage(id, null), null);
  assert.equal(recorder.addUsage(id, 'bad'), null);
  assert.equal(recorder.addUsage('missing', { inputTokens: 1 }), null);

  let tokens = recorder.addUsage(id, { inputTokens: 100, outputTokens: 20, cachedTokens: 40 });
  assert.deepEqual(tokens, { input: 100, output: 20, cached: 40, estimated: false, calls: 1 });
  // cachedTokens 缺失 → 按 0
  tokens = recorder.addUsage(id, { inputTokens: 50, outputTokens: 5 });
  assert.deepEqual(tokens, { input: 150, output: 25, cached: 40, estimated: false, calls: 2 });
  // estimated 标记保留（一旦为真保持为真）
  tokens = recorder.addUsage(id, { inputTokens: 10, outputTokens: 1, cachedTokens: 0, estimated: true });
  assert.equal(tokens.estimated, true);
  assert.equal(tokens.calls, 3);
  tokens = recorder.addUsage(id, { inputTokens: 1, outputTokens: 1, estimated: false });
  assert.equal(tokens.estimated, true, 'estimated 标记不可被后续非估算 usage 清除');
  // 别名形式 { input, output, cached } 与非法值兜底
  tokens = recorder.addUsage(id, { input: 9, output: 2, cached: 3 });
  assert.equal(tokens.input, 170);
  assert.equal(tokens.output, 29);
  assert.equal(tokens.cached, 43);
  assert.equal(tokens.calls, 5);
  tokens = recorder.addUsage(id, { inputTokens: -100, outputTokens: NaN, cachedTokens: Infinity });
  assert.equal(tokens.input, 170, '负数忽略');
  assert.equal(tokens.cached, 43, 'Infinity 忽略');
  // 步骤里的 token 不计入 task.tokens（避免与 addUsage 重复）
  recorder.recordStep(id, { tool: 'wait', args: { ms: 100 }, inputTokens: 999, outputTokens: 999, cachedTokens: 999 });
  assert.equal(recorder.getTask(id).tokens.input, 170);
});

test('addTiming：累加口径、首 token 取首个、峰值取最大', () => {
  const recorder = createTraceRecorder({ now: fakeClock() });
  const id = recorder.startTask({ goal: 'g' });
  let timings = recorder.addTiming(id, { preprocessMs: 5, toolLocalMs: 10, modelWaitMs: 100, firstTokenMs: 30, eventLoopLagMs: 4 });
  assert.deepEqual(timings, {
    preprocessMs: 5,
    toolLocalMs: 10,
    modelWaitMs: 100,
    firstTokenMs: 30,
    totalMs: 0,
    peakEventLoopLagMs: 4,
  });
  timings = recorder.addTiming(id, { preprocessMs: 2.5, toolLocalMs: 3.25, modelWaitMs: 50.5, firstTokenMs: 12, peakEventLoopLagMs: 9 });
  assert.equal(timings.preprocessMs, 7.5);
  assert.equal(timings.toolLocalMs, 13.25);
  assert.equal(timings.modelWaitMs, 150.5);
  assert.equal(timings.firstTokenMs, 30, '任务级首 token 取首个非空值');
  assert.equal(timings.peakEventLoopLagMs, 9, '事件循环延迟取峰值');
  timings = recorder.addTiming(id, { eventLoopLagMs: 2, peakEventLoopLagMs: 3 });
  assert.equal(timings.peakEventLoopLagMs, 9);
  timings = recorder.addTiming(id, {});
  assert.equal(timings.preprocessMs, 7.5);
  assert.equal(timings.firstTokenMs, 30);

  // recordStep 自动并入同名字段耗时
  recorder.recordStep(id, { tool: 'read_page', localMs: 6, preprocessMs: 1, modelWaitMs: 20, firstTokenMs: 8, eventLoopLagMs: 15 });
  const task = recorder.getTask(id);
  assert.equal(task.timings.toolLocalMs, 19.25);
  assert.equal(task.timings.preprocessMs, 8.5);
  assert.equal(task.timings.modelWaitMs, 170.5);
  assert.equal(task.timings.firstTokenMs, 30, '后续步骤的首 token 不覆盖任务级首个值');
  assert.equal(task.timings.peakEventLoopLagMs, 15);
  // 步骤自身保留每步首 token / 耗时明细
  assert.equal(task.steps[0].firstTokenMs, 8);
  assert.equal(task.steps[0].localMs, 6);
  assert.equal(task.steps[0].modelWaitMs, 20);
});

test('endTask：status 白名单、冻结、totalMs 计算与幂等', () => {
  // 注入时钟：startTask 消耗一次（1000），endTask 消耗一次（1010 + 步进 → endedAt=1010, totalMs=10）
  const recorder = createTraceRecorder({ now: fakeClock(1000, 10) });
  const id = recorder.startTask({ goal: 'g' });
  recorder.recordStep(id, { tool: 'wait', args: { ms: 100 } });
  const ended = recorder.endTask(id, { status: 'completed' });
  assert.equal(ended.status, 'completed');
  assert.equal(ended.endedAt, 1010);
  assert.equal(ended.timings.totalMs, 10, '默认 totalMs = endedAt - startedAt');
  assert.ok(Object.isFrozen(ended), 'endTask 返回对象应冻结');
  assert.ok(Object.isFrozen(ended.timings), '嵌套对象应冻结');
  assert.ok(Object.isFrozen(ended.steps[0]), '步骤对象应冻结');
  assert.throws(() => {
    ended.status = 'error';
  }, TypeError);
  // 已结束任务不可再写入
  assert.equal(recorder.recordStep(id, { tool: 'wait' }), null);
  assert.equal(recorder.addUsage(id, { inputTokens: 1 }), null);
  assert.equal(recorder.addTiming(id, { preprocessMs: 1 }), null);
  assert.equal(recorder.addDecision(id, { tool: 'x', decision: 'deny' }), null);
  // 重复 endTask 幂等
  assert.equal(recorder.endTask(id, { status: 'error' }), ended);
  assert.equal(recorder.endTask(id, { status: 'error' }).status, 'completed');

  // 显式 totalMs 优先
  const id2 = recorder.startTask({ goal: 'g2' });
  const ended2 = recorder.endTask(id2, { status: 'exceeded', error: '预算超限 token=' + TOKEN_RAW, totalMs: 123.4567 });
  assert.equal(ended2.timings.totalMs, 123.457);
  assert.equal(ended2.status, 'exceeded');
  assert.ok(!ended2.error.includes(TOKEN_RAW), '错误摘要应脱敏');
  assert.ok(ended2.error.includes('<已脱敏:token#'));

  // status 白名单：非法值按 error 处理；缺省按 completed
  for (const bad of ['finished', 'running', 'COMPLETED', 123, {}]) {
    const rid = recorder.startTask({ goal: 'bad' });
    assert.equal(recorder.endTask(rid, { status: bad }).status, 'error', '非法 status 应落为 error：' + String(bad));
  }
  const defaultId = recorder.startTask({ goal: 'default' });
  assert.equal(recorder.endTask(defaultId).status, 'completed');
  assert.equal(recorder.endTask('missing'), null);
  assert.equal(recorder.endTask(null), null);
});

test('addDecision：脱敏、归一化与上限', () => {
  const recorder = createTraceRecorder({ maxTasks: 2, now: fakeClock() });
  const id = recorder.startTask({ goal: 'g' });
  const entry = recorder.addDecision(id, { tool: 'egress', decision: 'confirm', reason: '外发 ' + EMAIL_RAW + ' token=' + TOKEN_RAW });
  assert.equal(entry.tool, 'egress');
  assert.equal(entry.decision, 'confirm');
  assert.equal(typeof entry.at, 'number');
  assert.ok(!entry.reason.includes(EMAIL_RAW));
  assert.ok(!entry.reason.includes(TOKEN_RAW));
  assert.equal(recorder.addDecision(id, { tool: 'egress', decision: 'bogus' }).decision, 'blocked');
  for (let i = 0; i < 120; i++) recorder.addDecision(id, { tool: 'x', decision: 'deny', reason: 'r' + i });
  const task = recorder.getTask(id);
  assert.equal(task.decisions.length, 100, 'decisions 上限 100，丢最旧');
  assert.equal(task.decisions[task.decisions.length - 1].reason, 'r119');
  assert.equal(recorder.addDecision('missing', {}), null);
});

test('listTasks：按启动时间倒序、status/since/limit 过滤', () => {
  let clock = 5000;
  const recorder = createTraceRecorder({ now: () => (clock += 100) });
  const a = recorder.startTask({ goal: 'A' });
  const b = recorder.startTask({ goal: 'B' });
  const c = recorder.startTask({ goal: 'C' });
  const d = recorder.startTask({ goal: 'D' });
  recorder.endTask(a, { status: 'completed' });
  recorder.endTask(b, { status: 'error' });
  recorder.endTask(c, { status: 'completed' });
  // d 保持 running

  const all = recorder.listTasks();
  assert.deepEqual(all.map(task => task.id), [d, c, b, a], '最新启动在前');
  assert.deepEqual(recorder.listTasks({ status: 'completed' }).map(task => task.id), [c, a]);
  assert.deepEqual(recorder.listTasks({ status: 'running' }).map(task => task.id), [d]);
  assert.deepEqual(recorder.listTasks({ limit: 2 }).map(task => task.id), [d, c]);
  assert.deepEqual(recorder.listTasks({ status: 'completed', limit: 1 }).map(task => task.id), [c]);
  assert.deepEqual(recorder.listTasks({ status: 'cancelled' }), []);
  const sinceC = recorder.getTask(c).startedAt;
  assert.deepEqual(recorder.listTasks({ since: sinceC }).map(task => task.id), [d, c]);
  assert.deepEqual(recorder.listTasks({ since: sinceC + 1 }).map(task => task.id), [d]);
  assert.deepEqual(recorder.listTasks({ limit: 0 }).map(task => task.id), [d, c, b, a], 'limit=0 表示不限');
  // 返回副本：修改不影响内部状态
  all[0].goal = 'hacked';
  all[0].steps.push({ index: 99 });
  assert.equal(recorder.getTask(d).goal, 'D');
  assert.equal(recorder.getTask(d).steps.length, 0);
  // 结束后的任务同样可读
  recorder.endTask(d, { status: 'cancelled' });
  assert.deepEqual(recorder.listTasks({ status: 'cancelled' }).map(task => task.id), [d]);
});

test('peek：深拷贝隔离与 clear / dispose', () => {
  const recorder = createTraceRecorder({ now: fakeClock() });
  const id = recorder.startTask({ goal: '原始目标' });
  recorder.recordStep(id, { tool: 'read_page', args: { ref: 1 } });
  recorder.addUsage(id, { inputTokens: 10, outputTokens: 2 });
  const view = recorder.peek();
  assert.equal(view.current, id);
  assert.equal(view.maxTasks, MAX_TRACE_TASKS);
  assert.equal(view.tasks.length, 1);
  view.tasks[0].goal = '被外部改写';
  view.tasks[0].steps[0].tool = 'hacked';
  view.tasks[0].steps.push({ index: 2 });
  view.tasks[0].tokens.input = 99999;
  view.tasks.push({ id: 'fake' });
  const internal = recorder.getTask(id);
  assert.equal(internal.goal, '原始目标');
  assert.equal(internal.steps.length, 1);
  assert.equal(internal.steps[0].tool, 'read_page');
  assert.equal(internal.tokens.input, 10);
  assert.equal(recorder.peek().tasks.length, 1);

  // clear：清空任务与计数，实例仍可继续使用
  recorder.clear();
  assert.equal(recorder.size, 0);
  assert.equal(recorder.current, '');
  assert.deepEqual(recorder.listTasks(), []);
  assert.equal(recorder.getTask(id), null);
  assert.equal(recorder.peek().tasksDropped, 0);
  const nextId = recorder.startTask({ goal: '新任务' });
  assert.equal(nextId, 't2', 'clear 后 id 不复用（单调递增）');
  assert.equal(recorder.size, 1);

  // dispose：清空并拒绝后续写入；读取接口安全返回空
  recorder.dispose();
  assert.equal(recorder.size, 0);
  assert.equal(recorder.startTask({ goal: 'x' }), null);
  assert.equal(recorder.recordStep(nextId, { tool: 'wait' }), null);
  assert.equal(recorder.addUsage(nextId, { inputTokens: 1 }), null);
  assert.equal(recorder.addTiming(nextId, { preprocessMs: 1 }), null);
  assert.equal(recorder.addDecision(nextId, { tool: 'x' }), null);
  assert.equal(recorder.endTask(nextId), null);
  assert.deepEqual(recorder.listTasks(), []);
  assert.deepEqual(recorder.peek().tasks, []);
  assert.equal(recorder.stats().tasks, 0);
  const emptyExport = JSON.parse(recorder.exportTrace({ format: 'json' }));
  assert.deepEqual(emptyExport.tasks, []);
  assert.equal(recorder.exportTrace({ format: 'jsonl' }), '');
});

test('exportTrace：json 可解析、jsonl 逐行可解析、未知格式回退 json、导出时再次脱敏', () => {
  const recorder = createTraceRecorder({ now: fakeClock() });
  const id = recorder.startTask({ goal: '排查网络请求 ' + EMAIL_RAW, model: 'm1', protocol: 'anthropic' });
  recorder.recordStep(id, {
    tool: 'get_response_body',
    args: { id: 12, note: 'token=' + TOKEN_RAW + ' mail ' + EMAIL_RAW },
    risk: 'R0',
    dataLevel: 'L2',
    route: { allowed: true, hash: 'routehash' },
    decision: 'allow',
    reason: 'R0 默认放行',
    outcome: 'executed',
    localMs: 3,
    inputTokens: 500,
    cachedTokens: 300,
    outputTokens: 40,
    artifactId: 'a1',
  });
  recorder.addUsage(id, { inputTokens: 500, outputTokens: 40, cachedTokens: 300 });
  recorder.addDecision(id, { tool: 'egress', decision: 'confirm', reason: 'L2 外发确认 ' + EMAIL_RAW });
  recorder.endTask(id, { status: 'completed', error: '注意 token=' + TOKEN_RAW });
  const id2 = recorder.startTask({ goal: '第二个任务' });
  recorder.endTask(id2, { status: 'error', error: '失败' });

  const jsonText = recorder.exportTrace({ format: 'json' });
  assert.equal(typeof jsonText, 'string');
  const parsed = JSON.parse(jsonText);
  assert.equal(parsed.version, TRACE_VERSION);
  assert.equal(typeof parsed.exportedAt, 'number');
  assert.equal(parsed.stats.tasks, 2);
  assert.equal(parsed.tasks.length, 2);
  assert.equal(parsed.tasks[0].id, id);
  assert.deepEqual(parsed.tasks.map(task => task.status), ['completed', 'error']);
  assertNoRawSecrets(jsonText, 'exportTrace(json)');

  const jsonlText = recorder.exportTrace({ format: 'jsonl' });
  const lines = jsonlText.split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const task = JSON.parse(line);
    assert.equal(typeof task.id, 'string');
    assert.ok(task.steps.length >= 0);
  }
  assertNoRawSecrets(jsonlText, 'exportTrace(jsonl)');

  // 未知 / 缺省格式回退 json
  assert.equal(JSON.parse(recorder.exportTrace()).tasks.length, 2);
  assert.equal(JSON.parse(recorder.exportTrace({ format: 'xml' })).tasks.length, 2);
  assert.equal(JSON.parse(recorder.exportTrace({ format: 'JSONL' }).split('\n')[0]) && null, null);

  // 内部状态不受导出影响
  assert.equal(recorder.size, 2);
});

test('stats：成功率、均值/峰值、阶段耗时占比、0 任务防除零', () => {
  const empty = createTraceRecorder();
  const zero = empty.stats();
  assert.equal(zero.tasks, 0);
  assert.equal(zero.finished, 0);
  assert.equal(zero.successRate, 0);
  assert.equal(zero.steps.avg, 0);
  assert.equal(zero.steps.max, 0);
  assert.equal(zero.tokens.avgInput, 0);
  assert.equal(zero.tokens.peakInput, 0);
  assert.equal(zero.tokens.avgCached, 0);
  assert.equal(zero.tokens.avgOutput, 0);
  assert.equal(zero.tokens.cacheHitRate, 0);
  assert.equal(zero.timings.avgTotalMs, 0);
  assert.equal(zero.timings.avgFirstTokenMs, 0);
  assert.equal(zero.timings.peakEventLoopLagMs, 0);
  assert.deepEqual(zero.ratios, { preprocess: 0, toolLocal: 0, modelWait: 0, other: 0 });
  assert.deepEqual(zero.decisions, { allow: 0, confirm: 0, deny: 0, blocked: 0, timeout: 0 });
  assert.equal(zero.tokens.estimatedTasks, 0);
  for (const value of [zero.successRate, zero.tokens.cacheHitRate, ...Object.values(zero.ratios)]) {
    assert.ok(Number.isFinite(value), '0 任务不能产生 NaN / Infinity');
  }

  const recorder = createTraceRecorder({ now: fakeClock() });
  // 任务 A：completed，1 步 allow，tokens 100/20/40，耗时 预 10 + 工具 20 + 模型 50 = 80，总 100 → other 20
  const a = recorder.startTask({ goal: 'A' });
  recorder.recordStep(a, { tool: 'read_page', decision: 'allow', localMs: 20, preprocessMs: 10, modelWaitMs: 50, firstTokenMs: 30, eventLoopLagMs: 12, inputTokens: 100, cachedTokens: 40, outputTokens: 20 });
  recorder.addUsage(a, { inputTokens: 100, outputTokens: 20, cachedTokens: 40 });
  recorder.addTiming(a, { eventLoopLagMs: 5 });
  recorder.endTask(a, { status: 'completed', totalMs: 100 });
  // 任务 B：error，2 步 confirm + deny，tokens 300/40/0，耗时 预 30 + 工具 40 + 模型 150 = 220，总 200 → other 0（下限）
  const b = recorder.startTask({ goal: 'B' });
  recorder.recordStep(b, { tool: 'click_element', decision: 'confirm', localMs: 25, preprocessMs: 15, modelWaitMs: 75, firstTokenMs: 10, eventLoopLagMs: 30, inputTokens: 150, cachedTokens: 0, outputTokens: 20 });
  recorder.recordStep(b, { tool: 'click_element', decision: 'deny', localMs: 15, preprocessMs: 15, modelWaitMs: 75, outcome: 'denied', error: '用户拒绝' });
  recorder.addUsage(b, { inputTokens: 300, outputTokens: 40, estimated: true });
  recorder.endTask(b, { status: 'error', error: 'boom', totalMs: 200 });
  // 任务 C：exceeded，0 步
  const c = recorder.startTask({ goal: 'C' });
  recorder.endTask(c, { status: 'exceeded', totalMs: 0 });
  // 任务 D：running（未结束）不计入 finished
  const d = recorder.startTask({ goal: 'D' });

  const stats = recorder.stats();
  assert.equal(stats.tasks, 4);
  assert.equal(stats.running, 1);
  assert.equal(stats.finished, 3);
  assert.deepEqual(stats.counts, { completed: 1, error: 1, cancelled: 0, exceeded: 1, running: 1 });
  assert.equal(stats.successRate, 0.333333, '1/3 完成');
  // 步骤：A 1 + B 2 + C 0 + D 0 = 3，均值 0.75，最大 2
  assert.equal(stats.steps.total, 3);
  assert.equal(stats.steps.avg, 0.75);
  assert.equal(stats.steps.max, 2);
  // tokens 每任务口径：输入 100/300/0/0 → 均值 100，峰值 300；缓存 40/0/0/0；输出 20/40/0/0
  assert.equal(stats.tokens.totalInput, 400);
  assert.equal(stats.tokens.avgInput, 100);
  assert.equal(stats.tokens.peakInput, 300);
  assert.equal(stats.tokens.avgCached, 10);
  assert.equal(stats.tokens.peakCached, 40);
  assert.equal(stats.tokens.avgOutput, 15);
  assert.equal(stats.tokens.peakOutput, 40);
  assert.equal(stats.tokens.cacheHitRate, 0.1, '40 / 400');
  assert.equal(stats.tokens.estimatedTasks, 1);
  assert.equal(stats.peak.inputTokens, 300);
  // 耗时：总 100/200/0/0 → 均值 75，峰值 200；预 (10+30)/4=10；工具 (20+40)/4=15；模型 (50+150)/4=50
  assert.equal(stats.timings.avgTotalMs, 75);
  assert.equal(stats.timings.peakTotalMs, 200);
  assert.equal(stats.timings.avgPreprocessMs, 10);
  assert.equal(stats.timings.avgToolLocalMs, 15);
  assert.equal(stats.timings.avgModelWaitMs, 50);
  assert.equal(stats.timings.otherMs, 0, 'other = max(0, 75 - 10 - 15 - 50)');
  assert.equal(stats.timings.avgFirstTokenMs, 20, '有首 token 的任务 (30 + 10) / 2');
  assert.equal(stats.timings.firstTokenSamples, 2);
  assert.equal(stats.timings.avgPeakEventLoopLagMs, 21, '(12 + 30) / 2，任务 C/D 无采样');
  assert.equal(stats.timings.peakEventLoopLagMs, 30);
  // 占比相对 avgTotalMs=75
  assert.equal(stats.ratios.preprocess, 0.133333);
  assert.equal(stats.ratios.toolLocal, 0.2);
  assert.equal(stats.ratios.modelWait, 0.666667);
  assert.equal(stats.ratios.other, 0);
  const ratioSum = stats.ratios.preprocess + stats.ratios.toolLocal + stats.ratios.modelWait + stats.ratios.other;
  assert.ok(Math.abs(ratioSum - 1) < 1e-5, '各阶段占比之和应约等于 1：' + ratioSum);
  // 决策直方图（步骤级）：allow 1、confirm 1、deny 1
  assert.deepEqual(stats.decisions, { allow: 1, confirm: 1, deny: 1, blocked: 0, timeout: 0 });

  // 结束任务 D 后成功率变为 1/4
  recorder.endTask(d, { status: 'cancelled' });
  const after = recorder.stats();
  assert.equal(after.running, 0);
  assert.equal(after.finished, 4);
  assert.equal(after.successRate, 0.25);
  // 已冻结任务不受统计影响
  assert.equal(after.tasks, 4);
});

test('summarizeTraceTask：可读文本 / JSON 行，再次脱敏且不改入参', () => {
  assert.equal(summarizeTraceTask(null), '');
  assert.equal(summarizeTraceTask('x'), '');
  const recorder = createTraceRecorder({ now: fakeClock() });
  const id = recorder.startTask({ goal: '读取页面 ' + EMAIL_RAW, model: 'm1', protocol: 'openai' });
  recorder.recordStep(id, { tool: 'read_page', localMs: 5, preprocessMs: 2, modelWaitMs: 20, firstTokenMs: 11, artifactId: 'a1' });
  recorder.addUsage(id, { inputTokens: 1000, outputTokens: 80, cachedTokens: 600 });
  const done = recorder.endTask(id, { status: 'completed', totalMs: 40 });

  const text = summarizeTraceTask(done);
  assert.equal(typeof text, 'string');
  assert.ok(text.startsWith('[trace] t1 status=completed'), text);
  assert.ok(text.includes('steps=1'), text);
  assert.ok(text.includes('tokens=in:1000/cached:600/out:80'), text);
  assert.ok(text.includes('totalMs=40'), text);
  assert.ok(text.includes('firstTokenMs=11'), text);
  assert.ok(text.includes('preprocessMs=2'), text);
  assert.ok(text.includes('toolLocalMs=5'), text);
  assert.ok(text.includes('modelWaitMs=20'), text);
  assert.ok(!text.includes('\n'), '可读摘要应为单行');
  assertNoRawSecrets(text, 'summarizeTraceTask 文本');

  const jsonLine = summarizeTraceTask(done, { format: 'json' });
  assert.ok(!jsonLine.includes('\n'));
  const parsed = JSON.parse(jsonLine);
  assert.equal(parsed.id, 't1');
  assert.equal(parsed.status, 'completed');
  assert.equal(parsed.steps, 1);
  assert.deepEqual(parsed.tokens, { input: 1000, output: 80, cached: 600, estimated: false, calls: 1 });
  assert.equal(parsed.timings.totalMs, 40);
  assert.equal(parsed.timings.firstTokenMs, 11);
  assert.equal(parsed.artifacts, 1);
  assert.equal(parsed.stepsDropped, 0);
  assertNoRawSecrets(jsonLine, 'summarizeTraceTask JSON');
  // 不改入参（冻结对象不可写；普通对象同样不应被改写）
  assert.ok(done.goal.includes('<已脱敏:email#'), '任务对象的 goal 应已脱敏');

  // 非冻结的普通对象（可能来自外部）：摘要本身也必须脱敏，且不得改写入参
  const dirty = { id: 'x', status: 'error', goal: 'token=' + TOKEN_RAW, tokens: { input: 1 }, timings: {}, steps: [], error: 'mail ' + EMAIL_RAW };
  const dirtyBefore = JSON.stringify(dirty);
  assertNoRawSecrets(summarizeTraceTask(dirty), '非法摘要脱敏');
  assertNoRawSecrets(summarizeTraceTask(dirty, { format: 'json' }), '非法摘要 JSON 脱敏');
  assert.equal(JSON.stringify(dirty), dirtyBefore, 'summarizeTraceTask 不应修改入参');
});

test('computeTokenSectionRatios：estimate / planBudget / 缺失字段回退', () => {
  // 空 / 非法输入：全 0，不产生 NaN
  for (const input of [undefined, null, {}, 'bad', 42]) {
    const ratios = computeTokenSectionRatios(input);
    assert.equal(ratios.source, 'none');
    assert.equal(ratios.total, 0);
    assert.deepEqual(ratios.sections, []);
    assert.deepEqual(ratios.ratios, {});
    assert.deepEqual(ratios.autoContext, { tokens: 0, ratio: 0 });
  }

  // estimateRequestTokens 口径：system 400 / tools 300 / messages 300 → total 1000
  const estimate = estimateRequestTokens({
    system: '甲'.repeat(400),
    tools: [{ name: 't', description: 'd', parameters: {} }],
    messages: [{ role: 'user', content: '乙'.repeat(300) }],
  });
  const fromEstimate = computeTokenSectionRatios(estimate);
  assert.equal(fromEstimate.source, 'estimate');
  assert.equal(fromEstimate.total, estimate.total);
  assert.deepEqual(fromEstimate.sections.map(section => section.id), ['systemSkills', 'toolSchemas', 'messages']);
  assert.equal(fromEstimate.sections[0].tokens, estimate.system);
  assert.equal(fromEstimate.sections[1].tokens, estimate.tools);
  assert.equal(fromEstimate.sections[2].tokens, estimate.messages);
  assert.ok(Math.abs(fromEstimate.ratios.systemSkills - estimate.system / estimate.total) < 1e-5);
  assert.ok(Math.abs(fromEstimate.ratios.toolSchemas - estimate.tools / estimate.total) < 1e-5);
  assert.ok(Math.abs(fromEstimate.ratios.messages - estimate.messages / estimate.total) < 1e-5);
  assert.deepEqual(fromEstimate.missing, []);

  // trimToBudget 口径（含 estimate 嵌套 + lastContext.tokens）
  const plan = planBudget({ contextWindow: 8000 });
  const trimmed = trimToBudget({
    system: '系统提示'.repeat(100),
    tools: [{ name: 't', description: 'd', parameters: {} }],
    messages: [{ role: 'user', content: '你好'.repeat(100) }],
  }, plan);
  const fromTrim = computeTokenSectionRatios({ ...trimmed, lastContext: { tokens: trimmed.estimate.system > 0 ? 50 : 0 } });
  assert.equal(fromTrim.source, 'estimate');
  assert.equal(fromTrim.total, trimmed.estimate.total);
  assert.equal(fromTrim.sections[0].tokens, trimmed.estimate.system);
  assert.equal(fromTrim.sections[1].tokens, trimmed.estimate.tools);
  assert.equal(fromTrim.sections[2].tokens, trimmed.estimate.messages);
  assert.equal(fromTrim.autoContext.tokens, 50);
  assert.ok(Math.abs(fromTrim.autoContext.ratio - 50 / trimmed.estimate.total) < 1e-5);

  // planBudget 预算段口径：systemSkills 2500 / toolSchemas 3000 / autoContext 1200 / toolResult 800 = 7500
  const fromPlan = computeTokenSectionRatios(plan);
  assert.equal(fromPlan.source, 'segments');
  assert.equal(fromPlan.total, 7500);
  assert.deepEqual(fromPlan.sections.map(section => section.id), ['systemSkills', 'toolSchemas', 'autoContext', 'toolResult']);
  assert.deepEqual(fromPlan.sections.map(section => section.tokens), [2500, 3000, 1200, 800]);
  assert.ok(Math.abs(fromPlan.ratios.systemSkills - 2500 / 7500) < 1e-5);
  assert.ok(Math.abs(fromPlan.ratios.toolSchemas - 3000 / 7500) < 1e-5);
  assert.ok(Math.abs(fromPlan.ratios.autoContext - 1200 / 7500) < 1e-5);
  assert.ok(Math.abs(fromPlan.ratios.toolResult - 800 / 7500) < 1e-5);

  // 缺失字段安全回退：只给 system → 其余为 0 且列入 missing
  const partial = computeTokenSectionRatios({ estimate: { system: 200 } });
  assert.equal(partial.source, 'estimate');
  assert.equal(partial.total, 200);
  assert.deepEqual(partial.sections, [
    { id: 'systemSkills', tokens: 200, ratio: 1 },
    { id: 'toolSchemas', tokens: 0, ratio: 0 },
    { id: 'messages', tokens: 0, ratio: 0 },
  ]);
  assert.deepEqual(partial.missing, ['toolSchemas', 'messages']);
  // 分段和小于外部 total 时以外部 total 为分母；分段和更大时取分段和
  const withTotal = computeTokenSectionRatios({ system: 100, tools: 100, messages: 100, total: 600 });
  assert.equal(withTotal.total, 600);
  assert.equal(withTotal.ratios.systemSkills, 0.166667);
  const smallerTotal = computeTokenSectionRatios({ system: 100, tools: 100, messages: 100, total: 10 });
  assert.equal(smallerTotal.total, 300);
  // 只有 lastRequestTokens 时：total 保留，无分段
  const onlyTotal = computeTokenSectionRatios({ lastRequestTokens: 900, lastContext: { tokens: 90 } });
  assert.equal(onlyTotal.source, 'none');
  assert.equal(onlyTotal.total, 900);
  assert.equal(onlyTotal.autoContext.tokens, 90);
  assert.equal(onlyTotal.autoContext.ratio, 0.1);
  // segments 部分缺失：缺的段为 0 并列入 missing
  const partialSegments = computeTokenSectionRatios({ segments: { systemSkills: 100, toolSchemas: 100 } });
  assert.equal(partialSegments.source, 'segments');
  assert.equal(partialSegments.total, 200);
  assert.deepEqual(partialSegments.missing, ['autoContext', 'toolResult']);
});

test('零定时器 / 零监听：模块加载与运行后不产生任何活跃定时器或监听', () => {
  const script = `
    'use strict';
    const before = process.getActiveResourcesInfo().slice().sort();
    const eventsBefore = process.eventNames().map(name => name + ':' + process.listenerCount(name)).join('|');
    const trace = require('./src/main/agent-trace');
    const recorder = trace.createTraceRecorder({ maxTasks: 5, maxSteps: 5 });
    const id = recorder.startTask({ goal: 'g' });
    for (let i = 0; i < 20; i++) recorder.recordStep(id, { tool: 'read_page', args: { ref: i } });
    recorder.addUsage(id, { inputTokens: 1, outputTokens: 1 });
    recorder.addTiming(id, { preprocessMs: 1 });
    recorder.addDecision(id, { tool: 'egress', decision: 'allow' });
    recorder.peek();
    recorder.listTasks();
    recorder.stats();
    recorder.exportTrace({ format: 'json' });
    trace.summarizeTraceTask(recorder.endTask(id, { status: 'completed' }));
    trace.computeTokenSectionRatios({});
    const after = process.getActiveResourcesInfo().slice().sort();
    const eventsAfter = process.eventNames().map(name => name + ':' + process.listenerCount(name)).join('|');
    const bad = after.filter(name => /Timeout|Immediate|TCP|UDP|PipeServer|SignalWrap|ChildProcess/i.test(name));
    if (bad.length) { console.error('活跃句柄: ' + bad.join(',')); process.exit(2); }
    if (eventsAfter !== eventsBefore) { console.error('监听发生变化: ' + eventsBefore + ' => ' + eventsAfter); process.exit(3); }
    console.log(JSON.stringify({ before, after }));
  `;
  const result = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, '子进程应无活跃定时器/监听：' + (result.stderr || result.stdout));
  const out = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.deepEqual(out.after, out.before, '运行前后活跃资源应一致');
  // 源码层面也不包含定时器 / 监听注册 API
  const source = require('node:fs').readFileSync(path.join(ROOT, 'src/main/agent-trace.js'), 'utf8');
  for (const forbidden of ['setTimeout', 'setInterval', 'setImmediate', 'process.on(', 'addListener(', 'new EventEmitter']) {
    assert.ok(!source.includes(forbidden), 'trace 模块不应使用 ' + forbidden);
  }
});

test('性能：1000 步写入 + 1000 次 usage/timing 记录耗时 < 200ms', () => {
  const recorder = createTraceRecorder({ maxSteps: 60 });
  const id = recorder.startTask({ goal: '性能测试' });
  const startedAt = process.hrtime.bigint();
  for (let i = 0; i < 1000; i++) {
    recorder.recordStep(id, {
      tool: i % 2 ? 'read_page' : 'click_element',
      args: { ref: i, note: '第 ' + i + ' 步 alice@example.com', token: 'abc' },
      risk: 'R2',
      dataLevel: 'L1',
      route: { allowed: true, hash: 'h' + i },
      decision: i % 3 === 0 ? 'confirm' : 'allow',
      reason: 'user-confirmed',
      outcome: 'executed',
      localMs: 1.5,
      preprocessMs: 0.5,
      modelWaitMs: 12.25,
      firstTokenMs: 4,
      inputTokens: 120,
      cachedTokens: 80,
      outputTokens: 16,
      eventLoopLagMs: i % 10,
    });
    recorder.addUsage(id, { inputTokens: 120, outputTokens: 16, cachedTokens: 80 });
    recorder.addTiming(id, { preprocessMs: 0.5, modelWaitMs: 12.25 });
  }
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  assert.ok(elapsedMs < 200, `1000 步写入耗时 ${elapsedMs.toFixed(1)}ms 应 < 200ms`);
  const task = recorder.getTask(id);
  assert.equal(task.steps.length, 60, '步骤环形上限生效');
  assert.equal(task.stepsDropped, 940);
  assert.equal(task.steps[59].index, 1000, '最末步骤 index 仍为 1000');
  assert.equal(task.tokens.input, 120000);
  assert.equal(task.tokens.calls, 1000);
  // 导出一次也应保持合理耗时（不强制，仅避免回归成指数级）
  const exportStart = process.hrtime.bigint();
  const text = recorder.exportTrace({ format: 'json' });
  const exportMs = Number(process.hrtime.bigint() - exportStart) / 1e6;
  assert.ok(exportMs < 500, `导出耗时 ${exportMs.toFixed(1)}ms 应 < 500ms`);
  assert.ok(!text.includes('alice@example.com'));
  console.log(`# 性能：1000 步写入 ${elapsedMs.toFixed(1)}ms，导出 ${exportMs.toFixed(1)}ms`);
});
