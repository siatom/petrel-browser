'use strict';

// P4 自动降级与手动“性能优先”控制（PF8：可降级）。
//
// 设计约束：
// - 纯状态机：模块自身不创建任何定时器/监听器，require 与创建实例均零句柄；空闲零开销。
//   时间（now）与事件循环延迟样本（sample）由调用方注入；事件循环延迟采样器
//   createLagSampler() 默认不启动，只有显式 start() 后才使用 perf_hooks.monitorEventLoopDelay，
//   且定时器 unref()，stop()/dispose() 完整清理。
// - 硬规则不受降级影响：安全闸门、脱敏、确认、Token 预算上限不由此模块控制，
//   HARD_RULES 深度冻结且恒为 true，接口不提供任何关闭硬规则的方法。
// - 状态：normal / degraded。
//   降级触发：
//     a) 事件循环延迟：最近 windowSamples 个样本的 p95 > lagThresholdMs，且窗口内超标样本数
//        ≥ minOverSamples；该条件自首次成立（overSince）起持续 sustainMs 才降级（滞后防抖，
//        短暂毛刺不降级）。
//     b) 外部电源/负载信号：低电量、后台节流、高负载任一为 true 时立即降级。
//     c) 手动“性能优先”：setPreferPerformance(true) 立即降级（reason='prefer-performance'）。
//   恢复：解除 b/c 后不立即恢复；仅当事件循环 p95 ≤ recoverRatio × lagThresholdMs（默认 0.6×20=12ms）
//   且持续 recoverMs 才清除延迟标记，全部触发源解除后回到 normal。
// - 降级效果（由调用方消费的纯配置，见 applyDegradeToContextOptions）：
//   autoCollect=false（暂停常驻采集）、bufferFactor=0.5（缩短事件缓冲/缓存容量）、
//   diffHistory=false（关闭快照 diff 历史）、screenshotPrefetch=false（关闭截图预取）。

const { PERF_BUDGET, DEGRADE_ACTIONS } = require('../../shared/agent-perf-budget');

const RUNTIME_STATES = Object.freeze({
  NORMAL: 'normal',
  DEGRADED: 'degraded',
});

const DEGRADE_REASONS = Object.freeze({
  PREFER_PERFORMANCE: 'prefer-performance', // 手动“性能优先”
  LOW_POWER: 'low-power', // 低电量
  BACKGROUND_THROTTLED: 'background-throttled', // 后台节流
  HEAVY_LOAD: 'heavy-load', // 高负载
  EVENT_LOOP_LAG: 'event-loop-lag', // 事件循环延迟持续超标（自动判定）
});

// 原因优先级（snapshot().reason 取优先级最高者；全部激活原因见 reasons）。
const REASON_PRIORITY = Object.freeze([
  DEGRADE_REASONS.PREFER_PERFORMANCE,
  DEGRADE_REASONS.LOW_POWER,
  DEGRADE_REASONS.BACKGROUND_THROTTLED,
  DEGRADE_REASONS.HEAVY_LOAD,
  DEGRADE_REASONS.EVENT_LOOP_LAG,
]);

// 硬规则：不受降级/性能优先影响，模块不提供任何关闭入口。
const HARD_RULES = Object.freeze({
  safetyGate: true, // 安全闸门（外发/操作分级放行与拒绝）
  redaction: true, // 脱敏（外发与落盘）
  confirm: true, // 高危动作逐次确认
  tokenBudgetCeiling: true, // Token 预算上限（单请求/单任务硬上限）
});

// 默认阈值：延迟上限与持续样本数取自 PERF_BUDGET（mainLoop.eventLoopDelayP95Ms=20、degrade.*）。
const DEFAULT_THRESHOLDS = Object.freeze({
  lagThresholdMs: Math.max(
    PERF_BUDGET.mainLoop.eventLoopDelayP95Ms,
    PERF_BUDGET.degrade.eventLoopDelaySustainedMs
  ), // 20ms
  recoverRatio: 0.6, // 恢复阈值 = 0.6 × lagThresholdMs（默认 12ms）
  windowSamples: 20, // 统计窗口：最近 N 个样本
  minOverSamples: Math.min(PERF_BUDGET.degrade.sustainedSamples, 20), // 至少 3 个样本超标才算“持续超标”
  sustainMs: 30000, // 超标持续 30s 才降级（滞后防抖）
  recoverMs: 30000, // 低于恢复阈值持续 30s 才解除
  bufferFactor: 0.5, // 降级时缓冲/缓存容量系数
  minEventBufferEntries: 100, // 事件环形缓冲降级后的最低条数
});

const MAX_WINDOW_SAMPLES = 1000;

function finiteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeThresholds(input) {
  const src = input && typeof input === 'object' ? input : {};
  const lagThresholdMs = finiteNumber(src.lagThresholdMs, DEFAULT_THRESHOLDS.lagThresholdMs);
  const recoverRatioRaw = finiteNumber(src.recoverRatio, DEFAULT_THRESHOLDS.recoverRatio);
  const windowSamplesRaw = Math.floor(finiteNumber(src.windowSamples, DEFAULT_THRESHOLDS.windowSamples));
  const sustainMsRaw = finiteNumber(src.sustainMs, DEFAULT_THRESHOLDS.sustainMs);
  const recoverMsRaw = finiteNumber(src.recoverMs, DEFAULT_THRESHOLDS.recoverMs);
  const bufferFactorRaw = finiteNumber(src.bufferFactor, DEFAULT_THRESHOLDS.bufferFactor);
  const minEntriesRaw = Math.floor(finiteNumber(src.minEventBufferEntries, DEFAULT_THRESHOLDS.minEventBufferEntries));
  const maxRingEntries = PERF_BUDGET.memory.eventRingMaxEntries;

  const windowSamples = Math.min(MAX_WINDOW_SAMPLES, Math.max(1, windowSamplesRaw > 0 ? windowSamplesRaw : DEFAULT_THRESHOLDS.windowSamples));
  const minOverRaw = Math.floor(finiteNumber(src.minOverSamples, DEFAULT_THRESHOLDS.minOverSamples));
  return Object.freeze({
    lagThresholdMs: lagThresholdMs > 0 ? lagThresholdMs : DEFAULT_THRESHOLDS.lagThresholdMs,
    recoverRatio: recoverRatioRaw > 0 && recoverRatioRaw < 1 ? recoverRatioRaw : DEFAULT_THRESHOLDS.recoverRatio,
    windowSamples,
    minOverSamples: Math.min(windowSamples, Math.max(1, minOverRaw > 0 ? minOverRaw : DEFAULT_THRESHOLDS.minOverSamples)),
    sustainMs: sustainMsRaw >= 0 ? sustainMsRaw : DEFAULT_THRESHOLDS.sustainMs,
    recoverMs: recoverMsRaw >= 0 ? recoverMsRaw : DEFAULT_THRESHOLDS.recoverMs,
    bufferFactor: bufferFactorRaw > 0 && bufferFactorRaw <= 1 ? bufferFactorRaw : DEFAULT_THRESHOLDS.bufferFactor,
    minEventBufferEntries: Math.min(maxRingEntries, Math.max(1, minEntriesRaw > 0 ? minEntriesRaw : DEFAULT_THRESHOLDS.minEventBufferEntries)),
  });
}

// p95：排序后取第 ceil(0.95 × n) 个（1 起始）。
function percentile95(values) {
  const list = Array.isArray(values) ? values.filter(Number.isFinite).slice().sort((a, b) => a - b) : [];
  if (!list.length) return null;
  const index = Math.min(list.length - 1, Math.max(0, Math.ceil(0.95 * list.length) - 1));
  return list[index];
}

/**
 * 创建降级控制器（纯状态机，无定时器）。
 *
 * @param {{
 *   now?: () => number,
 *   thresholds?: Partial<typeof DEFAULT_THRESHOLDS>,
 *   onEvent?: (type: 'degrade'|'recover'|'reason-change'|'preference'|'power', snapshot: object) => void,
 * }} [options]
 */
function createDegradeController(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const thresholds = normalizeThresholds(opts.thresholds);
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;

  // 事件循环延迟窗口（只保留最近 windowSamples 个样本）。
  const lagSamples = [];
  let lastP95 = null;
  let overCount = 0;
  let overSince = null;
  let underSince = null;
  let lagSustained = false;

  const power = { lowPower: false, backgroundThrottled: false, heavyLoad: false };
  let preferPerformance = false;

  let state = RUNTIME_STATES.NORMAL;
  let reason = null;
  let reasons = [];
  let since = now();
  let reasonSince = since;
  let transitions = 0;
  let samplesSeen = 0;
  let eventErrors = 0;
  let disposed = false;

  function activeReasons() {
    const list = [];
    if (preferPerformance) list.push(DEGRADE_REASONS.PREFER_PERFORMANCE);
    if (power.lowPower) list.push(DEGRADE_REASONS.LOW_POWER);
    if (power.backgroundThrottled) list.push(DEGRADE_REASONS.BACKGROUND_THROTTLED);
    if (power.heavyLoad) list.push(DEGRADE_REASONS.HEAVY_LOAD);
    if (lagSustained) list.push(DEGRADE_REASONS.EVENT_LOOP_LAG);
    // 按固定优先级排序，保证 reason 稳定。
    return REASON_PRIORITY.filter(item => list.includes(item));
  }

  function buildSnapshot() {
    const degraded = reasons.length > 0;
    const level = !degraded ? 0 : (lagSustained ? 2 : 1);
    return {
      state: degraded ? RUNTIME_STATES.DEGRADED : RUNTIME_STATES.NORMAL,
      level, // 0=normal；1=降级（手动性能优先/电源信号）；2=降级且事件循环持续超标
      reason: degraded ? reasons[0] : null,
      reasons: reasons.slice(),
      preferPerformance,
      autoCollect: !degraded,
      bufferFactor: degraded ? thresholds.bufferFactor : 1,
      diffHistory: !degraded,
      screenshotPrefetch: !degraded,
      since, // 进入当前状态的时间戳
      reasonSince, // 当前 reason 生效的时间戳
      hardRulesIntact: true,
      hardRules: HARD_RULES,
      actions: degraded
        ? [
            DEGRADE_ACTIONS.pauseAutoCollection,
            DEGRADE_ACTIONS.shrinkBuffers,
            DEGRADE_ACTIONS.disableDiffHistory,
            DEGRADE_ACTIONS.disableScreenshotPrefetch,
          ]
        : [],
      thresholds: { ...thresholds },
      signals: {
        power: { ...power },
        lag: {
          p95: lastP95,
          samples: lagSamples.length,
          overSamples: overCount,
          sustainMs: thresholds.sustainMs,
          recoverMs: thresholds.recoverMs,
          overSince,
          underSince,
          sustained: lagSustained,
        },
      },
      transitions,
      samplesSeen,
      eventErrors,
      disposed,
    };
  }

  // 事件回调异常绝不影响状态机；仅计数。
  function emit(type) {
    if (!onEvent || disposed) return;
    try {
      onEvent(type, buildSnapshot());
    } catch {
      eventErrors += 1;
    }
  }

  function evaluate(hint) {
    if (disposed) return buildSnapshot();
    const prevState = state;
    const prevReason = reason;
    const prevReasonsKey = reasons.join(',');
    const nextReasons = activeReasons();
    const nextReasonsKey = nextReasons.join(',');
    const nextState = nextReasons.length ? RUNTIME_STATES.DEGRADED : RUNTIME_STATES.NORMAL;
    const nextReason = nextReasons.length ? nextReasons[0] : null;
    const at = now();

    let eventType = null;
    if (nextState !== prevState) {
      transitions += 1;
      state = nextState;
      reason = nextReason;
      reasons = nextReasons;
      since = at;
      reasonSince = at;
      eventType = nextState === RUNTIME_STATES.DEGRADED ? 'degrade' : 'recover';
    } else {
      state = nextState;
      reason = nextReason;
      reasons = nextReasons;
      if (nextReason !== prevReason) {
        reasonSince = at;
        eventType = 'reason-change';
      } else if (nextReasonsKey !== prevReasonsKey) {
        eventType = 'reason-change';
      } else if (hint && hint.type) {
        eventType = hint.type;
      }
    }
    if (eventType) emit(eventType);
    return buildSnapshot();
  }

  /**
   * 注入一个事件循环延迟样本（毫秒）。非法样本（NaN/负数/非数字）被忽略。
   * 模块自身不采样：样本由主进程性能 monitor 或 createLagSampler() 显式驱动。
   */
  function sample(eventLoopDelayMs) {
    if (disposed) return buildSnapshot();
    // null/undefined/布尔/空串不是有效延迟样本（避免 Number(null)===0 被误计入）。
    if (eventLoopDelayMs === null || eventLoopDelayMs === undefined || eventLoopDelayMs === '' || typeof eventLoopDelayMs === 'boolean') {
      return buildSnapshot();
    }
    const value = Number(eventLoopDelayMs);
    if (!Number.isFinite(value) || value < 0) return buildSnapshot();
    const at = now();

    samplesSeen += 1;
    lagSamples.push(value);
    if (lagSamples.length > thresholds.windowSamples) lagSamples.shift();

    overCount = 0;
    for (let i = 0; i < lagSamples.length; i += 1) {
      if (lagSamples[i] > thresholds.lagThresholdMs) overCount += 1;
    }
    lastP95 = percentile95(lagSamples);

    const over = overCount >= thresholds.minOverSamples
      && lastP95 !== null
      && lastP95 > thresholds.lagThresholdMs;

    if (over) {
      // 超标：记录起始时间，持续超过 sustainMs 才置延迟标记（滞后防抖）。
      underSince = null;
      if (overSince === null) overSince = at;
      if (!lagSustained && at - overSince >= thresholds.sustainMs) lagSustained = true;
    } else {
      overSince = null;
      if (lagSustained) {
        // 已降级：只有 p95 低于恢复阈值（默认 0.6 × 上限）并持续 recoverMs 才解除。
        const recoveredLevel = lastP95 !== null && lastP95 <= thresholds.lagThresholdMs * thresholds.recoverRatio;
        if (recoveredLevel) {
          if (underSince === null) underSince = at;
          if (at - underSince >= thresholds.recoverMs) {
            lagSustained = false;
            underSince = null;
          }
        } else {
          underSince = null;
        }
      } else {
        underSince = null;
      }
    }
    return evaluate(null);
  }

  /**
   * 外部电源/负载信号（来自主进程 powerMonitor 等）。仅覆盖传入的布尔字段，未传字段保持原值。
   * 置 true 立即降级；全部置 false 后回到自动判定（若事件循环仍持续超标则保持降级）。
   */
  function setPowerState(patch) {
    if (disposed) return buildSnapshot();
    const src = patch && typeof patch === 'object' ? patch : {};
    let changed = false;
    for (const key of ['lowPower', 'backgroundThrottled', 'heavyLoad']) {
      if (typeof src[key] === 'boolean' && power[key] !== src[key]) {
        power[key] = src[key];
        changed = true;
      }
    }
    return evaluate({ type: changed ? 'power' : null });
  }

  /** 手动“性能优先”：true 立即降级（reason='prefer-performance'）；false 回到自动判定。 */
  function setPreferPerformance(enabled) {
    if (disposed) return buildSnapshot();
    const next = Boolean(enabled);
    const changed = next !== preferPerformance;
    preferPerformance = next;
    return evaluate({ type: changed ? 'preference' : null });
  }

  function snapshot() {
    return buildSnapshot();
  }

  /** 释放内部样本缓冲；之后所有变更方法均为安全空操作，snapshot() 仍可读。 */
  function dispose() {
    if (disposed) return;
    disposed = true;
    lagSamples.length = 0;
    overCount = 0;
    overSince = null;
    underSince = null;
  }

  function isDisposed() {
    return disposed;
  }

  return {
    sample,
    setPowerState,
    setPreferPerformance,
    snapshot,
    dispose,
    isDisposed,
    thresholds,
  };
}

// ---------------------------------------------------------------------------
// 降级配置输出（供采集层 / Provider / 快照层 / artifact 消费）
// ---------------------------------------------------------------------------

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  const base = Number.isFinite(n) ? Math.floor(n) : fallback;
  return Math.min(Math.max(base, min), max);
}

const MIN_EVENT_BUFFER_BYTES = 256 * 1024;

// 各上下文缓冲/缓存项的契约上限（夹紧到 PERF_BUDGET.memory，任何入参都不能突破上限）。
const CONTEXT_OPTION_LIMITS = Object.freeze({
  eventBufferMax: Object.freeze({ fallback: PERF_BUDGET.memory.eventRingMaxEntries, min: 1, max: PERF_BUDGET.memory.eventRingMaxEntries }),
  eventBufferMaxBytes: Object.freeze({ fallback: PERF_BUDGET.memory.eventRingMaxBytes, min: MIN_EVENT_BUFFER_BYTES, max: PERF_BUDGET.memory.eventRingMaxBytes }),
  snapshotCacheTabs: Object.freeze({ fallback: PERF_BUDGET.memory.snapshotLruTabs, min: 1, max: PERF_BUDGET.memory.snapshotLruTabs }),
  artifactMaxEntries: Object.freeze({ fallback: PERF_BUDGET.memory.artifactSessionMaxEntries, min: 1, max: PERF_BUDGET.memory.artifactSessionMaxEntries }),
  artifactMaxBytes: Object.freeze({ fallback: PERF_BUDGET.memory.artifactSessionMaxBytes, min: MIN_EVENT_BUFFER_BYTES, max: PERF_BUDGET.memory.artifactSessionMaxBytes }),
  consoleLogMaxEntries: Object.freeze({ fallback: PERF_BUDGET.memory.consoleLogMaxEntries, min: 1, max: PERF_BUDGET.memory.consoleLogMaxEntries }),
  networkCaptureMaxRecords: Object.freeze({ fallback: PERF_BUDGET.memory.networkCaptureMaxRecords, min: 1, max: PERF_BUDGET.memory.networkCaptureMaxRecords }),
});

/**
 * 把降级状态转换为上下文/采集层可消费的配置（纯函数）。
 * - 所有容量项始终夹紧到 PERF_BUDGET.memory 的契约上限（正常状态也不允许突破）；
 * - 降级时按 snapshot.bufferFactor（默认 0.5）缩小缓冲/缓存，且不低于各自下限
 *   （事件缓冲条数不低于 thresholds.minEventBufferEntries / snapshot 未提供时 100 条）；
 * - autoCollect / diffHistory / screenshotPrefetch 在降级时一律关闭；
 * - hardRulesIntact / hardRules 恒为 true，调用方不得据此放宽安全闸门、脱敏、确认或 Token 预算上限。
 *
 * @param {object} [options] 现有上下文配置（如 eventBufferMax、artifactMaxEntries、snapshotCacheTabs 等）
 * @param {object|null} [snapshot] createDegradeController().snapshot() 的返回值
 */
function applyDegradeToContextOptions(options = {}, snapshot = null) {
  const opts = options && typeof options === 'object' ? options : {};
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : null;
  const degraded = Boolean(snap && snap.state === RUNTIME_STATES.DEGRADED);
  const rawFactor = snap ? Number(snap.bufferFactor) : 1;
  const factor = Number.isFinite(rawFactor) && rawFactor > 0 && rawFactor <= 1 ? rawFactor : 1;
  const minEntriesRaw = snap && snap.thresholds ? Number(snap.thresholds.minEventBufferEntries) : NaN;
  const minEventEntries = Math.min(
    PERF_BUDGET.memory.eventRingMaxEntries,
    Math.max(1, Number.isInteger(minEntriesRaw) && minEntriesRaw > 0 ? minEntriesRaw : DEFAULT_THRESHOLDS.minEventBufferEntries)
  );

  // 先把入参夹紧到契约上限（正常状态也不允许突破），降级时再按 bufferFactor 缩小。
  function resolveLimit(key) {
    const def = CONTEXT_OPTION_LIMITS[key];
    const base = clampInt(opts[key], def.fallback, def.min, def.max);
    if (!degraded) return base;
    return clampInt(Math.floor(base * factor), def.min, def.min, def.max);
  }

  const eventBufferMax = resolveLimit('eventBufferMax');
  // 降级后的事件缓冲条数下限：不低于 thresholds.minEventBufferEntries（默认 100 条）。
  const eventBufferMaxClamped = degraded
    ? Math.min(Math.max(eventBufferMax, Math.min(minEventEntries, PERF_BUDGET.memory.eventRingMaxEntries)), PERF_BUDGET.memory.eventRingMaxEntries)
    : eventBufferMax;

  const eventBufferMaxBytes = resolveLimit('eventBufferMaxBytes');
  const snapshotCacheTabs = resolveLimit('snapshotCacheTabs');
  const artifactMaxEntries = resolveLimit('artifactMaxEntries');
  const artifactMaxBytes = resolveLimit('artifactMaxBytes');
  const consoleLogMaxEntries = resolveLimit('consoleLogMaxEntries');
  const networkCaptureMaxRecords = resolveLimit('networkCaptureMaxRecords');

  const autoCollect = !degraded && opts.autoCollect !== false && !(snap && snap.autoCollect === false);
  const diffHistory = !degraded && opts.diffHistory !== false && !(snap && snap.diffHistory === false);
  const screenshotPrefetch = !degraded && opts.screenshotPrefetch !== false && !(snap && snap.screenshotPrefetch === false);

  return {
    degraded,
    reason: degraded ? (snap && snap.reason) || null : null,
    bufferFactor: degraded ? factor : 1,
    autoCollect,
    diffHistory,
    screenshotPrefetch,
    eventBufferMax: eventBufferMaxClamped,
    eventBufferMaxBytes,
    snapshotCacheTabs,
    artifactMaxEntries,
    artifactMaxBytes,
    consoleLogMaxEntries,
    networkCaptureMaxRecords,
    hardRulesIntact: true,
    hardRules: HARD_RULES,
    actions: degraded
      ? [
          DEGRADE_ACTIONS.pauseAutoCollection,
          DEGRADE_ACTIONS.shrinkBuffers,
          DEGRADE_ACTIONS.disableDiffHistory,
          DEGRADE_ACTIONS.disableScreenshotPrefetch,
        ]
      : [],
  };
}

// ---------------------------------------------------------------------------
// 事件循环延迟采样器（可选，默认不启动）
// ---------------------------------------------------------------------------

/**
 * 事件循环延迟采样器占位：创建实例不产生任何句柄/定时器；只有显式 start(onSample) 才启用
 * perf_hooks.monitorEventLoopDelay + 一个 unref() 的 interval；stop()/dispose() 清理全部资源。
 *
 * @param {{ intervalMs?: number, resolutionMs?: number }} [options]
 */
function createLagSampler(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const intervalMsRaw = Number(opts.intervalMs);
  const resolutionRaw = Number(opts.resolutionMs);
  const intervalMs = Number.isFinite(intervalMsRaw) && intervalMsRaw >= 10 ? intervalMsRaw : 1000;
  const resolutionMs = Number.isFinite(resolutionRaw) && resolutionRaw >= 1 ? resolutionRaw : 10;

  let histogram = null;
  let handle = null;
  let active = false;
  let disposed = false;
  let emitted = 0;

  function start(onSample) {
    if (active || disposed) return false;
    if (typeof onSample !== 'function') throw new TypeError('createLagSampler.start: onSample must be a function');
    // 惰性加载 perf_hooks，避免仅 require 本模块时引入额外启动开销。
    const { monitorEventLoopDelay } = require('node:perf_hooks');
    histogram = monitorEventLoopDelay({ resolution: resolutionMs });
    histogram.enable();
    active = true;
    handle = setInterval(() => {
      if (!active || !histogram) return;
      try {
        if (histogram.count > 0) {
          const sample = {
            p50Ms: histogram.percentile(50) / 1e6,
            p95Ms: histogram.percentile(95) / 1e6,
            maxMs: histogram.max / 1e6,
            count: histogram.count,
          };
          emitted += 1;
          onSample(sample.p95Ms, sample);
        }
      } catch {
        // 采样/回调异常不影响采样器继续运行
      }
      try {
        histogram.reset();
      } catch {}
    }, intervalMs);
    if (handle && typeof handle.unref === 'function') handle.unref();
    return true;
  }

  function stop() {
    if (handle !== null) {
      clearInterval(handle);
      handle = null;
    }
    if (histogram) {
      try {
        histogram.disable();
      } catch {}
      histogram = null;
    }
    active = false;
  }

  function dispose() {
    stop();
    disposed = true;
  }

  function isActive() {
    return active;
  }

  function stats() {
    return { active, intervalMs, resolutionMs, emitted, disposed };
  }

  return { start, stop, dispose, isActive, stats };
}

module.exports = {
  RUNTIME_STATES,
  DEGRADE_REASONS,
  REASON_PRIORITY,
  HARD_RULES,
  DEFAULT_THRESHOLDS,
  MIN_EVENT_BUFFER_BYTES,
  CONTEXT_OPTION_LIMITS,
  percentile95,
  normalizeThresholds,
  createDegradeController,
  applyDegradeToContextOptions,
  createLagSampler,
};
