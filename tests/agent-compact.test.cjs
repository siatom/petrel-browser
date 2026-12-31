'use strict';

// A6 会话压缩与滚动摘要测试（纯 Node，不依赖 Electron）：
//   一、agent-compact 纯函数单元测试：摘要提示/解析、预算触发阈值、摘要替换与折叠行复用、滚动合并、
//       编排器（缓存/次数上限/失败与超时回退信号/滚动摘要）、回退轻量裁剪、长对话 token 明显下降；
//   二、agent.js 集成测试（createAgent + 模拟 AI 服务）：
//       1) 长对话触发压缩：摘要进入请求、关键约束保留、token 明显下降、每步不重复生成、审计与持久化；
//       2) 摘要生成失败（外发闸门拒绝/异常）→ 回退轻量裁剪；
//       3) 摘要超时 + 单次运行调用次数上限（默认 2）；
//       4) 持久化摘要恢复：重启后直接复用摘要、不重复生成摘要请求；
//       5) 向后兼容：旧会话无摘要可正常压缩；损坏摘要被丢弃不影响会话加载。
//   三、agent-store 摘要持久化白名单校验（sanitizeStoredSummary）。
//
// 运行：node tests/agent-compact.test.cjs

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const compact = require('../src/main/agent-compact');
const {
  buildSummaryPrompt,
  parseSummary,
  formatSummaryText,
  normalizeSummary,
  shouldCompact,
  compactMessages,
  fallbackTrim,
  mergeSummary,
  createCompactor,
  messageTokens,
  SUMMARY_SYSTEM_PROMPT,
} = compact;

// 在 require agent.js 之前包装 agent-store：记录落盘的会话对象（验证摘要持久化载荷）。
const storePath = require.resolve('../src/main/agent-store');
const storeModule = require(storePath);
const savedConversations = [];
const realCreateStore = storeModule.createAgentStore;
require.cache[storePath].exports = {
  ...storeModule,
  createAgentStore(dir) {
    const store = realCreateStore(dir);
    return {
      ...store,
      saveConversation(conversation) {
        try {
          savedConversations.push(JSON.parse(JSON.stringify(conversation)));
        } catch {
          // 记录失败不影响测试主流程。
        }
        return store.saveConversation(conversation);
      },
    };
  },
};
const { createAgent } = require('../src/main/agent');
const { t } = require('../src/main/i18n');
const { EGRESS_DENY_MESSAGE } = require('../src/main/agent-egress');
const { sanitizeStoredSummary } = storeModule;

const ORIGIN = 'https://example.com';
const PAGE_URL = ORIGIN + '/login';
const API_KEY = 'sk-secret-1234567890';
const EMAIL = 'alice@example.com';
const PHONE = '13800138000';

const DEFAULT_SUMMARY = [
  '用户目标：读取页面并记录关键信息',
  '已完成动作：',
  '- 调用 get_browser_state 读取浏览器状态',
  '关键事实：',
  '- 第 1 轮页面标题为 Example',
  '约束与禁止项：',
  '- 不要删除任何书签',
  '- 不要修改用户密码',
  '未决问题：',
  '（无）',
].join('\n');

// ---------------------------------------------------------------------------
// 一、单元测试
// ---------------------------------------------------------------------------

function testParseAndFormat() {
  const text = [
    '## 用户目标：整理书签',
    '已完成动作：',
    '- 调用 list_bookmarks',
    '关键事实：',
    '- 共 3 个书签',
    '约束与禁止项：',
    '- 不要删除任何书签',
    '- 不要提交表单',
    '未决问题：',
    '- 是否导出 CSV',
  ].join('\n');
  const parsed = parseSummary(text);
  assert.equal(parsed.structured, true, '结构化文本应解析成功');
  assert.equal(parsed.goal, '整理书签');
  assert.deepEqual(parsed.actions, ['调用 list_bookmarks']);
  assert.deepEqual(parsed.facts, ['共 3 个书签']);
  assert.deepEqual(parsed.constraints, ['不要删除任何书签', '不要提交表单']);
  assert.deepEqual(parsed.open, ['是否导出 CSV']);
  assert.ok(parsed.text.includes('约束与禁止项'), '格式化文本应包含约束字段');

  const jsonText = '```json\n{"goal":"目标A","actions":["a1","a2"],"facts":["f1"],"constraints":["c1"],"open":["o1"]}\n```';
  const fromJson = parseSummary(jsonText);
  assert.equal(fromJson.structured, true, 'JSON 形态应解析成功');
  assert.equal(fromJson.goal, '目标A');
  assert.deepEqual(fromJson.actions, ['a1', 'a2']);
  assert.deepEqual(fromJson.constraints, ['c1']);

  const fromObject = parseSummary({ goal: '对象目标', constraints: ['c1', 'c1'], actions: ['（无）', 'a1'] });
  assert.equal(fromObject.structured, true);
  assert.deepEqual(fromObject.constraints, ['c1'], '约束应去重');
  assert.deepEqual(fromObject.actions, ['a1'], '占位项应被忽略');

  // 非结构化/空/非法输入不抛错，安全回退。
  const plain = parseSummary('这不是结构化摘要，只是一段普通文本。');
  assert.equal(plain.structured, false);
  assert.deepEqual(plain.constraints, []);
  assert.ok(plain.text.includes('普通文本'));
  assert.equal(parseSummary(null).structured, false);
  assert.equal(parseSummary('').structured, false);
  assert.equal(parseSummary(12345).structured, false);
  assert.equal(parseSummary(['x']).structured, false);

  // 格式化文本受 maxChars 限制，约束优先保留。
  const longSummary = {
    goal: '一个很长的目标'.repeat(4),
    actions: Array.from({ length: 6 }, (_, i) => '已完成动作条目 ' + i + ' ' + 'a'.repeat(40)),
    facts: Array.from({ length: 6 }, (_, i) => '关键事实条目 ' + i + ' ' + 'f'.repeat(40)),
    constraints: ['不要删除任何书签', '不要修改用户密码'],
    open: ['待确认问题'],
  };
  const fitted = formatSummaryText(longSummary, { maxChars: 120 });
  assert.ok(fitted.length <= 120, '摘要总长应 ≤ maxChars，实际 ' + fitted.length);
  assert.ok(fitted.includes('不要删除任何书签'), '约束应在长度拟合后保留');
  assert.ok(fitted.includes('不要修改用户密码'), '约束应完整保留');
  const normalized = normalizeSummary(longSummary, { maxChars: 120 });
  assert.deepEqual(normalized.constraints, ['不要删除任何书签', '不要修改用户密码']);
}

function testSummaryPrompt() {
  const messages = [
    { id: 'u1', role: 'user', content: '请整理我的书签，不要删除任何书签' },
    { id: 'a1', role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'list_bookmarks', arguments: { query: '工作' } }] },
    { id: 't1', role: 'tool', toolCallId: 'c1', name: 'list_bookmarks', content: '{"items":[{"title":"A","url":"https://example.org/a"}]}' },
    { id: 't2', role: 'tool', toolCallId: 'c2', name: 'read_page', content: 'tool=read_page chars=5000 artifact=#1', artifactId: 1 },
    { id: 's1', role: 'summary', summary: true, content: '不应再次出现在待压缩对话中' },
  ];
  const prompt = buildSummaryPrompt(messages, null, { maxChars: 800 });
  assert.ok(prompt.includes('用户目标') && prompt.includes('约束与禁止项'), '提示应要求固定字段');
  assert.ok(prompt.includes('用户：请整理我的书签'), '提示应包含用户消息');
  assert.ok(prompt.includes('list_bookmarks'), '提示应包含工具调用名');
  assert.ok(prompt.includes('工具结果[list_bookmarks]'), '提示应包含工具结果折叠行');
  assert.ok(prompt.includes('artifact=#1'), '已折叠工具结果应复用 artifact 标识');
  assert.ok(!prompt.includes('不应再次出现在待压缩对话中'), '已有摘要消息不应重复进入待压缩对话');

  // 滚动合并：带已有摘要时要求保留全部约束。
  const rolling = buildSummaryPrompt(messages, { goal: '旧目标', constraints: ['不要删除任何书签'], actions: [], facts: [], open: [] }, { maxChars: 800 });
  assert.ok(rolling.includes('【已有摘要'), '应包含已有摘要段');
  assert.ok(rolling.includes('不要删除任何书签'), '已有摘要中的约束应带入');

  // 输入总长受 maxInputChars 限制。
  const big = Array.from({ length: 40 }, (_, i) => ({ id: 'u' + i, role: 'user', content: '很长的用户消息 ' + 'x'.repeat(400) + i }));
  const bounded = buildSummaryPrompt(big, null, { maxInputChars: 900 });
  assert.ok(bounded.length <= 900, '提示总长应 ≤ maxInputChars，实际 ' + bounded.length);
  assert.ok(bounded.includes('约束与禁止项'), '截断后仍应保留字段说明');
}

function makeTurn(index, contentChars) {
  const content = 'c'.repeat(contentChars);
  return [
    { id: 'u' + index, role: 'user', content: '目标' + index },
    { id: 'a' + index, role: 'assistant', content: '', toolCalls: [{ id: 'call-' + index, name: 'read_page', arguments: {} }] },
    { id: 't' + index, role: 'tool', toolCallId: 'call-' + index, name: 'read_page', content },
  ];
}

function makeTurns(count, contentChars) {
  const list = [];
  for (let i = 0; i < count; i++) list.push(...makeTurn(i, contentChars));
  return list;
}

function testShouldCompact() {
  // 每轮：user 400 字符(100 token) + assistant 400 字符(100 token) = 200 token。
  const messages = [];
  for (let i = 0; i < 4; i++) {
    messages.push({ id: 'u' + i, role: 'user', content: 'a'.repeat(400) });
    messages.push({ id: 'a' + i, role: 'assistant', content: 'b'.repeat(400) });
  }
  // historyMaxTokens=400 → 阈值 360；历史 = 早于最近 2 轮的两轮 = 400 token → 触发。
  assert.equal(shouldCompact(messages, { historyMaxTokens: 400, recentFullRounds: 2 }), true, '超阈值应触发压缩');
  // 已覆盖前 2 条（第 0 轮）→ 历史只剩第 1 轮 200 token → 不触发。
  assert.equal(shouldCompact(messages, { historyMaxTokens: 400, recentFullRounds: 2, covered: 2 }), false, '已摘要前缀不计入历史');
  // 预算更宽 → 不触发。
  assert.equal(shouldCompact(messages, { historyMaxTokens: 1000, recentFullRounds: 2 }), false, '预算内不触发');
  // 阈值可覆盖：0.9 → 360（触发），1.0 → 400（严格大于才触发）。
  assert.equal(shouldCompact(messages, { historyMaxTokens: 400, recentFullRounds: 2 }, { threshold: 1 }), false, '等于阈值不触发');
  // 轮数不足 keepTurns → 没有可压缩的更早轮次。
  assert.equal(shouldCompact(messages.slice(0, 4), { historyMaxTokens: 100, recentFullRounds: 2 }), false, '仅 keepTurns 轮时不触发');
  // 非法预算/空消息。
  assert.equal(shouldCompact(messages, { historyMaxTokens: 0 }), false);
  assert.equal(shouldCompact([], { historyMaxTokens: 100 }), false);
  assert.equal(shouldCompact(null, { historyMaxTokens: 100 }), false);
  // plan 形态的预算信息同样可用。
  assert.equal(shouldCompact(messages, { plan: { historyMaxTokens: 400, recentFullToolRounds: 2 } }), true, '支持 plan.historyMaxTokens');
}

function testCompactMessages() {
  const messages = [];
  for (let i = 0; i < 4; i++) {
    messages.push({ id: 'u' + i, role: 'user', content: '目标' + i });
    messages.push({ id: 'a' + i, role: 'assistant', content: '', toolCalls: [{ id: 'c' + i, name: 'read_page', arguments: {} }] });
    messages.push({
      id: 't' + i,
      role: 'tool',
      toolCallId: 'c' + i,
      name: 'read_page',
      content: i === 0 ? 'tool=read_page chars=1234 artifact=#7' : '{"text":"' + 'x'.repeat(40 + i) + '"}',
      ...(i === 0 ? { artifactId: 7 } : {}),
    });
  }
  const before = JSON.stringify(messages);
  const summary = {
    goal: '整理页面',
    actions: ['调用 read_page'],
    facts: ['页面较长'],
    constraints: ['不要删除任何书签', '不要修改用户密码'],
    open: [],
    covers: 9,
    coversId: 't2',
  };
  // keepTurns=2 → 边界为第 2 轮起点（索引 6）；covers=9 但边界更小，只压缩到边界。
  const result = compactMessages(messages, summary, { keepTurns: 2 });
  assert.equal(result.compacted, true);
  assert.equal(result.removed, 6, '应压缩前 2 轮共 6 条消息');
  assert.equal(result.messages.length, 1 + (messages.length - 6), '摘要消息 + 保留消息');
  const summaryMessage = result.messages[0];
  assert.equal(summaryMessage.role, 'summary');
  assert.equal(summaryMessage.summary, true);
  assert.ok(summaryMessage.content.includes('不要删除任何书签'), '摘要消息应保留约束');
  assert.ok(summaryMessage.content.includes('不要修改用户密码'), '摘要消息应保留全部约束');
  assert.ok(summaryMessage.content.includes('tool=read_page chars=1234 artifact=#7'), '已折叠工具行应直接复用，不重复生成');
  assert.ok(summaryMessage.content.includes('已完成工具记录（折叠行）'), '应包含折叠工具记录段');
  assert.equal(result.foldedTools, 2, '被压缩前缀的 2 条工具结果应折叠保留');
  assert.equal(JSON.stringify(messages), before, '不得修改入参');

  // 摘要覆盖更小时只压缩到 covers。
  const partial = compactMessages(messages, { ...summary, covers: 3, coversId: 't0' }, { keepTurns: 2 });
  assert.equal(partial.removed, 3);
  assert.equal(partial.messages.length, 1 + 9);

  // coversId 失配（消息被裁剪/重排）→ 不压缩，避免错位套用。
  const mismatch = compactMessages(messages, { ...summary, coversId: 'wrong' }, { keepTurns: 2 });
  assert.equal(mismatch.compacted, false);
  assert.equal(mismatch.messages.length, messages.length);

  // 无摘要 / 空摘要 / 轮次不足 → 原样返回。
  assert.equal(compactMessages(messages, null).compacted, false);
  assert.equal(compactMessages(messages, { goal: '', actions: [], facts: [], constraints: [], open: [] }).compacted, false);
  assert.equal(compactMessages(messages.slice(0, 6), summary).compacted, false, '仅 keepTurns 轮时不压缩');

  // 折叠行过多时只保留最近 maxFoldedTools 条并提示省略数量。
  const many = makeTurns(6, 300).map((message, index) => (
    message.role === 'tool'
      ? { ...message, content: 'tool=read_page chars=' + (300 + index), artifactId: index }
      : message
  ));
  const folded = compactMessages(many, { goal: '目标', actions: [], facts: [], constraints: ['c1'], open: [] }, { keepTurns: 2, maxFoldedTools: 2 });
  assert.equal(folded.foldedTools, 2);
  assert.ok(folded.summaryMessage.content.includes('另有 2 条较早工具记录已省略'), '应提示省略的折叠行数量');
}

function testMergeSummary() {
  const oldSummary = {
    goal: '旧目标',
    actions: ['a1', 'a2'],
    facts: ['f1'],
    constraints: ['不要删除任何书签', '不要修改用户密码'],
    open: ['旧问题'],
  };
  const nextSummary = {
    goal: '新目标',
    actions: ['a2', 'a3'],
    facts: ['f2', 'f1'],
    constraints: ['不要删除任何书签', '不要提交表单'],
    open: [],
  };
  const merged = mergeSummary(oldSummary, nextSummary, { maxChars: 1200 });
  assert.equal(merged.goal, '新目标', 'goal 取最新');
  assert.deepEqual(merged.actions, ['a1', 'a2', 'a3'], 'actions 去重合并');
  assert.deepEqual(merged.facts, ['f1', 'f2'], 'facts 去重合并');
  assert.deepEqual(merged.constraints, ['不要删除任何书签', '不要修改用户密码', '不要提交表单'], '约束取并集去重，不丢失旧约束');
  assert.deepEqual(merged.open, ['旧问题'], '新摘要无未决问题时保留旧值');

  // 超长时先丢 facts/actions/open，约束最后才被缩短/丢弃。
  const tight = mergeSummary(oldSummary, nextSummary, { maxChars: 80 });
  assert.ok(tight.text.length <= 80, '合并结果受 maxChars 限制');
  assert.equal(tight.constraints.length, 3, '长度受限时约束应全部保留：' + JSON.stringify(tight.constraints));
  assert.ok(tight.text.includes('约束与禁止项'));
  assert.ok(!tight.text.includes('f1') && !tight.text.includes('f2'), 'facts 应先于约束被丢弃');
  assert.ok(!tight.text.includes('a1') && !tight.text.includes('a2'), '较早 actions 应先于约束被丢弃');

  // 新摘要为空时保留旧值。
  const kept = mergeSummary(oldSummary, null, { maxChars: 1200 });
  assert.equal(kept.goal, '旧目标');
  assert.deepEqual(kept.constraints, oldSummary.constraints);
}

function testCompactor() {
  const messages = makeTurns(4, 400); // 每轮 tool 400 字符 ≈ 110 token
  const budgetInfo = { historyMaxTokens: 200, recentFullRounds: 2 }; // 阈值 180，历史 2 轮 ≈ 220 → 触发
  // 先确认该场景确实超阈值。
  assert.equal(shouldCompact(messages, budgetInfo), true, '测试前置：应超阈值');

  return (async () => {
    let calls = 0;
    const compactor = createCompactor({
      summarize: async input => {
        calls += 1;
        assert.ok(Array.isArray(input.messages) && input.messages.length > 0, '摘要输入应包含待压缩消息');
        return { ...DEFAULT_SUMMARY_OBJ, constraints: ['不要删除任何书签', '约束-' + calls] };
      },
      maxPerRun: 2,
      keepTurns: 2,
    });
    const first = await compactor.prepare({ messages, previousSummary: null, budgetInfo });
    assert.equal(first.generated, true);
    assert.equal(first.reason, 'ok');
    assert.equal(calls, 1);
    assert.equal(first.summary.covers, 6, '覆盖边界应为第 2 轮起点（6 条消息）');
    assert.equal(first.summary.coversId, 't1', 'coversId 锚定覆盖前缀最后一条消息');

    // 同一构建周期重复调用：缓存命中，不重复生成摘要。
    const cached = await compactor.prepare({ messages, previousSummary: null, budgetInfo });
    assert.equal(cached.generated, false);
    assert.equal(cached.reason, 'cached');
    assert.equal(calls, 1, '缓存命中不得再次调用 summarize');
    assert.deepEqual(cached.summary.constraints, first.summary.constraints);

    // 带上已生成摘要再调用：已覆盖前缀不计入历史 → 预算内，不调用 summarize。
    const within = await compactor.prepare({ messages, previousSummary: first.summary, budgetInfo });
    assert.equal(within.reason, 'within-budget');
    assert.equal(within.generated, false);
    assert.equal(calls, 1);

    // 追加 2 轮新对话：未覆盖的更早历史再次超阈值 → 滚动合并（旧约束保留）。
    const grown = [...messages, ...makeTurns(2, 400).map((message, index) => ({
      ...message,
      id: message.id + '-x' + index,
      ...(message.toolCallId ? { toolCallId: message.toolCallId + '-x' + index } : {}),
      ...(message.toolCalls ? { toolCalls: message.toolCalls.map(call => ({ ...call, id: call.id + '-x' + index })) } : {}),
    }))];
    const second = await compactor.prepare({ messages: grown, previousSummary: first.summary, budgetInfo });
    assert.equal(second.generated, true, '新增历史后应再次触发滚动摘要');
    assert.equal(calls, 2);
    assert.ok(second.summary.covers > first.summary.covers, '覆盖边界应前移');
    assert.ok(second.summary.constraints.includes('不要删除任何书签'), '滚动合并保留旧约束');
    assert.ok(second.summary.constraints.includes('约束-2'), '滚动合并包含新约束');
    const stats = compactor.snapshot();
    assert.equal(stats.compactions, 2);
    assert.equal(stats.succeeded, 2);
    assert.equal(stats.failed, 0);
    assert.equal(stats.maxPerRun, 2);

    // 失败/超时/非法输出 → 回退信号，并受每运行次数上限约束。
    const cases = [
      ['timeout', async () => { const err = new Error('summary-timeout'); err.code = 'compact-timeout'; throw err; }],
      ['over-budget', async () => { const err = new Error('too-big'); err.code = 'compact-budget'; throw err; }],
      ['unavailable', async () => { const err = new Error('denied'); err.code = 'compact-unavailable'; throw err; }],
      ['error', async () => { throw new Error('boom'); }],
      ['invalid', async () => '这不是结构化摘要'],
    ];
    for (const [reason, summarize] of cases) {
      let attempts = 0;
      const failing = createCompactor({
        summarize: async input => {
          attempts += 1;
          return summarize(input);
        },
        maxPerRun: 2,
        keepTurns: 2,
      });
      const r1 = await failing.prepare({ messages, budgetInfo });
      assert.equal(r1.generated, false, reason + '：不应生成摘要');
      assert.equal(r1.fallback, true, reason + '：应给出回退信号');
      assert.equal(r1.reason, reason, reason + '：回退原因应为 ' + reason);
      assert.equal(attempts, 1);
      // 同一构建周期已失败：不重复调用 summarize。
      const r2 = await failing.prepare({ messages, budgetInfo });
      assert.equal(r2.fallback, true);
      assert.equal(r2.reason, reason);
      assert.equal(attempts, 1, reason + '：同一构建周期不重复尝试');
      // 消息变化后重试 1 次，达到 maxPerRun 后转为 limited（不再调用 summarize）。
      const changed = [...messages, { id: 'extra-user', role: 'user', content: '新一轮' }];
      const r3 = await failing.prepare({ messages: changed, budgetInfo });
      assert.equal(r3.fallback, true);
      assert.equal(attempts, 2);
      const changed2 = [...changed, { id: 'extra-assistant', role: 'assistant', content: '继续' }];
      const r4 = await failing.prepare({ messages: changed2, budgetInfo });
      assert.equal(r4.limited, true, reason + '：达到次数上限后只做轻量裁剪');
      assert.equal(r4.reason, 'limit');
      assert.equal(r4.fallback, false);
      assert.equal(attempts, 2, reason + '：达到上限后不得再调用 summarize');
      const snap = failing.snapshot();
      assert.equal(snap.compactions, 2);
      assert.equal(snap.failed, 2);
      assert.equal(snap.limited, true);
      assert.equal(snap.maxPerRun, 2);

      // resetRun 允许下一次运行重新生成；forget 使失败去重键失效。
      failing.resetRun();
      const r5 = await failing.prepare({ messages, budgetInfo });
      assert.equal(attempts, 3, reason + '：resetRun 后应允许重试');
      assert.ok(r5);
    }

    // 无 summarize 实现：直接回退 unavailable。
    const unavailable = createCompactor({ maxPerRun: 2 });
    const r = await unavailable.prepare({ messages, budgetInfo });
    assert.equal(r.fallback, true);
    assert.equal(r.reason, 'unavailable');

    // 预算内：不触发、不调用 summarize。
    const idle = createCompactor({ summarize: async () => { throw new Error('不应调用'); } });
    const idleResult = await idle.prepare({ messages: makeTurns(2, 400), budgetInfo });
    assert.equal(idleResult.reason, 'within-budget');
    assert.equal(idleResult.generated, false);
  })();
}

const DEFAULT_SUMMARY_OBJ = {
  goal: '读取页面并记录关键信息',
  actions: ['调用 read_page 读取页面'],
  facts: ['页面较长'],
  constraints: ['不要删除任何书签'],
  open: [],
};

function testFallbackTrim() {
  const messages = makeTurns(4, 200);
  const before = JSON.stringify(messages);
  const result = fallbackTrim(messages, { keepTurns: 2, notice: '已省略 {rounds} 轮更早对话。' });
  assert.equal(result.trimmed, true);
  assert.equal(result.removedTurns, 2);
  assert.equal(result.messages[0].role, 'summary');
  assert.equal(result.messages[0].fallback, true);
  assert.ok(result.messages[0].content.includes('已省略 2 轮更早对话'), '提示模板应替换轮数');
  // 保留首轮用户目标 + 最近 2 轮。
  assert.ok(result.messages.some(message => message.role === 'user' && message.content === '目标0'), '应保留首轮用户目标');
  assert.ok(result.messages.some(message => message.role === 'user' && message.content === '目标2'), '应保留最近第 1 轮');
  assert.ok(result.messages.some(message => message.role === 'user' && message.content === '目标3'), '应保留最新一轮');
  assert.ok(!result.messages.some(message => message.role === 'user' && message.content === '目标1'), '应丢弃中间更早轮次');
  assert.equal(result.dropped, 5, '丢弃前缀中除首轮用户目标外的 5 条消息');
  assert.equal(result.messages.length, 1 + 1 + 6, '提示消息 + 首轮用户目标 + 最近 2 轮');
  assert.equal(JSON.stringify(messages), before, '不得修改入参');
  assert.ok(messageTokens(result.messages[0]) > 0);

  // 轮次不足：原样返回。
  const short = fallbackTrim(makeTurns(2, 100), { keepTurns: 2 });
  assert.equal(short.trimmed, false);
  assert.equal(short.messages.length, 6);
  // 默认文案（无 notice）。
  const defaulted = fallbackTrim(messages, { keepTurns: 2 });
  assert.ok(defaulted.messages[0].content.includes('更早的 2 轮对话已省略'));
}

function testLongConversationTokenDrop() {
  const long = makeTurns(12, 2400);
  const rawTokens = long.reduce((sum, message) => sum + messageTokens(message), 0);
  const summary = {
    goal: '整理 12 轮页面读取结果',
    actions: ['调用 read_page 12 次'],
    facts: ['页面正文较长'],
    constraints: ['不要删除任何书签', '不要修改用户密码'],
    open: [],
  };
  const result = compactMessages(long, summary, { keepTurns: 2 });
  assert.equal(result.compacted, true);
  const compactedTokens = result.messages.reduce((sum, message) => sum + messageTokens(message), 0);
  assert.ok(rawTokens > 6000, '测试前置：原始历史 token 应较大，实际 ' + rawTokens);
  assert.ok(compactedTokens < rawTokens * 0.3, '压缩后 token 应明显下降：' + compactedTokens + ' / ' + rawTokens);
  assert.ok(result.summaryMessage.content.includes('不要删除任何书签'), '压缩后仍保留关键约束');
  assert.ok(result.summaryMessage.content.includes('不要修改用户密码'), '压缩后仍保留全部约束');
  // 保留最近 2 轮完整消息。
  const keptUser = result.messages.filter(message => message.role === 'user').map(message => message.content);
  assert.deepEqual(keptUser, ['目标10', '目标11']);

  // 回退轻量裁剪同样显著降低 token。
  const trimmed = fallbackTrim(long, { keepTurns: 2 });
  const trimmedTokens = trimmed.messages.reduce((sum, message) => sum + messageTokens(message), 0);
  assert.ok(trimmedTokens < rawTokens * 0.25, '回退裁剪后 token 应明显下降：' + trimmedTokens + ' / ' + rawTokens);
  assert.ok(trimmed.messages.some(message => message.role === 'user' && message.content === '目标0'), '回退裁剪保留原始用户目标');
}

function testStoreSummarySanitize() {
  // 旧会话：无 summary → null（不报错）。
  assert.equal(sanitizeStoredSummary(undefined), null);
  assert.equal(sanitizeStoredSummary(null), null);
  assert.equal(sanitizeStoredSummary('text'), null);
  assert.equal(sanitizeStoredSummary([]), null);
  // 缺覆盖边界或字段全空 → 丢弃。
  assert.equal(sanitizeStoredSummary({ goal: '目标', constraints: ['c1'] }), null, '无 covers 的摘要不可安全应用');
  assert.equal(sanitizeStoredSummary({ covers: 3, goal: '', actions: [], facts: [], constraints: [], open: [] }), null);
  assert.equal(sanitizeStoredSummary({ covers: 0, goal: 'g' }), null);
  assert.equal(sanitizeStoredSummary({ covers: 'bad', goal: 'g' }), null);
  // 合法摘要：白名单字段 + 长度/条数上限。
  const clean = sanitizeStoredSummary({
    goal: '目标'.repeat(400),
    actions: ['a1', 123, '', 'a2'],
    facts: Array.from({ length: 20 }, (_, i) => 'f' + i),
    constraints: Array.from({ length: 30 }, (_, i) => 'c' + i),
    open: ['o1'],
    covers: 9,
    coversId: 't2',
    updatedAt: 123456,
    secret: '不应保留',
    text: '不应保留',
  });
  assert.ok(clean);
  assert.equal(clean.goal.length, 400);
  assert.deepEqual(clean.actions, ['a1', 'a2']);
  assert.equal(clean.facts.length, 8);
  assert.equal(clean.constraints.length, 16);
  assert.equal(clean.covers, 9);
  assert.equal(clean.coversId, 't2');
  assert.equal(clean.updatedAt, 123456);
  assert.ok(!('secret' in clean) && !('text' in clean), '非白名单字段不应落盘');
}

// ---------------------------------------------------------------------------
// 二、agent.js 集成测试
// ---------------------------------------------------------------------------

const tempDirs = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function createFakeBrowser() {
  const page = {
    id: 101,
    isDestroyed: () => false,
    executeJavaScript: async () => ({ ok: true }),
  };
  const browser = {
    page: () => page,
    pageInfo: () => ({ url: PAGE_URL, title: 'Example', loading: false, incognito: false }),
    snapshot: () => ({ ok: true }),
    control: async (name, args) => ({ ok: true, tool: name, args }),
    savedLogins: () => ({ candidates: [] }),
    savedLoginCredential: () => null,
  };
  return browser;
}

function createFakeService(options = {}) {
  let queue = [];
  const requests = [];
  const payloads = [];
  const summaryRequests = [];
  const summaryPayloads = [];
  let summaryHandler = options.summary;
  return {
    requests,
    payloads,
    summaryRequests,
    summaryPayloads,
    script(...items) {
      queue = items.slice();
    },
    setSummary(handler) {
      summaryHandler = handler;
    },
    read: () => ({ providers: [{ id: 'p1', name: 'Fake', enabled: true, models: ['m1'] }] }),
    async chat(_model, request) {
      const plain = JSON.parse(JSON.stringify({
        system: request.system,
        messages: request.messages,
        tools: request.tools,
      }));
      requests.push(plain);
      // 模拟 ai.js：发送前调用 beforeSend（S11 外发闸门），摘要请求同样经过闸门。
      let view = { system: request.system, messages: request.messages, tools: request.tools };
      if (typeof request.beforeSend === 'function') {
        const result = await request.beforeSend(view);
        if (result && result.error) return { error: result.error };
        if (result && result.payload) view = result.payload;
      }
      if (request.system === SUMMARY_SYSTEM_PROMPT) {
        summaryRequests.push(plain);
        summaryPayloads.push(view);
        if (options.summaryGateDeny === true) return { error: EGRESS_DENY_MESSAGE };
        if (typeof summaryHandler === 'function') return await summaryHandler(plain);
        if (summaryHandler && typeof summaryHandler === 'object') return summaryHandler;
        return { content: DEFAULT_SUMMARY };
      }
      payloads.push(view);
      const next = queue.shift();
      if (!next) throw new Error('unexpected model call');
      return typeof next === 'function' ? await next({ request: plain, payload: view }) : next;
    },
  };
}

function seedConversation(dir, id, messages, extra = {}) {
  const conversationsDir = path.join(dir, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });
  const record = { id, title: 'seed', createdAt: Date.now(), updatedAt: Date.now(), messages, ...extra };
  fs.writeFileSync(path.join(conversationsDir, id + '.bin'), JSON.stringify(record), 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.bin'), JSON.stringify({ lastId: id }), 'utf8');
  return record;
}

// 构造带敏感原文的较早轮次：每轮 user + assistant(toolCall get_browser_state) + tool 结果（约 850 token）。
function seedTurns(count, chars = 3400) {
  const messages = [];
  for (let i = 0; i < count; i++) {
    const n = i + 1;
    messages.push({ id: 'u' + i, role: 'user', content: '第 ' + n + ' 轮：读取页面并记录关键信息', createdAt: 1000 + i * 10 });
    messages.push({
      id: 'a' + i,
      role: 'assistant',
      content: '',
      createdAt: 1001 + i * 10,
      toolCalls: [{ id: 'call-' + i, name: 'get_browser_state', arguments: {}, status: 'done', result: 'ok' }],
    });
    messages.push({
      id: 't' + i,
      role: 'tool',
      toolCallId: 'call-' + i,
      name: 'get_browser_state',
      createdAt: 1002 + i * 10,
      content: JSON.stringify({
        contact: EMAIL,
        phone: PHONE,
        token: API_KEY,
        text: 'x'.repeat(chars + i * 7),
      }),
    });
  }
  return messages;
}

function createHarness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-agent-compact-'));
  tempDirs.push(dir);
  const policyFile = path.join(dir, 'agent-policy.json');
  const policy = options.policy ?? {
    version: 1,
    mode: 'standard',
    siteRules: { [ORIGIN]: { action: null, tools: {}, egress: 'allow' } },
  };
  fs.writeFileSync(policyFile, JSON.stringify(policy), 'utf8');
  const settingsFile = path.join(dir, 'agent-settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify(options.settings ?? { maxSteps: 8, contextWindow: 8192 }), 'utf8');
  if (options.seed) seedConversation(dir, options.seed.id || 'c1', options.seed.messages, options.seed.extra || {});
  const service = createFakeService({ summary: options.summary, summaryGateDeny: options.summaryGateDeny === true });
  const agent = createAgent({
    getAI: () => service,
    browser: createFakeBrowser(),
    policyFile,
    settingsFile,
    dataDir: dir,
    auditFile: path.join(dir, 'agent-audit.json'),
    onChange: () => {},
    onDelta: () => {},
    ...(options.compactTimeoutMs ? { compactTimeoutMs: options.compactTimeoutMs } : {}),
  });
  return { agent, service, dir };
}

async function finish(agent) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const state = agent.snapshot();
    if (!state.running) return state;
    await sleep(5);
  }
  throw new Error('等待 Agent 运行结束超时');
}

async function runScript(h, script, text) {
  h.service.script(...script);
  assert.deepEqual(h.agent.send(text), {}, 'agent.send 应成功受理请求');
  return finish(h.agent);
}

function noRawSecrets(value, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const raw of [API_KEY, EMAIL, PHONE]) {
    assert.ok(!text.includes(raw), label + ' 不应包含敏感原文：' + raw);
  }
}

const noop = { content: '完成' };

async function testIntegrationCompaction() {
  const h = createHarness({ seed: { messages: seedTurns(4) } });
  await h.agent.whenReady();
  const state = await runScript(h, [
    { content: '', toolCalls: [{ id: 'call-new', name: 'get_browser_state', arguments: {} }] },
    { content: '已完成整理' },
  ], '请整理前面几轮读取到的页面信息');

  assert.equal(state.error, '', '运行不应出错');
  // 1) 摘要只生成一次（同一运行内后续步骤不重复生成）。
  assert.equal(h.service.summaryRequests.length, 1, '一次运行内应只生成 1 次摘要，实际 ' + h.service.summaryRequests.length);
  const summaryRequest = h.service.summaryRequests[0];
  assert.equal(summaryRequest.system, SUMMARY_SYSTEM_PROMPT, '摘要请求应使用摘要系统提示');
  assert.equal(summaryRequest.tools.length, 0, '摘要请求不应下发工具');
  const summaryPrompt = summaryRequest.messages[0].content;
  assert.ok(summaryPrompt.includes('约束与禁止项'), '摘要提示应要求保留约束字段');
  assert.ok(summaryPrompt.includes('第 1 轮：读取页面并记录关键信息'), '摘要输入应包含较早轮次');
  assert.ok(!summaryPrompt.includes('第 4 轮'), '最近 keepTurns 轮不应进入待压缩输入');
  // 2) 摘要输入先本地脱敏：摘要请求与最终外发 payload 都不含敏感原文。
  noRawSecrets(summaryRequest, '摘要请求');
  noRawSecrets(h.service.summaryPayloads[0], '摘要外发 payload');
  assert.ok(summaryPrompt.includes('<已脱敏:'), '摘要提示应含脱敏占位符');

  // 3) 最终请求以摘要消息开头，关键约束与折叠工具记录保留。
  const request = h.service.requests[h.service.requests.length - 1];
  assert.equal(request.messages[0].role, 'summary', '压缩后请求首条应为摘要消息');
  const summaryContent = request.messages[0].content;
  assert.ok(summaryContent.includes('约束与禁止项'), '摘要应包含约束字段');
  assert.ok(summaryContent.includes('不要删除任何书签'), '摘要应保留关键约束');
  assert.ok(summaryContent.includes('不要修改用户密码'), '摘要应保留全部约束');
  assert.ok(summaryContent.includes('tool=get_browser_state chars='), '被压缩轮次的工具结果应以折叠行保留');
  assert.ok(!request.messages.some(message => message.role === 'user' && message.content.startsWith('第 2 轮')), '已被摘要覆盖的更早轮次不应再出现在请求中');
  assert.ok(request.messages.some(message => message.role === 'user' && message.content.startsWith('第 4 轮')), '最近一轮应完整保留');
  assert.ok(request.messages.some(message => message.role === 'user' && message.content === '请整理前面几轮读取到的页面信息'), '最新用户消息应保留');

  // 4) token 明显下降：压缩后的请求消息 token 远小于原始历史。
  const rawTokens = seedTurns(4).reduce((sum, message) => sum + messageTokens(message), 0);
  const requestTokens = request.messages.reduce((sum, message) => sum + messageTokens(message), 0);
  assert.ok(requestTokens < rawTokens * 0.6, '压缩后请求消息 token 应明显下降：' + requestTokens + ' / ' + rawTokens);

  // 5) snapshot 暴露压缩状态；原始消息（界面历史）保留。
  assert.equal(state.compaction.active, true, '摘要应生效');
  assert.equal(state.compaction.compactions, 1);
  assert.equal(state.compaction.succeeded, 1);
  assert.equal(state.compaction.failed, 0);
  assert.equal(state.compaction.lastReason, 'within-budget', '生成摘要后的后续步骤应回到预算内（不重复生成）');
  assert.equal(state.compaction.covers, 9, '覆盖前 3 轮共 9 条消息');
  assert.ok(state.compaction.savedTokens > 1000, '应记录节省的 token：' + state.compaction.savedTokens);
  assert.ok(state.compaction.removed >= 9);
  assert.ok(state.compaction.foldedTools >= 3);
  assert.equal(state.compaction.maxPerRun, 2);
  const userMessages = state.messages.filter(message => message.role === 'user');
  assert.equal(userMessages.length, 5, '运行时原始消息应保留（4 轮历史 + 新消息）');
  assert.ok(!state.messages.some(message => message.role === 'summary'), '摘要消息不进入界面消息列表');

  // 6) 审计：压缩记录为预算类审计；摘要外发经过外发闸门（产生 egress 审计）。
  const budgetAudits = h.agent.auditQuery({ kind: 'budget' }).items;
  const compactAudit = budgetAudits.find(item => item.reason === 'context-compact');
  assert.ok(compactAudit, '应记录 context-compact 审计');
  assert.equal(compactAudit.outcome, 'allowed');
  noRawSecrets(compactAudit, '压缩审计');
  const egressAudits = h.agent.auditQuery({ kind: 'egress' }).items;
  assert.ok(egressAudits.length >= 2, '摘要请求与主请求都应经过外发闸门，egress 审计数：' + egressAudits.length);
  assert.ok(egressAudits.some(item => item.egressLevel === 'L1' && item.outcome === 'allowed'), '摘要请求应经闸门放行（L1）');
  noRawSecrets(egressAudits, 'egress 审计');

  // 7) 摘要持久化：落盘记录包含摘要字段与覆盖边界，且不含敏感原文。
  const record = savedConversations.filter(item => item.id === 'c1').pop();
  assert.ok(record, '应保存会话');
  assert.ok(record.summary, '会话落盘应包含摘要');
  assert.equal(record.summary.covers, 9);
  assert.equal(record.summary.coversId, 't2');
  assert.deepEqual(record.summary.constraints, ['不要删除任何书签', '不要修改用户密码']);
  assert.equal(record.summary.goal, '读取页面并记录关键信息');
  assert.ok(record.summary.updatedAt > 0);
  noRawSecrets(record.summary, '持久化摘要');
  return record;
}

async function testIntegrationFallback() {
  // 摘要生成失败（模拟外发闸门拒绝/服务异常）→ 回退轻量裁剪，不阻断主流程。
  const h = createHarness({
    seed: { messages: seedTurns(4) },
    summary: async () => ({ error: EGRESS_DENY_MESSAGE }),
  });
  await h.agent.whenReady();
  const state = await runScript(h, [noop], '请整理前面几轮读取到的页面信息');

  assert.equal(state.error, '', '摘要失败不应影响主流程');
  assert.equal(h.service.summaryRequests.length, 1, '应尝试生成 1 次摘要');
  assert.equal(state.compaction.active, false, '未生成摘要');
  assert.equal(state.compaction.fallback, true, '应标记回退');
  assert.equal(state.compaction.lastReason, 'unavailable');
  assert.equal(state.compaction.failed, 1);
  assert.ok(state.compaction.fallbackTrimmed > 0, '应回退轻量裁剪');

  const request = h.service.requests[h.service.requests.length - 1];
  assert.equal(request.messages[0].role, 'summary', '回退裁剪后请求首条应为提示消息');
  const notice = request.messages[0].content;
  assert.ok(notice.includes('更早轮次已省略'), '应提示更早轮次已省略：' + notice);
  assert.ok(notice.includes('更早的 3 轮对话'), '应提示省略的轮数：' + notice);
  assert.ok(notice.includes(t('agent.compact.fallbackNotice').replace('{rounds}', '3').slice(0, 12)), '回退提示应使用 i18n 文案');
  // 保留首轮用户目标 + 最近 2 轮；更早中间轮次被丢弃。
  assert.ok(request.messages.some(message => message.role === 'user' && message.content.startsWith('第 1 轮')), '应保留首轮用户目标');
  assert.ok(request.messages.some(message => message.role === 'user' && message.content.startsWith('第 4 轮')), '应保留最近一轮');
  assert.ok(!request.messages.some(message => message.role === 'user' && message.content.startsWith('第 2 轮')), '应丢弃中间更早轮次');
  assert.ok(!request.messages.some(message => message.role === 'user' && message.content.startsWith('第 3 轮')), '应丢弃中间更早轮次');
  const toolMessages = request.messages.filter(message => message.role === 'tool');
  assert.ok(toolMessages.length <= 1, '仅保留最近一轮的工具结果，实际 ' + toolMessages.length);

  // token 下降同样明显。
  const rawTokens = seedTurns(4).reduce((sum, message) => sum + messageTokens(message), 0);
  const requestTokens = request.messages.reduce((sum, message) => sum + messageTokens(message), 0);
  assert.ok(requestTokens < rawTokens * 0.6, '回退裁剪后 token 应明显下降：' + requestTokens + ' / ' + rawTokens);

  // 失败不落盘摘要。
  const record = savedConversations.filter(item => item.id === 'c1').pop();
  assert.ok(record, '应保存会话');
  assert.ok(!record.summary, '回退时不应写入摘要');

  const audits = h.agent.auditQuery({ kind: 'budget' }).items;
  assert.ok(audits.some(item => item.reason === 'context-compact-fallback'), '应记录压缩回退审计');
}

async function testIntegrationTimeoutAndLimit() {
  // 摘要请求挂起 → 超时回退；单次运行最多生成 2 次摘要，之后只做轻量裁剪。
  const h = createHarness({
    seed: { messages: seedTurns(4) },
    summary: () => new Promise(() => {}),
    compactTimeoutMs: 30,
  });
  await h.agent.whenReady();
  const startedAt = Date.now();
  const state = await runScript(h, [
    { content: '', toolCalls: [{ id: 'call-new-1', name: 'get_browser_state', arguments: {} }] },
    { content: '', toolCalls: [{ id: 'call-new-2', name: 'get_browser_state', arguments: {} }] },
    { content: '完成' },
  ], '请整理前面几轮读取到的页面信息');
  const elapsed = Date.now() - startedAt;

  assert.equal(state.error, '', '超时回退不应影响主流程');
  assert.ok(elapsed < 4000, '超时应快速回退，实际耗时 ' + elapsed + 'ms');
  assert.equal(h.service.summaryRequests.length, 2, '单次运行摘要调用次数应达上限 2，实际 ' + h.service.summaryRequests.length);
  assert.equal(state.compaction.compactions, 2, '应记录 2 次摘要尝试');
  assert.equal(state.compaction.failed, 2, '两次都应失败');
  assert.equal(state.compaction.maxPerRun, 2);
  assert.equal(state.compaction.limited, true, '达到上限后应标记 limited');
  assert.equal(state.compaction.lastReason, 'limit');
  assert.equal(state.compaction.active, false);

  const request = h.service.requests[h.service.requests.length - 1];
  assert.equal(request.messages[0].role, 'summary');
  assert.ok(request.messages[0].content.includes('更早轮次已省略'), '次数用尽后仍回退轻量裁剪');
  assert.ok(request.messages.some(message => message.role === 'user' && message.content === '请整理前面几轮读取到的页面信息'));
}

async function testIntegrationRestorePersisted(record) {
  // 用上一步真实落盘的会话记录重启：摘要直接复用，不再发起摘要请求。
  assert.ok(record && record.summary, '前置：需要已持久化的摘要记录');
  const h = createHarness({ seed: { id: record.id, messages: record.messages, extra: { summary: record.summary } } });
  await h.agent.whenReady();
  const state = await runScript(h, [noop], '继续整理页面信息');

  assert.equal(state.error, '');
  assert.equal(h.service.summaryRequests.length, 0, '已覆盖前缀不计入历史，重启后不应重复生成摘要');
  assert.equal(state.compaction.active, true, '应恢复已持久化摘要');
  assert.equal(state.compaction.covers, record.summary.covers);
  const request = h.service.requests[h.service.requests.length - 1];
  assert.equal(request.messages[0].role, 'summary', '恢复摘要后请求首条应为摘要消息');
  assert.ok(request.messages[0].content.includes('不要删除任何书签'), '恢复摘要应保留约束');
  assert.ok(!request.messages.some(message => message.role === 'user' && message.content.startsWith('第 1 轮')), '已覆盖轮次不应重复发送');
}

async function testIntegrationBackwardCompat() {
  // 旧会话：没有 summary 字段，仍可加载并在超阈值时生成摘要。
  const legacy = createHarness({ seed: { id: 'old1', messages: seedTurns(4) } });
  await legacy.agent.whenReady();
  const legacyState = await runScript(legacy, [noop], '请整理前面几轮读取到的页面信息');
  assert.equal(legacyState.error, '');
  assert.equal(legacy.service.summaryRequests.length, 1, '旧会话应正常触发摘要');
  assert.equal(legacyState.compaction.active, true);
  const legacyRequest = legacy.service.requests[legacy.service.requests.length - 1];
  assert.equal(legacyRequest.messages[0].role, 'summary');

  // 损坏的摘要（字段非法/无覆盖边界）：加载时被丢弃，不影响会话其余内容。
  const corrupt = createHarness({
    seed: { id: 'bad1', messages: seedTurns(2), extra: { summary: { goal: 123, covers: 'oops', constraints: 'x' } } },
  });
  await corrupt.agent.whenReady();
  const corruptState = corrupt.agent.snapshot();
  assert.equal(corruptState.compaction.active, false, '损坏摘要应被丢弃');
  assert.equal(corruptState.compaction.covers, 0);
  assert.equal(corruptState.messages.filter(message => message.role === 'user').length, 2, '会话消息应正常加载');

  // 没有摘要但覆盖边界对不上（coversId 失配）：请求时视为无效摘要，不套用。
  const stale = createHarness({
    seed: {
      id: 'stale1',
      messages: seedTurns(2),
      extra: { summary: { goal: '旧目标', actions: [], facts: [], constraints: ['旧约束'], open: [], covers: 3, coversId: 'not-the-id', updatedAt: 1 } },
    },
  });
  await stale.agent.whenReady();
  const staleState = await runScript(stale, [noop], '你好');
  assert.equal(staleState.error, '');
  const staleRequest = stale.service.requests[stale.service.requests.length - 1];
  assert.ok(!staleRequest.messages.some(message => message.role === 'summary'), 'coversId 失配的摘要不应套用');
}

// ---------------------------------------------------------------------------
// 运行
// ---------------------------------------------------------------------------

async function main() {
  const tests = [
    ['摘要解析与格式化（parseSummary/formatSummaryText）', testParseAndFormat],
    ['摘要生成提示（buildSummaryPrompt）', testSummaryPrompt],
    ['压缩触发阈值（shouldCompact）', testShouldCompact],
    ['摘要替换与折叠行复用（compactMessages）', testCompactMessages],
    ['滚动合并（mergeSummary）', testMergeSummary],
    ['压缩编排器（缓存/次数上限/失败回退/滚动）', testCompactor],
    ['回退轻量裁剪（fallbackTrim）', testFallbackTrim],
    ['长对话压缩后 token 明显下降', testLongConversationTokenDrop],
    ['agent-store 摘要持久化白名单校验', testStoreSummarySanitize],
  ];
  const failed = [];
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('PASS ' + name);
    } catch (error) {
      failed.push(name);
      console.error('FAIL ' + name + ' \n  ' + (error && error.stack ? error.stack : error));
    }
  }
  let persistedRecord = null;
  const integration = [
    ['集成：长对话压缩（摘要入请求/约束保留/token 下降/不重复生成/审计/持久化）', async () => {
      persistedRecord = await testIntegrationCompaction();
    }],
    ['集成：摘要生成失败回退轻量裁剪', testIntegrationFallback],
    ['集成：摘要超时回退与单次运行调用次数上限', testIntegrationTimeoutAndLimit],
    ['集成：持久化摘要恢复（重启不重复生成）', async () => testIntegrationRestorePersisted(persistedRecord)],
    ['集成：向后兼容（旧会话/损坏摘要/coversId 失配）', testIntegrationBackwardCompat],
  ];
  for (const [name, fn] of integration) {
    try {
      await fn();
      console.log('PASS ' + name);
    } catch (error) {
      failed.push(name);
      console.error('FAIL ' + name + ' \n  ' + (error && error.stack ? error.stack : error));
    }
  }
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响测试结果。
    }
  }
  console.log('\n' + (tests.length + integration.length - failed.length) + '/' + (tests.length + integration.length) + ' 项通过');
  if (failed.length) {
    console.error('失败：' + failed.join('；'));
    process.exit(1);
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
