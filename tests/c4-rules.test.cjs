'use strict';

// C4 Token 成本门禁规则单测（纯函数，纳入 pnpm test；实际评测运行见 tests/evals/c4-gate.cjs）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateC4Gate, normalizeThresholds, ratioIncrease } = require('./evals/c4-rules.cjs');

const baseline = {
  thresholds: { avgInputTokensMaxIncrease: 0.1, peakInputTokensMaxIncrease: 0.1, successRateDrop: 0 },
  aggregate: { avgInputTokens: 1000, peakInputTokens: 5000, successRate: 1, cacheHitRate: 0.5 },
  tasks: {
    a: { inputTokens: 800, cachedTokens: 400 },
    b: { inputTokens: 2000, cachedTokens: 1000 },
  },
};

function report(overrides = {}) {
  const tasks = overrides.tasks || [
    { id: 'a', passed: true, inputTokens: 800, cachedTokens: 400 },
    { id: 'b', passed: true, inputTokens: 2000, cachedTokens: 1000 },
  ];
  return {
    aggregate: {
      avgInputTokens: 1000, peakInputTokens: 5000, successRate: 1, cacheHitRate: 0.5,
      ...(overrides.aggregate || {}),
    },
    tasks,
  };
}

test('ratioIncrease 与阈值归一化边界', () => {
  assert.equal(ratioIncrease(110, 100), 0.1);
  assert.equal(ratioIncrease(0, 0), 0);
  assert.equal(ratioIncrease(5, 0), Infinity);
  const t = normalizeThresholds(baseline, { avgInputTokensMaxIncrease: 0.05 });
  assert.equal(t.avgInputTokensMaxIncrease, 0.05);
  assert.equal(t.peakInputTokensMaxIncrease, 0.1);
  assert.equal(t.successRateDrop, 0);
});

test('正常路径通过，无失败项', () => {
  const result = evaluateC4Gate(report(), baseline);
  assert.equal(result.verdict, 'pass');
  assert.deepEqual(result.failures, []);
});

test('平均输入 token 超 10% 失败', () => {
  const at91 = evaluateC4Gate(report({ aggregate: { avgInputTokens: 1100 } }), baseline);
  assert.equal(at91.verdict, 'pass');
  const at111 = evaluateC4Gate(report({ aggregate: { avgInputTokens: 1110 } }), baseline);
  assert.equal(at111.verdict, 'fail');
  assert.ok(at111.failures.some(item => item.startsWith('avgInputTokens:')));
});

test('峰值输入 token 超 10% 失败', () => {
  const result = evaluateC4Gate(report({ aggregate: { peakInputTokens: 5600 } }), baseline);
  assert.equal(result.verdict, 'fail');
  assert.ok(result.failures.some(item => item.startsWith('peakInputTokens:')));
});

test('成功率下降失败', () => {
  const result = evaluateC4Gate(report({ aggregate: { successRate: 0.8 } }), baseline);
  assert.equal(result.verdict, 'fail');
  assert.ok(result.failures.some(item => item.startsWith('successRate:')));
});

test('任务未通过记入失败，任务输入超阈值仅告警', () => {
  const tasks = [
    { id: 'a', passed: false, inputTokens: 800, cachedTokens: 400 },
    { id: 'b', passed: true, inputTokens: 2500, cachedTokens: 1000 },
  ];
  const result = evaluateC4Gate(report({ tasks }), baseline);
  assert.equal(result.verdict, 'fail');
  assert.ok(result.failures.some(item => item.startsWith('task:a:')));
  const row = result.tasks.find(item => item.id === 'b');
  assert.equal(row.status, 'warn');
  assert.ok(row.inputIncrease > 0.1);
});

test('仅缓存命中率下降只告警不失败', () => {
  const result = evaluateC4Gate(report({ aggregate: { cacheHitRate: 0.2 } }), baseline);
  assert.equal(result.verdict, 'pass');
  assert.ok(result.warnings.some(item => item.startsWith('cacheHitRate:')));
});

test('基线缺失任务时按无对比处理', () => {
  const tasks = [{ id: 'new-task', passed: true, inputTokens: 100, cachedTokens: 10 }];
  const result = evaluateC4Gate(report({ tasks }), baseline);
  assert.equal(result.verdict, 'pass');
  const row = result.tasks.find(item => item.id === 'new-task');
  assert.equal(row.inputIncrease, null);
  assert.equal(row.baselineInputTokens, null);
});
