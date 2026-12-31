'use strict';

// A11 长期记忆与召回（src/main/agent-memory.js）单测：纯 Node，无需 electron。
// 覆盖：入库脱敏（password/邮箱/证件号/手机/银行卡占位符，输出与落盘均不含原文）、截断与占位符安全切割、
// 去重合并、LRU 淘汰、update/remove/clear、召回打分（tag/scope/关键词/hits/时间衰减）与排序、
// maxEntries 默认 2 / maxTokens 上限、persist:false 不写盘、同步/异步加密落盘往返、
// 无加密时 L2 拒绝明文落盘 / 仅 L1 明文落盘、加密文件缺适配器保留原文件、损坏文件隔离 .corrupt、
// 载入重新脱敏、stats、dispose 后安全、零定时器/零监听、500 条大数据量性能。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const {
  MEMORY_KINDS,
  MEMORY_DATA_LEVELS,
  MEMORY_FILE_VERSION,
  MEMORY_FILE_MAGIC,
  MEMORY_TEXT_MAX,
  MEMORY_MAX_ENTRIES,
  MEMORY_MAX_TAGS,
  MEMORY_TAG_MAX,
  MEMORY_SCOPE_MAX,
  MEMORY_RECALL_DEFAULT_ENTRIES,
  MEMORY_RECALL_DEFAULT_MAX_TOKENS,
  MEMORY_RECALL_HARD_MAX_ENTRIES,
  MEMORY_CORRUPT_WARNING,
  MEMORY_ENCRYPTION_UNAVAILABLE_WARNING,
  MEMORY_SAVE_BLOCKED_WARNING,
  MEMORY_DISPOSED_ERROR,
  DEFAULT_DATA_LEVEL_BY_KIND,
  MEMORY_L2_CATEGORY,
  SCORING_DEFAULTS,
  MEMORY_TOOL_META,
  MEMORY_TOOL_NAMES,
  createMemoryStore,
  sanitizeMemoryEntry,
  scoreMemoryEntry,
  tokenizeQuery,
  normalizeScope,
} = require('../src/main/agent-memory');
const { estimateTextTokens } = require('../src/main/agent-budget');
const { TOOL_META, TOOL_GROUP_LIST } = require('../src/shared/agent-tool-meta');
const {
  ACTION_RISK_LIST,
  EGRESS_LEVEL_LIST,
  L2_CATEGORIES,
} = require('../src/shared/agent-policy');

const MODULE_PATH = path.join(__dirname, '..', 'src', 'main', 'agent-memory.js');

// ---------------------------------------------------------------------------
// 测试辅助
// ---------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const BASE_TIME = 1_700_000_000_000;

function createClock(start = BASE_TIME, step = 1000) {
  let current = start - step;
  return () => {
    current += step;
    return current;
  };
}

function deepFreezeClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function approx(actual, expected, epsilon = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= epsilon, `期望 ${expected}，实际 ${actual}`);
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-memory-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-memory-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 同步加密适配器：XOR 后返回 Buffer（decrypt 接受 Buffer 或字符串）。
function createXorEncryption() {
  const KEY = 0x5a;
  const state = { encryptCalls: 0, decryptCalls: 0 };
  return {
    state,
    encryption: {
      encrypt(text) {
        state.encryptCalls += 1;
        return Buffer.from(String(text), 'utf8').map(byte => byte ^ KEY);
      },
      decrypt(input) {
        state.decryptCalls += 1;
        const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
        return buffer.map(byte => byte ^ KEY).toString('utf8');
      },
    },
  };
}

// 同步加密适配器：返回字符串（'ENC64:' + base64），验证 string 返回值路径。
function createStringEncryption() {
  return {
    encrypt(text) {
      return 'ENC64:' + Buffer.from(String(text), 'utf8').toString('base64');
    },
    decrypt(input) {
      const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
      if (!text.startsWith('ENC64:')) throw new Error('bad cipher');
      return Buffer.from(text.slice(6), 'base64').toString('utf8');
    },
  };
}

// 异步加密适配器：encrypt/decrypt 均返回 Promise。
function createAsyncEncryption() {
  const state = { encryptCalls: 0, decryptCalls: 0 };
  return {
    state,
    encryption: {
      async encrypt(text) {
        state.encryptCalls += 1;
        await Promise.resolve();
        return Buffer.from(String(text), 'utf8').map(byte => byte ^ 0x33);
      },
      async decrypt(input) {
        state.decryptCalls += 1;
        await Promise.resolve();
        const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
        return buffer.map(byte => byte ^ 0x33).toString('utf8');
      },
    },
  };
}

const SECRETS = Object.freeze({
  password: 'SuperSecret_123!',
  email: 'alice.zhang@example.com',
  idNumber: '110105199003071234',
  phone: '13800138000',
  bankCard: '6222021234567890123',
});

const SENSITIVE_TEXT = '登录用 password=' + SECRETS.password
  + '，邮箱 ' + SECRETS.email
  + '，身份证 ' + SECRETS.idNumber
  + '，手机 ' + SECRETS.phone
  + '，卡号 ' + SECRETS.bankCard;

const ALL_SECRET_VALUES = [
  SECRETS.password,
  SECRETS.email,
  SECRETS.idNumber,
  SECRETS.phone,
  SECRETS.bankCard,
  '110105199003071234'.slice(0, 10),
  SECRETS.phone.slice(0, 7),
];

function assertNoSecretRaw(text, label = '') {
  assert.equal(typeof text, 'string', label + ': 应为字符串');
  for (const value of ALL_SECRET_VALUES) {
    assert.ok(!text.includes(value), `${label}: 输出不应包含敏感原文片段 ${value}，实际：${text}`);
  }
}

function inputSnapshot(input) {
  return JSON.stringify(input);
}

// ---------------------------------------------------------------------------
// 1. 常量与契约
// ---------------------------------------------------------------------------

test('常量与契约：kind / 默认上限 / 召回默认值 / 工具元数据形状', () => {
  assert.deepEqual([...MEMORY_KINDS], ['preference', 'site', 'action']);
  assert.ok(Object.isFrozen(MEMORY_KINDS));
  assert.deepEqual([...MEMORY_DATA_LEVELS], ['L1', 'L2']);
  assert.equal(MEMORY_FILE_VERSION, 1);
  assert.ok(Buffer.isBuffer(MEMORY_FILE_MAGIC));
  assert.equal(MEMORY_FILE_MAGIC.toString('utf8'), 'PBM1');
  assert.equal(MEMORY_TEXT_MAX, 240);
  assert.equal(MEMORY_MAX_ENTRIES, 200);
  assert.equal(MEMORY_MAX_TAGS, 8);
  assert.equal(MEMORY_TAG_MAX, 32);
  assert.equal(MEMORY_SCOPE_MAX, 200);
  assert.equal(MEMORY_RECALL_DEFAULT_ENTRIES, 2);
  assert.equal(MEMORY_RECALL_DEFAULT_MAX_TOKENS, 120);
  assert.ok(MEMORY_RECALL_HARD_MAX_ENTRIES >= MEMORY_RECALL_DEFAULT_ENTRIES);
  assert.equal(MEMORY_L2_CATEGORY, 'bookmarksHistorySkills');
  assert.ok(L2_CATEGORIES.includes(MEMORY_L2_CATEGORY));
  assert.deepEqual(deepFreezeClone(DEFAULT_DATA_LEVEL_BY_KIND), { preference: 'L2', site: 'L1', action: 'L1' });
  assert.ok(SCORING_DEFAULTS.tagWeight > SCORING_DEFAULTS.scopeWeight);
  assert.ok(SCORING_DEFAULTS.scopeWeight > SCORING_DEFAULTS.textWeight);
  assert.equal(typeof createMemoryStore, 'function');
  assert.equal(typeof sanitizeMemoryEntry, 'function');
  assert.equal(typeof scoreMemoryEntry, 'function');
  assert.equal(typeof tokenizeQuery, 'function');
  assert.equal(typeof normalizeScope, 'function');
});

test('MEMORY_TOOL_META：字段形状与 TOOL_META 项一致，可并入共享工具表', () => {
  const sample = TOOL_META.get_tool_output;
  const sampleKeys = Object.keys(sample).sort();
  const tiers = new Set(['tiny', 'small', 'medium', 'large']);
  const durations = new Set(['instant', 'fast', 'medium', 'slow', 'variable']);

  assert.deepEqual([...MEMORY_TOOL_NAMES], ['save_memory', 'list_memories', 'delete_memory']);
  for (const name of MEMORY_TOOL_NAMES) {
    const meta = MEMORY_TOOL_META[name];
    assert.ok(Object.isFrozen(meta), name + ' 应冻结');
    assert.deepEqual(Object.keys(meta).sort(), sampleKeys, name + ' 字段集合应与 TOOL_META 项一致');
    assert.equal(meta.name, name);
    assert.ok(TOOL_GROUP_LIST.includes(meta.group), name + ' group 应属于现有 TOOL_GROUP_LIST');
    assert.ok(ACTION_RISK_LIST.includes(meta.risk), name + ' risk 非法');
    assert.ok(EGRESS_LEVEL_LIST.includes(meta.dataLevel), name + ' dataLevel 非法');
    assert.ok(Array.isArray(meta.reads) && meta.reads.every(item => typeof item === 'string'));
    assert.ok(typeof meta.sideEffects === 'string' && meta.sideEffects.length > 0);
    assert.equal(typeof meta.alwaysConfirm, 'boolean');
    assert.equal(typeof meta.persistable, 'boolean');
    assert.equal(meta.confirmTemplate, null);
    assert.ok(tiers.has(meta.outputProfile.tier), name + ' outputProfile.tier 非法');
    assert.ok(meta.outputProfile.maxChars >= meta.outputProfile.typicalChars);
    assert.ok(durations.has(meta.duration), name + ' duration 非法');
    // A11 接线后：共享工具表必须已收录同名工具，且字段与 MEMORY_TOOL_META 完全一致（不得只改一处）。
    assert.ok(Object.prototype.hasOwnProperty.call(TOOL_META, name), name + ' 应已并入共享 TOOL_META');
    assert.deepEqual(TOOL_META[name], meta, name + ' 在共享 TOOL_META 中的定义应与 MEMORY_TOOL_META 完全一致');
  }

  // 取值建议：save R1/L2 可持久化；list 只读 R0/L2；delete 需逐次确认且不可持久放行
  assert.equal(MEMORY_TOOL_META.save_memory.risk, 'R1');
  assert.equal(MEMORY_TOOL_META.save_memory.dataLevel, 'L2');
  assert.equal(MEMORY_TOOL_META.save_memory.persistable, true);
  assert.equal(MEMORY_TOOL_META.list_memories.risk, 'R0');
  assert.equal(MEMORY_TOOL_META.list_memories.dataLevel, 'L2');
  assert.equal(MEMORY_TOOL_META.list_memories.persistable, false);
  assert.equal(MEMORY_TOOL_META.delete_memory.risk, 'R2');
  assert.equal(MEMORY_TOOL_META.delete_memory.alwaysConfirm, true);
  assert.equal(MEMORY_TOOL_META.delete_memory.persistable, false);
  assert.equal(MEMORY_TOOL_META.delete_memory.dataLevel, 'L0');
});

// ---------------------------------------------------------------------------
// 2. sanitizeMemoryEntry 纯函数
// ---------------------------------------------------------------------------

test('sanitizeMemoryEntry：脱敏占位符、scope 归一化、默认等级/来源、不改入参', () => {
  const input = {
    kind: 'preference',
    scope: 'HTTPS://GitHub.com/login?token=abc#frag',
    text: '  ' + SENSITIVE_TEXT + '\n第二行\t内容\u0000结束  ',
    tags: [SECRETS.email, '风格', 'GitHub', 'github', 'GITHUB', '  ', 123, SENSITIVE_TEXT],
    source: 'auto',
  };
  const before = inputSnapshot(input);
  const result = sanitizeMemoryEntry(input);
  assert.equal(result.ok, true);
  const entry = result.entry;

  // 脱敏：原文不出现，占位符出现
  assertNoSecretRaw(entry.text, 'sanitize text');
  assert.ok(entry.text.includes('<已脱敏:password#1>'), entry.text);
  assert.ok(entry.text.includes('<已脱敏:email#1>'), entry.text);
  assert.ok(entry.text.includes('<已脱敏:idNumber#1>'), entry.text);
  assert.ok(entry.text.includes('<已脱敏:phone#1>'), entry.text);
  assert.ok(entry.text.includes('<已脱敏:bankCard#1>'), entry.text);
  // 控制字符剔除、空白折叠
  assert.ok(!/[\u0000-\u001f]/.test(entry.text), '不应含控制字符');
  assert.ok(!/\s{2,}/.test(entry.text), '空白应折叠');
  assert.ok(!entry.text.startsWith(' ') && !entry.text.endsWith(' '));

  // scope：URL 归一化为 origin 小写
  assert.equal(entry.scope, 'https://github.com');
  // dataLevel 缺省按 kind（preference → L2），source 保留
  assert.equal(entry.dataLevel, 'L2');
  assert.equal(entry.source, 'auto');
  // tags：脱敏 + 大小写不敏感去重 + 过滤非法项
  assert.deepEqual(entry.tags.slice(0, 2), ['<已脱敏:email#1>', '风格']);
  assert.equal(entry.tags[2], 'GitHub');
  assert.equal(entry.tags.length, 4, '整段敏感文本 tag 脱敏后截断保留');
  assert.ok(entry.tags[3].length <= MEMORY_TAG_MAX);
  assert.ok(entry.tags[3].includes('<已脱敏:password#1>'), entry.tags[3]);
  assert.ok(entry.tags[3].endsWith('…'));
  for (const tag of entry.tags) assertNoSecretRaw(tag, 'sanitize tag');
  // 纯函数：不修改入参
  assert.equal(inputSnapshot(input), before);
});

test('sanitizeMemoryEntry：kind/scope/dataLevel/source 归一化与默认值', () => {
  const site = sanitizeMemoryEntry({ kind: 'site', text: '站点知识' });
  assert.equal(site.ok, true);
  assert.equal(site.entry.scope, 'global');
  assert.equal(site.entry.dataLevel, 'L1');
  assert.equal(site.entry.source, 'user');
  assert.deepEqual(site.entry.tags, []);

  const action = sanitizeMemoryEntry({ kind: 'action', text: '常用操作', dataLevel: 'L2', source: 'auto' });
  assert.equal(action.entry.dataLevel, 'L2');
  assert.equal(action.entry.source, 'auto');

  // 显式 L1 尊重（不强制升级）；非法等级回退按 kind 的默认值
  assert.equal(sanitizeMemoryEntry({ kind: 'preference', text: '偏好', dataLevel: 'L1' }).entry.dataLevel, 'L1');
  assert.equal(sanitizeMemoryEntry({ kind: 'site', text: '站点', dataLevel: 'L3' }).entry.dataLevel, 'L1');
  assert.equal(sanitizeMemoryEntry({ kind: 'site', text: '站点', dataLevel: 'l1' }).entry.dataLevel, 'L1');
  assert.equal(sanitizeMemoryEntry({ kind: 'preference', text: '偏好', source: 'robot' }).entry.source, 'user');

  // scope：普通字符串小写、超长截断、非法类型回退 global
  assert.equal(sanitizeMemoryEntry({ kind: 'site', text: 'x', scope: '  MyScope  ' }).entry.scope, 'myscope');
  assert.equal(sanitizeMemoryEntry({ kind: 'site', text: 'x', scope: 'h'.repeat(500) }).entry.scope.length, MEMORY_SCOPE_MAX);
  assert.equal(sanitizeMemoryEntry({ kind: 'site', text: 'x', scope: 42 }).entry.scope, 'global');
  assert.equal(normalizeScope('https://user:pw@Example.com:8443/a/b?c=1#d'), 'https://example.com:8443');
  assert.equal(normalizeScope('not a url'), 'not a url');
  assert.equal(normalizeScope(''), 'global');
});

test('sanitizeMemoryEntry：非法输入返回 { ok:false, error } 且不抛错', () => {
  const cases = [
    null,
    undefined,
    'text',
    [],
    { kind: 'unknown', text: '内容' },
    { text: '缺 kind' },
    { kind: 'preference' },
    { kind: 'preference', text: 123 },
    { kind: 'preference', text: '' },
    { kind: 'preference', text: '   \n\t  ' },
    { kind: 'preference', text: '\u0000\u0007' },
  ];
  for (const input of cases) {
    const result = sanitizeMemoryEntry(input);
    assert.equal(result.ok, false, '应拒绝：' + JSON.stringify(input));
    assert.equal(typeof result.error, 'string');
    assert.ok(result.error.length > 0);
  }
  const badKind = sanitizeMemoryEntry({ kind: 'nope', text: 'x' });
  assert.ok(badKind.error.includes('kind'));
  const emptyText = sanitizeMemoryEntry({ kind: 'site', text: '' });
  assert.ok(emptyText.error.includes('text'));
});

test('sanitizeMemoryEntry：脱敏函数异常/非法返回值时 fail-closed 拒绝入库', () => {
  const throwing = sanitizeMemoryEntry({ kind: 'preference', text: 'password=abc12345' }, {
    redact() { throw new Error('boom'); },
  });
  assert.equal(throwing.ok, false);
  assert.ok(throwing.error.includes('脱敏'));
  assert.ok(!JSON.stringify(throwing).includes('abc12345'), '错误信息不应带原文');

  const nonString = sanitizeMemoryEntry({ kind: 'preference', text: '内容' }, { redact: () => null });
  assert.equal(nonString.ok, false);

  // 自定义 redact 生效且 tags 中异常项被跳过（不拖垮整条）
  const custom = sanitizeMemoryEntry({
    kind: 'site',
    text: 'secret=xyz secret=xyz',
    tags: ['drop-ok'],
  }, {
    redact(text) {
      if (text.includes('ok')) throw new Error('tag boom');
      return text.replace(/xyz/g, '[MASK]');
    },
  });
  assert.equal(custom.ok, true);
  assert.equal(custom.entry.text, 'secret=[MASK] secret=[MASK]');
  assert.deepEqual(custom.entry.tags, []);
});

test('sanitizeMemoryEntry：截断上限与占位符安全切割', () => {
  const long = '中'.repeat(1000);
  const truncated = sanitizeMemoryEntry({ kind: 'site', text: long });
  assert.equal(truncated.ok, true);
  assert.equal(truncated.entry.text.length, MEMORY_TEXT_MAX);
  assert.ok(truncated.entry.text.endsWith('…'));
  assert.equal(truncated.entry.text, '中'.repeat(MEMORY_TEXT_MAX - 1) + '…');

  // 自定义更小上限
  const short = sanitizeMemoryEntry({ kind: 'site', text: long }, { maxTextLength: 12 });
  assert.equal(short.entry.text.length, 12);
  assert.ok(short.entry.text.endsWith('…'));

  // 截断点落在占位符中间：回退到占位符起点，不输出半截 `<已脱敏:...`
  const raw = '前缀password=abcdefghijklmn';
  const redacted = sanitizeMemoryEntry({ kind: 'site', text: raw, dataLevel: 'L1' }, { maxTextLength: 25 });
  assert.equal(redacted.ok, true);
  assert.ok(redacted.entry.text.length <= 25);
  assert.ok(redacted.entry.text.endsWith('…'), redacted.entry.text);
  assert.ok(!redacted.entry.text.includes('<已脱敏:passwor'), redacted.entry.text);
  assert.equal(redacted.entry.text, '前缀password=…');

  // 超长输入先截到 MEMORY_TEXT_INPUT_MAX，仍只保留前 240 字符（有界处理）
  const huge = 'a'.repeat(200000);
  const t0 = performance.now();
  const bounded = sanitizeMemoryEntry({ kind: 'site', text: huge });
  assert.ok(performance.now() - t0 < 50, '超长文本脱敏应有界');
  assert.equal(bounded.entry.text.length, MEMORY_TEXT_MAX);

  // 代理对不被截断拆开
  const emoji = '😀'.repeat(200);
  const cutEmoji = sanitizeMemoryEntry({ kind: 'site', text: emoji });
  assert.ok(cutEmoji.entry.text.length <= MEMORY_TEXT_MAX);
  for (let i = 0; i < cutEmoji.entry.text.length; i++) {
    const code = cutEmoji.entry.text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = cutEmoji.entry.text.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, '不应出现孤立高代理');
      i++;
    } else {
      assert.ok(!(code >= 0xdc00 && code <= 0xdfff), '不应出现孤立低代理');
    }
  }
});

test('sanitizeMemoryEntry：tags 数量/长度上限与去重', () => {
  const tags = [];
  for (let i = 0; i < 20; i++) tags.push('tag-' + i);
  tags.push('A'.repeat(100));
  const result = sanitizeMemoryEntry({ kind: 'site', text: '站点', tags });
  assert.equal(result.ok, true);
  assert.equal(result.entry.tags.length, MEMORY_MAX_TAGS);
  assert.deepEqual(result.entry.tags.slice(0, 3), ['tag-0', 'tag-1', 'tag-2']);

  const longTag = sanitizeMemoryEntry({ kind: 'site', text: '站点', tags: ['x'.repeat(100)] });
  assert.equal(longTag.entry.tags[0].length, MEMORY_TAG_MAX);
  assert.ok(longTag.entry.tags[0].endsWith('…'));

  const dup = sanitizeMemoryEntry({ kind: 'site', text: '站点', tags: ['Tag', 'tag', 'TAG', '其它'] });
  assert.deepEqual(dup.entry.tags, ['Tag', '其它']);
});

// ---------------------------------------------------------------------------
// 3. 分词与打分纯函数
// ---------------------------------------------------------------------------

test('tokenizeQuery：中英文分词、CJK 二元组、停用词与有界', () => {
  assert.deepEqual(tokenizeQuery('https://github.com/login'), ['github', 'login']);
  assert.deepEqual(tokenizeQuery('GitHub 登录'), ['github', '登录']);
  const cjk = tokenizeQuery('用户偏好设置');
  assert.deepEqual(cjk, ['用户', '户偏', '偏好', '好设', '设置']);
  assert.deepEqual(tokenizeQuery('a 我 b'), ['我'], '单字符拉丁词丢弃、单字中文保留');
  assert.deepEqual(tokenizeQuery(''), []);
  assert.deepEqual(tokenizeQuery(null), []);
  assert.ok(tokenizeQuery('word '.repeat(500)).length <= 32);
  const longQuery = tokenizeQuery('测'.repeat(5000));
  assert.ok(longQuery.length > 0 && longQuery.length <= 32);
});

test('scoreMemoryEntry：tag > scope > 关键词权重，不匹配返回 0', () => {
  const now = BASE_TIME;
  const stamp = { createdAt: now, updatedAt: now, lastUsedAt: now, hits: 0 };
  const byTag = { kind: 'preference', scope: 'global', text: '内容一', tags: ['github'], ...stamp };
  const byScope = { kind: 'site', scope: 'https://github.com', text: '内容二', tags: [], ...stamp };
  const byText = { kind: 'action', scope: 'global', text: 'GitHub 收藏按钮在右上角', tags: [], ...stamp };
  const unrelated = { kind: 'site', scope: 'https://example.com', text: '完全无关', tags: ['其它'], ...stamp };

  assert.equal(scoreMemoryEntry(byTag, ['github'], now), SCORING_DEFAULTS.tagWeight);
  assert.equal(scoreMemoryEntry(byScope, ['github'], now), SCORING_DEFAULTS.scopeWeight);
  assert.equal(scoreMemoryEntry(byText, ['github'], now), SCORING_DEFAULTS.textWeight);
  assert.ok(scoreMemoryEntry(byTag, ['github'], now) > scoreMemoryEntry(byScope, ['github'], now));
  assert.ok(scoreMemoryEntry(byScope, ['github'], now) > scoreMemoryEntry(byText, ['github'], now));
  assert.equal(scoreMemoryEntry(unrelated, ['github'], now), 0);
  assert.equal(scoreMemoryEntry(unrelated, ['github', '登录'], now), 0);

  // 部分匹配 tag 权重次之
  const partialTag = { kind: 'site', scope: 'global', text: '无关', tags: ['github-login'], ...stamp };
  assert.equal(scoreMemoryEntry(partialTag, ['github'], now), SCORING_DEFAULTS.tagPartialWeight);
  assert.ok(scoreMemoryEntry(partialTag, ['github'], now) < scoreMemoryEntry(byTag, ['github'], now));

  // 非法入参 / 空 token
  assert.equal(scoreMemoryEntry(null, ['github'], now), 0);
  assert.equal(scoreMemoryEntry(byTag, [], now), 0);
  assert.equal(scoreMemoryEntry(byTag, '', now), 0);
  assert.equal(scoreMemoryEntry(byTag, ['   '], now), 0);
  // 字符串 token 直接分词
  assert.equal(scoreMemoryEntry(byTag, 'GitHub', now), SCORING_DEFAULTS.tagWeight);
});

test('scoreMemoryEntry：hits 加权、时间衰减、衰减下限与权重可配置', () => {
  const now = BASE_TIME;
  const base = { kind: 'action', scope: 'global', text: 'github 操作', tags: [], createdAt: now, updatedAt: now };
  const fresh = { ...base, lastUsedAt: now };
  const hits7 = { ...base, hits: 7, lastUsedAt: now };

  approx(scoreMemoryEntry(hits7, ['github'], now), SCORING_DEFAULTS.textWeight + 0.75);
  assert.ok(scoreMemoryEntry(hits7, ['github'], now) > scoreMemoryEntry(fresh, ['github'], now));
  // hits 不能把不相关条目变成命中
  assert.equal(scoreMemoryEntry({ ...fresh, hits: 100, text: '其他' }, ['github'], now), 0);

  // 时间衰减：半衰期 30 天后 freshness=0.5，factor = 0.5 + 0.5*0.5 = 0.75
  const monthAgo = now - 30 * DAY;
  const monthOld = { ...base, createdAt: monthAgo, updatedAt: monthAgo, lastUsedAt: monthAgo };
  approx(scoreMemoryEntry(monthOld, ['github'], now), SCORING_DEFAULTS.textWeight * 0.75);
  assert.ok(scoreMemoryEntry(fresh, ['github'], now) > scoreMemoryEntry(monthOld, ['github'], now));

  // 极旧条目仍保留下限 decayFloor 的权重（不会归零，但显著低于新条目）
  const ancientTime = now - 10000 * DAY;
  const ancient = { ...base, createdAt: ancientTime, updatedAt: ancientTime, lastUsedAt: ancientTime };
  approx(scoreMemoryEntry(ancient, ['github'], now), SCORING_DEFAULTS.textWeight * SCORING_DEFAULTS.decayFloor);

  // 未来时间戳（时钟回拨）不产生 >1 的衰减因子
  approx(scoreMemoryEntry({ ...base, lastUsedAt: now + 10 * DAY }, ['github'], now), SCORING_DEFAULTS.textWeight);

  // 权重可配置
  assert.equal(scoreMemoryEntry(fresh, ['github'], now, { tagWeight: 10 }), SCORING_DEFAULTS.textWeight);
  const tagEntry = { ...base, tags: ['github'], text: '无关' };
  assert.equal(scoreMemoryEntry(tagEntry, ['github'], now, { tagWeight: 10 }), 10);
  assert.equal(scoreMemoryEntry(tagEntry, ['github'], now, { decayFloor: 1 }), SCORING_DEFAULTS.tagWeight);
});

// ---------------------------------------------------------------------------
// 4. 存储基础：add / get / list / 脱敏输出
// ---------------------------------------------------------------------------

test('add：入库脱敏 + 冻结副本，输出（get/list/recall）不含敏感原文', () => {
  let tick = BASE_TIME;
  const store = createMemoryStore({ now: () => tick++ });
  const created = store.add({
    kind: 'preference',
    scope: 'global',
    text: SENSITIVE_TEXT,
    tags: ['账号', SECRETS.email],
  });
  assert.ok(!created.error, JSON.stringify(created));
  assert.equal(created.id, 'm1');
  assert.equal(created.kind, 'preference');
  assert.equal(created.scope, 'global');
  assert.equal(created.dataLevel, 'L2');
  assert.equal(created.source, 'user');
  assert.equal(created.hits, 0);
  assert.ok(created.createdAt >= BASE_TIME);
  assert.equal(created.createdAt, created.updatedAt);
  assert.equal(created.createdAt, created.lastUsedAt);
  assertNoSecretRaw(created.text, 'add 返回值');
  assert.ok(created.text.includes('<已脱敏:password#1>'));
  for (const tag of created.tags) assertNoSecretRaw(tag, 'add tag');

  // 返回副本已冻结，无法篡改内部状态
  assert.ok(Object.isFrozen(created));
  assert.ok(Object.isFrozen(created.tags));
  assert.throws(() => { created.text = 'x'; }, TypeError);
  assert.throws(() => { created.tags.push('x'); }, TypeError);

  const fetched = store.get('m1');
  assert.equal(fetched.text, created.text);
  assert.ok(Object.isFrozen(fetched));
  assert.equal(store.get('m404'), null);
  assert.equal(store.get(null), null);

  const listed = store.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].text, created.text);
  assertNoSecretRaw(listed[0].text, 'list');

  const recalled = store.recall('登录');
  assert.equal(recalled.entries.length, 1);
  assertNoSecretRaw(recalled.entries[0].text, 'recall.entries');
  assertNoSecretRaw(recalled.text, 'recall.text');

  // 非法入参：返回 { error } 不抛
  const badKind = store.add({ kind: 'other', text: '内容' });
  assert.equal(typeof badKind.error, 'string');
  assert.ok(badKind.error.includes('kind'));
  const badText = store.add({ kind: 'site', text: '' });
  assert.ok(badText.error.includes('text'));
  const badShape = store.add('not-object');
  assert.equal(typeof badShape.error, 'string');
  assert.equal(store.stats().entries, 1);
});

test('add：id 单调递增不复用（remove/clear 后继续递增）', () => {
  const store = createMemoryStore({ now: createClock() });
  assert.equal(store.add({ kind: 'site', text: '一' }).id, 'm1');
  assert.equal(store.add({ kind: 'site', text: '二' }).id, 'm2');
  assert.equal(store.add({ kind: 'site', text: '三' }).id, 'm3');
  assert.equal(store.remove('m2'), true);
  assert.equal(store.add({ kind: 'site', text: '四' }).id, 'm4');
  store.clear();
  assert.equal(store.add({ kind: 'site', text: '五' }).id, 'm5');
  assert.deepEqual(store.list().map(item => item.id), ['m5']);
});

test('add：同 (kind, scope, 规范化 text) 去重合并，hits 递增', () => {
  const clock = createClock(BASE_TIME, 100);
  const store = createMemoryStore({ now: clock });

  const first = store.add({
    kind: 'preference',
    scope: 'global',
    text: '回答尽量简洁',
    tags: ['风格'],
    source: 'auto',
  });
  assert.equal(first.hits, 0);

  // 大小写 / 多空白差异仍算同一条
  const second = store.add({
    kind: 'preference',
    scope: 'global',
    text: '  回答尽量简洁  ',
    tags: ['简洁', '风格'],
    dataLevel: 'L2',
    source: 'user',
  });
  assert.equal(second.id, first.id);
  assert.equal(second.hits, 1);
  assert.equal(second.createdAt, first.createdAt);
  assert.ok(second.updatedAt > first.updatedAt);
  assert.equal(second.lastUsedAt, second.updatedAt);
  assert.deepEqual([...second.tags], ['风格', '简洁']);
  assert.equal(second.source, 'user', 'user 来源优先于 auto');
  assert.equal(store.stats().entries, 1);

  // kind 或 scope 不同则视为不同条目
  const otherKind = store.add({ kind: 'site', scope: 'global', text: '回答尽量简洁' });
  assert.notEqual(otherKind.id, first.id);
  const otherScope = store.add({ kind: 'preference', scope: 'https://example.com', text: '回答尽量简洁' });
  assert.notEqual(otherScope.id, first.id);
  assert.equal(store.stats().entries, 3);

  // 再次合并：hits 继续递增；L2 等级不会被降级
  const third = store.add({ kind: 'preference', scope: 'global', text: '回答尽量简洁', dataLevel: 'L1' });
  assert.equal(third.hits, 2);
  assert.equal(third.dataLevel, 'L2');
  assert.equal(store.stats().hits, 2);
});

test('list：按 updatedAt 倒序，支持 kind/scope 过滤与 limit', () => {
  let tick = BASE_TIME;
  const store = createMemoryStore({ now: () => tick += 1000 });
  store.add({ kind: 'preference', text: '偏好条目' });
  store.add({ kind: 'site', scope: 'https://github.com', text: '站点条目' });
  store.add({ kind: 'action', scope: 'https://github.com', text: '操作条目' });
  store.add({ kind: 'site', scope: 'https://example.com', text: '另一站点' });

  const all = store.list();
  assert.equal(all.length, 4);
  assert.deepEqual(all.map(item => item.text), ['另一站点', '操作条目', '站点条目', '偏好条目']);

  assert.deepEqual(store.list({ kind: 'site' }).map(item => item.text), ['另一站点', '站点条目']);
  assert.deepEqual(store.list({ kind: ['preference', 'action'] }).map(item => item.text), ['操作条目', '偏好条目']);
  assert.deepEqual(store.list({ kind: 'bogus' }), []);
  assert.deepEqual(store.list({ scope: 'https://GitHub.com/some/path' }).map(item => item.text), ['操作条目', '站点条目']);
  assert.deepEqual(store.list({ scope: 'https://github.com', kind: 'site' }).map(item => item.text), ['站点条目']);
  assert.equal(store.list({ limit: 2 }).length, 2);
  assert.deepEqual(store.list({ limit: 0 }), []);
  assert.equal(store.list({ limit: 'x' }).length, 4);
});

// ---------------------------------------------------------------------------
// 5. 容量与 LRU 淘汰
// ---------------------------------------------------------------------------

test('容量满按 LRU（lastUsedAt 最旧）淘汰并累计 evictions', () => {
  const clock = createClock(BASE_TIME, 1000);
  const store = createMemoryStore({ maxEntries: 3, now: clock });
  const first = store.add({ kind: 'site', text: 'alpha 关键词' });
  const second = store.add({ kind: 'site', text: 'beta 关键词' });
  const third = store.add({ kind: 'site', text: 'gamma 关键词' });
  assert.deepEqual([first.id, second.id, third.id], ['m1', 'm2', 'm3']);
  assert.equal(store.stats().entries, 3);

  // 召回 m1：lastUsedAt 变为最新 → LRU 最旧变为 m2
  const recalled = store.recall('alpha');
  assert.equal(recalled.entries[0].id, 'm1');
  assert.equal(store.get('m1').hits, 1);

  const fourth = store.add({ kind: 'site', text: 'delta 关键词' });
  assert.equal(fourth.id, 'm4');
  assert.equal(store.get('m2'), null, 'm2 的 lastUsedAt 最旧，应被淘汰');
  assert.ok(store.get('m1'), 'm1 刚被召回，不应被淘汰');
  assert.ok(store.get('m3'));
  assert.equal(store.stats().entries, 3);
  assert.equal(store.stats().evictions, 1);

  // 再写一条：最旧是 m3
  store.add({ kind: 'site', text: 'epsilon 关键词' });
  assert.equal(store.get('m3'), null);
  assert.ok(store.get('m1') && store.get('m4'));
  assert.equal(store.stats().evictions, 2);

  // 满容量时重复 add 只合并递增 hits，不触发淘汰
  const before = store.stats().evictions;
  const merged = store.add({ kind: 'site', text: 'alpha 关键词' });
  assert.equal(merged.id, 'm1');
  assert.equal(merged.hits, 2);
  assert.equal(store.stats().evictions, before);
  assert.equal(store.stats().entries, 3);
});

test('LRU 同 lastUsedAt 时按 createdAt 最旧淘汰', () => {
  const store = createMemoryStore({ maxEntries: 2, now: 5000 });
  store.add({ kind: 'site', text: '一' });
  store.add({ kind: 'site', text: '二' });
  // 固定时钟 → 三条 lastUsedAt 相同，按 createdAt 也无法区分时按 id 小者优先淘汰
  store.add({ kind: 'site', text: '三' });
  assert.equal(store.get('m1'), null);
  assert.ok(store.get('m2') && store.get('m3'));
  assert.equal(store.stats().evictions, 1);
});

// ---------------------------------------------------------------------------
// 6. update / remove / clear
// ---------------------------------------------------------------------------

test('update：重新脱敏校验、不可改 id/createdAt/hits/lastUsedAt、冲突拒绝', () => {
  const clock = createClock(BASE_TIME, 100);
  const store = createMemoryStore({ now: clock });
  const created = store.add({ kind: 'site', scope: 'https://github.com', text: '旧内容', tags: ['旧标签'] });
  store.recall('旧内容');
  const before = store.get(created.id);
  assert.equal(before.hits, 1);

  const updated = store.update(created.id, {
    text: '新内容 password=NewSecret999',
    tags: ['新标签', '新标签', SECRETS.email],
    scope: 'https://gitee.com',
    dataLevel: 'L2',
    // 以下字段应被忽略
    id: 'hacked',
    createdAt: 1,
    hits: 999,
    lastUsedAt: 1,
  });
  assert.ok(!updated.error, JSON.stringify(updated));
  assert.equal(updated.id, created.id);
  assert.equal(updated.createdAt, before.createdAt);
  assert.equal(updated.hits, before.hits);
  assert.equal(updated.lastUsedAt, before.lastUsedAt);
  assert.ok(updated.updatedAt > before.updatedAt);
  assert.equal(updated.scope, 'https://gitee.com');
  assert.equal(updated.dataLevel, 'L2');
  assert.ok(!updated.text.includes('NewSecret999'));
  assert.ok(updated.text.includes('<已脱敏:password#1>'));
  assert.deepEqual(updated.tags.slice(0, 2), ['新标签', '<已脱敏:email#1>']);
  assert.equal(updated.tags.length, 2);

  // 不存在 / 非法 patch
  assert.ok(store.update('m404', { text: 'x' }).error.includes('不存在'));
  assert.equal(typeof store.update(created.id, 'bad').error, 'string');
  assert.equal(typeof store.update(created.id, { text: '' }).error, 'string');
  assert.equal(typeof store.update(created.id, { kind: 'bad' }).error, 'string');

  // 与其它条目重复：拒绝
  const other = store.add({ kind: 'site', scope: 'https://example.com', text: '另一个' });
  const conflict = store.update(other.id, { text: '新内容 password=NewSecret999', scope: 'https://gitee.com', dataLevel: 'L2' });
  assert.ok(conflict.error.includes('重复'), JSON.stringify(conflict));
  assert.equal(store.get(other.id).text, '另一个');
  // 更新为自身相同内容不视为冲突
  const selfUpdate = store.update(other.id, { text: '另一个', tags: ['标签'] });
  assert.ok(!selfUpdate.error);
  assert.deepEqual([...selfUpdate.tags], ['标签']);
});

test('remove / clear：删除、清空与统计口径', () => {
  const store = createMemoryStore({ now: createClock() });
  const a = store.add({ kind: 'preference', text: '偏好一' });
  const b = store.add({ kind: 'site', text: '站点一' });
  const c = store.add({ kind: 'action', text: '操作一' });
  store.recall('偏好一');
  assert.equal(store.stats().recalls, 1);

  assert.equal(store.remove(a.id), true);
  assert.equal(store.remove(a.id), false);
  assert.equal(store.remove('m404'), false);
  assert.equal(store.remove(123), false);
  assert.equal(store.get(a.id), null);

  assert.equal(store.clear(), true);
  assert.deepEqual(store.list(), []);
  assert.equal(store.get(b.id), null);
  assert.equal(store.get(c.id), null);
  const stats = store.stats();
  assert.equal(stats.entries, 0);
  assert.equal(stats.hits, 0);
  assert.equal(stats.totalBytes, 0);
  assert.equal(stats.recalls, 1, 'recalls 为累计值，不随 clear 清零');
  // clear 后仍可继续使用
  assert.equal(store.add({ kind: 'site', text: '新的' }).id, 'm4');
});

// ---------------------------------------------------------------------------
// 7. recall：排序、过滤、预算
// ---------------------------------------------------------------------------

function createRecallFixture() {
  const now = BASE_TIME + 10 * DAY;
  const store = createMemoryStore({ now });
  store.add({ kind: 'preference', scope: 'global', text: '回答保持简洁', tags: ['风格', '简洁'] });
  store.add({ kind: 'site', scope: 'https://github.com', text: '登录入口在右上角', tags: ['入口'] });
  store.add({ kind: 'action', scope: 'global', text: 'github 的 star 按钮在右上角', tags: ['收藏'] });
  store.add({ kind: 'site', scope: 'https://example.com', text: 'example 的登录在首页', tags: ['登录'] });
  return { store, now };
}

test('recall：tag > scope > 关键词排序、默认最多 2 条、text 摘要可注入', () => {
  const { store } = createRecallFixture();

  // 仅匹配 github：scope 条目（2）> 正文条目（1）
  const byGithub = store.recall('github');
  assert.deepEqual(byGithub.entries.map(item => item.kind), ['site', 'action']);
  assert.ok(byGithub.text.includes('[站点@github.com] 登录入口在右上角'));
  assert.ok(byGithub.text.includes('[操作] github 的 star 按钮在右上角'));
  assert.equal(byGithub.tokens, estimateTextTokens(byGithub.text));
  assert.ok(byGithub.tokens <= MEMORY_RECALL_DEFAULT_MAX_TOKENS);
  // 行顺序与 entries 顺序一致
  assert.equal(byGithub.text.split('\n').length, 2);

  // 组合查询：tag 命中（简洁）> scope 命中（github）
  const combined = store.recall('github 简洁', { maxEntries: 5 });
  assert.equal(combined.entries[0].kind, 'preference');
  assert.equal(combined.entries[0].text, '回答保持简洁');
  assert.equal(combined.entries[1].kind, 'site');
  assert.ok(combined.entries.length <= 3);
  // 显式 maxEntries:5 时第三条（正文命中）也进入结果
  assert.ok(combined.entries.some(item => item.kind === 'action'));

  // 默认 maxEntries=2：即使有多条命中（4 条中 3 条命中 github/登录）也只返回 2 条
  const many = store.recall('github 登录', { maxTokens: 400 });
  assert.equal(many.entries.length, MEMORY_RECALL_DEFAULT_ENTRIES);
  assert.equal(MEMORY_RECALL_DEFAULT_ENTRIES, 2);
  const all = store.recall('github 登录', { maxEntries: 10, maxTokens: 400 });
  assert.equal(all.entries.length, 3, 'tag(登录)/scope(github)/正文(github) 三条命中');
  assert.ok(all.entries.every(item => item.text !== '回答保持简洁'), '完全无关的偏好不应被召回');
});

test('recall：hits 加权与时间衰减影响排序', () => {
  // hits：同基础分（均只命中正文关键词），hits 多者排前
  const store = createMemoryStore({ now: BASE_TIME });
  const a = store.add({ kind: 'site', text: 'alpha 说明一' });
  store.add({ kind: 'site', text: 'alpha 说明二' });
  // 让 m2 的 hits 变为 3
  store.add({ kind: 'site', text: 'alpha 说明二' });
  store.add({ kind: 'site', text: 'alpha 说明二' });
  assert.equal(store.get('m2').hits, 2);
  const hitsRanked = store.recall('alpha');
  assert.equal(hitsRanked.entries[0].id, 'm2');
  assert.equal(hitsRanked.entries[1].id, a.id);

  // 时间衰减：同基础分时新条目优先
  let tick = BASE_TIME;
  const decayStore = createMemoryStore({ now: () => tick });
  decayStore.add({ kind: 'site', text: 'beta 旧条目' }); // t = BASE_TIME
  tick += 60 * DAY;
  decayStore.add({ kind: 'site', text: 'beta 新条目' });
  const decayRanked = decayStore.recall('beta', { now: tick });
  assert.equal(decayRanked.entries[0].text, 'beta 新条目');
  assert.equal(decayRanked.entries[1].text, 'beta 旧条目');

  // 可配置权重：关闭时间衰减（decayFloor=1）且调高 hitsWeight 后 hits 主导
  const customStore = createMemoryStore({ now: BASE_TIME, scoring: { decayFloor: 1, hitsWeight: 5 } });
  customStore.add({ kind: 'site', text: 'gamma 一' });
  customStore.add({ kind: 'site', text: 'gamma 二' });
  customStore.add({ kind: 'site', text: 'gamma 二' });
  const customRanked = customStore.recall('gamma');
  assert.equal(customRanked.entries[0].text, 'gamma 二');
});

test('recall：无匹配 / 空查询返回 { entries: [], tokens: 0 }', () => {
  const { store } = createRecallFixture();
  assert.deepEqual(store.recall('zzzz-not-exist'), { entries: [], tokens: 0 });
  assert.deepEqual(store.recall(''), { entries: [], tokens: 0 });
  assert.deepEqual(store.recall('   '), { entries: [], tokens: 0 });
  assert.deepEqual(store.recall(null), { entries: [], tokens: 0 });
  assert.deepEqual(store.recall(undefined), { entries: [], tokens: 0 });
  assert.deepEqual(store.recall('github', { kinds: ['bogus'] }), { entries: [], tokens: 0 });
  assert.deepEqual(store.recall('github', { kinds: ['preference'] }), { entries: [], tokens: 0 });
  // 无匹配不产生命中计数
  assert.equal(store.stats().recalls, 0);
  assert.equal(store.stats().hits, 0);
  // kinds 命中
  const onlyAction = store.recall('github', { kinds: 'action' });
  assert.deepEqual(onlyAction.entries.map(item => item.kind), ['action']);
  const onlySite = store.recall('github', { kinds: ['site'] });
  assert.deepEqual(onlySite.entries.map(item => item.kind), ['site']);
});

test('recall：scope 过滤（精确 scope 与 global 条目）并参与打分', () => {
  const { store } = createRecallFixture();
  const scoped = store.recall('登录', { scope: 'https://github.com', maxEntries: 5 });
  // 该站点的 scope 条目 + global 条目（附加 scope 关键词 github 命中其正文）；其它站点条目被过滤
  assert.deepEqual(scoped.entries.map(item => item.text), ['登录入口在右上角', 'github 的 star 按钮在右上角']);
  assert.ok(scoped.entries.every(item => item.scope === 'https://github.com' || item.scope === 'global'));
  assert.ok(!scoped.entries.some(item => item.scope === 'https://example.com'), '其它站点条目不参与该 scope 召回');

  // global 偏好条目仍可被召回（同样会带入该站点 scope 条目的加权命中）
  const globalScoped = store.recall('简洁', { scope: 'https://github.com' });
  assert.equal(globalScoped.entries[0].scope, 'global');
  assert.equal(globalScoped.entries[0].text, '回答保持简洁', 'tag 命中权重高于 scope 命中');
  assert.ok(globalScoped.entries.every(item => item.scope === 'https://github.com' || item.scope === 'global'));
  assert.ok(!globalScoped.entries.some(item => item.scope === 'https://example.com'));

  // 仅传 scope、query 为空：用 scope 关键词召回该站条目
  const scopeOnly = store.recall('', { scope: 'https://github.com' });
  assert.ok(scopeOnly.entries.length >= 1);
  assert.ok(scopeOnly.entries.every(item => item.scope === 'https://github.com' || item.scope === 'global'));

  // scope 归一化（大小写 / 路径）
  const normalized = store.recall('登录', { scope: 'HTTPS://GitHub.com/login?x=1' });
  assert.ok(normalized.entries.some(item => item.scope === 'https://github.com'));
});

test('recall：maxTokens 约束（默认 120 token，超出裁剪并停止追加）', () => {
  const store = createMemoryStore({ now: BASE_TIME });
  const longText = 'memo 关键说明' + '内容'.repeat(120); // 接近 240 字符上限
  for (let i = 0; i < 5; i++) {
    // 序号放前面：截断后各条仍互不相同
    store.add({ kind: 'preference', text: '第' + i + '条 ' + longText, tags: ['memo'] });
  }

  // 默认 maxTokens=120：2 条加分隔换行也远超 → 只保留第一条并裁剪
  const byDefault = store.recall('memo');
  assert.equal(byDefault.entries.length, 1);
  assert.ok(byDefault.tokens <= MEMORY_RECALL_DEFAULT_MAX_TOKENS);
  assert.equal(byDefault.tokens, estimateTextTokens(byDefault.text));
  assert.ok(byDefault.text.endsWith('…'), '应被截断并补省略号');
  assert.ok(byDefault.text.startsWith('- [偏好] '));

  // 自定义更小预算
  for (const budget of [20, 40, 60, 100]) {
    const limited = store.recall('memo', { maxEntries: 5, maxTokens: budget });
    assert.ok(limited.tokens <= budget, `budget=${budget}，实际 tokens=${limited.tokens}`);
    assert.equal(limited.tokens, estimateTextTokens(limited.text));
    assert.ok(limited.entries.length >= 1);
    assert.ok(limited.entries.length <= 5);
    // 摘要行数不超过返回条目数
    assert.equal(limited.text.split('\n').length, limited.entries.length);
  }

  // 预算极小时返回空结果而不是超预算
  for (const budget of [0, -5, 1, 3]) {
    const tiny = store.recall('memo', { maxTokens: budget });
    if (tiny.entries.length === 0) {
      assert.deepEqual(tiny, { entries: [], tokens: 0 });
    } else {
      assert.ok(tiny.tokens <= budget, `budget=${budget}，实际 tokens=${tiny.tokens}`);
    }
  }

  // 预算充足时两条都完整进入
  const roomy = store.recall('memo', { maxEntries: 5, maxTokens: 1000 });
  assert.equal(roomy.entries.length, 5);
  assert.ok(roomy.tokens <= 1000);
  assert.equal(roomy.tokens, estimateTextTokens(roomy.text));
});

test('recall：maxEntries 硬上限与非法参数回退默认', () => {
  const store = createMemoryStore({ now: BASE_TIME });
  for (let i = 0; i < 25; i++) store.add({ kind: 'site', text: '关键字 条目' + i });
  const defaulted = store.recall('关键字');
  assert.equal(defaulted.entries.length, MEMORY_RECALL_DEFAULT_ENTRIES);
  const clamped = store.recall('关键字', { maxEntries: 1000, maxTokens: 5000 });
  assert.equal(clamped.entries.length, MEMORY_RECALL_HARD_MAX_ENTRIES);
  const invalid = store.recall('关键字', { maxEntries: 'x', maxTokens: 'y' });
  assert.equal(invalid.entries.length, MEMORY_RECALL_DEFAULT_ENTRIES);
  assert.ok(invalid.tokens <= MEMORY_RECALL_DEFAULT_MAX_TOKENS);
  const zero = store.recall('关键字', { maxEntries: 0 });
  assert.equal(zero.entries.length, MEMORY_RECALL_DEFAULT_ENTRIES);
});

test('recall：更新返回条目的 hits/lastUsedAt，未返回条目不受影响', () => {
  let tick = BASE_TIME;
  const store = createMemoryStore({ now: () => tick });
  const hit = store.add({ kind: 'site', text: 'target 关键词' });
  const miss = store.add({ kind: 'site', text: '其它内容' });
  tick += 5000;

  const result = store.recall('target');
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].id, hit.id);
  assert.equal(result.entries[0].hits, 1);
  assert.equal(result.entries[0].lastUsedAt, tick);
  assert.equal(store.get(hit.id).hits, 1);
  assert.equal(store.get(hit.id).lastUsedAt, tick);
  assert.equal(store.get(miss.id).hits, 0);
  assert.equal(store.get(miss.id).lastUsedAt, miss.lastUsedAt);

  store.recall('target');
  store.recall('target');
  assert.equal(store.get(hit.id).hits, 3);
  assert.equal(store.stats().recalls, 3);
  assert.equal(store.stats().hits, 3);
});

// ---------------------------------------------------------------------------
// 8. 落盘与读回
// ---------------------------------------------------------------------------

function readFileBuffer(file) {
  return fs.readFileSync(file);
}

test('落盘/读回：同步加密适配器往返（文件为密文，无明文片段），id/hits/时间字段保持', () => {
  withTempDir(dir => {
    const file = path.join(dir, 'memory.bin');
    const xor = createXorEncryption();
    const clock = createClock(BASE_TIME, 1000);
    const store = createMemoryStore({ file, encryption: xor.encryption, now: clock });

    const first = store.add({
      kind: 'preference',
      scope: 'global',
      text: '输出保持简洁 password=RoundTripSecret',
      tags: ['风格'],
      dataLevel: 'L2',
    });
    const second = store.add({ kind: 'site', scope: 'https://github.com', text: '登录入口在右上角', tags: ['github'] });
    const third = store.add({ kind: 'action', scope: 'https://github.com', text: '收藏按钮在右上角', tags: ['收藏'] });
    store.recall('github 收藏'); // 更新 hits/lastUsedAt，默认不写盘
    assert.equal(store.flush(), true);
    // 三次 add 默认自动落盘 + 一次显式 flush
    assert.equal(store.stats().writes, 4);
    assert.equal(store.stats().persisted, true);
    assert.equal(xor.state.encryptCalls, 4, '三次 add 自动落盘 + 一次 flush');

    // 落盘内容为密文：带魔数前缀，不含明文 JSON 片段与敏感原文
    const raw = readFileBuffer(file);
    assert.ok(raw.length > MEMORY_FILE_MAGIC.length);
    assert.ok(raw.subarray(0, 4).equals(MEMORY_FILE_MAGIC), '应带 PBM1 魔数');
    const text = raw.toString('utf8');
    assert.ok(!text.includes('entries'), '密文不应包含 JSON 字段名');
    assert.ok(!text.includes('RoundTripSecret'), '密文不应包含敏感原文');
    assert.ok(!text.includes('登录入口'), '密文不应包含正文');
    assert.ok(!text.includes('password'), '密文不应包含明文 key');

    // 新实例读回
    const reopened = createMemoryStore({ file, encryption: createXorEncryption().encryption, now: createClock(BASE_TIME + 99999, 1000) });
    const report = reopened.load();
    assert.equal(report.ok, true);
    assert.equal(report.loaded, 3);
    assert.equal(report.skipped, 0);
    assert.equal(report.source, 'encrypted');
    assert.equal(report.warning, '');
    assert.equal(reopened.stats().loadWarning, '');

    const loaded = reopened.list().sort((a, b) => (a.id < b.id ? -1 : 1));
    assert.deepEqual(loaded.map(item => item.id), [first.id, second.id, third.id]);
    const restored = reopened.get(first.id);
    assert.equal(restored.text, first.text);
    assert.ok(restored.text.includes('<已脱敏:password#1>'));
    assert.ok(!restored.text.includes('RoundTripSecret'));
    assert.deepEqual([...restored.tags], ['风格']);
    assert.equal(restored.dataLevel, 'L2');
    assert.equal(restored.source, 'user');
    assert.equal(restored.createdAt, first.createdAt);
    assert.equal(restored.updatedAt, first.updatedAt);
    assert.equal(restored.lastUsedAt, first.lastUsedAt);
    assert.equal(restored.hits, 0);
    assert.equal(reopened.get(second.id).hits, 1);
    assert.equal(reopened.get(third.id).hits, 1);

    // 读回后的 id 计数延续：新条目为 m4
    assert.equal(reopened.add({ kind: 'site', text: '新条目' }).id, 'm4');
    assert.equal(reopened.flush(), true);

    // 再次读回包含 4 条
    const thirdOpen = createMemoryStore({ file, encryption: createXorEncryption().encryption });
    assert.equal(thirdOpen.load().loaded, 4);
  });
});

test('落盘/读回：加密适配器返回字符串（base64）同样可用', () => {
  withTempDir(dir => {
    const file = path.join(dir, 'memory-string.bin');
    const encryption = createStringEncryption();
    const store = createMemoryStore({ file, encryption, now: createClock() });
    store.add({ kind: 'preference', text: '字符串适配器记忆', tags: ['适配器'] });
    assert.equal(store.flush(), true);

    const raw = readFileBuffer(file).toString('utf8');
    assert.ok(raw.startsWith('PBM1ENC64:'), '应为 魔数 + 适配器输出');
    assert.ok(!raw.includes('字符串适配器记忆'));
    assert.ok(!raw.includes('entries'));

    const reopened = createMemoryStore({ file, encryption: createStringEncryption() });
    const report = reopened.load();
    assert.equal(report.ok, true);
    assert.equal(report.loaded, 1);
    assert.equal(reopened.list()[0].text, '字符串适配器记忆');
    assert.deepEqual([...reopened.list()[0].tags], ['适配器']);
  });
});

test('add/update/remove 默认自动落盘；persist:false 不写盘，flush 后才写', () => {
  withTempDir(dir => {
    const file = path.join(dir, 'memory-persist.bin');
    const encryption = createXorEncryption().encryption;
    const store = createMemoryStore({ file, encryption, now: createClock() });

    // add persist:false → 不写盘
    const entry = store.add({ kind: 'site', text: '延迟落盘条目' }, { persist: false });
    assert.equal(fs.existsSync(file), false);
    assert.equal(store.stats().writes, 0);
    assert.equal(store.stats().persisted, false);
    assert.equal(store.stats().entries, 1);
    assert.equal(entry.text, '延迟落盘条目');

    // 使用 persist:false 的其它变更同样不写盘
    store.update(entry.id, { tags: ['延迟'] }, { persist: false });
    store.add({ kind: 'site', text: '第二条' }, { persist: false });
    assert.equal(fs.existsSync(file), false);
    assert.equal(store.stats().writes, 0);

    // flush 后才写盘
    assert.equal(store.flush(), true);
    assert.equal(fs.existsSync(file), true);
    assert.equal(store.stats().writes, 1);
    assert.equal(store.stats().persisted, true);

    // 默认自动落盘：add/update/remove 各写一次
    const auto = store.add({ kind: 'site', text: '自动落盘条目' });
    assert.equal(store.stats().writes, 2);
    const updated = store.update(auto.id, { text: '自动落盘条目改' });
    assert.equal(store.stats().writes, 3);
    assert.ok(!updated.error);
    assert.equal(store.remove(auto.id), true);
    assert.equal(store.stats().writes, 4);
    assert.equal(store.remove(auto.id), false, '删除不存在条目不落盘');
    assert.equal(store.stats().writes, 4);

    // 读回校验最新状态
    const reopened = createMemoryStore({ file, encryption: createXorEncryption().encryption });
    assert.equal(reopened.load().loaded, 2);
    assert.deepEqual(reopened.list().map(item => item.text).sort(), ['延迟落盘条目', '第二条']);
  });
});

test('recall：默认只在内存更新命中计数不写盘，persist:true 才写盘', () => {
  withTempDir(dir => {
    const file = path.join(dir, 'memory-recall-persist.bin');
    const encryption = createXorEncryption().encryption;
    const store = createMemoryStore({ file, encryption, now: createClock() });
    store.add({ kind: 'preference', text: '待召回记忆', tags: ['召回'] });
    assert.equal(store.stats().writes, 1);

    const before = readFileBuffer(file);
    // 默认 persist 未开启：命中计数变化只在内存
    const first = store.recall('召回');
    assert.equal(first.entries.length, 1);
    assert.equal(first.entries[0].hits, 1);
    assert.equal(store.stats().writes, 1);
    assert.ok(readFileBuffer(file).equals(before), 'recall 默认不应写盘');
    assert.equal(store.get(first.entries[0].id).hits, 1, '内存中的 hits 已递增');
    assert.equal(store.stats().hits, 1);

    // persist:false 显式声明也不写盘
    store.recall('召回', { persist: false });
    assert.ok(readFileBuffer(file).equals(before));
    assert.equal(store.stats().writes, 1);

    // persist:true 写盘
    store.recall('召回', { persist: true });
    assert.equal(store.stats().writes, 2);
    assert.ok(!readFileBuffer(file).equals(before));

    // 读回：hits=3 已持久化
    const reopened = createMemoryStore({ file, encryption: createXorEncryption().encryption });
    assert.equal(reopened.load().loaded, 1);
    assert.equal(reopened.list()[0].hits, 3);
  });
});

test('异步加密适配器：载入/落盘返回 Promise，whenReady/load/flush 可等待', async () => {
  await withTempDirAsync(async dir => {
    const file = path.join(dir, 'memory-async.bin');
    const asyncEnc = createAsyncEncryption();
    const store = createMemoryStore({ file, encryption: asyncEnc.encryption, now: createClock() });

    const readyReport = await store.whenReady();
    assert.equal(readyReport.ok, true);
    assert.equal(readyReport.loaded, 0);

    const entry = store.add({ kind: 'preference', text: '异步加密记忆', tags: ['异步'] });
    assert.equal(entry.id, 'm1');
    const flushed = await store.flush();
    assert.equal(flushed, true);
    assert.ok(asyncEnc.state.encryptCalls >= 1);
    assert.ok(store.stats().writes >= 2, 'add 自动落盘 + flush 显式落盘');
    assert.equal(store.stats().persisted, true);
    assert.ok(fs.existsSync(file));
    assert.ok(readFileBuffer(file).subarray(0, 4).equals(MEMORY_FILE_MAGIC));
    assert.ok(!readFileBuffer(file).toString('utf8').includes('异步加密记忆'));

    // 异步载入：load() 返回 Promise
    const reopened = createMemoryStore({ file, encryption: createAsyncEncryption().encryption });
    const pending = reopened.load();
    assert.equal(typeof pending.then, 'function');
    const report = await pending;
    assert.equal(report.ok, true);
    assert.equal(report.loaded, 1);
    assert.equal(report.source, 'encrypted');
    assert.equal(reopened.get('m1').text, '异步加密记忆');

    // 异步载入未完成前 add → 写盘会等待载入完成，不会覆盖旧数据
    const reopened2 = createMemoryStore({ file, encryption: createAsyncEncryption().encryption });
    const secondAdd = reopened2.add({ kind: 'site', text: '第二条' });
    const secondFlush = await reopened2.flush();
    assert.equal(secondFlush, true);
    assert.ok(!secondAdd.error);
    const finalCheck = createMemoryStore({ file, encryption: createAsyncEncryption().encryption });
    const finalReport = await finalCheck.load();
    assert.equal(finalReport.loaded, 2);
  });
});

// ---------------------------------------------------------------------------
// 9. 明文落盘限制（无加密适配器）
// ---------------------------------------------------------------------------

test('无加密适配器：含 L2 条目拒绝明文落盘（saveWarning，不静默降级）；仅 L1 才允许明文', () => {
  withTempDir(dir => {
    const file = path.join(dir, 'memory-plain.json');
    const store = createMemoryStore({ file, now: createClock() });

    // preference 默认 L2：入库成功（内存），但拒绝落盘
    const pref = store.add({ kind: 'preference', text: '用户偏好 password=PlainSecret1' });
    assert.ok(!pref.error);
    assert.equal(pref.dataLevel, 'L2');
    assert.equal(fs.existsSync(file), false, '不应写入明文文件');
    assert.equal(store.stats().saveWarning, MEMORY_SAVE_BLOCKED_WARNING);
    assert.equal(store.stats().storageWarning, MEMORY_SAVE_BLOCKED_WARNING);
    assert.equal(store.stats().lastWriteError, MEMORY_SAVE_BLOCKED_WARNING);
    assert.equal(store.stats().persisted, false);
    assert.equal(store.stats().writes, 0);

    // 再 flush 仍拒绝
    assert.equal(store.flush(), false);
    assert.equal(fs.existsSync(file), false);

    // 即便同时存在 L1 条目，只要有 L2 就整体拒绝明文
    store.add({ kind: 'site', text: '站点公开知识' });
    assert.equal(store.flush(), false);
    assert.equal(fs.existsSync(file), false);

    // 移除 L2 条目后，仅剩 L1 → 允许明文落盘，并记录 encryption: 'none'
    assert.equal(store.remove(pref.id), true);
    assert.equal(store.flush(), true);
    assert.equal(fs.existsSync(file), true);
    assert.equal(store.stats().saveWarning, '');
    assert.equal(store.stats().storageWarning, '');
    const rawText = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(rawText);
    assert.equal(parsed.version, MEMORY_FILE_VERSION);
    assert.equal(parsed.encryption, 'none');
    assert.equal(typeof parsed.savedAt, 'number');
    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.entries[0].dataLevel, 'L1');
    assert.equal(parsed.entries[0].text, '站点公开知识');
    assert.ok(!rawText.includes('PlainSecret1'));

    // 无加密读回明文文件
    const reopened = createMemoryStore({ file, now: createClock() });
    const report = reopened.load();
    assert.equal(report.ok, true);
    assert.equal(report.loaded, 1);
    assert.equal(report.source, 'plain');
    assert.equal(reopened.list()[0].text, '站点公开知识');

    // 读回后再加 L2 条目 → 再次拒绝写盘，原文件保持不变
    const before = readFileBuffer(file);
    reopened.add({ kind: 'preference', text: '新的敏感偏好' });
    assert.equal(reopened.flush(), false);
    assert.ok(readFileBuffer(file).equals(before), '拒绝落盘时不应改动已有文件');
    assert.equal(reopened.stats().saveWarning, MEMORY_SAVE_BLOCKED_WARNING);

    // 手工挑选 L1 的条目可写
    assert.equal(reopened.remove(reopened.list().find(item => item.kind === 'preference').id), true);
    assert.equal(reopened.flush(), true);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).encryption, 'none');
  });
});

test('无加密适配器：读入含 L2 的旧明文文件后同样拒绝继续明文落盘', () => {
  withTempDir(dir => {
    const file = path.join(dir, 'legacy-l2.json');
    const now = BASE_TIME;
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      savedAt: now,
      encryption: 'none',
      entries: [{
        id: 'm1', kind: 'preference', scope: 'global', text: '旧数据 password=LegacyPass2',
        tags: ['旧'], dataLevel: 'L2', source: 'user', createdAt: now, updatedAt: now, hits: 0, lastUsedAt: now,
      }],
    }), 'utf8');

    const store = createMemoryStore({ file, now: createClock() });
    const report = store.load();
    assert.equal(report.ok, true);
    assert.equal(report.loaded, 1);
    assert.equal(report.source, 'plain');
    const entry = store.list()[0];
    assert.equal(entry.dataLevel, 'L2');
    assert.ok(!entry.text.includes('LegacyPass2'), '载入时应重新脱敏');

    const before = readFileBuffer(file);
    assert.equal(store.flush(), false);
    assert.equal(store.stats().saveWarning, MEMORY_SAVE_BLOCKED_WARNING);
    assert.ok(readFileBuffer(file).equals(before), '含 L2 的明文文件不应被覆盖为新的明文');
  });
});

// ---------------------------------------------------------------------------
// 10. 降级 / 损坏 / 隔离
// ---------------------------------------------------------------------------

test('加密文件缺少适配器：保留原文件不隔离，记录 loadWarning，空存储可继续使用', () => {
  withTempDir(dir => {
    const file = path.join(dir, 'memory-enc.bin');
    const xor = createXorEncryption();
    const writer = createMemoryStore({ file, encryption: xor.encryption, now: createClock() });
    writer.add({ kind: 'site', text: '加密站点记忆' });
    assert.equal(writer.flush(), true);
    const before = readFileBuffer(file);

    // 无加密适配器打开：跳过载入但保留原文件
    const reader = createMemoryStore({ file, now: createClock() });
    const report = reader.load();
    assert.equal(report.ok, false);
    assert.equal(report.source, 'encrypted');
    assert.equal(report.warning, MEMORY_ENCRYPTION_UNAVAILABLE_WARNING);
    assert.equal(report.loaded, 0);
    assert.equal(reader.stats().entries, 0);
    assert.equal(reader.stats().loadWarning, MEMORY_ENCRYPTION_UNAVAILABLE_WARNING);
    assert.equal(reader.stats().storageWarning, MEMORY_ENCRYPTION_UNAVAILABLE_WARNING);
    assert.deepEqual(reader.list(), []);
    assert.ok(fs.existsSync(file), '原加密文件应保留');
    assert.ok(readFileBuffer(file).equals(before));
    assert.equal(fs.existsSync(file + '.corrupt'), false, '不应隔离为 .corrupt');

    // 加密适配器恢复后仍可完整读回
    const recovered = createMemoryStore({ file, encryption: createXorEncryption().encryption });
    const recoveredReport = recovered.load();
    assert.equal(recoveredReport.ok, true);
    assert.equal(recoveredReport.loaded, 1);
    assert.equal(recovered.list()[0].text, '加密站点记忆');
  });
});

test('损坏文件隔离为 .corrupt 后空存储启动，可继续 add/flush', () => {
  withTempDir(dir => {
    const file = path.join(dir, 'memory-corrupt.bin');
    fs.writeFileSync(file, 'not-json{{{broken', 'utf8');
    fs.writeFileSync(file + '.corrupt', 'stale-backup', 'utf8');

    const store = createMemoryStore({ file, now: createClock() });
    const report = store.load();
    assert.equal(report.ok, false);
    assert.equal(report.source, 'corrupt');
    assert.equal(report.warning, MEMORY_CORRUPT_WARNING);
    assert.equal(report.loaded, 0);
    assert.equal(store.stats().entries, 0);
    assert.equal(store.stats().loadWarning, MEMORY_CORRUPT_WARNING);
    assert.equal(store.stats().storageWarning, MEMORY_CORRUPT_WARNING);
    // 损坏文件被移走，内容保存在 .corrupt（覆盖旧备份）
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.readFileSync(file + '.corrupt', 'utf8'), 'not-json{{{broken');

    // 空存储可继续添加并落盘（L1 明文）
    const added = store.add({ kind: 'site', text: '隔离后的新记忆' });
    assert.ok(!added.error);
    assert.ok(fs.existsSync(file));
    assert.equal(store.stats().storageWarning, '', '成功落盘后告警清零');
    assert.equal(store.stats().loadWarning, '');
    const reopened = createMemoryStore({ file });
    assert.equal(reopened.load().loaded, 1);
    assert.equal(reopened.list()[0].text, '隔离后的新记忆');
  });
});

test('加密文件损坏 / 解密失败同样隔离为 .corrupt', () => {
  withTempDir(dir => {
    // 场景一：带魔数的垃圾数据，XOR 解密后不是合法 JSON
    const fileA = path.join(dir, 'enc-corrupt-a.bin');
    fs.writeFileSync(fileA, Buffer.concat([MEMORY_FILE_MAGIC, Buffer.from('garbage-not-json')]));
    const storeA = createMemoryStore({ file: fileA, encryption: createXorEncryption().encryption });
    const reportA = storeA.load();
    assert.equal(reportA.ok, false);
    assert.equal(reportA.warning, MEMORY_CORRUPT_WARNING);
    assert.equal(fs.existsSync(fileA), false);
    assert.ok(fs.existsSync(fileA + '.corrupt'));

    // 场景二：适配器 decrypt 直接抛错
    const fileB = path.join(dir, 'enc-corrupt-b.bin');
    fs.writeFileSync(fileB, Buffer.concat([MEMORY_FILE_MAGIC, Buffer.from('whatever')]));
    const throwing = {
      encrypt: text => Buffer.from(text),
      decrypt() { throw new Error('decrypt failed'); },
    };
    const storeB = createMemoryStore({ file: fileB, encryption: throwing });
    const reportB = storeB.load();
    assert.equal(reportB.ok, false);
    assert.equal(reportB.warning, MEMORY_CORRUPT_WARNING);
    assert.ok(fs.existsSync(fileB + '.corrupt'));
    // 可继续写入 → 用损坏适配器写入后读回需可解密，这里换回正常适配器重新落盘
    storeB.dispose();
    const storeC = createMemoryStore({ file: fileB, encryption: createXorEncryption().encryption });
    storeC.load();
    storeC.add({ kind: 'site', text: '恢复后的记忆' });
    assert.equal(storeC.flush(), true);
    const storeD = createMemoryStore({ file: fileB, encryption: createXorEncryption().encryption });
    assert.equal(storeD.load().loaded, 1);
  });

  withTempDirAsync(async dir => {
    // 场景三：异步 decrypt 失败
    const file = path.join(dir, 'enc-corrupt-async.bin');
    fs.writeFileSync(file, Buffer.concat([MEMORY_FILE_MAGIC, Buffer.from('data')]));
    const asyncBad = {
      async encrypt(text) { return Buffer.from(text); },
      async decrypt() { throw new Error('async decrypt failed'); },
    };
    const store = createMemoryStore({ file, encryption: asyncBad });
    const report = await store.whenReady();
    assert.equal(report.ok, false);
    assert.equal(report.warning, MEMORY_CORRUPT_WARNING);
    assert.ok(fs.existsSync(file + '.corrupt'));
    assert.equal(fs.existsSync(file), false);
  });
});

test('载入重新脱敏校验：旧明文文件中的敏感原文被替换，非法条目被跳过', () => {
  withTempDir(dir => {
    const file = path.join(dir, 'legacy-plain.json');
    const now = BASE_TIME;
    const legacy = {
      version: 1,
      savedAt: now,
      encryption: 'none',
      entries: [
        {
          id: 'm5', kind: 'site', scope: 'https://github.com', text: '旧站点密码 password=LegacySecret999 邮箱 legacy@example.com',
          tags: ['legacy@example.com', '旧标签'], dataLevel: 'L1', source: 'user',
          createdAt: now - 1000, updatedAt: now - 500, hits: 2, lastUsedAt: now - 200,
        },
        { kind: 'bad-kind', text: '非法 kind' },
        { kind: 'site', text: '' },
        'garbage',
        { id: 'm6', kind: 'action', scope: 'https://github.com', text: '旧操作' },
        // 与 m5 重复（重新脱敏后文本相同）→ 跳过
        { id: 'm7', kind: 'site', scope: 'https://github.com', text: '旧站点密码 password=LegacySecret999 邮箱 legacy@example.com' },
      ],
    };
    fs.writeFileSync(file, JSON.stringify(legacy), 'utf8');

    const store = createMemoryStore({ file, now: createClock(BASE_TIME, 10) });
    const report = store.load();
    assert.equal(report.ok, true);
    assert.equal(report.source, 'plain');
    assert.equal(report.loaded, 2);
    assert.equal(report.skipped, 4);

    const entries = store.list().sort((a, b) => (a.id < b.id ? -1 : 1));
    assert.deepEqual(entries.map(item => item.id), ['m5', 'm6']);
    const restored = store.get('m5');
    assert.ok(!restored.text.includes('LegacySecret999'), restored.text);
    assert.ok(!restored.text.includes('legacy@example.com'), restored.text);
    assert.ok(restored.text.includes('<已脱敏:password#1>'));
    assert.ok(restored.text.includes('<已脱敏:email#1>'));
    assert.deepEqual([...restored.tags], ['<已脱敏:email#1>', '旧标签']);
    assert.equal(restored.createdAt, now - 1000);
    assert.equal(restored.updatedAt, now - 500);
    assert.equal(restored.hits, 2);
    assert.equal(restored.lastUsedAt, now - 200);
    assert.equal(restored.dataLevel, 'L1');
    // 旧文件里没有 createdAt 的条目用当前时间补齐
    assert.equal(store.get('m6').createdAt, BASE_TIME - 10 + 10);
    // id 计数延续 m5 → 下一条为 m7
    assert.equal(store.add({ kind: 'site', text: '新增' }).id, 'm7');
  });
});

test('载入：超过 maxEntries 时保留最近使用条目；重复 id 重新分配', () => {
  withTempDir(dir => {
    const file = path.join(dir, 'overflow.json');
    const now = BASE_TIME;
    const entries = [];
    for (let i = 0; i < 5; i++) {
      entries.push({
        id: 'm' + (i + 1), kind: 'site', scope: 'global', text: '条目' + i, tags: [],
        dataLevel: 'L1', source: 'user', createdAt: now, updatedAt: now, hits: 0, lastUsedAt: now + i * 1000,
      });
    }
    // 重复 id：第二条与第一条同 id
    entries.push({
      id: 'm1', kind: 'site', scope: 'global', text: '重复 id 条目', tags: [],
      dataLevel: 'L1', source: 'user', createdAt: now, updatedAt: now, hits: 0, lastUsedAt: now + 9000,
    });
    fs.writeFileSync(file, JSON.stringify({ version: 1, encryption: 'none', entries }), 'utf8');

    const store = createMemoryStore({ file, maxEntries: 3, now: createClock() });
    const report = store.load();
    assert.equal(report.ok, true);
    assert.equal(report.loaded, 3);
    assert.ok(report.skipped >= 3);
    assert.equal(store.stats().entries, 3);
    // 保留的是 lastUsedAt 最晚的三条：条目3、条目4、重复 id 条目
    const texts = store.list().map(item => item.text).sort();
    assert.deepEqual(texts, ['条目3', '条目4', '重复 id 条目'].sort());
    const ids = store.list().map(item => item.id).sort();
    assert.equal(new Set(ids).size, 3, 'id 应唯一');
    // 被保留的 id 沿用原值（m4/m5 与重复出现但保留的 m1）；被丢弃条目的 id 不复用为计数依据
    assert.deepEqual(ids, ['m1', 'm4', 'm5']);
    // 之后新增按已保留 id 的最大序号 + 1 递增
    assert.equal(store.add({ kind: 'site', text: '载入后新增' }).id, 'm6');
  });
});

// ---------------------------------------------------------------------------
// 11. stats / dispose / 零定时器
// ---------------------------------------------------------------------------

test('stats：字段完整，byKind/byDataLevel/hits/totalBytes/evictions/recalls 口径正确', () => {
  const store = createMemoryStore({ maxEntries: 4, maxTextLength: 100, now: createClock() });
  store.add({ kind: 'preference', text: '偏好' });
  store.add({ kind: 'site', scope: 'https://github.com', text: '站点' });
  store.add({ kind: 'site', scope: 'https://github.com', text: '站点二' });
  store.add({ kind: 'action', scope: 'https://github.com', text: '操作' });
  store.recall('偏好'); // 刷新偏好条目的 lastUsedAt，使其不成为 LRU 最旧
  store.add({ kind: 'site', text: '触发淘汰' }); // 满 → 淘汰 lastUsedAt 最旧的「站点」
  store.recall('站点二');
  store.recall('不存在');

  const stats = store.stats();
  assert.equal(stats.entries, 4);
  assert.deepEqual(stats.byKind, { preference: 1, site: 2, action: 1 });
  assert.deepEqual(stats.byDataLevel, { L1: 3, L2: 1 });
  assert.equal(stats.maxEntries, 4);
  assert.equal(stats.maxTextLength, 100);
  assert.equal(stats.evictions, 1);
  assert.equal(stats.recalls, 2);
  assert.equal(stats.hits, 2);
  assert.ok(stats.totalBytes > 0);
  assert.equal(stats.file, '');
  assert.equal(stats.encryption, 'none');
  assert.equal(stats.persisted, false);
  assert.equal(stats.writes, 0);
  assert.equal(stats.saveWarning, '');
  assert.equal(stats.loadWarning, '');
  assert.equal(stats.storageWarning, '');
  assert.equal(stats.disposed, false);

  // 空存储
  const empty = createMemoryStore().stats();
  assert.equal(empty.entries, 0);
  assert.deepEqual(empty.byKind, { preference: 0, site: 0, action: 0 });
  assert.deepEqual(empty.byDataLevel, { L1: 0, L2: 0 });
  assert.equal(empty.maxEntries, MEMORY_MAX_ENTRIES);
  assert.equal(empty.maxTextLength, MEMORY_TEXT_MAX);
  assert.equal(empty.totalBytes, 0);
  assert.equal(empty.hits, 0);
});

test('createMemoryStore：非法参数回退默认，非法加密适配器抛 TypeError', () => {
  const fallback = createMemoryStore({ maxEntries: 0, maxTextLength: -5, now: 'bad' });
  assert.equal(fallback.stats().maxEntries, MEMORY_MAX_ENTRIES);
  assert.equal(fallback.stats().maxTextLength, MEMORY_TEXT_MAX);
  const entry = fallback.add({ kind: 'site', text: '默认参数' });
  assert.ok(typeof entry.createdAt === 'number' && entry.createdAt > 0);

  const small = createMemoryStore({ maxEntries: 2, maxTextLength: 8 });
  assert.equal(small.stats().maxEntries, 2);
  const short = small.add({ kind: 'site', text: '一二三四五六七八九十' });
  assert.equal(short.text.length, 8);
  assert.ok(short.text.endsWith('…'));

  assert.doesNotThrow(() => createMemoryStore(null));
  assert.doesNotThrow(() => createMemoryStore('bad'));
  assert.throws(() => createMemoryStore({ encryption: {} }), TypeError);
  assert.throws(() => createMemoryStore({ encryption: { encrypt() {} } }), TypeError);
  assert.throws(() => createMemoryStore({ encryption: { encrypt: 1, decrypt: 2 } }), TypeError);
});

test('dispose：释放后写操作安全失败、读取仍可用、不再落盘', () => {
  withTempDir(dir => {
    const file = path.join(dir, 'memory-dispose.bin');
    const encryption = createXorEncryption().encryption;
    const store = createMemoryStore({ file, encryption, now: createClock() });
    const created = store.add({ kind: 'site', text: '释放前条目' });
    assert.equal(store.stats().writes, 1);
    const bytesBefore = readFileBuffer(file);

    store.dispose();
    store.dispose(); // 幂等

    assert.deepEqual(store.add({ kind: 'site', text: '释放后新增' }), { error: MEMORY_DISPOSED_ERROR });
    assert.deepEqual(store.update(created.id, { text: 'x' }), { error: MEMORY_DISPOSED_ERROR });
    assert.equal(store.remove(created.id), false);
    assert.equal(store.clear(), false);
    assert.equal(store.flush(), false);
    assert.deepEqual(store.recall('释放前'), { entries: [], tokens: 0 });

    // 只读接口仍可安全返回快照
    assert.equal(store.get(created.id).text, '释放前条目');
    assert.equal(store.list().length, 1);
    const stats = store.stats();
    assert.equal(stats.disposed, true);
    assert.equal(stats.persisted, false);
    assert.equal(stats.entries, 1, 'dispose 不改变已有条目');
    assert.equal(stats.writes, 1);
    assert.ok(readFileBuffer(file).equals(bytesBefore), 'dispose 后不应再写盘');
  });
});

test('dispose 在异步载入完成前调用：不再载入条目', async () => {
  await withTempDirAsync(async dir => {
    const file = path.join(dir, 'memory-dispose-async.bin');
    const asyncEnc = createAsyncEncryption();
    const writer = createMemoryStore({ file, encryption: asyncEnc.encryption });
    writer.add({ kind: 'site', text: '异步载入条目' });
    await writer.flush();

    // 新实例复用同一密钥方案的异步适配器：载入在读盘后异步解密
    const readerEnc = createAsyncEncryption();
    const store = createMemoryStore({ file, encryption: readerEnc.encryption });
    store.dispose();
    const report = await store.whenReady();
    assert.equal(report.ok, true);
    assert.equal(report.loaded, 0);
    assert.equal(store.stats().entries, 0);
    assert.equal(store.add({ kind: 'site', text: 'x' }).error, MEMORY_DISPOSED_ERROR);
  });
});

test('零定时器/零监听：内存与文件模式操作前后活动资源不变，子进程残留定时器为 0', () => {
  const countActive = () => {
    const resources = typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo() : [];
    return resources.filter(name => name === 'Timeout' || name === 'Immediate').length;
  };
  const before = countActive();
  withTempDir(dir => {
    const file = path.join(dir, 'memory-idle.bin');
    const encryption = createXorEncryption().encryption;
    const memoryStore = createMemoryStore({ now: createClock() });
    memoryStore.add({ kind: 'preference', text: '内存模式条目' });
    memoryStore.recall('内存');
    memoryStore.dispose();

    const fileStore = createMemoryStore({ file, encryption, now: createClock() });
    fileStore.add({ kind: 'site', text: '文件模式条目' });
    fileStore.recall('文件');
    fileStore.flush();
    fileStore.dispose();
  });
  assert.equal(countActive(), before, '本进程不应创建任何定时器');
  assert.equal(before, 0, '测试进程本身不应有残留 Timeout/Immediate');

  // 子进程：完整生命周期结束后无残留 Timeout/Immediate 句柄
  const script = `
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { createMemoryStore } = require(${JSON.stringify(MODULE_PATH)});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-memory-idle-'));
    const file = path.join(dir, 'idle.bin');
    const encryption = {
      encrypt: text => Buffer.from(String(text), 'utf8'),
      decrypt: input => (Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8')).toString('utf8'),
    };
    const memory = createMemoryStore();
    memory.add({ kind: 'preference', text: '偏好' });
    memory.recall('偏好');
    memory.dispose();
    const stored = createMemoryStore({ file, encryption });
    stored.add({ kind: 'site', scope: 'https://github.com', text: '站点知识' });
    stored.add({ kind: 'action', text: '常用操作' });
    stored.recall('github');
    stored.flush();
    stored.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
    const timers = process.getActiveResourcesInfo().filter(name => name === 'Timeout' || name === 'Immediate');
    process.stdout.write(JSON.stringify({ timers: timers.length, active: timers }));
  `;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 20000 });
  assert.equal(child.status, 0, '子进程应正常退出：' + child.stderr);
  const output = JSON.parse(child.stdout.trim().split('\n').pop());
  assert.equal(output.timers, 0, '子进程不应有残留 Timeout/Immediate：' + JSON.stringify(output.active));
});

// ---------------------------------------------------------------------------
// 12. 大数据量性能
// ---------------------------------------------------------------------------

test('性能：500 条 add + recall 合理（recall < 100ms，容量自动封顶 200）', () => {
  const store = createMemoryStore({ now: BASE_TIME });
  const topics = ['github 登录', '淘宝 下单', '京东 优惠券', '知乎 收藏', '微博 发帖', 'bilibili 弹幕', '百度 搜索', '微信 网页版'];
  const kinds = ['preference', 'site', 'action'];

  const addStart = performance.now();
  for (let i = 0; i < 500; i++) {
    store.add({
      kind: kinds[i % 3],
      scope: i % 2 ? 'https://site' + (i % 50) + '.com' : 'global',
      text: '第' + i + '条记忆 ' + topics[i % topics.length] + ' 常用操作流程说明 password=p' + i,
      tags: ['tag' + (i % 20), topics[i % topics.length].split(' ')[0]],
    }, { persist: false });
  }
  const addMs = performance.now() - addStart;
  assert.equal(store.stats().entries, MEMORY_MAX_ENTRIES, '容量应封顶 200');
  assert.equal(store.stats().evictions, 300);

  const recallStart = performance.now();
  const result = store.recall('github 登录 流程');
  const recallMs = performance.now() - recallStart;
  assert.ok(result.entries.length >= 1 && result.entries.length <= MEMORY_RECALL_DEFAULT_ENTRIES);
  assert.ok(result.tokens <= MEMORY_RECALL_DEFAULT_MAX_TOKENS);
  assert.ok(result.text.includes('github'));
  for (const entry of result.entries) assertNoSecretRaw(entry.text, '大数据量 recall');
  assert.ok(recallMs < 100, `recall 200 条记忆应 < 100ms，实际 ${recallMs.toFixed(1)}ms`);
  assert.ok(addMs < 3000, `500 条 add 应 < 3000ms（宽松断言），实际 ${addMs.toFixed(1)}ms`);

  // 连续召回稳定在毫秒级
  const loopStart = performance.now();
  for (let i = 0; i < 50; i++) store.recall('淘宝 下单 流程');
  const loopMs = performance.now() - loopStart;
  assert.ok(loopMs < 500, `50 次 recall 应 < 500ms，实际 ${loopMs.toFixed(1)}ms`);
});
