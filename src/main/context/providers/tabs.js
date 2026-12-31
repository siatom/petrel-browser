'use strict';

// A4 常驻数据源 Provider：跨标签摘要（tabs）。
//
// 设计约束（docs/agent-context-adr.md D5/D7、docs/agent-adr.md D1、agent-todo.md §4 A4）：
// - 零空闲开销（PF1）：模块加载与创建实例不建定时器、不建监听；只消费事件总线合批派发的
//   TAB_ACTIVATE / TAB_CREATE / TAB_CLOSE / TAB_SLEEP / TAB_WAKE 事件；
// - 休眠标签不采集、不缓存：TAB_SLEEP 立即丢弃缓存并失效在途采集；对仍处休眠的标签收到
//   TAB_ACTIVATE 也不会调用 captureTab；
// - 采集只在「激活」时发生（创建/后台标签不注入页面）：TAB_CREATE 只登记存活状态；
//   TAB_ACTIVATE（非休眠）或「休眠标签被唤醒且已是当前标签」时经注入的 options.captureTab 采集；
// - 只缓存轻量快照条目：从采集结果里只保留 { title, url, summary, capturedAt }，
//   elements/forms 等重型结构一律不缓存（由 A2 快照缓存负责）；title/url/summary 先脱敏再截断；
// - 缓存上限 maxTabs（默认 5）按 LRU 淘汰最久未激活的标签；TAB_CLOSE / TAB_SLEEP 删除缓存并调用
//   注入的 options.releaseSnapshot(tabId) 清理该标签的外置快照；
// - snapshot() 按 A3 口径只输出计数与「当前标签」摘要：其他标签只给 otherTabs: { count, asleep }
//   计数，绝不泄露其他标签的标题 / URL / 正文；
// - 生命周期：start() 开启一次新会话，stop() 清空本次启动状态且可再次 start，
//   dispose() 后所有方法安全无副作用（在途采集结果被丢弃）。

const { AGENT_EVENTS } = require('../events');
const { createRedactionContext, redactPageUrl, redactTextWithPlaceholders } = require('../../redact');

const DEFAULT_MAX_TABS = 5;
const DEFAULT_MAX_TITLE_LENGTH = 120;
const DEFAULT_MAX_URL_LENGTH = 200;
const DEFAULT_MAX_SUMMARY_CHARS = 1200;
const TAB_EVENTS = Object.freeze([
  AGENT_EVENTS.TAB_ACTIVATE,
  AGENT_EVENTS.TAB_CREATE,
  AGENT_EVENTS.TAB_CLOSE,
  AGENT_EVENTS.TAB_SLEEP,
  AGENT_EVENTS.TAB_WAKE,
]);
const TAB_EVENT_SET = new Set(TAB_EVENTS);

function positiveInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`createTabsProvider: ${name} must be a positive integer`);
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

function messageOf(error) {
  return error && error.message ? String(error.message) : String(error);
}

// tabId 只接受有限整数或非空字符串（与 index.js 的 tabs Map 键一致）。
function readTabId(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const raw = payload.tabId !== undefined ? payload.tabId : payload.id;
  if (Number.isInteger(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 64);
  return null;
}

/**
 * @param {Object} [options]
 * @param {(tabId: (number|string), ctx?: object) => (object|string|null|Promise<object|string|null>)} [options.captureTab]
 *   注入的标签快照采集函数（可为同步或异步）；未注入时只维护计数，不采集。
 * @param {(tabId: (number|string)) => void} [options.releaseSnapshot]
 *   注入的清理回调：标签关闭/休眠、缓存条目被删除时调用，用于释放该标签关联的外置快照。
 * @param {number} [options.maxTabs=5] 缓存标签快照条目上限（LRU）。
 * @param {number} [options.maxTitleLength=120] 缓存的标题截断上限（脱敏后）。
 * @param {number} [options.maxUrlLength=200] 缓存的 URL 截断上限（脱敏后）。
 * @param {number} [options.maxSummaryChars=1200] 缓存的正文摘要截断上限（脱敏后）。
 * @param {() => number} [options.now] 可注入时钟（记录 capturedAt 缺省值）。
 * @returns {import('./index').ContextProvider}
 */
function createTabsProvider(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const captureTab = typeof opts.captureTab === 'function' ? opts.captureTab : null;
  const releaseSnapshot = typeof opts.releaseSnapshot === 'function' ? opts.releaseSnapshot : null;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const maxTabs = positiveInteger(opts.maxTabs, DEFAULT_MAX_TABS, 'maxTabs');
  const maxTitleLength = positiveInteger(opts.maxTitleLength, DEFAULT_MAX_TITLE_LENGTH, 'maxTitleLength');
  const maxUrlLength = positiveInteger(opts.maxUrlLength, DEFAULT_MAX_URL_LENGTH, 'maxUrlLength');
  const maxSummaryChars = positiveInteger(opts.maxSummaryChars, DEFAULT_MAX_SUMMARY_CHARS, 'maxSummaryChars');

  const providerId = 'tabs';
  let started = false;
  let disposed = false;

  // tabs: tabId -> { asleep: boolean, token: number }；只记录存活/休眠与在途采集令牌。
  let tabs = new Map();
  // cache: tabId -> { tabId, title, url, summary, capturedAt }；Map 插入顺序即 LRU 顺序。
  let cache = new Map();
  let activeTabId = null;
  let ctxRef = null;
  let counters = null;

  function emptyCounters() {
    return { captures: 0, evicted: 0, released: 0, errors: 0, lastError: null };
  }

  function resetSession() {
    tabs = new Map();
    cache = new Map();
    activeTabId = null;
    ctxRef = null;
    counters = emptyCounters();
  }

  function recordError(error) {
    counters.errors += 1;
    counters.lastError = clip(String(messageOf(error)), 200);
  }

  function ensureTab(tabId) {
    let tab = tabs.get(tabId);
    if (!tab) {
      tab = { asleep: false, token: 0 };
      tabs.set(tabId, tab);
    }
    return tab;
  }

  // 删除缓存条目；force=true（标签关闭）时即使没有缓存条目也调用清理回调。
  function releaseTab(tabId, force) {
    const removed = cache.delete(tabId);
    if (!removed && !force) return;
    if (!releaseSnapshot) return;
    counters.released += 1;
    try {
      releaseSnapshot(tabId);
    } catch (error) {
      recordError(error);
    }
  }

  function evictLru() {
    const oldest = cache.keys().next();
    if (oldest.done) return;
    cache.delete(oldest.value);
    counters.evicted += 1;
  }

  function redactTextSafely(raw) {
    try {
      return defaultRedactText(raw);
    } catch {
      return '';
    }
  }

  function redactUrlSafely(raw) {
    try {
      const out = defaultRedactUrl(raw);
      return typeof out === 'string' ? out : '';
    } catch {
      return '';
    }
  }

  // 从采集结果提取轻量条目：只保留 title/url/summary/capturedAt，脱敏后截断，其余字段全部丢弃。
  function buildEntry(tabId, raw) {
    let title = null;
    let url = null;
    let summary = null;
    let capturedAt = null;
    const fallbackTs = () => {
      const value = now();
      return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0;
    };
    if (typeof raw === 'string') {
      summary = raw;
    } else if (raw && typeof raw === 'object') {
      if (typeof raw.title === 'string' && raw.title) title = raw.title;
      if (typeof raw.url === 'string' && raw.url) url = raw.url;
      if (typeof raw.summary === 'string') summary = raw.summary;
      else if (typeof raw.text === 'string') summary = raw.text;
      const cap = typeof raw.capturedAt === 'number' && Number.isFinite(raw.capturedAt) && raw.capturedAt > 0
        ? Math.floor(raw.capturedAt)
        : null;
      if (cap !== null) capturedAt = cap;
    } else {
      return null;
    }
    return {
      tabId,
      title: title === null ? null : clip(redactTextSafely(title), maxTitleLength),
      url: url === null ? null : clip(redactUrlSafely(url), maxUrlLength),
      summary: summary === null ? null : clip(redactTextSafely(summary), maxSummaryChars),
      capturedAt: capturedAt === null ? fallbackTs() : capturedAt,
    };
  }

  function commitCapture(tabId, token, raw) {
    if (disposed) return;
    const tab = tabs.get(tabId);
    // 标签已关闭 / 已休眠 / 已被更新的采集请求取代：丢弃在途结果，不缓存。
    if (!tab || tab.asleep || tab.token !== token) return;
    const entry = buildEntry(tabId, raw);
    if (!entry) return;
    if (cache.has(tabId)) cache.delete(tabId);
    else {
      while (cache.size >= maxTabs) evictLru();
    }
    cache.set(tabId, entry);
    counters.captures += 1;
  }

  function requestCapture(tabId, token) {
    if (disposed || !captureTab) return;
    let result;
    try {
      result = captureTab(tabId, ctxRef);
    } catch (error) {
      recordError(error);
      return;
    }
    if (result && typeof result.then === 'function') {
      try {
        result.then(
          snapshot => commitCapture(tabId, token, snapshot),
          error => { if (!disposed) recordError(error); },
        );
      } catch (error) {
        recordError(error);
      }
      return;
    }
    commitCapture(tabId, token, result);
  }

  // 激活时的 LRU 触达 + 发起采集；token 递增使更早的在途采集失效。
  function touchAndCapture(tabId, tab) {
    tab.token += 1;
    const token = tab.token;
    if (cache.has(tabId)) {
      const entry = cache.get(tabId);
      cache.delete(tabId);
      cache.set(tabId, entry);
    }
    requestCapture(tabId, token);
  }

  function handleEvent(event) {
    const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
    const tabId = readTabId(payload);
    if (tabId === null) return;
    switch (event.type) {
      case AGENT_EVENTS.TAB_CREATE: {
        const tab = ensureTab(tabId);
        tab.asleep = false;
        break;
      }
      case AGENT_EVENTS.TAB_ACTIVATE: {
        const tab = ensureTab(tabId);
        activeTabId = tabId;
        // 休眠标签不采集：等 TAB_WAKE 到达后再按需采集。
        if (tab.asleep) {
          releaseTab(tabId, false);
          tab.token += 1;
          break;
        }
        touchAndCapture(tabId, tab);
        break;
      }
      case AGENT_EVENTS.TAB_WAKE: {
        const tab = ensureTab(tabId);
        const wasAsleep = tab.asleep;
        tab.asleep = false;
        // 若休眠期间已被切为当前标签（先 activate 后 wake），唤醒后补一次采集；否则等随后的 activate。
        if (wasAsleep && tabId === activeTabId && !cache.has(tabId)) touchAndCapture(tabId, tab);
        break;
      }
      case AGENT_EVENTS.TAB_SLEEP: {
        const known = tabs.has(tabId);
        const tab = ensureTab(tabId);
        tab.asleep = true;
        tab.token += 1;
        releaseTab(tabId, known);
        if (activeTabId === tabId) activeTabId = null;
        break;
      }
      case AGENT_EVENTS.TAB_CLOSE: {
        const tab = tabs.get(tabId);
        if (tab) tab.token += 1;
        tabs.delete(tabId);
        releaseTab(tabId, true);
        if (activeTabId === tabId) activeTabId = null;
        break;
      }
      default:
        break;
    }
  }

  function refresh(ctx, batch) {
    if (disposed) return;
    if (ctx !== undefined && ctx !== null) ctxRef = ctx;
    if (!Array.isArray(batch) || batch.length === 0) return;
    for (let index = 0; index < batch.length; index += 1) {
      const event = batch[index];
      if (!event || !TAB_EVENT_SET.has(event.type)) continue;
      handleEvent(event);
    }
  }

  function snapshot() {
    if (disposed) {
      return {
        id: providerId,
        activeTabId: null,
        count: 0,
        asleep: 0,
        cached: 0,
        maxTabs,
        active: null,
        otherTabs: { count: 0, asleep: 0 },
        captures: 0,
        evicted: 0,
        released: 0,
        errors: 0,
        lastError: null,
      };
    }
    let asleepCount = 0;
    for (const tab of tabs.values()) if (tab.asleep) asleepCount += 1;
    const count = tabs.size;
    const activeKnown = activeTabId !== null && tabs.has(activeTabId);
    const activeAsleep = activeKnown && tabs.get(activeTabId).asleep;
    const entry = activeTabId !== null ? cache.get(activeTabId) : undefined;
    // 当前标签摘要：全新对象副本；其他标签只给计数（A3 summarizeTabs 口径，不泄露他人标题/URL）。
    const active = entry
      ? { tabId: entry.tabId, title: entry.title, url: entry.url, summary: entry.summary, capturedAt: entry.capturedAt }
      : null;
    return {
      id: providerId,
      activeTabId: activeTabId === null ? null : activeTabId,
      count,
      asleep: asleepCount,
      cached: cache.size,
      maxTabs,
      active,
      otherTabs: {
        count: Math.max(0, count - (activeKnown ? 1 : 0)),
        asleep: Math.max(0, asleepCount - (activeAsleep ? 1 : 0)),
      },
      captures: counters.captures,
      evicted: counters.evicted,
      released: counters.released,
      errors: counters.errors,
      lastError: counters.lastError,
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
    labelKey: 'agent.context.tabs',
    dataLevel: 'L1',
    costTier: 'low',
    events: TAB_EVENTS,
    autoActivate: false,
    start,
    refresh,
    stop,
    dispose,
    snapshot,
  };
}

module.exports = {
  createTabsProvider,
  TAB_EVENTS,
  DEFAULT_MAX_TABS,
};
