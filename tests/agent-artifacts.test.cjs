'use strict';

// C2 工具结果渐进披露与外置单测：
// 1) Artifact Store：put/get/read/list/stats/clear/has、id 单调不复用、条数与字节双上限驱逐、
//    单条超 maxBytes 截断、分页读取与错误路径、不改入参；
// 2) buildPreview：JSON 结构摘要（对象/数组/嵌套深度 ≤2/键数上限 ≤12）、非 JSON head/tail、空内容、长度上限、确定性；
// 3) externalizeToolResult：≤800 token 原文直返不入库、>800 token 外置为合法紧凑 JSON、完整原文可经 store.read 取回；
// 4) get_tool_output 工具定义导出与共享工具元数据 schema 对照。

const assert = require('node:assert');
const { TOKEN_BUDGET } = require('../src/shared/agent-budget');
const { PERF_BUDGET } = require('../src/shared/agent-perf-budget');
const {
  TOOL_META,
  TOOL_NAMES,
  TOOL_GROUP_LIST,
  getToolMeta,
  isKnownTool,
} = require('../src/shared/agent-tool-meta');
const {
  ACTION_RISK_LIST,
  EGRESS_LEVEL_LIST,
} = require('../src/shared/agent-policy');
const { estimateTextTokens } = require('../src/main/agent-budget');
const {
  TOOL_RESULT_TOKEN_THRESHOLD,
  DEFAULT_ARTIFACT_MAX_ENTRIES,
  DEFAULT_ARTIFACT_MAX_BYTES,
  ARTIFACT_READ_LIMITS,
  MAX_EXTERNALIZED_TEXT_CHARS,
  createArtifactStore,
  buildPreview,
  externalizeToolResult,
  formatArtifactHint,
  GET_TOOL_OUTPUT_META,
  GET_TOOL_OUTPUT_DESCRIPTION,
  GET_TOOL_OUTPUT_PARAMETERS,
} = require('../src/main/agent-artifacts');

const EMPTY_PREVIEW = '(空结果)';

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertNoLoneSurrogate(text, label = '') {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `${label}: 索引 ${i} 处出现孤立高代理`);
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      assert.fail(`${label}: 索引 ${i} 处出现孤立低代理`);
    }
  }
}

function sumOf(values) {
  return values.reduce((sum, value) => sum + value, 0);
}

// ---------------------------------------------------------------------------
// 常量（契约联动）
// ---------------------------------------------------------------------------

function testConstants() {
  assert.strictEqual(TOOL_RESULT_TOKEN_THRESHOLD, 800);
  assert.strictEqual(TOOL_RESULT_TOKEN_THRESHOLD, TOKEN_BUDGET.segments.toolResult);
  assert.strictEqual(DEFAULT_ARTIFACT_MAX_ENTRIES, 20);
  assert.strictEqual(DEFAULT_ARTIFACT_MAX_ENTRIES, PERF_BUDGET.memory.artifactSessionMaxEntries);
  assert.strictEqual(DEFAULT_ARTIFACT_MAX_BYTES, 2 * 1024 * 1024);
  assert.strictEqual(DEFAULT_ARTIFACT_MAX_BYTES, PERF_BUDGET.memory.artifactSessionMaxBytes);
  assert.deepStrictEqual(ARTIFACT_READ_LIMITS, { min: 200, default: 8000, max: 20000 });
  assert.ok(MAX_EXTERNALIZED_TEXT_CHARS <= 1200);

  const store = createArtifactStore();
  assert.deepStrictEqual(store.stats(), {
    entries: 0,
    bytes: 0,
    maxEntries: 20,
    maxBytes: 2 * 1024 * 1024,
    evicted: 0,
  });
  assert.deepStrictEqual(store.list(), []);
  // 纯数据结构：不暴露任何定时器/监听相关接口。
  assert.deepStrictEqual(Object.keys(store).sort(), ['clear', 'get', 'has', 'list', 'put', 'read', 'stats']);
  // 非法选项回退契约默认值。
  const fallback = createArtifactStore({ maxEntries: 0, maxBytes: -5, now: 'not-a-function' });
  assert.strictEqual(fallback.stats().maxEntries, 20);
  assert.strictEqual(fallback.stats().maxBytes, 2 * 1024 * 1024);
  const summary = fallback.put({ tool: 'read_page', content: 'abc' });
  assert.strictEqual(typeof summary.createdAt, 'number');
  assert.ok(summary.createdAt > 0);
}

// ---------------------------------------------------------------------------
// Store 基础：put/get/list/has/clear/stats/id 单调不复用/不改入参
// ---------------------------------------------------------------------------

function testStoreBasics() {
  let clock = 1000;
  const store = createArtifactStore({ now: () => { clock += 10; return clock; } });

  const content = '页面正文 hello 世界 — 第一行\n第二行';
  const input = deepFreeze({
    tool: 'read_page',
    content,
    meta: deepFreeze({ toolCallId: 'call-1', note: '测试' }),
  });
  const inputSnapshot = clone(input);

  const s1 = store.put(input);
  assert.deepStrictEqual(input, inputSnapshot, 'put 不得修改入参');
  assert.strictEqual(s1.id, 'a1');
  assert.strictEqual(s1.tool, 'read_page');
  assert.strictEqual(s1.chars, content.length);
  assert.strictEqual(s1.bytes, Buffer.byteLength(content, 'utf8'));
  assert.strictEqual(s1.tokens, estimateTextTokens(content));
  assert.strictEqual(s1.truncated, false);
  assert.strictEqual(s1.originalBytes, s1.bytes);
  assert.strictEqual(s1.createdAt, 1010);
  assert.strictEqual(typeof s1.preview, 'string');
  assert.ok(s1.preview.length > 0 && s1.preview.length <= 200);
  assert.ok(s1.preview.includes('页面正文'));

  // 返回摘要为副本：篡改不影响存储。
  s1.id = 'hacked';
  s1.truncated = true;

  const full1 = store.get('a1');
  assert.deepStrictEqual(Object.keys(full1).sort(), [
    'bytes', 'chars', 'content', 'createdAt', 'id', 'meta', 'originalBytes', 'preview', 'tokens', 'tool', 'truncated',
  ]);
  assert.strictEqual(full1.id, 'a1');
  assert.strictEqual(full1.tool, 'read_page');
  assert.strictEqual(full1.content, content);
  assert.strictEqual(full1.truncated, false);
  assert.strictEqual(full1.meta.toolCallId, 'call-1');
  assert.strictEqual(full1.meta.note, '测试');
  assert.notStrictEqual(full1.meta, input.meta, 'meta 应为副本');
  full1.meta.toolCallId = 'mutated';
  assert.strictEqual(store.get('a1').meta.toolCallId, 'call-1', '篡改返回 meta 不应影响存储');

  assert.strictEqual(store.has('a1'), true);
  assert.strictEqual(store.has('a2'), false);
  assert.strictEqual(store.has(''), false);
  assert.strictEqual(store.has(null), false);
  assert.strictEqual(store.has(123), false);
  assert.strictEqual(store.has(undefined), false);
  assert.strictEqual(store.get('a2'), null);
  assert.strictEqual(store.get(null), null);
  assert.strictEqual(store.get(123), null);
  assert.strictEqual(store.get(''), null);

  const second = 'x'.repeat(500);
  const s2 = store.put({ tool: 'search_history', content: second });
  assert.strictEqual(s2.id, 'a2');
  assert.strictEqual(s2.createdAt, 1020);
  assert.strictEqual(s2.bytes, 500);
  assert.strictEqual(s2.tokens, estimateTextTokens(second));
  assert.strictEqual(store.get('a2').meta, null);

  const listed = store.list();
  assert.strictEqual(listed.length, 2);
  assert.deepStrictEqual(listed.map(item => item.id), ['a1', 'a2']);
  assert.deepStrictEqual(Object.keys(listed[0]).sort(), [
    'bytes', 'chars', 'createdAt', 'id', 'preview', 'tokens', 'tool',
  ]);
  assert.strictEqual(listed[0].tool, 'read_page');
  assert.strictEqual(listed[0].chars, content.length);
  assert.strictEqual(listed[0].bytes, Buffer.byteLength(content, 'utf8'));
  assert.strictEqual(listed[0].tokens, s1.tokens);
  assert.strictEqual(listed[0].createdAt, 1010);
  assert.strictEqual(listed[1].chars, 500);

  const stats = store.stats();
  assert.strictEqual(stats.entries, 2);
  assert.strictEqual(stats.bytes, s1.bytes + 500);
  assert.strictEqual(stats.maxEntries, 20);
  assert.strictEqual(stats.maxBytes, 2 * 1024 * 1024);
  assert.strictEqual(stats.evicted, 0);

  // clear：清空内容，但 id 计数不复用。
  store.clear();
  assert.deepStrictEqual(store.stats(), {
    entries: 0,
    bytes: 0,
    maxEntries: 20,
    maxBytes: 2 * 1024 * 1024,
    evicted: 0,
  });
  assert.deepStrictEqual(store.list(), []);
  assert.strictEqual(store.has('a1'), false);
  assert.strictEqual(store.get('a1'), null);

  const s3 = store.put({ tool: 'wait', content: '' });
  assert.strictEqual(s3.id, 'a3', 'clear 后 id 仍单调递增不复用');
  assert.strictEqual(s3.chars, 0);
  assert.strictEqual(s3.bytes, 0);
  assert.strictEqual(s3.tokens, 0);
  assert.strictEqual(s3.truncated, false);
  assert.strictEqual(s3.preview, EMPTY_PREVIEW);

  // 超长内容：摘要 preview ≤ 200 且带省略号。
  const longSummary = store.put({ tool: 'get_response_body', content: '长内容'.repeat(1000) });
  assert.strictEqual(longSummary.id, 'a4');
  assert.ok(longSummary.preview.length <= 200);
  assert.ok(longSummary.preview.endsWith('…'));
  assert.ok(longSummary.tokens > 0);
}

// ---------------------------------------------------------------------------
// 驱逐：maxEntries 最旧优先
// ---------------------------------------------------------------------------

function testEvictionByEntries() {
  const store = createArtifactStore({ maxEntries: 3 });
  for (let i = 1; i <= 5; i++) {
    const summary = store.put({ tool: 'read_page', content: '内容-' + i });
    assert.strictEqual(summary.id, 'a' + i);
  }
  const listed = store.list();
  assert.deepStrictEqual(listed.map(item => item.id), ['a3', 'a4', 'a5']);
  assert.strictEqual(store.has('a1'), false);
  assert.strictEqual(store.has('a2'), false);
  assert.strictEqual(store.get('a1'), null);
  const stats = store.stats();
  assert.strictEqual(stats.entries, 3);
  assert.strictEqual(stats.evicted, 2);
  assert.strictEqual(stats.bytes, sumOf(listed.map(item => item.bytes)));
  const readEvicted = store.read('a1');
  assert.ok(typeof readEvicted.error === 'string' && readEvicted.error.includes('a1'));
  assert.strictEqual(store.read('a3').error, undefined);

  // 淘汰后新写入继续递增 id 并淘汰最旧。
  const s6 = store.put({ tool: 'read_page', content: '内容-6' });
  assert.strictEqual(s6.id, 'a6');
  assert.deepStrictEqual(store.list().map(item => item.id), ['a4', 'a5', 'a6']);
  assert.strictEqual(store.stats().evicted, 3);
}

// ---------------------------------------------------------------------------
// 驱逐：maxBytes 最旧优先
// ---------------------------------------------------------------------------

function testEvictionByBytes() {
  const store = createArtifactStore({ maxEntries: 20, maxBytes: 1000 });
  // 每条 300 字节（ASCII）。
  for (let i = 1; i <= 4; i++) {
    const content = String(i).repeat(300);
    const summary = store.put({ tool: 'get_response_body', content });
    assert.strictEqual(summary.id, 'a' + i);
    assert.strictEqual(summary.bytes, 300);
    assert.strictEqual(summary.truncated, false);
    const stats = store.stats();
    assert.ok(stats.bytes <= 1000, `总字节 ${stats.bytes} 应 ≤ maxBytes`);
    assert.strictEqual(stats.bytes, sumOf(store.list().map(item => item.bytes)));
  }
  assert.deepStrictEqual(store.list().map(item => item.id), ['a2', 'a3', 'a4']);
  assert.strictEqual(store.stats().entries, 3);
  assert.strictEqual(store.stats().bytes, 900);
  assert.strictEqual(store.stats().evicted, 1);
  assert.strictEqual(store.has('a1'), false);

  // 第 5 条仍然保持 ≤ 1000 字节、3 条。
  const s5 = store.put({ tool: 'get_response_body', content: '5'.repeat(300) });
  assert.strictEqual(s5.id, 'a5');
  assert.deepStrictEqual(store.list().map(item => item.id), ['a3', 'a4', 'a5']);
  assert.strictEqual(store.stats().bytes, 900);
  assert.strictEqual(store.stats().evicted, 2);

  // 多字节：中文每条 3 字节/字，构造 4 条 × 300 字节（100 个汉字）。
  const cjkStore = createArtifactStore({ maxBytes: 700 });
  for (let i = 1; i <= 4; i++) {
    const content = String(i).repeat(100) + '汉'.repeat(66) + String(i).repeat(2);
    const summary = cjkStore.put({ tool: 'read_page', content });
    assert.strictEqual(summary.id, 'a' + i);
    const stats = cjkStore.stats();
    assert.ok(stats.bytes <= 700, `总字节 ${stats.bytes} 应 ≤ 700`);
    assert.ok(stats.bytes === sumOf(cjkStore.list().map(item => item.bytes)));
  }
  assert.ok(cjkStore.stats().evicted >= 2);
  assert.ok(cjkStore.list().length <= 3);
  assert.strictEqual(cjkStore.has('a4'), true);

  // 单条恰好等于 maxBytes：不截断，仍可存入（驱逐其它条目）。
  const tight = createArtifactStore({ maxBytes: 500 });
  const exact = tight.put({ tool: 'read_page', content: 'x'.repeat(500) });
  assert.strictEqual(exact.truncated, false);
  assert.strictEqual(exact.bytes, 500);
  assert.strictEqual(tight.stats().entries, 1);
  assert.strictEqual(tight.stats().bytes, 500);
  const one = tight.put({ tool: 'wait', content: 'y' });
  assert.strictEqual(one.id, 'a2');
  assert.strictEqual(tight.has('a1'), false);
  assert.strictEqual(tight.stats().entries, 1);
  assert.strictEqual(tight.stats().bytes, 1);
  assert.strictEqual(tight.stats().evicted, 1);
}

// ---------------------------------------------------------------------------
// 单条超 maxBytes：截断 + truncated + originalBytes
// ---------------------------------------------------------------------------

function testSingleItemTruncation() {
  const store = createArtifactStore({ maxBytes: 100 });
  const raw = '汉'.repeat(200); // 600 字节
  const summary = store.put({ tool: 'read_page', content: raw });
  assert.strictEqual(summary.id, 'a1');
  assert.strictEqual(summary.truncated, true);
  assert.strictEqual(summary.originalBytes, 600);
  assert.ok(summary.bytes <= 100);
  assert.strictEqual(summary.bytes, 99);
  assert.strictEqual(summary.chars, 33);

  const full = store.get('a1');
  assert.strictEqual(full.truncated, true);
  assert.strictEqual(full.originalBytes, 600);
  assert.strictEqual(full.content, raw.slice(0, 33));
  assert.strictEqual(Buffer.byteLength(full.content, 'utf8'), 99);
  assert.ok(raw.startsWith(full.content));
  assert.strictEqual(full.chars, full.content.length);
  assert.strictEqual(full.tokens, estimateTextTokens(full.content));
  assert.ok(summary.tokens === estimateTextTokens(full.content), 'summary.tokens 应与截断后存储内容一致');
  assertNoLoneSurrogate(full.content, '截断内容');
  assert.ok(!full.content.includes('\uFFFD'));
  // 已到达最大前缀：再多 1 个字符就超过 maxBytes。
  assert.ok(Buffer.byteLength(raw.slice(0, full.chars + 1), 'utf8') > 100);
  assert.strictEqual(store.stats().bytes, full.bytes);
  assert.strictEqual(store.stats().entries, 1);
  assert.strictEqual(store.stats().evicted, 0);

  // 混合 ASCII + 中文：精确贴边（1 + 3×3 = 10 字节）。
  const mixedStore = createArtifactStore({ maxBytes: 10 });
  const mixed = mixedStore.put({ tool: 'read_page', content: 'a' + '汉'.repeat(100) });
  assert.strictEqual(mixed.truncated, true);
  assert.strictEqual(mixed.bytes, 10);
  assert.strictEqual(mixed.chars, 4);
  assert.strictEqual(mixedStore.get(mixed.id).content, 'a汉汉汉');
  assert.strictEqual(mixed.originalBytes, 301);

  // 代理对（emoji，4 字节/2 码元）：不拆代理对。
  const emojiStore = createArtifactStore({ maxBytes: 8 });
  const emojiRaw = '😀'.repeat(10); // 40 字节 / 20 码元
  const emojiSummary = emojiStore.put({ tool: 'read_page', content: emojiRaw });
  assert.strictEqual(emojiSummary.truncated, true);
  assert.strictEqual(emojiSummary.originalBytes, 40);
  assert.strictEqual(emojiSummary.bytes, 8);
  assert.strictEqual(emojiSummary.chars, 4);
  const emojiContent = emojiStore.get(emojiSummary.id).content;
  assert.strictEqual(emojiContent, '😀😀');
  assertNoLoneSurrogate(emojiContent, 'emoji 截断');
  assert.strictEqual(Buffer.byteLength(emojiContent, 'utf8'), 8);

  const oddStore = createArtifactStore({ maxBytes: 7 });
  const odd = oddStore.put({ tool: 'read_page', content: emojiRaw });
  assert.strictEqual(odd.bytes, 4);
  assert.strictEqual(oddStore.get(odd.id).content, '😀');
  assertNoLoneSurrogate(oddStore.get(odd.id).content, 'emoji 截断 7 字节');
}

// ---------------------------------------------------------------------------
// read：分页、clamp、错误路径、代理对边界
// ---------------------------------------------------------------------------

function testRead() {
  const store = createArtifactStore();
  const raw = '0123456789'.repeat(2500); // 25000 字符
  const putSummary = store.put({ tool: 'get_response_body', content: raw });
  const id = putSummary.id;
  assert.strictEqual(id, 'a1');

  const r1 = store.read(id);
  assert.deepStrictEqual(Object.keys(r1).sort(), ['content', 'id', 'nextOffset', 'offset', 'tool', 'totalChars', 'truncated']);
  assert.strictEqual(r1.id, 'a1');
  assert.strictEqual(r1.tool, 'get_response_body');
  assert.strictEqual(r1.totalChars, 25000);
  assert.strictEqual(r1.offset, 0);
  assert.strictEqual(r1.content, raw.slice(0, 8000));
  assert.strictEqual(r1.truncated, true);
  assert.strictEqual(r1.nextOffset, 8000);

  const r2 = store.read(id, { offset: r1.nextOffset });
  assert.strictEqual(r2.offset, 8000);
  assert.strictEqual(r2.content, raw.slice(8000, 16000));
  assert.strictEqual(r2.truncated, true);
  assert.strictEqual(r2.nextOffset, 16000);

  const r3 = store.read(id, { offset: r2.nextOffset, maxLength: 8000 });
  assert.strictEqual(r3.content, raw.slice(16000, 24000));
  assert.strictEqual(r3.truncated, true);
  assert.strictEqual(r3.nextOffset, 24000);

  const r4 = store.read(id, { offset: r3.nextOffset });
  assert.strictEqual(r4.offset, 24000);
  assert.strictEqual(r4.content, raw.slice(24000, 25000));
  assert.strictEqual(r4.content.length, 1000);
  assert.strictEqual(r4.truncated, false);
  assert.strictEqual(r4.nextOffset, null);
  assert.strictEqual(r1.content + r2.content + r3.content + r4.content, raw, '分段拼接应还原完整原文');

  // maxLength clamp：下限 200。
  const low = store.read(id, { maxLength: 1 });
  assert.strictEqual(low.content.length, 200);
  assert.strictEqual(low.content, raw.slice(0, 200));
  assert.strictEqual(low.nextOffset, 200);
  assert.strictEqual(store.read(id, { maxLength: 0 }).content.length, 200);
  assert.strictEqual(store.read(id, { maxLength: -50 }).content.length, 200);

  // maxLength clamp：上限 20000。
  const high = store.read(id, { maxLength: 999999 });
  assert.strictEqual(high.content.length, 20000);
  assert.strictEqual(high.content, raw.slice(0, 20000));
  assert.strictEqual(high.truncated, true);
  assert.strictEqual(high.nextOffset, 20000);

  // 小数 maxLength 向下取整；非法 maxLength 回退默认 8000。
  const fractional = store.read(id, { offset: 5000, maxLength: 1234.9 });
  assert.strictEqual(fractional.content.length, 1234);
  assert.strictEqual(fractional.content, raw.slice(5000, 6234));
  assert.strictEqual(fractional.nextOffset, 6234);
  assert.strictEqual(store.read(id, { maxLength: 'abc' }).content.length, 8000);
  assert.strictEqual(store.read(id, { maxLength: null }).content.length, 8000);
  assert.strictEqual(store.read(id, { maxLength: NaN }).content.length, 8000);
  assert.strictEqual(store.read(id, { offset: null }).offset, 0);

  // 尾段：只剩 1 个字符。
  const tail = store.read(id, { offset: 24999 });
  assert.strictEqual(tail.content, '9');
  assert.strictEqual(tail.truncated, false);
  assert.strictEqual(tail.nextOffset, null);

  // --- 错误路径 ---
  function assertReadError(result, includes, label) {
    assert.ok(result && typeof result === 'object', label + ': 应返回对象');
    assert.deepStrictEqual(Object.keys(result), ['error'], label + ': 错误对象只含 error 字段');
    assert.strictEqual(typeof result.error, 'string');
    assert.ok(result.error.length > 0, label + ': error 文案非空');
    if (includes !== undefined) {
      assert.ok(result.error.includes(includes), label + ': error 文案应包含 ' + includes + '，实际：' + result.error);
    }
  }
  assertReadError(store.read('a999'), 'a999', '不存在的 id');
  assertReadError(store.read(''), 'artifact', '空 id');
  assertReadError(store.read('a1x'), 'a1x', '非法 id');
  assertReadError(store.read(undefined), 'artifact', 'undefined id');
  assertReadError(store.read(null), 'artifact', 'null id');
  assertReadError(store.read(123), 'artifact', '数字 id');
  assertReadError(store.read(id, { offset: -1 }), 'offset', '负 offset');
  assertReadError(store.read(id, { offset: -0.5 }), 'offset', '负小数 offset');
  assertReadError(store.read(id, { offset: 1.5 }), 'offset', '非整数 offset');
  assertReadError(store.read(id, { offset: '10' }), 'offset', '字符串 offset');
  assertReadError(store.read(id, { offset: NaN }), 'offset', 'NaN offset');
  assertReadError(store.read(id, { offset: Infinity }), 'offset', 'Infinity offset');
  assertReadError(store.read(id, { offset: 25000 }), '越界', 'offset 等于 totalChars');
  assertReadError(store.read(id, { offset: 25001 }), '越界', 'offset 超过 totalChars');
  assertReadError(store.read(id, { offset: 999999 }), '越界', 'offset 远超 totalChars');

  // 空 artifact：offset 0 返回空内容，offset > 0 越界。
  const emptySummary = store.put({ tool: 'wait', content: '' });
  const emptyRead = store.read(emptySummary.id);
  assert.deepStrictEqual(emptyRead, {
    id: emptySummary.id,
    tool: 'wait',
    totalChars: 0,
    offset: 0,
    content: '',
    truncated: false,
    nextOffset: null,
  });
  assert.strictEqual(store.read(emptySummary.id, { offset: 0, maxLength: 500 }).content, '');
  assertReadError(store.read(emptySummary.id, { offset: 1 }), '越界', '空内容 offset=1');

  // 单页全部取回：truncated=false、nextOffset=null。
  const smallContent = '小内容'.repeat(150); // 450 字符
  const smallSummary = store.put({ tool: 'read_page', content: smallContent });
  const whole = store.read(smallSummary.id);
  assert.strictEqual(whole.content, smallContent);
  assert.strictEqual(whole.totalChars, 450);
  assert.strictEqual(whole.truncated, false);
  assert.strictEqual(whole.nextOffset, null);

  // 读取不修改存储内容。
  assert.strictEqual(store.get(id).content, raw);

  // --- 代理对边界：分页不得切在代理对中间 ---
  const surrogateStore = createArtifactStore();
  const surrogateRaw = 'a'.repeat(199) + '😀' + 'b'.repeat(500); // 701 码元
  const surrogateSummary = surrogateStore.put({ tool: 'read_page', content: surrogateRaw });
  const first = surrogateStore.read(surrogateSummary.id, { maxLength: 200 });
  assert.strictEqual(first.content, 'a'.repeat(199), '末位高代理应回退，不拆代理对');
  assert.strictEqual(first.truncated, true);
  assert.strictEqual(first.nextOffset, 199);
  assertNoLoneSurrogate(first.content, 'read 第一页');
  const second = surrogateStore.read(surrogateSummary.id, { offset: first.nextOffset, maxLength: 200 });
  assert.ok(second.content.startsWith('😀'), '下一页应从代理对起点开始');
  assert.strictEqual(second.offset, 199);
  assert.strictEqual(second.nextOffset, 399);
  assertNoLoneSurrogate(second.content, 'read 第二页');
  let offset = second.nextOffset;
  let rebuilt = first.content + second.content;
  while (offset !== null) {
    const page = surrogateStore.read(surrogateSummary.id, { offset, maxLength: 200 });
    assert.strictEqual(page.error, undefined);
    assertNoLoneSurrogate(page.content, 'read 续页');
    rebuilt += page.content;
    offset = page.nextOffset;
  }
  assert.strictEqual(rebuilt, surrogateRaw, '代理对内容分段拼接应还原原文');
}

// ---------------------------------------------------------------------------
// buildPreview
// ---------------------------------------------------------------------------

function testPreviewJsonObject() {
  const elements = Array.from({ length: 80 }, (_, i) => ({ ref: 'e' + i, tag: 'button', text: '提交按钮' + i }));
  const jsonObj = JSON.stringify({
    title: '海燕测试页面标题示例',
    elements,
    meta: { author: 'alice', tags: ['a', 'b', 'c'], stats: { views: 10 } },
    ok: true,
    none: null,
    rawTail: 'y'.repeat(1000) + 'ZZZ_TAIL_MARKER',
  });
  const preview = buildPreview(jsonObj);
  assert.strictEqual(typeof preview, 'string');
  assert.ok(preview.length <= 700, `预览长度 ${preview.length} 应 ≤ 700`);
  assert.ok(preview.length <= 700);
  assert.ok(preview.startsWith('对象('), '应为结构摘要开头：' + preview.slice(0, 40));
  assert.ok(preview.includes('title: string(10)'), '应含字符串字段及长度');
  assert.ok(preview.includes('elements: array(80)'), '应含数组长度');
  assert.ok(preview.includes('elements[0].ref: string(2)'), '应含数组首元素字段摘要');
  assert.ok(preview.includes('meta: object(3 键)'));
  assert.ok(preview.includes('meta.author: string(5)'), '应含嵌套对象字段（深度 2）');
  assert.ok(preview.includes('meta.tags: array(3)'));
  assert.ok(preview.includes('ok: boolean'));
  assert.ok(preview.includes('none: null'));
  assert.ok(preview.includes('rawTail: string(1015)'));
  assert.ok(preview.includes(' | 原文: '), '应含原文 head 节选');
  assert.ok(preview.includes('原文: {"title":"海燕测试页面标题示例"'));
  assert.ok(!preview.includes('ZZZ_TAIL_MARKER'), '不应把长内容尾部塞入预览');
  assert.ok(!preview.includes('e79'), '不应把大数组后续元素塞入预览');
  assert.ok(preview.length < jsonObj.length, '预览应显著短于原文');
  assert.strictEqual(JSON.stringify(preview), JSON.stringify(buildPreview(jsonObj)), '确定性');

  // 原文本身很短：摘要 + 完整原文（不超上限）。
  const tiny = JSON.stringify({ a: 1, b: 'x' });
  const tinyPreview = buildPreview(tiny);
  assert.ok(tinyPreview.startsWith('对象(2 键)'));
  assert.ok(tinyPreview.endsWith('原文: ' + tiny));
  assert.ok(tinyPreview.length <= 700);
  const tinyParts = tinyPreview.split(' | 原文: ');
  assert.strictEqual(tinyParts.length, 2);
  assert.deepStrictEqual(tinyParts, ['对象(2 键) a: number | b: string(1)', tiny]);
}

function testPreviewJsonArray() {
  const arr = JSON.stringify(Array.from({ length: 50 }, (_, i) => ({
    name: 'item' + i,
    value: i,
    nested: { x: 1 },
  })));
  const preview = buildPreview(arr);
  assert.ok(preview.length <= 700);
  assert.ok(preview.startsWith('数组(50 项)'));
  assert.ok(preview.includes('[0].name: string(5)'));
  assert.ok(preview.includes('[0].value: number'));
  assert.ok(preview.includes('[0].nested: object(1 键)'));
  assert.ok(!preview.includes('item49'), '不应展开数组尾部元素');
  const summary = preview.split(' | 原文: ')[0];
  assert.ok(!summary.includes('item1'), '摘要不应包含数组元素值');

  // 原始值数组。
  const primitives = buildPreview('[1,2,3,4,5]');
  assert.ok(primitives.startsWith('数组(5 项)'));
  assert.ok(primitives.includes('[0]: number'));
  assert.ok(primitives.includes('原文: [1,2,3,4,5]'));

  // 空数组 / 空对象。
  const emptyArr = buildPreview('[]');
  assert.ok(emptyArr.startsWith('数组(0 项)'));
  assert.ok(emptyArr.includes('原文: []'));
  const emptyObj = buildPreview('{}');
  assert.ok(emptyObj.startsWith('对象(0 键)'));
  assert.ok(emptyObj.includes('原文: {}'));

  // 字符串数组不展开元素值。
  const strings = buildPreview(JSON.stringify(Array.from({ length: 200 }, (_, i) => 'https://example.com/' + i)));
  assert.ok(strings.startsWith('数组(200 项)'));
  assert.ok(strings.includes('[0]: string('));
  assert.ok(strings.length <= 700);
}

function testPreviewJsonLimits() {
  // 嵌套深度 ≤ 2：a.b 可见，a.b.c 及更深不可见。
  const deep = JSON.stringify({ a: { b: { c: { d: { e: 'deep-secret' } } } } });
  const preview = buildPreview(deep);
  const summary = preview.split(' | 原文: ')[0];
  assert.ok(summary.includes('a: object(1 键)'));
  assert.ok(summary.includes('a.b: object(1 键)'));
  assert.ok(!summary.includes('a.b.c'), '摘要深度应 ≤ 2');
  assert.ok(!summary.includes('deep-secret'));
  assert.ok(preview.length <= 700);

  // 顶层键最多 12 个（额外键只提示数量，不展开）。
  const many = {};
  for (let i = 0; i < 20; i++) many['k' + i] = i;
  const manyJson = JSON.stringify(many);
  const manyPreview = buildPreview(manyJson);
  const manySummary = manyPreview.split(' | 原文: ')[0];
  assert.ok(manySummary.startsWith('对象(20 键)'));
  assert.ok(manySummary.includes('k0: number'));
  assert.ok(manySummary.includes('k11: number'));
  assert.ok(!manySummary.includes('k12:'), '顶层键只应列前 12 个');
  assert.ok(!manySummary.includes('k19'));
  assert.ok(manySummary.includes('另有8键'));
  assert.ok(manyPreview.length <= 700);

  // 只有 1 个顶层键、嵌套很多子键：嵌套字段受预算限制（每容器 ≤3 个、总 ≤6 个）。
  const wideNested = JSON.stringify({ one: { a: 1, b: 2, c: 3, d: 4, e: 5 }, two: { a: 1, b: 2, c: 3 }, three: { a: 1, b: 2, c: 3 } });
  const widePreview = buildPreview(wideNested);
  const wideSummary = widePreview.split(' | 原文: ')[0];
  assert.ok(wideSummary.includes('one.a: number'));
  assert.ok(wideSummary.includes('one.c: number'));
  assert.ok(!wideSummary.includes('one.d'), '每个容器最多展开 3 个子键');
  assert.ok(!wideSummary.includes('three.a'), '嵌套字段总数应受预算限制');

  // 超长键名：被压缩截断，不撑爆预览。
  const longKey = 'k'.repeat(500);
  const longKeyPreview = buildPreview(JSON.stringify({ [longKey]: 1, other: 'x' }));
  assert.ok(longKeyPreview.length <= 700);
  assert.ok(longKeyPreview.includes('other: string(1)'));

  // 含空白的键：压缩空白展示。
  const spaced = buildPreview(JSON.stringify({ 'user name': 'alice' }));
  assert.ok(spaced.includes('user name: string(5)'));

  // 非法 JSON（以 { 开头但不是 JSON）：按普通文本处理。
  const invalid = '{not valid json: 1, 2, 3';
  assert.strictEqual(buildPreview(invalid), invalid);
  assert.ok(!buildPreview(invalid).includes('原文: '));

  // JSON 原始标量：按普通文本处理。
  assert.strictEqual(buildPreview('12345'), '12345');
  assert.strictEqual(buildPreview('"hello"'), '"hello"');
  assert.strictEqual(buildPreview('true'), 'true');
  assert.strictEqual(buildPreview('null'), 'null');

  // 数组元素为 null 的根数组。
  const nullItem = buildPreview('[null, {"a": 1}]');
  assert.ok(nullItem.startsWith('数组(2 项) [0]: null'));
}

function testPreviewTextAndEmpty() {
  const longText = ('第一段内容 ' + 'abcdefghij'.repeat(20) + '\n\t  ').repeat(20) + '结尾标记END';
  const collapsed = longText.replace(/\s+/g, ' ').trim();
  assert.ok(collapsed.length > 700);
  const preview = buildPreview(longText);
  assert.ok(preview.length <= 700);
  assert.strictEqual(preview.length, 601);
  assert.ok(preview.includes('…'));
  assert.ok(preview.startsWith('第一段内容'));
  assert.ok(preview.endsWith('结尾标记END'));
  assert.strictEqual(preview, collapsed.slice(0, 400) + '…' + collapsed.slice(-200), '默认 head=400 / tail=200');
  assert.ok(!preview.includes('\n'));
  assert.ok(!preview.includes('\t'));
  assert.ok(!preview.includes('  '), '连续空白应被压缩');

  // 自定义 headChars / tailChars / maxChars。
  const custom = buildPreview(longText, { headChars: 50, tailChars: 30, maxChars: 100 });
  assert.strictEqual(custom.length, 81);
  assert.strictEqual(custom, collapsed.slice(0, 50) + '…' + collapsed.slice(-30));
  assert.ok(custom.length <= 100);

  // head+tail 超过 maxChars 时按比例压缩，总长精确卡在上限内。
  const tight = buildPreview(longText, { headChars: 400, tailChars: 200, maxChars: 100 });
  assert.strictEqual(tight.length, 100);
  assert.ok(tight.includes('…'));
  const tightHead = tight.split('…')[0];
  const tightTail = tight.slice(tight.indexOf('…') + 1);
  assert.strictEqual(tightHead + '…' + tightTail, tight);
  assert.ok(collapsed.startsWith(tightHead));
  assert.ok(collapsed.endsWith(tightTail));
  assert.ok(tightTail.length > 0);

  // headChars = 0 只保留 tail。
  const tailOnly = buildPreview(longText, { headChars: 0, tailChars: 100, maxChars: 100 });
  assert.strictEqual(tailOnly.length, 100);
  assert.ok(tailOnly.startsWith('…'));
  assert.ok(collapsed.endsWith(tailOnly.slice(1)));

  // 短文本：仅压缩空白，不截断、不加省略号。
  assert.strictEqual(buildPreview('  hello \n\t world  '), 'hello world');
  assert.strictEqual(buildPreview('短文本，直接返回。'), '短文本，直接返回。');

  // 恰好等于 maxChars 的文本：完整返回。
  const exact = 'x'.repeat(100);
  assert.strictEqual(buildPreview(exact, { maxChars: 100 }), exact);
  assert.strictEqual(buildPreview(exact + 'y', { maxChars: 100 }).length, 100);

  // 空内容与纯空白。
  assert.strictEqual(buildPreview(''), EMPTY_PREVIEW);
  assert.strictEqual(buildPreview('   \n\t \r\n  '), EMPTY_PREVIEW);
  assert.strictEqual(buildPreview(null), EMPTY_PREVIEW);
  assert.strictEqual(buildPreview(undefined), EMPTY_PREVIEW);
  assert.ok(buildPreview('', { maxChars: 3 }).length <= 3);
  assert.strictEqual(buildPreview('', { maxChars: 3 }), '(空结');
  assert.strictEqual(buildPreview('  '), EMPTY_PREVIEW);

  // maxChars 很小时：JSON 与文本都不超过上限。
  const jsonObj = JSON.stringify({ title: 'x'.repeat(100), items: Array.from({ length: 30 }, (_, i) => ({ id: i })) });
  for (const maxChars of [1, 5, 20, 30, 80, 150]) {
    const p = buildPreview(jsonObj, { maxChars });
    assert.ok(p.length <= maxChars, `JSON 预览 maxChars=${maxChars} 实际 ${p.length}`);
    assert.ok(p.length > 0);
  }
  for (const maxChars of [1, 2, 5, 20, 80]) {
    const p = buildPreview(longText, { maxChars });
    assert.ok(p.length <= maxChars, `文本预览 maxChars=${maxChars} 实际 ${p.length}`);
    assert.ok(p.length > 0);
  }
  // maxChars 很小时只返回结构摘要（不强行拼接原文）。
  const tinyBudget = buildPreview(jsonObj, { maxChars: 80 });
  assert.ok(tinyBudget.length <= 80);
  assert.ok(!tinyBudget.includes('原文: '));

  // 无参数对非对象 options 容错。
  assert.strictEqual(buildPreview('abc', null), 'abc');
  assert.strictEqual(buildPreview('abc', 'bad'), 'abc');

  // 代理对不拆分。
  const emojiText = '😀'.repeat(300); // 300 emoji / 600 码元
  const emojiPreview = buildPreview(emojiText, { maxChars: 51, headChars: 30, tailChars: 20 });
  assert.ok(emojiPreview.length <= 51);
  assertNoLoneSurrogate(emojiPreview, 'emoji 文本预览');
  const bigEmoji = '😀'.repeat(2000);
  const bigEmojiPreview = buildPreview(bigEmoji);
  assert.ok(bigEmojiPreview.length <= 700);
  assertNoLoneSurrogate(bigEmojiPreview, '长 emoji 预览');

  // 超长文本预览长度恒 ≤ 700：head 400 + '…' + tail 200（尾部保留最后 200 字符）。
  const giant = 'A'.repeat(50000) + 'TAIL_MARKER';
  const giantPreview = buildPreview(giant);
  assert.strictEqual(giantPreview.length, 601);
  assert.ok(giantPreview.startsWith('A'.repeat(400) + '…'));
  assert.ok(giantPreview.endsWith('TAIL_MARKER'));
  assert.ok(giantPreview.endsWith('A'.repeat(200 - 'TAIL_MARKER'.length) + 'TAIL_MARKER'));
}

function testPreviewDeterminismAndPurity() {
  const jsonObj = JSON.stringify({
    title: '标题',
    items: Array.from({ length: 40 }, (_, i) => ({ id: i, name: 'n' + i })),
  });
  const text = '正文内容 '.repeat(500);
  const frozenOpts = deepFreeze({ maxChars: 350, headChars: 120, tailChars: 80 });
  const optsSnapshot = clone(frozenOpts);

  const a = buildPreview(jsonObj, frozenOpts);
  const b = buildPreview(jsonObj, frozenOpts);
  const c = buildPreview(text, frozenOpts);
  const d = buildPreview(text, frozenOpts);
  assert.strictEqual(a, b);
  assert.strictEqual(c, d);
  assert.ok(a.length <= 350);
  assert.ok(c.length <= 350);
  assert.deepStrictEqual(frozenOpts, optsSnapshot, 'buildPreview 不得修改 options');

  // 非字符串 content：安全处理（对象走 JSON 结构摘要，数字按文本）。
  assert.strictEqual(typeof buildPreview(123), 'string');
  assert.strictEqual(buildPreview(123), '123');
  const objPreview = buildPreview({ a: 1 });
  assert.strictEqual(typeof objPreview, 'string');
  assert.ok(objPreview.startsWith('对象(1 键)'));
  assert.ok(objPreview.endsWith('原文: {"a":1}'));
  assert.strictEqual(typeof buildPreview(Symbol('x')), 'string');
  const circular = { a: 1 };
  circular.self = circular;
  assert.strictEqual(typeof buildPreview(circular), 'string');
}

// ---------------------------------------------------------------------------
// externalizeToolResult
// ---------------------------------------------------------------------------

function testExternalizeSmallPassThrough() {
  const store = createArtifactStore();
  const small = JSON.stringify({ ok: true, items: [1, 2, 3], msg: '小结果' });
  const input = deepFreeze({ tool: 'get_browser_state', content: small, toolCallId: 'call-0' });
  const result = externalizeToolResult(store, input);
  assert.deepStrictEqual(result, {
    content: small,
    artifactId: null,
    externalized: false,
    tokens: estimateTextTokens(small),
    chars: small.length,
  });
  assert.strictEqual(result.content, small, '未外置时原样返回');
  assert.strictEqual(store.stats().entries, 0, '未外置时不得写入 store');
  assert.strictEqual(store.list().length, 0);

  // 阈值边界：恰好 800 token 不外置；801 token 外置。
  const atThreshold = 'a'.repeat(3200); // 3200 / 4 = 800 tokens
  assert.strictEqual(estimateTextTokens(atThreshold), 800);
  const at = externalizeToolResult(store, { tool: 'read_page', content: atThreshold });
  assert.strictEqual(at.externalized, false);
  assert.strictEqual(at.artifactId, null);
  assert.strictEqual(at.tokens, 800);
  assert.strictEqual(at.chars, 3200);
  assert.strictEqual(at.content, atThreshold);
  assert.strictEqual(store.stats().entries, 0);

  const aboveThreshold = 'a'.repeat(3204); // 801 tokens
  assert.strictEqual(estimateTextTokens(aboveThreshold), 801);
  const above = externalizeToolResult(store, { tool: 'read_page', content: aboveThreshold });
  assert.strictEqual(above.externalized, true);
  assert.strictEqual(above.artifactId, 'a1');
  assert.strictEqual(above.tokens, 801);
  assert.strictEqual(above.originalChars, 3204);
  assert.strictEqual(store.stats().entries, 1);

  // 空内容 / 非字符串 content 容错。
  const empty = externalizeToolResult(store, { tool: 'wait', content: '' });
  assert.strictEqual(empty.externalized, false);
  assert.strictEqual(empty.chars, 0);
  assert.strictEqual(empty.tokens, 0);
  const noArgs = externalizeToolResult(store);
  assert.strictEqual(noArgs.externalized, false);
  assert.strictEqual(noArgs.content, '');
  // 未外置时不需要 store。
  const noStore = externalizeToolResult(null, { tool: 'wait', content: 'ok' });
  assert.strictEqual(noStore.externalized, false);
  assert.strictEqual(noStore.content, 'ok');
  // 需要外置却没有有效 store：明确抛 TypeError。
  assert.throws(
    () => externalizeToolResult(null, { tool: 'read_page', content: 'a'.repeat(4000) }),
    TypeError,
  );
  assert.throws(
    () => externalizeToolResult({}, { tool: 'read_page', content: 'a'.repeat(4000) }),
    TypeError,
  );
}

function testExternalizeChineseText() {
  const store = createArtifactStore();
  const unit = '海燕浏览器测试正文。'; // 10 字符
  const text = unit.repeat(200); // 2000 中文字符 → 2000 tokens
  assert.strictEqual(text.length, 2000);
  assert.strictEqual(estimateTextTokens(text), 2000);
  const input = deepFreeze({ tool: 'read_page', content: text, toolCallId: 'call-9' });
  const result = externalizeToolResult(store, input);

  assert.strictEqual(result.externalized, true);
  assert.strictEqual(result.artifactId, 'a1');
  assert.strictEqual(result.tokens, 2000);
  assert.strictEqual(result.originalChars, 2000);
  assert.strictEqual(typeof result.content, 'string');
  assert.strictEqual(result.chars, result.content.length);
  assert.ok(result.content.length <= 1200, `外置文本长度 ${result.content.length} 应 ≤ 1200`);
  assert.ok(result.content.length <= MAX_EXTERNALIZED_TEXT_CHARS);
  assert.ok(result.content.length < text.length / 2, '外置文本应显著短于原文');
  assert.ok(!result.content.includes(text), '原文不得整体出现在外置文本中');
  assert.ok(!result.content.includes(unit.repeat(50)), '原文片段不得出现在外置文本中');
  assert.ok(!result.content.includes(unit.repeat(40)), '预览只应有短节选（head 不足 400 字符）');

  let payload;
  assert.doesNotThrow(() => { payload = JSON.parse(result.content); }, '外置文本必须是合法 JSON');
  assert.deepStrictEqual(Object.keys(payload), ['artifact', 'tool', 'totalChars', 'tokens', 'preview', 'hint']);
  assert.strictEqual(payload.artifact, 'a1');
  assert.strictEqual(payload.tool, 'read_page');
  assert.strictEqual(payload.totalChars, 2000);
  assert.strictEqual(payload.tokens, 2000);
  assert.strictEqual(typeof payload.preview, 'string');
  assert.ok(payload.preview.length > 0 && payload.preview.length <= 700);
  assert.ok(payload.preview.length <= 560, '外置预览预算应不超过初始预算');
  assert.ok(payload.preview.startsWith('海燕浏览器测试正文。'));
  assert.ok(payload.preview.includes('…'));
  assert.ok(payload.preview.endsWith('海燕浏览器测试正文。'));
  assert.strictEqual(typeof payload.hint, 'string');
  assert.ok(payload.hint.includes('get_tool_output'));
  assert.ok(payload.hint.includes('a1'));
  assert.strictEqual(payload.hint, formatArtifactHint('a1'));
  assert.ok(formatArtifactHint('a7').includes('a7'));

  // 完整原文仍可从 store 取回。
  const read = store.read(result.artifactId);
  assert.strictEqual(read.error, undefined);
  assert.strictEqual(read.content, text);
  assert.strictEqual(read.totalChars, 2000);
  assert.strictEqual(read.truncated, false);
  assert.strictEqual(read.nextOffset, null);
  const full = store.get(result.artifactId);
  assert.strictEqual(full.content, text);
  assert.strictEqual(full.tool, 'read_page');
  assert.strictEqual(full.meta.toolCallId, 'call-9');
  assert.strictEqual(full.truncated, false);
  assert.ok(full.preview.length <= 200);

  // 大文本分页续读：可完整取回。
  const hugeText = '长正文内容。'.repeat(2000); // 12000 字符
  const huge = externalizeToolResult(store, { tool: 'get_response_body', content: hugeText, toolCallId: 'call-10' });
  assert.strictEqual(huge.externalized, true);
  assert.strictEqual(huge.artifactId, 'a2');
  assert.ok(huge.content.length <= 1200);
  const hugePayload = JSON.parse(huge.content);
  assert.strictEqual(hugePayload.totalChars, 12000);
  assert.ok(!huge.content.includes('长正文内容。'.repeat(70)), '预览只应有短节选');
  let cursor = 0;
  let rebuilt = '';
  let pages = 0;
  while (cursor !== null) {
    const page = store.read(huge.artifactId, { offset: cursor, maxLength: 8000 });
    assert.strictEqual(page.error, undefined);
    rebuilt += page.content;
    cursor = page.nextOffset;
    pages++;
    assert.ok(pages <= 10);
  }
  assert.strictEqual(pages, 2);
  assert.strictEqual(rebuilt, hugeText, '分页续读应还原完整原文');
}

function testExternalizeLargeJson() {
  const store = createArtifactStore();
  const bookmarks = {
    total: 80,
    items: Array.from({ length: 80 }, (_, i) => ({
      id: i,
      title: '书签标题' + i,
      url: 'https://example.com/page/' + i,
      folder: '收藏夹',
    })),
  };
  const content = JSON.stringify(bookmarks);
  assert.ok(content.length > 5000);
  const result = externalizeToolResult(store, { tool: 'list_bookmarks', content, toolCallId: 'call-bm' });
  assert.strictEqual(result.externalized, true);
  assert.strictEqual(result.artifactId, 'a1');
  assert.ok(result.tokens > TOOL_RESULT_TOKEN_THRESHOLD);
  assert.ok(result.content.length <= 1200);
  assert.ok(result.content.length < content.length / 3);
  assert.ok(!result.content.includes(content));

  const payload = JSON.parse(result.content);
  assert.strictEqual(payload.artifact, 'a1');
  assert.strictEqual(payload.tool, 'list_bookmarks');
  assert.strictEqual(payload.totalChars, content.length);
  assert.strictEqual(payload.tokens, estimateTextTokens(content));
  assert.ok(payload.preview.includes('对象(2 键)'));
  assert.ok(payload.preview.includes('total: number'));
  assert.ok(payload.preview.includes('items: array(80)'));
  assert.ok(payload.preview.includes('items[0].id: number'));
  assert.ok(payload.preview.includes('items[0].title: string('));
  assert.ok(payload.preview.includes('原文: {"total":80,"items":[{"id":0'));
  assert.ok(!payload.preview.includes('书签标题79'), '预览不得包含大数组尾元素');
  assert.ok(payload.preview.length <= 560);

  // 完整 JSON 原文可取回并可再次解析。
  const read = store.read(result.artifactId, { maxLength: 20000 });
  assert.strictEqual(read.error, undefined);
  assert.strictEqual(read.truncated, false);
  assert.strictEqual(read.totalChars, content.length);
  assert.strictEqual(read.content, content);
  assert.deepStrictEqual(JSON.parse(read.content), bookmarks);
  assert.strictEqual(store.get(result.artifactId).meta.toolCallId, 'call-bm');
}

function testExternalizeSequenceAndEviction() {
  const store = createArtifactStore();
  const bigA = '甲'.repeat(1200); // 1200 tokens
  const bigB = JSON.stringify({ rows: Array.from({ length: 200 }, (_, i) => ({ no: i, note: '备注内容' + i })) });
  const r1 = externalizeToolResult(store, { tool: 'read_page', content: bigA, toolCallId: 'c1' });
  const r2 = externalizeToolResult(store, { tool: 'get_network_requests', content: bigB, toolCallId: 'c2' });
  assert.strictEqual(r1.artifactId, 'a1');
  assert.strictEqual(r2.artifactId, 'a2');
  assert.deepStrictEqual(store.list().map(item => item.id), ['a1', 'a2']);
  assert.strictEqual(store.stats().entries, 2);
  assert.strictEqual(store.stats().evicted, 0);
  assert.strictEqual(store.read(r1.artifactId).content, bigA);
  assert.strictEqual(store.read(r2.artifactId).content, bigB);
  assert.ok(r1.content.length <= 1200 && r2.content.length <= 1200);
  assert.strictEqual(JSON.parse(r1.content).artifact, 'a1');
  assert.strictEqual(JSON.parse(r2.content).artifact, 'a2');

  // 默认 maxEntries=20 内连续外置 12 个大结果：id 递增、无驱逐。
  for (let i = 3; i <= 12; i++) {
    const r = externalizeToolResult(store, { tool: 'read_page', content: '内容' + i + '字'.repeat(3000) });
    assert.strictEqual(r.artifactId, 'a' + i);
  }
  assert.strictEqual(store.stats().entries, 12);
  assert.strictEqual(store.stats().evicted, 0);
  assert.ok(store.stats().bytes <= DEFAULT_ARTIFACT_MAX_BYTES);

  // 小容量 store：超 maxEntries 淘汰最旧，被淘汰的 artifact 读取时给出明确错误。
  const tinyStore = createArtifactStore({ maxEntries: 1 });
  const first = externalizeToolResult(tinyStore, { tool: 'read_page', content: '甲'.repeat(1500), toolCallId: 'c1' });
  assert.strictEqual(first.artifactId, 'a1');
  const second = externalizeToolResult(tinyStore, { tool: 'read_page', content: '乙'.repeat(1500), toolCallId: 'c2' });
  assert.strictEqual(second.artifactId, 'a2');
  assert.strictEqual(tinyStore.stats().entries, 1);
  assert.strictEqual(tinyStore.stats().evicted, 1);
  const evictedRead = tinyStore.read(first.artifactId);
  assert.ok(typeof evictedRead.error === 'string' && evictedRead.error.includes('a1'));
  assert.strictEqual(tinyStore.read(second.artifactId).content, '乙'.repeat(1500));
  assert.ok(JSON.parse(second.content).hint.includes('a2'));

  // 省略 tool / toolCallId：tool 记为 unknown，meta.toolCallId 为 null。
  const anon = externalizeToolResult(store, { content: '丙'.repeat(1500) });
  assert.strictEqual(anon.externalized, true);
  const anonPayload = JSON.parse(anon.content);
  assert.strictEqual(anonPayload.tool, 'unknown');
  const anonFull = store.get(anon.artifactId);
  assert.strictEqual(anonFull.tool, 'unknown');
  assert.strictEqual(anonFull.meta.toolCallId, null);
}

function testExternalizeLengthStress() {
  // 极端内容：大量引号（JSON 转义膨胀）仍须保持合法 JSON 且 ≤ 1200 字符。
  const quoteHeavy = '"'.repeat(30000) + '\\'.repeat(10000) + '中文'.repeat(2000);
  assert.ok(estimateTextTokens(quoteHeavy) > TOOL_RESULT_TOKEN_THRESHOLD);
  const store = createArtifactStore();
  const result = externalizeToolResult(store, { tool: 'get_response_body', content: quoteHeavy, toolCallId: 'q1' });
  assert.strictEqual(result.externalized, true);
  assert.ok(result.content.length <= 1200, `外置文本 ${result.content.length} 应 ≤ 1200`);
  let payload;
  assert.doesNotThrow(() => { payload = JSON.parse(result.content); });
  assert.strictEqual(payload.artifact, result.artifactId);
  assert.strictEqual(payload.totalChars, quoteHeavy.length);
  assert.ok(payload.preview.length <= 700);
  assert.strictEqual(store.get(result.artifactId).content, quoteHeavy);
  assert.strictEqual(store.read(result.artifactId).totalChars, quoteHeavy.length);

  // 超长 tool 名：对外 JSON 中的 tool 字段被截断，仍不超上限。
  const longTool = 'very_long_tool_name_' + 'x'.repeat(5000);
  const r2 = externalizeToolResult(store, { tool: longTool, content: '丁'.repeat(1500) });
  assert.ok(r2.content.length <= 1200);
  const p2 = JSON.parse(r2.content);
  assert.ok(p2.tool.length <= 64);
  assert.ok(longTool.startsWith(p2.tool.replace(/…$/, '')));
  // 截断不影响越界的原文可读回。
  assert.strictEqual(store.read(r2.artifactId).content, '丁'.repeat(1500));
  // 存储中的 tool 名保持原样（不截断）。
  assert.strictEqual(store.get(r2.artifactId).tool, longTool);

  // 单条超 maxBytes 的外置：预览与 totalChars 以可读回的存储内容为准，originalChars 记录原文长度。
  const byteLimited = createArtifactStore({ maxBytes: 4096 });
  const oversized = '戊'.repeat(5000); // 15000 字节 > 4096
  const r3 = externalizeToolResult(byteLimited, { tool: 'read_page', content: oversized, toolCallId: 'b1' });
  assert.strictEqual(r3.externalized, true);
  const p3 = JSON.parse(r3.content);
  const stored = byteLimited.get(r3.artifactId);
  assert.strictEqual(stored.truncated, true);
  assert.strictEqual(stored.originalBytes, 15000);
  assert.strictEqual(p3.totalChars, stored.chars);
  assert.strictEqual(p3.totalChars, byteLimited.read(r3.artifactId).totalChars);
  assert.strictEqual(r3.originalChars, oversized.length);
  assert.ok(r3.content.length <= 1200);
  // 逐页取回应能读完全部存储内容。
  let cursor = 0;
  let rebuilt = '';
  while (cursor !== null) {
    const page = byteLimited.read(r3.artifactId, { offset: cursor, maxLength: 20000 });
    rebuilt += page.content;
    cursor = page.nextOffset;
  }
  assert.strictEqual(rebuilt, stored.content);
  assert.ok(stored.content.length < oversized.length);
  assert.ok(oversized.startsWith(stored.content));
}

// ---------------------------------------------------------------------------
// get_tool_output 工具定义导出与共享工具元数据 schema 对照
// ---------------------------------------------------------------------------

function testToolDefinitions() {
  // 1) 元数据结构与共享表 schema 一致。
  const sharedNames = TOOL_NAMES;
  assert.ok(sharedNames.length >= 36, '共享元数据表应至少有 36 个工具');
  const referenceKeys = Object.keys(TOOL_META[sharedNames[0]]).sort();
  for (const name of sharedNames) {
    assert.deepStrictEqual(Object.keys(TOOL_META[name]).sort(), referenceKeys, `${name} 元数据字段应与 schema 一致`);
  }
  assert.deepStrictEqual(Object.keys(GET_TOOL_OUTPUT_META).sort(), referenceKeys, 'GET_TOOL_OUTPUT_META 字段应与共享 schema 一致');

  // 2) 字段取值合法。
  const meta = GET_TOOL_OUTPUT_META;
  assert.strictEqual(meta.name, 'get_tool_output');
  assert.ok(TOOL_GROUP_LIST.includes(meta.group));
  assert.strictEqual(meta.group, 'read');
  assert.ok(ACTION_RISK_LIST.includes(meta.risk));
  assert.strictEqual(meta.risk, 'R0');
  assert.ok(EGRESS_LEVEL_LIST.includes(meta.dataLevel));
  assert.strictEqual(meta.dataLevel, 'L2');
  assert.ok(Array.isArray(meta.reads) && meta.reads.length > 0);
  assert.ok(meta.reads.every(item => typeof item === 'string' && item.length > 0));
  assert.deepStrictEqual([...meta.reads], ['artifacts']);
  assert.ok(['none', 'read', 'local-write', 'external', 'script', 'credential'].includes(meta.sideEffects));
  assert.strictEqual(meta.sideEffects, 'read');
  assert.strictEqual(meta.alwaysConfirm, false);
  assert.strictEqual(meta.persistable, false);
  assert.strictEqual(meta.confirmTemplate, null);
  const profile = meta.outputProfile;
  assert.deepStrictEqual(Object.keys(profile).sort(), ['maxChars', 'tier', 'typicalChars']);
  assert.ok(['tiny', 'small', 'medium', 'large'].includes(profile.tier));
  assert.strictEqual(profile.tier, 'large');
  assert.ok(Number.isInteger(profile.typicalChars) && profile.typicalChars > 0);
  assert.ok(Number.isInteger(profile.maxChars) && profile.maxChars >= profile.typicalChars);
  assert.deepStrictEqual(profile, { tier: 'large', typicalChars: 4000, maxChars: 12000 });
  assert.ok(['instant', 'fast', 'medium', 'slow', 'variable'].includes(meta.duration));
  assert.strictEqual(meta.duration, 'fast');
  // R0 只读工具应进入只读模式允许集合（进入共享表后自动成立）。
  if (isKnownTool('get_tool_output')) {
    const shared = getToolMeta('get_tool_output');
    assert.deepStrictEqual(clone(shared), clone(meta), '共享表中的 get_tool_output 元数据应与导出常量一致');
  }

  // 3) 冻结（常量不可被运行时篡改）。
  assert.ok(Object.isFrozen(GET_TOOL_OUTPUT_META));
  assert.ok(Object.isFrozen(GET_TOOL_OUTPUT_META.reads));
  assert.ok(Object.isFrozen(GET_TOOL_OUTPUT_META.outputProfile));
  assert.ok(Object.isFrozen(GET_TOOL_OUTPUT_PARAMETERS));
  assert.ok(Object.isFrozen(GET_TOOL_OUTPUT_PARAMETERS.properties));
  assert.ok(Object.isFrozen(GET_TOOL_OUTPUT_PARAMETERS.properties.id));
  assert.ok(Object.isFrozen(GET_TOOL_OUTPUT_PARAMETERS.required));

  // 4) 描述。
  assert.strictEqual(typeof GET_TOOL_OUTPUT_DESCRIPTION, 'string');
  assert.ok(GET_TOOL_OUTPUT_DESCRIPTION.length > 30);
  for (const keyword of ['artifact', 'id', 'max_length', 'offset', 'nextOffset', '会话']) {
    assert.ok(GET_TOOL_OUTPUT_DESCRIPTION.includes(keyword), `工具描述应包含 ${keyword}`);
  }

  // 5) 参数 schema。
  assert.deepStrictEqual(clone(GET_TOOL_OUTPUT_PARAMETERS), {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'artifact id，例如 a1' },
      offset: { type: 'integer', description: '起始字符偏移，默认 0' },
      max_length: { type: 'integer', description: '本次最多返回字符数，默认 8000，最大 20000' },
    },
    required: ['id'],
  });
  const params = GET_TOOL_OUTPUT_PARAMETERS;
  assert.strictEqual(params.type, 'object');
  assert.deepStrictEqual(Object.keys(params.properties).sort(), ['id', 'max_length', 'offset']);
  assert.strictEqual(params.properties.id.type, 'string');
  assert.strictEqual(params.properties.offset.type, 'integer');
  assert.strictEqual(params.properties.max_length.type, 'integer');
  for (const key of Object.keys(params.properties)) {
    assert.strictEqual(typeof params.properties[key].description, 'string');
    assert.ok(params.properties[key].description.length > 0);
  }
  assert.deepStrictEqual([...params.required], ['id']);
  assert.strictEqual(params.required.length, 1);
  assert.deepStrictEqual(clone(params), JSON.parse(JSON.stringify(params)), '参数定义应可 JSON 序列化');
  // 参数默认值/上限与 read 实现口径一致。
  assert.ok(params.properties.max_length.description.includes('8000'));
  assert.ok(params.properties.max_length.description.includes('20000'));
  assert.strictEqual(ARTIFACT_READ_LIMITS.default, 8000);
  assert.strictEqual(ARTIFACT_READ_LIMITS.max, 20000);
  // 工具描述与参数里的字段名对应 store.read 选项。
  const store = createArtifactStore();
  const raw = '中'.repeat(30000);
  const id = store.put({ tool: 'read_page', content: raw }).id;
  const firstPage = store.read(id, { offset: 0, max_length: undefined, maxLength: ARTIFACT_READ_LIMITS.default });
  assert.strictEqual(firstPage.content.length, 8000);
  assert.strictEqual(firstPage.nextOffset, 8000);
  const nextPage = store.read(id, { offset: firstPage.nextOffset, maxLength: ARTIFACT_READ_LIMITS.max });
  assert.strictEqual(nextPage.content.length, 20000);
  assert.strictEqual(nextPage.nextOffset, 28000);
  const lastPage = store.read(id, { offset: nextPage.nextOffset, maxLength: ARTIFACT_READ_LIMITS.max });
  assert.strictEqual(lastPage.content.length, 2000);
  assert.strictEqual(lastPage.truncated, false);
  assert.strictEqual(lastPage.nextOffset, null);
  assert.strictEqual(firstPage.content + nextPage.content + lastPage.content, raw);
}

// ---------------------------------------------------------------------------

function main() {
  testConstants();
  console.log('[ok] 常量与契约联动 / 纯数据结构');
  testStoreBasics();
  console.log('[ok] store put/get/list/has/clear/stats 与 id 单调不复用');
  testEvictionByEntries();
  console.log('[ok] store maxEntries 最旧优先驱逐');
  testEvictionByBytes();
  console.log('[ok] store maxBytes 驱逐');
  testSingleItemTruncation();
  console.log('[ok] store 单条超 maxBytes 截断（truncated/originalBytes/代理对）');
  testRead();
  console.log('[ok] store read 分页/clamp/错误路径/代理对边界');
  testPreviewJsonObject();
  console.log('[ok] buildPreview JSON 对象结构摘要');
  testPreviewJsonArray();
  console.log('[ok] buildPreview JSON 数组摘要');
  testPreviewJsonLimits();
  console.log('[ok] buildPreview 深度/键数/异常 JSON 边界');
  testPreviewTextAndEmpty();
  console.log('[ok] buildPreview 文本 head/tail 与空内容');
  testPreviewDeterminismAndPurity();
  console.log('[ok] buildPreview 确定性与纯函数');
  testExternalizeSmallPassThrough();
  console.log('[ok] externalizeToolResult ≤800 token 直返（阈值边界）');
  testExternalizeChineseText();
  console.log('[ok] externalizeToolResult 中文长文本外置与取回');
  testExternalizeLargeJson();
  console.log('[ok] externalizeToolResult 大 JSON 外置与取回');
  testExternalizeSequenceAndEviction();
  console.log('[ok] externalizeToolResult 连续外置 id 递增与驱逐');
  testExternalizeLengthStress();
  console.log('[ok] externalizeToolResult 长度上限压力与超 maxBytes 截断');
  testToolDefinitions();
  console.log('[ok] get_tool_output 元数据/描述/参数定义');
  console.log('agent-artifacts tests passed');
}

main();
