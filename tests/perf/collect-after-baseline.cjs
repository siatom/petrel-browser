'use strict';

// “改造后基线”采集入口（tests/perf/collect-after-baseline.cjs）。
//
// 背景：tests/perf/baseline.json 是 P1 采集的“改造前基线”，按约定不得手工改数值、也不被本脚本覆盖。
// 当 P3 懒加载/热路径优化等有意变更评审通过后，用本脚本按与 P1 完全相同的采集口径（复用
// collect-baseline.cjs 的 collectNodeMetrics / collectElectronMetrics / buildBaseline）生成
// 独立的“改造后基线”，供门禁对比：
//
//   node tests/perf/collect-after-baseline.cjs                      仅 Node 级（约 8s）
//   node tests/perf/collect-after-baseline.cjs --electron           Node + Electron 级（约 40s，需桌面会话）
//   node tests/perf/collect-after-baseline.cjs --out <path>         指定写出路径（默认 tests/perf/baseline.after.json）
//   node tests/perf/collect-after-baseline.cjs --json               只输出 JSON 到 stdout（不写文件）
//   node tests/perf/gate.cjs --baseline tests/perf/baseline.after.json   用改造后基线跑门禁
//
// 说明：
// - 默认输出 tests/perf/baseline.after.json（不覆盖 baseline.json、不修改任何 src）；
// - 生成的 baseline.after.json 是否提交由维护者评审决定（刷新基线属于有意变更，须在提交说明里附
//   capturedAt、命令与 git commit）；
// - 未采集项（preprocess/toolLocal/pageScript/interaction/screenshot 等）仍如实写入 notCollected，不伪造数值。

const path = require('node:path');
const {
  collectNodeMetrics,
  collectElectronMetrics,
  buildBaseline,
  writeBaseline,
  DEFAULT_OUT,
} = require('./collect-baseline.cjs');

const DEFAULT_AFTER_OUT = path.join(__dirname, 'baseline.after.json');

function parseCli(argv) {
  const options = { json: false, electron: false, out: DEFAULT_AFTER_OUT, runs: null, idleMs: null, moduleSubSamples: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--electron') options.electron = true;
    else if (arg === '--out') options.out = path.resolve(argv[++index] || DEFAULT_AFTER_OUT);
    else if (arg === '--runs') options.runs = Number(argv[++index]);
    else if (arg === '--idle-ms') options.idleMs = Number(argv[++index]);
    else if (arg === '--module-subsamples') options.moduleSubSamples = Number(argv[++index]);
    else throw new Error('未知参数：' + arg);
  }
  return options;
}

async function main(argv = process.argv.slice(2)) {
  const options = parseCli(argv);
  if (path.resolve(options.out) === path.resolve(DEFAULT_OUT)) {
    throw new Error('collect-after-baseline 不允许覆盖 tests/perf/baseline.json（P1 改造前基线）；请使用 --out 指定其他路径');
  }
  const logger = options.json ? message => process.stderr.write(message + '\n') : message => console.log(message);
  const started = Date.now();

  const nodeResult = await collectNodeMetrics({
    runs: options.runs ?? undefined,
    idleMs: options.idleMs ?? undefined,
    moduleSubSamples: options.moduleSubSamples ?? undefined,
    logger,
  });
  let electronResult = null;
  if (options.electron) electronResult = await collectElectronMetrics({ runs: options.runs ?? undefined, logger });

  const command = ['node', 'tests/perf/collect-after-baseline.cjs', ...argv].join(' ');
  const baseline = buildBaseline({ nodeResult, electronResult, command });
  baseline.baselineKind = 'after';
  baseline.notes = [
    '本文件为“改造后基线”（baselineKind=after），由 tests/perf/collect-after-baseline.cjs 复用 P1 采集口径生成；tests/perf/baseline.json（改造前基线）保持不变，请勿手工编辑本文件数值。',
    ...baseline.notes.filter(note => !note.startsWith('基线采集时间点')),
    '门禁使用：node tests/perf/gate.cjs --baseline tests/perf/baseline.after.json（默认门禁仍对比 P1 改造前 baseline.json）。',
  ];
  baseline.durationMs = Date.now() - started;

  if (options.json) {
    process.stdout.write(JSON.stringify(baseline, null, 2) + '\n');
    return baseline;
  }
  const file = writeBaseline(baseline, options.out);
  logger(`[perf-after] 已写入 ${path.relative(path.resolve(__dirname, '..', '..'), file)}（${Object.keys(baseline.metrics).length} 项指标，耗时 ${baseline.durationMs}ms）`);
  if (electronResult && !electronResult.collected) logger(`[perf-after] Electron 级指标未采集：${electronResult.reason}`);
  return baseline;
}

if (require.main === module) {
  main().catch(error => {
    console.error('[perf-after] 采集失败：', (error && error.stack) || error);
    process.exitCode = 1;
  });
}

module.exports = { main, DEFAULT_AFTER_OUT };
