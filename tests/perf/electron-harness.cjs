'use strict';

// Electron 级性能探针（P1 可选采集）。由 tests/perf/collect-baseline.cjs --electron 调用：
//   env -u ELECTRON_RUN_AS_NODE node_modules/electron/dist/electron.exe tests/perf/electron-harness.cjs --out <json>
// 每次运行对应一个独立 Electron 进程，只采集一个样本；重复 3 次由父进程聚合。
// 指标：启动到 ready、隐藏窗口页面加载 FCP/LCP、空闲 RSS/CPU/主进程事件循环延迟、
//       16 个隐藏标签内存、长页面加载+滚动期间主进程事件循环延迟。
// 安全：60s 硬超时自动退出；try/finally 中 app.exit；不弹窗（show:false）；不访问外部网络（仅 127.0.0.1）。

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const HARD_TIMEOUT_MS = 60_000;
const startedAt = Date.now();
let outPath = null;

function parseArgs(argv) {
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--out') outPath = path.resolve(argv[++index] || '');
  }
}

parseArgs(process.argv.slice(2));

function writeOut(payload) {
  const text = JSON.stringify(payload, null, 2);
  if (outPath) {
    try { fs.writeFileSync(outPath, text, 'utf8'); } catch (error) { console.error('[electron-harness] 写结果失败：' + error.message); }
  }
  return text;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

let electron = null;
try {
  electron = require('electron');
} catch (error) {
  writeOut({ ok: false, error: '无法加载 electron 模块：' + error.message, durationMs: Date.now() - startedAt });
  process.exit(3);
}

const { app, BrowserWindow } = electron || {};
if (!app || typeof app.whenReady !== 'function' || typeof BrowserWindow !== 'function') {
  writeOut({ ok: false, error: '当前运行时不是 Electron 主进程（缺少 app/BrowserWindow），请用 electron 可执行文件运行本脚本。', durationMs: Date.now() - startedAt });
  process.exit(3);
}

let finished = false;
const killer = setTimeout(() => {
  if (finished) return;
  finished = true;
  const payload = { ok: false, error: `采集超时（硬超时 ${HARD_TIMEOUT_MS}ms），强制退出`, durationMs: Date.now() - startedAt };
  writeOut(payload);
  try { console.error('[electron-harness] ' + payload.error); } catch {}
  try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  try { app.exit(2); } catch { process.exit(2); }
}, HARD_TIMEOUT_MS);

// 页面内 paint 采集片段：FCP 从 performance paint entries 读取；LCP 用 PerformanceObserver 持续记录。
const PERF_SNIPPET = `<script>
(function(){
  window.__perf = { fcp: 0, lcp: 0 };
  try {
    new PerformanceObserver(function(list){
      var entries = list.getEntries();
      for (var i = 0; i < entries.length; i++) window.__perf.lcp = entries[i].startTime;
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch (error) {}
  function readFcp(){
    var entry = performance.getEntriesByName('first-contentful-paint')[0];
    if (entry) window.__perf.fcp = entry.startTime;
  }
  if (document.readyState === 'complete') readFcp();
  else window.addEventListener('load', readFcp);
})();
</script>`;

const BLANK_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>perf blank</title>
<style>body{margin:0;font-family:sans-serif}main{padding:24px}h1{font-size:28px}</style></head>
<body><main><h1>Petrel perf blank page</h1><p>baseline page for FCP/LCP and idle sampling</p></main>${PERF_SNIPPET}</body></html>`;

function longPageHtml() {
  const rows = [];
  for (let index = 0; index < 4000; index++) {
    rows.push(`<div class="row" data-i="${index}"><span>row ${index}</span><a href="#r${index}">link ${index}</a><button>btn ${index}</button></div>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>perf long page</title>
<style>body{margin:0;font-family:sans-serif}.row{padding:4px 8px;border-bottom:1px solid #eee;font-size:13px}</style></head>
<body><main><h1>Petrel perf long page</h1>${rows.join('')}</main>${PERF_SNIPPET}</body></html>`;
}

function startServer() {
  return new Promise((resolve, reject) => {
    const longHtml = longPageHtml();
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      if (pathname === '/long') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(longHtml);
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(BLANK_PAGE);
      }
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function totalMetrics(metrics) {
  let totalKb = 0;
  let mainKb = 0;
  let cpuPercent = 0;
  for (const proc of metrics) {
    const kb = Number(proc.memory?.workingSetSize) || 0;
    totalKb += kb;
    if (proc.type === 'Browser') mainKb += kb;
    cpuPercent += Number(proc.cpu?.percentCPUUsage) || 0;
  }
  return { totalRssMB: totalKb / 1024, mainRssMB: mainKb / 1024, cpuPercent, processCount: metrics.length };
}

async function sampleIdle(durationMs) {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  app.getAppMetrics(); // 重置各进程 percentCPUUsage 统计窗口
  const wallStart = process.hrtime.bigint();
  histogram.enable();
  await delay(durationMs);
  histogram.disable();
  const wallUs = Number(process.hrtime.bigint() - wallStart) / 1000;
  const usage = totalMetrics(app.getAppMetrics());
  const hasSamples = histogram.count > 0;
  return {
    durationMs,
    histogramSamples: histogram.count,
    totalRssMB: usage.totalRssMB,
    mainRssMB: usage.mainRssMB,
    cpuPercent: usage.cpuPercent,
    processCount: usage.processCount,
    eventLoopDelayP50Ms: hasSamples ? histogram.percentile(50) / 1e6 : null,
    eventLoopDelayP95Ms: hasSamples ? histogram.percentile(95) / 1e6 : null,
    eventLoopDelayMaxMs: hasSamples ? histogram.max / 1e6 : null,
    wallMs: wallUs / 1000,
  };
}

async function run(readyAtMs) {
  const notCollected = [];
  const metrics = {};
  const windows = [];
  const server = await startServer();
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const details = {};
  try {
    // 1) 页面加载 FCP/LCP：隐藏窗口在 Chromium 遮挡判定下不产生 paint 时间戳，
    //    因此用离屏渲染窗口（offscreen:true）采集，不弹窗且能拿到真实 paint 条目；采完即销毁。
    const paintWin = new BrowserWindow({
      show: false,
      width: 1200,
      height: 800,
      webPreferences: { offscreen: true },
    });
    let fcp = 0;
    let lcp = 0;
    try {
      // 先做一次不计入结果的导航，让该渲染进程脱离冷启动，再重新导航测量本次加载的 paint 条目。
      await paintWin.loadURL(origin + '/blank?warmup=1');
      await delay(250);
      await paintWin.loadURL(origin + '/blank?measure=1');
      await delay(400);
      const paintInfo = await paintWin.webContents.executeJavaScript(
        '({ perf: window.__perf || null, paint: performance.getEntriesByType("paint").map(function(e){ return { name: e.name, startTime: e.startTime }; }) })'
      );
      const fcpEntry = (paintInfo.paint || []).find(item => item.name === 'first-contentful-paint');
      fcp = Number(fcpEntry?.startTime) || Number(paintInfo.perf?.fcp) || 0;
      lcp = Number(paintInfo.perf?.lcp) || 0;
    } finally {
      try { paintWin.destroy(); } catch {}
    }
    if (fcp > 0) metrics['electron.pageLoadFcpMs'] = { unit: 'ms', value: round(fcp) };
    else notCollected.push({ metric: 'electron.pageLoadFcpMs', scenario: 'idle', reason: '离屏窗口未产生 first-contentful-paint 条目。' });
    if (lcp > 0) metrics['electron.pageLoadLcpMs'] = { unit: 'ms', value: round(lcp) };
    else notCollected.push({ metric: 'electron.pageLoadLcpMs', scenario: 'idle', reason: '离屏窗口未产生 largest-contentful-paint 条目。' });
    await delay(400);

    const win = new BrowserWindow({
      show: false,
      width: 1200,
      height: 800,
      webPreferences: { backgroundThrottling: true },
    });
    windows.push(win);
    await win.loadURL(origin + '/blank');
    await delay(300);

    // 2) 空闲 800ms：RSS/CPU/主进程事件循环延迟（仅 1 个隐藏窗口）。
    const idle = await sampleIdle(800);
    details.idle = idle;
    if (idle.histogramSamples > 0) {
      metrics['electron.idle.eventLoopDelayP95Ms'] = { unit: 'ms', value: round(idle.eventLoopDelayP95Ms) };
    } else {
      notCollected.push({ metric: 'electron.idle.eventLoopDelayP95Ms', scenario: 'idle', reason: 'monitorEventLoopDelay 未采集到样本。' });
    }
    metrics['electron.idle.totalRssMB'] = { unit: 'MB', value: round(idle.totalRssMB) };
    metrics['electron.idle.mainRssMB'] = { unit: 'MB', value: round(idle.mainRssMB) };
    metrics['electron.idle.cpuPercent'] = { unit: '%', value: round(idle.cpuPercent) };

    // 3) 16 标签场景：当前 1 个窗口 + 新建 15 个隐藏窗口加载同一本地空白页。
    const extra = [];
    for (let index = 1; index < 16; index++) {
      const tab = new BrowserWindow({ show: false, width: 1000, height: 700, webPreferences: { backgroundThrottling: true } });
      windows.push(tab);
      extra.push(tab);
      await tab.loadURL(origin + '/blank');
    }
    await delay(600);
    const tabs16 = totalMetrics(app.getAppMetrics());
    details.tabs16 = { ...tabs16, tabCount: 16 };
    metrics['electron.tabs16.totalRssMB'] = { unit: 'MB', value: round(tabs16.totalRssMB) };
    metrics['electron.tabs16.rssDeltaMB'] = { unit: 'MB', value: round(tabs16.totalRssMB - idle.totalRssMB) };
    for (const tab of extra) {
      try { tab.destroy(); } catch {}
    }
    await delay(500);

    // 4) 长页面（4000 节点）：加载 + 滚动脚本期间主进程事件循环延迟。
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
    const loadStart = process.hrtime.bigint();
    await win.loadURL(origin + '/long');
    const loadMs = Number(process.hrtime.bigint() - loadStart) / 1e6;
    const rowCount = await win.webContents.executeJavaScript(
      'window.scrollTo(0, document.body.scrollHeight); document.querySelectorAll(".row").length'
    );
    await delay(400);
    histogram.disable();
    details.longPage = { loadMs, rowCount, histogramSamples: histogram.count };
    metrics['electron.longPage.loadMs'] = { unit: 'ms', value: round(loadMs) };
    if (histogram.count > 0) {
      metrics['electron.longPage.eventLoopDelayP95Ms'] = { unit: 'ms', value: round(histogram.percentile(95) / 1e6) };
    } else {
      notCollected.push({ metric: 'electron.longPage.eventLoopDelayP95Ms', scenario: 'long-page', reason: '长页面窗口内 monitorEventLoopDelay 未采集到样本。' });
    }
  } finally {
    for (const win of windows) {
      try { if (!win.isDestroyed()) win.destroy(); } catch {}
    }
    await new Promise(resolve => server.close(resolve));
  }

  notCollected.push(
    {
      metric: 'electron.sidebarOpen.*',
      scenario: 'sidebar-open',
      reason: 'P1 探针不启动完整应用（renderer 构建产物 + 主进程 index.js + 侧栏 Vue）；侧栏打开场景的帧率/INP 待 P3/P4 在完整应用中采集。',
    },
    {
      metric: 'electron.singleTask.*',
      scenario: 'single-task',
      reason: '单任务场景需要模型凭据或 Mock Provider 驱动 agent 运行循环，P1 探针不连接模型。',
    },
  );

  return { metrics, notCollected, details };
}

// 有监听器时 Electron 不会在“所有窗口关闭”时自动退出；生命周期由 finally 中的 app.exit 控制。
app.on('window-all-closed', () => {});

if (typeof app.requestSingleInstanceLock === 'function') {
  // 不请求单实例锁：多个采集进程可能并行/连续启动，避免被已有 Petrel 实例抢占。
}

// 使用独立临时 userData，避免读写用户真实 Petrel 配置/缓存，也避免与正在运行的浏览器实例争抢缓存目录。
const userDataDir = path.join(os.tmpdir(), `petrel-perf-electron-${process.pid}`);
try {
  fs.mkdirSync(userDataDir, { recursive: true });
  app.setPath('userData', userDataDir);
} catch (error) {
  try { console.error('[electron-harness] 设置临时 userData 失败：' + error.message); } catch {}
}

app.whenReady().then(async () => {
  const readyAtMs = process.uptime() * 1000;
  let payload;
  let exitCode = 0;
  try {
    const result = await run(readyAtMs);
    const metrics = { 'electron.startupToReadyMs': { unit: 'ms', value: round(readyAtMs) }, ...result.metrics };
    payload = {
      ok: true,
      durationMs: Date.now() - startedAt,
      environment: {
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
        platform: process.platform,
        arch: process.arch,
        hardwareAcceleration: true,
        backgroundThrottling: true,
        windows: 16,
        display: process.env.DISPLAY || null,
      },
      metrics,
      notCollected: result.notCollected,
      details: result.details,
    };
  } catch (error) {
    exitCode = 1;
    payload = { ok: false, error: error?.stack || String(error), durationMs: Date.now() - startedAt };
  } finally {
    finished = true;
    clearTimeout(killer);
    writeOut(payload);
    try {
      if (payload.ok) console.log(`[electron-harness] ok，${payload.durationMs}ms，指标 ${Object.keys(payload.metrics).length} 项`);
      else console.error('[electron-harness] 失败：' + String(payload.error).slice(0, 300));
    } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
    app.exit(exitCode);
  }
});
