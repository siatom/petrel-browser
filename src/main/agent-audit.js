'use strict';

// 海燕 Agent 本地审计日志（S9）。
//
// 设计要点（契约见 docs/agent-adr.md D5-4「审计不落敏感原文」与 agent-todo.md §2.4/S9）：
// 1. 有界：最多 maxEntries 条（默认 PERF_BUDGET.memory.auditMaxEntries = 2000），超出丢最旧并累计 evicted。
// 2. 安全：只保留白名单字段；不存 args / 结果 / 页面文本等原文；origin 归一化为 scheme://host[:port]；
//    summary / error / reason 先经 redact.js 文本脱敏（占位符）再截断 ≤200 字符；categories 仅保留合法 L2 类别。
// 3. 持久化：有 file 时读写原子（tmp + rename，mode 0o600）；record 后 debounce 合并写（默认 300ms，timer.unref）；
//    clear/flush 立即写。无 file 时纯内存，不创建任何定时器。
// 4. 加密适配：encryption = { encrypt(text) -> string|Buffer|Promise, decrypt(buffer|string) -> string|Promise }；
//    同步返回值与 Promise 均支持。无 encryption 时按明文 JSON 落盘（由集成方决定何时传入 safeStorage 适配器）。
// 5. 容错：文件损坏 / 解密失败 → 隔离为 file + '.corrupt'、空日志启动、stats().storageWarning 非空，不抛未捕获异常。
// 6. 纯 Node 模块：顶层不 require('electron')，可直接单测。
//
// 文件格式（明文或解密后）：{ "version": 1, "savedAt": <epoch ms>, "entries": [ ... ] }
// 条目字段顺序（与 CSV 表头一致）：id, ts, kind, tool, risk, dataLevel, egressLevel, categories, origin,
//   decision, reason, outcome, grantScope, durationMs, tokens, error, summary。
//
// 写入调度：record 只更新内存并排一个 unref 去抖定时器（默认 300ms，多次 record 合并为一次落盘）；
//   定时器到点后一律走异步原子写（即使加密适配器同步返回），不阻塞主线程；flush()/clear() 同步原子写
//   （异步加密适配器或去抖后台写未完成时返回 Promise<boolean>）。
// stats().persisted 语义：file 模式且初始化完成、无待写定时器/在途异步写、最近一次写盘未失败时为 true；
//   纯内存模式恒为 false。stats() 额外暴露 pendingTimer / pendingWrite / writes / lastWriteError 便于观测与测试。

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { PERF_BUDGET } = require('../shared/agent-perf-budget');
const {
  L2_CATEGORIES,
  ACTION_RISK_LIST,
  EGRESS_LEVEL_LIST,
  CONFIRM_SCOPES,
} = require('../shared/agent-policy');
const { redactPageText } = require('./redact');

/** 条目类别（kind） */
const AUDIT_KINDS = Object.freeze(['action', 'egress', 'tool', 'budget', 'system']);
/** 决策结果（decision） */
const AUDIT_DECISIONS = Object.freeze(['allow', 'confirm', 'deny', 'redact', 'allowed', 'denied']);
/** 执行结果（outcome） */
const AUDIT_OUTCOMES = Object.freeze(['allowed', 'denied', 'timeout', 'executed', 'error', 'blocked', 'redacted', 'skipped']);
/** 确认记忆粒度（grantScope） */
const AUDIT_GRANT_SCOPES = Object.freeze([CONFIRM_SCOPES.ONCE, CONFIRM_SCOPES.SESSION_SITE, CONFIRM_SCOPES.SITE_RULE]);
/** CSV 导出表头（顺序固定） */
const AUDIT_CSV_COLUMNS = Object.freeze([
  'id', 'ts', 'isoTime', 'kind', 'tool', 'risk', 'dataLevel', 'egressLevel', 'categories', 'origin',
  'decision', 'reason', 'outcome', 'grantScope', 'durationMs', 'tokens', 'error', 'summary',
]);

const AUDIT_FILE_VERSION = 1;
const DEFAULT_KIND = 'system';
const MAX_TEXT_LENGTH = 200;      // summary / error / reason 截断上限
const MAX_TEXT_INPUT = 4096;      // 进入脱敏内核前的输入上限，避免超长文本拖慢运行循环
const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_QUERY_LIMIT = 100;
const MAX_QUERY_LIMIT = 500;
const MAX_TOKEN_LENGTH = 64;

const AUDIT_CORRUPT_WARNING = '审计日志文件损坏或无法解密，已隔离备份并重置为空日志';
const AUDIT_QUARANTINE_FAILED_WARNING = '审计日志文件损坏或无法解密，已重置为空日志（隔离备份失败）';
const AUDIT_READ_WARNING = '审计日志文件读取失败，已以空日志启动';

const KIND_SET = new Set(AUDIT_KINDS);
const DECISION_SET = new Set(AUDIT_DECISIONS);
const OUTCOME_SET = new Set(AUDIT_OUTCOMES);
const GRANT_SCOPE_SET = new Set(AUDIT_GRANT_SCOPES);
const RISK_SET = new Set(ACTION_RISK_LIST);
const LEVEL_SET = new Set(EGRESS_LEVEL_LIST);
const CATEGORY_SET = new Set(L2_CATEGORIES);

const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
// 控制字符（保留 \t \n \r 供 CSV 转义与可读性），其余一律剔除。
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isThenable(value) {
  return Boolean(value) && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';
}

/** 有限非负数规范化：非数值/NaN/Infinity 返回 undefined（丢弃该字段），负数收敛为 0。 */
function toNonNegativeNumber(value) {
  let num;
  if (typeof value === 'number') num = value;
  else if (typeof value === 'string' && value.trim() !== '') num = Number(value);
  else return undefined;
  if (!Number.isFinite(num)) return undefined;
  return num < 0 ? 0 : num;
}

/** 取时间戳整数（ms）：支持函数 / 数字 / Date，非法值回退真实时间。 */
function resolveTimestamp(now) {
  let value;
  try {
    value = typeof now === 'function' ? now() : now;
  } catch {
    value = Date.now();
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value);
  if (value instanceof Date && Number.isFinite(value.getTime())) return Math.floor(value.getTime());
  return Date.now();
}

/**
 * 文本脱敏 + 截断（≤ maxLength 字符）。
 * 先截输入到 MAX_TEXT_INPUT 再脱敏（避免超长文本耗时，且输出远短于输入不会泄露被截断的片段），
 * 脱敏内核异常时 fail-closed 返回空串（字段直接省略），绝不落原文。
 */
function sanitizeText(value, maxLength = MAX_TEXT_LENGTH) {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string' ? value : String(value);
  if (!text) return '';
  if (text.length > MAX_TEXT_INPUT) text = text.slice(0, MAX_TEXT_INPUT);
  let redacted;
  try {
    redacted = redactPageText(text);
  } catch {
    return '';
  }
  if (typeof redacted !== 'string') return '';
  redacted = redacted.replace(CONTROL_CHARS, '');
  if (redacted.length > maxLength) redacted = redacted.slice(0, maxLength);
  return redacted;
}

/** origin 归一化：仅接受 http/https，剥离 userinfo、路径、query、hash，输出 scheme://host[:port]。 */
function normalizeAuditOrigin(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return '';
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (!url.hostname) return '';
  // URL.origin 天然不含 userinfo / pathname / search / hash。
  return url.origin;
}

function pickEnum(value, set) {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  return set.has(name) ? name : undefined;
}

function normalizeTool(value) {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  if (!name || name.length > MAX_TOKEN_LENGTH || !TOOL_NAME_PATTERN.test(name)) return undefined;
  return name;
}

function normalizeCategories(value) {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!CATEGORY_SET.has(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= L2_CATEGORIES.length) break;
  }
  return out.length ? out : undefined;
}

function normalizeTokens(value) {
  if (!isPlainObject(value)) return undefined;
  const out = {};
  const input = toNonNegativeNumber(value.input);
  if (input !== undefined) out.input = input;
  const output = toNonNegativeNumber(value.output);
  if (output !== undefined) out.output = output;
  if (typeof value.estimated === 'boolean') out.estimated = value.estimated;
  return Object.keys(out).length ? out : undefined;
}

/**
 * 白名单字段规范化（不含 id）：输出键顺序固定为 ts, kind, tool, risk, dataLevel, egressLevel, categories,
 * origin, decision, reason, outcome, grantScope, durationMs, tokens, error, summary；缺失/非法字段直接省略。
 * 固定语义：未知/缺失 kind → 'system'；未知 outcome / decision / risk / dataLevel / egressLevel / grantScope
 * / origin / tool 一律丢弃（不落字段）。
 */
function normalizeFields(source, ts) {
  const out = { ts };
  out.kind = pickEnum(source.kind, KIND_SET) || DEFAULT_KIND;

  const tool = normalizeTool(source.tool);
  if (tool !== undefined) out.tool = tool;

  const risk = pickEnum(source.risk, RISK_SET);
  if (risk !== undefined) out.risk = risk;

  const dataLevel = pickEnum(source.dataLevel, LEVEL_SET);
  if (dataLevel !== undefined) out.dataLevel = dataLevel;

  const egressLevel = pickEnum(source.egressLevel, LEVEL_SET);
  if (egressLevel !== undefined) out.egressLevel = egressLevel;

  const categories = normalizeCategories(source.categories);
  if (categories !== undefined) out.categories = categories;

  const origin = normalizeAuditOrigin(source.origin);
  if (origin) out.origin = origin;

  const decision = pickEnum(source.decision, DECISION_SET);
  if (decision !== undefined) out.decision = decision;

  const reason = sanitizeText(source.reason);
  if (reason) out.reason = reason;

  const outcome = pickEnum(source.outcome, OUTCOME_SET);
  if (outcome !== undefined) out.outcome = outcome;

  const grantScope = pickEnum(source.grantScope, GRANT_SCOPE_SET);
  if (grantScope !== undefined) out.grantScope = grantScope;

  const durationMs = toNonNegativeNumber(source.durationMs);
  if (durationMs !== undefined) out.durationMs = durationMs;

  const tokens = normalizeTokens(source.tokens);
  if (tokens !== undefined) out.tokens = tokens;

  const error = sanitizeText(source.error);
  if (error) out.error = error;

  const summary = sanitizeText(source.summary);
  if (summary) out.summary = summary;

  return out;
}

/**
 * 构造规范化审计条目（不含 id，ts 由 now 生成）：供集成方预构造或单测使用；
 * record() 内部复用同一规范化逻辑再追加 id。
 */
function createAuditEntry(input, now = Date.now) {
  const source = isPlainObject(input) ? input : {};
  return normalizeFields(source, resolveTimestamp(now));
}

function cloneEntry(entry) {
  const copy = { ...entry };
  if (Array.isArray(entry.categories)) copy.categories = entry.categories.slice();
  if (entry.tokens && typeof entry.tokens === 'object') copy.tokens = { ...entry.tokens };
  return copy;
}

function entryBytes(entry) {
  try {
    return Buffer.byteLength(JSON.stringify(entry), 'utf8');
  } catch {
    return 0;
  }
}

function compareAsc(a, b) {
  return (a.ts - b.ts) || (a.id - b.id);
}

function compareDesc(a, b) {
  return (b.ts - a.ts) || (b.id - a.id);
}

function errorMessage(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' && error.message ? error.message : String(error);
}

function toWritableBuffer(encoded) {
  if (typeof encoded === 'string') return Buffer.from(encoded, 'utf8');
  if (Buffer.isBuffer(encoded)) return encoded;
  if (encoded instanceof Uint8Array) return Buffer.from(encoded);
  throw new TypeError('audit encryption adapter must return string or Buffer');
}

// ---------------------------------------------------------------------------
// CSV / JSON 导出辅助
// ---------------------------------------------------------------------------

/** RFC4180 字段转义：含逗号/引号/换行时加双引号，内部引号双写；空值输出空串。 */
function escapeCsvField(value) {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : String(value);
  if (text === '') return '';
  if (/[",\r\n]/.test(text)) return '"' + text.replace(/"/g, '""') + '"';
  return text;
}

function formatIsoTime(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '';
  const date = new Date(ts);
  const time = date.getTime();
  if (!Number.isFinite(time)) return '';
  return date.toISOString();
}

function formatCategories(categories) {
  return Array.isArray(categories) && categories.length ? categories.join(';') : '';
}

function formatTokens(tokens) {
  if (!isPlainObject(tokens)) return '';
  const parts = [];
  if (typeof tokens.input === 'number') parts.push('input=' + String(tokens.input));
  if (typeof tokens.output === 'number') parts.push('output=' + String(tokens.output));
  if (typeof tokens.estimated === 'boolean') parts.push('estimated=' + (tokens.estimated ? '1' : '0'));
  return parts.join(';');
}

function csvRow(entry) {
  const cells = [
    entry.id,
    entry.ts,
    formatIsoTime(entry.ts),
    entry.kind,
    entry.tool,
    entry.risk,
    entry.dataLevel,
    entry.egressLevel,
    formatCategories(entry.categories),
    entry.origin,
    entry.decision,
    entry.reason,
    entry.outcome,
    entry.grantScope,
    entry.durationMs,
    formatTokens(entry.tokens),
    entry.error,
    entry.summary,
  ];
  return cells.map(escapeCsvField).join(',');
}

// ---------------------------------------------------------------------------
// 审计日志实例
// ---------------------------------------------------------------------------

/**
 * 创建审计日志。
 * @param {object} [options]
 * @param {string} [options.file] 持久化文件路径；空串 = 纯内存（不排任何定时器）
 * @param {number} [options.maxEntries] 容量上限（默认 2000，最小 1）
 * @param {Function|number} [options.now] 时间源（默认 Date.now）
 * @param {{ encrypt: Function, decrypt: Function }|null} [options.encryption] 加密适配器（同步或 Promise 返回值均可）
 * @param {number} [options.debounceMs] record 后合并落盘的去抖间隔（默认 300ms）
 */
function createAuditLog(options = {}) {
  const settings = isPlainObject(options) ? options : {};
  const file = typeof settings.file === 'string' && settings.file.trim() ? settings.file : '';
  const clock = typeof settings.now === 'function' || typeof settings.now === 'number' ? settings.now : Date.now;
  const rawMax = toNonNegativeNumber(settings.maxEntries);
  const maxEntries = rawMax === undefined || rawMax < 1
    ? PERF_BUDGET.memory.auditMaxEntries
    : Math.max(1, Math.floor(rawMax));
  const rawDebounce = toNonNegativeNumber(settings.debounceMs);
  const debounceMs = rawDebounce === undefined ? DEFAULT_DEBOUNCE_MS : Math.floor(rawDebounce);
  const encryption = settings.encryption || null;
  if (encryption !== null) {
    if (typeof encryption !== 'object' || typeof encryption.encrypt !== 'function' || typeof encryption.decrypt !== 'function') {
      throw new TypeError('audit encryption adapter must provide encrypt() and decrypt()');
    }
  }

  let entries = [];            // 按 ts/id 升序（最旧在前）
  let evicted = 0;             // 累计淘汰条数（实例内累计，不随 clear 重置）
  let totalBytes = 0;          // entries 的近似 JSON 字节数
  let nextId = 1;
  let storageWarning = '';
  let timer = null;
  let writePromise = null;     // 进行中的异步落盘任务（异步加密适配器）
  let writeError = '';
  let writes = 0;              // 成功落盘次数（统计/测试用）
  let tmpSeq = 0;
  let loaded = false;

  let readyResolve;
  const ready = new Promise(resolve => { readyResolve = resolve; });

  function finishInit() {
    if (loaded) return;
    loaded = true;
    readyResolve();
  }

  // --- 持久化原语 ---

  function atomicWriteSync(target, buffer) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      fs.writeFileSync(temporary, buffer, { mode: 0o600 });
      fs.renameSync(temporary, target);
    } finally {
      try { fs.unlinkSync(temporary); } catch { /* 已 rename 或无需清理 */ }
    }
  }

  async function atomicWriteAsync(target, buffer) {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      await fsp.writeFile(temporary, buffer, { mode: 0o600 });
      await fsp.rename(temporary, target);
    } finally {
      await fsp.rm(temporary, { force: true }).catch(() => {});
    }
  }

  function encodePayload() {
    const payload = JSON.stringify({ version: AUDIT_FILE_VERSION, savedAt: Date.now(), entries });
    if (!encryption) return payload;
    return encryption.encrypt(payload);
  }

  // preferAsync=true 时即使加密适配器同步返回也走异步原子写（去抖定时器路径，避免主线程同步落盘）；
  // flush/clear 走 preferAsync=false（有 file 时同步原子写，可与 flush() 返回值同步判断）。
  function writeNow(preferAsync = false) {
    if (writePromise) {
      // 等待进行中的异步写完成后再写最新快照，保证 flush 返回时磁盘为最新状态。
      return writePromise.then(() => writeNow(preferAsync), () => writeNow(preferAsync));
    }
    let encoded;
    try {
      encoded = encodePayload();
    } catch (error) {
      writeError = errorMessage(error);
      return false;
    }
    if (isThenable(encoded) || preferAsync) {
      let task;
      task = Promise.resolve(encoded)
        .then(buffer => atomicWriteAsync(file, toWritableBuffer(buffer)))
        .then(() => {
          writeError = '';
          writes += 1;
          return true;
        }, error => {
          writeError = errorMessage(error);
          return false;
        })
        .finally(() => {
          if (writePromise === task) writePromise = null;
        });
      writePromise = task;
      return task;
    }
    try {
      atomicWriteSync(file, toWritableBuffer(encoded));
      writeError = '';
      writes += 1;
      return true;
    } catch (error) {
      writeError = errorMessage(error);
      return false;
    }
  }

  function cancelTimer() {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
  }

  function schedulePersist() {
    if (!file || timer) return;
    timer = setTimeout(() => {
      timer = null;
      try {
        // 去抖到点后异步落盘；异步解密尚未完成时先等 ready 再写。
        const task = loaded ? writeNow(true) : ready.then(() => writeNow(true));
        if (isThenable(task)) task.catch(() => {});
      } catch {
        // 写盘失败已记录在 writeError，定时写盘异常不影响运行循环。
      }
    }, debounceMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  // --- 载入 ---

  function handleCorrupt() {
    const backup = file + '.corrupt';
    let isolated = false;
    try {
      fs.rmSync(backup, { force: true });
      fs.renameSync(file, backup);
      isolated = true;
    } catch {
      isolated = false;
    }
    storageWarning = isolated ? AUDIT_CORRUPT_WARNING : AUDIT_QUARANTINE_FAILED_WARNING;
  }

  function parsePayload(text) {
    let content = text;
    if (Buffer.isBuffer(content)) content = content.toString('utf8');
    if (typeof content !== 'string') throw new TypeError('audit decrypt result must be string or Buffer');
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed)) return parsed;
    if (isPlainObject(parsed) && Array.isArray(parsed.entries)) return parsed.entries;
    throw new TypeError('audit payload shape invalid');
  }

  function normalizeLoadedEntry(raw) {
    if (!isPlainObject(raw)) return null;
    const ts = toNonNegativeNumber(raw.ts);
    if (ts === undefined) return null;
    const id = Number.isInteger(raw.id) && raw.id > 0 ? raw.id : 0;
    return { id, ...normalizeFields(raw, Math.floor(ts)) };
  }

  function adoptLoaded(list) {
    const loadedEntries = [];
    for (const raw of list) {
      const normalized = normalizeLoadedEntry(raw);
      if (normalized) loadedEntries.push(normalized);
    }
    loadedEntries.sort(compareAsc);
    if (!entries.length) {
      // 常规路径：初始化完成前没有新记录，沿用文件中的 id。
      const seen = new Set();
      for (const item of loadedEntries) {
        if (!item.id || seen.has(item.id)) item.id = 0;
        else seen.add(item.id);
      }
      let maxId = 0;
      for (const item of loadedEntries) if (item.id > maxId) maxId = item.id;
      if (maxId + 1 > nextId) nextId = maxId + 1;
      for (const item of loadedEntries) if (!item.id) item.id = nextId++;
      entries = loadedEntries.sort(compareAsc);
    } else {
      // 异步解密完成前已有新记录：为载入条目重新分配自增 id，保证实例内唯一。
      for (const item of loadedEntries) item.id = nextId++;
      entries = loadedEntries.concat(entries).sort(compareAsc);
    }
    totalBytes = entries.reduce((sum, item) => sum + entryBytes(item), 0);
    enforceLimit();
  }

  function initWithFile() {
    let buffer;
    try {
      buffer = fs.readFileSync(file);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        finishInit();
        return;
      }
      storageWarning = AUDIT_READ_WARNING;
      finishInit();
      return;
    }
    if (!encryption) {
      try {
        adoptLoaded(parsePayload(buffer.toString('utf8')));
      } catch {
        handleCorrupt();
      }
      finishInit();
      return;
    }
    let decrypted;
    try {
      decrypted = encryption.decrypt(buffer);
    } catch {
      handleCorrupt();
      finishInit();
      return;
    }
    if (isThenable(decrypted)) {
      // 异步解密：读取字节在创建时同步完成，解密与解析在 ready 完成前结束。
      Promise.resolve(decrypted).then(text => {
        try {
          adoptLoaded(parsePayload(text));
        } catch {
          handleCorrupt();
        }
      }, () => {
        handleCorrupt();
      }).then(finishInit, finishInit);
      return;
    }
    try {
      adoptLoaded(parsePayload(decrypted));
    } catch {
      handleCorrupt();
    }
    finishInit();
  }

  // --- 容量 ---

  function enforceLimit() {
    if (entries.length <= maxEntries) return;
    const overflow = entries.length - maxEntries;
    const removed = entries.splice(0, overflow);
    for (const item of removed) totalBytes -= entryBytes(item);
    if (totalBytes < 0) totalBytes = 0;
    evicted += removed.length;
  }

  // --- 对外 API ---

  /** 追加一条审计记录：白名单规范化后存储，返回条目副本（含 id、ts）；非法入参返回 null。 */
  function record(input) {
    if (!isPlainObject(input)) return null;
    let fields;
    try {
      fields = createAuditEntry(input, clock);
    } catch {
      return null;
    }
    const entry = { id: nextId++, ...fields };
    entries.push(entry);
    totalBytes += entryBytes(entry);
    enforceLimit();
    schedulePersist();
    return cloneEntry(entry);
  }

  function toFilterSet(value) {
    if (typeof value === 'string') {
      const name = value.trim();
      return name ? new Set([name]) : null;
    }
    if (Array.isArray(value)) {
      const set = new Set();
      for (const item of value) {
        if (typeof item === 'string' && item.trim()) set.add(item.trim());
      }
      return set.size ? set : null;
    }
    return null;
  }

  function selectEntries(filter, paginate) {
    const source = isPlainObject(filter) ? filter : {};
    const from = toNonNegativeNumber(source.from);
    const to = toNonNegativeNumber(source.to);
    const kinds = toFilterSet(source.kind);
    const tools = toFilterSet(source.tool);
    const risks = toFilterSet(source.risk);
    const decisions = toFilterSet(source.decision);
    const outcomes = toFilterSet(source.outcome);
    let origins = null;
    if (typeof source.origin === 'string' && source.origin.trim()) {
      const wanted = normalizeAuditOrigin(source.origin);
      origins = wanted ? new Set([wanted]) : new Set();
    } else if (Array.isArray(source.origin)) {
      origins = new Set();
      for (const item of source.origin) {
        const wanted = normalizeAuditOrigin(item);
        if (wanted) origins.add(wanted);
      }
    }

    const matched = [];
    for (const entry of entries) {
      if (from !== undefined && entry.ts < from) continue;
      if (to !== undefined && entry.ts > to) continue;
      if (kinds && !kinds.has(entry.kind)) continue;
      if (tools && !(entry.tool && tools.has(entry.tool))) continue;
      if (risks && !(entry.risk && risks.has(entry.risk))) continue;
      if (decisions && !(entry.decision && decisions.has(entry.decision))) continue;
      if (outcomes && !(entry.outcome && outcomes.has(entry.outcome))) continue;
      if (origins) {
        if (origins.size === 0) continue;
        if (!(entry.origin && origins.has(entry.origin))) continue;
      }
      matched.push(entry);
    }
    matched.sort(compareDesc);

    const total = matched.length;
    if (!paginate) return { total, items: matched };
    let limit = toNonNegativeNumber(source.limit);
    limit = limit === undefined ? DEFAULT_QUERY_LIMIT : Math.floor(limit);
    if (limit < 1) limit = 1;
    if (limit > MAX_QUERY_LIMIT) limit = MAX_QUERY_LIMIT;
    let offset = toNonNegativeNumber(source.offset);
    offset = offset === undefined ? 0 : Math.floor(offset);
    const items = matched.slice(offset, offset + limit);
    return { total, items };
  }

  /** 检索：按 ts/id 倒序（最新在前），分页 limit clamp 1..500；返回 { total, items }（items 为副本）。 */
  function query(filter = {}) {
    const result = selectEntries(filter, true);
    return { total: result.total, items: result.items.map(cloneEntry) };
  }

  /**
   * 导出：format 仅支持 'json' | 'csv'（大小写不敏感），其余抛 TypeError。
   * 导出应用 filter 的全部筛选条件（忽略 limit/offset，导出全部命中条目）；内容已在入库时脱敏。
   */
  function exportEntries(format = 'json', filter = {}) {
    const raw = format === undefined || format === null ? 'json' : format;
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (normalized !== 'json' && normalized !== 'csv') {
      throw new TypeError(`Unsupported audit export format: ${String(raw)}`);
    }
    const { items } = selectEntries(filter, false);
    if (normalized === 'json') {
      const exportedAt = formatIsoTime(resolveTimestamp(clock));
      return JSON.stringify({ exportedAt, entries: items.map(cloneEntry) }, null, 2);
    }
    const lines = [AUDIT_CSV_COLUMNS.join(',')];
    for (const entry of items) lines.push(csvRow(entry));
    return lines.join('\r\n') + '\r\n';
  }

  function computePersisted() {
    return Boolean(file) && loaded && !timer && !writePromise && !writeError;
  }

  function stats() {
    return {
      entries: entries.length,
      evicted,
      maxEntries,
      bytes: totalBytes,
      storageWarning,
      persisted: computePersisted(),
      file,
      pendingTimer: Boolean(timer),
      pendingWrite: Boolean(timer || writePromise),
      writes,
      lastWriteError: writeError,
    };
  }

  /** 清空全部条目；有 file 时立即持久化。返回 false（纯内存）或 true（同步落盘）/ Promise<boolean>（异步适配器或后台写进行中）。 */
  function clear() {
    cancelTimer();
    entries = [];
    totalBytes = 0;
    if (!file) return false;
    if (!loaded) return ready.then(() => writeNow());
    return writeNow();
  }

  /**
   * 立即持久化：无 file 返回 false；同步路径返回 boolean（同步原子写 tmp + rename）；
   * 加密适配器异步返回或去抖后台写仍在进行时返回 Promise<boolean>（等待在途写完成后再写最新快照，避免旧快照覆盖新数据）。
   */
  function flush() {
    if (!file) return false;
    cancelTimer();
    if (!loaded) return ready.then(() => writeNow());
    return writeNow();
  }

  /** 初始化（载入 / 解密）完成的 Promise；始终 resolve。 */
  function whenReady() {
    return ready.then(() => undefined);
  }

  if (file) initWithFile();
  else finishInit();

  return {
    record,
    query,
    export: exportEntries,
    stats,
    clear,
    flush,
    whenReady,
  };
}

module.exports = {
  createAuditLog,
  createAuditEntry,
  normalizeAuditOrigin,
  escapeCsvField,
  AUDIT_KINDS,
  AUDIT_DECISIONS,
  AUDIT_OUTCOMES,
  AUDIT_GRANT_SCOPES,
  AUDIT_CSV_COLUMNS,
  AUDIT_FILE_VERSION,
  AUDIT_CORRUPT_WARNING,
  AUDIT_QUARANTINE_FAILED_WARNING,
  AUDIT_READ_WARNING,
  AUDIT_MAX_TEXT_LENGTH: MAX_TEXT_LENGTH,
  DEFAULT_AUDIT_KIND: DEFAULT_KIND,
};
