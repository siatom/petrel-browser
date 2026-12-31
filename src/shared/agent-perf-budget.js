'use strict';

// 性能预算契约（2.6 冻结口径）。P1 基线采集、P2 采集层、P3 热路径、P4 门禁共用。
// 数值为“标准模式”默认上限；严格/低配模式下自动收紧（见 MODE_OVERRIDES）。

const PERF_BUDGET = Object.freeze({
  // 空闲（侧栏关闭或打开但无任务）
  idle: Object.freeze({
    timerCount: 0,          // Agent 相关定时器数必须为 0
    listenerCount: 0,       // Agent 相关残留监听必须为 0
    rssDeltaMB: 15,         // 额外内存（RSS 增量）上限
    cpuPercent: 0,          // 额外 CPU ≈ 0
  }),

  // 启动路径
  startup: Object.freeze({
    loadDeltaMs: 30,        // 加载 agent/ai 模块冷启动增量
  }),

  // 页面加载影响
  pageLoad: Object.freeze({
    fcpLcpDeltaMs: 20,      // 未启用 AI 时零注入
  }),

  // 页面内脚本（快照/元素扫描）
  pageScript: Object.freeze({
    p95Ms: 50,
    maxElements: 80,        // 可交互元素上限
  }),

  // 主进程事件循环
  mainLoop: Object.freeze({
    eventLoopDelayP95Ms: 20,
    maxSyncTaskMs: 50,
  }),

  // 请求预处理（脱敏 + 估算 + 裁剪 + 序列化）
  preprocess: Object.freeze({
    buildRequestP95Ms: 30,
  }),

  // 工具本地开销（不含网络/页面往返）
  toolLocal: Object.freeze({
    p95Ms: 20,
  }),

  // 交互
  interaction: Object.freeze({
    inpMs: 200,
    streamMinFps: 55,
  }),

  // 截图（A5）
  screenshot: Object.freeze({
    p95Ms: 300,
    maxBytes: 300 * 1024,   // 压缩后视口截图 ≤ 300KB
  }),

  // 常驻采集与缓存上限
  memory: Object.freeze({
    eventRingMaxEntries: 2000,
    eventRingMaxBytes: 5 * 1024 * 1024,
    snapshotLruTabs: 2,
    artifactSessionMaxEntries: 20,
    artifactSessionMaxBytes: 2 * 1024 * 1024,
    consoleLogMaxEntries: 500,
    networkCaptureMaxRecords: 100,
    auditMaxEntries: 2000,
  }),

  // 节流/合批
  throttle: Object.freeze({
    eventBatchMs: 250,      // 高频事件合批
    streamFlushMs: 80,      // 流式增量合批（现有 flushDelta）
  }),

  // 自动降级（PF8）
  degrade: Object.freeze({
    eventLoopDelaySustainedMs: 20,
    sustainedSamples: 3,
  }),

  // 基线采集与门禁容差
  measurement: Object.freeze({
    baselineRuns: 3,
    baselineMaxVariance: 0.15, // 同一构建重复 3 次关键指标变异 ≤15%
    regressionMaxRatio: 0.10,  // 相对基线劣化 >10% 即失败
    warmupRuns: 1,
  }),

  // 基线必须覆盖的场景
  scenarios: Object.freeze(['idle', 'sidebar-open', 'single-task', '16-tabs', 'long-page']),
});

// 严格模式 / 低配模式的收紧系数与覆盖值
const PERF_MODE_OVERRIDES = Object.freeze({
  strict: Object.freeze({
    eventRingMaxEntries: 500,
    snapshotLruTabs: 1,
    consoleLogMaxEntries: 200,
    networkCaptureMaxRecords: 50,
    artifactSessionMaxBytes: 1 * 1024 * 1024,
    autoCollection: false,
    diffHistory: false,
    screenshotPrefetch: false,
  }),
  lowSpec: Object.freeze({
    eventRingMaxEntries: 500,
    snapshotLruTabs: 1,
    consoleLogMaxEntries: 200,
    networkCaptureMaxRecords: 50,
    autoCollection: false,
    diffHistory: false,
    screenshotPrefetch: false,
  }),
});

// 性能优先 / 自动降级的动作开关（P4 / S13）
const DEGRADE_ACTIONS = Object.freeze({
  pauseAutoCollection: 'pause-auto-collection',
  shrinkBuffers: 'shrink-buffers',
  disableDiffHistory: 'disable-diff-history',
  disableScreenshotPrefetch: 'disable-screenshot-prefetch',
});

module.exports = { PERF_BUDGET, PERF_MODE_OVERRIDES, DEGRADE_ACTIONS };
