'use strict';

// A2 页面快照与增量 diff 单元测试（纯 Node，无 Electron 依赖）。
// 运行：node tests/page-snapshot.test.cjs 或 pnpm test

const assert = require('node:assert/strict');
const snapshotModule = require('../src/main/page-snapshot.js');

const {
  REF_ATTR,
  SNAPSHOT_LIMITS,
  SUMMARY_MAX_CHARS,
  DIFF_MAX_CHARS,
  snapshotScript,
  clearSnapshotRefsScript,
  buildSnapshotScriptCode,
  buildSnapshot,
  formatSummary,
  diffSnapshots,
  compactDiff,
  createSnapshotCache,
  snapshotCache,
  captureSnapshot,
  captureDiff,
  clearSnapshotRefs,
} = snapshotModule;

// ---------------------------------------------------------------------------
// 测试夹具
// ---------------------------------------------------------------------------

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeElement(ref, overrides = {}) {
  const base = { ref, tag: 'a', role: 'link', text: '链接' + ref, href: 'https://example.com/p/' + ref, disabled: false, visible: true };
  const merged = { ...base, ...overrides };
  if (merged.tag !== 'a') delete merged.href;
  return merged;
}

function makeRaw(overrides = {}) {
  const elements = [];
  for (let i = 1; i <= 90; i += 1) {
    elements.push(makeElement('s' + i, { text: '链接' + i }));
  }
  elements[1] = {
    ref: 's2', tag: 'input', role: 'textbox', type: 'text', name: 'username', placeholder: '用户名',
    value: 'alice', disabled: false, visible: true,
  };
  elements[2] = {
    ref: 's3', tag: 'input', role: 'textbox', type: 'password', name: 'password', placeholder: '密码',
    value: 'SuperSecret!', disabled: false, visible: true,
  };
  elements[3] = {
    ref: 's4', tag: 'input', role: 'checkbox', type: 'checkbox', name: 'remember', checked: true, disabled: false, visible: true,
  };
  elements[5] = {
    ref: 's6', tag: 'input', role: 'textbox', type: 'text', name: 'token', value: '<已脱敏:令牌#1>', disabled: false, visible: true,
  };
  elements[7] = {
    ref: 's8', tag: 'a', role: 'link', text: '超长链接', href: 'https://example.com/' + 'x'.repeat(300), disabled: false, visible: true,
  };
  elements[9] = {
    ref: 's10', tag: 'textarea', role: 'textbox', name: 'note', placeholder: '备注'.repeat(60), value: '内容'.repeat(60), disabled: false, visible: false,
  };
  return {
    title: '测试页面标题',
    url: 'https://example.com/page?q=1',
    meta: { description: '页面描述'.repeat(100), lang: 'zh-CN' },
    text: '可见文本'.repeat(1300), // 5200 字符
    textLength: 5200,
    textClipped: true,
    elements,
    focusedRef: 's2',
    scroll: { x: 0, y: 120.7, height: 3200.4, viewportHeight: 800.2 },
    forms: [
      {
        action: 'https://example.com/login',
        method: 'POST',
        fields: [
          { ref: 's2', name: 'username', type: 'text', value: 'alice', filled: true },
          { ref: 's3', name: 'password', type: 'password', value: 'SuperSecret!', filled: true },
          { ref: 's4', name: 'remember', type: 'checkbox', checked: true, filled: false },
        ],
      },
    ],
    readyState: 'complete',
    elementCount: 321,
    totalInteractive: 140,
    elapsedMs: 12.3456,
    ...overrides,
  };
}

function baseElements() {
  return [
    makeElement('s1', { tag: 'a', role: 'link', text: '首页', href: 'https://example.com/' }),
    makeElement('s2', { tag: 'input', role: 'textbox', type: 'text', name: 'q', value: '海燕', visible: true }),
    makeElement('s3', { tag: 'button', role: 'button', text: '搜索', type: 'submit', visible: true }),
    makeElement('s4', { tag: 'a', role: 'link', text: '关于', href: 'https://example.com/about' }),
    makeElement('s5', { tag: 'select', role: 'combobox', name: 'lang', value: 'zh', visible: true }),
  ];
}

function baseSnapshot(overrides = {}) {
  const elements = overrides.elements || baseElements();
  return buildSnapshot({
    title: '搜索页',
    url: 'https://example.com/',
    text: '首页 搜索',
    totalInteractive: elements.length,
    ...overrides,
    elements,
  });
}

function fakeWebContents(id, responder) {
  const calls = [];
  return {
    id,
    calls,
    executeJavaScript(code, userGesture) {
      calls.push({ code, userGesture });
      if (responder instanceof Error) return Promise.reject(responder);
      const raw = typeof responder === 'function' ? responder(code, calls.length) : responder;
      if (raw instanceof Error) return Promise.reject(raw);
      return Promise.resolve(raw);
    },
  };
}

function parseInjectedArgs(code) {
  const index = code.lastIndexOf(')(');
  assert.ok(index > 0, '注入代码应为 (snapshotScript)(args) 形式');
  return JSON.parse(code.slice(index + 2, -1));
}

// ---------------------------------------------------------------------------
// 1. 注入脚本自包含契约
// ---------------------------------------------------------------------------

function testScriptContract() {
  const source = snapshotScript.toString();
  assert.ok(source.startsWith('function snapshotScript(args)'));
  assert.equal((source.match(/querySelectorAll/g) || []).length, 1, '注入脚本只能调用一次 querySelectorAll');
  assert.ok(source.includes('requestIdleCallback'), '应优先在 requestIdleCallback 空闲帧执行');
  assert.ok(source.includes('timeout: idleTimeout'), 'requestIdleCallback 应带 timeout 兜底');
  assert.ok(source.includes('setTimeout(finish, 0)'), '不支持 requestIdleCallback 时应退到 setTimeout(0)');
  assert.ok(source.includes('new Promise'), '应返回 Promise');
  assert.ok(source.includes(REF_ATTR), '应使用稳定 ref 属性 data-petrel-snap-ref');
  assert.ok(source.includes('data-petrel-snap-seq'), '应有单调序号属性');
  assert.ok(!source.includes('data-petrel-agent-ref'), '不应触碰 read_page 的 data-petrel-agent-ref');
  assert.ok(!/window\.[A-Za-z_$][\w$]*\s*=/.test(source), '不应写入 window 全局');
  assert.ok(!/\b(globalThis|self)\.[A-Za-z_$][\w$]*\s*=/.test(source), '不应写入全局对象');
  assert.ok(!source.includes('MutationObserver') && !source.includes('setInterval'), '不应保留观察器或常驻定时器');
  assert.ok(!source.includes('eval('), '不应使用 eval');
  assert.ok(source.includes('toInt(args.maxElements, 80, 1, 80)'), '脚本内元素上限硬钳制为 80');

  const code = buildSnapshotScriptCode({ maxElements: 80, maxTextChars: 4000, idleTimeout: 120 });
  assert.ok(code.startsWith('(function snapshotScript(args)'));
  assert.ok(code.endsWith('})'));
  assert.deepEqual(parseInjectedArgs(code), { maxElements: 80, maxTextChars: 4000, idleTimeout: 120 });
  assert.deepEqual(parseInjectedArgs(buildSnapshotScriptCode()), {});
  assert.deepEqual(parseInjectedArgs(buildSnapshotScriptCode(null)), {});

  const cleanup = clearSnapshotRefsScript.toString();
  assert.ok(cleanup.includes('data-petrel-snap-ref'));
  assert.ok(cleanup.includes('data-petrel-snap-seq'));
  assert.ok(cleanup.includes('removeAttribute'));

  assert.equal(SNAPSHOT_LIMITS.full.maxElements, 80);
  assert.equal(SNAPSHOT_LIMITS.full.maxTextChars, 4000);
  assert.equal(SNAPSHOT_LIMITS.summary.maxElements, 40);
  assert.equal(SNAPSHOT_LIMITS.summary.maxTextChars, 1200);
}

// ---------------------------------------------------------------------------
// 2. buildSnapshot 规范化与上限
// ---------------------------------------------------------------------------

function testBuildSnapshot() {
  const raw = makeRaw();
  const rawCopy = deepClone(raw);

  const full = buildSnapshot(raw, { capturedAt: 1700000000000 });
  assert.equal(full.mode, 'full');
  assert.equal(full.version, 1);
  assert.equal(full.capturedAt, 1700000000000);
  assert.equal(full.title, '测试页面标题');
  assert.equal(full.url, 'https://example.com/page?q=1');
  assert.equal(full.elements.length, 80, '全量模式元素上限 80');
  assert.equal(full.text.length, 4000, '全量模式文本上限 4000');
  assert.deepEqual(full.truncated, { text: true, elements: true });
  assert.deepEqual(full.state.truncated, { text: true, elements: true });
  assert.equal(full.state.readyState, 'complete');
  assert.equal(full.state.elementCount, 321);
  assert.equal(full.state.textLength, 5200);
  assert.equal(full.elapsedMs, 12.35);
  assert.equal(full.state.elapsedMs, 12.35);
  assert.equal(full.stats.elements, 80);
  assert.equal(full.stats.textChars, 4000);
  assert.equal(full.stats.forms, 1);
  assert.equal(full.stats.fields, 3);
  assert.equal(full.stats.totalElements, 321);
  assert.equal(full.stats.totalInteractive, 140);
  assert.equal(full.stats.textLength, 5200);
  assert.deepEqual(full.scroll, { x: 0, y: 120, height: 3200, viewportHeight: 800 });
  assert.equal(full.focusedRef, 's2');
  assert.equal(full.meta.lang, 'zh-CN');
  assert.equal(full.meta.description.length, 300);

  // 摘要模式更小：文本 1200、元素 40。
  const summary = buildSnapshot(raw, { mode: 'summary', capturedAt: 1700000000000 });
  assert.equal(summary.mode, 'summary');
  assert.equal(summary.elements.length, 40);
  assert.equal(summary.text.length, 1200);
  assert.deepEqual(summary.truncated, { text: true, elements: true });

  // 参数可覆盖，但元素上限永不超过 80。
  const custom = buildSnapshot(raw, { maxTextChars: 100, maxElements: 5 });
  assert.equal(custom.text.length, 100);
  assert.equal(custom.elements.length, 5);
  assert.equal(buildSnapshot(raw, { maxElements: 999 }).elements.length, 80);
  assert.equal(buildSnapshot(raw, { mode: 'summary', maxElements: 999 }).elements.length, 80);
  assert.equal(buildSnapshot(raw, { maxTextChars: 999999 }).text.length, 5200);
  assert.equal(buildSnapshot(raw, { mode: 'unknown-mode' }).mode, 'full');

  // 密码框永不含 value（元素与表单双重剥离）。
  const passwordEl = full.elements.find(el => el.ref === 's3');
  assert.ok(passwordEl, '应包含密码框元素');
  assert.equal('value' in passwordEl, false, '密码框元素不得含 value 字段');
  assert.equal(passwordEl.type, 'password');
  const passwordField = full.forms[0].fields.find(field => field.ref === 's3');
  assert.equal('value' in passwordField, false, '密码框表单字段不得含 value 字段');
  assert.equal(passwordField.filled, true, '密码框只暴露是否已填写');
  const serializedFull = JSON.stringify(full);
  assert.equal(serializedFull.includes('SuperSecret!'), false, '快照序列化结果不得包含密码明文');
  assert.equal(serializedFull.includes('"password","value"'), false);

  // 普通输入值保留；脱敏占位符视为普通字符串。
  const usernameEl = full.elements.find(el => el.ref === 's2');
  assert.equal(usernameEl.value, 'alice');
  assert.equal(usernameEl.placeholder, '用户名');
  assert.equal(full.elements.find(el => el.ref === 's6').value, '<已脱敏:令牌#1>');
  assert.equal(full.elements.find(el => el.ref === 's4').checked, true);
  assert.equal(full.elements.find(el => el.ref === 's10').visible, false);

  // 字段截断上限。
  const longHref = full.elements.find(el => el.ref === 's8');
  assert.equal(longHref.href.length, 200);
  const noteEl = full.elements.find(el => el.ref === 's10');
  assert.equal(noteEl.placeholder.length, 80);
  assert.equal(noteEl.value.length, 80);
  assert.equal(noteEl.text, undefined);
  // text / href 截断上限在 buildSnapshot 侧同样生效。
  const longTextSnapshot = buildSnapshot({ title: 't', url: 'https://e.com', text: 'a', elements: [{ ref: 's1', tag: 'button', text: 'x'.repeat(200), href: 'https://e.com/' + 'y'.repeat(400), visible: true }] });
  assert.equal(longTextSnapshot.elements[0].text.length, 80);
  assert.equal(longTextSnapshot.elements[0].href.length, 200);

  // 全量模式元素数不达上限时 truncated.elements 依据 totalInteractive 判定。
  const small = buildSnapshot({ title: 't', url: 'https://e.com', text: '短文本', elements: [{ ref: 's1', tag: 'button', text: '按钮' }], totalInteractive: 1 });
  assert.deepEqual(small.truncated, { text: false, elements: false });
  assert.equal(small.elapsedMs, 0);
  assert.equal(small.state.readyState, 'unknown');
  assert.equal(small.focusedRef, null);
  assert.equal(small.capturedAt, 0);
  assert.deepEqual(small.scroll, { x: 0, y: 0, height: 0, viewportHeight: 0 });

  // 非法 ref 回退（不抢占其他元素的显式编号）、重复 ref 去重、focus 不在元素集合内时置 null。
  const messy = buildSnapshot({
    title: 't', url: 'https://e.com', text: '',
    elements: [
      { ref: '', tag: 'button', text: 'A' },
      { ref: 's1', tag: 'button', text: 'B' },
      { ref: 'bad ref!', tag: 'button', text: 'C' },
      { ref: 's1', tag: 'button', text: 'D' },
    ],
    focusedRef: 's99',
    readyState: 'weird',
  });
  const refs = messy.elements.map(el => el.ref);
  assert.equal(new Set(refs).size, 4, 'ref 必须唯一');
  for (const ref of refs) assert.match(ref, /^[A-Za-z0-9_-]{1,24}$/);
  assert.equal(refs[1], 's1', '合法 ref 保留');
  assert.equal(refs[0], 's2', '回退编号避开已被显式占用的 s1');
  assert.equal(messy.focusedRef, null);
  assert.equal(messy.state.readyState, 'unknown');

  // 空/非法输入。
  assert.equal(buildSnapshot(null), null);
  assert.equal(buildSnapshot(undefined), null);
  assert.equal(buildSnapshot('nope'), null);
  const empty = buildSnapshot({});
  assert.equal(empty.title, '');
  assert.equal(empty.url, '');
  assert.deepEqual(empty.elements, []);
  assert.deepEqual(empty.forms, []);
  assert.equal(empty.text, '');
  assert.equal(empty.focusedRef, null);

  // 纯函数：不修改入参，返回值与入参不共享引用。
  assert.deepEqual(raw, rawCopy, 'buildSnapshot 不得修改入参 raw');
  full.elements[0].text = '被外部修改';
  assert.notEqual(raw.elements[0].text, '被外部修改', '返回快照应与入参隔离');
  assert.notEqual(full.forms, raw.forms);
  assert.notEqual(full.forms[0].fields, raw.forms[0].fields);
}

// ---------------------------------------------------------------------------
// 3. formatSummary
// ---------------------------------------------------------------------------

function testFormatSummary() {
  assert.equal(formatSummary(null), '');
  assert.equal(formatSummary(undefined), '');

  const raw = makeRaw();
  const summarySnapshot = buildSnapshot(raw, { mode: 'summary' });
  const fullSnapshot = buildSnapshot(raw, { mode: 'full' });

  const text = formatSummary(summarySnapshot);
  assert.ok(text.includes('[页面] 测试页面标题'));
  assert.ok(text.includes('[URL] https://example.com/page?q=1'));
  assert.ok(text.includes('[文本] 可见文本'));
  assert.ok(text.includes('[元素] 40个: s1 link "链接1" /p/s1'));
  assert.ok(text.includes('s2 textbox "用户名"'));
  assert.ok(text.length <= SUMMARY_MAX_CHARS, '默认摘要不超过 2400 字符');
  assert.equal(SUMMARY_MAX_CHARS, 2400);
  assert.equal(typeof text, 'string');

  // 全量快照喂给 formatSummary 同样受 2400 上限约束（A3 轻注入）。
  const fromFull = formatSummary(fullSnapshot);
  assert.ok(fromFull.length <= 2400);
  assert.ok(fromFull.includes('[页面] 测试页面标题'));
  assert.ok(fromFull.includes('[元素] 80个'));
  assert.ok(fromFull.includes('…'), '超长文本/元素轮廓应有省略标记');

  // 自定义上限：超限截断并带省略标记。
  const tight = formatSummary(fullSnapshot, { maxChars: 300 });
  assert.ok(tight.length <= 300, '自定义上限 300：' + tight.length);
  assert.ok(tight.startsWith('[页面] 测试页面标题'));
  assert.ok(tight.includes('…'));
  assert.ok(tight.includes('[文本]'));

  // 头部本身超限时整体截断并带 "(摘要已截断)" 标记。
  const longHeader = buildSnapshot({ title: '超长标题'.repeat(60), url: 'https://example.com/very/long', text: '正文', elements: [] });
  const tiny = formatSummary(longHeader, { maxChars: 80 });
  assert.ok(tiny.length <= 80);
  assert.ok(tiny.endsWith('…(摘要已截断)'), '头部超限应带最终截断标记');

  // 预算极小仍不超过上限。
  const minimal = formatSummary(fullSnapshot, { maxChars: 80 });
  assert.ok(minimal.length <= 80);

  // 无元素、无文本的快照也能生成摘要。
  const blank = buildSnapshot({ title: '', url: '', text: '', elements: [] });
  const blankText = formatSummary(blank);
  assert.ok(blankText.includes('[页面] (无标题)'));
  assert.ok(blankText.includes('[文本] (空)'));
  assert.ok(blankText.includes('[元素] 无'));

  // 无元素但有文本：文本占大部分预算。
  const textOnly = buildSnapshot({ title: 'Only', url: 'https://e.com', text: '甲'.repeat(3000), elements: [] });
  const textOnlySummary = formatSummary(textOnly);
  assert.ok(textOnlySummary.length <= 2400);
  assert.ok(textOnlySummary.includes('[文本] 甲甲甲'));
  assert.ok(textOnlySummary.includes('[元素] 无'));

  // 摘要确定性（纯字符串拼接，无随机/时间因素）。
  assert.equal(formatSummary(fullSnapshot), formatSummary(fullSnapshot));

  // 不修改入参。
  const before = deepClone(fullSnapshot);
  formatSummary(fullSnapshot, { maxChars: 500 });
  assert.deepEqual(fullSnapshot, before);
}

// ---------------------------------------------------------------------------
// 4. diffSnapshots
// ---------------------------------------------------------------------------

function testDiffSnapshots() {
  // next 缺失：明确返回 fullRefresh。
  const missing = diffSnapshots(baseSnapshot(), null);
  assert.equal(missing.fullRefresh, true);
  assert.deepEqual(missing.added, []);
  assert.deepEqual(missing.removed, []);
  assert.deepEqual(missing.changed, []);
  assert.deepEqual(missing.invalidRefs, []);

  // 无前快照：fullRefresh + 全部元素作为 added。
  const prev = baseSnapshot();
  const initial = diffSnapshots(null, prev);
  assert.equal(initial.fullRefresh, true);
  assert.equal(initial.drift, 1);
  assert.deepEqual(initial.added.map(el => el.ref), ['s1', 's2', 's3', 's4', 's5']);
  assert.deepEqual(initial.added[2], { ref: 's3', tag: 'button', text: '搜索' });
  assert.deepEqual(initial.removed, []);
  assert.deepEqual(initial.invalidRefs, []);
  assert.equal(initial.textChanged, false);

  // 完全相同：无任何变化。
  const same = diffSnapshots(prev, baseSnapshot());
  assert.deepEqual(same.added, []);
  assert.deepEqual(same.removed, []);
  assert.deepEqual(same.changed, []);
  assert.equal(same.textChanged, false);
  assert.equal(same.titleChanged, false);
  assert.equal(same.urlChanged, false);
  assert.equal(same.drift, 0);
  assert.equal(same.fullRefresh, false);
  assert.deepEqual(same.invalidRefs, []);

  // 新增一个元素。
  const addedNext = baseSnapshot({ elements: [...baseElements(), makeElement('s6', { tag: 'button', text: '提交' })], totalInteractive: 6 });
  const addedDiff = diffSnapshots(prev, addedNext);
  assert.deepEqual(addedDiff.added, [{ ref: 's6', tag: 'button', text: '提交' }]);
  assert.deepEqual(addedDiff.removed, []);
  assert.deepEqual(addedDiff.changed, []);
  assert.ok(addedDiff.drift > 0 && addedDiff.drift < 0.5, '单元素新增 drift 应低于阈值：' + addedDiff.drift);
  assert.equal(addedDiff.fullRefresh, false);
  assert.deepEqual(addedDiff.invalidRefs, []);

  // 移除一个元素：removed 与 invalidRefs 同步。
  const removedNext = baseSnapshot({ elements: baseElements().slice(0, 4), totalInteractive: 4 });
  const removedDiff = diffSnapshots(prev, removedNext);
  assert.deepEqual(removedDiff.removed, ['s5']);
  assert.deepEqual(removedDiff.invalidRefs, ['s5']);
  assert.equal(removedDiff.fullRefresh, false);
  assert.deepEqual(removedDiff.added, []);

  // 变更字段：href / value / disabled / text / visible。
  const changedEls = baseElements();
  changedEls[0] = makeElement('s1', { tag: 'a', role: 'link', text: '首页', href: 'https://example.com/home' });
  changedEls[1] = makeElement('s2', { tag: 'input', role: 'textbox', type: 'text', name: 'q', value: '海燕 Agent', disabled: true, visible: true });
  changedEls[2] = makeElement('s3', { tag: 'button', role: 'button', text: '搜索一下', type: 'submit', visible: false });
  const changedNext = baseSnapshot({ elements: changedEls, totalInteractive: 5 });
  const changedDiff = diffSnapshots(prev, changedNext);
  assert.equal(changedDiff.added.length, 0);
  assert.equal(changedDiff.removed.length, 0);
  const byRef = Object.fromEntries(changedDiff.changed.map(item => [item.ref, item.fields]));
  assert.deepEqual(byRef.s1, ['href']);
  assert.deepEqual(byRef.s2, ['value', 'disabled']);
  assert.deepEqual(byRef.s3, ['text', 'visible']);
  assert.equal(changedDiff.fullRefresh, false, '同结构字段变更不应触发全量刷新');
  assert.ok(changedDiff.drift > 0 && changedDiff.drift < 0.5, 'drift=' + changedDiff.drift);

  // checkbox checked 变化。
  const checkboxPrev = buildSnapshot({ title: 't', url: 'https://e.com', text: 'x', elements: [{ ref: 's1', tag: 'input', type: 'checkbox', checked: false, visible: true }] });
  const checkboxNext = buildSnapshot({ title: 't', url: 'https://e.com', text: 'x', elements: [{ ref: 's1', tag: 'input', type: 'checkbox', checked: true, visible: true }] });
  assert.deepEqual(diffSnapshots(checkboxPrev, checkboxNext).changed, [{ ref: 's1', fields: ['checked'] }]);

  // 文本/标题变化标记（元素未变 → drift 仍低于阈值）。
  const textNext = baseSnapshot({ text: '首页 搜索 新内容' });
  const textDiff = diffSnapshots(prev, textNext);
  assert.equal(textDiff.textChanged, true);
  assert.equal(textDiff.titleChanged, false);
  assert.equal(textDiff.urlChanged, false);
  assert.equal(textDiff.fullRefresh, false);
  assert.ok(textDiff.drift >= 0.2 && textDiff.drift < 0.5, 'drift=' + textDiff.drift);

  const titleNext = baseSnapshot({ title: '新标题' });
  const titleDiff = diffSnapshots(prev, titleNext);
  assert.equal(titleDiff.titleChanged, true);
  assert.equal(titleDiff.fullRefresh, false);

  // URL 变化：直接全量刷新，全部旧 ref 失效。
  const urlNext = baseSnapshot({ url: 'https://example.com/other' });
  const urlDiff = diffSnapshots(prev, urlNext);
  assert.equal(urlDiff.urlChanged, true);
  assert.equal(urlDiff.fullRefresh, true);
  assert.deepEqual(urlDiff.invalidRefs, ['s1', 's2', 's3', 's4', 's5']);
  assert.deepEqual(urlDiff.removed, []);

  // 大规模变更：drift 超过默认阈值 0.5 → fullRefresh，invalidRefs 为全部旧 ref。
  const overhaulNext = buildSnapshot({
    title: '搜索页',
    url: 'https://example.com/',
    text: '首页 搜索',
    elements: [makeElement('s10', { text: '新1' }), makeElement('s11', { text: '新2' }), makeElement('s12', { text: '新3' })],
    totalInteractive: 3,
  });
  const overhaul = diffSnapshots(prev, overhaulNext);
  assert.equal(overhaul.added.length, 3);
  assert.equal(overhaul.removed.length, 5);
  assert.ok(overhaul.drift > 0.5, 'drift 应超过默认阈值：' + overhaul.drift);
  assert.ok(overhaul.drift <= 1);
  assert.equal(overhaul.fullRefresh, true);
  assert.deepEqual(overhaul.invalidRefs, ['s1', 's2', 's3', 's4', 's5']);
  assert.equal(overhaul.drift, 0.65);

  // drift 阈值可参数化。
  assert.equal(diffSnapshots(prev, overhaulNext, { driftThreshold: 1 }).fullRefresh, false);
  assert.equal(diffSnapshots(prev, addedNext, { driftThreshold: 0.1 }).fullRefresh, true);
  assert.equal(diffSnapshots(prev, addedNext, { driftThreshold: 0 }).fullRefresh, true);
  assert.equal(diffSnapshots(prev, textNext, { driftThreshold: 0.15 }).fullRefresh, true);
  // drift 始终在 0..1 且保留 3 位小数。
  const driftValue = diffSnapshots(prev, addedNext).drift;
  assert.equal(driftValue, Math.round(driftValue * 1000) / 1000);
  assert.ok(driftValue >= 0 && driftValue <= 1);

  // 纯函数：入参不被修改。
  const prevSnapshot = baseSnapshot();
  const nextSnapshot = addedNext;
  const prevBefore = deepClone(prevSnapshot);
  const nextBefore = deepClone(nextSnapshot);
  diffSnapshots(prevSnapshot, nextSnapshot);
  assert.deepEqual(prevSnapshot, prevBefore);
  assert.deepEqual(nextSnapshot, nextBefore);
  assert.notEqual(addedDiff.added[0], addedNext.elements[5], 'added 项应新建对象');
}

// ---------------------------------------------------------------------------
// 5. compactDiff
// ---------------------------------------------------------------------------

function testCompactDiff() {
  assert.equal(compactDiff(null), '');
  assert.equal(compactDiff(undefined), '');

  const prev = baseSnapshot();
  const nextEls = baseElements().filter(el => el.ref !== 's3');
  nextEls[1] = makeElement('s2', { tag: 'input', role: 'textbox', type: 'text', name: 'q', value: '新值', visible: true });
  nextEls.push(makeElement('s6', { tag: 'button', role: 'button', text: '提交', type: 'submit', visible: true }));
  const next = buildSnapshot({ title: '搜索页', url: 'https://example.com/', text: '首页 搜索 更多', elements: nextEls, totalInteractive: 5 });
  const diff = diffSnapshots(prev, next, { driftThreshold: 0.9 });
  assert.equal(diff.fullRefresh, false);
  assert.equal(diff.drift, 0.59);

  const text = compactDiff(diff);
  assert.ok(text.startsWith('[变化] 增1 删1 改1 drift=0.59'), '实际：' + text.split('\n')[0]);
  assert.ok(text.includes('文本:变化'));
  assert.ok(text.includes('标题:未变'));
  assert.ok(text.includes('URL:未变'));
  assert.ok(text.includes('[新增] s6 button "提交"'));
  assert.ok(text.includes('[变更] s2[value]'));
  assert.ok(text.includes('[移除] s3'));
  assert.ok(!text.includes('[失效ref]'), '移除的 ref 不重复列为失效 ref');
  assert.ok(text.length <= DIFF_MAX_CHARS);
  assert.equal(DIFF_MAX_CHARS, 600);

  // 同一 diff 用默认阈值 0.5 判定则为全量刷新。
  const defaultThresholdDiff = diffSnapshots(prev, next);
  assert.equal(defaultThresholdDiff.fullRefresh, true);
  assert.ok(defaultThresholdDiff.drift > 0.5);

  // 全量刷新（URL 变化）：invalidRefs 列出全部旧 ref。
  const refreshDiff = diffSnapshots(prev, buildSnapshot({ title: '搜索页', url: 'https://example.com/other', text: '首页 搜索', elements: baseElements(), totalInteractive: 5 }));
  assert.equal(refreshDiff.fullRefresh, true);
  assert.equal(refreshDiff.urlChanged, true);
  assert.deepEqual(refreshDiff.invalidRefs, ['s1', 's2', 's3', 's4', 's5']);
  const refreshText = compactDiff(refreshDiff);
  assert.ok(refreshText.startsWith('[全量刷新] drift=0.90'));
  assert.ok(refreshText.includes('URL:变化'));
  assert.ok(refreshText.includes('[失效ref] s1, s2, s3, s4, s5'));
  assert.ok(!refreshText.includes('[移除]'));
  assert.ok(refreshText.length <= 600);

  // 全量刷新（元素整体移除）：移除列出的 ref 即失效 ref，不重复输出失效行。
  const removedRefresh = diffSnapshots(prev, buildSnapshot({ title: '搜索页', url: 'https://example.com/', text: '首页 搜索', elements: [], totalInteractive: 0 }));
  assert.equal(removedRefresh.fullRefresh, true);
  const removedText = compactDiff(removedRefresh);
  assert.ok(removedText.includes('[移除] s1, s2, s3, s4, s5'));
  assert.ok(!removedText.includes('[失效ref]'));

  // 超限截断：80 个新增元素的紧凑 diff 受默认 600 与自定义上限约束。
  const manyAdded = [];
  for (let i = 1; i <= 80; i += 1) manyAdded.push(makeElement('s' + (i + 10), { tag: 'button', role: 'button', text: '超长按钮文本'.repeat(10) }));
  const bigDiff = diffSnapshots(prev, buildSnapshot({ title: '搜索页', url: 'https://example.com/', text: '首页 搜索', elements: manyAdded, totalInteractive: 80 }), { driftThreshold: 1 });
  assert.equal(bigDiff.fullRefresh, false);
  assert.equal(bigDiff.added.length, 80);
  const bigText = compactDiff(bigDiff);
  assert.ok(bigText.length <= 600, '默认上限 600：' + bigText.length);
  assert.ok(bigText.startsWith('[变化] 增80 删5 改0 drift=0.65'), '实际：' + bigText.split('\n')[0]);
  assert.ok(bigText.endsWith('…'), '被截断的新增段应带省略标记');

  const tight = compactDiff(bigDiff, { maxChars: 120 });
  assert.ok(tight.length <= 120, '自定义上限 120：' + tight.length);
  assert.ok(tight.startsWith('[变化]'));

  const minimal = compactDiff(bigDiff, { maxChars: 40 });
  assert.ok(minimal.length <= 40);

  // 无变化的 diff 也输出摘要行。
  const unchanged = compactDiff(diffSnapshots(prev, baseSnapshot()));
  assert.ok(unchanged.startsWith('[变化] 增0 删0 改0 drift=0.00'));
  assert.ok(unchanged.includes('文本:未变'));

  // 不修改入参。
  const before = deepClone(diff);
  compactDiff(diff, { maxChars: 100 });
  assert.deepEqual(diff, before);
}

// ---------------------------------------------------------------------------
// 6. createSnapshotCache（LRU，容量 ≤2）
// ---------------------------------------------------------------------------

function testSnapshotCache() {
  const cache = createSnapshotCache();
  assert.equal(cache.maxTabs, 2, '默认仅缓存最近活跃的 2 个标签');
  assert.equal(cache.size(), 0);
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.has('a'), false);

  const a = { id: 'a' };
  const b = { id: 'b' };
  const c = { id: 'c' };
  cache.set('a', a);
  cache.set('b', b);
  assert.equal(cache.size(), 2);
  assert.equal(cache.has('a'), true);
  assert.equal(cache.has('b'), true);
  // 访问 a 使其成为最近使用，再写入 c 应淘汰 b。
  assert.strictEqual(cache.get('a'), a);
  cache.set('c', c);
  assert.equal(cache.size(), 2);
  assert.deepEqual(cache.keys(), ['a', 'c']);
  assert.equal(cache.has('b'), false);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.has('a'), true);
  assert.equal(cache.has('c'), true);

  // 更新既有 key：值替换并刷新为最近使用。
  const c2 = { id: 'c2' };
  cache.set('c', c2);
  assert.strictEqual(cache.get('c'), c2);
  assert.deepEqual(cache.keys(), ['a', 'c']);
  cache.set('a', a);
  assert.deepEqual(cache.keys(), ['c', 'a']);

  // 失效与清空。
  assert.equal(cache.invalidate('c'), true);
  assert.equal(cache.has('c'), false);
  assert.equal(cache.invalidate('c'), false);
  assert.equal(cache.size(), 1);
  cache.clear();
  assert.equal(cache.size(), 0);
  assert.deepEqual(cache.keys(), []);

  // 容量 1（严格/低配模式收紧）。
  const single = createSnapshotCache({ maxTabs: 1 });
  assert.equal(single.maxTabs, 1);
  single.set('x', 1);
  single.set('y', 2);
  assert.equal(single.size(), 1);
  assert.deepEqual(single.keys(), ['y']);

  // 自定义容量与非法值回退/钳制。
  const five = createSnapshotCache({ maxTabs: 5 });
  for (let i = 0; i < 6; i += 1) five.set('k' + i, i);
  assert.equal(five.size(), 5);
  assert.deepEqual(five.keys(), ['k1', 'k2', 'k3', 'k4', 'k5']);
  assert.equal(createSnapshotCache({ maxTabs: 0 }).maxTabs, 1);
  assert.equal(createSnapshotCache({ maxTabs: 999 }).maxTabs, 16);
  assert.equal(createSnapshotCache({ maxTabs: 'oops' }).maxTabs, 2);
  assert.equal(createSnapshotCache({ maxEntries: 3 }).maxTabs, 3);

  // key 归一化为字符串（webContents.id 数字与字符串等价）。
  const numeric = createSnapshotCache();
  numeric.set(7, 'seven');
  assert.equal(numeric.has('7'), true);
  assert.equal(numeric.get('7'), 'seven');
  assert.equal(numeric.get(7), 'seven');
  numeric.set(8, 'eight');
  numeric.get(7);
  numeric.set(9, 'nine');
  assert.equal(numeric.has(8), false, '最久未使用的标签被淘汰');
  assert.equal(numeric.has(7), true);
  assert.equal(numeric.has(9), true);

  // 默认进程级缓存同样为 2。
  assert.equal(snapshotCache.maxTabs, 2);
  snapshotCache.clear();
}

// ---------------------------------------------------------------------------
// 7. captureSnapshot / captureDiff / clearSnapshotRefs（fake webContents）
// ---------------------------------------------------------------------------

async function testCaptureSnapshot() {
  const raw = makeRaw();
  const wc = fakeWebContents(11, deepClone(raw));

  // 全量模式：注入代码、参数、手势标志与返回值。
  const snapshot = await captureSnapshot(wc);
  assert.ok(snapshot, '应返回规范化快照');
  assert.equal(snapshot.mode, 'full');
  assert.equal(snapshot.elements.length, 80);
  assert.equal(snapshot.text.length, 4000);
  assert.equal(snapshot.capturedAt > 0, true);
  assert.equal(wc.calls.length, 1);
  const call = wc.calls[0];
  assert.equal(call.userGesture, true);
  assert.ok(call.code.includes('requestIdleCallback'));
  assert.equal((call.code.match(/querySelectorAll/g) || []).length, 1, '注入代码只含一次 querySelectorAll');
  assert.ok(call.code.includes('new Promise'));
  const args = parseInjectedArgs(call.code);
  assert.deepEqual(args, { maxElements: 80, maxTextChars: 4000, idleTimeout: 120 });

  // 全量模式默认沉淀到默认缓存（webContents.id 为 key）。
  assert.equal(snapshotCache.has(11), true);
  assert.strictEqual(snapshotCache.get(11), snapshot);
  snapshotCache.clear();

  // 摘要模式：注入参数与规范化上限都收紧。
  const summaryWc = fakeWebContents(12, deepClone(raw));
  const summarySnapshot = await captureSnapshot(summaryWc, { mode: 'summary', cache: false });
  assert.equal(summarySnapshot.mode, 'summary');
  assert.equal(summarySnapshot.elements.length, 40);
  assert.equal(summarySnapshot.text.length, 1200);
  assert.deepEqual(parseInjectedArgs(summaryWc.calls[0].code), { maxElements: 40, maxTextChars: 1200, idleTimeout: 120 });
  assert.equal(summaryWc.calls.length, 1);

  // 元素上限在注入代码侧即被钳制到 80。
  const clampWc = fakeWebContents(13, deepClone(raw));
  await captureSnapshot(clampWc, { maxElements: 5000, maxTextChars: 999999, idleTimeout: 99999, cache: false });
  const clampArgs = parseInjectedArgs(clampWc.calls[0].code);
  assert.equal(clampArgs.maxElements, 80, '注入参数元素上限不得超过 80');
  assert.equal(clampArgs.maxTextChars, 20000);
  assert.equal(clampArgs.idleTimeout, 2000);
  // 显式 maxElements/maxTextChars 覆盖默认值但仍受硬上限。
  const smallWc = fakeWebContents(14, deepClone(raw));
  const smallSnapshot = await captureSnapshot(smallWc, { maxElements: 10, maxTextChars: 200, cache: false });
  assert.equal(smallSnapshot.elements.length, 10);
  assert.equal(smallSnapshot.text.length, 200);
  assert.deepEqual(parseInjectedArgs(smallWc.calls[0].code), { maxElements: 10, maxTextChars: 200, idleTimeout: 120 });

  // 自定义缓存 + key/tabId 规则。
  const cache = createSnapshotCache({ maxTabs: 2 });
  const tab1 = fakeWebContents(21, deepClone(raw));
  const tab2 = fakeWebContents(22, deepClone(raw));
  const tab3 = fakeWebContents(23, deepClone(raw));
  await captureSnapshot(tab1, { cache });
  await captureSnapshot(tab2, { cache });
  assert.deepEqual(cache.keys(), ['21', '22']);
  await captureSnapshot(tab1, { cache }); // 访问 21 成为最近使用
  await captureSnapshot(tab3, { cache });
  assert.deepEqual(cache.keys(), ['21', '23']);
  assert.equal(cache.has(22), false, '第三个标签的完整快照淘汰最久未使用的标签');
  // tabId / 显式 key 优先于 webContents.id（此时缓存中为 21、23）。
  const tabKeyWc = fakeWebContents(24, deepClone(raw));
  await captureSnapshot(tabKeyWc, { cache, tabId: 'tab-A' });
  assert.equal(cache.has('tab-A'), true);
  assert.equal(cache.has(24), false);
  await captureSnapshot(tabKeyWc, { cache, key: 'custom-key' });
  assert.deepEqual(cache.keys(), ['tab-A', 'custom-key']);
  assert.equal(cache.has(24), false);
  await captureSnapshot(tabKeyWc, { cache, tabId: 'tab-B' });
  assert.deepEqual(cache.keys(), ['custom-key', 'tab-B']);
  assert.equal(cache.has('tab-A'), false, '写入 tab-B 后最久未使用的 tab-A 被淘汰');
  assert.equal(cache.has('custom-key'), true);

  // 异常路径统一返回 null。
  assert.equal(await captureSnapshot(null), null);
  assert.equal(await captureSnapshot(undefined), null);
  assert.equal(await captureSnapshot({}), null, '缺少 executeJavaScript 返回 null');
  assert.equal(await captureSnapshot({ id: 1, executeJavaScript: async () => raw, isDestroyed: () => true }), null, '已销毁返回 null');
  assert.equal(await captureSnapshot(fakeWebContents(31, new Error('boom'))), null, '注入异常返回 null');
  assert.equal(await captureSnapshot(fakeWebContents(32, null)), null);
  assert.equal(await captureSnapshot(fakeWebContents(33, { error: 'snapshot failed' })), null, '脚本返回 error 时返回 null');
  assert.equal(await captureSnapshot(fakeWebContents(34, 'not-an-object')), null);

  // 纯函数：fake 返回的 raw 不被修改。
  const rawForPurity = makeRaw();
  const rawBefore = deepClone(rawForPurity);
  await captureSnapshot(fakeWebContents(35, rawForPurity), { cache: false });
  assert.deepEqual(rawForPurity, rawBefore);
}

async function testCaptureDiff() {
  const rawA = makeRaw();
  const wc = fakeWebContents(41, deepClone(rawA));
  const cache = createSnapshotCache({ maxTabs: 2 });

  // 无前快照：返回 fullRefresh 快照摘要。
  const first = await captureDiff(wc, { cache });
  assert.ok(first);
  assert.equal(first.baselineMissing, true);
  assert.equal(first.fullRefresh, true);
  assert.equal(first.diff.fullRefresh, true);
  assert.equal(first.diff.drift, 1);
  assert.equal(first.diff.added.length, 80);
  assert.ok(first.text.startsWith('[页面] 测试页面标题'), '无基线时 text 应为全量快照摘要');
  assert.equal(first.text, first.summary);
  assert.ok(first.text.length <= SUMMARY_MAX_CHARS);
  assert.equal(cache.has(41), true);
  assert.equal(cache.get(41), first.snapshot);

  // 页面小幅变化：新增按钮、用户名输入、移除链接、文本变化。
  const rawB = makeRaw();
  rawB.elements = rawB.elements.slice(0, 80);
  rawB.elements = rawB.elements.filter(el => el.ref !== 's8');
  rawB.elements[1] = { ...rawB.elements[1], value: 'alice@example.com' };
  rawB.elements.push({ ref: 's200', tag: 'button', role: 'button', text: '提交订单', type: 'button', disabled: false, visible: true });
  rawB.text = '可见文本变了吗' + rawB.text;
  rawB.textLength = rawB.text.length;
  rawB.textClipped = true;
  const wcB = fakeWebContents(41, deepClone(rawB));
  const second = await captureDiff(wcB, { cache });
  assert.ok(second);
  assert.equal(second.baselineMissing, false);
  assert.equal(second.fullRefresh, false);
  assert.equal(second.diff.fullRefresh, false);
  assert.equal(second.diff.textChanged, true);
  assert.deepEqual(second.diff.added, [{ ref: 's200', tag: 'button', text: '提交订单' }]);
  assert.deepEqual(second.diff.removed, ['s8']);
  assert.deepEqual(second.diff.invalidRefs, ['s8']);
  const changedMap = Object.fromEntries(second.diff.changed.map(item => [item.ref, item.fields]));
  assert.deepEqual(changedMap.s2, ['value']);
  assert.ok(second.text.startsWith('[变化] '), '小幅变化时 text 应为紧凑 diff：' + second.text.split('\n')[0]);
  assert.ok(second.text.includes('[新增] s200 button "提交订单"'));
  assert.ok(second.text.includes('[变更] s2[value]'));
  assert.ok(second.text.includes('[移除] s8'));
  assert.ok(second.text.length <= DIFF_MAX_CHARS);
  assert.equal(second.summary, formatSummary(second.snapshot));
  // 基线已更新为最新快照。
  assert.equal(cache.get(41), second.snapshot);

  // 无变化：紧凑 diff 显示全 0。
  const wcSame = fakeWebContents(41, deepClone(rawB));
  const third = await captureDiff(wcSame, { cache });
  assert.equal(third.baselineMissing, false);
  assert.equal(third.fullRefresh, false);
  assert.deepEqual(third.diff.added, []);
  assert.deepEqual(third.diff.removed, []);
  assert.deepEqual(third.diff.changed, []);
  assert.ok(third.text.startsWith('[变化] 增0 删0 改0 drift=0.00'));

  // 页面整体替换（URL 变化）→ fullRefresh 且 text 回到全量摘要。
  const rawC = makeRaw({ url: 'https://example.com/next', title: '下一页' });
  const wcC = fakeWebContents(41, deepClone(rawC));
  const fourth = await captureDiff(wcC, { cache });
  assert.equal(fourth.fullRefresh, true);
  assert.equal(fourth.diff.urlChanged, true);
  assert.equal(fourth.diff.titleChanged, true);
  assert.ok(fourth.text.startsWith('[页面] 下一页'));
  assert.ok(fourth.diff.invalidRefs.length > 0);
  assert.ok(fourth.text.length <= SUMMARY_MAX_CHARS);

  // 自定义阈值与字符上限透传。
  const customCache = createSnapshotCache({ maxTabs: 1 });
  await captureDiff(fakeWebContents(42, deepClone(makeRaw())), { cache: customCache });
  const rawTinyChange = makeRaw();
  rawTinyChange.text = '完全不同的文本内容' + 'x'.repeat(100);
  rawTinyChange.textLength = rawTinyChange.text.length;
  const strict = await captureDiff(fakeWebContents(42, deepClone(rawTinyChange)), { cache: customCache, driftThreshold: 0.1, diffMaxChars: 80, summaryMaxChars: 300 });
  assert.equal(strict.diff.fullRefresh, true, 'drift 0.2 > 阈值 0.1 时应触发全量刷新');
  assert.ok(strict.text.length <= 300);
  assert.equal(strict.text, strict.summary);

  // 预置基线（cache 中已有快照）也能正确 diff。
  const seeded = createSnapshotCache({ maxTabs: 2 });
  seeded.set('tab:9', buildSnapshot(deepClone(rawA)));
  const seededWc = fakeWebContents(43, deepClone(rawB));
  const seededResult = await captureDiff(seededWc, { cache: seeded, key: 'tab:9' });
  assert.equal(seededResult.baselineMissing, false);
  assert.equal(seededResult.diff.removed.includes('s8'), true);
  assert.equal(seededResult.diff.added.some(el => el.ref === '200' || el.ref === 's200'), true);

  // cache: false → 无基线，每次都是全量。
  const noCacheWc = fakeWebContents(44, deepClone(rawA));
  const noCache = await captureDiff(noCacheWc, { cache: false });
  assert.equal(noCache.baselineMissing, true);
  assert.equal(noCache.fullRefresh, true);
  assert.equal(snapshotCache.has(44), false, 'cache:false 不应写入默认缓存');

  // 使用默认缓存：同一 webContents.id 第二次调用返回 diff。
  snapshotCache.clear();
  const defaultWc = fakeWebContents(45, deepClone(rawA));
  const defaultFirst = await captureDiff(defaultWc);
  assert.equal(defaultFirst.baselineMissing, true);
  const defaultSecond = await captureDiff(defaultWc);
  assert.equal(defaultSecond.baselineMissing, false);
  snapshotCache.clear();

  // 异常路径。
  assert.equal(await captureDiff(null), null);
  assert.equal(await captureDiff({ id: 1, isDestroyed: () => true, executeJavaScript: async () => rawA }), null);
  const failingCache = createSnapshotCache();
  failingCache.set(46, buildSnapshot(deepClone(rawA)));
  assert.equal(await captureDiff(fakeWebContents(46, new Error('inject failed')), { cache: failingCache }), null);
  assert.equal(failingCache.has(46), true, '采集失败不应破坏已有基线');
}

async function testClearSnapshotRefs() {
  const wc = fakeWebContents(51, { cleared: 12 });
  const cache = createSnapshotCache();
  cache.set(51, { id: 'dummy' });
  const result = await clearSnapshotRefs(wc, { cache });
  assert.deepEqual(result, { cleared: 12 });
  assert.ok(wc.calls[0].code.includes('data-petrel-snap-ref'));
  assert.ok(wc.calls[0].code.includes('removeAttribute'));
  assert.equal(wc.calls[0].userGesture, true);
  assert.equal(cache.has(51), false, '清理 ref 时应使对应缓存失效');

  // 异常路径与返回值规范化。
  assert.equal(await clearSnapshotRefs(null), null);
  assert.equal(await clearSnapshotRefs({ id: 1, isDestroyed: () => true, executeJavaScript: async () => ({}) }), null);
  assert.equal(await clearSnapshotRefs(fakeWebContents(52, new Error('boom')), { cache: false }), null);
  assert.deepEqual(await clearSnapshotRefs(fakeWebContents(53, null), { cache: false }), { cleared: 0 });
  assert.deepEqual(await clearSnapshotRefs(fakeWebContents(54, 'weird'), { cache: false }), { cleared: 0 });
  // 默认缓存失效路径。
  snapshotCache.clear();
  snapshotCache.set(55, { id: 'x' });
  await clearSnapshotRefs(fakeWebContents(55, { cleared: 1 }));
  assert.equal(snapshotCache.has(55), false);
  snapshotCache.clear();
}

// ---------------------------------------------------------------------------
// 运行
// ---------------------------------------------------------------------------

async function main() {
  const cases = [
    ['注入脚本自包含契约', testScriptContract],
    ['buildSnapshot 规范化与上限', testBuildSnapshot],
    ['formatSummary 摘要', testFormatSummary],
    ['diffSnapshots 增量 diff', testDiffSnapshots],
    ['compactDiff 紧凑 diff', testCompactDiff],
    ['SnapshotCache LRU', testSnapshotCache],
    ['captureSnapshot (fake webContents)', testCaptureSnapshot],
    ['captureDiff (fake webContents)', testCaptureDiff],
    ['clearSnapshotRefs', testClearSnapshotRefs],
  ];
  let passed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      passed += 1;
      console.log('PASS', name);
    } catch (error) {
      console.error('FAIL', name);
      console.error(error?.stack || error);
      process.exitCode = 1;
    } finally {
      snapshotCache.clear();
    }
  }
  if (passed !== cases.length) {
    console.error(`page-snapshot tests failed: ${passed}/${cases.length}`);
    process.exitCode = 1;
    return;
  }
  console.log(`page-snapshot tests passed (${passed}/${cases.length})`);
}

main();
