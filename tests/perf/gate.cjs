'use strict';

// P4 性能门禁（tests/perf/gate.cjs）：对 2.6 性能预算做回归门禁断言。
//
// 用法：
//   node tests/perf/gate.cjs                        Node 侧现测 + 对 P1 基线判定（默认 < 20s，不含 Electron）
//   node tests/perf/gate.cjs --json                 stdout 只输出机器可读 JSON（过程日志走 stderr）
//   node tests/perf/gate.cjs --electron             追加 Electron 级采集（约 40s，需桌面会话）
//   node tests/perf/gate.cjs --electron --allow-missing-electron
//                                                   无桌面会话/Electron 采集失败时 Electron 指标标 skip，不算失败
//   node tests/perf/gate.cjs --current <file.json>  不现采，直接用给定当前值判定（文件可为 baseline 形状或扁平 {metric:value}）
//   node tests/perf/gate.cjs --baseline <file.json> 指定基线（默认 tests/perf/baseline.json）
//   node tests/perf/gate.cjs --out <file.json>      指定门禁报告写出路径（默认 tests/perf/last-gate.json）
//   node tests/perf/gate.cjs --self-test-degrade    运行“人为退化”自测（等价 node tests/perf/gate-selftest.cjs）
//
// 判定规则（严格沿用 tests/perf/baseline.json 的 gate 字段与 docs/agent-performance.md §7）：
//   relative            current > baseline × (1 + max(10%, 基线自身变异)) 即失败
//   relative+absolute   同时满足相对门禁与绝对上限（budget.limit 或 ABSOLUTE_THRESHOLDS）
//   absolute-only       只判绝对阈值（idle.cpuPercent ≤ 2%、electron.idle.cpuPercent ≤ 1%、pageLoad FCP/LCP ≤ 20ms 等）
//   diagnostic          仅报告，不参与失败判定（状态 skip）
//   P4 自有指标（不在 baseline.json 中，如 idle.agentTimers / preprocess.planBudgetTrimP95Ms /
//   pageScript.snapshotScriptP95Ms）按 PERF_BUDGET 绝对上限判定。
//   噪声处理：基线变异 variance > 10% 时，相对容差抬升到基线自身变异（上限 50%），避免 10% 门禁被基线噪声误伤。
//
// 退出码：0 = pass；1 = fail；2 = error（脚本/采集/参数异常，或缺少基线文件）。
// 报告同时写入 tests/perf/last-gate.json（已加入 .gitignore，属本地输出，不提交）。
//
// 零新依赖；不修改任何生产代码或基线数值。
// 也可作为模块复用：evaluateGate / collectCurrentNodeMetrics / runGate / runDegradeSelfTest / P4_METRIC_DEFS。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const ROOT = path.resolve(__dirname, '..', '..');
const { PERF_BUDGET } = require(path.join(ROOT, 'src/shared/agent-perf-budget.js'));
const {
  median,
  environmentInfo,
  collectElectronMetrics,
} = require('./collect-baseline.cjs');

const DEFAULT_BASELINE = path.join(__dirname, 'baseline.json');
const DEFAULT_OUT = path.join(__dirname, 'last-gate.json');
const SCHEMA_VERSION = 1;
const MB = 1024 * 1024;

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(values, p) {
  const list = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!list.length) return null;
  const index = Math.min(list.length - 1, Math.max(0, Math.ceil(p * list.length) - 1));
  return list[index];
}

function nowIso() {
  return new Date().toISOString();
}

function readJsonFile(filePath, label) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`无法读取${label} ${filePath}：${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} ${filePath} 不是合法 JSON：${error.message}`);
  }
}

// ---------------------------------------------------------------------------
// P4 自有指标定义（不在 tests/perf/baseline.json 中；预算上限取自 PERF_BUDGET）
// ---------------------------------------------------------------------------

const P4_METRIC_DEFS = Object.freeze({
  'idle.agentTimers': Object.freeze({
    unit: '个',
    limit: PERF_BUDGET.idle.timerCount,
    budgetKey: 'idle.timerCount',
    note: '空闲时 Agent 相关定时器数必须为 0（agentEvents 无订阅者不分配缓冲、不创建定时器）',
  }),
  'idle.agentListeners': Object.freeze({
    unit: '个',
    limit: PERF_BUDGET.idle.listenerCount,
    budgetKey: 'idle.listenerCount',
    note: '空闲时 Agent 相关残留监听必须为 0（agentEvents.subscriberCount() === 0）',
  }),
  'preprocess.planBudgetTrimP95Ms': Object.freeze({
    unit: 'ms',
    limit: PERF_BUDGET.preprocess.buildRequestP95Ms,
    budgetKey: 'preprocess.buildRequestP95Ms',
    note: '代理指标：buildRequest 在 agent.js 内部未导出且不允许为测试暴露钩子，用 planBudget + selectTools + trimToBudget 的预处理 p95 作同口径代理（不含脱敏与序列化）',
  }),
  'pageScript.snapshotScriptP95Ms': Object.freeze({
    unit: 'ms',
    limit: PERF_BUDGET.pageScript.p95Ms,
    budgetKey: 'pageScript.p95Ms',
    note: '注入脚本 snapshotScript 在 Node 合成 DOM 夹具（120 个可见 + 10 个隐藏可交互元素、1600 节点、8000 字正文）中执行的宿主侧 p95；不含 Chromium 布局/渲染开销',
  }),
});

// 绝对阈值：docs/agent-performance.md §7 明确的工程口径（优先于 baseline.metrics[name].budget.limit）。
const ABSOLUTE_THRESHOLDS = Object.freeze({
  'idle.cpuPercent': Object.freeze({ limit: 2, unit: '%', note: 'Node 800ms 窗口约 1 个 tick（1.95%）的工程口径 ≈0（docs §7）' }),
  'electron.idle.cpuPercent': Object.freeze({ limit: 1, unit: '%', note: 'Electron 3 进程合计 800ms 窗口 ≈0（docs §7）' }),
  'electron.pageLoadFcpMs': Object.freeze({ limit: PERF_BUDGET.pageLoad.fcpLcpDeltaMs, unit: 'ms', note: '改造前无 AI 注入，当前按绝对 FCP ≤20ms 判定；AI 注入接入后应改为“有/无注入增量 ≤20ms”' }),
  'electron.pageLoadLcpMs': Object.freeze({ limit: PERF_BUDGET.pageLoad.fcpLcpDeltaMs, unit: 'ms', note: '改造前无 AI 注入，当前按绝对 LCP ≤20ms 判定；AI 注入接入后应改为“有/无注入增量 ≤20ms”' }),
  // 启动加载增量预算 ≤30ms（docs §5.2：P3 后模块懒加载，门禁主要断言启动增量 ≤30ms，相对基线仅作参考）。
  'startup.agentModuleColdLoadMs': Object.freeze({ limit: PERF_BUDGET.startup.loadDeltaMs, unit: 'ms', note: '启动加载增量预算 ≤30ms（P3 后按懒加载增量判定；当前以模块冷加载耗时作代理）' }),
  'startup.aiModuleColdLoadMs': Object.freeze({ limit: PERF_BUDGET.startup.loadDeltaMs, unit: 'ms', note: '启动加载增量预算 ≤30ms（P3 后按懒加载增量判定；当前以模块冷加载耗时作代理）' }),
});

// ---------------------------------------------------------------------------
// Node 侧现测：模块冷加载（全新子进程，与 P1 同口径）
// ---------------------------------------------------------------------------

const MODULE_TARGETS = Object.freeze([
  { key: 'agent', label: 'src/main/agent.js', file: path.join(ROOT, 'src/main/agent.js') },
  { key: 'ai', label: 'src/main/ai.js', file: path.join(ROOT, 'src/main/ai.js') },
]);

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

function measureColdLoadOnce(file) {
  const result = spawnSync(process.execPath, ['-e', COLD_LOAD_CHILD, file], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`子进程加载 ${path.relative(ROOT, file)} 失败（exit ${result.status}）：${(result.stderr || '').trim().slice(0, 400)}`);
  }
  const parsed = JSON.parse(result.stdout);
  if (!Number.isFinite(parsed.ms)) throw new Error('冷加载子进程未返回有效耗时');
  return parsed;
}

function measureModuleColdLoad(file, subSamples = 5) {
  const runs = [];
  for (let i = 0; i < subSamples; i += 1) runs.push(measureColdLoadOnce(file));
  return {
    ms: median(runs.map(item => item.ms)),
    rssDeltaMB: median(runs.map(item => item.rssDeltaMB)),
    subSamples: runs.length,
    runs,
  };
}

// ---------------------------------------------------------------------------
// Node 侧现测：空闲子进程（加载 agent/ai 后无任务）：事件循环延迟 / RSS / CPU / 空闲定时器与监听
// ---------------------------------------------------------------------------

const IDLE_CHILD = `
const path = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const root = process.argv[1];
const idleMs = Number(process.argv[2]) || 800;
const windows = Number(process.argv[3]) || 3;
const warmupMs = Number(process.argv[4]) || 300;

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function countTimers() {
  const info = typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo() : [];
  let count = 0;
  for (const name of info) if (name === 'Timeout' || name === 'Interval') count += 1;
  return count;
}

async function main() {
  const events = require(path.join(root, 'src/main/context/events.js'));
  require(path.join(root, 'src/main/agent.js'));
  require(path.join(root, 'src/main/ai.js'));
  // 让模块加载后的同步/微任务/惰性初始收尾，不计入空闲窗口。
  await sleep(warmupMs);
  const out = { windows: [], agent: {}, meta: { idleMs, windows, warmupMs } };
  for (let w = 0; w < windows; w += 1) {
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    const cpuStart = process.cpuUsage();
    const wallStart = process.hrtime.bigint();
    histogram.enable();
    await sleep(idleMs);
    histogram.disable();
    const wallUs = Number(process.hrtime.bigint() - wallStart) / 1000;
    const cpu = process.cpuUsage(cpuStart);
    const mem = process.memoryUsage();
    const hasSamples = histogram.count > 0;
    out.windows.push({
      histogramSamples: histogram.count,
      eventLoopDelayP50Ms: hasSamples ? histogram.percentile(50) / 1e6 : null,
      eventLoopDelayP95Ms: hasSamples ? histogram.percentile(95) / 1e6 : null,
      eventLoopDelayMaxMs: hasSamples ? histogram.max / 1e6 : null,
      rssMB: mem.rss / 1048576,
      heapUsedMB: mem.heapUsed / 1048576,
      cpuPercent: wallUs > 0 ? ((cpu.user + cpu.system) / wallUs) * 100 : 0,
      cpuUserMs: cpu.user / 1000,
      cpuSystemMs: cpu.system / 1000,
    });
  }
  // 空闲窗口结束、最后一个窗口定时器已返回时统计 Agent 相关定时器/监听。
  await new Promise(resolve => setImmediate(resolve));
  const bus = events.agentEvents.stats();
  out.agent = {
    timerCount: countTimers(),
    listenerCount: bus.subscribers,
    busTimerActive: bus.timerActive,
    busActive: bus.active,
    busBuffered: bus.buffered,
    activeResources: process.getActiveResourcesInfo(),
  };
  process.stdout.write(JSON.stringify(out));
}

main().catch(error => {
  process.stderr.write(String((error && error.stack) || error));
  process.exit(1);
});
`;

function runIdleChild({ idleMs = 800, windows = 3, warmupMs = 300, timeoutMs = 30_000 } = {}) {
  const result = spawnSync(
    process.execPath,
    ['-e', IDLE_CHILD, ROOT, String(idleMs), String(windows), String(warmupMs)],
    { cwd: ROOT, encoding: 'utf8', timeout: timeoutMs, env: { ...process.env, NODE_OPTIONS: '' } }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`空闲子进程失败（exit ${result.status}）：${(result.stderr || '').trim().slice(-500)}`);
  }
  const parsed = JSON.parse(result.stdout);
  if (!parsed || !Array.isArray(parsed.windows) || !parsed.windows.length) throw new Error('空闲子进程未返回窗口数据');
  return parsed;
}

// ---------------------------------------------------------------------------
// Node 侧现测：预处理代理（planBudget + selectTools + trimToBudget）
// ---------------------------------------------------------------------------

function buildPreprocessFixture() {
  const { TOOL_META, TOOL_NAMES } = require(path.join(ROOT, 'src/shared/agent-tool-meta.js'));
  const available = [...TOOL_NAMES, 'get_tool_output'];
  const toolByName = new Map();
  for (const name of available) {
    const meta = TOOL_META[name] || {};
    const properties = {};
    for (let i = 0; i < 4; i += 1) {
      properties['arg' + i] = { type: 'string', description: '参数说明：用于指定操作目标的字段。'.repeat(2) };
    }
    toolByName.set(name, {
      name,
      description: `${meta.group || 'browser'} 工具 ${name}：在浏览器中执行操作并返回结构化结果。` + '详细说明与安全约束。'.repeat(5),
      parameters: { type: 'object', properties, required: ['arg0'] },
    });
  }

  // 系统提示：核心（不可截断）+ 动态上下文尾巴（可截断）。
  const systemCore = '你是海燕浏览器的智能助手，遵守安全闸门、脱敏与 Token 预算硬规则。'.repeat(40);
  const system = systemCore + '\n[动态上下文]\n' + '当前页面摘要、最近事件与标签页计数。'.repeat(400);

  // 消息：会话摘要 + 12 轮工具调用历史（大段工具结果，小上下文窗口下会触发：工具结果折叠、
  // 整轮历史移除、系统尾巴截断、消息截断 —— 覆盖预处理的最坏路径）。
  const messages = [{ role: 'summary', content: '会话摘要：'.repeat(300) }];
  for (let round = 1; round <= 12; round += 1) {
    messages.push({ role: 'user', content: `第 ${round} 轮：请读取页面、定位登录表单并填写提交。` + '补充约束说明。'.repeat(6) });
    messages.push({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call-' + round, name: 'read_page', arguments: { limit: 4000, ref: 's' + round } }],
    });
    messages.push({
      role: 'tool',
      toolCallId: 'call-' + round,
      name: 'read_page',
      content: '页面正文内容与表单结构。'.repeat(300),
    });
    messages.push({ role: 'assistant', content: `这是第 ${round} 轮的回答。` + '分析要点。'.repeat(40) });
  }

  return {
    systemCore,
    system,
    messages,
    text: '帮我在页面点击登录按钮，填写用户名与密码后提交，并读取结果。',
    available,
    recentTools: ['read_page'],
    toolByName,
    contextWindow: 16000,
  };
}

function measurePreprocessProxy({ warmup = 3, samples = 50 } = {}) {
  const { planBudget, trimToBudget } = require(path.join(ROOT, 'src/main/agent-budget.js'));
  const { selectTools } = require(path.join(ROOT, 'src/main/agent-tool-router.js'));
  const fixture = buildPreprocessFixture();

  const runOnce = () => {
    const plan = planBudget({ kind: 'task', contextWindow: fixture.contextWindow });
    const routed = selectTools({
      text: fixture.text,
      available: fixture.available,
      recentTools: fixture.recentTools,
      maxTools: plan.toolRouting.maxTools,
    });
    const selectedTools = routed.tools.map(name => fixture.toolByName.get(name) || { name });
    const trimmed = trimToBudget(
      { system: fixture.system, tools: selectedTools, messages: fixture.messages },
      plan,
      { systemCore: fixture.systemCore }
    );
    return { trimmed, routed };
  };

  for (let i = 0; i < warmup; i += 1) runOnce();

  // 夹具自检：必须真正走到裁剪路径且输出非空，避免测到错误分支。
  const probe = runOnce();
  if (!probe.trimmed || !probe.trimmed.request || !Array.isArray(probe.trimmed.request.messages) || !probe.trimmed.request.messages.length) {
    throw new Error('preprocess 夹具自检失败：trimToBudget 未返回有效请求');
  }
  if (!(probe.trimmed.estimate.total > 0)) throw new Error('preprocess 夹具自检失败：estimate.total 应为正数');

  const durations = [];
  for (let i = 0; i < samples; i += 1) {
    const t0 = performance.now();
    runOnce();
    durations.push(performance.now() - t0);
  }
  return {
    p50Ms: round(percentile(durations, 0.5), 3),
    p95Ms: round(percentile(durations, 0.95), 3),
    maxMs: round(Math.max(...durations), 3),
    samples: durations.length,
    warmup,
    fixture: {
      contextWindow: fixture.contextWindow,
      systemChars: fixture.system.length,
      systemCoreChars: fixture.systemCore.length,
      messages: fixture.messages.length,
      availableTools: fixture.available.length,
      routedTools: probe.routed.tools.length,
      totalTokens: probe.trimmed.estimate.total,
      withinBudget: probe.trimmed.withinBudget,
      trimmed: {
        removedTurns: probe.trimmed.trimmed.removedTurns,
        foldedToolResults: probe.trimmed.trimmed.foldedToolResults,
        truncatedSystem: probe.trimmed.trimmed.truncatedSystem,
        truncatedMessages: probe.trimmed.trimmed.truncatedMessages,
        droppedTools: Array.isArray(probe.trimmed.trimmed.droppedTools) ? probe.trimmed.trimmed.droppedTools.length : null,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Node 侧现测：注入脚本 snapshotScript（合成 DOM 夹具，不依赖 Chromium）
// ---------------------------------------------------------------------------

function createDomFixture(options = {}) {
  const interactiveCount = Number.isInteger(options.interactiveCount) ? options.interactiveCount : 120;
  const hiddenCount = Number.isInteger(options.hiddenCount) ? options.hiddenCount : 10;
  const totalNodes = Number.isInteger(options.totalNodes) ? options.totalNodes : 1600;
  const bodyTextChars = Number.isInteger(options.bodyTextChars) ? options.bodyTextChars : 8000;

  function makeElement(tag, attrs = {}, extra = {}) {
    const map = new Map(Object.entries(attrs));
    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      __text: extra.text || '',
      __visible: extra.visible !== false,
      __style: extra.style || null,
      value: extra.value,
      checked: Boolean(extra.checked),
      disabled: Boolean(extra.disabled),
      type: extra.type || attrs.type || '',
      isContentEditable: Boolean(extra.contentEditable),
      form: extra.form || null,
      closest(selector) {
        if (selector === 'form') return extra.form || null;
        return null;
      },
      getAttribute(name) {
        return map.has(name) ? map.get(name) : null;
      },
      setAttribute(name, value) {
        map.set(name, String(value));
      },
      removeAttribute(name) {
        map.delete(name);
      },
      getBoundingClientRect() {
        return el.__visible
          ? { width: 120, height: 24, top: 10, left: 10 }
          : { width: 0, height: 0, top: 0, left: 0 };
      },
    };
    Object.defineProperty(el, 'innerText', { get: () => el.__text, configurable: true });
    Object.defineProperty(el, 'textContent', { get: () => el.__text, configurable: true });
    if (String(tag).toLowerCase() === 'a' && attrs.href) el.href = attrs.href;
    return el;
  }

  const metas = [];
  for (let i = 0; i < 8; i += 1) {
    metas.push(makeElement('meta', {
      name: i === 0 ? 'description' : 'og:tag' + i,
      content: '页面描述：海燕浏览器性能门禁夹具。'.repeat(4),
    }));
  }
  const form = makeElement('form', { action: 'https://example.com/login', method: 'post' });

  const interactive = [];
  for (let i = 0; i < interactiveCount; i += 1) {
    const kind = i % 8;
    const inForm = i % 3 === 0 ? form : null;
    if (kind === 0) {
      interactive.push(makeElement('a', { href: 'https://example.com/item/' + i }, { text: '链接 ' + i }));
    } else if (kind === 1) {
      interactive.push(makeElement('button', { type: 'submit' }, { text: '提交表单 ' + i, form: inForm }));
    } else if (kind === 2) {
      interactive.push(makeElement('input', { type: 'text', name: 'field' + i, placeholder: '请输入内容' + i }, { value: 'value-' + i, form: inForm }));
    } else if (kind === 3) {
      interactive.push(makeElement('input', { type: 'password', name: 'password' + i }, { value: 'secret-' + i, form: inForm }));
    } else if (kind === 4) {
      interactive.push(makeElement('input', { type: 'checkbox', name: 'check' + i }, { checked: i % 2 === 0 }));
    } else if (kind === 5) {
      interactive.push(makeElement('textarea', { name: 'note' + i }, { value: '备注内容'.repeat(30), form: inForm }));
    } else if (kind === 6) {
      interactive.push(makeElement('select', { name: 'select' + i }, { value: '选项' + i, form: inForm }));
    } else {
      interactive.push(makeElement('div', { role: 'button', 'aria-label': '自定义按钮 ' + i }, { text: '操作' + i }));
    }
  }
  const hiddenInteractive = [];
  for (let i = 0; i < hiddenCount; i += 1) {
    hiddenInteractive.push(makeElement('button', { 'aria-label': 'hidden-' + i }, { text: '隐藏按钮 ' + i, visible: false }));
  }
  const allInteractive = interactive.concat(hiddenInteractive);

  const fillerNode = makeElement('div', { class: 'filler' }, { text: '' });
  const allNodes = new Array(totalNodes);
  for (let i = 0; i < totalNodes; i += 1) allNodes[i] = i < allInteractive.length ? allInteractive[i] : fillerNode;

  const documentElement = makeElement('html', { lang: 'zh-CN' });
  documentElement.clientHeight = 800;
  documentElement.scrollHeight = 4200;
  const bodyText = '页面正文内容，用于模拟真实页面的可读文本。'.repeat(Math.ceil(bodyTextChars / 22)).slice(0, bodyTextChars);
  const body = makeElement('body', {}, { text: bodyText });
  body.scrollHeight = 4200;

  const document = {
    documentElement,
    body,
    title: '登录 - 示例站点',
    readyState: 'complete',
    activeElement: interactive[1] || null,
    scrollingElement: documentElement,
    getElementsByTagName(tag) {
      if (tag === 'meta') return metas;
      if (tag === '*') return allNodes;
      return [];
    },
    querySelectorAll() {
      return allInteractive;
    },
  };

  const window = {
    performance: { now: () => Number(process.hrtime.bigint()) / 1e6 },
    location: { href: 'https://example.com/login' },
    document,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 240,
    pageXOffset: 0,
    pageYOffset: 240,
    getComputedStyle(el) {
      if (el && el.__style) return el.__style;
      return { visibility: 'visible', display: 'block', opacity: '1' };
    },
    // 同步执行 idle 回调（只测 collect() 的 DOM 遍历/序列化开销，不含空闲帧等待）。
    requestIdleCallback(callback) {
      callback({ didTimeout: false, timeRemaining: () => 50 });
      return 1;
    },
    setTimeout(fn) {
      fn();
      return 0;
    },
  };

  return { window, document, allInteractive, allNodes, metas };
}

async function runSnapshotScript(snapshotScript, args, dom) {
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.document;
  try {
    return await snapshotScript(args);
  } finally {
    if (hadWindow) globalThis.window = prevWindow;
    else delete globalThis.window;
    if (hadDocument) globalThis.document = prevDocument;
    else delete globalThis.document;
  }
}

async function measureSnapshotScript({ warmup = 3, samples = 50 } = {}) {
  const { snapshotScript } = require(path.join(ROOT, 'src/main/page-snapshot.js'));
  const dom = createDomFixture();
  const args = { maxElements: PERF_BUDGET.pageScript.maxElements, maxTextChars: 4000, idleTimeout: 120 };

  // 夹具自检：脚本必须正常采集到元素与文本（否则测到的是错误分支）。
  const probe = await runSnapshotScript(snapshotScript, args, dom);
  if (!probe || probe.error || !Array.isArray(probe.elements) || !probe.elements.length) {
    throw new Error('pageScript 夹具自检失败：snapshotScript 未返回有效元素：' + JSON.stringify(probe).slice(0, 200));
  }
  if (probe.elements.length > PERF_BUDGET.pageScript.maxElements) {
    throw new Error(`pageScript 夹具自检失败：元素数 ${probe.elements.length} 超过硬上限 ${PERF_BUDGET.pageScript.maxElements}`);
  }
  if (typeof probe.text !== 'string' || !probe.text.length) throw new Error('pageScript 夹具自检失败：未采集到页面文本');

  for (let i = 0; i < warmup; i += 1) await runSnapshotScript(snapshotScript, args, dom);

  const durations = [];
  for (let i = 0; i < samples; i += 1) {
    const t0 = performance.now();
    await runSnapshotScript(snapshotScript, args, dom);
    durations.push(performance.now() - t0);
  }
  return {
    p50Ms: round(percentile(durations, 0.5), 3),
    p95Ms: round(percentile(durations, 0.95), 3),
    maxMs: round(Math.max(...durations), 3),
    samples: durations.length,
    warmup,
    fixture: {
      interactive: dom.allInteractive.length,
      totalNodes: dom.allNodes.length,
      collectedElements: probe.elements.length,
      collectedTextChars: probe.text.length,
      forms: Array.isArray(probe.forms) ? probe.forms.length : 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Node 侧现测汇总
// ---------------------------------------------------------------------------

/**
 * 采集当前构建的 Node 侧指标（不依赖 Electron）。
 * @param {{ logger?: (msg: string) => void, idleWindows?: number, idleMs?: number, coldSubSamples?: number, preprocessSamples?: number, snapshotSamples?: number }} [options]
 * @returns {Promise<{ metrics: Record<string, number>, detail: object }>}
 */
async function collectCurrentNodeMetrics(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const log = typeof opts.logger === 'function' ? opts.logger : () => {};
  const metrics = {};
  const detail = {};

  // 1) 模块冷加载（每个模块 5 个独立子进程取中位数，与 P1 collect-baseline 同口径）
  const coldSubSamples = Number.isInteger(opts.coldSubSamples) && opts.coldSubSamples > 0 ? opts.coldSubSamples : 5;
  for (const target of MODULE_TARGETS) {
    if (!fs.existsSync(target.file)) throw new Error(`缺少模块 ${target.label}`);
    const sample = measureModuleColdLoad(target.file, coldSubSamples);
    metrics[`startup.${target.key}ModuleColdLoadMs`] = round(sample.ms, 3);
    metrics[`startup.${target.key}ModuleRssDeltaMB`] = round(sample.rssDeltaMB, 3);
    detail[`startup.${target.key}`] = { label: target.label, subSamples: sample.subSamples };
    log(`[gate] 冷加载 ${target.label}: ${round(sample.ms, 3)}ms / RSS +${round(sample.rssDeltaMB, 3)}MB`);
  }

  // 2) 空闲子进程：空闲窗口 × 3 + 空闲定时器/监听
  const idle = runIdleChild({
    idleMs: Number.isInteger(opts.idleMs) && opts.idleMs > 0 ? opts.idleMs : 800,
    windows: Number.isInteger(opts.idleWindows) && opts.idleWindows > 0 ? opts.idleWindows : 3,
    warmupMs: 300,
  });
  const windows = idle.windows;
  const pick = key => windows.map(item => item[key]).filter(Number.isFinite);
  metrics['idle.rssMB'] = round(median(pick('rssMB')), 3);
  metrics['idle.heapUsedMB'] = round(median(pick('heapUsedMB')), 3);
  metrics['idle.cpuPercent'] = round(median(pick('cpuPercent')), 3);
  metrics['idle.cpuWallUserMs'] = round(median(pick('cpuUserMs')), 3);
  metrics['idle.cpuWallSystemMs'] = round(median(pick('cpuSystemMs')), 3);
  metrics['idle.eventLoopDelayP50Ms'] = round(median(pick('eventLoopDelayP50Ms')), 3);
  metrics['idle.eventLoopDelayP95Ms'] = round(median(pick('eventLoopDelayP95Ms')), 3);
  metrics['idle.eventLoopDelayMaxMs'] = round(Math.max(...pick('eventLoopDelayMaxMs')), 3);
  metrics['idle.agentTimers'] = idle.agent.timerCount;
  metrics['idle.agentListeners'] = idle.agent.listenerCount;
  detail.idle = { windows: windows.length, idleMs: idle.meta.idleMs, agent: {
    timerCount: idle.agent.timerCount,
    listenerCount: idle.agent.listenerCount,
    busTimerActive: idle.agent.busTimerActive,
    busActive: idle.agent.busActive,
    busBuffered: idle.agent.busBuffered,
  } };
  log(`[gate] 空闲: p95=${metrics['idle.eventLoopDelayP95Ms']}ms max=${metrics['idle.eventLoopDelayMaxMs']}ms RSS=${metrics['idle.rssMB']}MB CPU=${metrics['idle.cpuPercent']}% timers=${metrics['idle.agentTimers']} listeners=${metrics['idle.agentListeners']}`);

  // 3) 预处理代理 p95（planBudget + selectTools + trimToBudget）
  const preprocess = measurePreprocessProxy({
    warmup: 3,
    samples: Number.isInteger(opts.preprocessSamples) && opts.preprocessSamples > 0 ? opts.preprocessSamples : 50,
  });
  metrics['preprocess.planBudgetTrimP95Ms'] = preprocess.p95Ms;
  detail.preprocess = preprocess;
  log(`[gate] 预处理代理 p95=${preprocess.p95Ms}ms（planBudget+selectTools+trimToBudget，${preprocess.samples} 次采样）`);

  // 4) 页面注入脚本 snapshotScript p95（合成 DOM 夹具）
  const snapshot = await measureSnapshotScript({
    warmup: 3,
    samples: Number.isInteger(opts.snapshotSamples) && opts.snapshotSamples > 0 ? opts.snapshotSamples : 50,
  });
  metrics['pageScript.snapshotScriptP95Ms'] = snapshot.p95Ms;
  detail.pageScript = snapshot;
  log(`[gate] snapshotScript p95=${snapshot.p95Ms}ms（合成 DOM 夹具，${snapshot.samples} 次采样）`);

  return { metrics, detail };
}

// ---------------------------------------------------------------------------
// 判定
// ---------------------------------------------------------------------------

function normalizeCurrentMetrics(current) {
  const out = {};
  if (!current || typeof current !== 'object') return out;
  const source = current.metrics && typeof current.metrics === 'object' && !Array.isArray(current.metrics)
    ? current.metrics
    : current;
  for (const [name, raw] of Object.entries(source)) {
    if (raw === null || raw === undefined) {
      out[name] = null;
      continue;
    }
    if (typeof raw === 'object') {
      out[name] = raw.value === null || raw.value === undefined ? null : Number(raw.value);
    } else {
      out[name] = Number(raw);
    }
    if (out[name] !== null && !Number.isFinite(out[name])) out[name] = null;
  }
  return out;
}

function pctText(value, baseValue) {
  if (!Number.isFinite(baseValue) || baseValue === 0) return value === 0 ? '0.0%' : 'n/a（基线为 0）';
  const pct = (value / baseValue - 1) * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

function createResult(metric, base, value, gate, extra = {}) {
  return {
    metric,
    value: value === undefined ? null : value,
    baseline: base ? base.value : null,
    limit: null,
    gate: gate || 'absolute-only',
    status: 'pass',
    detail: '',
    ...extra,
  };
}

function evaluateOneBaselineMetric(name, base, currentMap, ctx) {
  const gate = base.gate || 'relative';
  const unit = base.unit || '';
  const value = currentMap[name];
  const result = createResult(name, base, value === undefined ? null : value, gate, { unit, scenario: base.scenario || null });

  // 1) 当前值缺失：electron.* 允许 skip；Node 基线指标缺失视为门禁失败（采集缺失不得静默通过）。
  if (value === undefined || value === null || !Number.isFinite(value)) {
    if (name.startsWith('electron.')) {
      result.status = 'skip';
      result.detail = ctx.electronSkipReason || 'Electron 指标未采集';
      return result;
    }
    if (currentMap[name] === null) {
      result.status = 'skip';
      result.detail = '当前数据显式标记为跳过（null）';
      return result;
    }
    result.status = 'fail';
    result.detail = '当前数据缺少该指标（采集缺失或 --current 数据不完整）';
    return result;
  }

  // 2) diagnostic：仅报告，不参与失败判定。
  if (gate === 'diagnostic') {
    result.status = 'skip';
    result.detail = `diagnostic：仅报告不判定（相对基线 ${pctText(value, base.value)}）`;
    return result;
  }

  // 3) relative / relative+absolute
  if (gate === 'relative' || gate === 'relative+absolute') {
    const ratioLimit = 1 + PERF_BUDGET.measurement.regressionMaxRatio; // 1.10
    const variance = typeof base.variance === 'number' && Number.isFinite(base.variance) ? base.variance : 0;
    const noiseRatio = Math.min(0.5, Math.max(0, variance));
    const tolerance = Math.max(PERF_BUDGET.measurement.regressionMaxRatio, noiseRatio);
    const relativeLimit = base.value * (1 + tolerance);
    result.relativeLimit = round(relativeLimit, 3);
    result.baselineVariance = variance;
    const relativeFail = value > relativeLimit + 1e-9;
    const toleranceNote = noiseRatio > PERF_BUDGET.measurement.regressionMaxRatio
      ? `容差 ${(tolerance * 100).toFixed(1)}%（10% 回归上限，基线自身变异 ${(variance * 100).toFixed(1)}% 抬升噪声阈值）`
      : `容差 ${(tolerance * 100).toFixed(1)}%`;

    const parts = [];
    let absFail = false;
    let absLimit = null;
    if (gate === 'relative+absolute') {
      const special = ABSOLUTE_THRESHOLDS[name];
      absLimit = special && Number.isFinite(special.limit) ? special.limit : (base.budget ? base.budget.limit : null);
      result.absoluteLimit = Number.isFinite(absLimit) ? absLimit : null;
      if (Number.isFinite(absLimit)) {
        absFail = value > absLimit;
        parts.push(absFail
          ? `越过绝对上限 ${absLimit}${unit}（当前 ${value}${unit}）`
          : `绝对上限 ${absLimit}${unit}（当前 ${value}${unit}）`);
      }
    } else if (ABSOLUTE_THRESHOLDS[name] && Number.isFinite(ABSOLUTE_THRESHOLDS[name].limit)) {
      // relative 门禁但文档明确“主要断言启动增量/绝对阈值”的指标（startup.*ColdLoadMs）附加绝对上限。
      const special = ABSOLUTE_THRESHOLDS[name];
      absLimit = special.limit;
      result.absoluteLimit = absLimit;
      absFail = value > absLimit;
      parts.push(absFail
        ? `越过 ${special.note}（当前 ${value}${unit}）`
        : `${special.note}（当前 ${value}${unit}）`);
    }

    const relativeDetail = relativeFail
      ? `相对基线劣化 ${pctText(value, base.value)}（${toleranceNote}）`
      : `相对基线 ${pctText(value, base.value)}（${toleranceNote}）`;

    if (relativeFail || absFail) {
      result.status = 'fail';
      result.detail = [relativeDetail, ...parts].join('；');
      result.limit = round(Math.min(relativeLimit, Number.isFinite(absLimit) ? absLimit : Infinity), 3);
      return result;
    }
    result.status = 'pass';
    result.detail = [relativeDetail, ...parts].join('；');
    if (Array.isArray(ctx.warnings) && variance > PERF_BUDGET.measurement.baselineMaxVariance) {
      ctx.warnings.push(`${name} 基线自身变异 ${(variance * 100).toFixed(1)}% > 15%，相对门禁按噪声阈值放宽并以绝对上限兜底`);
    }
    result.limit = round(Number.isFinite(absLimit) ? Math.min(relativeLimit, absLimit) : relativeLimit, 3);
    return result;
  }

  // 4) absolute-only
  if (gate === 'absolute-only') {
    const special = ABSOLUTE_THRESHOLDS[name];
    const limit = special && Number.isFinite(special.limit)
      ? special.limit
      : (base.budget && Number.isFinite(base.budget.limit) ? base.budget.limit : null);
    if (!Number.isFinite(limit)) {
      result.status = 'skip';
      result.detail = 'absolute-only 但未定义绝对阈值，仅记录当前值';
      return result;
    }
    result.limit = limit;
    const note = special && special.note ? `（${special.note}）` : '';
    if (value > limit) {
      result.status = 'fail';
      result.detail = `越过绝对阈值 ${limit}${unit}（当前 ${value}${unit}）${note}`;
      return result;
    }
    result.status = 'pass';
    result.detail = `绝对阈值 ≤ ${limit}${unit}（当前 ${value}${unit}）${note}`;
    return result;
  }

  // 5) 未知 gate：仅记录，不判失败
  result.status = 'skip';
  result.detail = `未知 gate 字段 "${gate}"，仅记录当前值，不参与判定`;
  return result;
}

function evaluateOneP4Metric(name, def, currentMap) {
  const result = createResult(name, null, currentMap[name] === undefined ? null : currentMap[name], 'absolute-only', {
    unit: def.unit || '',
    p4: true,
    budgetKey: def.budgetKey || null,
    note: def.note || '',
  });
  const value = currentMap[name];
  if (value === undefined || value === null || !Number.isFinite(value)) {
    if (currentMap[name] === null) {
      result.status = 'skip';
      result.detail = '当前数据显式标记为跳过（null）';
      return result;
    }
    result.status = 'fail';
    result.detail = '当前数据缺少该 P4 指标（采集缺失或 --current 数据不完整）';
    return result;
  }
  result.limit = def.limit;
  if (value > def.limit) {
    result.status = 'fail';
    result.detail = `越过绝对上限 ${def.limit}${def.unit || ''}（当前 ${value}${def.unit || ''}）；${def.note || ''}`;
    return result;
  }
  result.status = 'pass';
  result.detail = `绝对上限 ≤ ${def.limit}${def.unit || ''}（当前 ${value}${def.unit || ''}）；${def.note || ''}`;
  return result;
}

/**
 * 纯判定：给定基线与当前值，返回门禁结果（不写文件、不采集）。
 *
 * @param {{
 *   baseline: object,
 *   current: object,
 *   options?: {
 *     electronRequested?: boolean,
 *     electronCollected?: boolean,
 *     electronSkipReason?: string,
 *     allowMissingElectron?: boolean,
 *   },
 * }} input
 */
function evaluateGate(input = {}) {
  const { baseline, current, options } = input;
  const opts = options && typeof options === 'object' ? options : {};
  if (!baseline || typeof baseline !== 'object' || !baseline.metrics || typeof baseline.metrics !== 'object') {
    throw new Error('基线缺少 metrics 字段，无法判定');
  }
  const baselineMetrics = baseline.metrics;
  const currentMap = current && current.__normalized ? current : normalizeCurrentMetrics(current);
  const results = [];
  const failures = [];
  const warnings = [];

  const electronValuesPresent = Object.keys(currentMap).some(name => name.startsWith('electron.') && typeof currentMap[name] === 'number' && Number.isFinite(currentMap[name]));
  const electronRequested = Boolean(opts.electronRequested);
  const electronCollected = Boolean(opts.electronCollected) || electronValuesPresent;
  const allowMissingElectron = Boolean(opts.allowMissingElectron);
  const electronFailReason = opts.electronSkipReason || 'Electron 指标未采集';

  // 要求 Electron 但采集失败且未允许跳过 → 追加一条显式失败（不算 pass）。
  if (electronRequested && !electronCollected && !allowMissingElectron) {
    results.push({
      metric: 'electron.collection',
      value: null,
      baseline: null,
      limit: null,
      gate: 'required',
      status: 'fail',
      detail: `已指定 --electron 但 Electron 指标采集失败：${electronFailReason}（如当前环境无桌面会话，可加 --allow-missing-electron 跳过）`,
    });
  }

  const ctx = { electronSkipReason: electronFailReason, warnings };

  for (const name of Object.keys(baselineMetrics)) {
    results.push(evaluateOneBaselineMetric(name, baselineMetrics[name], currentMap, ctx));
  }
  for (const [name, def] of Object.entries(P4_METRIC_DEFS)) {
    if (Object.prototype.hasOwnProperty.call(baselineMetrics, name)) continue;
    results.push(evaluateOneP4Metric(name, def, currentMap));
  }

  for (const item of results) {
    if (item.status === 'fail') failures.push(`${item.metric}: ${item.detail}`);
  }
  const summary = {
    total: results.length,
    pass: results.filter(item => item.status === 'pass').length,
    fail: results.filter(item => item.status === 'fail').length,
    skip: results.filter(item => item.status === 'skip').length,
  };
  return {
    results,
    failures,
    warnings,
    summary,
    verdict: failures.length ? 'fail' : 'pass',
  };
}

// ---------------------------------------------------------------------------
// 文件与报告
// ---------------------------------------------------------------------------

function loadBaseline(filePath) {
  const baseline = readJsonFile(filePath, '基线文件');
  if (!baseline || typeof baseline !== 'object' || !baseline.metrics || typeof baseline.metrics !== 'object') {
    throw new Error(`基线文件 ${filePath} 缺少 metrics 字段`);
  }
  return baseline;
}

function writeReport(report, outPath = DEFAULT_OUT) {
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const tmp = `${outPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(report, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, outPath);
    return true;
  } catch {
    return false;
  }
}

function formatReport(report) {
  const lines = [];
  const pad = (text, width) => {
    const s = String(text === null || text === undefined ? '-' : text);
    if (s.length >= width) return s;
    return s + ' '.repeat(width - s.length);
  };
  const padLeft = (text, width) => {
    const s = String(text === null || text === undefined ? '-' : text);
    if (s.length >= width) return s;
    return ' '.repeat(width - s.length) + s;
  };
  const statusLabel = { pass: 'PASS', fail: 'FAIL', skip: 'SKIP' };
  lines.push(`[perf-gate] 时间 ${report.checkedAt} | 基线 ${report.baseline.path}（capturedAt ${report.baseline.capturedAt || '未知'}）| 当前来源 ${report.current.source}${report.current.path ? ' ' + report.current.path : ''}`);
  lines.push(`[perf-gate] 环境 Node ${report.env.node} / ${report.env.platform} ${report.env.arch} / CPU ${report.env.cpus.model} ×${report.env.cpus.count} / git ${report.env.gitCommit || '未知'}`);
  lines.push('');
  lines.push(`${pad('状态', 6)} ${pad('指标', 36)} ${padLeft('当前值', 10)} ${padLeft('基线', 10)} ${padLeft('门禁阈值', 10)} ${pad('方式', 18)} 说明`);
  for (const item of report.results) {
    const limitText = item.limit === null || item.limit === undefined ? '-' : `${item.limit}${item.unit || ''}`;
    lines.push(`${pad(statusLabel[item.status] || item.status, 6)} ${pad(item.metric, 36)} ${padLeft(item.value === null || item.value === undefined ? '-' : item.value, 10)} ${padLeft(item.baseline === null || item.baseline === undefined ? '-' : item.baseline, 10)} ${padLeft(limitText, 10)} ${pad(item.gate, 18)} ${item.detail}`);
  }
  lines.push('');
  const s = report.summary;
  lines.push(`[perf-gate] verdict = ${report.verdict.toUpperCase()}（pass ${s.pass} / fail ${s.fail} / skip ${s.skip}，共 ${s.total} 项；耗时 ${report.durationMs}ms）`);
  if (report.warnings && report.warnings.length) {
    lines.push('[perf-gate] 提示：');
    for (const warning of report.warnings) lines.push(`  - ${warning}`);
  }
  if (report.failures && report.failures.length) {
    lines.push('[perf-gate] 失败项：');
    for (const failure of report.failures) lines.push(`  - ${failure}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/**
 * 运行门禁（采集或读取 --current），返回报告对象。
 * @param {{
 *   baselinePath?: string,
 *   currentPath?: string|null,
 *   electron?: boolean,
 *   allowMissingElectron?: boolean,
 *   outPath?: string,
 *   logger?: (msg: string) => void,
 *   collectOptions?: object,
 * }} [options]
 */
async function runGate(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const started = Date.now();
  const log = typeof opts.logger === 'function' ? opts.logger : () => {};
  const baselinePath = opts.baselinePath ? path.resolve(opts.baselinePath) : DEFAULT_BASELINE;
  const outPath = opts.outPath ? path.resolve(opts.outPath) : DEFAULT_OUT;

  const baseline = loadBaseline(baselinePath);
  let currentMetrics;
  let currentMeta;

  if (opts.currentPath) {
    const currentPath = path.resolve(opts.currentPath);
    currentMetrics = normalizeCurrentMetrics(readJsonFile(currentPath, '当前值文件'));
    currentMeta = { source: 'file', path: path.relative(ROOT, currentPath).replace(/\\/g, '/') };
    log(`[gate] 使用 --current 数据（不现采）：${currentMeta.path}`);
  } else {
    currentMetrics = await collectCurrentNodeMetrics({ logger: log, ...(opts.collectOptions || {}) });
    currentMeta = { source: 'collected', path: null, detail: currentMetrics.detail };
    currentMetrics = currentMetrics.metrics;
  }

  let electronInfo = { requested: Boolean(opts.electron), collected: false, reason: null };
  if (!opts.currentPath && opts.electron) {
    log('[gate] 开始 Electron 级采集（约 40s；每个探针独立进程，失败不伪造数值）…');
    const electronResult = await collectElectronMetrics({ logger: log });
    if (electronResult.collected) {
      electronInfo.collected = true;
      for (const [name, metric] of Object.entries(electronResult.metrics || {})) {
        if (metric && Number.isFinite(metric.value)) currentMetrics[name] = metric.value;
      }
      log(`[gate] Electron 级采集成功：${Object.keys(electronResult.metrics || {}).length} 项指标`);
    } else {
      electronInfo.reason = electronResult.reason || '未知原因';
      log(`[gate] Electron 级采集失败：${electronInfo.reason}`);
    }
  }

  let electronSkipReason;
  if (opts.currentPath) electronSkipReason = '--current 数据未包含 electron.* 指标';
  else if (!opts.electron) electronSkipReason = '未指定 --electron（默认 Node 侧门禁不采集 Electron 指标；可用 --electron --allow-missing-electron 纳入）';
  else if (!electronInfo.collected) electronSkipReason = `Electron 指标采集失败：${electronInfo.reason || '未知原因'}`;
  else electronSkipReason = '';

  const evaluated = evaluateGate({
    baseline,
    current: currentMetrics,
    options: {
      electronRequested: electronInfo.requested,
      electronCollected: electronInfo.collected,
      electronSkipReason,
      allowMissingElectron: Boolean(opts.allowMissingElectron),
    },
  });

  const durationMs = Date.now() - started;
  const env = environmentInfo();
  const report = {
    schemaVersion: SCHEMA_VERSION,
    tool: 'tests/perf/gate.cjs',
    checkedAt: nowIso(),
    baseline: {
      path: path.relative(ROOT, baselinePath).replace(/\\/g, '/'),
      capturedAt: baseline.capturedAt || null,
      command: baseline.command || null,
      gitCommit: baseline.environment ? baseline.environment.gitCommit || null : null,
      metrics: Object.keys(baseline.metrics).length,
    },
    current: currentMeta,
    env: {
      node: env.node,
      platform: env.platform,
      arch: env.arch,
      osRelease: env.osRelease,
      cpus: env.cpus,
      totalMemoryGB: env.totalMemoryGB,
      freeMemoryGB: env.freeMemoryGB,
      electron: env.electron,
      powerPlan: env.powerPlan,
      gitCommit: env.gitCommit,
    },
    options: {
      baseline: path.relative(ROOT, baselinePath).replace(/\\/g, '/'),
      current: opts.currentPath ? path.relative(ROOT, path.resolve(opts.currentPath)).replace(/\\/g, '/') : null,
      electron: Boolean(opts.electron),
      allowMissingElectron: Boolean(opts.allowMissingElectron),
    },
    electron: electronInfo,
    rules: {
      regressionMaxRatio: PERF_BUDGET.measurement.regressionMaxRatio,
      noiseRule: '相对容差 = max(10%, 基线自身变异 variance)，上限 50%',
      absoluteThresholds: ABSOLUTE_THRESHOLDS,
    },
    summary: evaluated.summary,
    results: evaluated.results,
    warnings: evaluated.warnings,
    failures: evaluated.failures,
    verdict: evaluated.verdict,
    durationMs,
  };
  const written = writeReport(report, outPath);
  report.reportPath = written ? path.relative(ROOT, outPath).replace(/\\/g, '/') : null;
  return report;
}

// ---------------------------------------------------------------------------
// 人为退化自测（验收：人为引入退化都能被门禁捕获失败）
// ---------------------------------------------------------------------------

function buildSelfTestCurrent(baseline, options = {}) {
  const current = {};
  for (const [name, metric] of Object.entries(baseline.metrics)) current[name] = metric.value;
  if (options.stripElectron === true) {
    for (const name of Object.keys(current)) {
      if (name.startsWith('electron.')) delete current[name];
    }
  }
  // P4 自有指标的“正常”参考值（自测夹具常量，仅用于对比门禁是否对退化返回 fail）。
  current['idle.agentTimers'] = 0;
  current['idle.agentListeners'] = 0;
  current['preprocess.planBudgetTrimP95Ms'] = 1.2;
  current['pageScript.snapshotScriptP95Ms'] = 0.8;
  return current;
}

const DEGRADE_SELF_TEST_SCENARIOS = Object.freeze([
  Object.freeze({
    name: '每步全量快照（快照脚本与预处理 p95 超上限）',
    patch: Object.freeze({ 'pageScript.snapshotScriptP95Ms': 180, 'preprocess.planBudgetTrimP95Ms': 46, 'idle.heapUsedMB': 99 }),
    expectFailMetrics: Object.freeze(['pageScript.snapshotScriptP95Ms', 'preprocess.planBudgetTrimP95Ms']),
    expectNotFailMetrics: Object.freeze(['idle.heapUsedMB']),
  }),
  Object.freeze({
    name: '不释放监听/事件订阅泄漏（空闲定时器、监听与 CPU 残留）',
    patch: Object.freeze({ 'idle.agentTimers': 2, 'idle.agentListeners': 12, 'idle.cpuPercent': 5.9 }),
    expectFailMetrics: Object.freeze(['idle.agentTimers', 'idle.agentListeners', 'idle.cpuPercent']),
    expectNotFailMetrics: Object.freeze([]),
  }),
  Object.freeze({
    name: '同步大文本脱敏阻塞主线程（事件循环延迟 p95/max 超标）',
    patch: Object.freeze({ 'idle.eventLoopDelayP95Ms': 42, 'idle.eventLoopDelayMaxMs': 180 }),
    expectFailMetrics: Object.freeze(['idle.eventLoopDelayP95Ms', 'idle.eventLoopDelayMaxMs']),
    expectNotFailMetrics: Object.freeze([]),
  }),
]);

/**
 * 运行人为退化自测：不依赖修改生产代码，用超阈值样本注入 evaluateGate 判定。
 * @returns {{ ok: boolean, scenarios: object[] }}
 */
async function runDegradeSelfTest(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const baselinePath = opts.baselinePath ? path.resolve(opts.baselinePath) : DEFAULT_BASELINE;
  const baseline = loadBaseline(baselinePath);
  const report = [];

  function runCase(entry, current, evalOptions, expect) {
    const evaluated = evaluateGate({ baseline, current, options: evalOptions });
    const failedMetrics = evaluated.results.filter(item => item.status === 'fail').map(item => item.metric);
    const passChecks = [];
    if (expect.verdict) passChecks.push(['verdict', evaluated.verdict === expect.verdict, `期望 ${expect.verdict}，实际 ${evaluated.verdict}`]);
    for (const metric of expect.failMetrics || []) {
      passChecks.push([`fail:${metric}`, failedMetrics.includes(metric), `失败项应包含 ${metric}（实际失败项：${failedMetrics.join(', ') || '无'}）`]);
    }
    for (const metric of expect.notFailMetrics || []) {
      passChecks.push([`notFail:${metric}`, !failedMetrics.includes(metric), `${metric} 不应判失败（实际失败项：${failedMetrics.join(', ') || '无'}）`]);
    }
    const ok = passChecks.every(item => item[1]);
    report.push({
      name: entry.name,
      ok,
      verdict: evaluated.verdict,
      failedMetrics,
      failures: evaluated.failures,
      checks: passChecks.map(item => ({ check: item[0], ok: item[1], message: item[2] })),
    });
    return evaluated;
  }

  // 0) 对照组：当前值 = 基线值（+ P4 正常参考值）→ 必须 pass
  const control = buildSelfTestCurrent(baseline);
  runCase({ name: '对照组：当前值与基线一致（无退化）' }, control, {}, { verdict: 'pass', failMetrics: [], notFailMetrics: Object.keys(baseline.metrics) });

  // 1..3) 三种人为退化
  for (const scenario of DEGRADE_SELF_TEST_SCENARIOS) {
    const current = { ...buildSelfTestCurrent(baseline), ...scenario.patch };
    runCase(scenario, current, {}, {
      verdict: 'fail',
      failMetrics: scenario.expectFailMetrics,
      notFailMetrics: scenario.expectNotFailMetrics,
    });
  }

  // 4) Electron 必需但采集失败 → fail；--allow-missing-electron → skip 不算失败
  const noElectron = buildSelfTestCurrent(baseline, { stripElectron: true });
  runCase(
    { name: 'Electron 采集失败且未允许跳过 → 门禁失败' },
    noElectron,
    { electronRequested: true, electronCollected: false, electronSkipReason: '模拟：无桌面会话', allowMissingElectron: false },
    { verdict: 'fail', failMetrics: ['electron.collection'] }
  );
  const allowed = evaluateGate({
    baseline,
    current: noElectron,
    options: { electronRequested: true, electronCollected: false, electronSkipReason: '模拟：无桌面会话', allowMissingElectron: true },
  });
  const electronResults = allowed.results.filter(item => item.metric.startsWith('electron.') && item.status === 'skip');
  const allowedOk = allowed.verdict === 'pass' && electronResults.length > 0 && electronResults.length === allowed.results.filter(item => item.metric.startsWith('electron.')).length;
  report.push({
    name: 'Electron 采集失败但 --allow-missing-electron → electron.* 全部 skip，不算失败',
    ok: allowedOk,
    verdict: allowed.verdict,
    failedMetrics: allowed.results.filter(item => item.status === 'fail').map(item => item.metric),
    failures: allowed.failures,
    checks: [{ check: 'electron.* skip', ok: allowedOk, message: `跳过 ${electronResults.length} 项 electron 指标，verdict=${allowed.verdict}` }],
  });

  // 5) CLI 端到端：--current 注入退化/正常数据，校验退出码 0/1 与 --json 输出字段
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-perf-gate-selftest-'));
  try {
    const gatePath = __filename;
    const writeCurrent = (name, data) => {
      const file = path.join(tmpDir, name);
      fs.writeFileSync(file, JSON.stringify({ metrics: data }, null, 2), 'utf8');
      return file;
    };
    const cliCase = (label, currentData, expectExit, expectVerdict) => {
      const currentFile = writeCurrent(label.replace(/[^\w.-]/g, '_') + '.json', currentData);
      const outFile = path.join(tmpDir, 'report-' + label.replace(/[^\w.-]/g, '_') + '.json');
      const spawn = spawnSync(process.execPath, [gatePath, '--current', currentFile, '--json', '--allow-missing-electron', '--out', outFile], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60_000,
      });
      let parsed = null;
      try {
        parsed = JSON.parse(spawn.stdout);
      } catch {}
      const checks = [];
      checks.push(['exitCode', spawn.status === expectExit, `期望退出码 ${expectExit}，实际 ${spawn.status}`]);
      checks.push(['verdict', Boolean(parsed) && parsed.verdict === expectVerdict, `期望 verdict ${expectVerdict}，实际 ${parsed && parsed.verdict}`]);
      checks.push(['fields', Boolean(parsed) && typeof parsed.checkedAt === 'string' && Boolean(parsed.env) && Array.isArray(parsed.results) && Array.isArray(parsed.failures), 'JSON 应包含 checkedAt/env/results/failures']);
      checks.push(['reportFile', fs.existsSync(outFile), '应写出 --out 指定报告文件']);
      const ok = checks.every(item => item[1]);
      report.push({
        name: label,
        ok,
        verdict: parsed ? parsed.verdict : null,
        failedMetrics: parsed ? parsed.results.filter(item => item.status === 'fail').map(item => item.metric) : [],
        failures: parsed ? parsed.failures : [String(spawn.stderr || '').slice(0, 300)],
        checks: checks.map(item => ({ check: item[0], ok: item[1], message: item[2] })),
      });
    };
    cliCase('CLI：正常数据（--current 对照组）→ 退出码 0', control, 0, 'pass');
    cliCase('CLI：注入同步阻塞退化 → 退出码 1', { ...control, ...DEGRADE_SELF_TEST_SCENARIOS[2].patch }, 1, 'fail');
    cliCase('CLI：注入监听/定时器泄漏退化 → 退出码 1', { ...control, ...DEGRADE_SELF_TEST_SCENARIOS[1].patch }, 1, 'fail');
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }

  return { ok: report.every(item => item.ok), scenarios: report };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HELP = `用法：node tests/perf/gate.cjs [选项]
  --baseline <path>            基线文件（默认 tests/perf/baseline.json）
  --current <path>             当前值文件（不现采；baseline 形状或扁平 {metric:value}）
  --json                       stdout 只输出机器可读 JSON（日志写 stderr）
  --electron                   追加 Electron 级采集（约 40s，需桌面会话）
  --allow-missing-electron     Electron 采集失败时 electron.* 标 skip，不算失败
  --out <path>                 报告写出路径（默认 tests/perf/last-gate.json）
  --self-test-degrade          运行人为退化自测（不采集；等价 node tests/perf/gate-selftest.cjs）
  --help                       显示帮助
退出码：0=pass 1=fail 2=error`;

function parseCli(argv) {
  const options = {
    baselinePath: null,
    currentPath: null,
    json: false,
    electron: false,
    allowMissingElectron: false,
    outPath: null,
    selfTestDegrade: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--baseline') options.baselinePath = argv[++i];
    else if (arg === '--current') options.currentPath = argv[++i];
    else if (arg === '--out') options.outPath = argv[++i];
    else if (arg === '--json') options.json = true;
    else if (arg === '--electron') options.electron = true;
    else if (arg === '--allow-missing-electron') options.allowMissingElectron = true;
    else if (arg === '--self-test-degrade') options.selfTestDegrade = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error('未知参数：' + arg);
  }
  if (options.baselinePath === undefined || options.currentPath === undefined || options.outPath === undefined) {
    throw new Error('参数缺少取值：--baseline / --current / --out 需要路径');
  }
  return options;
}

function printSelfTest(result, json) {
  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  for (const scenario of result.scenarios) {
    console.log(`[selftest] ${scenario.ok ? 'OK  ' : 'FAIL'} ${scenario.name} → verdict=${scenario.verdict}${scenario.failedMetrics.length ? ' 失败项=' + scenario.failedMetrics.join(',') : ''}`);
    for (const check of scenario.checks) {
      if (!check.ok) console.log(`         ✗ ${check.check}: ${check.message}`);
    }
  }
  console.log(`[selftest] ${result.ok ? '全部通过' : '存在失败项'}（${result.scenarios.length} 个场景）`);
}

async function main(argv = process.argv.slice(2)) {
  const options = parseCli(argv);
  if (options.help) {
    console.log(HELP);
    return 0;
  }
  const log = options.json ? message => process.stderr.write(message + '\n') : message => console.log(message);

  if (options.selfTestDegrade) {
    const result = await runDegradeSelfTest({ baselinePath: options.baselinePath || undefined });
    printSelfTest(result, options.json);
    return result.ok ? 0 : 1;
  }

  let report;
  try {
    report = await runGate({
      baselinePath: options.baselinePath || undefined,
      currentPath: options.currentPath || null,
      electron: options.electron,
      allowMissingElectron: options.allowMissingElectron,
      outPath: options.outPath || undefined,
      logger: log,
    });
  } catch (error) {
    const errorReport = {
      schemaVersion: SCHEMA_VERSION,
      tool: 'tests/perf/gate.cjs',
      checkedAt: nowIso(),
      verdict: 'error',
      error: String((error && error.message) || error),
      results: [],
      failures: [`error: ${String((error && error.message) || error)}`],
      summary: { total: 0, pass: 0, fail: 0, skip: 0 },
    };
    writeReport(errorReport, options.outPath ? path.resolve(options.outPath) : DEFAULT_OUT);
    if (options.json) process.stdout.write(JSON.stringify(errorReport, null, 2) + '\n');
    else console.error('[perf-gate] 运行失败：', (error && error.stack) || error);
    return 2;
  }

  if (options.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    console.log(formatReport(report));
    if (report.reportPath) console.log(`[perf-gate] 报告已写入 ${report.reportPath}`);
  }
  return report.verdict === 'pass' ? 0 : report.verdict === 'fail' ? 1 : 2;
}

if (require.main === module) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    console.error('[perf-gate] 未捕获异常：', (error && error.stack) || error);
    process.exitCode = 2;
  });
}

module.exports = {
  P4_METRIC_DEFS,
  ABSOLUTE_THRESHOLDS,
  MODULE_TARGETS,
  DEFAULT_BASELINE,
  DEFAULT_OUT,
  DEGRADE_SELF_TEST_SCENARIOS,
  round,
  percentile,
  normalizeCurrentMetrics,
  evaluateGate,
  collectCurrentNodeMetrics,
  measureModuleColdLoad,
  runIdleChild,
  measurePreprocessProxy,
  measureSnapshotScript,
  createDomFixture,
  loadBaseline,
  writeReport,
  formatReport,
  runGate,
  runDegradeSelfTest,
  parseCli,
  main,
};
