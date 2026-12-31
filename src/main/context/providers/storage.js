'use strict';

// A4 常驻数据源 Provider：存储摘要（storage，localStorage / sessionStorage）。
//
// 设计约束（docs/agent-context-adr.md D5/D7、docs/agent-adr.md D1/D7、agent-todo.md §4 A4）：
// - 纯按需（events=[]）：不订阅任何事件、不建定时器、不建监听；只有显式 refresh() 才经注入的
//   options.readStorage 读取一次，读取结果只保留摘要；
// - 不直接 require electron / 不接触 renderer：存储内容由依赖注入
//   （readStorage = async () => ({ localStorage: { k: v }, sessionStorage: { k: v } })），
//   本模块可独立单测；
// - 只输出脱敏摘要：键名（脱敏 + 截断）+ 每个值的 { type, length, preview }，
//   preview 为「先脱敏、再截断到 maxValueChars（默认 80）」，原始值绝不进入内部状态或 snapshot；
// - 上限约束：每个存储最多 maxKeys（默认 50）个键，两存储合计最多 maxTotalKeys（默认 maxKeys*2），
//   超出部分只体现在 count 与 truncated 中；
// - 读取异常（同步抛错或 Promise 拒绝）不向上抛出：记录脱敏 + 截断后的 error 文本并保持空摘要；
// - snapshot() 返回全新副本；dispose() 后 refresh/snapshot/start/stop 均安全无副作用。

const { createRedactionContext, redactTextWithPlaceholders } = require('../../redact');

const DEFAULT_MAX_KEYS = 50;
const DEFAULT_MAX_VALUE_CHARS = 80;
const DEFAULT_MAX_KEY_CHARS = 80;
const DEFAULT_ERROR_CHARS = 200;
// 超长原始值先截到该长度再脱敏/生成预览，避免个别超大 localStorage 值拖慢单次 refresh。
// 仅用于生成 80 字符预览，截断位置不会进入输出；脱敏仍发生在最终截断之前。
const MAX_RAW_CHARS = 32768;

function positiveInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`createStorageProvider: ${name} must be a positive integer`);
  return value;
}

// 截断到 max 字符以内（含省略号），保证返回长度 ≤ max。
function clip(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  if (max <= 1) return value.slice(0, Math.max(0, max));
  return value.slice(0, max - 1) + '…';
}

function defaultRedact(text) {
  return redactTextWithPlaceholders(text, createRedactionContext());
}

function messageOf(error) {
  return error && error.message ? String(error.message) : String(error);
}

function valueType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function valueLength(value) {
  if (typeof value === 'string' || Array.isArray(value)) return value.length;
  if (value && typeof value === 'object') {
    try { return Object.keys(value).length; } catch { return null; }
  }
  return null;
}

// 把任意存储值转成用于生成预览的有界文本（不做任何保留，只用于摘要计算）。
function valueToText(value) {
  if (typeof value === 'string') return value.length > MAX_RAW_CHARS ? value.slice(0, MAX_RAW_CHARS) : value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') return json.length > MAX_RAW_CHARS ? json.slice(0, MAX_RAW_CHARS) : json;
  } catch {
    // 循环引用 / 不可序列化值回退到 String()。
  }
  try { return String(value).slice(0, MAX_RAW_CHARS); } catch { return ''; }
}

function compareKeys(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * @param {Object} [options]
 * @param {() => (Promise<{localStorage?: Object, sessionStorage?: Object}>|{localStorage?: Object, sessionStorage?: Object})} [options.readStorage]
 *   注入的存储读取函数（可为同步或异步）；未注入时 refresh 为空操作（保持空摘要）。
 * @param {number} [options.maxKeys=50] 每个存储最多输出的键数。
 * @param {number} [options.maxTotalKeys=maxKeys*2] 两个存储合计最多输出的键数。
 * @param {number} [options.maxValueChars=80] 值摘要预览最大字符数（脱敏后截断）。
 * @param {number} [options.maxKeyChars=80] 键名最大字符数（脱敏后截断）。
 * @param {() => number} [options.now] 可注入时钟，用于 updatedAt。
 * @param {(text: string) => string} [options.redact] 可注入文本脱敏函数，默认占位符脱敏。
 * @returns {import('./index').ContextProvider}
 */
function createStorageProvider(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const readStorage = typeof opts.readStorage === 'function' ? opts.readStorage : null;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const maxKeys = positiveInteger(opts.maxKeys, DEFAULT_MAX_KEYS, 'maxKeys');
  const maxTotalKeys = positiveInteger(opts.maxTotalKeys, maxKeys * 2, 'maxTotalKeys');
  const maxValueChars = positiveInteger(opts.maxValueChars, DEFAULT_MAX_VALUE_CHARS, 'maxValueChars');
  const maxKeyChars = positiveInteger(opts.maxKeyChars, DEFAULT_MAX_KEY_CHARS, 'maxKeyChars');
  const redact = typeof opts.redact === 'function' ? opts.redact : defaultRedact;

  const providerId = 'storage';
  let started = false;
  let disposed = false;
  let inflight = null;

  // 内部只保存摘要（不含任何原始值）。
  let summary = null;
  let errorText = null;
  let updatedAt = null;

  function emptyStore() {
    return { count: 0, keys: [] };
  }

  function emptySummary() {
    return { local: emptyStore(), session: emptyStore(), truncated: false };
  }

  function resetState() {
    summary = emptySummary();
    errorText = null;
    updatedAt = null;
    inflight = null;
  }

  function redactSafely(raw) {
    try {
      const out = redact(raw);
      if (typeof out === 'string') return out;
      if (out === null || out === undefined) return '';
      return String(out);
    } catch {
      try { return defaultRedact(raw); } catch { return ''; }
    }
  }

  function timestamp() {
    const value = now();
    return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : null;
  }

  function summarizeEntry(name, value) {
    const key = clip(redactSafely(String(name)), maxKeyChars);
    const type = valueType(value);
    const length = valueLength(value);
    // 先脱敏、再截断：预览里的敏感模式在截断前已被占位符替换。
    const preview = clip(redactSafely(valueToText(value)), maxValueChars);
    return { key, type, length, preview };
  }

  // budget 为还剩多少键额度；count 始终记录该存储的键总数（不受额度影响）。
  function summarizeStore(source, budget) {
    const out = emptyStore();
    if (!source || typeof source !== 'object' || Array.isArray(source)) return { store: out, omitted: false };
    let names;
    try { names = Object.keys(source); } catch { return { store: out, omitted: false }; }
    out.count = names.length;
    // 确定性顺序：按字典序输出，避免不同运行/引擎的键序差异。
    const sorted = names.slice().sort(compareKeys);
    const limit = Math.min(maxKeys, Math.max(0, budget));
    const take = sorted.length > limit ? sorted.slice(0, limit) : sorted;
    const keys = [];
    for (const name of take) {
      let value;
      try { value = source[name]; } catch { value = undefined; }
      keys.push(summarizeEntry(name, value));
    }
    out.keys = keys;
    return { store: out, omitted: sorted.length > keys.length };
  }

  function apply(data) {
    if (!data || typeof data !== 'object') {
      summary = emptySummary();
      errorText = 'readStorage returned invalid payload';
      updatedAt = timestamp();
      return;
    }
    const localSource = data.localStorage !== undefined ? data.localStorage : data.local;
    const sessionSource = data.sessionStorage !== undefined ? data.sessionStorage : data.session;
    const localResult = summarizeStore(localSource, maxTotalKeys);
    const remaining = Math.max(0, maxTotalKeys - localResult.store.keys.length);
    const sessionResult = summarizeStore(sessionSource, remaining);
    summary = {
      local: localResult.store,
      session: sessionResult.store,
      truncated: Boolean(localResult.omitted || sessionResult.omitted),
    };
    errorText = null;
    updatedAt = timestamp();
  }

  function fail(error) {
    summary = emptySummary();
    // 错误信息同样先脱敏再截断，避免异常栈/消息里夹带敏感原文。
    errorText = clip(redactSafely(messageOf(error)), DEFAULT_ERROR_CHARS);
    updatedAt = timestamp();
  }

  // refresh 返回 Promise（读取完成时 resolve，永不 reject）；重复调用复用同一在途读取。
  // 读取放到微任务里执行：readStorage 的同步异常也统一走 onRejected 分支，不会卡住 inflight 状态。
  function refresh() {
    if (disposed) return Promise.resolve();
    if (!readStorage) return Promise.resolve();
    if (inflight) return inflight;
    const run = Promise.resolve()
      .then(() => readStorage())
      .then(
        data => {
          if (disposed) return;
          try { apply(data); } catch (error) { fail(error); }
        },
        error => {
          if (disposed) return;
          fail(error);
        },
      )
      .then(() => {
        if (inflight === run) inflight = null;
      });
    inflight = run;
    return run;
  }

  function copyStore(store) {
    return {
      count: store.count,
      keys: store.keys.map(item => ({ key: item.key, type: item.type, length: item.length, preview: item.preview })),
    };
  }

  function snapshot() {
    const source = summary || emptySummary();
    return {
      id: providerId,
      local: copyStore(source.local),
      session: copyStore(source.session),
      truncated: Boolean(source.truncated),
      error: errorText,
      updatedAt,
      maxKeys,
    };
  }

  function start() {
    if (disposed || started) return;
    started = true;
    resetState();
  }

  function stop() {
    if (disposed) return;
    started = false;
    resetState();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    started = false;
    resetState();
  }

  resetState();

  return {
    id: providerId,
    labelKey: 'agent.context.storage',
    dataLevel: 'L2',
    costTier: 'medium',
    events: Object.freeze([]),
    autoActivate: false,
    start,
    refresh,
    stop,
    dispose,
    snapshot,
  };
}

module.exports = {
  createStorageProvider,
  DEFAULT_MAX_KEYS,
  DEFAULT_MAX_VALUE_CHARS,
};
