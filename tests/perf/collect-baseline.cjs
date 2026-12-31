'use strict';

// P1 性能预算契约与基线采集（Node 级必采 + Electron 级可选）。
//
// 用法：
//   node tests/perf/collect-baseline.cjs            采集 Node 级指标并写入 tests/perf/baseline.json
//   node tests/perf/collect-baseline.cjs --json     采集 Node 级指标并输出 JSON 到 stdout（不写文件）
//   node tests/perf/collect-baseline.cjs --electron 追加尝试 Electron 级指标（调用 tests/perf/electron-harness.cjs）
//   node tests/perf/collect-baseline.cjs --out <p>  指定写入路径（默认 tests/perf/baseline.json）
//
// 零新依赖；采集方法见 docs/agent-performance.md。
// 也可作为模块复用：collectNodeMetrics() / collectElectronMetrics() / buildBaseline() / writeBaseline()。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_OUT = path.join(__dirname, 'baseline.json');
const HARNESS = path.join(__dirname, 'electron-harness.cjs');
const { PERF_BUDGET } = require(path.join(ROOT, 'src/shared/agent-perf-budget.js'));

const SCHEMA_VERSION = 1;
const MB = 1024 * 1024;
const DEFAULT_IDLE_MS = 800;

// 与 src/shared/agent-perf-budget.js measurement 保持一致（防止脚本与契约漂移）。
const RUNS = PERF_BUDGET.measurement.baselineRuns;
const WARMUP_RUNS = PERF_BUDGET.measurement.warmupRuns;

// 在全新子进程中加载目标模块并只对 require 本身计时（冷模块加载，不包含进程启动）。
const COLD_LOAD_CHILD = `
const target = process.argv[1];
const before = process.memoryUsage().rss;
const t0 = process.hrtime.bigint();
require(target);
const t1 = process.hrtime.bigint();
const after = process.memoryUsage().rss;
process.stdout.write(JSON.stringify({
  ms: Number(t1 - t0) / 1e6,
  rssDeltaMB: (after - before) / 1048576,
}));
`;

const MODULE_TARGETS = [
  { key: 'agent', label: 'src/main/agent.js', file: path.join(ROOT, 'src/main/agent.js') },
  { key: 'ai', label: 'src/main/ai.js', file: path.join(ROOT, 'src/main/ai.js') },
];

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function median(values) {
  const list = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

// 变异 = (max - min) / median；契约要求关键指标 ≤ 0.15。
// 中位数为 0 时相对变异数学上无定义：全为 0 记 0，否则记 null（由调用方/文档如实说明）。
function varianceOf(samples, med = median(samples)) {
  const list = samples.filter(Number.isFinite);
  if (!list.length || !Number.isFinite(med)) return null;
  const min = Math.min(...list);
  const max = Math.max(...list);
  if (med === 0) return max === 0 ? 0 : null;
  return (max - min) / med;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function gitCommit() {
  try {
    const result = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8', timeout: 5000 });
    if (result.status === 0) return result.stdout.trim();
  } catch {}
  return null;
}

function activePowerPlan() {
  if (process.platform !== 'win32') return null;
  // 只读查询：powercfg /getactivescheme 输出形如“电源方案 GUID: xxx  (高性能)”。
  for (const exe of ['powercfg', 'powercfg.exe']) {
    try {
      const result = spawnSync(exe, ['/getactivescheme'], { encoding: 'utf8', timeout: 5000 });
      if (result.status === 0 && result.stdout) {
        const line = result.stdout.trim().split(/\r?\n/)[0] || '';
        const match = line.match(/\(([^)]+)\)\s*$/);
        return match ? match[1].trim() : line.trim() || null;
      }
    } catch {}
  }
  return null;
}

function performanceDefaults() {
  // 性能设置默认值来自 src/main/performance-settings.js（不改写用户配置，仅记录默认口径）。
  try {
    const { defaultPerformanceSettings } = require(path.join(ROOT, 'src/main/performance-settings.js'));
    const defaults = defaultPerformanceSettings();
    return {
      hardwareAcceleration: defaults.hardwareAcceleration,
      backgroundThrottling: defaults.backgroundThrottling,
      source: 'src/main/performance-settings.js 默认值（未读取本机用户设置）',
    };
  } catch (error) {
    return { hardwareAcceleration: null, backgroundThrottling: null, source: '读取默认值失败：' + error.message };
  }
}

function environmentInfo() {
  const cpus = os.cpus();
  const perf = performanceDefaults();
  let electronVersion = null;
  try {
    electronVersion = require(path.join(ROOT, 'node_modules/electron/package.json')).version;
  } catch {}
  return {
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    cpus: { model: cpus[0]?.model?.trim() || 'unknown', count: cpus.length },
    totalMemoryGB: round(os.totalmem() / 1024 ** 3, 2),
    freeMemoryGB: round(os.freemem() / 1024 ** 3, 2),
    electron: electronVersion,
    hardwareAcceleration: perf.hardwareAcceleration,
    backgroundThrottling: perf.backgroundThrottling,
    performanceSettingsSource: perf.source,
    powerPlan: activePowerPlan(),
    gitCommit: gitCommit(),
  };
}

// 单个全新 node 子进程冷加载一次模块。
function measureColdLoadOnce(file) {
  const result = spawnSync(process.execPath, ['-e', COLD_LOAD_CHILD, file], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`子进程加载 ${path.relative(ROOT, file)} 失败（exit ${result.status}）：${(result.stderr || '').trim().slice(0, 500)}`);
  }
  const parsed = JSON.parse(result.stdout);
  if (!Number.isFinite(parsed.ms)) throw new Error('子进程未返回有效耗时：' + result.stdout);
  return { ms: parsed.ms, rssDeltaMB: parsed.rssDeltaMB };
}

// 一个样本 = 多次独立 node 子进程冷加载的中位数（抵消单次进程调度/文件缓存抖动）。
function measureColdLoadSample(file, subSamples = 3) {
  const runs = [];
  for (let index = 0; index < subSamples; index++) runs.push(measureColdLoadOnce(file));
  return {
    ms: median(runs.map(item => item.ms)),
    rssDeltaMB: median(runs.map(item => item.rssDeltaMB)),
    subSamples: runs.length,
  };
}

// 空闲窗口采样：事件循环延迟（perf_hooks.monitorEventLoopDelay）+ 内存 + CPU 增量。
function sampleIdleWindow(durationMs) {
  return new Promise(resolve => {
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    const cpuStart = process.cpuUsage();
    const wallStart = process.hrtime.bigint();
    histogram.enable();
    setTimeout(() => {
      histogram.disable();
      const wallUs = Number(process.hrtime.bigint() - wallStart) / 1000;
      const cpu = process.cpuUsage(cpuStart);
      const mem = process.memoryUsage();
      const nsToMs = ns => ns / 1e6;
      const hasSamples = histogram.count > 0;
      resolve({
        durationMs,
        histogramSamples: histogram.count,
        eventLoopDelayP50Ms: hasSamples ? nsToMs(histogram.percentile(50)) : null,
        eventLoopDelayP95Ms: hasSamples ? nsToMs(histogram.percentile(95)) : null,
        eventLoopDelayMaxMs: hasSamples ? nsToMs(histogram.max) : null,
        rssMB: mem.rss / MB,
        heapUsedMB: mem.heapUsed / MB,
        cpuPercent: wallUs > 0 ? ((cpu.user + cpu.system) / wallUs) * 100 : 0,
        cpuUserMs: cpu.user / 1000,
        cpuSystemMs: cpu.system / 1000,
      });
    }, durationMs);
  });
}

// gate 字段供 P4 门禁读取：
//   'relative'            相对基线劣化 > regressionMaxRatio 即失败
//   'relative+absolute'   相对劣化门禁 + 绝对上限（budget.limit）双重判定
//   'absolute-only'       只判绝对上限（小数值/量化/底噪指标，相对 10% 会被一个计时器 tick 误伤）
//   'diagnostic'          仅记录，不做门禁（噪声大或纯诊断）
function makeMetric({ unit, samples, scenario, budgetKey = null, budgetLimit = null, gate = 'relative', note = '' }) {
  const roundedSamples = samples.map(value => round(value, 3));
  const value = round(median(roundedSamples), 3);
  const rawVariance = varianceOf(roundedSamples, value);
  const variance = rawVariance === null ? null : round(rawVariance, 4);
  const metric = { unit, value, samples: roundedSamples, variance, scenario, gate };
  if (budgetKey) {
    metric.budget = { key: budgetKey, limit: budgetLimit, unit };
  }
  if (note) metric.note = note;
  return metric;
}

const NODE_NOT_COLLECTED = [
  {
    metric: 'preprocess.buildRequestP95Ms',
    scenario: 'single-task',
    budgetKey: 'preprocess.buildRequestP95Ms',
    reason: '改造前 agent.js 内部 estimateTokens/buildRequest 未导出，且尚无 P3 可测入口；按任务约束不修改 src，待 P3 提供可测入口后以同一脚本对比。',
  },
  {
    metric: 'toolLocal.p95Ms',
    scenario: 'single-task',
    budgetKey: 'toolLocal.p95Ms',
    reason: '工具本地开销（脱敏 + 预算 + 审计写）的独立入口在 S3/S9/C1 落地前不存在，无法在不修改 src 的前提下测到。',
  },
  {
    metric: 'pageScript.p95Ms',
    scenario: 'long-page',
    budgetKey: 'pageScript.p95Ms',
    reason: '页面快照/元素扫描脚本属 A2 新增能力，改造前无对应脚本；read_page 现有注入需真实 Electron 页面，纳入 Electron 级可选采集。',
  },
  {
    metric: 'interaction.streamMinFps / interaction.inpMs',
    scenario: 'single-task',
    budgetKey: 'interaction.streamMinFps',
    reason: '流式渲染帧率与 INP 需真实侧栏 UI 与模型流式输出，P1 阶段无稳定可复现的自动化入口，且本机采集脚本不连接模型。',
  },
  {
    metric: 'screenshot.p95Ms / screenshot.maxBytes',
    scenario: 'single-task',
    budgetKey: 'screenshot.p95Ms',
    reason: '截图能力属 A5，改造前未实现。',
  },
  {
    metric: 'scenario:sidebar-open',
    scenario: 'sidebar-open',
    reason: '侧栏打开场景需完整应用 UI（renderer 构建产物 + 主进程 index.js），Node 级采集不可得；Electron 级 P1 探针仅采集框架级指标，未启动完整应用。',
  },
  {
    metric: 'scenario:single-task',
    scenario: 'single-task',
    reason: '单任务场景需真实模型凭据或 Mock Provider 驱动 agent 运行循环；P1 基线只采集空闲/启动/框架级指标，单任务场景由 P3/P4 用例补齐。',
  },
];

/**
 * 采集 Node 级必采指标。
 * @param {{ runs?: number, warmupRuns?: number, idleMs?: number, modules?: string[], logger?: (msg: string) => void }} options
 * @returns {Promise<{ metrics: object, notCollected: object[], meta: object }>}
 */
async function collectNodeMetrics(options = {}) {
  const runs = Number.isInteger(options.runs) && options.runs > 0 ? options.runs : RUNS;
  const warmupRuns = Number.isInteger(options.warmupRuns) && options.warmupRuns >= 0 ? options.warmupRuns : WARMUP_RUNS;
  const idleMs = Number.isFinite(options.idleMs) && options.idleMs > 0 ? options.idleMs : DEFAULT_IDLE_MS;
  const subSamples = Number.isInteger(options.moduleSubSamples) && options.moduleSubSamples > 0 ? options.moduleSubSamples : 5;
  const log = typeof options.logger === 'function' ? options.logger : () => {};
  const targets = MODULE_TARGETS.filter(target => fs.existsSync(target.file));

  const moduleSamples = Object.fromEntries(targets.map(target => [target.key, { ms: [], rssDeltaMB: [] }]));

  // 预热：1 次子进程冷加载 + 1 次空闲窗口采样。
  log(`[node] 预热 ${warmupRuns} 次：模块冷加载 + 空闲窗口 ${idleMs}ms`);
  for (let index = 0; index < warmupRuns; index++) {
    for (const target of targets) measureColdLoadOnce(target.file);
    await sampleIdleWindow(idleMs);
  }

  // 在当前进程加载 agent/ai（模拟应用启动后模块已加载、空闲无任务的状态）。
  const rssBeforeModules = process.memoryUsage().rss;
  for (const target of targets) require(target.file);
  const rssAfterModules = process.memoryUsage().rss;

  const idleSamples = [];
  for (let run = 0; run < runs; run++) {
    for (const target of targets) {
      const sample = measureColdLoadSample(target.file, subSamples);
      moduleSamples[target.key].ms.push(sample.ms);
      moduleSamples[target.key].rssDeltaMB.push(sample.rssDeltaMB);
    }
    const idle = await sampleIdleWindow(idleMs);
    idleSamples.push(idle);
    log(`[node] 第 ${run + 1}/${runs} 次采集完成（空闲窗口 histogram 样本数 ${idle.histogramSamples}）`);
  }

  const metrics = {};
  for (const target of targets) {
    metrics[`startup.${target.key}ModuleColdLoadMs`] = makeMetric({
      unit: 'ms',
      samples: moduleSamples[target.key].ms,
      scenario: 'startup',
      gate: 'relative',
      note: `在全新 node 子进程中 require(${target.label}) 的耗时（不包含 node 进程启动）；每个样本取 ${subSamples} 个独立子进程耗时的中位数，以抵消单次进程调度抖动。2.6 的启动增量预算（≤30ms）指 P3 懒加载改造后的冷启动增量，改造前模块在启动路径顶层加载，此处为优化前基线。`,
    });
    metrics[`startup.${target.key}ModuleRssDeltaMB`] = makeMetric({
      unit: 'MB',
      samples: moduleSamples[target.key].rssDeltaMB,
      scenario: 'startup',
      gate: 'relative+absolute',
      budgetKey: 'idle.rssDeltaMB',
      budgetLimit: PERF_BUDGET.idle.rssDeltaMB,
      note: `子进程 require(${target.label}) 前后的 RSS 增量（模块常驻内存占用）。`,
    });
  }

  const pick = key => idleSamples.map(item => item[key]).filter(Number.isFinite);
  metrics['idle.eventLoopDelayP50Ms'] = makeMetric({
    unit: 'ms',
    samples: pick('eventLoopDelayP50Ms'),
    scenario: 'idle',
    gate: 'diagnostic',
    note: `perf_hooks.monitorEventLoopDelay(resolution=10ms) 在 ${idleMs}ms 空闲窗口内的 p50；Node 进程内无 Agent 运行。受 Windows 15.625ms 计时器粒度影响，空闲底噪约 15.5ms。`,
  });
  metrics['idle.eventLoopDelayP95Ms'] = makeMetric({
    unit: 'ms',
    samples: pick('eventLoopDelayP95Ms'),
    scenario: 'idle',
    gate: 'relative+absolute',
    budgetKey: 'mainLoop.eventLoopDelayP95Ms',
    budgetLimit: PERF_BUDGET.mainLoop.eventLoopDelayP95Ms,
    note: `空闲 ${idleMs}ms 窗口事件循环延迟 p95（Node 进程，agent/ai 已加载但无任务运行）。Windows 默认计时器粒度 15.625ms 会使 monitorEventLoopDelay 在完全空闲时也量化到约 15.5–16ms（p50 底噪），真实阻塞需看相对该底噪的增量或 max；详见 docs/agent-performance.md。`,
  });
  metrics['idle.eventLoopDelayMaxMs'] = makeMetric({
    unit: 'ms',
    samples: pick('eventLoopDelayMaxMs'),
    scenario: 'idle',
    gate: 'absolute-only',
    budgetKey: 'mainLoop.maxSyncTaskMs',
    budgetLimit: PERF_BUDGET.mainLoop.maxSyncTaskMs,
    note: '空闲窗口内事件循环延迟最大值，作为“单次同步长任务 ≤50ms”的代理指标（含 V8 GC 与操作系统调度抖动，基线变异大，只做绝对上限 50ms 判定，不做相对门禁）。',
  });
  metrics['idle.rssMB'] = makeMetric({
    unit: 'MB',
    samples: pick('rssMB'),
    scenario: 'idle',
    gate: 'relative',
    note: `Node 进程加载 agent.js/ai.js 后空闲时的 RSS 绝对值（本进程另含采集脚本自身开销）。`,
  });
  metrics['idle.heapUsedMB'] = makeMetric({
    unit: 'MB',
    samples: pick('heapUsedMB'),
    scenario: 'idle',
    gate: 'diagnostic',
    note: 'heapUsed 受 GC 时机影响，基线变异 >15%，仅作诊断记录，不做相对门禁。',
  });
  metrics['idle.cpuPercent'] = makeMetric({
    unit: '%',
    samples: pick('cpuPercent'),
    scenario: 'idle',
    gate: 'absolute-only',
    budgetKey: 'idle.cpuPercent',
    budgetLimit: PERF_BUDGET.idle.cpuPercent,
    note: `空闲 ${idleMs}ms 窗口内 process.cpuUsage() 增量 / 墙钟时间（单核百分比）。预算为 ≈0；Windows 上 CPU 时间以约 15.6ms 为 tick 粒度计量，${idleMs}ms 窗口内 1 个 tick ≈ ${round(100 * 15.625 / idleMs, 2)}%，因此低负载样本呈 0 / 1.95% / 3.8% 离散取值；P4 门禁按 docs/agent-performance.md 定义的绝对阈值判定（≤1 个 tick），不做相对门禁。`,
  });
  metrics['idle.cpuWallUserMs'] = makeMetric({
    unit: 'ms',
    samples: pick('cpuUserMs'),
    scenario: 'idle',
    gate: 'diagnostic',
    note: '空闲窗口内 user CPU 时间绝对值（诊断用）。',
  });
  metrics['idle.cpuWallSystemMs'] = makeMetric({
    unit: 'ms',
    samples: pick('cpuSystemMs'),
    scenario: 'idle',
    gate: 'diagnostic',
    note: '空闲窗口内 system CPU 时间绝对值（诊断用）。',
  });

  const notCollected = NODE_NOT_COLLECTED.map(item => ({ ...item }));
  for (const target of MODULE_TARGETS) {
    if (!targets.some(item => item.key === target.key)) {
      notCollected.push({
        metric: `startup.${target.key}ModuleColdLoadMs`,
        scenario: 'startup',
        reason: `未找到 ${target.label}，无法采集。`,
      });
    }
  }

  return {
    metrics,
    notCollected,
    meta: {
      runs,
      warmupRuns,
      idleMs,
      moduleSubSamples: subSamples,
      moduleLoadRssDeltaInParentMB: round((rssAfterModules - rssBeforeModules) / MB, 3),
      histogramSamplesPerWindow: idleSamples.map(item => item.histogramSamples),
    },
  };
}

const ELECTRON_METRIC_DEFS = {
  'electron.startupToReadyMs': { unit: 'ms', scenario: 'startup', gate: 'relative', note: 'Electron 主进程从进程启动到 app ready 的耗时（process.uptime()，含二进制与 harness 脚本加载；不是完整应用 index.js 启动）。' },
  'electron.pageLoadFcpMs': { unit: 'ms', scenario: 'idle', gate: 'absolute-only', budgetKey: 'pageLoad.fcpLcpDeltaMs', budgetLimit: 20, note: '离屏隐藏窗口（offscreen:true，不弹窗）先预热导航一次、再重新导航加载本地空白测试页测得的 FCP（performance paint entry）。代表渲染进程已就绪时的页面加载 paint 基线（渲染进程冷启动的首次 FCP 约 300ms+，视为进程启动开销未计入）。数值约 12ms，1 个 Windows 计时器 tick（4ms 差异）即超 15% 相对变异，故 P4 只按绝对增量 ≤20ms 判定。' },
  'electron.pageLoadLcpMs': { unit: 'ms', scenario: 'idle', gate: 'absolute-only', budgetKey: 'pageLoad.fcpLcpDeltaMs', budgetLimit: 20, note: '同一预热后导航的 LCP（PerformanceObserver largest-contentful-paint，加载后 400ms 读取，未触发交互）。同样只做绝对增量判定。' },
  'electron.idle.totalRssMB': { unit: 'MB', scenario: 'idle', gate: 'relative', note: 'app.getAppMetrics() 汇总所有进程 workingSetSize（1 个隐藏窗口，空闲）。' },
  'electron.idle.mainRssMB': { unit: 'MB', scenario: 'idle', gate: 'relative' },
  'electron.idle.cpuPercent': { unit: '%', scenario: 'idle', gate: 'absolute-only', budgetKey: 'idle.cpuPercent', budgetLimit: 0, note: '空闲 800ms 窗口内 app.getAppMetrics() 汇总各进程 percentCPUUsage（相对上一次 getAppMetrics 调用）。预算 ≈0；P4 门禁按 docs/agent-performance.md 的绝对阈值判定，不做相对门禁。' },
  'electron.idle.eventLoopDelayP95Ms': { unit: 'ms', scenario: 'idle', gate: 'relative+absolute', budgetKey: 'mainLoop.eventLoopDelayP95Ms', budgetLimit: 20, note: 'Electron 主进程空闲 800ms 窗口事件循环延迟 p95。同 Node 侧，Windows 15.625ms 计时器粒度导致完全空闲也约 15–16ms 量化底噪，实际阻塞增量为超出底噪的部分。' },
  'electron.tabs16.totalRssMB': { unit: 'MB', scenario: '16-tabs', gate: 'relative', note: '16 个隐藏窗口（同一本地空白页）全部加载完成并静置 600ms 后，app.getAppMetrics() 汇总 RSS。' },
  'electron.tabs16.rssDeltaMB': { unit: 'MB', scenario: '16-tabs', gate: 'relative', note: '16 标签 RSS 相对 1 窗口空闲 RSS 的增量（≈15 个新增渲染进程的开销）。' },
  'electron.longPage.eventLoopDelayP95Ms': { unit: 'ms', scenario: 'long-page', gate: 'relative+absolute', budgetKey: 'mainLoop.eventLoopDelayP95Ms', budgetLimit: 20, note: '主进程在加载 4000 节点长页面并执行滚动脚本期间的事件循环延迟 p95（含 Windows 15.625ms 计时器量化底噪，见 idle 指标说明）。' },
  'electron.longPage.loadMs': { unit: 'ms', scenario: 'long-page', gate: 'diagnostic', note: '长页面 loadURL 到 did-finish-load 的耗时（基线参考，共享机器下变异 >15%，不做门禁）。' },
};

function findElectronBinary() {
  try {
    const binary = require(path.join(ROOT, 'node_modules/electron'));
    if (typeof binary === 'string' && fs.existsSync(binary)) return binary;
  } catch {}
  const dist = path.join(ROOT, 'node_modules/electron/dist');
  for (const name of ['electron.exe', 'electron']) {
    const candidate = path.join(dist, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 尝试采集 Electron 级指标（启动到 ready、空闲 RSS/CPU、页面加载 FCP/LCP、16 标签内存、长页面主进程事件循环延迟）。
 * 每个样本由 tests/perf/electron-harness.cjs 在独立 Electron 进程中采集（单次启动 60s 硬超时并 app.exit）。
 * 环境不可运行/超时/失败时返回 { collected: false, reason }，绝不伪造数值。
 * @param {{ runs?: number, warmupRuns?: number, timeoutMs?: number, logger?: (msg: string) => void }} options
 */
async function collectElectronMetrics(options = {}) {
  const runs = Number.isInteger(options.runs) && options.runs > 0 ? options.runs : RUNS;
  const warmupRuns = Number.isInteger(options.warmupRuns) && options.warmupRuns >= 0 ? options.warmupRuns : 1;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 75_000;
  const log = typeof options.logger === 'function' ? options.logger : () => {};
  const binary = findElectronBinary();
  if (!binary) return { collected: false, reason: '未找到 Electron 可执行文件（node_modules/electron 未安装或 dist 缺失）', metrics: {}, notCollected: [] };
  if (!fs.existsSync(HARNESS)) return { collected: false, reason: `缺少探针脚本 ${path.relative(ROOT, HARNESS)}`, metrics: {}, notCollected: [] };

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const launch = index => {
    const outFile = path.join(os.tmpdir(), `petrel-perf-electron-${process.pid}-${Date.now()}-${index}.json`);
    const started = Date.now();
    const result = spawnSync(binary, [HARNESS, '--out', outFile], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: timeoutMs,
      env,
      windowsHide: true,
    });
    const durationMs = Date.now() - started;
    let payload = null;
    let parseError = null;
    try {
      if (fs.existsSync(outFile)) payload = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    } catch (error) {
      parseError = error.message;
    } finally {
      try { fs.rmSync(outFile, { force: true }); } catch {}
    }
    if (result.error) {
      return { ok: false, durationMs, reason: `启动 Electron 失败：${result.error.message}` };
    }
    if (result.status !== 0 || !payload || payload.ok !== true) {
      const detail = payload?.error || (result.stderr || '').trim().split(/\r?\n/).slice(-3).join(' | ') || (result.stdout || '').trim().slice(-300) || parseError || '无输出';
      return { ok: false, durationMs, reason: `Electron 探针退出码 ${result.status ?? result.signal}：${String(detail).slice(0, 600)}`, payload };
    }
    return { ok: true, durationMs, payload };
  };

  log(`[electron] 预热 ${warmupRuns} 次 + 采集 ${runs} 次，每次独立 Electron 进程（单次超时 ${timeoutMs}ms）`);
  const warmups = [];
  for (let index = 0; index < warmupRuns; index++) {
    const warm = launch('warm-' + index);
    warmups.push({ ok: warm.ok, durationMs: warm.durationMs, reason: warm.reason || null });
    if (!warm.ok) log(`[electron] 预热失败（${warm.durationMs}ms）：${warm.reason}`);
  }

  const samplesByMetric = {};
  const payloads = [];
  const launchDurations = [];
  const failures = [];
  for (let run = 0; run < runs; run++) {
    const attempt = launch('run-' + run);
    launchDurations.push(attempt.durationMs);
    if (!attempt.ok) {
      failures.push(attempt.reason);
      log(`[electron] 第 ${run + 1}/${runs} 次失败（${attempt.durationMs}ms）：${attempt.reason}`);
      continue;
    }
    payloads.push(attempt.payload);
    for (const [name, entry] of Object.entries(attempt.payload.metrics || {})) {
      if (!samplesByMetric[name]) samplesByMetric[name] = [];
      samplesByMetric[name].push(entry.value);
    }
    log(`[electron] 第 ${run + 1}/${runs} 次完成（${attempt.durationMs}ms）`);
  }

  if (failures.length) {
    return {
      collected: false,
      reason: `Electron 采集 ${runs} 次中失败 ${failures.length} 次：${failures[0]}`,
      metrics: {},
      notCollected: [],
      meta: { runs, warmupRuns, launchDurationsMs: launchDurations, warmups },
    };
  }

  const metrics = {};
  const partialFailures = [];
  for (const [name, samples] of Object.entries(samplesByMetric)) {
    const def = ELECTRON_METRIC_DEFS[name] || { unit: 'ms', scenario: 'idle' };
    if (samples.length !== runs) {
      partialFailures.push({
        metric: name,
        scenario: def.scenario,
        reason: `${runs} 次 Electron 采集运行中只有 ${samples.length} 次返回该指标的有效值（样本：${samples.join(', ')}），不写入基线。`,
      });
      continue;
    }
    metrics[name] = makeMetric({
      unit: def.unit,
      samples,
      scenario: def.scenario,
      gate: def.gate || 'relative',
      budgetKey: def.budgetKey || null,
      budgetLimit: def.budgetLimit ?? null,
      note: def.note || '',
    });
  }

  const payloadMeta = payloads[0] || {};
  const notCollected = [
    ...(payloadMeta.notCollected || []).map(item => ({ ...item, scenario: item.scenario || 'single-task' })),
    ...partialFailures,
  ];
  return {
    collected: true,
    metrics,
    notCollected,
    meta: {
      runs,
      warmupRuns,
      launchDurationsMs: launchDurations,
      warmups,
      harnessDurationMs: payloads.map(item => item.durationMs ?? null),
      electron: payloadMeta.environment || null,
    },
  };
}

function sortObjectKeys(object) {
  return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]));
}

/**
 * 组合最终 baseline 结构。nodeResult 与 electronResult 分别是 collectNodeMetrics / collectElectronMetrics 的返回值。
 */
function buildBaseline({ nodeResult, electronResult = null, environment = environmentInfo(), capturedAt = new Date().toISOString(), command = '' }) {
  const metrics = { ...nodeResult.metrics };
  if (electronResult?.collected) Object.assign(metrics, electronResult.metrics);

  const notCollected = [...nodeResult.notCollected];
  if (electronResult && !electronResult.collected) {
    notCollected.push({
      metric: 'electron.*',
      scenario: 'idle',
      reason: 'Electron 级指标未采集：' + (electronResult.reason || '未知原因'),
    });
  }
  if (electronResult?.collected) {
    for (const item of electronResult.notCollected || []) notCollected.push(item);
  } else if (!electronResult) {
    notCollected.push({
      metric: 'electron.*',
      scenario: 'idle',
      reason: '本次运行未指定 --electron，未尝试采集 Electron 级指标（startup-to-ready、空闲 RSS/CPU、页面加载 FCP/LCP、16 标签内存、长页面主进程事件循环延迟）。',
    });
  }
  for (const item of notCollected) {
    if (item.budgetKey && PERF_BUDGET) {
      const [group, key] = String(item.budgetKey).split('.');
      const value = PERF_BUDGET[group]?.[key];
      if (Number.isFinite(value)) item.budgetLimit = value;
    }
  }

  const environmentWithRuntime = { ...environment };
  if (electronResult?.collected && electronResult.meta?.electron) {
    environmentWithRuntime.electronRuntime = electronResult.meta.electron;
  }
  const electronSection = electronResult
    ? {
        collected: Boolean(electronResult.collected),
        reason: electronResult.collected ? null : (electronResult.reason || null),
        runs: electronResult.collected ? electronResult.meta.runs : 0,
        warmupRuns: electronResult.meta?.warmupRuns ?? null,
        launchDurationsMs: electronResult.meta?.launchDurationsMs || [],
        harnessDurationMs: electronResult.meta?.harnessDurationMs || [],
        electron: electronResult.meta?.electron || null,
      }
    : { collected: false, reason: '未尝试（未指定 --electron）' };

  const maxVariance = PERF_BUDGET.measurement.baselineMaxVariance;
  const highVariance = Object.entries(metrics)
    .filter(([, metric]) => metric.variance !== null && metric.variance > maxVariance)
    .map(([name, metric]) => `${name}=${(metric.variance * 100).toFixed(1)}%`);
  const undefinedVariance = Object.entries(metrics)
    .filter(([, metric]) => metric.variance === null)
    .map(([name, metric]) => `${name}（样本 ${metric.samples.join(' / ')}）`);

  return {
    schemaVersion: SCHEMA_VERSION,
    capturedAt,
    command,
    environment: environmentWithRuntime,
    runs: nodeResult.meta.runs,
    warmupRuns: nodeResult.meta.warmupRuns,
    measurement: {
      idleWindowMs: nodeResult.meta.idleMs,
      moduleLoadSubSamplesPerRun: nodeResult.meta.moduleSubSamples,
      electronWarmupLaunches: electronResult?.collected ? electronResult.meta.warmupRuns : null,
      electronRuns: electronResult?.collected ? electronResult.meta.runs : 0,
    },
    scenarios: [...PERF_BUDGET.scenarios],
    metrics: sortObjectKeys(metrics),
    notCollected,
    electron: electronSection,
    notes: [
      '基线采集时间点：任何 Agent 行为改动（S3 之后）之前的改造前状态；本文件由 tests/perf/collect-baseline.cjs 自动生成，请勿手工编辑数值。',
      '容差（src/shared/agent-perf-budget.js measurement）：基线重复 3 次变异 ≤15%；P4 门禁相对基线劣化 >10% 或越过绝对上限即失败。',
      '空闲指标在 Node 进程采集：agent.js 与 ai.js 已加载但无任务运行；与 Electron 真实主进程存在绝对值差异，Electron 级数据见 electron.collected 为 true 时的 electron.* 指标。',
      'preprocess.buildRequestP95Ms 改造前基线与 read_page/run_page_script p95 未采集，原因见 notCollected；不得以推测值填入。',
      highVariance.length
        ? `变异超过 15% 的指标（噪声较大，P4 门禁对这些指标应放宽或用多次中位数）：${highVariance.join('、')}。`
        : '所有可计算变异的指标基线变异均 ≤15%。',
      undefinedVariance.length
        ? `中位数为 0 导致相对变异无定义的指标（如实记录，不视为稳定）：${undefinedVariance.join('、')}。`
        : null,
    ].filter(Boolean),
  };
}

/**
 * 写 baseline.json（原子写入：tmp + rename）。
 */
function writeBaseline(baseline, filePath = DEFAULT_OUT) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
  return filePath;
}

function parseCli(argv) {
  const options = { json: false, electron: false, out: DEFAULT_OUT, runs: null, idleMs: null, moduleSubSamples: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--electron') options.electron = true;
    else if (arg === '--out') options.out = path.resolve(argv[++index] || DEFAULT_OUT);
    else if (arg === '--runs') options.runs = Number(argv[++index]);
    else if (arg === '--idle-ms') options.idleMs = Number(argv[++index]);
    else if (arg === '--module-subsamples') options.moduleSubSamples = Number(argv[++index]);
    else throw new Error('未知参数：' + arg);
  }
  if (options.runs !== null && (!Number.isInteger(options.runs) || options.runs <= 0)) throw new Error('--runs 需为正整数');
  if (options.idleMs !== null && (!Number.isFinite(options.idleMs) || options.idleMs <= 0)) throw new Error('--idle-ms 需为正数');
  if (options.moduleSubSamples !== null && (!Number.isInteger(options.moduleSubSamples) || options.moduleSubSamples <= 0)) throw new Error('--module-subsamples 需为正整数');
  return options;
}

async function main(argv = process.argv.slice(2)) {
  const options = parseCli(argv);
  // --json 时 stdout 只输出 JSON，过程日志写 stderr。
  const logger = options.json ? message => process.stderr.write(message + '\n') : message => console.log(message);
  const started = Date.now();

  const nodeResult = await collectNodeMetrics({
    runs: options.runs ?? undefined,
    idleMs: options.idleMs ?? undefined,
    moduleSubSamples: options.moduleSubSamples ?? undefined,
    logger,
  });

  let electronResult = null;
  if (options.electron) {
    electronResult = await collectElectronMetrics({
      runs: options.runs ?? undefined,
      logger,
    });
  }

  const command = ['node', 'tests/perf/collect-baseline.cjs', ...argv].join(' ');
  const baseline = buildBaseline({ nodeResult, electronResult, command });
  baseline.durationMs = Date.now() - started;

  if (options.json) {
    process.stdout.write(JSON.stringify(baseline, null, 2) + '\n');
  } else {
    const file = writeBaseline(baseline, options.out);
    logger(`[perf] 已写入 ${path.relative(ROOT, file)}（${Object.keys(baseline.metrics).length} 项指标，耗时 ${baseline.durationMs}ms）`);
    if (electronResult && !electronResult.collected) logger(`[perf] Electron 级指标未采集：${electronResult.reason}`);
    const high = Object.entries(baseline.metrics).filter(([, metric]) => metric.variance > PERF_BUDGET.measurement.baselineMaxVariance);
    for (const [name, metric] of high) logger(`[perf] 注意：${name} 变异 ${(metric.variance * 100).toFixed(1)}%（>15%），样本 ${metric.samples.join(', ')}`);
  }
  return baseline;
}

if (require.main === module) {
  main().catch(error => {
    console.error('[perf] 采集失败：', error?.stack || error);
    process.exitCode = 1;
  });
}

module.exports = {
  collectNodeMetrics,
  collectElectronMetrics,
  buildBaseline,
  writeBaseline,
  environmentInfo,
  median,
  varianceOf,
  makeMetric,
  MODULE_TARGETS,
  ELECTRON_METRIC_DEFS,
  DEFAULT_OUT,
  HARNESS,
};
