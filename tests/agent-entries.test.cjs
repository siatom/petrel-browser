const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MODULE_PATH = path.join(__dirname, '../src/main/agent-entries.js');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');

// 纯逻辑模块：不依赖 electron，不包含定时器
assert.equal(/require\(\s*['"]electron['"]\s*\)/.test(SOURCE), false, 'agent-entries 不得依赖 electron');
assert.equal(/setTimeout|setInterval|setImmediate/.test(SOURCE), false, 'agent-entries 不得包含定时器');

const {
  AGENT_ENTRY_IDS,
  MAX_SELECTION_CHARS,
  normalizeSelectionText,
  buildSelectionEntryItems,
  resolveEntryAction,
  parseAddressAiCommand,
} = require(MODULE_PATH);

// ---------------------------------------------------------------------------
// 常量与入口顺序
// ---------------------------------------------------------------------------
assert.deepEqual([...AGENT_ENTRY_IDS], ['ask-agent', 'summarize-selection', 'explain-selection', 'translate-selection']);
assert.equal(MAX_SELECTION_CHARS, 2000);

// ---------------------------------------------------------------------------
// normalizeSelectionText：去首尾空白、折叠连续空白、按字符截断并去尾、非字符串返回空串
// ---------------------------------------------------------------------------
for (const value of [undefined, null, 0, 42, true, false, {}, [], ['a'], () => 'x']) {
  assert.equal(normalizeSelectionText(value), '', '非字符串必须返回空串');
}
assert.deepEqual(['', '   ', '\n\t\r', ' \u00a0 \n '].map(normalizeSelectionText), ['', '', '', '']);
assert.equal(normalizeSelectionText('  hello   world  '), 'hello world');
assert.equal(normalizeSelectionText('第一行\n\n第二段\t结束'), '第一行 第二段 结束');
assert.equal(normalizeSelectionText('a'.repeat(2000)), 'a'.repeat(2000), '恰好 2000 字符不截断');
assert.equal(normalizeSelectionText('a'.repeat(2001)).length, 2000, '超过 2000 字符截断');
assert.equal(normalizeSelectionText('a'.repeat(2500)), 'a'.repeat(2000));
// 截断处落在空白时去掉尾部空白：'abc ' * 800 → 截到 2000 位末尾是空格
const tailBlank = normalizeSelectionText('abc '.repeat(800));
assert.equal(tailBlank.length, 1999);
assert.equal(tailBlank.endsWith(' '), false);
assert.equal(tailBlank.endsWith('c'), true);
// 截断按码点计算，不切坏代理对
const emoji = normalizeSelectionText('😀'.repeat(10), 3);
assert.equal(Array.from(emoji).length, 3);
assert.equal(emoji, '😀😀😀');
// 自定义上限
assert.equal(normalizeSelectionText('abcdef', 3), 'abc');
assert.equal(normalizeSelectionText('abc def', 4), 'abc');
assert.equal(normalizeSelectionText('  hello  ', 5), 'hello');
assert.equal(normalizeSelectionText('hello world', 100), 'hello world');

// ---------------------------------------------------------------------------
// buildSelectionEntryItems：4 个描述符与 enabled 规则
// ---------------------------------------------------------------------------
assert.equal(typeof buildSelectionEntryItems, 'function');
{
  const items = buildSelectionEntryItems({
    selectionText: '  选中的   文本  ',
    hasPage: true,
    aiConfigured: true,
    translateAvailable: true,
  });
  assert.equal(items.length, 4);
  assert.deepEqual(items.map(item => item.id), [...AGENT_ENTRY_IDS]);
  assert.deepEqual(items.map(item => item.labelKey), [
    'agent.entry.ask',
    'agent.entry.summarize',
    'agent.entry.explain',
    'agent.entry.translate',
  ]);
  assert.deepEqual(items.map(item => item.icon), ['sparkles', 'list', 'book-open', 'languages']);
  assert.deepEqual(items.map(item => item.enabled), [true, true, true, true]);
  assert.deepEqual(items.map(item => item.selection), ['选中的 文本', '选中的 文本', '选中的 文本', '选中的 文本']);
  for (const item of items) assert.deepEqual(Object.keys(item).sort(), ['enabled', 'icon', 'id', 'labelKey', 'selection']);
}

// 无选区：除问海燕（只要 AI 可用）外全部禁用
{
  const items = buildSelectionEntryItems({
    selectionText: '   \n\t ',
    hasPage: true,
    aiConfigured: true,
    translateAvailable: true,
  });
  assert.deepEqual(items.map(item => item.enabled), [true, false, false, false]);
  assert.deepEqual(items.map(item => item.selection), ['', '', '', '']);
}

// 有选区但未配置 AI：仅翻译（可用时）启用
{
  const items = buildSelectionEntryItems({
    selectionText: '选中文本',
    hasPage: true,
    aiConfigured: false,
    translateAvailable: true,
  });
  assert.deepEqual(items.map(item => item.enabled), [false, false, false, true]);
}

// 未配置翻译：translate-selection 禁用，其余按 AI 规则
{
  const items = buildSelectionEntryItems({
    selectionText: '选中文本',
    hasPage: true,
    aiConfigured: true,
    translateAvailable: false,
  });
  assert.deepEqual(items.map(item => item.enabled), [true, true, true, false]);
}

// 无页面上下文：总结/解释禁用（需要 hasPage）
{
  const items = buildSelectionEntryItems({
    selectionText: '选中文本',
    hasPage: false,
    aiConfigured: true,
    translateAvailable: true,
  });
  assert.deepEqual(items.map(item => item.enabled), [true, false, false, true]);
}

// 无页面且无选区：只有 AI 可用的问海燕
{
  const items = buildSelectionEntryItems({ hasPage: false, aiConfigured: true, translateAvailable: true });
  assert.deepEqual(items.map(item => item.enabled), [true, false, false, false]);
  assert.deepEqual(items.map(item => item.selection), ['', '', '', '']);
}

// 缺省参数 / 非字符串 selectionText：全部禁用且不抛错
{
  const empty = buildSelectionEntryItems();
  assert.equal(empty.length, 4);
  assert.deepEqual(empty.map(item => item.enabled), [false, false, false, false]);
  assert.deepEqual(empty.map(item => item.selection), ['', '', '', '']);
  const nonString = buildSelectionEntryItems({
    selectionText: 12345,
    hasPage: true,
    aiConfigured: true,
    translateAvailable: true,
  });
  assert.deepEqual(nonString.map(item => item.enabled), [true, false, false, false]);
  assert.deepEqual(nonString.map(item => item.selection), ['', '', '', '']);
}

// 超长选区：描述符携带规范化截断后的文本（≤2000 字符）
{
  const items = buildSelectionEntryItems({
    selectionText: '  ' + 'x'.repeat(2500) + '  ',
    hasPage: true,
    aiConfigured: true,
    translateAvailable: true,
  });
  for (const item of items) {
    assert.equal(item.selection.length, MAX_SELECTION_CHARS);
    assert.equal(item.selection, 'x'.repeat(2000));
  }
}

// ---------------------------------------------------------------------------
// resolveEntryAction：已知入口映射动作与是否需要选区；未知返回 null
// ---------------------------------------------------------------------------
assert.deepEqual(resolveEntryAction('ask-agent'), { action: 'ask', needsSelection: false });
assert.deepEqual(resolveEntryAction('summarize-selection'), { action: 'summarize', needsSelection: true });
assert.deepEqual(resolveEntryAction('explain-selection'), { action: 'explain', needsSelection: true });
assert.deepEqual(resolveEntryAction('translate-selection'), { action: 'translate', needsSelection: true });
for (const unknown of ['ASK-AGENT', 'ask', 'summarize', 'delete-selection', '', ' ask-agent', 'ask-agent ', null, undefined, 42, {}, []]) {
  assert.equal(resolveEntryAction(unknown), null, '未知入口必须返回 null：' + JSON.stringify(unknown));
}
// 返回副本，外部修改不影响映射表
{
  const result = resolveEntryAction('ask-agent');
  result.action = 'tampered';
  result.needsSelection = true;
  assert.deepEqual(resolveEntryAction('ask-agent'), { action: 'ask', needsSelection: false });
}
// 动作与 AGENT_ENTRY_IDS 一一对应
assert.deepEqual(AGENT_ENTRY_IDS.map(id => resolveEntryAction(id).action), ['ask', 'summarize', 'explain', 'translate']);

// ---------------------------------------------------------------------------
// parseAddressAiCommand：`?` 前缀与 `ai ` 关键词前缀；普通输入不误判
// ---------------------------------------------------------------------------
const positive = [
  ['?q', 'q'],
  ['? q', 'q'],
  ['? 总结这个页面', '总结这个页面'],
  ['?什么是http缓存', '什么是http缓存'],
  ['?https://a.com', 'https://a.com'],
  ['? https://a.com/path?x=1', 'https://a.com/path?x=1'],
  ['?', ''],
  ['?   ', ''],
  ['  ?  spaced  ', 'spaced'],
  ['ai q', 'q'],
  ['AI q', 'q'],
  ['Ai  something  here ', 'something  here'],
  ['ai 总结当前页', '总结当前页'],
  ['ai\thello', 'hello'],
  ['ai', ''],
  ['AI', ''],
  ['ai   ', ''],
  ['  ai 解释选中  ', '解释选中'],
];
for (const [input, query] of positive) {
  assert.deepEqual(parseAddressAiCommand(input), { matched: true, query }, '应识别为 AI 命令：' + JSON.stringify(input));
}

const negative = [
  '',
  '   ',
  '\n\t',
  'https://a.com',
  'http://a.com/?q=1',
  'https://a.com/?query=?x',
  'https://a.com/?ai=1',
  'http://',
  'hello world',
  'summarize this page',
  'ask ai about x',
  'airbnb',
  'air',
  'aid me',
  'ai2',
  'ai-bot',
  'a i hello',
  '!bang',
  ',comma',
  '#anchor',
  '@mention',
  '.dot',
  ';semi',
  ':colon',
  '~tilde',
  '$dollar',
  '*star',
  '!',
  '#',
  '猫',
  '中文搜索词',
];
for (const input of negative) {
  assert.deepEqual(parseAddressAiCommand(input), { matched: false, query: '' }, '不得误判为 AI 命令：' + JSON.stringify(input));
}
for (const value of [undefined, null, 42, true, {}, [], () => '?q']) {
  assert.deepEqual(parseAddressAiCommand(value), { matched: false, query: '' }, '非字符串返回未命中');
}

// i18n 文案键与描述符 labelKey 保持一致（共享文案中存在对应键）
{
  const root = path.join(__dirname, '..');
  const zh = JSON.parse(fs.readFileSync(path.join(root, 'src/shared/i18n/zh-CN.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(root, 'src/shared/i18n/en-US.json'), 'utf8'));
  const expectedKeys = ['agent.entry.ask', 'agent.entry.summarize', 'agent.entry.explain', 'agent.entry.translate'];
  for (const item of buildSelectionEntryItems({ selectionText: 'x', hasPage: true, aiConfigured: true, translateAvailable: true })) {
    assert.equal(expectedKeys.includes(item.labelKey), true);
    assert.equal(typeof zh[item.labelKey], 'string', 'zh-CN 缺少入口文案：' + item.labelKey);
    assert.equal(typeof en[item.labelKey], 'string', 'en-US 缺少入口文案：' + item.labelKey);
  }
  for (const key of [
    'agent.selection.ask',
    'agent.selection.summarize',
    'agent.selection.explain',
    'agent.selection.translate',
    'agent.selection.close',
    'agent.selection.ariaLabel',
  ]) {
    assert.equal(typeof zh[key], 'string', 'zh-CN 缺少浮条文案：' + key);
    assert.equal(typeof en[key], 'string', 'en-US 缺少浮条文案：' + key);
  }
}

console.log('agent-entries tests passed');
