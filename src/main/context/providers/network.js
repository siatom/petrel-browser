'use strict';

// A4 常驻数据源 Provider：常驻网络请求摘要（network）。
//
// 设计约束（docs/agent-context-adr.md D5/D7、docs/agent-adr.md D1/D7、agent-todo.md §4 A4）：
// - 零空闲开销（PF1）：模块加载与创建实例都不建定时器、不建监听、不分配环形缓冲；
//   只消费事件总线合批派发的 AGENT_EVENTS.NETWORK_REQUEST 事件，不直接挂 webRequest/CDP；
// - 只保留轻量摘要字段：method / 脱敏并截断的 url / status / type / duration / size / ts / tabId；
//   请求头、响应头、响应体一律不保留——响应体原文由外置层负责（options.externalize 只返回引用），
//   本模块最多记录 bodyRef（引用 id）与 bodySize（字节数）这类元数据，默认（未注入 externalize）
//   不保存任何响应体内容；
// - URL 先脱敏再截断：query 中的敏感参数（token/password/code/session 等）与 userinfo 被替换为
//   占位符，错误降级链路也不会把原始 query 带进摘要；
// - 容量上限：唯一请求摘要 ≤ maxEntries（默认 100，与 PERF_BUDGET.memory.networkCaptureMaxRecords
//   同源），超出丢最旧并累计 dropped；同 (method, status, 脱敏 url) 的重复请求折叠计数 count，
//   并维护 firstTs/lastTs；
// - snapshot() 只输出最近 snapshotLimit（默认 20）条摘要副本 + 统计，不暴露内部对象引用；
// - 生命周期：start() 开启一次新会话，stop() 清空本次启动状态且可再次 start，
//   dispose() 后所有方法安全无副作用。

const { AGENT_EVENTS } = require('../events');
const { createRedactionContext, redactPageUrl } = require('../../redact');
const { PERF_BUDGET } = require('../../../shared/agent-perf-budget');

// 默认容量与性能预算契约同源（src/shared/agent-perf-budget.js → memory.networkCaptureMaxRecords = 100）。
const DEFAULT_MAX_ENTRIES = PERF_BUDGET.memory.networkCaptureMaxRecords;
const DEFAULT_SNAPSHOT_LIMIT = 20;
const DEFAULT_MAX_URL_LENGTH = 300;
const DEFAULT_MAX_TYPE_LENGTH = 32;
const DEFAULT_MAX_METHOD_LENGTH = 12;
const MAX_BODY_REF_LENGTH = 128;

function positiveInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`createNetworkProvider: ${name} must be a positive integer`);
  return value;
}

// 截断到 max 字符以内（含省略号），保证返回长度 ≤ max。
function clip(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  if (max <= 1) return value.slice(0, Math.max(0, max));
  return value.slice(0, max - 1) + '…';
}

// 默认 URL 脱敏：去 userinfo、query/hash 敏感参数占位、路径与参数值里的密钥/PII 模式脱敏。
function defaultRedactUrl(raw) {
  return redactPageUrl(raw, { context: createRedactionContext() });
}

function messageOf(error) {
  return error && error.message ? String(error.message) : String(error);
}

function finiteNumberOrNull(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
}

function readTimestamp(event, payload) {
  const candidates = [event.at, payload ? payload.ts : undefined, payload ? payload.at : undefined, payload ? payload.timestamp : undefined];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return Math.floor(candidate);
  }
  return 0;
}

/**
 * @param {Object} [options]
 * @param {number} [options.maxEntries=100] 唯一请求摘要上限。
 * @param {number} [options.snapshotLimit=20] snapshot() 返回条目上限（最近活动优先）。
 * @param {number} [options.maxUrlLength=300] 脱敏后 URL 截断上限（字符）。
 * @param {() => number} [options.now] 可注入时钟。
 * @param {(url: string) => string} [options.redactUrl] 可注入 URL 脱敏函数，默认 redactPageUrl。
 * @param {(info: {url: string, method: string, status: number|null, type: string, body: *, size: number|null}) => (string|{ref?: string, size?: number}|null)} [options.externalize]
 *   可选响应体外置回调：只返回引用 id（与可选大小），本模块不保存 body 原文；未注入时不保存响应体。
 * @returns {import('./index').ContextProvider}
 */
function createNetworkProvider(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const maxEntries = positiveInteger(opts.maxEntries, DEFAULT_MAX_ENTRIES, 'maxEntries');
  const snapshotLimit = positiveInteger(opts.snapshotLimit, DEFAULT_SNAPSHOT_LIMIT, 'snapshotLimit');
  const maxUrlLength = positiveInteger(opts.maxUrlLength, DEFAULT_MAX_URL_LENGTH, 'maxUrlLength');
  const redactUrl = typeof opts.redactUrl === 'function' ? opts.redactUrl : defaultRedactUrl;
  const externalize = typeof opts.externalize === 'function' ? opts.externalize : null;

  const providerId = 'network';
  let started = false;
  let disposed = false;

  let entries = null;
  let orderRing = null;
  let orderHead = 0;
  let orderCount = 0;

  let counters = null;
  let entrySeq = 0;

  function emptyCounters() {
    return { seen: 0, invalid: 0, total: 0, deduped: 0, dropped: 0, errors: 0 };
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

  function redactUrlSafely(raw) {
    let out;
    try {
      out = redactUrl(raw);
      if (typeof out !== 'string') out = out === null || out === undefined ? '' : String(out);
    } catch (error) {
      counters.errors += 1;
      try { out = defaultRedactUrl(raw); } catch { out = ''; }
    }
    return clip(out, maxUrlLength);
  }

  function normalizeMethod(raw) {
    if (typeof raw !== 'string') return 'GET';
    const method = raw.trim().toUpperCase();
    return method ? method.slice(0, DEFAULT_MAX_METHOD_LENGTH) : 'GET';
  }

  // 读取响应体元数据 / 外置引用；无论哪条分支都不把 body 原文放进记录。
  function resolveBody(payload, info) {
    const declaredSize = finiteNumberOrNull(payload.bodySize ?? payload.responseBodySize);
    const body = payload.body !== undefined && payload.body !== null
      ? payload.body
      : (payload.responseBody !== undefined && payload.responseBody !== null ? payload.responseBody : undefined);
    if (body === undefined) return { bodyRef: null, bodySize: declaredSize };
    let bodySize = declaredSize;
    if (bodySize === null && typeof body === 'string') bodySize = body.length;
    // 默认（未注入 externalize）：只记录字节元数据，不保存任何响应体内容，也没有引用。
    if (!externalize) return { bodyRef: null, bodySize: finiteNumberOrNull(bodySize) };
    let bodyRef = null;
    try {
      const result = externalize({
        url: info.url,
        method: info.method,
        status: info.status,
        type: info.type,
        body,
        size: bodySize,
      });
      if (typeof result === 'string' && result) bodyRef = clip(result, MAX_BODY_REF_LENGTH);
      else if (result && typeof result === 'object') {
        if (typeof result.ref === 'string' && result.ref) bodyRef = clip(result.ref, MAX_BODY_REF_LENGTH);
        const size = finiteNumberOrNull(result.size);
        if (size !== null) bodySize = size;
      }
    } catch (error) {
      counters.errors += 1;
      bodyRef = null;
    }
    return { bodyRef, bodySize: finiteNumberOrNull(bodySize) };
  }

  function ingest(event) {
    const payload = event.payload && typeof event.payload === 'object' ? event.payload : null;
    counters.seen += 1;
    const rawUrl = payload && typeof payload.url === 'string' ? payload.url.trim() : '';
    if (!payload || !rawUrl) {
      counters.invalid += 1;
      return;
    }
    const url = redactUrlSafely(rawUrl);
    if (!url) {
      counters.invalid += 1;
      return;
    }
    const method = normalizeMethod(payload.method);
    const status = finiteNumberOrNull(payload.status ?? payload.statusCode);
    const typeRaw = payload.type ?? payload.resourceType ?? payload.resource_type ?? '';
    const type = clip(typeof typeRaw === 'string' ? typeRaw : '', DEFAULT_MAX_TYPE_LENGTH);
    const duration = finiteNumberOrNull(payload.duration ?? payload.durationMs ?? payload.duration_ms ?? payload.time);
    const size = finiteNumberOrNull(payload.size ?? payload.bytes ?? payload.encodedDataLength ?? payload.encoded_data_length ?? payload.contentLength);
    const tabId = Number.isInteger(payload.tabId) ? payload.tabId : null;
    const eventTs = readTimestamp(event, payload);
    const ts = eventTs > 0 ? eventTs : Math.floor(now());
    const body = resolveBody(payload, { url, method, status, type });

    counters.total += 1;
    ensureStore();
    const key = method + '\u0000' + (status === null ? '-' : status) + '\u0000' + url;
    const existing = entries.get(key);
    if (existing) {
      existing.count += 1;
      if (ts > existing.lastTs) existing.lastTs = ts;
      if (duration !== null) existing.duration = duration;
      if (size !== null) existing.size = size;
      if (tabId !== null) existing.tabId = tabId;
      if (body.bodyRef) existing.bodyRef = body.bodyRef;
      if (body.bodySize !== null) existing.bodySize = body.bodySize;
      existing.seq = ++entrySeq;
      counters.deduped += 1;
      return;
    }
    const record = {
      method,
      url,
      status,
      type,
      duration,
      size,
      tabId,
      count: 1,
      firstTs: ts,
      lastTs: ts,
      bodyRef: body.bodyRef,
      bodySize: body.bodySize,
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
      if (!event || event.type !== AGENT_EVENTS.NETWORK_REQUEST) continue;
      ingest(event);
    }
  }

  function snapshot() {
    if (disposed || !entries || entries.size === 0) {
      return {
        id: providerId,
        total: counters ? counters.total : 0,
        invalid: counters ? counters.invalid : 0,
        deduped: counters ? counters.deduped : 0,
        dropped: counters ? counters.dropped : 0,
        stored: entries && !disposed ? entries.size : 0,
        truncated: false,
        items: [],
      };
    }
    const all = [...entries.values()];
    all.sort((a, b) => (b.lastTs - a.lastTs) || (b.seq - a.seq));
    const take = all.length > snapshotLimit ? all.slice(0, snapshotLimit) : all;
    // 固定字段白名单 + 全新对象：既保证摘要不含响应体等原文，也避免外部修改内部记录。
    const items = take.map(record => ({
      method: record.method,
      url: record.url,
      status: record.status,
      type: record.type,
      duration: record.duration,
      size: record.size,
      tabId: record.tabId,
      ts: record.lastTs,
      count: record.count,
      bodyRef: record.bodyRef,
      bodySize: record.bodySize,
    }));
    return {
      id: providerId,
      total: counters.total,
      invalid: counters.invalid,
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
    labelKey: 'agent.context.network',
    dataLevel: 'L1',
    costTier: 'medium',
    events: Object.freeze([AGENT_EVENTS.NETWORK_REQUEST]),
    autoActivate: false,
    start,
    refresh,
    stop,
    dispose,
    snapshot,
  };
}

module.exports = {
  createNetworkProvider,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_SNAPSHOT_LIMIT,
  DEFAULT_MAX_URL_LENGTH,
};
