'use strict';

// A4 常驻数据源 Provider：控制台消息与未捕获异常（console）。
//
// 设计约束（docs/agent-context-adr.md D5/D7、docs/agent-adr.md D1/D7、agent-todo.md §4 A4）：
// - 零空闲开销（PF1）：模块加载与创建实例都不建定时器、不建监听、不分配环形缓冲；
//   只有 refresh(ctx, batch) 真正收到事件时才惰性分配缓冲（start/stop 也不排定时器）；
// - 事件驱动（PF3）：只消费事件总线合批派发的 AGENT_EVENTS.CONSOLE_MESSAGE 事件，
//   本模块不 publish、不订阅、不直接触碰 Electron；
// - 脱敏顺序固定为「先脱敏、再截断」：避免敏感值在截断边界被截成不再匹配模式的前缀而泄露；
// - 级别过滤：默认只保留 error/warn（可配置 levels），其余级别只计数不落缓冲；
// - 去重折叠：按 (level, 脱敏后文本) 折叠为一条，计数 count 并维护 firstTs/lastTs；
// - 容量上限：唯一条目数 ≤ maxEntries（默认 500，与 PERF_BUDGET.memory.consoleLogMaxEntries 同源），
//   超出丢最旧并累计 dropped；
// - snapshot() 只输出轻量摘要副本（最近 snapshotLimit 条 { level, text, count, lastTs } + 统计），
//   不返回内部对象引用，外部修改不影响内部状态；
// - 生命周期：start() 开启一次新会话（清空状态），stop() 清空本次启动状态且可再次 start，
//   dispose() 后 refresh/snapshot/start/stop/dispose 均安全无副作用（幂等）。

const { AGENT_EVENTS } = require('../events');
const { createRedactionContext, redactTextWithPlaceholders } = require('../../redact');
const { PERF_BUDGET } = require('../../../shared/agent-perf-budget');

// 默认容量与性能预算契约同源（src/shared/agent-perf-budget.js → memory.consoleLogMaxEntries = 500）。
const DEFAULT_MAX_ENTRIES = PERF_BUDGET.memory.consoleLogMaxEntries;
const DEFAULT_SNAPSHOT_LIMIT = 30;
const DEFAULT_MAX_TEXT_LENGTH = 500;
const DEFAULT_LEVELS = Object.freeze(['error', 'warn']);
const LEVEL_ALIASES = Object.freeze({ warning: 'warn', err: 'error' });
const LEVEL_NAME_MAX = 16;
// 事件 payload 中允许读取文本的字段（按优先级）。
const TEXT_KEYS = Object.freeze(['text', 'message', 'msg']);

function positiveInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`createConsoleProvider: ${name} must be a positive integer`);
  return value;
}

function normalizeLevel(raw) {
  if (typeof raw !== 'string') return 'log';
  const level = raw.trim().toLowerCase();
  if (!level) return 'log';
  const mapped = LEVEL_ALIASES[level] || level;
  return mapped.length > LEVEL_NAME_MAX ? mapped.slice(0, LEVEL_NAME_MAX) : mapped;
}

function normalizeLevels(levels) {
  const source = levels === undefined || levels === null ? DEFAULT_LEVELS : levels;
  if (!Array.isArray(source)) throw new TypeError('createConsoleProvider: levels must be an array of level names');
  const set = new Set();
  for (const item of source) {
    if (typeof item !== 'string' || !item.trim()) throw new TypeError('createConsoleProvider: levels entries must be non-empty strings');
    set.add(normalizeLevel(item));
  }
  return set;
}

// 截断到 max 字符以内（含省略号），保证返回长度 ≤ max。
function clip(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  if (max <= 1) return value.slice(0, Math.max(0, max));
  return value.slice(0, max - 1) + '…';
}

// 默认脱敏：占位符口径（<已脱敏:类别#序号>），每次调用使用全新的序号上下文，保证同文本脱敏结果稳定可去重。
function defaultRedact(text) {
  return redactTextWithPlaceholders(text, createRedactionContext());
}

function messageOf(error) {
  return error && error.message ? String(error.message) : String(error);
}

/**
 * @param {Object} [options]
 * @param {number} [options.maxEntries=500] 环形缓冲唯一条目上限。
 * @param {string[]} [options.levels=['error','warn']] 保留的级别（小写归一化，warning→warn）。
 * @param {number} [options.maxTextLength=500] 单条文本脱敏后截断上限（字符）。
 * @param {number} [options.snapshotLimit=30] snapshot() 返回的条目上限（最近活动优先）。
 * @param {() => number} [options.now] 可注入时钟（仅事件缺少时间戳时回退使用）。
 * @param {(text: string) => string} [options.redact] 可注入脱敏函数，默认占位符脱敏。
 * @returns {import('./index').ContextProvider}
 */
function createConsoleProvider(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const maxEntries = positiveInteger(opts.maxEntries, DEFAULT_MAX_ENTRIES, 'maxEntries');
  const snapshotLimit = positiveInteger(opts.snapshotLimit, DEFAULT_SNAPSHOT_LIMIT, 'snapshotLimit');
  const maxTextLength = positiveInteger(opts.maxTextLength, DEFAULT_MAX_TEXT_LENGTH, 'maxTextLength');
  const levelSet = normalizeLevels(opts.levels);
  const levelList = Object.freeze([...levelSet]);
  const redact = typeof opts.redact === 'function' ? opts.redact : defaultRedact;

  const providerId = 'console';
  let started = false;
  let disposed = false;

  // 惰性分配的存储：entries Map 保存唯一条目；orderRing 保存插入顺序用于 O(1) 淘汰最旧。
  let entries = null;
  let orderRing = null;
  let orderHead = 0;
  let orderCount = 0;

  // 统计计数器（会话级，start/stop 重置）。
  let counters = null;

  // 单调序号：同一时间戳下让最近活跃的条目稳定排在前面。
  let entrySeq = 0;

  function emptyCounters() {
    return { seen: 0, filtered: 0, total: 0, deduped: 0, dropped: 0, errors: 0 };
  }

  function resetSession() {
    entries = null;
    orderRing = null;
    orderHead = 0;
    orderCount = 0;
    counters = emptyCounters();
    entrySeq = 0;
  }

  function ensureStore() {
    if (entries) return;
    entries = new Map();
    orderRing = new Array(maxEntries);
    orderHead = 0;
    orderCount = 0;
  }

  function evictOldest() {
    if (orderCount === 0) return;
    const key = orderRing[orderHead];
    orderRing[orderHead] = undefined;
    orderHead = (orderHead + 1) % maxEntries;
    orderCount -= 1;
    if (entries.delete(key)) counters.dropped += 1;
  }

  function pushKey(key) {
    if (orderCount === maxEntries) evictOldest();
    const tail = (orderHead + orderCount) % maxEntries;
    orderRing[tail] = key;
    orderCount += 1;
  }

  function readTimestamp(event, payload) {
    const candidates = [event.at, payload ? payload.ts : undefined, payload ? payload.at : undefined, payload ? payload.timestamp : undefined];
    for (const candidate of candidates) {
      if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return Math.floor(candidate);
    }
    const fallback = now();
    return typeof fallback === 'number' && Number.isFinite(fallback) ? Math.floor(fallback) : 0;
  }

  function readRawText(event, payload) {
    if (typeof event.payload === 'string') return event.payload;
    if (!payload) return '';
    for (const key of TEXT_KEYS) {
      const value = payload[key];
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    }
    return '';
  }

  // 脱敏失败（注入函数抛错/返回非法值）时回退到内置占位符脱敏，不让原文直接落缓冲。
  function redactSafely(raw) {
    try {
      const out = redact(raw);
      if (typeof out === 'string') return out;
      if (out === null || out === undefined) return '';
      return String(out);
    } catch (error) {
      counters.errors += 1;
      try { return defaultRedact(raw); } catch { return ''; }
    }
  }

  function ingest(event) {
    if (!event || typeof event !== 'object') return;
    const payload = event.payload && typeof event.payload === 'object' ? event.payload : null;
    const rawLevel = payload ? (payload.level ?? 'log') : 'log';
    const level = normalizeLevel(rawLevel);
    counters.seen += 1;
    // 先过滤级别再脱敏：被过滤的级别不进入脱敏/去重/缓冲路径，省掉不必要的正则开销。
    if (!levelSet.has(level)) {
      counters.filtered += 1;
      return;
    }
    const rawText = readRawText(event, payload);
    if (!rawText) {
      counters.filtered += 1;
      return;
    }
    const text = clip(redactSafely(rawText), maxTextLength);
    if (!text) {
      counters.filtered += 1;
      return;
    }
    const ts = readTimestamp(event, payload);
    counters.total += 1;
    ensureStore();
    const key = level + '\u0000' + text;
    const existing = entries.get(key);
    if (existing) {
      existing.count += 1;
      if (ts > existing.lastTs) existing.lastTs = ts;
      existing.seq = ++entrySeq;
      counters.deduped += 1;
      return;
    }
    const entry = { level, text, count: 1, firstTs: ts, lastTs: ts, seq: ++entrySeq };
    if (orderCount === maxEntries) evictOldest();
    entries.set(key, entry);
    pushKey(key);
  }

  function refresh(ctx, batch) {
    if (disposed) return;
    if (!Array.isArray(batch) || batch.length === 0) return;
    for (let index = 0; index < batch.length; index += 1) {
      const event = batch[index];
      if (!event || event.type !== AGENT_EVENTS.CONSOLE_MESSAGE) continue;
      ingest(event);
    }
  }

  function snapshot() {
    const isDisposed = disposed;
    const emptyItems = [];
    if (isDisposed || !entries || entries.size === 0) {
      const stored = isDisposed || !entries ? 0 : entries.size;
      return {
        id: providerId,
        levels: levelList.slice(),
        total: counters ? counters.total : 0,
        filtered: counters ? counters.filtered : 0,
        deduped: counters ? counters.deduped : 0,
        dropped: counters ? counters.dropped : 0,
        stored,
        truncated: false,
        items: emptyItems,
      };
    }
    const all = [...entries.values()];
    // 最近活动优先（lastTs 降序；同一时间戳按更新序号降序）。
    all.sort((a, b) => (b.lastTs - a.lastTs) || (b.seq - a.seq));
    const take = all.length > snapshotLimit ? all.slice(0, snapshotLimit) : all;
    // 输出全新对象，避免外部修改内部条目引用。
    const items = take.map(item => ({ level: item.level, text: item.text, count: item.count, lastTs: item.lastTs }));
    return {
      id: providerId,
      levels: levelList.slice(),
      total: counters.total,
      filtered: counters.filtered,
      deduped: counters.deduped,
      dropped: counters.dropped,
      stored: entries.size,
      truncated: entries.size > items.length,
      items,
    };
  }

  function start() {
    if (disposed || started) return;
    started = true;
    resetSession();
  }

  function stop() {
    if (disposed) return;
    started = false;
    resetSession();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    started = false;
    resetSession();
  }

  resetSession();

  return {
    id: providerId,
    labelKey: 'agent.context.console',
    dataLevel: 'L1',
    costTier: 'low',
    events: Object.freeze([AGENT_EVENTS.CONSOLE_MESSAGE]),
    autoActivate: false,
    start,
    refresh,
    stop,
    dispose,
    snapshot,
  };
}

module.exports = {
  createConsoleProvider,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_SNAPSHOT_LIMIT,
  DEFAULT_MAX_TEXT_LENGTH,
};
