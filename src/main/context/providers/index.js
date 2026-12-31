'use strict';

// A1 上下文 Provider 契约与注册表骨架（docs/agent-context-adr.md）。
// 本文件只提供契约校验、注册表枚举与生命周期编排；不包含任何具体 Provider，
// 也不在加载或注册时启动采集（A4 再实现 console/storage/network/download 等 Provider）。

const { AGENT_EVENTS } = require('../events');

const DATA_LEVELS = Object.freeze(['L0', 'L1', 'L2']);
const COST_TIERS = Object.freeze(['low', 'medium', 'high']);
const LIFECYCLE_METHODS = Object.freeze(['start', 'refresh', 'stop', 'dispose', 'snapshot']);

/**
 * @typedef {Object} ContextProvider
 * @property {string} id 唯一标识，非空字符串。
 * @property {string} [labelKey] i18n 文案键，可选。
 * @property {'L0'|'L1'|'L2'} dataLevel 产出数据的最高外发等级（契约见 docs/agent-adr.md D1）。
 * @property {'low'|'medium'|'high'} costTier 采集/刷新代价档位，供预算与降级决策。
 * @property {string[]} events 需要订阅的事件类型（AGENT_EVENTS 值），可为空数组。
 * @property {boolean} autoActivate 是否在上下文激活时自动启动（默认关闭手动采集）。
 * @property {(ctx?: object) => (void|Promise<void>)} start 启动采集（按需调用）。
 * @property {(ctx?: object, batch?: Array<object>) => (void|Promise<void>)} refresh 刷新/消费事件批次。
 * @property {() => void} stop 停止采集并释放本次启动持有的监听。
 * @property {() => void} dispose 释放全部资源，实例不可再用。
 * @property {() => object} snapshot 返回该 Provider 的轻量摘要（受外发闸门与预算约束）。
 */

function validateProvider(provider) {
  if (!provider || typeof provider !== 'object') throw new TypeError('provider must be an object');
  const { id, labelKey, dataLevel, costTier, events, autoActivate } = provider;
  if (typeof id !== 'string' || !id.trim()) throw new TypeError('provider.id must be a non-empty string');
  if (labelKey !== undefined && typeof labelKey !== 'string') throw new TypeError(`provider(${id}).labelKey must be a string`);
  if (!DATA_LEVELS.includes(dataLevel)) {
    throw new RangeError(`provider(${id}).dataLevel must be one of ${DATA_LEVELS.join('|')}`);
  }
  if (!COST_TIERS.includes(costTier)) {
    throw new RangeError(`provider(${id}).costTier must be one of ${COST_TIERS.join('|')}`);
  }
  if (!Array.isArray(events) || events.some(event => typeof event !== 'string' || !event)) {
    throw new TypeError(`provider(${id}).events must be an array of non-empty event type strings`);
  }
  if (typeof autoActivate !== 'boolean') throw new TypeError(`provider(${id}).autoActivate must be a boolean`);
  for (const method of LIFECYCLE_METHODS) {
    if (typeof provider[method] !== 'function') throw new TypeError(`provider(${id}).${method} must be a function`);
  }
  return provider;
}

/**
 * 创建 Provider 注册表（不自动启动任何 Provider）。
 * @param {Object} [options]
 * @param {(types: string|string[], handler: (batch: Array<object>) => void) => () => void} [options.subscribe]
 *   事件总线订阅函数（通常为 agentEvents.subscribe）；注入后，已启动 Provider 会按 events 订阅，
 *   合批回调触发 refresh(ctx, batch)，stop 时释放订阅。
 * @param {(error: Error, providerId: string) => void} [options.onError] 生命周期/刷新异常上报，默认 console.error。
 */
function createProviderRegistry(options = {}) {
  const { subscribe, onError } = options;
  if (subscribe !== undefined && typeof subscribe !== 'function') {
    throw new TypeError('createProviderRegistry: options.subscribe must be a function');
  }
  if (onError !== undefined && typeof onError !== 'function') {
    throw new TypeError('createProviderRegistry: options.onError must be a function');
  }

  const entries = new Map();
  let errors = 0;
  let lastError = null;

  function reportError(error, providerId) {
    errors += 1;
    lastError = error && error.message ? error.message : String(error);
    if (onError) {
      try { onError(error, providerId); } catch { /* 上报回调异常不影响注册表清理 */ }
      return;
    }
    console.error(`[agent-context-provider:${providerId}]`, lastError);
  }

  function descriptor(entry) {
    const { provider } = entry;
    return {
      id: provider.id,
      labelKey: provider.labelKey,
      dataLevel: provider.dataLevel,
      costTier: provider.costTier,
      events: provider.events.slice(),
      autoActivate: provider.autoActivate,
      started: entry.started,
    };
  }

  function releaseSubscription(entry) {
    const unsubscribe = entry.unsubscribe;
    entry.unsubscribe = null;
    if (typeof unsubscribe !== 'function') return;
    try {
      unsubscribe();
    } catch (error) {
      reportError(error, entry.provider.id);
    }
  }

  function startEntry(entry, ctx) {
    if (entry.started) return false;
    // 启动异常向上抛出，由调用方决定是否继续；保持 started=false。
    entry.provider.start(ctx);
    entry.started = true;
    entry.ctx = ctx ?? null;
    if (subscribe && entry.provider.events.length) {
      const providerId = entry.provider.id;
      try {
        entry.unsubscribe = subscribe(entry.provider.events.slice(), batch => {
          if (!entry.started) return;
          try {
            entry.provider.refresh(entry.ctx, batch);
          } catch (error) {
            reportError(error, providerId);
          }
        });
      } catch (error) {
        // 订阅失败时回滚启动，避免“已启动但无事件驱动”的半状态。
        entry.started = false;
        entry.ctx = null;
        try { entry.provider.stop(); } catch (stopError) { reportError(stopError, providerId); }
        throw error;
      }
    }
    return true;
  }

  function stopEntry(entry) {
    if (!entry.started) return false;
    releaseSubscription(entry);
    entry.started = false;
    entry.ctx = null;
    try {
      entry.provider.stop();
    } catch (error) {
      reportError(error, entry.provider.id);
    }
    return true;
  }

  function disposeEntry(entry) {
    stopEntry(entry);
    try {
      entry.provider.dispose();
    } catch (error) {
      reportError(error, entry.provider.id);
    }
  }

  function register(provider) {
    validateProvider(provider);
    if (entries.has(provider.id)) throw new Error(`provider "${provider.id}" is already registered`);
    const entry = { provider, started: false, ctx: null, unsubscribe: null };
    entries.set(provider.id, entry);
    return descriptor(entry);
  }

  function unregister(id) {
    const entry = entries.get(id);
    if (!entry) return false;
    entries.delete(id);
    disposeEntry(entry);
    return true;
  }

  function get(id) {
    return entries.get(id)?.provider;
  }

  function has(id) {
    return entries.has(id);
  }

  function size() {
    return entries.size;
  }

  function list() {
    return [...entries.values()].map(descriptor);
  }

  function start(id, ctx) {
    const entry = entries.get(id);
    if (!entry) throw new Error(`unknown provider "${id}"`);
    return startEntry(entry, ctx);
  }

  function stop(id) {
    const entry = entries.get(id);
    if (!entry) return false;
    return stopEntry(entry);
  }

  /**
   * 按注册顺序启动 Provider。
   * @param {object} [ctx] 传给 start/refresh 的上下文。
   * @param {{ autoOnly?: boolean }} [startOptions] autoOnly=true 时只启动 autoActivate=true 的 Provider。
   * @returns {string[]} 实际启动的 Provider id 列表。
   */
  function startAll(ctx, startOptions = {}) {
    const autoOnly = startOptions?.autoOnly === true;
    const started = [];
    for (const entry of entries.values()) {
      if (autoOnly && !entry.provider.autoActivate) continue;
      try {
        if (startEntry(entry, ctx)) started.push(entry.provider.id);
      } catch (error) {
        reportError(error, entry.provider.id);
      }
    }
    return started;
  }

  function stopAll() {
    const stopped = [];
    for (const entry of [...entries.values()].reverse()) {
      if (stopEntry(entry)) stopped.push(entry.provider.id);
    }
    return stopped;
  }

  function disposeAll() {
    const disposed = [];
    for (const entry of [...entries.values()].reverse()) {
      disposeEntry(entry);
      disposed.push(entry.provider.id);
    }
    entries.clear();
    return disposed;
  }

  function stats() {
    let started = 0;
    let subscriptions = 0;
    for (const entry of entries.values()) {
      if (entry.started) started += 1;
      if (entry.unsubscribe) subscriptions += 1;
    }
    return { providers: entries.size, started, subscriptions, errors, lastError };
  }

  return {
    register,
    unregister,
    get,
    has,
    size,
    list,
    start,
    stop,
    startAll,
    stopAll,
    disposeAll,
    stats,
  };
}

module.exports = {
  AGENT_EVENTS,
  DATA_LEVELS,
  COST_TIERS,
  LIFECYCLE_METHODS,
  validateProvider,
  createProviderRegistry,
};
