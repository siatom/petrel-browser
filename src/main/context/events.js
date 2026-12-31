'use strict';

// A1 上下文事件总线（docs/agent-context-adr.md）。
// 设计约束（PF1/PF3）：
// - 惰性激活：无订阅者时 publish 为 O(1) 空操作，不分配环形缓冲、不启动定时器。
// - 事件驱动 + 合批：publish 只入环形缓冲并置脏标记，按 batchMs（默认 250ms）合并后派发。
// - publish 路径不做 JSON.stringify、不发 IPC、不做业务计算；字节数按有界浅层估算。
// - 定时器 unref()，避免阻止进程退出；最后一个订阅者取消或 dispose 后无定时器/缓冲残留。

const { PERF_BUDGET } = require('../../shared/agent-perf-budget');

const AGENT_EVENTS = Object.freeze({
  NAVIGATION_START: 'navigation:start',
  NAVIGATION_FINISH: 'navigation:finish',
  DOM_READY: 'dom:ready',
  TITLE_UPDATE: 'title:update',
  NETWORK_REQUEST: 'network:request',
  CONSOLE_MESSAGE: 'console:message',
  TAB_ACTIVATE: 'tab:activate',
  TAB_CREATE: 'tab:create',
  TAB_CLOSE: 'tab:close',
  TAB_SLEEP: 'tab:sleep',
  TAB_WAKE: 'tab:wake',
  DOWNLOAD_START: 'download:start',
  DOWNLOAD_DONE: 'download:done',
  WINDOW_FOCUS: 'window:focus',
});

// 事件分类（供 Provider / 快照层按类别订阅与裁剪）。
const EVENT_CATEGORIES = Object.freeze({
  navigation: Object.freeze([
    AGENT_EVENTS.NAVIGATION_START,
    AGENT_EVENTS.NAVIGATION_FINISH,
    AGENT_EVENTS.DOM_READY,
    AGENT_EVENTS.TITLE_UPDATE,
  ]),
  network: Object.freeze([AGENT_EVENTS.NETWORK_REQUEST]),
  console: Object.freeze([AGENT_EVENTS.CONSOLE_MESSAGE]),
  tab: Object.freeze([
    AGENT_EVENTS.TAB_ACTIVATE,
    AGENT_EVENTS.TAB_CREATE,
    AGENT_EVENTS.TAB_CLOSE,
    AGENT_EVENTS.TAB_SLEEP,
    AGENT_EVENTS.TAB_WAKE,
  ]),
  download: Object.freeze([AGENT_EVENTS.DOWNLOAD_START, AGENT_EVENTS.DOWNLOAD_DONE]),
  window: Object.freeze([AGENT_EVENTS.WINDOW_FOCUS]),
});

// 高频事件：通常洪泛，只允许进入环形缓冲并在合批窗口内统一派发（PF3）。
const HIGH_FREQUENCY_EVENTS = Object.freeze([
  AGENT_EVENTS.NETWORK_REQUEST,
  AGENT_EVENTS.CONSOLE_MESSAGE,
  AGENT_EVENTS.TITLE_UPDATE,
  AGENT_EVENTS.DOM_READY,
]);
const HIGH_FREQUENCY_SET = new Set(HIGH_FREQUENCY_EVENTS);

function isHighFrequencyEvent(type) {
  return HIGH_FREQUENCY_SET.has(type);
}

// 有界浅层字节估算：避免 JSON.stringify 大对象；深度、键数与数组长度均截断。
// 字符串按 UTF-16 约 2 字节/字符计，其余原始值按固定开销近似。
const MAX_ESTIMATE_DEPTH = 3;
const MAX_ESTIMATE_KEYS = 32;
const MAX_ESTIMATE_ITEMS = 32;

function estimateValueBytes(value, depth) {
  if (value === null || value === undefined) return 0;
  const kind = typeof value;
  if (kind === 'string') return value.length * 2;
  if (kind === 'number' || kind === 'boolean' || kind === 'bigint') return 8;
  if (kind !== 'object') return 0;
  if (depth >= MAX_ESTIMATE_DEPTH) return 32;
  if (Array.isArray(value)) {
    let total = 16;
    const max = Math.min(value.length, MAX_ESTIMATE_ITEMS);
    for (let index = 0; index < max; index += 1) total += estimateValueBytes(value[index], depth + 1);
    if (value.length > max) total += 32;
    return total;
  }
  const keys = Object.keys(value);
  let total = 16;
  const max = Math.min(keys.length, MAX_ESTIMATE_KEYS);
  for (let index = 0; index < max; index += 1) {
    const key = keys[index];
    total += key.length * 2 + estimateValueBytes(value[key], depth + 1);
  }
  if (keys.length > max) total += 32;
  return total;
}

function estimateEventBytes(type, payload) {
  // 额外计入事件对象自身字段（seq/type/at/bytes）的近似开销。
  return (type.length + 24) * 2 + estimateValueBytes(payload, 0);
}

function normalizeTypes(types) {
  if (types === '*') return { all: true, types: null };
  if (typeof types === 'string') {
    if (!types) throw new TypeError('subscribe: event type must be a non-empty string');
    return { all: false, types: new Set([types]) };
  }
  if (!Array.isArray(types) || types.length === 0) {
    throw new TypeError('subscribe: types must be "*", an event type string, or a non-empty array of event types');
  }
  const set = new Set();
  let all = false;
  for (const type of types) {
    if (typeof type !== 'string' || !type) throw new TypeError('subscribe: event types must be non-empty strings');
    if (type === '*') all = true;
    else set.add(type);
  }
  if (all) return { all: true, types: null };
  return { all: false, types: set };
}

function positiveInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`createEventBus: ${name} must be a positive integer`);
  return value;
}

function createEventBus(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : handle => clearTimeout(handle);
  const maxEntries = positiveInteger(options.maxEntries, PERF_BUDGET.memory.eventRingMaxEntries, 'maxEntries');
  const maxBytes = positiveInteger(options.maxBytes, PERF_BUDGET.memory.eventRingMaxBytes, 'maxBytes');
  const batchMs = positiveInteger(options.batchMs, PERF_BUDGET.throttle.eventBatchMs, 'batchMs');
  const onError = typeof options.onError === 'function' ? options.onError : null;

  const subscribers = new Map();
  let nextSubscriberId = 1;

  // 环形缓冲：仅在存在订阅者时分配（惰性激活）。
  let ring = null;
  let ringHead = 0;
  let ringCount = 0;
  let ringBytes = 0;
  let nextSeq = 1;
  let lastDispatchedSeq = 0;
  let dropped = 0;

  let dirty = false;
  let timerHandle = null;
  let timerActive = false;

  let flushedBatches = 0;
  let dispatchedEvents = 0;
  let timerSchedules = 0;
  let errors = 0;
  let lastError = null;
  let disposed = false;

  function cancelTimer() {
    if (!timerActive) return;
    timerActive = false;
    const handle = timerHandle;
    timerHandle = null;
    if (handle !== undefined && handle !== null) clearTimer(handle);
  }

  function resetRing() {
    ring = null;
    ringHead = 0;
    ringCount = 0;
    ringBytes = 0;
    nextSeq = 1;
    lastDispatchedSeq = 0;
    dropped = 0;
    dirty = false;
  }

  function ensureActive() {
    if (ring) return;
    ring = new Array(maxEntries);
    ringHead = 0;
    ringCount = 0;
    ringBytes = 0;
    nextSeq = 1;
    lastDispatchedSeq = 0;
    dropped = 0;
    dirty = false;
  }

  function deactivate() {
    cancelTimer();
    resetRing();
  }

  function evictOldest() {
    if (!ringCount) return;
    const entry = ring[ringHead];
    ring[ringHead] = undefined;
    ringBytes -= entry.bytes;
    ringHead = (ringHead + 1) % maxEntries;
    ringCount -= 1;
    dropped += 1;
  }

  function scheduleFlush() {
    if (timerActive || disposed) return;
    timerActive = true;
    timerSchedules += 1;
    const handle = setTimer(onTimer, batchMs);
    timerHandle = handle;
    if (handle && typeof handle.unref === 'function') handle.unref();
  }

  function onTimer() {
    timerHandle = null;
    timerActive = false;
    if (disposed) return;
    dispatch();
  }

  function reportError(error, batch) {
    errors += 1;
    lastError = error && error.message ? error.message : String(error);
    if (onError) {
      try { onError(error, batch); } catch { /* 上报回调自身异常不得影响总线上报路径 */ }
      return;
    }
    console.error('[agent-events] subscriber failed:', lastError);
  }

  function dispatch() {
    if (disposed || !ring || ringCount === 0) {
      dirty = false;
      return 0;
    }
    const pending = [];
    let maxSeq = lastDispatchedSeq;
    for (let index = 0; index < ringCount; index += 1) {
      const entry = ring[(ringHead + index) % maxEntries];
      if (entry.seq > lastDispatchedSeq) pending.push(entry);
      if (entry.seq > maxSeq) maxSeq = entry.seq;
    }
    dirty = false;
    if (!pending.length) return 0;
    lastDispatchedSeq = maxSeq;
    let delivered = 0;
    // 快照订阅者列表：回调内取消订阅不影响本批次的其他订阅者。
    for (const sub of [...subscribers.values()]) {
      if (!subscribers.has(sub.id)) continue;
      const matched = sub.all ? pending : pending.filter(entry => sub.types.has(entry.type));
      if (!matched.length) continue;
      try {
        // 事件对象在缓冲内只读；同一批内保持发布顺序。
        sub.handler(matched);
        delivered += matched.length;
      } catch (error) {
        reportError(error, matched);
      }
    }
    if (delivered > 0) {
      flushedBatches += 1;
      dispatchedEvents += delivered;
    }
    return delivered;
  }

  function publish(type, payload) {
    // 惰性激活：无订阅者时 O(1) 返回，不分配、不计时、不估算。
    if (disposed || subscribers.size === 0 || !ring) return false;
    if (typeof type !== 'string' || !type) return false;
    const entry = {
      seq: nextSeq,
      type,
      payload,
      at: now(),
      bytes: estimateEventBytes(type, payload),
    };
    nextSeq += 1;
    if (ringCount === maxEntries) {
      evictOldest();
    }
    const tail = (ringHead + ringCount) % maxEntries;
    ring[tail] = entry;
    ringCount += 1;
    ringBytes += entry.bytes;
    while (ringBytes > maxBytes && ringCount > 0) evictOldest();
    if (ringCount === 0) return false;
    dirty = true;
    if (!timerActive) scheduleFlush();
    return true;
  }

  function subscribe(types, handler) {
    if (disposed) throw new Error('agent event bus is disposed');
    if (typeof handler !== 'function') throw new TypeError('subscribe(types, handler): handler must be a function');
    const filter = normalizeTypes(types);
    const id = nextSubscriberId;
    nextSubscriberId += 1;
    subscribers.set(id, { id, all: filter.all, types: filter.types, handler });
    ensureActive();
    let subscribed = true;
    return function unsubscribe() {
      if (!subscribed) return;
      subscribed = false;
      if (!subscribers.delete(id)) return;
      if (subscribers.size === 0) deactivate();
    };
  }

  function subscriberCount() {
    return subscribers.size;
  }

  function flush() {
    if (disposed) return 0;
    cancelTimer();
    return dispatch();
  }

  function recent(types, limit) {
    if (disposed || !ring || ringCount === 0) return [];
    let all = true;
    let filter = null;
    if (types !== undefined && types !== '*') {
      const normalized = normalizeTypes(types);
      all = normalized.all;
      filter = normalized.types;
    }
    const max = Number.isInteger(limit) && limit > 0 ? limit : maxEntries;
    const matched = [];
    for (let index = 0; index < ringCount; index += 1) {
      const entry = ring[(ringHead + index) % maxEntries];
      if (!all && !filter.has(entry.type)) continue;
      matched.push(entry);
    }
    return matched.length > max ? matched.slice(matched.length - max) : matched;
  }

  function stats() {
    return {
      subscribers: subscribers.size,
      timerActive,
      buffered: ring ? ringCount : 0,
      dropped,
      bytes: ring ? ringBytes : 0,
      flushedBatches,
      errors,
      lastError,
      timerSchedules,
      dispatched: dispatchedEvents,
      dirty,
      active: ring !== null,
      maxEntries,
      maxBytes,
      batchMs,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelTimer();
    subscribers.clear();
    resetRing();
    timerHandle = null;
  }

  function isDisposed() {
    return disposed;
  }

  return {
    publish,
    subscribe,
    subscriberCount,
    stats,
    flush,
    recent,
    dispose,
    isDisposed,
    isHighFrequencyEvent,
    maxEntries,
    maxBytes,
    batchMs,
  };
}

let singleton = null;

function getAgentEvents() {
  if (!singleton || singleton.isDisposed()) singleton = createEventBus();
  return singleton;
}

// 懒加载单例门面：index.js 与 A2/A4 通过它发布/订阅；模块加载本身不创建缓冲或定时器。
const agentEvents = {
  publish(type, payload) {
    return getAgentEvents().publish(type, payload);
  },
  subscribe(types, handler) {
    return getAgentEvents().subscribe(types, handler);
  },
  subscriberCount() {
    return getAgentEvents().subscriberCount();
  },
  stats() {
    return getAgentEvents().stats();
  },
  flush() {
    return getAgentEvents().flush();
  },
  recent(types, limit) {
    return getAgentEvents().recent(types, limit);
  },
  dispose() {
    if (!singleton) return;
    const instance = singleton;
    singleton = null;
    instance.dispose();
  },
};

// 测试用：丢弃单例，下次访问时重建。
function resetAgentEvents() {
  if (singleton) {
    const instance = singleton;
    singleton = null;
    instance.dispose();
  }
}

module.exports = {
  AGENT_EVENTS,
  EVENT_CATEGORIES,
  HIGH_FREQUENCY_EVENTS,
  isHighFrequencyEvent,
  estimateEventBytes,
  createEventBus,
  getAgentEvents,
  agentEvents,
  resetAgentEvents,
};
