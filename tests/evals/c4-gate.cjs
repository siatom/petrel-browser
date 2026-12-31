'use strict';

/**
 * C4 Token 成本门禁（CLI）：
 *   node tests/evals/c4-gate.cjs [--baseline <path>] [--json] [--report <a9-report.json>]
 *
 * 流程：运行（或读取）A9 回归评测 → 用 c4-rules.evaluateC4Gate 对比基线 → 输出门禁结论。
 * 退出码：0 = pass；1 = fail（平均/峰值输入 token 相对基线超阈值或成功率下降）；2 = 运行错误。
 * 报告写入 tests/evals/last-c4-gate.json（已 gitignore）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { runEvals, DEFAULT_BASELINE } = require('./run-evals.cjs');
const { evaluateC4Gate } = require('./c4-rules.cjs');

const LAST_GATE_FILE = path.join(__dirname, 'last-c4-gate.json');

function parseArgs(argv) {
  const options = { baselinePath: '', reportPath: '', json: false, outPath: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--baseline') { options.baselinePath = argv[i + 1] || ''; i += 1; }
    else if (arg.startsWith('--baseline=')) options.baselinePath = arg.slice('--baseline='.length);
    else if (arg === '--report') { options.reportPath = argv[i + 1] || ''; i += 1; }
    else if (arg.startsWith('--report=')) options.reportPath = arg.slice('--report='.length);
    else if (arg === '--out') { options.outPath = argv[i + 1] || ''; i += 1; }
    else if (arg.startsWith('--out=')) options.outPath = arg.slice('--out='.length);
  }
  return options;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const baselinePath = options.baselinePath ? path.resolve(process.cwd(), options.baselinePath) : DEFAULT_BASELINE;
  if (!fs.existsSync(baselinePath)) {
    console.error('[c4-gate] 基线文件不存在：' + baselinePath);
    process.exitCode = 2;
    return;
  }
  const baseline = readJson(baselinePath);

  let report;
  if (options.reportPath) {
    const reportPath = path.resolve(process.cwd(), options.reportPath);
    if (!fs.existsSync(reportPath)) {
      console.error('[c4-gate] 评测报告不存在：' + reportPath);
      process.exitCode = 2;
      return;
    }
    report = readJson(reportPath);
  } else {
    report = await runEvals({ json: true });
  }
  if (!report || report.kind !== 'a9-eval-report' || !report.aggregate) {
    console.error('[c4-gate] 评测报告格式无效：缺少 aggregate');
    process.exitCode = 2;
    return;
  }

  const result = evaluateC4Gate(report, baseline);
  const output = {
    version: 1,
    kind: 'c4-token-gate',
    checkedAt: new Date().toISOString(),
    baseline: baselinePath,
    verdict: result.verdict,
    thresholds: result.thresholds,
    summary: result.summary,
    rules: result.rules,
    tasks: result.tasks,
    failures: result.failures,
    warnings: result.warnings,
  };
  const writeTarget = options.outPath ? path.resolve(process.cwd(), options.outPath) : LAST_GATE_FILE;
  try { fs.writeFileSync(writeTarget, JSON.stringify(output, null, 2) + '\n', 'utf8'); } catch { /* 写报告失败不影响判定 */ }

  if (options.json) {
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } else {
    console.log('[c4-gate] C4 Token 成本门禁');
    for (const rule of result.rules) {
      console.log(`  ${rule.status.toUpperCase().padEnd(4)} ${rule.id.padEnd(18)} ${rule.detail}`);
    }
    for (const task of result.tasks) {
      const inc = task.inputIncrease === null ? 'n/a' : `${task.inputIncrease >= 0 ? '+' : ''}${(task.inputIncrease * 100).toFixed(1)}%`;
      console.log(`  [task] ${task.id.padEnd(18)} input=${task.inputTokens} (${inc}) cached=${task.cachedTokens} hit=${(task.cacheHitRate * 100).toFixed(1)}% ${task.status}`);
    }
    if (result.warnings.length) {
      console.log('  warnings:');
      for (const item of result.warnings) console.log('    - ' + item);
    }
    console.log(`[c4-gate] verdict = ${result.verdict.toUpperCase()}（失败 ${result.failures.length} 项）`);
    for (const item of result.failures) console.log('  - ' + item);
    console.log('[c4-gate] 报告已写入 ' + writeTarget);
  }
  process.exitCode = result.verdict === 'pass' ? 0 : 1;
}

if (require.main === module) {
  main().catch(error => {
    console.error('[c4-gate] 执行失败：', error && error.stack ? error.stack : error);
    process.exitCode = 2;
  });
}

module.exports = { parseArgs, main };
