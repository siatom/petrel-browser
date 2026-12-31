'use strict';

// S9 审计日志（src/main/agent-audit.js）单测：纯 Node，无需 electron。
// 覆盖：白名单与脱敏、容量淘汰、组合检索与分页、JSON/CSV 导出转义、明文/加密/异步加密持久化、
// 损坏隔离、去抖合并落盘、纯内存模式零定时器、clear/flush/whenReady。

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createAuditLog,
  createAuditEntry,
  normalizeAuditOrigin,
  AUDIT_KINDS,
  AUDIT_DECISIONS,
  AUDIT_OUTCOMES,
  AUDIT_GRANT_SCOPES,
  AUDIT_CSV_COLUMNS,
  AUDIT_FILE_VERSION,
  AUDIT_CORRUPT_WARNING,
  AUDIT_MAX_TEXT_LENGTH,
} = require('../src/main/agent-audit');
const { PERF_BUDGET } = require('../src/shared/agent-perf-budget');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function createClock(start = 1000, step = 10) {
  let current = start - step;
  return () => {
    current += step;
    return current;
  };
}

function sequenceClock(values) {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)];
}

// 同步加密适配器：XOR 后返回 Buffer（decrypt 接受 Buffer 或字符串）。
function createXorAdapter() {
  const KEY = 0x5a;
  const state = { encryptCalls: 0, decryptCalls: 0 };
  const encryption = {
    encrypt(text) {
      state.encryptCalls += 1;
      return Buffer.from(String(text), 'utf8').map(byte => byte ^ KEY);
    },
    decrypt(input) {
      state.decryptCalls += 1;
      const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
      return buffer.map(byte => byte ^ KEY).toString('utf8');
    },
  };
  return { state, encryption };
}

// 同步加密适配器：返回字符串（'ENC64:' + base64），验证 string 返回值路径。
function createBase64Adapter() {
  const encryption = {
    encrypt(text) {
      return 'ENC64:' + Buffer.from(String(text), 'utf8').toString('base64');
    },
    decrypt(input) {
      const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
      if (!text.startsWith('ENC64:')) throw new Error('bad magic');
      return Buffer.from(text.slice('ENC64:'.length), 'base64').toString('utf8');
    },
  };
  return encryption;
}

// 异步加密适配器：encrypt / decrypt 均返回 Promise。
function createAsyncAdapter() {
  const xor = createXorAdapter();
  const state = { encryptCalls: 0, decryptCalls: 0 };
  const encryption = {
    encrypt(text) {
      state.encryptCalls += 1;
      return Promise.resolve().then(() => xor.encryption.encrypt(text));
    },
    decrypt(input) {
      state.decryptCalls += 1;
      return Promise.resolve().then(() => xor.encryption.decrypt(input));
    },
  };
  return { state, encryption };
}

// 测试用 RFC4180 CSV 解析器（支持带引号字段内的逗号、双写引号与换行）。
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (inQuotes) {
      if (ch === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index += 1;
        continue;
      }
      field += ch;
      index += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      index += 1;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      index += 1;
      continue;
    }
    if (ch === '\r' && text[index + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      index += 2;
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      index += 1;
      continue;
    }
    field += ch;
    index += 1;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function rowToObject(row) {
  const out = {};
  AUDIT_CSV_COLUMNS.forEach((column, index) => { out[column] = row[index]; });
  return out;
}

function listTmpFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.includes('.tmp'));
}

// ---------------------------------------------------------------------------
// 1. 常量与 createAuditEntry
// ---------------------------------------------------------------------------

function testConstants() {
  assert.deepStrictEqual([...AUDIT_KINDS], ['action', 'egress', 'tool', 'budget', 'system']);
  assert.deepStrictEqual([...AUDIT_DECISIONS], ['allow', 'confirm', 'deny', 'redact', 'allowed', 'denied']);
  assert.deepStrictEqual([...AUDIT_OUTCOMES], ['allowed', 'denied', 'timeout', 'executed', 'error', 'blocked', 'redacted', 'skipped']);
  assert.deepStrictEqual([...AUDIT_GRANT_SCOPES], ['once', 'session-site', 'site-rule']);
  assert.deepStrictEqual([...AUDIT_CSV_COLUMNS], [
    'id', 'ts', 'isoTime', 'kind', 'tool', 'risk', 'dataLevel', 'egressLevel', 'categories', 'origin',
    'decision', 'reason', 'outcome', 'grantScope', 'durationMs', 'tokens', 'error', 'summary',
  ]);
  assert.ok(Object.isFrozen(AUDIT_KINDS));
  assert.strictEqual(AUDIT_FILE_VERSION, 1);
  assert.strictEqual(AUDIT_MAX_TEXT_LENGTH, 200);
}

function testCreateAuditEntry() {
  const input = {
    kind: 'action', tool: 'click_element', risk: 'R2', origin: 'https://example.com/a?b=1', summary: 'password=hunter2',
  };
  const entry = createAuditEntry(input, 12345);
  assert.deepStrictEqual(Object.keys(entry), ['ts', 'kind', 'tool', 'risk', 'origin', 'summary']);
  assert.strictEqual(entry.ts, 12345);
  assert.strictEqual(entry.origin, 'https://example.com');
  assert.ok(!('id' in entry), 'createAuditEntry 不分配 id');
  assert.ok(!JSON.stringify(entry).includes('hunter2'));
  assert.ok(entry.summary.includes('<已脱敏:password#1>'));

  const fromFn = createAuditEntry({ kind: 'egress' }, () => 777);
  assert.strictEqual(fromFn.ts, 777);
  assert.strictEqual(fromFn.kind, 'egress');

  // 非对象入参安全回退为默认 kind。
  const empty = createAuditEntry(null, 5);
  assert.deepStrictEqual(Object.keys(empty), ['ts', 'kind']);
  assert.strictEqual(empty.kind, 'system');

  // record 与 createAuditEntry 规范化一致（仅多 id）。
  const log = createAuditLog({ now: () => 12345 });
  const stored = log.record(input);
  assert.deepStrictEqual(stored, { id: 1, ...entry });
}

// ---------------------------------------------------------------------------
// 2. 白名单、未知字段丢弃、副本隔离
// ---------------------------------------------------------------------------

function testRecordWhitelistAndCopy() {
  const clock = createClock(1_000_000, 5);
  const log = createAuditLog({ now: clock });
  const stored = log.record({
    kind: 'action',
    tool: 'click_element',
    risk: 'R2',
    dataLevel: 'L0',
    egressLevel: 'L1',
    categories: ['formValues', 'network'],
    origin: 'https://example.com/page?x=1',
    decision: 'confirm',
    reason: 'tool-default',
    outcome: 'allowed',
    grantScope: 'once',
    durationMs: 42,
    tokens: { input: 1200, output: 340, estimated: true },
    error: 'network timeout',
    summary: '点击提交按钮',
    args: { password: 'hunter2' },
    result: 'raw result body',
    pageText: '机密页面正文',
    unknownField: true,
    prompt: 'system prompt text',
  });

  assert.deepStrictEqual(Object.keys(stored), [
    'id', 'ts', 'kind', 'tool', 'risk', 'dataLevel', 'egressLevel', 'categories', 'origin',
    'decision', 'reason', 'outcome', 'grantScope', 'durationMs', 'tokens', 'error', 'summary',
  ]);
  assert.strictEqual(stored.id, 1);
  assert.strictEqual(stored.ts, 1_000_000);
  assert.strictEqual(stored.origin, 'https://example.com');
  assert.strictEqual(stored.summary, '点击提交按钮');

  const serialized = JSON.stringify(stored);
  for (const rawText of ['hunter2', 'raw result body', '机密页面正文', 'unknownField', 'prompt']) {
    assert.ok(!serialized.includes(rawText), '未知字段/原文不应入库：' + rawText);
  }

  // 返回值是副本：修改不影响内部存储。
  stored.categories.push('clipboard');
  stored.tokens.input = 999;
  stored.summary = '被篡改';
  const fetched = log.query().items[0];
  assert.deepStrictEqual(fetched.categories, ['formValues', 'network']);
  assert.deepStrictEqual(fetched.tokens, { input: 1200, output: 340, estimated: true });
  assert.strictEqual(fetched.summary, '点击提交按钮');

  // 非法入参：非对象返回 null，不产生记录。
  assert.strictEqual(log.record(null), null);
  assert.strictEqual(log.record('text'), null);
  assert.strictEqual(log.record([1, 2]), null);
  assert.strictEqual(log.record(undefined), null);

  // 最小条目：未知 kind → 固定回退 'system'，未知 outcome/decision 丢弃。
  const minimal = log.record({ kind: 'bogus', outcome: 'weird', decision: 'weird' });
  assert.deepStrictEqual(Object.keys(minimal), ['id', 'ts', 'kind']);
  assert.strictEqual(minimal.kind, 'system');
  assert.strictEqual(minimal.id, 2);
  assert.strictEqual(minimal.ts, 1_000_005);

  // 缺 kind 同样回退 'system'。
  const noKind = log.record({ tool: 'read_page' });
  assert.strictEqual(noKind.kind, 'system');
  assert.strictEqual(noKind.id, 3);

  const stats = log.stats();
  assert.strictEqual(stats.entries, 3);
  assert.strictEqual(stats.evicted, 0);
  assert.strictEqual(stats.maxEntries, PERF_BUDGET.memory.auditMaxEntries);
  assert.strictEqual(stats.maxEntries, 2000);
  assert.ok(stats.bytes > 0);
  assert.strictEqual(stats.storageWarning, '');
  assert.strictEqual(stats.persisted, false);
  assert.strictEqual(stats.file, '');
  assert.strictEqual(stats.pendingTimer, false);
  assert.strictEqual(stats.pendingWrite, false);
  assert.strictEqual(stats.writes, 0);

  // now 异常/非法时回退真实时间，不抛异常。
  const broken = createAuditLog({ now: () => { throw new Error('clock broke'); } });
  const fallback = broken.record({ kind: 'system' });
  assert.ok(Number.isFinite(fallback.ts) && fallback.ts > 1e12);
  const nanClock = createAuditLog({ now: () => NaN });
  assert.ok(createAuditLog && nanClock.record({ kind: 'system' }).ts > 1e12);
}

// ---------------------------------------------------------------------------
// 3. 有界淘汰
// ---------------------------------------------------------------------------

function testBoundedEviction() {
  const log = createAuditLog({ maxEntries: 3, now: createClock(10, 10) });
  for (let i = 1; i <= 5; i += 1) {
    log.record({ kind: 'tool', tool: 'read_page', summary: 'entry ' + i });
  }
  const stats = log.stats();
  assert.strictEqual(stats.entries, 3);
  assert.strictEqual(stats.evicted, 2);
  assert.strictEqual(stats.maxEntries, 3);

  const { total, items } = log.query();
  assert.strictEqual(total, 3);
  assert.deepStrictEqual(items.map(item => item.summary), ['entry 5', 'entry 4', 'entry 3']);
  assert.deepStrictEqual(items.map(item => item.id), [5, 4, 3]);
  assert.deepStrictEqual(items.map(item => item.ts), [50, 40, 30]);

  const expectedBytes = items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item), 'utf8'), 0);
  assert.strictEqual(stats.bytes, expectedBytes);

  // 导出只含剩余条目。
  assert.strictEqual(JSON.parse(log.export('json')).entries.length, 3);
  assert.strictEqual(parseCsv(log.export('csv')).length, 1 + 3);

  // clear 清空条目与字节数；evicted 作为累计统计保留。
  log.clear();
  assert.strictEqual(log.stats().entries, 0);
  assert.strictEqual(log.stats().bytes, 0);
  assert.strictEqual(log.stats().evicted, 2);

  // maxEntries 非法值（非数值 / 0 / 负值）回退默认上限；小数向下取整。
  assert.strictEqual(createAuditLog({ maxEntries: 'abc' }).stats().maxEntries, PERF_BUDGET.memory.auditMaxEntries);
  assert.strictEqual(createAuditLog({ maxEntries: 0 }).stats().maxEntries, PERF_BUDGET.memory.auditMaxEntries);
  assert.strictEqual(createAuditLog({ maxEntries: -5 }).stats().maxEntries, PERF_BUDGET.memory.auditMaxEntries);
  assert.strictEqual(createAuditLog({ maxEntries: 12.9 }).stats().maxEntries, 12);
}

// ---------------------------------------------------------------------------
// 4. 组合检索、倒序与分页
// ---------------------------------------------------------------------------

function buildFilterLog() {
  const clock = sequenceClock([100, 200, 300, 400, 500, 600]);
  const log = createAuditLog({ now: clock });
  log.record({ kind: 'action', tool: 'click_element', risk: 'R2', decision: 'confirm', origin: 'https://a.example', outcome: 'allowed', grantScope: 'once', summary: 'e1' });
  log.record({ kind: 'egress', risk: 'R0', decision: 'allow', origin: 'https://a.example', outcome: 'allowed', egressLevel: 'L2', categories: ['formValues'], summary: 'e2' });
  log.record({ kind: 'tool', tool: 'read_page', risk: 'R0', decision: 'allow', origin: 'https://b.example', outcome: 'executed', durationMs: 12, summary: 'e3' });
  log.record({ kind: 'action', tool: 'navigate', risk: 'R3', decision: 'deny', origin: 'https://b.example', outcome: 'denied', summary: 'e4' });
  log.record({ kind: 'budget', risk: 'R1', decision: 'deny', outcome: 'blocked', summary: 'e5' });
  log.record({ kind: 'system', outcome: 'skipped', summary: 'e6' });
  return log;
}

function summaries(result) {
  return result.items.map(item => item.summary);
}

function testQueryFilters() {
  const log = buildFilterLog();

  const all = log.query();
  assert.strictEqual(all.total, 6);
  assert.deepStrictEqual(summaries(all), ['e6', 'e5', 'e4', 'e3', 'e2', 'e1']);
  assert.deepStrictEqual(all.items.map(item => item.ts), [600, 500, 400, 300, 200, 100]);

  assert.deepStrictEqual(summaries(log.query({ kind: 'action' })), ['e4', 'e1']);
  assert.deepStrictEqual(summaries(log.query({ kind: ['action', 'budget'] })), ['e5', 'e4', 'e1']);
  assert.deepStrictEqual(summaries(log.query({ kind: 'nope' })), []);
  assert.deepStrictEqual(summaries(log.query({ kind: '' })), ['e6', 'e5', 'e4', 'e3', 'e2', 'e1']);

  assert.deepStrictEqual(summaries(log.query({ tool: 'read_page' })), ['e3']);
  assert.deepStrictEqual(summaries(log.query({ tool: ['navigate', 'read_page'] })), ['e4', 'e3']);
  assert.deepStrictEqual(summaries(log.query({ tool: 'click_element' })), ['e1']);

  assert.deepStrictEqual(summaries(log.query({ risk: 'R2' })), ['e1']);
  assert.deepStrictEqual(summaries(log.query({ risk: ['R3', 'R1'] })), ['e5', 'e4']);
  assert.deepStrictEqual(summaries(log.query({ risk: 'R0' })), ['e3', 'e2']);

  assert.deepStrictEqual(summaries(log.query({ decision: 'deny' })), ['e5', 'e4']);
  assert.deepStrictEqual(summaries(log.query({ decision: 'confirm' })), ['e1']);

  assert.deepStrictEqual(summaries(log.query({ outcome: 'allowed' })), ['e2', 'e1']);
  assert.deepStrictEqual(summaries(log.query({ outcome: ['denied', 'blocked'] })), ['e5', 'e4']);
  assert.deepStrictEqual(summaries(log.query({ outcome: 'timeout' })), []);

  // origin 过滤：输入带路径/query 时同样归一化后匹配。
  assert.deepStrictEqual(summaries(log.query({ origin: 'https://b.example/any/path?q=1#x' })), ['e4', 'e3']);
  assert.deepStrictEqual(summaries(log.query({ origin: 'https://user:pw@A.example:443/x' })), ['e2', 'e1']);
  assert.strictEqual(log.query({ origin: 'https://unknown.example' }).total, 0);
  assert.strictEqual(log.query({ origin: 'not-a-url' }).total, 0);

  // 时间区间闭区间。
  assert.deepStrictEqual(summaries(log.query({ from: 200, to: 400 })), ['e4', 'e3', 'e2']);
  assert.deepStrictEqual(summaries(log.query({ from: 500 })), ['e6', 'e5']);
  assert.deepStrictEqual(summaries(log.query({ to: 200 })), ['e2', 'e1']);
  assert.deepStrictEqual(summaries(log.query({ from: 400, to: 400 })), ['e4']);
  assert.deepStrictEqual(summaries(log.query({ from: 601 })), []);
  assert.deepStrictEqual(summaries(log.query({ to: 99 })), []);

  // 组合过滤。
  const combined = log.query({
    kind: 'action', tool: 'navigate', risk: 'R3', decision: 'deny', outcome: 'denied',
    origin: 'https://b.example', from: 400, to: 400,
  });
  assert.strictEqual(combined.total, 1);
  assert.deepStrictEqual(summaries(combined), ['e4']);

  // 分页。
  const page1 = log.query({ limit: 2 });
  assert.strictEqual(page1.total, 6);
  assert.deepStrictEqual(summaries(page1), ['e6', 'e5']);
  const page2 = log.query({ limit: 2, offset: 2 });
  assert.deepStrictEqual(summaries(page2), ['e4', 'e3']);
  const page3 = log.query({ limit: 2, offset: 4 });
  assert.deepStrictEqual(summaries(page3), ['e2', 'e1']);
  const beyond = log.query({ offset: 10 });
  assert.strictEqual(beyond.total, 6);
  assert.deepStrictEqual(beyond.items, []);
  // limit 非法回退默认 100；null 过滤条件视为不筛选。
  assert.strictEqual(log.query({ limit: 'abc' }).items.length, 6);
  assert.strictEqual(log.query(null).total, 6);
  assert.strictEqual(log.query({ from: 'abc', to: '' }).total, 6);
}

function testQueryLimitClamp() {
  const log = createAuditLog({ maxEntries: 1000, now: createClock(1, 1) });
  for (let i = 0; i < 600; i += 1) {
    log.record({ kind: i % 2 ? 'action' : 'egress', tool: i % 3 ? 'read_page' : 'click_element', summary: 'n' + i });
  }
  const def = log.query();
  assert.strictEqual(def.total, 600);
  assert.strictEqual(def.items.length, 100);
  assert.strictEqual(def.items[0].summary, 'n599');

  const capped = log.query({ limit: 9999 });
  assert.strictEqual(capped.total, 600);
  assert.strictEqual(capped.items.length, 500);

  const zero = log.query({ limit: 0 });
  assert.strictEqual(zero.items.length, 1);
  assert.strictEqual(zero.items[0].summary, 'n599');

  const negative = log.query({ limit: -3, offset: -10 });
  assert.strictEqual(negative.items.length, 1);
  assert.strictEqual(negative.items[0].summary, 'n599');

  const tail = log.query({ offset: 598, limit: 10 });
  assert.strictEqual(tail.total, 600);
  assert.deepStrictEqual(tail.items.map(item => item.summary), ['n1', 'n0']);

  // 小数 limit/offset 向下取整。
  const fractional = log.query({ offset: 2.9, limit: 3.9 });
  assert.deepStrictEqual(fractional.items.map(item => item.summary), ['n597', 'n596', 'n595']);
}

// ---------------------------------------------------------------------------
// 5. 脱敏与安全
// ---------------------------------------------------------------------------

function testSanitizeAndSafety() {
  const log = createAuditLog({ now: createClock(1000, 1) });
  const stored = log.record({
    kind: 'action',
    tool: 'fill_saved_login',
    risk: 'R2',
    origin: 'https://user:pw123@Example.com:8443/private/path?token=rawtokenvalue#frag',
    decision: 'confirm',
    outcome: 'allowed',
    summary: '登录失败 password=hunter2 token=abc123secretvalue 邮箱 alice@example.com 手机 13812345678 银行卡 6222021234567890123',
    error: 'Authorization: Bearer abcdef123456',
    args: { username: 'alice', password: 'hunter2' },
    pageText: 'TOP SECRET PAGE TEXT',
    result: '{"secret":"rawresult"}',
  });

  assert.strictEqual(stored.origin, 'https://example.com:8443');
  assert.strictEqual(stored.summary, '登录失败 password=<已脱敏:password#1> token=<已脱敏:token#1> 邮箱 <已脱敏:email#1> 手机 <已脱敏:phone#1> 银行卡 <已脱敏:bankCard#1>');
  assert.strictEqual(stored.error, 'Authorization: <已脱敏:authorization#1>');
  assert.ok(stored.summary.length <= AUDIT_MAX_TEXT_LENGTH);
  assert.ok(stored.error.length <= AUDIT_MAX_TEXT_LENGTH);

  const serialized = JSON.stringify(stored);
  const exportedJson = log.export('json');
  const exportedCsv = log.export('csv');
  const rawSecrets = [
    'hunter2', 'abc123secretvalue', 'alice@example.com', '13812345678', '6222021234567890123',
    'abcdef123456', 'pw123', 'rawtokenvalue', 'private/path', 'TOP SECRET PAGE TEXT', 'rawresult',
  ];
  for (const secret of rawSecrets) {
    assert.ok(!serialized.includes(secret), '存储条目不应含原文：' + secret);
    assert.ok(!exportedJson.includes(secret), 'JSON 导出不应含原文：' + secret);
    assert.ok(!exportedCsv.includes(secret), 'CSV 导出不应含原文：' + secret);
  }

  // 截断：超长 summary / error / reason 截断到 200 字符。
  const long = log.record({ kind: 'system', summary: 'a'.repeat(5000), error: 'b'.repeat(5000), reason: 'c'.repeat(5000) });
  assert.strictEqual(long.summary, 'a'.repeat(200));
  assert.strictEqual(long.error, 'b'.repeat(200));
  assert.strictEqual(long.reason, 'c'.repeat(200));

  // 200 字符之后的敏感片段不应出现在截断结果中。
  const hidden = log.record({ kind: 'system', summary: 'x'.repeat(300) + ' password=tailsecret' });
  assert.strictEqual(hidden.summary.length, 200);
  assert.ok(!hidden.summary.includes('tailsecret'));
  assert.ok(!JSON.stringify(hidden).includes('tailsecret'));

  // 控制字符剔除；换行/制表符保留（供 CSV 转义）。
  const control = log.record({ kind: 'system', summary: '第一行\n第二行\u0000\u0007\t"引号"' });
  assert.strictEqual(control.summary, '第一行\n第二行\t"引号"');

  // reason 字段同样经脱敏。
  const reasonEntry = log.record({ kind: 'egress', reason: 'token=abc123secretvalue' });
  assert.strictEqual(reasonEntry.reason, 'token=<已脱敏:token#1>');

  // origin 归一化矩阵（非法协议/非 URL 整体丢弃字段）。
  const originMatrix = [
    ['http://example.com', 'http://example.com'],
    ['https://example.com:443/a/b?c=d#e', 'https://example.com'],
    ['https://example.com:8443', 'https://example.com:8443'],
    ['HTTPS://User:Pass@Example.COM/path', 'https://example.com'],
    ['https://user:pw123@Example.com:8443/private/path?token=rawtokenvalue#frag', 'https://example.com:8443'],
    ['  https://padded.example/x  ', 'https://padded.example'],
  ];
  for (const [input, expected] of originMatrix) {
    assert.strictEqual(normalizeAuditOrigin(input), expected, 'origin 归一化：' + input);
    assert.strictEqual(log.record({ kind: 'action', origin: input }).origin, expected);
  }
  for (const invalid of ['file:///etc/passwd', 'javascript:alert(1)', 'about:blank', 'example.com', '', '   ', 123, null, {}]) {
    assert.strictEqual(normalizeAuditOrigin(invalid), '');
    const entry = log.record({ kind: 'action', origin: invalid });
    assert.ok(!('origin' in entry), '非法 origin 应丢弃字段：' + String(invalid));
  }
  assert.ok(!JSON.stringify(log.query({ limit: 500 }).items).includes('pass@'));

  // categories：仅保留合法 L2 类别、去重、丢弃非字符串。
  const categories = log.record({
    kind: 'egress',
    categories: ['formValues', 'bogus', 'network', 'formValues', 42, null, 'clipboard', 'otherSiteData', 'OTHER'],
  });
  assert.deepStrictEqual(categories.categories, ['formValues', 'network', 'clipboard']);
  const noCategories = log.record({ kind: 'egress', categories: ['bogus', 1, 'otherSiteData'] });
  assert.ok(!('categories' in noCategories));
  assert.ok(!('categories' in log.record({ kind: 'egress', categories: 'formValues' })));

  // 未知枚举值丢弃（固定语义：未知 kind 回退 system，其余枚举非法省略）。
  const odd = log.record({
    kind: 'weird',
    outcome: 'weird',
    decision: 'weird',
    risk: 'R9',
    dataLevel: 'L5',
    egressLevel: 'L9',
    grantScope: 'forever',
    tool: 'bad tool!',
    durationMs: -5,
  });
  assert.deepStrictEqual(Object.keys(odd), ['id', 'ts', 'kind', 'durationMs']);
  assert.strictEqual(odd.kind, 'system');
  assert.strictEqual(odd.durationMs, 0);
  for (const key of ['outcome', 'decision', 'risk', 'dataLevel', 'egressLevel', 'grantScope', 'tool']) {
    assert.ok(!(key in odd), '非法枚举字段应丢弃：' + key);
  }

  // 数值与 tokens 规范化。
  const numeric = log.record({ kind: 'budget', durationMs: '25.5', tokens: { input: 100, output: '25', estimated: true, extra: 5 } });
  assert.strictEqual(numeric.durationMs, 25.5);
  assert.deepStrictEqual(numeric.tokens, { input: 100, output: 25, estimated: true });
  const badNumeric = log.record({ kind: 'budget', durationMs: Infinity, tokens: { input: NaN, output: -5, estimated: 'yes', other: 1 } });
  assert.ok(!('durationMs' in badNumeric));
  assert.deepStrictEqual(badNumeric.tokens, { output: 0 });
  const emptyNumeric = log.record({ kind: 'budget', tokens: {}, durationMs: 'abc' });
  assert.ok(!('tokens' in emptyNumeric));
  assert.ok(!('durationMs' in emptyNumeric));
  assert.ok(!('tokens' in log.record({ kind: 'budget', tokens: [1, 2] })));
  assert.ok(!('durationMs' in log.record({ kind: 'budget', durationMs: Number.NaN })));
  assert.strictEqual(log.record({ kind: 'budget', durationMs: 0 }).durationMs, 0);
}

// ---------------------------------------------------------------------------
// 6. 导出：JSON / CSV
// ---------------------------------------------------------------------------

function testExportJson() {
  const clock = sequenceClock([5000, 6000]);
  const log = createAuditLog({ now: clock });
  const full = log.record({
    kind: 'action', tool: 'type_text', risk: 'R2', dataLevel: 'L2', egressLevel: 'L1',
    categories: ['formValues', 'clipboard'], origin: 'https://shop.example:8443/checkout?token=abc',
    decision: 'confirm', reason: 'strict-mode', outcome: 'executed', grantScope: 'session-site',
    durationMs: 12.5, tokens: { input: 100, output: 25, estimated: false },
    error: '失败, 原因: "超时"', summary: '输入了收货信息, 包含 "引号" 与\n换行',
  });
  const minimal = log.record({ kind: 'system' });
  assert.strictEqual(full.origin, 'https://shop.example:8443');

  const jsonText = log.export();
  const parsed = JSON.parse(jsonText);
  assert.deepStrictEqual(Object.keys(parsed), ['exportedAt', 'entries']);
  assert.ok(typeof parsed.exportedAt === 'string' && !Number.isNaN(Date.parse(parsed.exportedAt)), 'exportedAt 应为 ISO 时间');
  assert.deepStrictEqual(parsed.entries, [minimal, full], '导出按 ts 倒序且与存储一致');
  assert.ok(jsonText.includes('\n  "entries"'), 'JSON 导出为 2 空格缩进');

  // 与 query 结果一致；过滤条件生效；忽略 limit/offset（导出全部命中条目）。
  assert.deepStrictEqual(JSON.parse(log.export('json', { kind: 'action' })).entries, log.query({ kind: 'action' }).items);
  assert.deepStrictEqual(JSON.parse(log.export('json', { kind: 'action', limit: 1, offset: 5 })).entries, [full]);
  assert.deepStrictEqual(JSON.parse(log.export('JSON')).entries.length, 2);
  assert.deepStrictEqual(JSON.parse(log.export('json', { origin: 'https://shop.example:8443/other?x=1' })).entries, [full]);
  assert.deepStrictEqual(JSON.parse(log.export('json', { from: 6000 })).entries, [minimal]);

  // 非法 format 抛 TypeError（null/undefined 视为缺省 json）。
  assert.throws(() => log.export('xml'), TypeError);
  assert.throws(() => log.export(''), TypeError);
  assert.throws(() => log.export(42), TypeError);
  assert.throws(() => log.export({}), TypeError);
  assert.throws(() => log.export(' json \n xml'), TypeError);

  // 空日志导出。
  const empty = createAuditLog({ now: () => 1000 });
  assert.deepStrictEqual(JSON.parse(empty.export('json')).entries, []);
  assert.strictEqual(empty.export('csv'), AUDIT_CSV_COLUMNS.join(',') + '\r\n');
  assert.strictEqual(empty.export(null, {}).startsWith('{'), true);
}

function testExportCsv() {
  const clock = sequenceClock([5000, 6000]);
  const log = createAuditLog({ now: clock });
  const full = log.record({
    kind: 'action', tool: 'type_text', risk: 'R2', dataLevel: 'L2', egressLevel: 'L1',
    categories: ['formValues', 'clipboard'], origin: 'https://shop.example:8443/checkout?token=abc',
    decision: 'confirm', reason: 'strict-mode', outcome: 'executed', grantScope: 'session-site',
    durationMs: 12.5, tokens: { input: 100, output: 25, estimated: false },
    error: '失败, 原因: "超时"', summary: '输入了收货信息, 包含 "引号" 与\n换行',
  });
  log.record({ kind: 'system' });

  const csv = log.export('csv');
  assert.ok(!csv.includes('token=abc'), 'CSV 导出不含 origin 原始 query');

  // RFC4180 转义：逗号字段加引号、引号双写、换行字段整体加引号。
  assert.ok(csv.includes('"失败, 原因: ""超时"""'), 'error 字段应做 RFC4180 转义');
  assert.ok(csv.includes('"输入了收货信息, 包含 ""引号"" 与\n换行"'), 'summary 字段应做 RFC4180 转义');

  const rows = parseCsv(csv);
  assert.strictEqual(rows.length, 3, '表头 + 2 行数据');
  assert.deepStrictEqual(rows[0], [...AUDIT_CSV_COLUMNS]);

  const first = rowToObject(rows[1]);
  assert.deepStrictEqual(first, {
    id: '2',
    ts: '6000',
    isoTime: new Date(6000).toISOString(),
    kind: 'system',
    tool: '',
    risk: '',
    dataLevel: '',
    egressLevel: '',
    categories: '',
    origin: '',
    decision: '',
    reason: '',
    outcome: '',
    grantScope: '',
    durationMs: '',
    tokens: '',
    error: '',
    summary: '',
  });

  const second = rowToObject(rows[2]);
  assert.deepStrictEqual(second, {
    id: String(full.id),
    ts: '5000',
    isoTime: new Date(5000).toISOString(),
    kind: 'action',
    tool: 'type_text',
    risk: 'R2',
    dataLevel: 'L2',
    egressLevel: 'L1',
    categories: 'formValues;clipboard',
    origin: 'https://shop.example:8443',
    decision: 'confirm',
    reason: 'strict-mode',
    outcome: 'executed',
    grantScope: 'session-site',
    durationMs: '12.5',
    tokens: 'input=100;output=25;estimated=0',
    error: '失败, 原因: "超时"',
    summary: '输入了收货信息, 包含 "引号" 与\n换行',
  });
  assert.ok(csv.endsWith('\r\n'), 'CSV 以 CRLF 结尾');
  assert.strictEqual(csv.includes('\r\n'), true);

  // CSV 过滤导出。
  const csvFiltered = log.export('csv', { kind: 'action' });
  assert.strictEqual(parseCsv(csvFiltered).length, 2);
  assert.strictEqual(rowToObject(parseCsv(csvFiltered)[1]).kind, 'action');

  // tokens 只含部分字段时的格式。
  const partial = createAuditLog({ now: () => 100 });
  partial.record({ kind: 'budget', tokens: { estimated: true }, summary: '估算' });
  const partialRow = rowToObject(parseCsv(partial.export('csv'))[1]);
  assert.strictEqual(partialRow.tokens, 'estimated=1');
}

// ---------------------------------------------------------------------------
// 7. 明文持久化、读回、去抖自动写、clear
// ---------------------------------------------------------------------------

async function testPlainPersistence(dir) {
  const file = path.join(dir, 'plain', 'audit.json');
  const log = createAuditLog({ file, now: createClock(2000, 1), debounceMs: 5000 });
  assert.strictEqual(log.stats().file, file);
  assert.strictEqual(log.stats().storageWarning, '');
  assert.strictEqual(log.stats().entries, 0);

  log.record({ kind: 'action', tool: 'click_element', risk: 'R2', origin: 'https://example.com', decision: 'confirm', outcome: 'allowed', summary: '第一次点击' });
  log.record({ kind: 'egress', egressLevel: 'L2', categories: ['formValues'], origin: 'https://example.com', decision: 'confirm', outcome: 'allowed', summary: '发送表单摘要' });
  log.record({ kind: 'budget', risk: 'R1', outcome: 'blocked', summary: '预算触发' });

  // record 后仅排去抖定时器，未同步落盘。
  assert.strictEqual(log.stats().pendingTimer, true);
  assert.strictEqual(log.stats().pendingWrite, true);
  assert.strictEqual(log.stats().writes, 0);
  assert.strictEqual(log.stats().persisted, false);
  assert.strictEqual(fs.existsSync(file), false);

  assert.strictEqual(log.flush(), true);
  const afterFlush = log.stats();
  assert.strictEqual(afterFlush.pendingTimer, false);
  assert.strictEqual(afterFlush.pendingWrite, false);
  assert.strictEqual(afterFlush.writes, 1);
  assert.strictEqual(afterFlush.persisted, true);
  assert.strictEqual(afterFlush.lastWriteError, '');
  assert.strictEqual(afterFlush.entries, 3);

  const dirFiles = fs.readdirSync(path.dirname(file));
  assert.deepStrictEqual(dirFiles, ['audit.json'], 'flush 后不应有 tmp 残留');
  assert.deepStrictEqual(listTmpFiles(path.dirname(file)), []);
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600, '审计文件权限应为 0o600');
  }

  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(saved.version, 1);
  assert.strictEqual(Array.isArray(saved.entries), true);
  assert.strictEqual(saved.entries.length, 3);
  assert.deepStrictEqual(saved.entries.map(item => item.id), [1, 2, 3]);
  assert.deepStrictEqual(saved.entries, log.query().items.slice().reverse());

  // 新实例读回一致，id 继续自增。
  const reopened = createAuditLog({ file, now: createClock(9000, 1), debounceMs: 5000 });
  assert.deepStrictEqual(await reopened.whenReady(), undefined);
  assert.strictEqual(reopened.stats().entries, 3);
  assert.strictEqual(reopened.stats().storageWarning, '');
  assert.strictEqual(reopened.stats().persisted, true);
  assert.deepStrictEqual(reopened.query().items, log.query().items);
  const next = reopened.record({ kind: 'system', summary: '重启后新增' });
  assert.strictEqual(next.id, 4);
  assert.strictEqual(reopened.flush(), true);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 4);

  // clear 清空并立即持久化。
  assert.strictEqual(reopened.clear(), true);
  assert.strictEqual(reopened.stats().entries, 0);
  assert.strictEqual(reopened.stats().bytes, 0);
  assert.strictEqual(reopened.stats().pendingTimer, false);
  assert.strictEqual(reopened.stats().persisted, true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries, []);
  const afterClear = createAuditLog({ file });
  assert.strictEqual(afterClear.stats().entries, 0);
  assert.strictEqual(afterClear.stats().storageWarning, '');

  // clear 也取消待写定时器。
  afterClear.record({ kind: 'system', summary: '待写' });
  assert.strictEqual(afterClear.stats().pendingTimer, true);
  afterClear.clear();
  assert.strictEqual(afterClear.stats().pendingTimer, false);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries, []);
}

async function testDebouncedAutoWrite(dir) {
  const file = path.join(dir, 'auto', 'audit.json');
  const log = createAuditLog({ file, now: createClock(3000, 1), debounceMs: 40 });
  log.record({ kind: 'action', summary: '自动落盘' });
  assert.strictEqual(log.stats().pendingTimer, true);
  assert.strictEqual(fs.existsSync(file), false);

  await sleep(220);
  const stats = log.stats();
  assert.strictEqual(stats.pendingTimer, false);
  assert.strictEqual(stats.pendingWrite, false);
  assert.strictEqual(stats.writes, 1);
  assert.strictEqual(stats.persisted, true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(saved.entries.length, 1);
  assert.strictEqual(saved.entries[0].summary, '自动落盘');
  assert.deepStrictEqual(listTmpFiles(path.dirname(file)), []);
}

// ---------------------------------------------------------------------------
// 8. 损坏隔离与解密失败
// ---------------------------------------------------------------------------

async function testCorruptHandling(dir) {
  const base = path.join(dir, 'corrupt');
  const file = path.join(base, 'audit.json');
  fs.mkdirSync(base, { recursive: true });
  const brokenContent = '{"version":1,"entries":[';
  fs.writeFileSync(file, brokenContent, 'utf8');

  const log = createAuditLog({ file, now: createClock(100, 1), debounceMs: 5000 });
  await log.whenReady();
  const stats = log.stats();
  assert.strictEqual(stats.storageWarning, AUDIT_CORRUPT_WARNING);
  assert.ok(stats.storageWarning.length > 0);
  assert.strictEqual(stats.entries, 0);
  assert.strictEqual(stats.evicted, 0);
  assert.strictEqual(stats.bytes, 0);
  assert.strictEqual(fs.existsSync(file), false, '损坏文件应被移走');
  assert.strictEqual(fs.readFileSync(file + '.corrupt', 'utf8'), brokenContent, '原始损坏内容应保留在 .corrupt');

  // 空日志可继续记录并写回新文件，备份保留。
  const recorded = log.record({ kind: 'system', summary: '重启后记录' });
  assert.strictEqual(recorded.id, 1);
  assert.strictEqual(log.flush(), true);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 1);
  assert.strictEqual(fs.readFileSync(file + '.corrupt', 'utf8'), brokenContent);
  assert.strictEqual(log.stats().storageWarning, AUDIT_CORRUPT_WARNING, '本次实例保留损坏提示');

  // 结构非法（缺少 entries 数组）同样按损坏处理。
  const shapeFile = path.join(base, 'shape.json');
  fs.writeFileSync(shapeFile, JSON.stringify({ hello: 1 }), 'utf8');
  const shapeLog = createAuditLog({ file: shapeFile });
  assert.strictEqual(shapeLog.stats().storageWarning, AUDIT_CORRUPT_WARNING);
  assert.strictEqual(shapeLog.stats().entries, 0);
  assert.strictEqual(fs.existsSync(shapeFile + '.corrupt'), true);

  // 旧备份被新损坏文件替换。
  const againFile = path.join(base, 'again.json');
  fs.writeFileSync(againFile, 'broken-second-time', 'utf8');
  fs.writeFileSync(againFile + '.corrupt', 'older-backup', 'utf8');
  createAuditLog({ file: againFile });
  assert.strictEqual(fs.readFileSync(againFile + '.corrupt', 'utf8'), 'broken-second-time');

  // 同步解密抛错 → 隔离 + 告警。
  const encFile = path.join(base, 'enc.json');
  fs.writeFileSync(encFile, Buffer.from('not-decryptable', 'utf8'));
  const throwingAdapter = {
    encrypt: text => text,
    decrypt: () => { throw new Error('cannot decrypt'); },
  };
  const encLog = createAuditLog({ file: encFile, encryption: throwingAdapter });
  await encLog.whenReady();
  assert.strictEqual(encLog.stats().storageWarning, AUDIT_CORRUPT_WARNING);
  assert.strictEqual(encLog.stats().entries, 0);
  assert.strictEqual(fs.readFileSync(encFile + '.corrupt', 'utf8'), 'not-decryptable');

  // 异步解密 reject → 不产生未捕获 rejection，隔离 + 告警。
  const asyncFile = path.join(base, 'async.json');
  fs.writeFileSync(asyncFile, Buffer.from([1, 2, 3]));
  const rejectingAdapter = {
    encrypt: text => Promise.resolve(text),
    decrypt: () => Promise.reject(new Error('decrypt rejected')),
  };
  const asyncLog = createAuditLog({ file: asyncFile, encryption: rejectingAdapter });
  await asyncLog.whenReady();
  assert.strictEqual(asyncLog.stats().storageWarning, AUDIT_CORRUPT_WARNING);
  assert.strictEqual(asyncLog.stats().entries, 0);
  assert.ok(fs.existsSync(asyncFile + '.corrupt'));
}

// ---------------------------------------------------------------------------
// 9. 加密适配器：同步 Buffer / 同步字符串 / 异步 Promise
// ---------------------------------------------------------------------------

async function testSyncEncryption(dir) {
  // 9.1 同步 XOR 适配器（返回 Buffer）。
  const xor = createXorAdapter();
  const file = path.join(dir, 'enc-xor', 'audit.bin');
  const log = createAuditLog({ file, encryption: xor.encryption, now: createClock(4000, 1), debounceMs: 5000 });
  assert.strictEqual(log.stats().storageWarning, '');
  log.record({
    kind: 'egress', egressLevel: 'L2', categories: ['formValues'], origin: 'https://mail.example',
    decision: 'redact', outcome: 'redacted', summary: '已脱敏发送表单摘要',
  });
  assert.strictEqual(log.flush(), true);
  const raw = fs.readFileSync(file);
  assert.ok(Buffer.isBuffer(raw) && raw.length > 0);
  assert.ok(!raw.includes(Buffer.from('summary', 'utf8')), '密文文件不应含明文键名');
  assert.ok(!raw.includes(Buffer.from('已脱敏', 'utf8')), '密文文件不应含明文摘要');
  assert.ok(!raw.includes(Buffer.from('mail.example', 'utf8')), '密文文件不应含明文 origin');
  assert.ok(!raw.includes(Buffer.from('"entries"', 'utf8')));
  assert.strictEqual(xor.state.encryptCalls, 1);

  const decrypted = JSON.parse(xor.encryption.decrypt(raw));
  assert.strictEqual(decrypted.version, 1);
  assert.strictEqual(decrypted.entries.length, 1);
  assert.strictEqual(decrypted.entries[0].origin, 'https://mail.example');
  assert.strictEqual(decrypted.entries[0].summary, '已脱敏发送表单摘要');
  assert.deepStrictEqual(listTmpFiles(path.dirname(file)), []);

  // 新实例同步读回（decrypt 同步返回）。
  const decryptCallsBefore = xor.state.decryptCalls;
  const reopened = createAuditLog({ file, encryption: xor.encryption });
  assert.strictEqual(reopened.stats().entries, 1, '同步适配器应在创建时完成载入');
  assert.strictEqual(reopened.stats().storageWarning, '');
  assert.strictEqual(xor.state.decryptCalls, decryptCallsBefore + 1, '同步适配器只解密一次');
  const items = reopened.query().items;
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].summary, '已脱敏发送表单摘要');
  assert.strictEqual(items[0].id, 1);
  // 读回后继续记录 id 递增。
  const next = reopened.record({ kind: 'system', summary: '第二条' });
  assert.strictEqual(next.id, 2);
  assert.strictEqual(reopened.flush(), true);
  assert.strictEqual(JSON.parse(xor.encryption.decrypt(fs.readFileSync(file))).entries.length, 2);

  // 9.2 同步字符串适配器（返回 'ENC64:' 文本）。
  const base64 = createBase64Adapter();
  const file2 = path.join(dir, 'enc-b64', 'audit.bin');
  const logB = createAuditLog({ file: file2, encryption: base64, now: createClock(5000, 1), debounceMs: 5000 });
  logB.record({ kind: 'tool', tool: 'read_page', risk: 'R0', outcome: 'executed', summary: '读取页面' });
  assert.strictEqual(logB.flush(), true);
  const text = fs.readFileSync(file2, 'utf8');
  assert.ok(text.startsWith('ENC64:'), '字符串返回值应按 UTF-8 文本落盘');
  assert.ok(!text.includes('summary'));
  assert.ok(!text.includes('读取页面'));
  assert.ok(!text.includes('read_page'));
  const logB2 = createAuditLog({ file: file2, encryption: base64 });
  assert.strictEqual(logB2.stats().entries, 1);
  assert.strictEqual(logB2.query().items[0].tool, 'read_page');
  assert.strictEqual(logB2.query().items[0].summary, '读取页面');

  // 9.3 适配器非法 → 创建即抛 TypeError。
  assert.throws(() => createAuditLog({ file: path.join(dir, 'bad.json'), encryption: { encrypt: () => '' } }), TypeError);
  assert.throws(() => createAuditLog({ file: path.join(dir, 'bad.json'), encryption: { decrypt: () => '' } }), TypeError);
  assert.throws(() => createAuditLog({ file: path.join(dir, 'bad.json'), encryption: 'nope' }), TypeError);
  assert.throws(() => createAuditLog({ file: path.join(dir, 'bad.json'), encryption: { encrypt: 1, decrypt: 2 } }), TypeError);

  // 9.4 加密适配器返回非法类型 → 记录写失败而非抛异常。
  const weirdFile = path.join(dir, 'enc-weird', 'audit.bin');
  const weirdLog = createAuditLog({ file: weirdFile, encryption: { encrypt: () => 12345, decrypt: () => '{}' }, debounceMs: 5000 });
  weirdLog.record({ kind: 'system' });
  assert.strictEqual(weirdLog.flush(), false);
  assert.ok(weirdLog.stats().lastWriteError.length > 0);
  assert.strictEqual(weirdLog.stats().persisted, false);
  assert.deepStrictEqual(listTmpFiles(path.dirname(weirdFile)), []);
}

async function testAsyncEncryption(dir) {
  const asyncAdapter = createAsyncAdapter();
  const base = path.join(dir, 'enc-async');
  const file = path.join(base, 'audit.bin');
  const log = createAuditLog({ file, encryption: asyncAdapter.encryption, now: createClock(6000, 1), debounceMs: 5000 });
  log.record({
    kind: 'action', tool: 'navigate', risk: 'R3', origin: 'https://slow.example/very/secret/path?token=rawtoken',
    decision: 'confirm', outcome: 'allowed', summary: '导航确认',
  });
  const flushing = log.flush();
  assert.ok(flushing && typeof flushing.then === 'function', '异步适配器 flush 应返回 Promise');
  assert.strictEqual(await flushing, true);
  assert.strictEqual(log.stats().writes, 1);
  assert.strictEqual(log.stats().pendingWrite, false);
  assert.strictEqual(log.stats().persisted, true);
  assert.ok(fs.existsSync(file));
  assert.deepStrictEqual(listTmpFiles(base), []);
  assert.ok(!fs.readFileSync(file).includes(Buffer.from('slow.example', 'utf8')));

  // 异步解密读回：whenReady 之前为空，之后一致。
  const reopened = createAuditLog({ file, encryption: asyncAdapter.encryption, debounceMs: 5000 });
  assert.strictEqual(reopened.stats().entries, 0, '异步解密未完成前条目为空');
  await reopened.whenReady();
  assert.strictEqual(reopened.stats().entries, 1);
  assert.strictEqual(reopened.stats().storageWarning, '');
  const items = reopened.query().items;
  assert.strictEqual(items[0].origin, 'https://slow.example');
  assert.strictEqual(items[0].origin.includes('secret'), false);
  assert.strictEqual(items[0].summary, '导航确认');

  // 重复 whenReady 幂等。
  assert.strictEqual(await reopened.whenReady(), undefined);
  assert.strictEqual(reopened.query().total, 1);

  // 异步载入完成前已有新记录：合并后 id 仍唯一，条目升序保留。
  const mergeFile = path.join(base, 'merge.bin');
  const seed = createAuditLog({ file: mergeFile, encryption: asyncAdapter.encryption, now: createClock(7000, 1), debounceMs: 5000 });
  seed.record({ kind: 'action', tool: 'click_element', summary: '第一条' });
  seed.record({ kind: 'action', tool: 'click_element', summary: '第二条' });
  assert.strictEqual(await seed.flush(), true);

  const loader = createAuditLog({ file: mergeFile, encryption: asyncAdapter.encryption, now: createClock(8000, 1), debounceMs: 10000 });
  const early = loader.record({ kind: 'system', summary: '加载完成前写入' });
  assert.strictEqual(early.id, 1);
  await loader.whenReady();
  const merged = loader.query().items;
  assert.strictEqual(merged.length, 3);
  assert.strictEqual(new Set(merged.map(item => item.id)).size, 3, '合并后 id 应唯一');
  assert.deepStrictEqual(merged.map(item => item.summary).sort(), ['加载完成前写入', '第一条', '第二条'].sort());
  // 合并顺序仍按 ts 倒序：新记录 ts 更大在最前。
  assert.strictEqual(merged[0].summary, '加载完成前写入');
}

// ---------------------------------------------------------------------------
// 10. 去抖合并：多次 record 只落盘一次；flush 取消待写定时器
// ---------------------------------------------------------------------------

async function testDebounceCoalescing(dir) {
  const xor = createXorAdapter();
  const file = path.join(dir, 'coalesce', 'audit.bin');
  const log = createAuditLog({ file, encryption: xor.encryption, now: createClock(9000, 1), debounceMs: 40 });

  for (let i = 0; i < 5; i += 1) {
    log.record({ kind: 'system', summary: '批量 ' + i });
  }
  assert.strictEqual(xor.state.encryptCalls, 0, 'record 阶段不应同步写盘');
  assert.strictEqual(log.stats().pendingTimer, true);
  assert.strictEqual(log.stats().writes, 0);
  assert.strictEqual(log.stats().persisted, false);

  await sleep(220);
  assert.strictEqual(xor.state.encryptCalls, 1, '去抖窗口内多次 record 只触发一次落盘');
  assert.strictEqual(log.stats().writes, 1);
  assert.strictEqual(log.stats().pendingTimer, false);
  assert.strictEqual(log.stats().persisted, true);
  assert.strictEqual(JSON.parse(xor.encryption.decrypt(fs.readFileSync(file))).entries.length, 5);

  // flush 立即写并取消待写定时器，之后不重复落盘。
  log.record({ kind: 'system', summary: '第六条' });
  assert.strictEqual(log.flush(), true);
  assert.strictEqual(xor.state.encryptCalls, 2);
  assert.strictEqual(log.stats().writes, 2);
  await sleep(180);
  assert.strictEqual(xor.state.encryptCalls, 2, 'flush 后不应残留定时器再次落盘');
  assert.strictEqual(log.stats().writes, 2);
  assert.strictEqual(JSON.parse(xor.encryption.decrypt(fs.readFileSync(file))).entries.length, 6);
}

// ---------------------------------------------------------------------------
// 11. 纯内存模式：零定时器、stats/flush/clear 语义
// ---------------------------------------------------------------------------

async function testMemoryModeNoTimers() {
  const originalSetTimeout = global.setTimeout;
  let timerCalls = 0;
  let log;
  global.setTimeout = function patchedSetTimeout(...args) {
    timerCalls += 1;
    return originalSetTimeout.apply(this, args);
  };
  try {
    log = createAuditLog({ now: createClock(1, 1) });
    for (let i = 0; i < 50; i += 1) {
      log.record({ kind: 'system', summary: 'memory ' + i });
    }
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  assert.strictEqual(timerCalls, 0, '纯内存模式不得创建任何定时器');
  const stats = log.stats();
  assert.strictEqual(stats.entries, 50);
  assert.strictEqual(stats.pendingTimer, false);
  assert.strictEqual(stats.pendingWrite, false);
  assert.strictEqual(stats.persisted, false);
  assert.strictEqual(stats.file, '');
  assert.strictEqual(stats.writes, 0);
  assert.strictEqual(stats.storageWarning, '');

  assert.strictEqual(log.flush(), false, '无 file 时 flush 为 no-op 返回 false');
  assert.strictEqual(log.stats().entries, 50, '内存模式 flush 不清空数据');
  assert.strictEqual(log.clear(), false, '无 file 时 clear 仅清内存返回 false');
  assert.strictEqual(log.stats().entries, 0);
  assert.strictEqual(log.stats().bytes, 0);
  assert.strictEqual(log.stats().pendingTimer, false);
  assert.strictEqual(await log.whenReady(), undefined);
  assert.strictEqual(createAuditLog().stats().entries, 0, '无参调用可用');
  assert.strictEqual(createAuditLog().record({ kind: 'tool' }).id, 1);
}

// ---------------------------------------------------------------------------
// 11.5 flush 等待在途后台写并写入最新快照（异步加密适配器）
// ---------------------------------------------------------------------------

async function testFlushWaitsForInflightWrite(dir) {
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  let encryptCalls = 0;
  const encryption = {
    encrypt(text) {
      encryptCalls += 1;
      // 第一次加密卡在 gate 上模拟耗时的异步加密；后续直接返回明文 Buffer（测试用假加密）。
      if (encryptCalls === 1) return gate.then(() => Buffer.from(text, 'utf8'));
      return Promise.resolve(Buffer.from(text, 'utf8'));
    },
    decrypt(input) {
      return Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
    },
  };
  const file = path.join(dir, 'inflight', 'audit.json');
  const log = createAuditLog({ file, encryption, now: createClock(10000, 1), debounceMs: 10 });
  log.record({ kind: 'system', summary: '第一条' });
  await sleep(90); // 去抖定时器已触发，后台异步写卡在第一次 encrypt
  const inflight = log.stats();
  assert.strictEqual(inflight.pendingTimer, false);
  assert.strictEqual(inflight.pendingWrite, true, '后台异步写未完成时 pendingWrite 为 true');
  assert.strictEqual(inflight.persisted, false);
  assert.strictEqual(fs.existsSync(file), false);

  log.record({ kind: 'system', summary: '第二条' });
  const flushing = log.flush();
  assert.ok(flushing && typeof flushing.then === 'function', '存在在途后台写时 flush 返回 Promise');
  releaseGate();
  assert.strictEqual(await flushing, true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(saved.entries.length, 2, 'flush 完成后磁盘应为最新快照（含第二条）');
  assert.strictEqual(encryptCalls, 2);
  const done = log.stats();
  assert.strictEqual(done.pendingTimer, false);
  assert.strictEqual(done.pendingWrite, false);
  assert.strictEqual(done.persisted, true);
  assert.strictEqual(done.writes, 2);
  assert.deepStrictEqual(listTmpFiles(path.dirname(file)), []);
}

// ---------------------------------------------------------------------------
// 12. 写盘失败路径：不抛异常、tmp 清理、persisted=false
// ---------------------------------------------------------------------------

function testWriteFailure(dir) {
  const base = path.join(dir, 'fail');
  fs.mkdirSync(base, { recursive: true });
  // 目标路径是目录 → rename 失败。
  const file = path.join(base, 'audit.json');
  fs.mkdirSync(file);

  const log = createAuditLog({ file, now: createClock(500, 1), debounceMs: 5000 });
  assert.strictEqual(log.stats().storageWarning.length > 0, true, '读取目录失败应有告警');
  log.record({ kind: 'system', summary: '写失败' });
  assert.strictEqual(log.flush(), false, '写盘失败返回 false 而非抛异常');
  const stats = log.stats();
  assert.ok(stats.lastWriteError.length > 0);
  assert.strictEqual(stats.writes, 0);
  assert.strictEqual(stats.persisted, false);
  assert.deepStrictEqual(listTmpFiles(base), [], '写失败也要清理 tmp 文件');
  assert.strictEqual(fs.statSync(file).isDirectory(), true, '目标目录未被破坏');
  // 内存中的记录仍可检索。
  assert.strictEqual(log.stats().entries, 1);
  assert.strictEqual(log.query().items[0].summary, '写失败');
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-agent-audit-'));
  try {
    testConstants();
    testCreateAuditEntry();
    testRecordWhitelistAndCopy();
    testBoundedEviction();
    testQueryFilters();
    testQueryLimitClamp();
    testSanitizeAndSafety();
    testExportJson();
    testExportCsv();
    await testPlainPersistence(dir);
    await testDebouncedAutoWrite(dir);
    await testCorruptHandling(dir);
    await testSyncEncryption(dir);
    await testAsyncEncryption(dir);
    await testDebounceCoalescing(dir);
    await testFlushWaitsForInflightWrite(dir);
    await testMemoryModeNoTimers();
    testWriteFailure(dir);
    console.log('agent-audit tests passed');
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响测试结论。
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
