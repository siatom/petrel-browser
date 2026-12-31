'use strict';

// P4 门禁“人为退化”自测（tests/perf/gate-selftest.cjs）。
//
// 目的（验收）：人为引入“每步全量快照 / 不释放监听（事件订阅泄漏） / 同步大文本脱敏阻塞”任一类退化，
// 门禁都必须返回 fail 并给出具体失败原因；不修改任何生产代码，通过向 gate.evaluateGate() /
// gate.cjs --current 注入超阈值样本实现。
//
// 用法：
//   node tests/perf/gate-selftest.cjs [--baseline <path>] [--json]
// 退出码：0 = 所有自测场景符合预期；1 = 存在不符合预期的场景；2 = 运行异常。
//
// 等价的直接入口：node tests/perf/gate.cjs --self-test-degrade

const path = require('node:path');
const { runDegradeSelfTest } = require('./gate.cjs');

async function main(argv = process.argv.slice(2)) {
  const options = { json: false, baselinePath: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--baseline') options.baselinePath = path.resolve(argv[++i] || '');
    else if (arg === '--help' || arg === '-h') {
      console.log('用法：node tests/perf/gate-selftest.cjs [--baseline <path>] [--json]');
      return 0;
    } else {
      throw new Error('未知参数：' + arg);
    }
  }

  const result = await runDegradeSelfTest({ baselinePath: options.baselinePath || undefined });
  if (options.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    for (const scenario of result.scenarios) {
      console.log(`[selftest] ${scenario.ok ? 'OK  ' : 'FAIL'} ${scenario.name} → verdict=${scenario.verdict}${scenario.failedMetrics.length ? ' 失败项=' + scenario.failedMetrics.join(',') : ''}`);
      for (const check of scenario.checks) {
        if (!check.ok) console.log(`         ✗ ${check.check}: ${check.message}`);
      }
      // 打印退化场景下门禁给出的具体失败原因（验收要求：输出具体失败原因）。
      if (scenario.verdict === 'fail' && scenario.failures.length) {
        for (const failure of scenario.failures) console.log(`         · ${failure}`);
      }
    }
    console.log(`[selftest] ${result.ok ? '全部通过' : '存在失败项'}（${result.scenarios.length} 个场景）`);
  }
  return result.ok ? 0 : 1;
}

if (require.main === module) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    console.error('[selftest] 运行失败：', (error && error.stack) || error);
    process.exitCode = 2;
  });
}

module.exports = { main };
