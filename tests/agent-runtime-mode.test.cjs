'use strict';

// P4 降级控制模块（src/main/context/runtime-mode.js）单元测试：纯 Node，无 Electron/定时器依赖。
// 覆盖：初始 normal、持续超标滞后降级、毛刺防抖、0.6× 恢复阈值、阈值/窗口边界、电源信号、
// 手动性能优先、applyDegradeToContextOptions 夹紧与默认值、onEvent 异常隔离、dispose 安全、
// 硬规则恒为 true、require/创建实例/采样零定时器（子进程计数）、可选采样器 start/stop 清理。
//
// 运行：node tests/agent-runtime-mode.test.cjs 或 pnpm test

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { PERF_BUDGET, DEGRADE_ACTIONS } = require('../src/shared/agent-perf-budget');
const {
  RUNTIME_STATES,
  DEGRADE_REASONS,
  REASON_PRIORITY,
  HARD_RULES,
  DEFAULT_THRESHOLDS,
  MIN_EVENT_BUFFER_BYTES,
  percentile95,
  normalizeThresholds,
  createDegradeController,
  applyDegradeToContextOptions,
  createLagSampler,
} = require('../src/main/context/runtime-mode');

const ROOT = path.resolve(__dirname, '..');

function createFakeClock(startAt = 10000) {
  let now = startAt;
  return {
    now: () => now,
    advance(ms) {
      now += ms;
      return now;
    },
    set(value) {
      now = value;
      return now;
    },
  };
}

const FAST = Object.freeze({
  windowSamples: 5,
  minOverSamples: 2,
  sustainMs: 1000,
  recoverMs: 500,
  lagThresholdMs: 20,
  recoverRatio: 0.6,
  bufferFactor: 0.5,
  minEventBufferEntries: 100,
});

// ---------------------------------------------------------------------------
// 1. 默认阈值与契约一致性
// ---------------------------------------------------------------------------

test('默认阈值取自 PERF_BUDGET，硬规则冻结且恒为 true', () => {
  assert.equal(DEFAULT_THRESHOLDS.lagThresholdMs, PERF_BUDGET.mainLoop.eventLoopDelayP95Ms);
  assert.equal(DEFAULT_THRESHOLDS.lagThresholdMs, 20);
  assert.equal(DEFAULT_THRESHOLDS.minOverSamples, PERF_BUDGET.degrade.sustainedSamples);
  assert.equal(DEFAULT_THRESHOLDS.recoverRatio, 0.6);
  assert.equal(DEFAULT_THRESHOLDS.windowSamples, 20);
  assert.equal(DEFAULT_THRESHOLDS.sustainMs, 30000);
  assert.equal(DEFAULT_THRESHOLDS.recoverMs, 30000);
  assert.equal(DEFAULT_THRESHOLDS.bufferFactor, 0.5);
  assert.equal(DEFAULT_THRESHOLDS.minEventBufferEntries, 100);

  assert.ok(Object.isFrozen(HARD_RULES));
  assert.deepEqual(HARD_RULES, {
    safetyGate: true,
    redaction: true,
    confirm: true,
    tokenBudgetCeiling: true,
  });
  // 原因优先级：手动性能优先 > 低电量 > 后台节流 > 高负载 > 事件循环超标
  assert.deepEqual(REASON_PRIORITY, [
    DEGRADE_REASONS.PREFER_PERFORMANCE,
    DEGRADE_REASONS.LOW_POWER,
    DEGRADE_REASONS.BACKGROUND_THROTTLED,
    DEGRADE_REASONS.HEAVY_LOAD,
    DEGRADE_REASONS.EVENT_LOOP_LAG,
  ]);
});

test('normalizeThresholds：非法/越界入参回退或夹紧到安全范围', () => {
  const defaults = normalizeThresholds(undefined);
  assert.equal(defaults.lagThresholdMs, 20);
  assert.equal(defaults.windowSamples, 20);
  assert.equal(defaults.minOverSamples, 3);
  assert.deepEqual(normalizeThresholds(null), defaults);
  assert.deepEqual(normalizeThresholds({ foo: 1 }), defaults);

  const bad = normalizeThresholds({
    lagThresholdMs: -5,
    recoverRatio: 1.5,
    windowSamples: 0,
    minOverSamples: 99,
    sustainMs: -1,
    recoverMs: NaN,
    bufferFactor: 2,
    minEventBufferEntries: 0,
  });
  assert.equal(bad.lagThresholdMs, 20);
  assert.equal(bad.recoverRatio, 0.6);
  assert.equal(bad.windowSamples, 20);
  assert.equal(bad.minOverSamples, 20, 'minOverSamples 不超过 windowSamples');
  assert.equal(bad.sustainMs, 30000);
  assert.equal(bad.recoverMs, 30000);
  assert.equal(bad.bufferFactor, 0.5);
  assert.equal(bad.minEventBufferEntries, 100);

  const clamped = normalizeThresholds({ windowSamples: 3, minOverSamples: 5, minEventBufferEntries: 1e9 });
  assert.equal(clamped.windowSamples, 3);
  assert.equal(clamped.minOverSamples, 3);
  assert.equal(clamped.minEventBufferEntries, PERF_BUDGET.memory.eventRingMaxEntries, '最低条数不超过事件环上限');
  assert.ok(Object.isFrozen(clamped));
});

test('percentile95：窗口 p95 取第 ceil(0.95n) 个（就近取大）', () => {
  assert.equal(percentile95([]), null);
  assert.equal(percentile95([5]), 5);
  assert.equal(percentile95([30, 1, 2, 3, 4]), 30, '5 个样本 p95 = 最大值');
  const twenty = [];
  for (let i = 1; i <= 20; i += 1) twenty.push(i);
  // 20 个样本：ceil(0.95×20)=19 → 第 19 小（索引 18）→ 19
  assert.equal(percentile95(twenty), 19);
  const hundred = [];
  for (let i = 1; i <= 100; i += 1) hundred.push(i);
  assert.equal(percentile95(hundred), 95);
  assert.equal(percentile95([1, NaN, 3, Infinity, 2]), 3);
});

// ---------------------------------------------------------------------------
// 2. 初始状态与 snapshot 字段
// ---------------------------------------------------------------------------

test('初始 normal：snapshot() 暴露完整字段且硬规则完整', () => {
  const clock = createFakeClock(5000);
  const controller = createDegradeController({ now: clock.now });
  const snap = controller.snapshot();

  assert.equal(snap.state, RUNTIME_STATES.NORMAL);
  assert.equal(snap.state, 'normal');
  assert.equal(snap.level, 0);
  assert.equal(snap.reason, null);
  assert.deepEqual(snap.reasons, []);
  assert.equal(snap.preferPerformance, false);
  assert.equal(snap.autoCollect, true);
  assert.equal(snap.bufferFactor, 1);
  assert.equal(snap.diffHistory, true);
  assert.equal(snap.screenshotPrefetch, true);
  assert.equal(snap.since, 5000);
  assert.equal(snap.reasonSince, 5000);
  assert.equal(snap.hardRulesIntact, true);
  assert.equal(snap.hardRules, HARD_RULES);
  assert.ok(Object.isFrozen(snap.hardRules));
  assert.deepEqual(snap.actions, []);
  assert.equal(snap.transitions, 0);
  assert.equal(snap.samplesSeen, 0);
  assert.equal(snap.disposed, false);
  assert.deepEqual(snap.signals.power, { lowPower: false, backgroundThrottled: false, heavyLoad: false });
  assert.equal(snap.signals.lag.p95, null);
  assert.equal(snap.signals.lag.samples, 0);
  assert.equal(snap.signals.lag.sustained, false);
  assert.equal(snap.thresholds.lagThresholdMs, 20);

  // snapshot() 返回值是副本，修改不影响内部状态
  snap.state = 'degraded';
  snap.signals.power.lowPower = true;
  assert.equal(controller.snapshot().state, 'normal');
  assert.equal(controller.snapshot().signals.power.lowPower, false);

  // 控制器未暴露任何关闭硬规则的入口
  const apiKeys = Object.keys(controller).sort();
  assert.deepEqual(apiKeys, ['dispose', 'isDisposed', 'sample', 'setPowerState', 'setPreferPerformance', 'snapshot', 'thresholds']);
});

// ---------------------------------------------------------------------------
// 3. 事件循环延迟：滞后降级 / 毛刺防抖 / 恢复阈值
// ---------------------------------------------------------------------------

test('连续超标样本经 sustainMs 滞后窗口后才降级（默认阈值 20ms / 30s / 20 样本）', () => {
  const clock = createFakeClock(0);
  const controller = createDegradeController({ now: clock.now });

  // 每 1s 一个 30ms 样本（>20ms）。前 2 个样本超标数 <3，不构成“持续超标”。
  controller.sample(30); // t=0，超标 1 个
  assert.equal(controller.snapshot().state, 'normal');
  clock.advance(1000);
  controller.sample(30); // t=1s，超标 2 个
  assert.equal(controller.snapshot().state, 'normal');
  assert.equal(controller.snapshot().signals.lag.p95, 30);

  clock.advance(1000);
  controller.sample(30); // t=2s，超标 3 个 → overSince=2000，开始计时
  let snap = controller.snapshot();
  assert.equal(snap.state, 'normal');
  assert.equal(snap.signals.lag.overSince, 2000);
  assert.equal(snap.signals.lag.p95, 30);

  // t=31s：已持续 29s < 30s，仍不降级
  for (let t = 3000; t <= 31000; t += 1000) {
    clock.set(t);
    controller.sample(30);
  }
  snap = controller.snapshot();
  assert.equal(snap.state, 'normal', '29s 不应降级');
  assert.equal(snap.transitions, 0);

  // t=32s：持续 30s → 降级
  clock.set(32000);
  controller.sample(30);
  snap = controller.snapshot();
  assert.equal(snap.state, 'degraded');
  assert.equal(snap.level, 2);
  assert.equal(snap.reason, 'event-loop-lag');
  assert.deepEqual(snap.reasons, ['event-loop-lag']);
  assert.equal(snap.autoCollect, false);
  assert.equal(snap.bufferFactor, 0.5);
  assert.equal(snap.diffHistory, false);
  assert.equal(snap.screenshotPrefetch, false);
  assert.equal(snap.since, 32000);
  assert.equal(snap.signals.lag.sustained, true);
  assert.equal(snap.hardRulesIntact, true);
  assert.deepEqual(snap.actions, [
    DEGRADE_ACTIONS.pauseAutoCollection,
    DEGRADE_ACTIONS.shrinkBuffers,
    DEGRADE_ACTIONS.disableDiffHistory,
    DEGRADE_ACTIONS.disableScreenshotPrefetch,
  ]);
  assert.equal(snap.transitions, 1);
});

test('短暂毛刺不降级（滞后/防抖）：少量尖峰后恢复低位会重置超标计时', () => {
  const clock = createFakeClock(0);
  const controller = createDegradeController({
    now: clock.now,
    thresholds: { windowSamples: 5, minOverSamples: 2, sustainMs: 30000, recoverMs: 30000 },
  });

  controller.sample(16); // t=0
  clock.set(1000);
  controller.sample(60); // 超标 1 个 <2 → 不算持续超标
  assert.equal(controller.snapshot().signals.lag.overSince, null);
  clock.set(2000);
  controller.sample(60); // 超标 2 个且 p95=60>20 → overSince=2000 开始计时
  let snap = controller.snapshot();
  assert.equal(snap.signals.lag.overSince, 2000);
  assert.equal(snap.signals.lag.overSamples, 2);

  // 连续尖峰到 t=31s（持续 29s < 30s）仍不降级
  for (let t = 3000; t <= 31000; t += 1000) {
    clock.set(t);
    controller.sample(60);
  }
  snap = controller.snapshot();
  assert.equal(snap.state, 'normal', '持续 29s 不应降级');
  assert.equal(snap.transitions, 0);

  // 第 32s 前回落到正常底噪：窗口滚出尖峰后 overSince 重置，不降级
  clock.set(31500);
  for (let i = 0; i < 4; i += 1) controller.sample(16); // 窗口 [60,16,16,16,16] → 超标 1 个
  snap = controller.snapshot();
  assert.equal(snap.signals.lag.overSince, null);
  assert.equal(snap.state, 'normal');

  // 再来一次 7s 尖峰（重新计时），仍不足 30s
  for (let t = 32000; t <= 38000; t += 1000) {
    clock.set(t);
    controller.sample(60);
  }
  // 窗口滚出尖峰后回到正常（仍不降级）
  for (let t = 39000; t <= 44000; t += 1000) {
    clock.set(t);
    controller.sample(16);
  }
  snap = controller.snapshot();
  assert.equal(snap.signals.lag.overSince, null);
  assert.equal(snap.state, 'normal');
  assert.equal(snap.transitions, 0);

  // 时钟前进 2 分钟，但窗口内样本均正常 → 不降级
  clock.advance(120000);
  controller.sample(16);
  controller.sample(16);
  assert.equal(controller.snapshot().state, 'normal');
  assert.equal(controller.snapshot().transitions, 0);
});

test('恢复阈值 0.6×：降级后仅当 p95 ≤ 12ms 且持续 recoverMs 才回到 normal', () => {
  const clock = createFakeClock(0);
  const controller = createDegradeController({ now: clock.now });

  // 先降级（sustainMs=30s）
  for (let t = 0; t <= 32000; t += 1000) {
    clock.set(t);
    controller.sample(30);
  }
  assert.equal(controller.snapshot().state, 'degraded');

  // 15ms：低于 20ms 上限但不低于 0.6×20=12ms → 不恢复
  let t = 33000;
  for (let i = 0; i < 60; i += 1) {
    clock.set(t);
    controller.sample(15);
    t += 1000;
  }
  let snap = controller.snapshot();
  assert.equal(snap.state, 'degraded', '15ms 高于恢复阈值 12ms，不应恢复');
  assert.equal(snap.signals.lag.sustained, true);
  assert.equal(snap.signals.lag.underSince, null);

  // 12ms 恰好等于 0.6×20 → 计入恢复；窗口滚动到 p95 ≤ 12 需要 19 个低样本
  let underAt = null;
  for (let i = 0; i < 60; i += 1) {
    clock.set(t);
    controller.sample(12);
    snap = controller.snapshot();
    if (underAt === null && snap.signals.lag.underSince !== null) underAt = snap.signals.lag.underSince;
    if (snap.state === 'normal') break;
    t += 1000;
  }
  assert.ok(underAt !== null, '应记录恢复起点 underSince');
  snap = controller.snapshot();
  // 19 个低样本后 p95=12（underSince=underAt），持续 30s（30 个样本）后恢复
  assert.equal(snap.state, 'normal');
  assert.equal(snap.reason, null);
  assert.equal(snap.transitions, 2);
  assert.equal(snap.signals.lag.sustained, false);
  assert.equal(snap.autoCollect, true);
  assert.equal(snap.bufferFactor, 1);
  assert.equal(snap.diffHistory, true);
  assert.equal(snap.screenshotPrefetch, true);
  assert.equal(snap.hardRulesIntact, true);
  assert.ok(snap.since > underAt, 'since 应为恢复时刻');
});

test('自定义窗口/持续阈值边界：sustainMs=0 立即降级；windowSamples 决定 p95 所需低样本数', () => {
  // sustainMs=0：首个满足“窗口 p95>20 且超标数≥2”的样本立即降级
  const clockA = createFakeClock(100);
  const a = createDegradeController({
    now: clockA.now,
    thresholds: { windowSamples: 5, minOverSamples: 2, sustainMs: 0, recoverMs: 0 },
  });
  a.sample(25); // 超标 1 个 <2 → 不满足
  assert.equal(a.snapshot().state, 'normal');
  a.sample(25); // 超标 2 个且 p95=25>20 → 立即降级
  assert.equal(a.snapshot().state, 'degraded');
  assert.equal(a.snapshot().reason, 'event-loop-lag');

  // recoverMs=0：p95 ≤ 12 的第一个样本即恢复
  a.sample(5);
  a.sample(5);
  a.sample(5);
  let snap = a.snapshot();
  // 此时窗口 [25,25,5,5,5]，p95 = 25（5 个样本取最大）仍 > 20 → 仍降级
  assert.equal(snap.state, 'degraded');
  a.sample(5); // 窗口 [25,5,5,5,5]：p95 仍为 25（5 个样本取最大），不满足恢复阈值 → 仍降级
  snap = a.snapshot();
  assert.equal(snap.state, 'degraded', '窗口内仍有 1 个 25ms 尖峰时 p95=25 > 12ms 恢复阈值，仍降级');
  a.sample(5); // 窗口 [5,5,5,5,5] → p95=5 ≤ 12 → 立即恢复（recoverMs=0）
  snap = a.snapshot();
  assert.equal(snap.state, 'normal');
  assert.equal(snap.signals.lag.samples, 5, '窗口只保留 windowSamples 个样本');

  // 窗口大小 3：2 个超标样本在 3 样本窗口的 p95 为最大值
  const clockB = createFakeClock(0);
  const b = createDegradeController({
    now: clockB.now,
    thresholds: { windowSamples: 3, minOverSamples: 2, sustainMs: 10, recoverMs: 10 },
  });
  b.sample(30);
  b.sample(30);
  assert.equal(b.snapshot().state, 'normal');
  clockB.advance(10);
  b.sample(30);
  assert.equal(b.snapshot().state, 'degraded');
  assert.equal(b.snapshot().thresholds.windowSamples, 3);

  // 非法样本被忽略（不改变窗口与状态）
  const c = createDegradeController({ now: () => 0, thresholds: FAST });
  for (const bad of [NaN, undefined, null, 'abc', -1, Infinity, {}]) c.sample(bad);
  let snapC = c.snapshot();
  assert.equal(snapC.signals.lag.samples, 0);
  assert.equal(snapC.samplesSeen, 0);
  assert.equal(snapC.state, 'normal');
  c.sample('15'); // 可转数字的字符串按数字处理
  snapC = c.snapshot();
  assert.equal(snapC.samplesSeen, 1);
  assert.equal(snapC.signals.lag.p95, 15);
  // 恰等于上限的样本不算超标（严格大于）
  const d = createDegradeController({ now: () => 0, thresholds: { ...FAST, minOverSamples: 1 } });
  d.sample(20);
  assert.equal(d.snapshot().signals.lag.overSamples, 0);
  d.sample(20.001);
  assert.notEqual(d.snapshot().signals.lag.overSamples, 0);
});

// ---------------------------------------------------------------------------
// 4. 外部电源/负载信号
// ---------------------------------------------------------------------------

test('低电量/后台节流/高负载信号：置 true 立即降级，全部解除后恢复 normal', () => {
  const clock = createFakeClock(1000);
  const controller = createDegradeController({ now: clock.now });

  clock.advance(10);
  let snap = controller.setPowerState({ lowPower: true });
  assert.equal(snap.state, 'degraded');
  assert.equal(snap.level, 1);
  assert.equal(snap.reason, 'low-power');
  assert.deepEqual(snap.reasons, ['low-power']);
  assert.equal(snap.autoCollect, false);
  assert.equal(snap.bufferFactor, 0.5);
  assert.equal(snap.diffHistory, false);
  assert.equal(snap.screenshotPrefetch, false);
  assert.equal(snap.since, 1010);
  assert.equal(snap.hardRulesIntact, true);

  // 未传字段保持原值；再叠加高负载 → reason 仍为 low-power（优先级）
  clock.advance(10);
  snap = controller.setPowerState({ heavyLoad: true });
  assert.equal(snap.state, 'degraded');
  assert.equal(snap.reason, 'low-power');
  assert.deepEqual(snap.reasons, ['low-power', 'heavy-load']);
  assert.equal(snap.signals.power.heavyLoad, true);
  assert.equal(snap.signals.power.lowPower, true);
  assert.equal(snap.signals.power.backgroundThrottled, false);
  assert.equal(snap.reasonSince, 1010, 'reason 未变（仍为优先级最高的 low-power）时 reasonSince 不变');

  // 解除低电量 → reason 变为 heavy-load（仍降级），since 不重置
  clock.advance(10);
  snap = controller.setPowerState({ lowPower: false });
  assert.equal(snap.state, 'degraded');
  assert.equal(snap.reason, 'heavy-load');
  assert.equal(snap.since, 1010);
  assert.equal(snap.reasonSince, 1030);

  // 解除高负载 → normal
  clock.advance(10);
  snap = controller.setPowerState({ heavyLoad: false });
  assert.equal(snap.state, 'normal');
  assert.equal(snap.reason, null);
  assert.deepEqual(snap.reasons, []);
  assert.equal(snap.autoCollect, true);
  assert.equal(snap.since, 1040);
  assert.equal(snap.transitions, 2);

  // 后台节流
  clock.advance(10);
  snap = controller.setPowerState({ backgroundThrottled: true });
  assert.equal(snap.state, 'degraded');
  assert.equal(snap.reason, 'background-throttled');
  assert.equal(snap.level, 1);
  snap = controller.setPowerState({ backgroundThrottled: false });
  assert.equal(snap.state, 'normal');

  // 非布尔字段被忽略；空入参不抛错
  assert.equal(controller.setPowerState({ lowPower: 'yes', other: true }).state, 'normal');
  assert.equal(controller.setPowerState(null).state, 'normal');
  assert.equal(controller.setPowerState(undefined).state, 'normal');
});

// ---------------------------------------------------------------------------
// 5. 手动“性能优先”
// ---------------------------------------------------------------------------

test('setPreferPerformance(true) 立即 degraded 且 reason 正确；关闭后回到自动判定', () => {
  const clock = createFakeClock(2000);
  const controller = createDegradeController({ now: clock.now });

  clock.advance(5);
  let snap = controller.setPreferPerformance(true);
  assert.equal(snap.state, 'degraded');
  assert.equal(snap.reason, 'prefer-performance');
  assert.deepEqual(snap.reasons, ['prefer-performance']);
  assert.equal(snap.level, 1);
  assert.equal(snap.preferPerformance, true);
  assert.equal(snap.autoCollect, false);
  assert.equal(snap.bufferFactor, 0.5);
  assert.equal(snap.diffHistory, false);
  assert.equal(snap.screenshotPrefetch, false);
  assert.equal(snap.since, 2005);
  assert.equal(snap.transitions, 1);
  assert.equal(snap.hardRulesIntact, true);

  // 重复设置 true 不产生额外状态转换
  snap = controller.setPreferPerformance(true);
  assert.equal(snap.transitions, 1);

  // 关闭 → 直接回到 normal（自动判定无其他触发源）
  clock.advance(5);
  snap = controller.setPreferPerformance(false);
  assert.equal(snap.state, 'normal');
  assert.equal(snap.reason, null);
  assert.equal(snap.preferPerformance, false);
  assert.equal(snap.autoCollect, true);
  assert.equal(snap.since, 2010);
  assert.equal(snap.transitions, 2);
  // 非布尔真值按 Boolean 语义处理
  assert.equal(controller.setPreferPerformance(1).state, 'degraded');
  assert.equal(controller.setPreferPerformance(0).state, 'normal');
});

test('性能优先与事件循环超标/电源信号叠加：优先级正确，关闭后保持其余触发源', () => {
  const clock = createFakeClock(0);
  const controller = createDegradeController({
    now: clock.now,
    thresholds: { windowSamples: 5, minOverSamples: 2, sustainMs: 1000, recoverMs: 1000 },
  });

  controller.setPowerState({ heavyLoad: true });
  assert.equal(controller.snapshot().reason, 'heavy-load');
  controller.setPreferPerformance(true);
  let snap = controller.snapshot();
  assert.equal(snap.reason, 'prefer-performance');
  assert.deepEqual(snap.reasons, ['prefer-performance', 'heavy-load']);

  // 事件循环也持续超标
  for (let t = 0; t <= 2000; t += 500) {
    clock.set(t);
    controller.sample(35);
  }
  snap = controller.snapshot();
  assert.equal(snap.level, 2);
  assert.deepEqual(snap.reasons, ['prefer-performance', 'heavy-load', 'event-loop-lag']);

  // 关闭性能优先与高负载 → 仍因事件循环超标保持降级
  controller.setPreferPerformance(false);
  snap = controller.setPowerState({ heavyLoad: false });
  assert.equal(snap.state, 'degraded');
  assert.equal(snap.reason, 'event-loop-lag');
  assert.equal(snap.preferPerformance, false);
  assert.equal(snap.level, 2);
});

// ---------------------------------------------------------------------------
// 6. onEvent 回调与事件类型
// ---------------------------------------------------------------------------

test('onEvent 事件类型：degrade / recover / reason-change / preference / power', () => {
  const clock = createFakeClock(0);
  const events = [];
  const controller = createDegradeController({
    now: clock.now,
    thresholds: { windowSamples: 5, minOverSamples: 2, sustainMs: 100, recoverMs: 100 },
    onEvent: (type, snap) => events.push({ type, state: snap.state, reason: snap.reason }),
  });

  controller.setPreferPerformance(true); // degrade
  controller.setPreferPerformance(true); // 无变化：不触发事件
  controller.setPowerState({ heavyLoad: true }); // degraded 中原因集合变化 → reason-change
  controller.setPreferPerformance(false); // reason 变化（prefer → heavy-load）→ reason-change
  controller.setPowerState({ heavyLoad: false }); // recover
  controller.setPowerState({ lowPower: true }); // degrade
  // 低电量下再叠加 high-load：reason 不变但原因集合变化 → reason-change
  controller.setPowerState({ heavyLoad: true });
  controller.setPowerState({ lowPower: false }); // reason low-power → heavy-load → reason-change

  assert.deepEqual(events, [
    { type: 'degrade', state: 'degraded', reason: 'prefer-performance' },
    { type: 'reason-change', state: 'degraded', reason: 'prefer-performance' },
    { type: 'reason-change', state: 'degraded', reason: 'heavy-load' },
    { type: 'recover', state: 'normal', reason: null },
    { type: 'degrade', state: 'degraded', reason: 'low-power' },
    { type: 'reason-change', state: 'degraded', reason: 'low-power' },
    { type: 'reason-change', state: 'degraded', reason: 'heavy-load' },
  ]);

  // 信号变化但状态/原因无变化（如已在降级中再叠加其他电源信号且 reason 优先级不变）→ power 事件
  const events2 = [];
  const c2 = createDegradeController({ now: clock.now, onEvent: (type, snap) => events2.push([type, snap.state, snap.reason]) });
  c2.setPowerState({ lowPower: true }); // degrade
  c2.setPowerState({ heavyLoad: true }); // reason 不变（low-power）但原因集合变化 → reason-change
  c2.setPreferPerformance(true); // reason prefer-performance，原因集合变化 → reason-change
  c2.setPowerState({ backgroundThrottled: true }); // reason 仍 prefer-performance，原因集合变化 → reason-change
  c2.sample(16); // 正常样本，无事件
  assert.deepEqual(events2, [
    ['degrade', 'degraded', 'low-power'],
    ['reason-change', 'degraded', 'low-power'],
    ['reason-change', 'degraded', 'prefer-performance'],
    ['reason-change', 'degraded', 'prefer-performance'],
  ]);
  // 未产生状态变化时偏好/电源开关本身无事件，但状态机正常
  assert.equal(c2.setPowerState({ heavyLoad: false }).state, 'degraded');
  assert.equal(c2.setPreferPerformance(false).state, 'degraded');
});

test('onEvent 抛错不影响状态机，也不阻止后续事件派发', () => {
  const clock = createFakeClock(0);
  let calls = 0;
  const controller = createDegradeController({
    now: clock.now,
    thresholds: { windowSamples: 5, minOverSamples: 2, sustainMs: 0, recoverMs: 0 },
    onEvent: () => {
      calls += 1;
      throw new Error('consumer boom');
    },
  });

  const snap = controller.setPreferPerformance(true);
  assert.equal(snap.state, 'degraded');
  assert.equal(snap.reason, 'prefer-performance');
  assert.equal(calls, 1);
  assert.equal(controller.snapshot().eventErrors, 1);

  const recovered = controller.setPreferPerformance(false);
  assert.equal(recovered.state, 'normal');
  assert.equal(recovered.transitions, 2);
  assert.equal(recovered.eventErrors, 2);
  assert.equal(calls, 2);

  // 事件循环触发同样不受影响
  controller.sample(40);
  controller.sample(40);
  assert.equal(controller.snapshot().state, 'degraded');
  assert.equal(controller.snapshot().reason, 'event-loop-lag');
  assert.equal(controller.snapshot().eventErrors, 3);

  // 非函数 onEvent 被忽略
  const silent = createDegradeController({ now: clock.now, onEvent: 'not-a-function' });
  assert.equal(silent.setPreferPerformance(true).state, 'degraded');
});

// ---------------------------------------------------------------------------
// 7. dispose 安全
// ---------------------------------------------------------------------------

test('dispose() 后安全：变更方法为空操作、snapshot 可读、不再触发事件、可重复调用', () => {
  const clock = createFakeClock(0);
  let calls = 0;
  const controller = createDegradeController({
    now: clock.now,
    onEvent: () => { calls += 1; },
  });
  controller.setPreferPerformance(true);
  assert.equal(calls, 1);
  const before = controller.snapshot();
  assert.equal(before.state, 'degraded');

  controller.dispose();
  assert.equal(controller.isDisposed(), true);
  controller.dispose(); // 幂等

  const after = controller.snapshot();
  assert.equal(after.disposed, true);
  assert.equal(after.state, 'degraded');
  assert.equal(after.reason, 'prefer-performance');
  assert.equal(after.hardRulesIntact, true);
  assert.equal(after.signals.lag.samples, 0, 'dispose 释放内部样本缓冲');

  // 所有变更方法均安全空操作，不改变状态、不抛错、不再触发 onEvent
  const r1 = controller.sample(999);
  const r2 = controller.setPowerState({ lowPower: true });
  const r3 = controller.setPreferPerformance(false);
  clock.advance(5000);
  controller.dispose();
  assert.equal(r1.disposed, true);
  assert.equal(r2.disposed, true);
  assert.equal(r3.disposed, true);
  assert.equal(controller.snapshot().state, 'degraded');
  assert.equal(controller.snapshot().reason, 'prefer-performance');
  assert.equal(controller.snapshot().transitions, before.transitions);
  assert.equal(calls, 1);
});

// ---------------------------------------------------------------------------
// 8. applyDegradeToContextOptions：默认值、降级系数与上限夹紧
// ---------------------------------------------------------------------------

test('applyDegradeToContextOptions：normal 默认值来自 PERF_BUDGET.memory', () => {
  const options = applyDegradeToContextOptions();
  assert.deepEqual(options, {
    degraded: false,
    reason: null,
    bufferFactor: 1,
    autoCollect: true,
    diffHistory: true,
    screenshotPrefetch: true,
    eventBufferMax: PERF_BUDGET.memory.eventRingMaxEntries,
    eventBufferMaxBytes: PERF_BUDGET.memory.eventRingMaxBytes,
    snapshotCacheTabs: PERF_BUDGET.memory.snapshotLruTabs,
    artifactMaxEntries: PERF_BUDGET.memory.artifactSessionMaxEntries,
    artifactMaxBytes: PERF_BUDGET.memory.artifactSessionMaxBytes,
    consoleLogMaxEntries: PERF_BUDGET.memory.consoleLogMaxEntries,
    networkCaptureMaxRecords: PERF_BUDGET.memory.networkCaptureMaxRecords,
    hardRulesIntact: true,
    hardRules: HARD_RULES,
    actions: [],
  });
  assert.deepEqual(options, applyDegradeToContextOptions({}, null));
  assert.deepEqual(applyDegradeToContextOptions(null, undefined).eventBufferMax, 2000);

  // 正常状态下用户传入的合法缩小值被尊重
  const narrowed = applyDegradeToContextOptions({ eventBufferMax: 800, snapshotCacheTabs: 1, autoCollect: false, diffHistory: false });
  assert.equal(narrowed.eventBufferMax, 800);
  assert.equal(narrowed.snapshotCacheTabs, 1);
  assert.equal(narrowed.autoCollect, false);
  assert.equal(narrowed.diffHistory, false);
  assert.equal(narrowed.screenshotPrefetch, true);
  assert.equal(narrowed.degraded, false);
});

test('applyDegradeToContextOptions：降级按 0.5 系数缩小缓冲/缓存并关闭可选采集', () => {
  const controller = createDegradeController({ now: () => 0 });
  const snap = controller.setPreferPerformance(true);
  assert.equal(snap.state, 'degraded');

  const options = applyDegradeToContextOptions({}, snap);
  assert.equal(options.degraded, true);
  assert.equal(options.reason, 'prefer-performance');
  assert.equal(options.bufferFactor, 0.5);
  assert.equal(options.autoCollect, false);
  assert.equal(options.diffHistory, false);
  assert.equal(options.screenshotPrefetch, false);
  assert.equal(options.eventBufferMax, 1000, '2000 × 0.5');
  assert.equal(options.eventBufferMaxBytes, PERF_BUDGET.memory.eventRingMaxBytes / 2);
  assert.equal(options.snapshotCacheTabs, 1, '2 × 0.5 → 1');
  assert.equal(options.artifactMaxEntries, 10, '20 × 0.5');
  assert.equal(options.artifactMaxBytes, PERF_BUDGET.memory.artifactSessionMaxBytes / 2);
  assert.equal(options.consoleLogMaxEntries, 250, '500 × 0.5');
  assert.equal(options.networkCaptureMaxRecords, 50, '100 × 0.5');
  assert.equal(options.hardRulesIntact, true);
  assert.equal(options.hardRules, HARD_RULES);
  assert.deepEqual(options.actions, [
    DEGRADE_ACTIONS.pauseAutoCollection,
    DEGRADE_ACTIONS.shrinkBuffers,
    DEGRADE_ACTIONS.disableDiffHistory,
    DEGRADE_ACTIONS.disableScreenshotPrefetch,
  ]);

  // 事件循环降级同样生效
  const lagController = createDegradeController({ now: () => 0, thresholds: { windowSamples: 3, minOverSamples: 1, sustainMs: 0 } });
  const lagSnap = lagController.sample(45);
  const lagOptions = applyDegradeToContextOptions({}, lagSnap);
  assert.equal(lagOptions.degraded, true);
  assert.equal(lagOptions.reason, 'event-loop-lag');
  assert.equal(lagOptions.eventBufferMax, 1000);
  assert.equal(lagOptions.screenshotPrefetch, false);
});

test('applyDegradeToContextOptions：入参越界被夹紧到契约上限/下限（正常与降级都一样）', () => {
  const controller = createDegradeController({ now: () => 0 });
  const degradedSnap = controller.setPreferPerformance(true);
  const normalSnap = controller.setPreferPerformance(false);

  const huge = {
    eventBufferMax: 999999,
    eventBufferMaxBytes: 999 * 1024 * 1024,
    snapshotCacheTabs: 8,
    artifactMaxEntries: 500,
    artifactMaxBytes: 999 * 1024 * 1024,
    consoleLogMaxEntries: 100000,
    networkCaptureMaxRecords: 100000,
  };
  const normal = applyDegradeToContextOptions(huge, normalSnap);
  assert.equal(normal.eventBufferMax, 2000);
  assert.equal(normal.eventBufferMaxBytes, PERF_BUDGET.memory.eventRingMaxBytes);
  assert.equal(normal.snapshotCacheTabs, 2);
  assert.equal(normal.artifactMaxEntries, 20);
  assert.equal(normal.artifactMaxBytes, PERF_BUDGET.memory.artifactSessionMaxBytes);
  assert.equal(normal.consoleLogMaxEntries, 500);
  assert.equal(normal.networkCaptureMaxRecords, 100);

  const degraded = applyDegradeToContextOptions(huge, degradedSnap);
  assert.equal(degraded.eventBufferMax, 1000, '越界入参先夹紧到 2000 再 × 0.5');
  assert.equal(degraded.eventBufferMaxBytes, PERF_BUDGET.memory.eventRingMaxBytes / 2);
  assert.equal(degraded.snapshotCacheTabs, 1);
  assert.equal(degraded.artifactMaxEntries, 10);
  assert.equal(degraded.artifactMaxBytes, PERF_BUDGET.memory.artifactSessionMaxBytes / 2);
  assert.equal(degraded.consoleLogMaxEntries, 250);
  assert.equal(degraded.networkCaptureMaxRecords, 50);

  // 极小入参：降级不低于下限（事件缓冲 ≥100 条、字节 ≥256KB、缓存/条目 ≥1）
  const tiny = {
    eventBufferMax: 50,
    eventBufferMaxBytes: 1024,
    snapshotCacheTabs: 0,
    artifactMaxEntries: 1,
    artifactMaxBytes: 1024,
    consoleLogMaxEntries: 1,
    networkCaptureMaxRecords: 1,
  };
  const tinyNormal = applyDegradeToContextOptions(tiny, normalSnap);
  assert.equal(tinyNormal.eventBufferMax, 50);
  assert.equal(tinyNormal.eventBufferMaxBytes, MIN_EVENT_BUFFER_BYTES);
  assert.equal(tinyNormal.snapshotCacheTabs, 1);
  assert.equal(tinyNormal.artifactMaxEntries, 1);
  assert.equal(tinyNormal.artifactMaxBytes, MIN_EVENT_BUFFER_BYTES);
  assert.equal(tinyNormal.consoleLogMaxEntries, 1);
  assert.equal(tinyNormal.networkCaptureMaxRecords, 1);

  const tinyDegraded = applyDegradeToContextOptions(tiny, degradedSnap);
  assert.equal(tinyDegraded.eventBufferMax, 100, '降级最低 100 条');
  assert.equal(tinyDegraded.eventBufferMaxBytes, MIN_EVENT_BUFFER_BYTES);
  assert.equal(tinyDegraded.snapshotCacheTabs, 1);
  assert.equal(tinyDegraded.artifactMaxEntries, 1);
  assert.equal(tinyDegraded.artifactMaxBytes, MIN_EVENT_BUFFER_BYTES);
  assert.equal(tinyDegraded.consoleLogMaxEntries, 1);
  assert.equal(tinyDegraded.networkCaptureMaxRecords, 1);

  // 介于下限与系数之间：100×0.5=50 → 抬回 100；150×0.5=75 → 抬回 100；300×0.5=150
  assert.equal(applyDegradeToContextOptions({ eventBufferMax: 100 }, degradedSnap).eventBufferMax, 100);
  assert.equal(applyDegradeToContextOptions({ eventBufferMax: 150 }, degradedSnap).eventBufferMax, 100);
  assert.equal(applyDegradeToContextOptions({ eventBufferMax: 300 }, degradedSnap).eventBufferMax, 150);

  // 非法数值回退默认值；自定义 bufferFactor/minEventBufferEntries 生效
  assert.equal(applyDegradeToContextOptions({ eventBufferMax: 'abc' }, degradedSnap).eventBufferMax, 1000);
  const strict = createDegradeController({ now: () => 0, thresholds: { bufferFactor: 0.25, minEventBufferEntries: 200 } });
  const strictSnap = strict.setPreferPerformance(true);
  const strictOptions = applyDegradeToContextOptions({}, strictSnap);
  assert.equal(strictOptions.bufferFactor, 0.25);
  assert.equal(strictOptions.eventBufferMax, Math.max(200, Math.floor(2000 * 0.25)));
  assert.equal(strictOptions.artifactMaxEntries, 5);
  assert.equal(strictOptions.snapshotCacheTabs, 1, '不低于 1');

  // snapshot 不是对象时按正常处理
  assert.equal(applyDegradeToContextOptions({}, 'degraded').degraded, false);
  assert.equal(applyDegradeToContextOptions({}, { state: 'degraded' }).degraded, true, '仅凭 state=degraded 也识别为降级');
  assert.equal(applyDegradeToContextOptions({}, { state: 'degraded' }).bufferFactor, 1, '缺少合法 bufferFactor 时系数回退 1（不放大）');
});

// ---------------------------------------------------------------------------
// 9. 空闲零定时器 / 无句柄泄漏（子进程计数）
// ---------------------------------------------------------------------------

test('require + 创建控制器 + 采样/降级/恢复/dispose 全程零定时器、零残留句柄', () => {
  const script = `
    let timers = 0;
    const counts = { timeout: 0, interval: 0, immediate: 0 };
    const realSetTimeout = global.setTimeout;
    const realSetInterval = global.setInterval;
    const realSetImmediate = global.setImmediate;
    global.setTimeout = (...args) => { timers += 1; counts.timeout += 1; return realSetTimeout(...args); };
    global.setInterval = (...args) => { timers += 1; counts.interval += 1; return realSetInterval(...args); };
    global.setImmediate = (...args) => { timers += 1; counts.immediate += 1; return realSetImmediate(...args); };

    let now = 0;
    const mod = require(${JSON.stringify(path.join(ROOT, 'src/main/context/runtime-mode.js'))});
    const timersAfterRequire = timers;
    const handlesAfterRequire = process.getActiveResourcesInfo().filter(n => n === 'Timeout' || n === 'Interval').length;
    const samplerDefault = mod.createLagSampler();
    const samplerIdleActive = samplerDefault.isActive();
    const timersAfterSamplerCreate = timers;

    const controller = mod.createDegradeController({
      now: () => now,
      thresholds: { windowSamples: 5, minOverSamples: 2, sustainMs: 1000, recoverMs: 500 },
    });
    const controller2 = mod.createDegradeController({ now: () => now });
    let snap;
    for (let t = 0; t <= 2000; t += 500) { now = t; snap = controller.sample(35); }
    const degraded = snap.state;
    controller.setPowerState({ heavyLoad: true });
    controller.setPreferPerformance(true);
    controller.setPowerState({ heavyLoad: false });
    controller.setPreferPerformance(false);
    for (let t = 2500; t <= 9000; t += 500) { now = t; snap = controller.sample(5); }
    const recovered = snap.state;
    mod.applyDegradeToContextOptions({}, snap);
    controller.dispose();
    controller2.dispose();

    const timersAfterAll = timers;
    const handlesAfterAll = process.getActiveResourcesInfo().filter(n => n === 'Timeout' || n === 'Interval').length;
    process.stdout.write(JSON.stringify({
      timersAfterRequire,
      handlesAfterRequire,
      samplerIdleActive,
      timersAfterSamplerCreate,
      degraded,
      recovered,
      timersAfterAll,
      handlesAfterAll,
    }));
  `;
  const output = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: ROOT });
  const result = JSON.parse(output);
  assert.equal(result.timersAfterRequire, 0, 'require 模块不得创建定时器');
  assert.equal(result.handlesAfterRequire, 0);
  assert.equal(result.samplerIdleActive, false, '采样器默认不启动');
  assert.equal(result.timersAfterSamplerCreate, 0, '创建采样器实例不得创建定时器');
  assert.equal(result.degraded, 'degraded');
  assert.equal(result.recovered, 'normal');
  assert.equal(result.timersAfterAll, 0, '采样/降级/恢复/dispose 全程不得创建定时器');
  assert.equal(result.handlesAfterAll, 0, '不得残留 Timeout/Interval 句柄');
});

test('createLagSampler：仅显式 start() 才启用 unref 的采样定时器，stop()/dispose() 清理干净', async () => {
  const sampler = createLagSampler({ intervalMs: 20, resolutionMs: 1 });
  assert.equal(sampler.isActive(), false);
  assert.deepEqual(sampler.stats(), { active: false, intervalMs: 20, resolutionMs: 1, emitted: 0, disposed: false });
  assert.throws(() => sampler.start(), TypeError, 'onSample 必须为函数');
  assert.equal(sampler.isActive(), false, 'start 参数非法时不启动');

  // 统计 setInterval / clearInterval：验证只有 start() 才创建定时器、创建后 unref、stop() 清理。
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  const created = [];
  const cleared = [];
  global.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    created.push(handle);
    return handle;
  };
  global.clearInterval = handle => {
    cleared.push(handle);
    return realClearInterval(handle);
  };

  try {
    const samples = [];
    assert.equal(sampler.start((p95Ms, sample) => samples.push({ p95Ms, sample })), true);
    assert.equal(sampler.isActive(), true);
    assert.equal(sampler.start(() => {}), false, '重复 start 返回 false');
    assert.equal(created.length, 1, 'start() 创建 1 个采样定时器');
    assert.equal(typeof created[0].hasRef, 'function');
    assert.equal(created[0].hasRef(), false, '采样定时器必须 unref()，不阻止进程退出');

    await new Promise(resolve => setTimeout(resolve, 90));
    assert.ok(samples.length >= 1, '应至少产生一次采样');
    assert.ok(Number.isFinite(samples[0].p95Ms));
    assert.ok(samples[0].sample && Number.isFinite(samples[0].sample.count));
    assert.ok(sampler.stats().emitted >= 1);

    sampler.stop();
    assert.equal(sampler.isActive(), false);
    assert.equal(cleared.length, 1, 'stop() 清理采样定时器');
    assert.equal(cleared[0], created[0]);

    // 回调抛错不影响采样器继续运行
    assert.equal(sampler.start(() => { throw new Error('consumer boom'); }), true);
    await new Promise(resolve => setTimeout(resolve, 60));
    const emittedAfterThrow = sampler.stats().emitted;
    sampler.stop();
    assert.ok(emittedAfterThrow >= 1, '回调异常后采样器仍应继续计数');
    assert.equal(created.length, 2);
    assert.equal(cleared.length, 2);

    // dispose 终止采样器；之后 start 返回 false，重复 stop/dispose 安全
    assert.equal(sampler.start(() => {}), true);
    sampler.dispose();
    assert.equal(sampler.isActive(), false);
    assert.equal(sampler.stats().disposed, true);
    assert.equal(created.length, 3);
    assert.equal(cleared.length, 3);
    assert.equal(sampler.start(() => {}), false, 'dispose 后不可再启动');
    sampler.stop();
    sampler.dispose();
    assert.equal(created.length, 3, 'dispose 后不再创建定时器');
  } finally {
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
  }

  // 非正/过小间隔回退默认值
  const fallback = createLagSampler({ intervalMs: 1, resolutionMs: 0 });
  assert.equal(fallback.stats().intervalMs, 1000);
  assert.equal(fallback.stats().resolutionMs, 10);
  assert.equal(createLagSampler(null).stats().intervalMs, 1000);
  fallback.dispose();
});
