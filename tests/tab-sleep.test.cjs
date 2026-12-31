const assert = require('node:assert');
const {
  sleepBlockReason,
  canSleepTab,
  shouldSleepIdleTab,
  idleSleepTabIds,
  resolveSleepUrl,
  wakeUrl,
  rendererMemoryMB,
  sleepingMemoryMB,
} = require('../src/main/tab-sleep');

function tabInfo(overrides = {}) {
  return {
    id: 1,
    sleeping: false,
    home: false,
    panel: false,
    error: false,
    pendingUrl: false,
    hasView: true,
    audible: false,
    loading: false,
    devtools: false,
    lastActiveAt: 1000,
    ...overrides,
  };
}

function fakeUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;
}

function main() {
  // 可休眠判断：当前标签、已休眠、内部页面、出错/待加载页面以及特殊状态都应被阻止。
  const activeId = 1;
  const cases = [
    [tabInfo(), 'active'],
    [tabInfo({ id: 2, sleeping: true }), 'sleeping'],
    [tabInfo({ id: 2, home: true }), 'home'],
    [tabInfo({ id: 2, panel: true }), 'panel'],
    [tabInfo({ id: 2, error: true }), 'error'],
    [tabInfo({ id: 2, pendingUrl: true }), 'pending'],
    [tabInfo({ id: 2, hasView: false }), 'no-view'],
    [tabInfo({ id: 2, audible: true }), 'audible'],
    [tabInfo({ id: 2, loading: true }), 'loading'],
    [tabInfo({ id: 2, devtools: true }), 'devtools'],
  ];
  for (const [info, reason] of cases) {
    assert.strictEqual(sleepBlockReason(info, activeId), reason);
    assert.strictEqual(canSleepTab(info, activeId), false);
  }
  assert.strictEqual(sleepBlockReason(null, activeId), 'missing');
  assert.strictEqual(sleepBlockReason(tabInfo({ id: 2 }), activeId), '');
  assert.strictEqual(canSleepTab(tabInfo({ id: 2 }), activeId), true);

  // 闲置计时：未到时间不休眠，恰好到达及超过等待时间后休眠。
  const now = 60 * 60 * 1000;
  const timeout = 15 * 60 * 1000;
  const base = { activeId, now, timeout };
  assert.strictEqual(shouldSleepIdleTab(tabInfo({ id: 2, lastActiveAt: now - timeout + 1 }), base), false);
  assert.strictEqual(shouldSleepIdleTab(tabInfo({ id: 2, lastActiveAt: now - timeout }), base), true);
  assert.strictEqual(shouldSleepIdleTab(tabInfo({ id: 2, lastActiveAt: now - timeout - 60000 }), base), true);
  // 缺少最近活跃时间时按 0 处理，视为长期闲置；超时时间非法或为负时不休眠。
  assert.strictEqual(shouldSleepIdleTab(tabInfo({ id: 2, lastActiveAt: undefined }), base), true);
  assert.strictEqual(shouldSleepIdleTab(tabInfo({ id: 2 }), { activeId, now, timeout: -1 }), false);
  assert.strictEqual(shouldSleepIdleTab(tabInfo({ id: 2 }), { activeId, now, timeout: NaN }), false);
  // 即使闲置足够久，被阻止的标签页也不会休眠。
  assert.strictEqual(shouldSleepIdleTab(tabInfo({ id: 2, audible: true, lastActiveAt: 0 }), base), false);
  assert.strictEqual(shouldSleepIdleTab(tabInfo({ id: 1, lastActiveAt: 0 }), base), false);

  // 批量筛选：只返回满足条件的标签 id，保持原有顺序。
  const infos = [
    tabInfo({ id: 1, lastActiveAt: 0 }),
    tabInfo({ id: 2, lastActiveAt: now - timeout - 1 }),
    tabInfo({ id: 3, lastActiveAt: now - timeout + 1000 }),
    tabInfo({ id: 4, lastActiveAt: now - timeout - 1, loading: true }),
    tabInfo({ id: 5, lastActiveAt: now - timeout - 1 }),
  ];
  assert.deepStrictEqual(idleSleepTabIds(infos, base), [2, 5]);
  assert.deepStrictEqual(idleSleepTabIds([], base), []);
  assert.deepStrictEqual(idleSleepTabIds(null, base), []);

  // 休眠地址解析：优先界面地址，其次当前地址，均非法时返回空字符串。
  assert.strictEqual(resolveSleepUrl('https://a.example/', 'https://b.example/', fakeUrl), 'https://a.example/');
  assert.strictEqual(resolveSleepUrl('', 'https://b.example/', fakeUrl), 'https://b.example/');
  assert.strictEqual(resolveSleepUrl('petrel://settings', 'about:blank', fakeUrl), '');
  // 唤醒地址只接受合法的 http/https 地址。
  assert.strictEqual(wakeUrl('https://c.example/page', fakeUrl), 'https://c.example/page');
  assert.strictEqual(wakeUrl('javascript:alert(1)', fakeUrl), '');
  assert.strictEqual(wakeUrl('', fakeUrl), '');

  // 渲染进程内存估算：按 pid 匹配，工作集单位 KB 转为 MB 并四舍五入。
  const metrics = [
    { pid: 10, memory: { workingSetSize: 2048 } },
    { pid: 11, memory: { workingSetSize: 153600 } },
    { pid: 12, memory: {} },
  ];
  assert.strictEqual(rendererMemoryMB(metrics, 10), 2);
  assert.strictEqual(rendererMemoryMB(metrics, 11), 150);
  assert.strictEqual(rendererMemoryMB(metrics, 12), 0);
  assert.strictEqual(rendererMemoryMB(metrics, 99), 0);
  assert.strictEqual(rendererMemoryMB(metrics, 0), 0);
  assert.strictEqual(rendererMemoryMB(null, 10), 0);

  // 休眠节省内存汇总：只统计已休眠标签，忽略非数值和负值。
  assert.strictEqual(sleepingMemoryMB([
    { sleeping: true, sleepMemoryMB: 80 },
    { sleeping: false, sleepMemoryMB: 120 },
    { sleeping: true, sleepMemoryMB: 44.6 },
    { sleeping: true, sleepMemoryMB: NaN },
    { sleeping: true, sleepMemoryMB: -5 },
    { sleeping: true },
  ]), 125);
  assert.strictEqual(sleepingMemoryMB([]), 0);

  console.log('tab-sleep tests passed');
}

main();
