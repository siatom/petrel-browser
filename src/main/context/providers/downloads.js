'use strict';

// A4 常驻数据源 Provider：下载记录摘要（downloads）。
//
// 设计约束（docs/agent-context-adr.md D5/D7、docs/agent-adr.md D1、agent-todo.md §4 A4）：
// - 零空闲开销（PF1）：模块加载与创建实例不建定时器、不建监听、不分配环形缓冲；
//   只消费事件总线合批派发的 DOWNLOAD_START / DOWNLOAD_DONE 事件，不直接挂 session/will-download；
// - 只保留摘要：文件名（取 basename、脱敏后截断，丢弃本地目录路径）、脱敏 URL（query 敏感参数占位
//   并截断）、归一化状态、size/received、时间戳；
// - DOWNLOAD_DONE 以同一 id 合并到 START 记录（状态/大小/时间更新），不新增条目；
// - 容量上限：唯一下载记录 ≤ maxEntries（默认 50），超出丢最旧并累计 dropped；
// - snapshot() 输出最近 snapshotLimit（默认 20）条摘要副本 + 统计，不暴露内部对象引用；
// - 生命周期：start() 开启一次新会话，stop() 清空本次启动状态且可再次 start，
//   dispose() 后所有方法安全无副作用。

const { AGENT_EVENTS } = require('../events');
const { createRedactionContext, redactPageUrl, redactTextWithPlaceholders } = require('../../redact');

const DEFAULT_MAX_ENTRIES = 50;
const DEFAULT_SNAPSHOT_LIMIT = 20;
const DEFAULT_MAX_FILENAME_LENGTH = 120;
const DEFAULT_MAX_URL_LENGTH = 300;
const DOWNLOAD_EVENTS = Object.freeze([AGENT_EVENTS.DOWNLOAD_START, AGENT_EVENTS.DOWNLOAD_DONE]);
const DOWNLOAD_EVENT_SET = new Set(DOWNLOAD_EVENTS);
// 允许的状态（对齐 downloads.js 的 row.state 与 Electron done state）。
const ALLOWED_STATES = Object.freeze(['started', 'active', 'paused', 'completed', 'cancelled', 'interrupted']);
const STATE_ALIASES = Object.freeze({
  done: 'completed',
  complete: 'completed',
  success: 'completed',
  finished: 'completed',
  canceled: 'cancelled',
  failed: 'interrupted',
  error: 'interrupted',
});

function positiveInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`createDownloadsProvider: ${name} must be a positive integer`);
  return value;
}

// 截断到 max 字符以内（含省略号），保证返回长度 ≤ max。
function clip(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  if (max <= 1) return value.slice(0, Math.max(0, max));
  return value.slice(0, max - 1) + '…';
}

function defaultRedactText(text) {
  return redactTextWithPlaceholders(text, createRedactionContext());
}

function defaultRedactUrl(raw) {
  return redactPageUrl(raw, { context: createRedactionContext() });
}

function finiteNumberOrNull(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function readTimestamp(event, payload, now) {
  const candidates = [event.at, payload ? payload.ts : undefined, payload ? payload.at : undefined, payload ? payload.timestamp : undefined];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return Math.floor(candidate);
  }
  const fallback = now();
  return typeof fallback === 'number' && Number.isFinite(fallback) ? Math.floor(fallback) : 0;
}

function normalizeState(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const key = raw.trim().toLowerCase();
  if (!key) return fallback;
  if (ALLOWED_STATES.includes(key)) return key;
  return STATE_ALIASES[key] || fallback;
}

function readDownloadId(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const raw = payload.id !== undefined ? payload.id : payload.downloadId;
  if (Number.isInteger(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 64);
  return null;
}

/**
 * @param {Object} [options]
 * @param {number} [options.maxEntries=50] 唯一下载记录上限。
 * @param {number} [options.snapshotLimit=20] snapshot() 返回条目上限（最近活动优先）。
 * @param {number} [options.maxFilenameLength=120] 文件名截断上限（脱敏后）。
 * @param {number} [options.maxUrlLength=300] 脱敏后 URL 截断上限（字符）。
 * @param {() => number} [options.now] 可注入时钟。
 * @param {(text: string) => string} [options.redact] 可注入文本脱敏函数（用于文件名），默认占位符脱敏。
 * @param {(url: string) => string} [options.redactUrl] 可注入 URL 脱敏函数，默认 redactPageUrl。
 * @returns {import('./index').ContextProvider}
 */
function createDownloadsProvider(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const maxEntries = positiveInteger(opts.maxEntries, DEFAULT_MAX_ENTRIES, 'maxEntries');
  const snapshotLimit = positiveInteger(opts.snapshotLimit, DEFAULT_SNAPSHOT_LIMIT, 'snapshotLimit');
  const maxFilenameLength = positiveInteger(opts.maxFilenameLength, DEFAULT_MAX_FILENAME_LENGTH, 'maxFilenameLength');
  const maxUrlLength = positiveInteger(opts.maxUrlLength, DEFAULT_MAX_URL_LENGTH, 'maxUrlLength');
  const redact = typeof opts.redact === 'function' ? opts.redact : defaultRedactText;
  const redactUrl = typeof opts.redactUrl === 'function' ? opts.redactUrl : defaultRedactUrl;

  const providerId = 'downloads';
  let started = false;
  let disposed = false;

  let entries = null;
  let orderRing = null;
  let orderHead = 0;
  let orderCount = 0;

  let counters = null;
  let entrySeq = 0;
  let anonSeq = 0;

  function emptyCounters() {
    return { seen: 0, total: 0, updated: 0, dropped: 0, errors: 0 };
  }

  function resetSession() {
    entries = null;
    orderRing = null;
    orderHead = 0;
    orderCount = 0;
    counters = emptyCounters();
    entrySeq = 0;
    anonSeq = 0;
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

  function redactTextSafely(raw) {
    try {
      const out = redact(raw);
      if (typeof out === 'string') return out;
      if (out === null || out === undefined) return '';
      return String(out);
    } catch {
      counters.errors += 1;
      try { return defaultRedactText(raw); } catch { return ''; }
    }
  }

  function redactUrlSafely(raw) {
    try {
      const out = redactUrl(raw);
      if (typeof out === 'string') return clip(out, maxUrlLength);
      return '';
    } catch {
      counters.errors += 1;
      try { return clip(defaultRedactUrl(raw), maxUrlLength); } catch { return ''; }
    }
  }

  // 文件名只保留 basename（丢弃本地目录路径，避免把用户名/目录结构带进摘要），再脱敏 + 截断。
  function readFilename(payload) {
    if (!payload) return '';
    const raw = payload.filename ?? payload.file ?? payload.name ?? payload.savePath ?? payload.path;
    if (typeof raw !== 'string' || !raw.trim()) return '';
    const parts = raw.trim().split(/[\\/]+/).filter(Boolean);
    const base = parts.length ? parts[parts.length - 1] : raw.trim();
    return clip(redactTextSafely(base), maxFilenameLength);
  }

  function ingest(event) {
    const payload = event.payload && typeof event.payload === 'object' ? event.payload : null;
    counters.seen += 1;
    if (!payload) return;
    const isDone = event.type === AGENT_EVENTS.DOWNLOAD_DONE;
    const id = readDownloadId(payload);
    const filename = readFilename(payload);
    const urlRaw = payload.url !== undefined ? payload.url : payload.sourceUrl;
    const url = typeof urlRaw === 'string' && urlRaw.trim() ? redactUrlSafely(urlRaw.trim()) : '';
    if (!id && !filename && !url) return; // 无任何标识的事件直接忽略
    const state = normalizeState(payload.state ?? payload.status, isDone ? 'completed' : 'started');
    const size = finiteNumberOrNull(payload.size ?? payload.total ?? payload.totalBytes);
    const received = finiteNumberOrNull(payload.received ?? payload.receivedBytes);
    const ts = readTimestamp(event, payload, now);

    counters.total += 1;
    ensureStore();
    const key = id !== null ? 'id:' + id : 'anon:' + (anonSeq += 1);
    const existing = entries.get(key);
    if (existing) {
      existing.state = state;
      if (filename) existing.filename = filename;
      if (url) existing.url = url;
      if (size !== null) existing.size = size;
      if (received !== null) existing.received = received;
      if (ts > existing.lastTs) existing.lastTs = ts;
      existing.seq = ++entrySeq;
      counters.updated += 1;
      return;
    }
    const record = {
      id,
      filename,
      url,
      state,
      size,
      received,
      firstTs: ts,
      lastTs: ts,
      seq: ++entrySeq,
    };
    if (orderCount === maxEntries) evictOldest();
    entries.set(key, record);
    pushKey(key);
  }

  function refresh(ctx, batch) {
    if (disposed) return;
    if (!Array.isArray(batch) || batch.length === 0) return;
    for (let index = 0; index < batch.length; index += 1) {
      const event = batch[index];
      if (!event || !DOWNLOAD_EVENT_SET.has(event.type)) continue;
      ingest(event);
    }
  }

  function snapshot() {
    if (disposed || !entries || entries.size === 0) {
      return {
        id: providerId,
        total: counters ? counters.total : 0,
        updated: counters ? counters.updated : 0,
        dropped: counters ? counters.dropped : 0,
        stored: entries && !disposed ? entries.size : 0,
        truncated: false,
        items: [],
      };
    }
    const all = [...entries.values()];
    all.sort((a, b) => (b.lastTs - a.lastTs) || (b.seq - a.seq));
    const take = all.length > snapshotLimit ? all.slice(0, snapshotLimit) : all;
    const items = take.map(record => ({
      id: record.id,
      filename: record.filename,
      url: record.url,
      state: record.state,
      size: record.size,
      received: record.received,
      ts: record.lastTs,
    }));
    return {
      id: providerId,
      total: counters.total,
      updated: counters.updated,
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
    labelKey: 'agent.context.downloads',
    dataLevel: 'L1',
    costTier: 'low',
    events: DOWNLOAD_EVENTS,
    autoActivate: false,
    start,
    refresh,
    stop,
    dispose,
    snapshot,
  };
}

module.exports = {
  createDownloadsProvider,
  DOWNLOAD_EVENTS,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_SNAPSHOT_LIMIT,
};
