'use strict';

// C3 工具路由单测：核心工具 / 意图关键词（中英文）/ 组顺序 / recentTools 优先 / available 过滤 / maxTools 夹取 /
// 规范顺序输出 / 确定性 / 不修改入参 / hash。
const assert = require('node:assert');
const { TOKEN_BUDGET } = require('../src/shared/agent-budget');
const { TOOL_NAMES, TOOL_GROUPS, TOOL_GROUP_LIST, TOOLS_BY_GROUP } = require('../src/shared/agent-tool-meta');
const {
  CORE_TOOLS,
  INTENT_GROUPS,
  INTENT_GROUP_ORDER,
  DEFAULT_MAX_TOOLS,
  MIN_MAX_TOOLS,
  MAX_MAX_TOOLS,
  matchIntentGroups,
  selectTools,
} = require('../src/main/agent-tool-router');
const { promptPrefixHash } = require('../src/main/agent-prompt');

const CORE_WITHOUT_ARTIFACT = ['get_browser_state', 'read_page', 'click_element', 'type_text', 'scroll_page', 'wait', 'list_skills'];
// 核心工具按 TOOL_NAMES 规范顺序（list_skills 下标在 read_page 之前，get_tool_output 位于末尾）的最终输出顺序
const CORE_WITHOUT_ARTIFACT_CANONICAL = ['get_browser_state', 'list_skills', 'read_page', 'click_element', 'type_text', 'scroll_page', 'wait'];
const CORE_CANONICAL = [...CORE_WITHOUT_ARTIFACT_CANONICAL, 'get_tool_output'];

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

function canonicalIndex(name) {
  const idx = TOOL_NAMES.indexOf(name);
  return idx >= 0 ? idx : TOOL_NAMES.length + CORE_TOOLS.indexOf(name);
}

function assertCanonicalOrder(tools, label) {
  for (let i = 1; i < tools.length; i++) {
    assert.ok(
      canonicalIndex(tools[i - 1]) < canonicalIndex(tools[i]),
      `${label}: 结果应按 TOOL_NAMES 规范顺序排序（${tools[i - 1]} 应在 ${tools[i]} 之前）`,
    );
  }
}

function assertBasicInvariants(result, { maxTools, available }, label) {
  assert.ok(Array.isArray(result.tools), label + ': tools 应为数组');
  assert.ok(result.tools.length <= maxTools, `${label}: tools 数量 ${result.tools.length} 应 ≤ ${maxTools}`);
  assert.strictEqual(new Set(result.tools).size, result.tools.length, label + ': tools 不得重复');
  if (available) {
    const allowed = new Set(available);
    for (const name of result.tools) {
      assert.ok(allowed.has(name), `${label}: ${name} 不在 available 内`);
    }
  }
  assertCanonicalOrder(result.tools, label);
  assert.ok(/^[0-9a-f]{8}$/.test(result.hash), label + ': hash 应为 8 位 hex，实际 ' + result.hash);
  assert.strictEqual(result.hash, promptPrefixHash(result.tools.join(',')), label + ': hash 应由 tools.join(",") 计算');
  assert.ok(Array.isArray(result.groups), label + ': groups 应为数组');
  for (const group of result.groups) {
    assert.ok(TOOL_GROUP_LIST.includes(group), `${label}: 未知工具组 ${group}`);
  }
  assert.deepStrictEqual(result.groups, TOOL_GROUP_LIST.filter(group => result.groups.includes(group)), label + ': groups 应按 TOOL_GROUP_LIST 顺序');
  assert.ok(result.reason && Array.isArray(result.reason.intentGroups) && Array.isArray(result.reason.core) && Array.isArray(result.reason.recent), label + ': reason 结构不完整');
}

// ---------------------------------------------------------------------------

function testConstants() {
  assert.strictEqual(TOKEN_BUDGET.toolRouting.maxTools, 18);
  assert.strictEqual(DEFAULT_MAX_TOOLS, 18);
  assert.strictEqual(MIN_MAX_TOOLS, 5);
  assert.strictEqual(MAX_MAX_TOOLS, TOOL_NAMES.length);
  assert.strictEqual(MAX_MAX_TOOLS, 44);
  assert.ok(Object.isFrozen(CORE_TOOLS));
  assert.deepStrictEqual(Array.from(CORE_TOOLS), [
    'get_browser_state', 'read_page', 'click_element', 'type_text', 'scroll_page', 'wait', 'list_skills', 'get_tool_output',
  ]);
  // C2 落地后核心工具（含 get_tool_output）必须全部在冻结元数据表内
  for (const name of CORE_TOOLS) {
    assert.ok(TOOL_NAMES.includes(name), `${name} 应在 TOOL_NAMES 内`);
  }
  assert.ok(Object.isFrozen(INTENT_GROUPS));
  assert.deepStrictEqual(Array.from(INTENT_GROUP_ORDER), [
    'settings', 'browser', 'bookmarks', 'history', 'network', 'skills', 'page', 'read',
  ]);
  assert.deepStrictEqual(INTENT_GROUP_ORDER.slice().sort(), Object.values(TOOL_GROUPS).slice().sort(), '意图组应与 TOOL_GROUPS 一一对应');
  for (const group of INTENT_GROUP_ORDER) {
    assert.ok(Object.isFrozen(INTENT_GROUPS[group]), `${group} 关键词表应冻结`);
    assert.ok(INTENT_GROUPS[group].length > 0, `${group} 应有非空关键词表`);
    assert.ok(Array.isArray(TOOLS_BY_GROUP[group]) && TOOLS_BY_GROUP[group].length > 0, `${group} 应有可用工具`);
  }
}

function testCoreTools() {
  const plain = selectTools({ text: '' });
  assert.deepStrictEqual(plain.tools, CORE_CANONICAL, '默认应含 8 个核心工具（含 get_tool_output）');
  assert.deepStrictEqual(plain.reason.core, Array.from(CORE_TOOLS));
  assert.deepStrictEqual(plain.reason.intentGroups, []);
  assert.deepStrictEqual(plain.reason.recent, []);
  assertBasicInvariants(plain, { maxTools: 18 }, '默认');
  assert.strictEqual(plain.tools.length, 8);

  // available 含 get_tool_output 与未知工具：未知项被忽略，核心工具仍按规范顺序输出
  const withArtifact = selectTools({ text: '', available: [...TOOL_NAMES, 'get_tool_output', 'not_a_tool'] });
  assert.deepStrictEqual(withArtifact.reason.core, Array.from(CORE_TOOLS));
  assert.strictEqual(withArtifact.tools.length, 8);
  assert.strictEqual(withArtifact.tools[withArtifact.tools.length - 1], 'get_tool_output', 'get_tool_output 在规范顺序中位于末尾');
  assert.ok(!withArtifact.tools.includes('not_a_tool'), '未登记工具应被忽略');
  assertBasicInvariants(withArtifact, { maxTools: 18, available: [...TOOL_NAMES, 'get_tool_output'] }, '含 get_tool_output');

  // available 未包含 get_tool_output 时核心回退为 4 个
  const withoutArtifact = selectTools({ text: '', available: CORE_WITHOUT_ARTIFACT });
  assert.deepStrictEqual(withoutArtifact.tools, CORE_WITHOUT_ARTIFACT_CANONICAL);
  assert.deepStrictEqual(withoutArtifact.reason.core, CORE_WITHOUT_ARTIFACT);

  // 无意义的输入只返回核心工具
  const unknown = selectTools({ text: '今天天气怎么样？随便聊聊。' });
  assert.deepStrictEqual(unknown.tools, CORE_CANONICAL);
  assert.deepStrictEqual(unknown.reason.intentGroups, []);

  // 回归：用户只要求“查看”页面数据、未出现点击/输入等关键词时，页面交互工具也必须可用。
  const viewPage = selectTools({ text: '查看北京市未来几天的空气质量预报结果' });
  for (const name of ['read_page', 'click_element', 'type_text', 'scroll_page', 'wait']) {
    assert.ok(viewPage.tools.includes(name), '查看页面类请求应包含页面工具 ' + name);
  }
}

function testIntentKeywordsZh() {
  const cases = [
    {
      text: '帮我添加书签',
      group: 'bookmarks',
      expect: ['add_bookmark', 'remove_bookmark', 'update_bookmark', 'create_bookmark_folder', 'move_bookmark', 'list_bookmarks'],
      maxTools: 18,
    },
    {
      text: '查看网络请求',
      group: 'network',
      expect: ['get_network_requests', 'get_response_body'],
      maxTools: 18,
    },
    {
      text: '设置深色主题',
      group: 'settings',
      expect: ['set_theme', 'set_language', 'set_font', 'set_adblock', 'set_performance', 'set_security', 'set_bookmark_bar_mode', 'zoom_page', 'open_panel', 'close_panel'],
      maxTools: 18,
    },
    {
      text: '点击登录按钮',
      group: 'page',
      expect: ['click_element', 'type_text', 'scroll_page', 'run_page_script', 'fill_saved_login'],
      maxTools: 18,
    },
    {
      text: '把当前标签关闭',
      group: 'browser',
      expect: ['navigate', 'open_tab', 'close_tab', 'switch_tab', 'page_history'],
      maxTools: 18,
    },
    {
      text: '打开deepseek.com',
      group: 'browser',
      expect: ['navigate', 'open_tab'],
      maxTools: 18,
    },
    {
      text: '访问 https://example.com 看看',
      group: 'browser',
      expect: ['navigate', 'open_tab'],
      maxTools: 18,
    },
    {
      text: '搜索历史记录',
      group: 'history',
      expect: ['search_history', 'clear_history'],
      maxTools: 18,
    },
    {
      text: '列出技能',
      group: 'skills',
      expect: ['save_skill', 'delete_skill'],
      maxTools: 18,
    },
    {
      text: '读取页面正文',
      group: 'read',
      expect: ['get_browser_state', 'read_page'],
      maxTools: 18,
    },
    {
      text: '输入内容并滚动页面',
      group: 'page',
      expect: ['type_text', 'scroll_page'],
      maxTools: 18,
    },
  ];
  for (const item of cases) {
    const result = selectTools({ text: item.text });
    assert.ok(result.reason.intentGroups.includes(item.group), `「${item.text}」应命中 ${item.group} 组，实际 [${result.reason.intentGroups}]`);
    for (const name of item.expect) {
      assert.ok(result.tools.includes(name), `「${item.text}」应包含工具 ${name}，实际 [${result.tools}]`);
    }
    // 核心工具始终在
    for (const core of CORE_WITHOUT_ARTIFACT) {
      assert.ok(result.tools.includes(core), `「${item.text}」缺少核心工具 ${core}`);
    }
    assertBasicInvariants(result, { maxTools: item.maxTools }, item.text);
  }
}

function testIntentKeywordsEn() {
  const cases = [
    { text: 'add a bookmark for this page', group: 'bookmarks', expect: ['add_bookmark', 'list_bookmarks'] },
    { text: 'Show me the network requests and the response body', group: 'network', expect: ['get_network_requests', 'get_response_body'] },
    { text: 'Change the theme to dark and font size', group: 'settings', expect: ['set_theme', 'set_font'] },
    { text: 'click the login button and type the password', group: 'page', expect: ['click_element', 'type_text', 'fill_saved_login'] },
    { text: 'Open a new tab and reload it', group: 'browser', expect: ['open_tab', 'page_history'] },
    { text: 'open deepseek.com', group: 'browser', expect: ['navigate', 'open_tab'] },
    { text: 'please visit example.com', group: 'browser', expect: ['navigate'] },
    { text: 'search history entries', group: 'history', expect: ['search_history'] },
    { text: 'save this as a skill', group: 'skills', expect: ['save_skill'] },
    { text: 'scroll down the page', group: 'page', expect: ['scroll_page'] },
    { text: 'read the page content', group: 'read', expect: ['read_page'] },
    { text: 'fetch API data with this request', group: 'network', expect: ['get_network_requests'] },
    { text: 'enable adblock and zoom', group: 'settings', expect: ['set_adblock', 'zoom_page'] },
    { text: 'TABS list please', group: 'browser', expect: ['switch_tab', 'close_tab', 'open_tab'] },
    { text: 'open settings panel', group: 'settings', expect: ['open_panel', 'close_panel'] },
    { text: 'run a script in page', group: 'page', expect: ['run_page_script'] },
  ];
  for (const item of cases) {
    const result = selectTools({ text: item.text });
    assert.ok(result.reason.intentGroups.includes(item.group), `「${item.text}」应命中 ${item.group} 组，实际 [${result.reason.intentGroups}]`);
    for (const name of item.expect) {
      assert.ok(result.tools.includes(name), `「${item.text}」应包含工具 ${name}，实际 [${result.tools}]`);
    }
    assertBasicInvariants(result, { maxTools: 18 }, item.text);
  }
}

function testWordBoundary() {
  // ASCII 关键词按词边界匹配：不应被更长英文单词误触发
  const result = selectTools({ text: 'prototype feedback table background capital rapid' });
  assert.deepStrictEqual(result.reason.intentGroups, [], '英文单词内部不应误触发关键词，实际 ' + JSON.stringify(result.reason.intentGroups));
  assert.deepStrictEqual(result.tools, CORE_CANONICAL);

  // 中文子串仍可命中
  assert.deepStrictEqual(matchIntentGroups('书签'), ['bookmarks']);
  assert.deepStrictEqual(matchIntentGroups('帮我看看这个页面的内容'), ['read']);
  // 空/非字符串安全
  assert.deepStrictEqual(matchIntentGroups(''), []);
  assert.deepStrictEqual(matchIntentGroups(null), []);
  assert.deepStrictEqual(matchIntentGroups(12345), []);
}

function testGroupOrderAndPriority() {
  // 同时命中多个意图组时，按固定组顺序（settings → browser → bookmarks → history → network → skills → page → read）纳入
  const text = '设置 标签 书签 历史 请求 技能 点击 内容';
  assert.deepStrictEqual(matchIntentGroups(text), ['settings', 'browser', 'bookmarks', 'history', 'network', 'skills', 'page', 'read']);

  const full = selectTools({ text, maxTools: 44 });
  assertBasicInvariants(full, { maxTools: 44 }, '全量召回');
  assert.ok(full.tools.length > 15, 'maxTools=44 时应能召回超过 15 个工具');
  // 每组工具都能被召回（全量工具可通过分组召回）
  for (const group of INTENT_GROUP_ORDER) {
    for (const name of TOOLS_BY_GROUP[group]) {
      assert.ok(full.tools.includes(name), `maxTools=44 且命中全部意图组时应召回 ${group}/${name}`);
    }
  }

  // 默认 18 个：核心 8 + settings 组按组内顺序填满剩余预算，后面的组不再纳入
  const limited = selectTools({ text });
  assertBasicInvariants(limited, { maxTools: 18 }, '默认上限');
  assert.strictEqual(limited.tools.length, 18);
  assert.ok(limited.tools.includes('set_theme'), '预算优先给先命中的 settings 组');
  assert.ok(!limited.tools.includes('add_bookmark'), '预算用尽后不再纳入后续组');
  // 但 reason.intentGroups 如实记录全部命中的组
  assert.deepStrictEqual(limited.reason.intentGroups, ['settings', 'browser', 'bookmarks', 'history', 'network', 'skills', 'page', 'read']);
}

function testRecentToolsPriority() {
  // 构造命中全部意图组的文本，最近使用工具必须优先于意图组保留
  const text = '设置 标签 书签 历史 请求 技能 点击 内容';
  const recentTools = ['run_page_script', 'get_response_body', 'open_tab', 'read_page', 'run_page_script'];
  const result = selectTools({ text, recentTools });
  assertBasicInvariants(result, { maxTools: 18 }, 'recent 优先');
  assert.strictEqual(result.tools.length, 18);
  for (const name of ['run_page_script', 'get_response_body', 'open_tab']) {
    assert.ok(result.tools.includes(name), `最近使用工具 ${name} 不应被意图组挤掉`);
  }
  // 去重、剔除已在核心工具中的项；recent 按传入顺序
  assert.deepStrictEqual(result.reason.recent, ['run_page_script', 'get_response_body', 'open_tab']);
  // 最近使用的工具不占用核心工具名额
  for (const core of CORE_WITHOUT_ARTIFACT) assert.ok(result.tools.includes(core));

  // recentTools 中的未知工具/不在 available 的工具被忽略
  const filtered = selectTools({
    text: '你好',
    recentTools: ['not_a_tool', 'set_theme', 123, null, 'open_tab'],
    available: ['get_browser_state', 'read_page', 'wait', 'list_skills', 'set_theme'],
  });
  assert.deepStrictEqual(filtered.tools, ['get_browser_state', 'list_skills', 'read_page', 'wait', 'set_theme']);
  assert.deepStrictEqual(filtered.reason.recent, ['set_theme']);

  // 只有未知文本 + recentTools：≤ maxTools，结果 = 核心 + 最近使用
  const recentOnly = selectTools({
    text: '随便聊聊',
    recentTools: ['get_response_body', 'open_tab', 'set_font'],
    maxTools: 11,
  });
  assertBasicInvariants(recentOnly, { maxTools: 11 }, '仅 recent');
  assert.strictEqual(recentOnly.tools.length, 11);
  assert.deepStrictEqual(recentOnly.reason.intentGroups, []);
  for (const name of ['get_response_body', 'open_tab', 'set_font']) assert.ok(recentOnly.tools.includes(name));

  // recentTools 超过预算时按最近优先保留（核心 8 个 + 剩余 3 个名额）
  const manyRecent = selectTools({
    text: '',
    recentTools: TOOL_NAMES.slice().reverse(),
    maxTools: 11,
  });
  assertBasicInvariants(manyRecent, { maxTools: 11 }, 'recent 超预算');
  assert.strictEqual(manyRecent.tools.length, 11);
  assert.deepStrictEqual(manyRecent.reason.recent, TOOL_NAMES.slice().reverse().filter(name => !CORE_TOOLS.includes(name)).slice(0, 3));
}

function testAvailableFiltering() {
  const available = ['get_browser_state', 'get_network_requests', 'get_response_body', 'set_theme', 'add_bookmark', 'unknown_tool', 'get_tool_output'];
  const result = selectTools({ text: '设置主题 查看网络请求 添加书签', available });
  assertBasicInvariants(result, { maxTools: 18, available }, 'available 过滤');
  assert.ok(result.tools.every(name => available.includes(name)), '结果必须全部 ∈ available');
  assert.ok(!result.tools.includes('unknown_tool'));
  assert.deepStrictEqual(result.tools, ['get_browser_state', 'get_network_requests', 'get_response_body', 'set_theme', 'add_bookmark', 'get_tool_output']);
  assert.deepStrictEqual(result.reason.core, ['get_browser_state', 'get_tool_output']);

  // 只读模式场景：available 仅 R0/R1 工具，结果不得超出
  const readonlyAvailable = ['get_browser_state', 'read_page', 'wait', 'list_skills', 'search_history', 'set_theme', 'zoom_page'];
  const readonly = selectTools({ text: '清除历史记录 添加书签 点击 登录', available: readonlyAvailable });
  assertBasicInvariants(readonly, { maxTools: 18, available: readonlyAvailable }, '只读 available');
  assert.deepStrictEqual(readonly.tools, ['get_browser_state', 'search_history', 'list_skills', 'read_page', 'wait']);
  assert.ok(!readonly.tools.includes('clear_history'), '只读可用集不含 R3 的 clear_history，不得下发');
  assert.ok(!readonly.tools.includes('add_bookmark'), '只读可用集不含 add_bookmark，不得下发');

  // 空 available / 无匹配
  const empty = selectTools({ text: '设置主题', available: [] });
  assert.deepStrictEqual(empty.tools, []);
  assert.deepStrictEqual(empty.groups, []);
  assert.deepStrictEqual(empty.reason.core, []);
  assert.strictEqual(empty.hash, promptPrefixHash(''));
  // 非数组 available 回退到全部 TOOL_NAMES
  const fallback = selectTools({ text: '', available: null });
  assert.deepStrictEqual(fallback.tools, CORE_CANONICAL);
}

function testMaxToolsClamp() {
  const text = '设置 标签 书签 历史 请求 技能 点击 内容';
  // 合法范围内逐一验证 ≤ maxTools
  for (const maxTools of [5, 6, 8, 12, 15, 20, 30, 38]) {
    const result = selectTools({ text, maxTools });
    assert.ok(result.tools.length <= maxTools, `maxTools=${maxTools} 时结果 ${result.tools.length} 应 ≤ ${maxTools}`);
    assert.ok(result.tools.length > 0, `maxTools=${maxTools} 时不应为空`);
    assertBasicInvariants(result, { maxTools }, 'maxTools=' + maxTools);
  }
  // 小于下限夹取到 5
  for (const value of [0, -1, 1, 4, 4.9]) {
    const result = selectTools({ text, maxTools: value });
    assert.strictEqual(result.tools.length, 5, `maxTools=${value} 应夹取到 ${MIN_MAX_TOOLS}`);
  }
  // 大于上限夹取到 44
  for (const value of [45, 100, 1000]) {
    const result = selectTools({ text, maxTools: value });
    assert.ok(result.tools.length <= MAX_MAX_TOOLS, `maxTools=${value} 应夹取到 ${MAX_MAX_TOOLS}`);
    assert.strictEqual(result.tools.length, MAX_MAX_TOOLS, '命中全部意图组时 maxTools 夹取到 44 应召回全部工具');
  }
  // 非法值回退默认 18
  for (const value of [undefined, null, NaN, Infinity, -Infinity, '15', 'abc', {}, []]) {
    const result = selectTools({ text, maxTools: value });
    assert.strictEqual(result.tools.length, 18, `非法 maxTools=${String(value)} 应回退默认 18`);
  }
  // 小数向下取整
  assert.strictEqual(selectTools({ text, maxTools: 18.9 }).tools.length, 18);
  assert.strictEqual(selectTools({ text, maxTools: 10.9 }).tools.length, 10);
  // 非对象 options 安全
  assert.deepStrictEqual(selectTools().tools, CORE_CANONICAL);
  assert.deepStrictEqual(selectTools(null).tools, CORE_CANONICAL);
}

function testDeterminismAndImmutability() {
  const options = {
    text: '帮我设置深色主题，然后查看网络请求并点击登录按钮',
    recentTools: ['run_page_script', 'get_response_body'],
    maxTools: 18,
    available: [...TOOL_NAMES, 'get_tool_output'],
  };
  deepFreeze(options);
  const snapshot = JSON.stringify(options);
  const first = selectTools(options);
  const second = selectTools(options);
  assert.deepStrictEqual(first, second, '相同输入应得到完全一致的输出');
  assert.strictEqual(first.hash, second.hash);
  assert.strictEqual(JSON.stringify(options), snapshot, '不得修改入参');
  // 不同入参对象、同内容也一致
  const third = selectTools(JSON.parse(snapshot));
  assert.deepStrictEqual(first, third);

  // 返回的数组是独立副本，修改返回值不影响后续调用
  first.tools.push('hacked');
  first.reason.core.push('hacked');
  first.reason.intentGroups.push('hacked');
  const fourth = selectTools(options);
  assert.deepStrictEqual(fourth, second, '返回值被外部修改后再次调用结果应保持一致');

  // 不同的选择得到不同的 hash
  const a = selectTools({ text: '设置主题' });
  const b = selectTools({ text: '添加书签' });
  assert.notStrictEqual(a.hash, b.hash);
  assert.strictEqual(selectTools({ text: '设置主题' }).hash, a.hash);
}

function testPerformance() {
  const text = '请帮我设置主题并查看网络请求，然后点击登录按钮，再添加书签、搜索历史、读取页面内容。'.repeat(20);
  const started = process.hrtime.bigint();
  let last;
  for (let i = 0; i < 2000; i++) last = selectTools({ text, recentTools: ['read_page', 'run_page_script'], maxTools: 18 });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(last.tools.length <= 18);
  console.log('[perf] selectTools x2000: ' + ms.toFixed(2) + 'ms（平均 ' + (ms / 2000).toFixed(4) + 'ms/次）');
  assert.ok(ms / 2000 < 2, `selectTools 平均耗时应远小于 2ms，实测 ${(ms / 2000).toFixed(4)}ms`);
}

function main() {
  testConstants();
  console.log('[ok] 常量与关键词表结构');
  testCoreTools();
  console.log('[ok] 核心工具（含 get_tool_output 自动跳过）');
  testIntentKeywordsZh();
  console.log('[ok] 中文意图关键词 → 工具组');
  testIntentKeywordsEn();
  console.log('[ok] 英文意图关键词 → 工具组');
  testWordBoundary();
  console.log('[ok] 词边界匹配');
  testGroupOrderAndPriority();
  console.log('[ok] 意图组固定顺序与预算优先');
  testRecentToolsPriority();
  console.log('[ok] recentTools 优先纳入');
  testAvailableFiltering();
  console.log('[ok] available 过滤与只读可用集');
  testMaxToolsClamp();
  console.log('[ok] maxTools 夹取/回退');
  testDeterminismAndImmutability();
  console.log('[ok] 确定性、规范顺序与不改入参');
  testPerformance();
  console.log('[ok] 性能');
  console.log('agent-tool-router tests passed');
}

main();
