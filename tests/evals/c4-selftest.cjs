'use strict';

/**
 * C4 门禁自测（人为退化演示）：
 *   node tests/evals/c4-selftest.cjs
 *
 * 不修改生产代码，构造「全量上下文 / 禁用会话压缩 / 成功率下降 / 缓存失效」等
 * 退化场景的评测报告，断言 c4-rules 与 c4-gate CLI 能正确捕获失败（满足 agent-todo C4 验收：
 * 「人为引入全量上下文/禁用压缩会触发门禁失败；正常路径数值稳定」）。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { evaluateC4Gate } = require('./c4-rules.cjs');
const { DEFAULT_BASELINE } = require('./run-evals.cjs');

const baseline = JSON.parse(fs.readFileSync(DEFAULT_BASELINE, 'utf8'));

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** 用基线构造一份「正常」的评测报告（验证正常路径可稳定通过）。 */
function normalReport() {
  const tasks = Object.entries(baseline.tasks).map(([id, task]) => ({
    id,
    passed: true,
    success: true,
    inputTokens: task.inputTokens,
    cachedTokens: task.cachedTokens,
    outputTokens: task.outputTokens,
  }));
  const aggregate = {
    ...baseline.aggregate,
    tasks: tasks.length,
    passed: tasks.length,
  };
  return { version: 1, kind: 'a9-eval-report', aggregate, tasks };
}

const cases = [];
function runCase(name, fn) {
  try {
    fn();
    cases.push({ name, ok: true });
    console.log(`  [ok] ${name}`);
  } catch (error) {
    cases.push({ name, ok: false, error });
    console.log(`  [FAIL] ${name}: ${error && error.message ? error.message : error}`);
  }
}

// 1) 正常路径：与基线一致 → pass，无失败项
runCase('正常路径：指标与基线一致 → verdict=pass', () => {
  const result = evaluateC4Gate(normalReport(), baseline);
  assert.equal(result.verdict, 'pass');
  assert.equal(result.failures.length, 0);
});

// 2) 人为引入「全量上下文」导致平均输入 token +35% → avgInputTokens 失败
runCase('全量上下文退化（平均输入 +35%）→ 门禁失败', () => {
  const report = normalReport();
  report.aggregate.avgInputTokens = Math.round(baseline.aggregate.avgInputTokens * 1.35);
  const result = evaluateC4Gate(report, baseline);
  assert.equal(result.verdict, 'fail');
  assert.ok(result.failures.some(item => item.startsWith('avgInputTokens:')), '应报告 avgInputTokens 失败');
});

// 3) 人为引入「禁用会话压缩」：长对话任务输入回到未压缩量级、峰值 token 超限 → 失败
runCase('禁用压缩退化（long-conversation 峰值 +40%）→ 门禁失败', () => {
  const report = normalReport();
  const target = report.tasks.find(task => task.id === 'long-conversation');
  assert.ok(target, '基线应包含 long-conversation');
  target.inputTokens = Math.round(target.inputTokens * 1.4);
  report.aggregate.peakInputTokens = Math.round(baseline.aggregate.peakInputTokens * 1.4);
  const result = evaluateC4Gate(report, baseline);
  assert.equal(result.verdict, 'fail');
  assert.ok(result.failures.some(item => item.startsWith('peakInputTokens:')));
  const row = result.tasks.find(task => task.id === 'long-conversation');
  assert.equal(row.status, 'warn');
  assert.ok(row.inputIncrease > 0.1);
});

// 4) 成功率下降 → 失败
runCase('成功率下降（100% → 80%）→ 门禁失败', () => {
  const report = normalReport();
  report.aggregate.successRate = 0.8;
  const result = evaluateC4Gate(report, baseline);
  assert.equal(result.verdict, 'fail');
  assert.ok(result.failures.some(item => item.startsWith('successRate:')));
});

// 5) 仅缓存命中率下降 → 只告警，不判失败（缓存命中不影响正确性口径）
runCase('仅缓存命中率下降 → warn 不失败', () => {
  const report = normalReport();
  report.aggregate.cacheHitRate = baseline.aggregate.cacheHitRate * 0.5;
  const result = evaluateC4Gate(report, baseline);
  assert.equal(result.verdict, 'pass');
  assert.ok(result.warnings.some(item => item.startsWith('cacheHitRate:')));
});

// 6) 阈值边界：+9.9% 通过，+10.1% 失败
runCase('阈值边界：+9.9% pass / +10.1% fail', () => {
  const passReport = normalReport();
  passReport.aggregate.avgInputTokens = baseline.aggregate.avgInputTokens * 1.099;
  assert.equal(evaluateC4Gate(passReport, baseline).verdict, 'pass');
  const failReport = normalReport();
  failReport.aggregate.avgInputTokens = baseline.aggregate.avgInputTokens * 1.101;
  const result = evaluateC4Gate(failReport, baseline);
  assert.equal(result.verdict, 'fail');
  assert.ok(result.failures.some(item => item.startsWith('avgInputTokens:')));
});

// 7) CLI 真实退出码：降级报告 → exit 1；正常报告 → exit 0
runCase('CLI 退出码：降级报告 exit 1 / 正常报告 exit 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-c4-selftest-'));
  try {
    const gate = path.join(__dirname, 'c4-gate.cjs');
    const degraded = normalReport();
    degraded.aggregate.avgInputTokens = Math.round(baseline.aggregate.avgInputTokens * 1.5);
    const badFile = path.join(dir, 'degraded.json');
    const goodFile = path.join(dir, 'normal.json');
    fs.writeFileSync(badFile, JSON.stringify(degraded), 'utf8');
    fs.writeFileSync(goodFile, JSON.stringify(normalReport()), 'utf8');

    const runBad = spawnSync(process.execPath, [gate, '--report', badFile, '--out', path.join(dir, 'bad-gate.json'), '--json'], { encoding: 'utf8' });
    assert.equal(runBad.status, 1, '降级报告应以退出码 1 失败');
    const badOut = JSON.parse(runBad.stdout);
    assert.equal(badOut.verdict, 'fail');

    const runGood = spawnSync(process.execPath, [gate, '--report', goodFile, '--out', path.join(dir, 'good-gate.json'), '--json'], { encoding: 'utf8' });
    assert.equal(runGood.status, 0, '正常报告应以退出码 0 通过');
    const goodOut = JSON.parse(runGood.stdout);
    assert.equal(goodOut.verdict, 'pass');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const failed = cases.filter(item => !item.ok);
console.log(`[c4-selftest] ${failed.length ? '失败' : '全部通过'}（${cases.length - failed.length}/${cases.length} 个场景）`);
process.exitCode = failed.length ? 1 : 0;
