'use strict';

/**
 * C4 Token 成本门禁规则（纯函数，便于单测与自测）。
 *
 * 规则依据 agent-todo.md §C4：
 *  - 回归任务集的平均/峰值输入 token 相对基线超出阈值（11% / 10%）即失败；
 *  - 成功率不得低于基线（下降即失败）；
 *  - 缓存命中率仅作诊断报告（不判失败，避免把「基线本身偏低」误判成劣化）。
 *
 * current 接受 A9 评测报告（tests/evals/run-evals.cjs --json 的输出）或等价结构：
 *   { aggregate: {...}, tasks: [{id, inputTokens, cachedTokens, passed}] }
 * baseline 接受 tests/evals/baseline.json 结构：
 *   { aggregate: {...}, tasks: { [id]: {inputTokens, ...} }, thresholds: {...} }
 */

const DEFAULT_RULES = Object.freeze({
  // 相对基线的输入 token 增长上限（20% → 10%；默认沿用基线文件 thresholds）
  fallbackAvgIncrease: 0.1,
  fallbackPeakIncrease: 0.1,
  // 单个任务输入 token 增长诊断阈值（超过仅报告为 warn，不判失败；聚合指标才是门禁）
  taskWarnIncrease: 0.1,
  // 缓存命中率相对下降超过该比例时仅给出 warn（不计入失败原因）
  cacheHitWarnDrop: 0.1,
});

function normalizeThresholds(baseline, options) {
  const source = baseline && baseline.thresholds && typeof baseline.thresholds === 'object' ? baseline.thresholds : {};
  const opts = options && typeof options === 'object' ? options : {};
  const pick = (key, fallback) => {
    const value = Number.isFinite(Number(opts[key])) ? Number(opts[key]) : Number(source[key]);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  return {
    avgInputTokensMaxIncrease: pick('avgInputTokensMaxIncrease', DEFAULT_RULES.fallbackAvgIncrease),
    peakInputTokensMaxIncrease: pick('peakInputTokensMaxIncrease', DEFAULT_RULES.fallbackPeakIncrease),
    taskWarnIncrease: Number.isFinite(Number(opts.taskWarnIncrease)) ? Number(opts.taskWarnIncrease) : DEFAULT_RULES.taskWarnIncrease,
    cacheHitWarnDrop: Number.isFinite(Number(opts.cacheHitWarnDrop)) ? Number(opts.cacheHitWarnDrop) : DEFAULT_RULES.cacheHitWarnDrop,
    successRateDrop: 0,
  };
}

function ratioIncrease(current, base) {
  const c = Number(current) || 0;
  const b = Number(base) || 0;
  if (b === 0) return c === 0 ? 0 : Infinity;
  return (c - b) / b;
}

function normalizeTaskMap(tasks) {
  const map = new Map();
  if (Array.isArray(tasks)) {
    for (const item of tasks) {
      if (item && typeof item.id === 'string') map.set(item.id, item);
    }
  } else if (tasks && typeof tasks === 'object') {
    for (const [id, item] of Object.entries(tasks)) {
      if (item && typeof item === 'object') map.set(id, item);
    }
  }
  return map;
}

/**
 * 评估 C4 门禁。
 * @param {object} current 本次评测报告（聚合 + 任务列表）
 * @param {object} baseline 基线文件内容
 * @param {object} [options] 阈值覆盖
 * @returns {{verdict:'pass'|'fail', thresholds:object, rules:Array<object>, tasks:Array<object>, failures:string[], warnings:string[], summary:object}}
 */
function evaluateC4Gate(current, baseline, options) {
  const curAgg = (current && current.aggregate) || {};
  const baseAgg = (baseline && baseline.aggregate) || {};
  const thresholds = normalizeThresholds(baseline, options);
  const rules = [];
  const failures = [];
  const warnings = [];

  const pushRule = (id, status, value, baseValue, limit, detail) => {
    rules.push({ id, status, value, baseline: baseValue, limit, detail });
    if (status === 'fail') failures.push(`${id}: ${detail}`);
    if (status === 'warn') warnings.push(`${id}: ${detail}`);
  };

  // 1) 平均输入 token
  {
    const inc = ratioIncrease(curAgg.avgInputTokens, baseAgg.avgInputTokens);
    const limit = thresholds.avgInputTokensMaxIncrease;
    const status = inc > limit ? 'fail' : 'pass';
    pushRule(
      'avgInputTokens',
      status,
      Number(curAgg.avgInputTokens) || 0,
      Number(baseAgg.avgInputTokens) || 0,
      limit,
      `平均输入 token 相对基线变化 ${(inc * 100).toFixed(1)}%（上限 +${(limit * 100).toFixed(1)}%）`
    );
  }

  // 2) 峰值输入 token
  {
    const inc = ratioIncrease(curAgg.peakInputTokens, baseAgg.peakInputTokens);
    const limit = thresholds.peakInputTokensMaxIncrease;
    const status = inc > limit ? 'fail' : 'pass';
    pushRule(
      'peakInputTokens',
      status,
      Number(curAgg.peakInputTokens) || 0,
      Number(baseAgg.peakInputTokens) || 0,
      limit,
      `峰值输入 token 相对基线变化 ${(inc * 100).toFixed(1)}%（上限 +${(limit * 100).toFixed(1)}%）`
    );
  }

  // 3) 成功率不得下降
  {
    const cur = Number(curAgg.successRate);
    const base = Number(baseAgg.successRate);
    const status = Number.isFinite(cur) && Number.isFinite(base) && cur + 1e-9 >= base ? 'pass' : 'fail';
    pushRule(
      'successRate',
      status,
      Number.isFinite(cur) ? cur : 0,
      Number.isFinite(base) ? base : 0,
      thresholds.successRateDrop,
      `成功率 ${((Number.isFinite(cur) ? cur : 0) * 100).toFixed(1)}% vs 基线 ${((Number.isFinite(base) ? base : 0) * 100).toFixed(1)}%`
    );
  }

  // 4) 缓存命中率（诊断，不判失败）
  {
    const cur = Number(curAgg.cacheHitRate);
    const base = Number(baseAgg.cacheHitRate);
    if (Number.isFinite(cur) && Number.isFinite(base) && base > 0) {
      const drop = (base - cur) / base;
      const status = drop > thresholds.cacheHitWarnDrop ? 'warn' : 'pass';
      pushRule(
        'cacheHitRate',
        status,
        cur,
        base,
        thresholds.cacheHitWarnDrop,
        `缓存命中率 ${(cur * 100).toFixed(1)}% vs 基线 ${(base * 100).toFixed(1)}%（变化 ${(-drop * 100).toFixed(1)}%）`
      );
    }
  }

  // 5) 逐任务明细（仅报告 + 超阈值 warn）
  const curTasks = normalizeTaskMap(current && current.tasks);
  const baseTasks = normalizeTaskMap(baseline && baseline.tasks);
  const tasks = [];
  for (const [id, cur] of curTasks.entries()) {
    const base = baseTasks.get(id) || null;
    const inputInc = base ? ratioIncrease(cur.inputTokens, base.inputTokens) : null;
    const cachedInc = base ? ratioIncrease(cur.cachedTokens, base.cachedTokens) : null;
    const passed = cur.passed !== undefined ? cur.passed === true : cur.success === true;
    const status = inputInc !== null && inputInc > thresholds.taskWarnIncrease ? 'warn' : (passed ? 'pass' : 'fail');
    const row = {
      id,
      inputTokens: Number(cur.inputTokens) || 0,
      baselineInputTokens: base ? Number(base.inputTokens) || 0 : null,
      inputIncrease: inputInc,
      cachedTokens: Number(cur.cachedTokens) || 0,
      baselineCachedTokens: base ? Number(base.cachedTokens) || 0 : null,
      cachedIncrease: cachedInc,
      cacheHitRate: Number(cur.inputTokens) > 0 ? (Number(cur.cachedTokens) || 0) / Number(cur.inputTokens) : 0,
      status,
    };
    if (!passed) failures.push(`task:${id}: 任务未通过`);
    if (status === 'warn') warnings.push(`task:${id}: 输入 token 相对基线 +${(inputInc * 100).toFixed(1)}%（仅报告）`);
    tasks.push(row);
  }

  return {
    verdict: failures.length ? 'fail' : 'pass',
    thresholds,
    rules,
    tasks,
    failures,
    warnings,
    summary: {
      tasks: tasks.length,
      avgInputTokens: Number(curAgg.avgInputTokens) || 0,
      baselineAvgInputTokens: Number(baseAgg.avgInputTokens) || 0,
      peakInputTokens: Number(curAgg.peakInputTokens) || 0,
      baselinePeakInputTokens: Number(baseAgg.peakInputTokens) || 0,
      cacheHitRate: Number(curAgg.cacheHitRate) || 0,
      successRate: Number(curAgg.successRate) || 0,
    },
  };
}

module.exports = {
  DEFAULT_RULES,
  normalizeThresholds,
  ratioIncrease,
  evaluateC4Gate,
};
