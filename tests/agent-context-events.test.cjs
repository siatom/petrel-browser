const assert = require('node:assert');
const {
  AGENT_EVENTS,
  EVENT_CATEGORIES,
  HIGH_FREQUENCY_EVENTS,
  isHighFrequencyEvent,
  estimateEventBytes,
  createEventBus,
  getAgentEvents,
  agentEvents,
  resetAgentEvents,
} = require('../src/main/context/events');
const { PERF_BUDGET } = require('../src/shared/agent-perf-budget');
const {
  DATA_LEVELS,
  COST_TIERS,
  validateProvider,
  createProviderRegistry,
} = require('../src/main/context/providers');

function createFakeClock(startAt = 1000) {
  let now = startAt;
  let nextId = 1;
  const timers = new Map();
  const calls = { set: 0, clear: 0, unref: 0 };
  const delays = [];
  return {
    now: () => now,
    setTimer(fn, ms) {
      calls.set += 1;
      delays.push(ms);
      const id = nextId++;
      timers.set(id, { fn, ms });
      return {
        id,
        ms,
        unref() { calls.unref += 1; },
      };
    },
    clearTimer(handle) {
      calls.clear += 1;
      timers.delete(handle.id);
    },
    pending() { return timers.size; },
    fire() {
      const due = [...timers.values()];
      timers.clear();
      for (const timer of due) timer.fn();
    },
    calls,
    delays,
    advance(ms) { now += ms; },
  };
}

function createBus(clock, options = {}) {
  return createEventBus({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...options,
  });
}

function testConstants() {
  assert.strictEqual(AGENT_EVENTS.NAVIGATION_START, 'navigation:start');
  assert.strictEqual(AGENT_EVENTS.NAVIGATION_FINISH, 'navigation:finish');
  assert.strictEqual(AGENT_EVENTS.DOM_READY, 'dom:ready');
  assert.strictEqual(AGENT_EVENTS.TITLE_UPDATE, 'title:update');
  assert.strictEqual(AGENT_EVENTS.NETWORK_REQUEST, 'network:request');
  assert.strictEqual(AGENT_EVENTS.CONSOLE_MESSAGE, 'console:message');
  assert.strictEqual(AGENT_EVENTS.TAB_ACTIVATE, 'tab:activate');
  assert.strictEqual(AGENT_EVENTS.TAB_CREATE, 'tab:create');
  assert.strictEqual(AGENT_EVENTS.TAB_CLOSE, 'tab:close');
  assert.strictEqual(AGENT_EVENTS.TAB_SLEEP, 'tab:sleep');
  assert.strictEqual(AGENT_EVENTS.TAB_WAKE, 'tab:wake');
  assert.strictEqual(AGENT_EVENTS.DOWNLOAD_START, 'download:start');
  assert.strictEqual(AGENT_EVENTS.DOWNLOAD_DONE, 'download:done');
  assert.strictEqual(AGENT_EVENTS.WINDOW_FOCUS, 'window:focus');
  assert.strictEqual(Object.keys(AGENT_EVENTS).length, 14);
  assert.ok(Object.isFrozen(AGENT_EVENTS));

  // 分类覆盖全部事件，且每个事件恰属一类。
  const categorized = Object.values(EVENT_CATEGORIES).flat();
  assert.deepStrictEqual([...categorized].sort(), Object.values(AGENT_EVENTS).sort());

  // 高频事件集合。
  assert.ok(Array.isArray(HIGH_FREQUENCY_EVENTS));
  assert.ok(isHighFrequencyEvent('network:request'));
  assert.ok(isHighFrequencyEvent('console:message'));
  assert.ok(!isHighFrequencyEvent('tab:close'));
  assert.ok(!isHighFrequencyEvent('unknown:event'));

  // 字节估算：不依赖 JSON.stringify，循环引用安全，字符串按 2 字节/字符近似。
  assert.ok(estimateEventBytes('title:update', { title: 'abc' }) > estimateEventBytes('title:update', { title: 'a' }));
  const circular = { a: 'x' };
  circular.self = circular;
  assert.ok(estimateEventBytes('console:message', circular) > 0);
  assert.ok(estimateEventBytes('tab:close', undefined) > 0);
}

function testLazyActivationAndDefaults() {
  const clock = createFakeClock();
  const bus = createBus(clock);

  // 默认值与性能预算契约一致。
  assert.strictEqual(bus.maxEntries, PERF_BUDGET.memory.eventRingMaxEntries);
  assert.strictEqual(bus.maxEntries, 2000);
  assert.strictEqual(bus.maxBytes, PERF_BUDGET.memory.eventRingMaxBytes);
  assert.strictEqual(bus.maxBytes, 5 * 1024 * 1024);
  assert.strictEqual(bus.batchMs, PERF_BUDGET.throttle.eventBatchMs);
  assert.strictEqual(bus.batchMs, 250);

  // 无订阅者：publish 立即返回，不分配缓冲、不启动定时器、不估算字节。
  assert.strictEqual(bus.publish(AGENT_EVENTS.TAB_CREATE, { tabId: 1, url: 'https://example.com/' }), false);
  let stats = bus.stats();
  assert.strictEqual(stats.subscribers, 0);
  assert.strictEqual(stats.active, false);
  assert.strictEqual(stats.buffered, 0);
  assert.strictEqual(stats.bytes, 0);
  assert.strictEqual(stats.dropped, 0);
  assert.strictEqual(stats.timerActive, false);
  assert.strictEqual(clock.calls.set, 0);
  assert.strictEqual(clock.pending(), 0);

  // 首个订阅者才激活环形缓冲；订阅本身不启动定时器。
  const batches = [];
  let handlerCalls = 0;
  const off = bus.subscribe('*', batch => {
    handlerCalls += 1;
    batches.push(batch);
  });
  stats = bus.stats();
  assert.strictEqual(stats.active, true);
  assert.strictEqual(stats.subscribers, 1);
  assert.strictEqual(stats.timerActive, false);
  assert.strictEqual(clock.calls.set, 0);

  // publish 只入队 + 置脏：首条事件才排定唯一一个合批定时器（unref）。
  assert.strictEqual(bus.publish(AGENT_EVENTS.TAB_CREATE, { tabId: 1, url: 'https://example.com/' }), true);
  assert.strictEqual(bus.publish(AGENT_EVENTS.TAB_ACTIVATE, { tabId: 1 }), true);
  clock.advance(10);
  assert.strictEqual(bus.publish(AGENT_EVENTS.TITLE_UPDATE, { tabId: 1, title: 'Example' }), true);
  stats = bus.stats();
  assert.strictEqual(stats.buffered, 3);
  assert.strictEqual(stats.timerActive, true);
  assert.strictEqual(stats.timerSchedules, 1);
  assert.strictEqual(stats.dirty, true);
  assert.strictEqual(clock.calls.set, 1);
  assert.strictEqual(clock.calls.unref, 1);
  assert.strictEqual(clock.pending(), 1);
  assert.deepStrictEqual(clock.delays, [250]);
  assert.strictEqual(handlerCalls, 0);

  // 定时器到点：按发布顺序一次性合批派发。
  clock.fire();
  assert.strictEqual(handlerCalls, 1);
  assert.strictEqual(batches.length, 1);
  assert.deepStrictEqual(batches[0].map(event => event.type), [
    AGENT_EVENTS.TAB_CREATE, AGENT_EVENTS.TAB_ACTIVATE, AGENT_EVENTS.TITLE_UPDATE,
  ]);
  assert.deepStrictEqual(batches[0][0].payload, { tabId: 1, url: 'https://example.com/' });
  assert.strictEqual(batches[0][0].at, 1000);
  assert.strictEqual(batches[0][2].at, 1010);
  assert.ok(batches[0][0].seq < batches[0][1].seq && batches[0][1].seq < batches[0][2].seq);
  stats = bus.stats();
  assert.strictEqual(stats.timerActive, false);
  assert.strictEqual(stats.flushedBatches, 1);
  assert.strictEqual(stats.dispatched, 3);

  // 派发后环形缓冲仍保留历史最近事件（供快照层读取），但不再置脏。
  assert.strictEqual(stats.buffered, 3);
  assert.strictEqual(stats.dirty, false);
  assert.strictEqual(bus.recent()[0].type, AGENT_EVENTS.TAB_CREATE);

  // 最后一个订阅者取消：立即停表、清空缓冲、复位状态。
  off();
  stats = bus.stats();
  assert.strictEqual(stats.subscribers, 0);
  assert.strictEqual(stats.active, false);
  assert.strictEqual(stats.buffered, 0);
  assert.strictEqual(stats.bytes, 0);
  assert.strictEqual(stats.dropped, 0);
  assert.strictEqual(stats.timerActive, false);
  assert.strictEqual(stats.dirty, false);
  assert.strictEqual(clock.pending(), 0);
  off(); // 取消订阅幂等
  assert.strictEqual(bus.publish(AGENT_EVENTS.TAB_CLOSE, { tabId: 1 }), false);
  assert.strictEqual(clock.calls.set, 1);
}

function testSubscribeSemanticsAndOrdering() {
  const clock = createFakeClock();
  const bus = createBus(clock);
  assert.throws(() => bus.subscribe('*', null), TypeError);
  assert.throws(() => bus.subscribe('', () => {}), TypeError);
  assert.throws(() => bus.subscribe([], () => {}), TypeError);
  assert.throws(() => bus.subscribe([123], () => {}), TypeError);

  const navBatches = [];
  const allBatches = [];
  const titleBatches = [];
  const offNav = bus.subscribe([AGENT_EVENTS.NAVIGATION_START, AGENT_EVENTS.NAVIGATION_FINISH], batch => navBatches.push(batch));
  const offAll = bus.subscribe('*', batch => allBatches.push(batch));
  const offTitle = bus.subscribe(AGENT_EVENTS.TITLE_UPDATE, batch => titleBatches.push(batch));
  assert.strictEqual(bus.subscriberCount(), 3);

  bus.publish(AGENT_EVENTS.NAVIGATION_START, { tabId: 2, url: 'https://a.test/' });
  bus.publish(AGENT_EVENTS.TITLE_UPDATE, { tabId: 2, title: 'A' });
  bus.publish(AGENT_EVENTS.NAVIGATION_FINISH, { tabId: 2, url: 'https://a.test/', title: 'A' });
  bus.publish(AGENT_EVENTS.TAB_CLOSE, { tabId: 3 });

  // 手动 flush：立即合批并取消等待中的定时器。
  assert.strictEqual(bus.stats().timerActive, true);
  bus.flush();
  assert.strictEqual(bus.stats().timerActive, false);
  assert.strictEqual(clock.pending(), 0);
  assert.strictEqual(clock.calls.clear, 1);
  assert.deepStrictEqual(navBatches.map(batch => batch.map(event => event.type)), [[
    AGENT_EVENTS.NAVIGATION_START, AGENT_EVENTS.NAVIGATION_FINISH,
  ]]);
  assert.deepStrictEqual(titleBatches.map(batch => batch.map(event => event.type)), [[AGENT_EVENTS.TITLE_UPDATE]]);
  assert.deepStrictEqual(allBatches[0].map(event => event.type), [
    AGENT_EVENTS.NAVIGATION_START, AGENT_EVENTS.TITLE_UPDATE, AGENT_EVENTS.NAVIGATION_FINISH, AGENT_EVENTS.TAB_CLOSE,
  ]);

  // 取消一个订阅者不影响其他订阅者。
  offNav();
  assert.strictEqual(bus.subscriberCount(), 2);
  bus.publish(AGENT_EVENTS.NAVIGATION_START, { tabId: 2 });
  clock.fire();
  assert.strictEqual(navBatches.length, 1);
  assert.strictEqual(allBatches.length, 2);
  assert.strictEqual(titleBatches.length, 1);

  // 全部取消后回到惰性状态。
  offAll();
  offTitle();
  assert.strictEqual(bus.subscriberCount(), 0);
  const stats = bus.stats();
  assert.strictEqual(stats.active, false);
  assert.strictEqual(stats.buffered, 0);
  assert.strictEqual(stats.timerActive, false);
  assert.strictEqual(clock.pending(), 0);

  // 取消订阅幂等。
  offNav();
  offAll();
}

function testSubscriberErrorIsolation() {
  const clock = createFakeClock();
  const reported = [];
  const bus = createBus(clock, { onError: (error, batch) => reported.push({ message: error.message, size: batch.length }) });
  const received = [];
  bus.subscribe('*', () => { throw new Error('boom-subscriber'); });
  const off = bus.subscribe([AGENT_EVENTS.NETWORK_REQUEST], batch => received.push(batch));
  bus.publish(AGENT_EVENTS.NETWORK_REQUEST, { url: 'https://a.test/1' });
  bus.publish(AGENT_EVENTS.NETWORK_REQUEST, { url: 'https://a.test/2' });
  bus.flush();
  assert.strictEqual(received.length, 1);
  assert.strictEqual(received[0].length, 2);
  let stats = bus.stats();
  assert.strictEqual(stats.errors, 1);
  assert.strictEqual(stats.lastError, 'boom-subscriber');
  assert.deepStrictEqual(reported, [{ message: 'boom-subscriber', size: 2 }]);
  assert.strictEqual(stats.flushedBatches, 1);
  off();
  bus.dispose();

  // 未注入 onError 时错误信息进入 stats 且输出到 console.error，不被吞掉。
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const plain = createBus(createFakeClock());
    plain.subscribe('*', () => { throw new Error('visible-error'); });
    plain.publish(AGENT_EVENTS.TAB_CLOSE, { tabId: 9 });
    plain.flush();
    stats = plain.stats();
    assert.strictEqual(stats.errors, 1);
    assert.strictEqual(stats.lastError, 'visible-error');
    assert.ok(logged.some(line => line.includes('visible-error')));
    plain.dispose();
  } finally {
    console.error = originalError;
  }
}

function testRingLimits() {
  const clock = createFakeClock();
  const bus = createBus(clock, { maxEntries: 5, maxBytes: 1024 * 1024 });
  const seen = [];
  const off = bus.subscribe('*', batch => seen.push(...batch));
  for (let i = 1; i <= 8; i += 1) bus.publish('tick', { i });
  let stats = bus.stats();
  assert.strictEqual(stats.buffered, 5);
  assert.strictEqual(stats.dropped, 3);
  assert.ok(stats.bytes > 0 && stats.bytes <= 1024 * 1024);
  assert.deepStrictEqual(bus.recent().map(event => event.payload.i), [4, 5, 6, 7, 8]);
  assert.deepStrictEqual(bus.recent('*', 2).map(event => event.payload.i), [7, 8]);
  bus.flush();
  assert.deepStrictEqual(seen.map(event => event.payload.i), [4, 5, 6, 7, 8]);
  assert.strictEqual(bus.stats().flushedBatches, 1);
  off();
  stats = bus.stats();
  assert.strictEqual(stats.buffered, 0);
  assert.strictEqual(stats.bytes, 0);
  assert.strictEqual(stats.dropped, 0);
  assert.strictEqual(stats.active, false);

  // maxBytes 驱逐：每次 publish 后字节数始终不超过上限，最旧事件被淘汰。
  const bytesClock = createFakeClock();
  const bounded = createBus(bytesClock, { maxEntries: 100, maxBytes: 500 });
  const offBounded = bounded.subscribe('*', () => {});
  for (let i = 0; i < 6; i += 1) {
    bounded.publish('blob', 'x'.repeat(100));
    assert.ok(bounded.stats().bytes <= 500);
  }
  stats = bounded.stats();
  assert.ok(stats.dropped > 0);
  assert.ok(stats.buffered >= 1 && stats.buffered < 6);
  assert.strictEqual(bounded.recent().length, stats.buffered);
  assert.ok(bounded.recent().every(event => event.payload === 'x'.repeat(100)));
  // 单条事件超过 maxBytes：自身被驱逐、缓冲归零、不排定时器。
  const tinyClock = createFakeClock();
  const tiny = createBus(tinyClock, { maxEntries: 10, maxBytes: 64 });
  const offTiny = tiny.subscribe('*', () => {});
  assert.strictEqual(tiny.publish('blob', 'y'.repeat(1000)), false);
  assert.strictEqual(tiny.stats().buffered, 0);
  assert.strictEqual(tiny.stats().dropped, 1);
  assert.strictEqual(tiny.stats().timerActive, false);
  assert.strictEqual(tinyClock.calls.set, 0);
  offBounded();
  offTiny();
  // 取消最后一个订阅者时若定时器仍在等待，必须清除。
  const timerClock = createFakeClock();
  const pendingBus = createBus(timerClock);
  const offPending = pendingBus.subscribe('*', () => {});
  pendingBus.publish('tick', { i: 1 });
  assert.strictEqual(timerClock.pending(), 1);
  offPending();
  assert.strictEqual(timerClock.pending(), 0);
  assert.strictEqual(timerClock.calls.clear, 1);
  assert.strictEqual(pendingBus.stats().timerActive, false);
}

function testHighFrequencyFlood() {
  const clock = createFakeClock();
  const bus = createBus(clock);
  const batches = [];
  let handlerCalls = 0;
  const off = bus.subscribe('*', batch => {
    handlerCalls += 1;
    batches.push(batch);
  });

  // 1 秒内 1000 次高频 publish：只排一次合批定时器，不逐事件回调。
  for (let i = 0; i < 1000; i += 1) {
    bus.publish(AGENT_EVENTS.NETWORK_REQUEST, { tabId: 1, url: 'https://example.com/' + i });
  }
  assert.strictEqual(clock.calls.set, 1);
  assert.strictEqual(clock.pending(), 1);
  assert.strictEqual(bus.stats().timerSchedules, 1);
  assert.strictEqual(bus.stats().buffered, 1000);
  assert.strictEqual(handlerCalls, 0);
  clock.fire();
  assert.strictEqual(handlerCalls, 1);
  assert.strictEqual(batches.length, 1);
  assert.strictEqual(batches[0].length, 1000);
  assert.strictEqual(batches[0][0].payload.url, 'https://example.com/0');
  assert.strictEqual(batches[0][999].payload.url, 'https://example.com/999');
  for (let i = 0; i < batches[0].length; i += 1) {
    assert.strictEqual(batches[0][i].seq, i + 1);
  }

  // 第二个窗口：再次洪泛也只增加一次定时器与一次回调。
  for (let i = 0; i < 500; i += 1) bus.publish(AGENT_EVENTS.CONSOLE_MESSAGE, { level: 'error', text: 'e' + i });
  assert.strictEqual(clock.calls.set, 2);
  assert.strictEqual(handlerCalls, 1);
  clock.fire();
  assert.strictEqual(handlerCalls, 2);
  assert.strictEqual(batches[1].length, 500);
  assert.strictEqual(batches[1][0].type, AGENT_EVENTS.CONSOLE_MESSAGE);

  // 窗口内按到达顺序派发；跨窗口不重排。
  clock.fire();
  assert.strictEqual(handlerCalls, 2);
  off();
  assert.strictEqual(bus.stats().timerActive, false);
}

function testRoundsResetAndDispose() {
  const clock = createFakeClock();
  const bus = createBus(clock);

  // 连续 20 轮订阅/发布/取消：每轮结束后无残留定时器、缓冲与订阅。
  for (let round = 0; round < 20; round += 1) {
    let calls = 0;
    const off = bus.subscribe([AGENT_EVENTS.DOM_READY, AGENT_EVENTS.TAB_ACTIVATE], batch => {
      calls += 1;
      assert.ok(batch.length === 5);
    });
    for (let i = 0; i < 5; i += 1) {
      bus.publish(i % 2 ? AGENT_EVENTS.DOM_READY : AGENT_EVENTS.TAB_ACTIVATE, { round, i });
    }
    let stats = bus.stats();
    assert.strictEqual(stats.subscribers, 1);
    assert.strictEqual(stats.timerActive, true);
    assert.strictEqual(stats.buffered, 5);
    if (round % 2 === 0) clock.fire();
    else bus.flush();
    stats = bus.stats();
    assert.strictEqual(stats.timerActive, false);
    assert.strictEqual(clock.pending(), 0);
    assert.strictEqual(calls, 1);
    off();
    off();
    stats = bus.stats();
    assert.strictEqual(stats.subscribers, 0);
    assert.strictEqual(stats.timerActive, false);
    assert.strictEqual(stats.buffered, 0);
    assert.strictEqual(stats.bytes, 0);
    assert.strictEqual(stats.dropped, 0);
    assert.strictEqual(stats.dirty, false);
    assert.strictEqual(stats.active, false);
    assert.strictEqual(clock.pending(), 0);
  }
  assert.strictEqual(bus.stats().timerSchedules, 20);

  // dispose：取消定时器、清空缓冲与订阅者，之后不可再用且无残留。
  const disposeClock = createFakeClock();
  const disposable = createBus(disposeClock);
  let called = 0;
  const off = disposable.subscribe('*', () => { called += 1; });
  disposable.publish(AGENT_EVENTS.DOWNLOAD_START, { id: 1, filename: 'a.bin' });
  assert.strictEqual(disposable.stats().timerActive, true);
  disposable.dispose();
  assert.strictEqual(disposable.isDisposed(), true);
  assert.strictEqual(disposeClock.pending(), 0);
  const stats = disposable.stats();
  assert.strictEqual(stats.subscribers, 0);
  assert.strictEqual(stats.timerActive, false);
  assert.strictEqual(stats.buffered, 0);
  assert.strictEqual(stats.bytes, 0);
  assert.strictEqual(stats.active, false);
  assert.strictEqual(stats.dirty, false);
  assert.strictEqual(disposable.publish(AGENT_EVENTS.DOWNLOAD_START, { id: 2 }), false);
  assert.throws(() => disposable.subscribe('*', () => {}), /disposed/);
  assert.strictEqual(disposable.flush(), 0);
  assert.deepStrictEqual(disposable.recent(), []);
  disposable.dispose();
  off();
  assert.strictEqual(called, 0);
  assert.strictEqual(disposeClock.calls.set, 1);
}

function testSingleton() {
  resetAgentEvents();
  // 模块加载与首次 publish 都不创建缓冲或定时器。
  assert.strictEqual(agentEvents.publish(AGENT_EVENTS.TAB_CREATE, { tabId: 1 }), false);
  assert.strictEqual(agentEvents.subscriberCount(), 0);
  let stats = agentEvents.stats();
  assert.strictEqual(stats.active, false);
  assert.strictEqual(stats.timerActive, false);
  assert.strictEqual(stats.buffered, 0);
  const first = getAgentEvents();
  assert.strictEqual(getAgentEvents(), first);

  const events = [];
  const off = agentEvents.subscribe([AGENT_EVENTS.WINDOW_FOCUS], batch => events.push(...batch));
  assert.strictEqual(agentEvents.subscriberCount(), 1);
  assert.strictEqual(agentEvents.publish(AGENT_EVENTS.TAB_CREATE, { tabId: 1 }), true);
  assert.strictEqual(agentEvents.publish(AGENT_EVENTS.WINDOW_FOCUS, { focused: true }), true);
  assert.strictEqual(agentEvents.stats().buffered, 2);
  agentEvents.flush();
  assert.deepStrictEqual(events.map(event => event.payload.focused), [true]);
  off();
  assert.strictEqual(agentEvents.stats().active, false);
  agentEvents.dispose();
  const second = getAgentEvents();
  assert.notStrictEqual(second, first);
  assert.strictEqual(second.stats().active, false);
  resetAgentEvents();
}

function providerCallsRecorder(overrides = {}) {
  const calls = [];
  const provider = {
    id: 'console',
    labelKey: 'agent.context.console',
    dataLevel: 'L2',
    costTier: 'low',
    events: [AGENT_EVENTS.CONSOLE_MESSAGE],
    autoActivate: false,
    start(ctx) { calls.push(['start', ctx]); },
    refresh(ctx, batch) { calls.push(['refresh', ctx, batch]); },
    stop() { calls.push(['stop']); },
    dispose() { calls.push(['dispose']); },
    snapshot() { return { id: this.id, calls: calls.length }; },
    ...overrides,
  };
  return { provider, calls };
}

function testProviderContract() {
  assert.deepStrictEqual([...DATA_LEVELS], ['L0', 'L1', 'L2']);
  assert.deepStrictEqual([...COST_TIERS], ['low', 'medium', 'high']);

  const valid = providerCallsRecorder();
  assert.strictEqual(validateProvider(valid.provider), valid.provider);

  // 必填字段与取值校验。
  const invalidCases = [
    [null, /object/],
    [{ ...valid.provider, id: '' }, /id/],
    [{ ...valid.provider, id: '   ' }, /id/],
    [{ ...valid.provider, id: 5 }, /id/],
    [{ ...valid.provider, dataLevel: 'L3' }, /dataLevel/],
    [{ ...valid.provider, dataLevel: undefined }, /dataLevel/],
    [{ ...valid.provider, costTier: 'free' }, /costTier/],
    [{ ...valid.provider, events: 'console:message' }, /events/],
    [{ ...valid.provider, events: [''] }, /events/],
    [{ ...valid.provider, autoActivate: 'yes' }, /autoActivate/],
    [{ ...valid.provider, start: undefined }, /start/],
    [{ ...valid.provider, refresh: null }, /refresh/],
    [{ ...valid.provider, stop: 1 }, /stop/],
    [{ ...valid.provider, dispose: undefined }, /dispose/],
    [{ ...valid.provider, snapshot: undefined }, /snapshot/],
    [{ ...valid.provider, labelKey: 7 }, /labelKey/],
  ];
  for (const [candidate, pattern] of invalidCases) {
    assert.throws(() => validateProvider(candidate), pattern);
  }
  // events 允许为空数组（无事件驱动的按需 Provider），costTier/dataLevel 枚举之外的组合不受限。
  assert.strictEqual(validateProvider({ ...valid.provider, events: [], autoActivate: true, dataLevel: 'L0', costTier: 'high' }).autoActivate, true);
}

function testProviderRegistry() {
  const subscriptions = [];
  const unsubscribed = [];
  const registryErrors = [];
  const registry = createProviderRegistry({
    subscribe(types, handler) {
      subscriptions.push({ types, handler });
      return () => unsubscribed.push(types);
    },
    onError: (error, id) => registryErrors.push({ message: error.message, id }),
  });
  assert.deepStrictEqual(registry.list(), []);
  assert.strictEqual(registry.size(), 0);
  assert.strictEqual(registry.has('console'), false);
  assert.strictEqual(registry.get('console'), undefined);

  const first = providerCallsRecorder({ id: 'console', autoActivate: true, events: [AGENT_EVENTS.CONSOLE_MESSAGE] });
  const second = providerCallsRecorder({
    id: 'network', dataLevel: 'L2', costTier: 'high', autoActivate: false,
    events: [AGENT_EVENTS.NETWORK_REQUEST, AGENT_EVENTS.NAVIGATION_FINISH],
  });
  const third = providerCallsRecorder({
    id: 'tabs', dataLevel: 'L1', costTier: 'medium', autoActivate: true, events: [],
  });

  const descriptor = registry.register(first.provider);
  assert.deepStrictEqual(descriptor, {
    id: 'console', labelKey: 'agent.context.console', dataLevel: 'L2', costTier: 'low',
    events: [AGENT_EVENTS.CONSOLE_MESSAGE], autoActivate: true, started: false,
  });
  registry.register(second.provider);
  registry.register(third.provider);
  assert.throws(() => registry.register(providerCallsRecorder({ id: 'console' }).provider), /already registered/);
  assert.throws(() => registry.register({ id: 'broken' }), /dataLevel/);
  assert.strictEqual(registry.size(), 3);
  assert.strictEqual(registry.get('network'), second.provider);
  assert.strictEqual(registry.has('tabs'), true);

  // 注册不启动任何 Provider、不订阅事件。
  assert.strictEqual(first.calls.length, 0);
  assert.strictEqual(subscriptions.length, 0);
  assert.deepStrictEqual(registry.list().map(item => ({
    id: item.id, dataLevel: item.dataLevel, costTier: item.costTier, autoActivate: item.autoActivate, started: item.started,
  })), [
    { id: 'console', dataLevel: 'L2', costTier: 'low', autoActivate: true, started: false },
    { id: 'network', dataLevel: 'L2', costTier: 'high', autoActivate: false, started: false },
    { id: 'tabs', dataLevel: 'L1', costTier: 'medium', autoActivate: true, started: false },
  ]);
  // list() 返回副本，修改不影响注册表内部状态。
  registry.list()[0].events.push('tampered');
  assert.deepStrictEqual(registry.list()[0].events, [AGENT_EVENTS.CONSOLE_MESSAGE]);

  // startAll：按注册顺序启动，仅对声明了 events 的 Provider 注入订阅。
  const ctx = { token: 'ctx' };
  const started = registry.startAll(ctx);
  assert.deepStrictEqual(started, ['console', 'network', 'tabs']);
  assert.deepStrictEqual(first.calls, [['start', ctx]]);
  assert.deepStrictEqual(second.calls, [['start', ctx]]);
  assert.deepStrictEqual(third.calls, [['start', ctx]]);
  assert.strictEqual(subscriptions.length, 2);
  assert.deepStrictEqual(subscriptions[0].types, [AGENT_EVENTS.CONSOLE_MESSAGE]);
  assert.deepStrictEqual(subscriptions[1].types, [AGENT_EVENTS.NETWORK_REQUEST, AGENT_EVENTS.NAVIGATION_FINISH]);
  assert.ok(registry.list().every(item => item.started === true));
  assert.strictEqual(registry.start('console', ctx), false);
  assert.strictEqual(registry.stats().started, 3);
  assert.strictEqual(registry.stats().subscriptions, 2);

  // 事件批次驱动 refresh(ctx, batch)。
  const batch = [{ seq: 1, type: AGENT_EVENTS.CONSOLE_MESSAGE, payload: { text: 'err' }, at: 1 }];
  subscriptions[0].handler(batch);
  assert.strictEqual(first.calls.length, 2);
  assert.strictEqual(first.calls[1][0], 'refresh');
  assert.strictEqual(first.calls[1][1], ctx);
  assert.strictEqual(first.calls[1][2], batch);
  assert.strictEqual(second.calls.length, 1);

  // refresh 抛错被隔离，不中断事件总线回调，错误进入 stats/onError。
  const failing = providerCallsRecorder({
    id: 'failing',
    refresh() { throw new Error('refresh-failed'); },
  });
  registry.register(failing.provider);
  const failingStarted = registry.start('failing', ctx);
  assert.strictEqual(failingStarted, true);
  const failingHandler = subscriptions[2].handler;
  assert.doesNotThrow(() => failingHandler(batch));
  assert.ok(registryErrors.some(item => item.message === 'refresh-failed' && item.id === 'failing'));
  assert.strictEqual(registry.stats().errors, 1);
  assert.strictEqual(registry.stats().lastError, 'refresh-failed');

  // stopAll：逆序停止并释放订阅。
  const stopped = registry.stopAll();
  assert.deepStrictEqual(stopped, ['failing', 'tabs', 'network', 'console']);
  // failing 沿用 console:message 事件，逆序停止时先于原 console Provider 退订。
  assert.deepStrictEqual(unsubscribed, [
    [AGENT_EVENTS.CONSOLE_MESSAGE],
    [AGENT_EVENTS.NETWORK_REQUEST, AGENT_EVENTS.NAVIGATION_FINISH],
    [AGENT_EVENTS.CONSOLE_MESSAGE],
  ]);
  assert.ok(first.calls.some(call => call[0] === 'stop'));
  assert.ok(registry.list().every(item => item.started === false));
  assert.strictEqual(registry.stats().subscriptions, 0);

  // 停止后旧 handler 不再触发 refresh。
  const beforeCalls = first.calls.length;
  subscriptions[0].handler(batch);
  assert.strictEqual(first.calls.length, beforeCalls);

  // unregister：释放资源并移除；未知 id 返回 false。
  assert.strictEqual(registry.unregister('console'), true);
  assert.ok(first.calls.some(call => call[0] === 'dispose'));
  assert.strictEqual(registry.has('console'), false);
  assert.strictEqual(registry.unregister('console'), false);

  // disposeAll：释放全部并清空注册表。
  const disposed = registry.disposeAll();
  assert.deepStrictEqual(disposed.sort(), ['failing', 'network', 'tabs']);
  assert.ok(second.calls.some(call => call[0] === 'dispose'));
  assert.ok(third.calls.some(call => call[0] === 'dispose'));
  assert.deepStrictEqual(registry.list(), []);
  assert.strictEqual(registry.size(), 0);
  assert.deepStrictEqual(registry.disposeAll(), []);

  // startAll(ctx, { autoOnly: true }) 仅启动 autoActivate Provider。
  const autoSubscriptions = [];
  const autoRegistry = createProviderRegistry({ subscribe: (types) => { autoSubscriptions.push(types); return () => {}; } });
  const auto = providerCallsRecorder({ id: 'auto', autoActivate: true, events: [] });
  const manual = providerCallsRecorder({ id: 'manual', autoActivate: false, events: [] });
  const autoOnlyManual = providerCallsRecorder({ id: 'manual-events', autoActivate: false, events: [AGENT_EVENTS.TITLE_UPDATE] });
  autoRegistry.register(auto.provider);
  autoRegistry.register(manual.provider);
  autoRegistry.register(autoOnlyManual.provider);
  assert.deepStrictEqual(autoRegistry.startAll(ctx, { autoOnly: true }), ['auto']);
  assert.deepStrictEqual(manual.calls, []);
  assert.deepStrictEqual(autoOnlyManual.calls, []);
  assert.strictEqual(autoSubscriptions.length, 0);
  assert.strictEqual(autoRegistry.start('manual'), true);
  assert.deepStrictEqual(manual.calls, [['start', undefined]]);
  assert.throws(() => autoRegistry.start('missing'), /unknown provider/);
  assert.strictEqual(autoRegistry.stop('missing'), false);
  autoRegistry.disposeAll();

  // start 抛错：startAll 记录错误并继续启动其余 Provider；单独 start 向上抛出。
  const registry2 = createProviderRegistry({ onError: () => {} });
  const bad = providerCallsRecorder({ id: 'bad', start() { throw new Error('start-failed'); } });
  const good = providerCallsRecorder({ id: 'good', events: [] });
  registry2.register(bad.provider);
  registry2.register(good.provider);
  assert.throws(() => registry2.start('bad'), /start-failed/);
  assert.strictEqual(registry2.get('bad').snapshot().calls, 0);
  assert.deepStrictEqual(registry2.startAll(), ['good']);
  assert.ok(registry2.stats().errors >= 1);
  assert.strictEqual(registry2.stats().lastError, 'start-failed');
  registry2.disposeAll();
}

function main() {
  testConstants();
  testLazyActivationAndDefaults();
  testSubscribeSemanticsAndOrdering();
  testSubscriberErrorIsolation();
  testRingLimits();
  testHighFrequencyFlood();
  testRoundsResetAndDispose();
  testSingleton();
  testProviderContract();
  testProviderRegistry();
  console.log('agent-context-events tests passed');
}

main();
