const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { onOwnerClosed } = require('../src/main/owner-lifecycle');

// 1) 同一 owner 上任意多个订阅只挂 1 个 'closed' 监听
{
  const owner = new EventEmitter();
  const calls = [];
  const stops = [];
  for (let index = 0; index < 20; index += 1) {
    stops.push(onOwnerClosed(owner, () => calls.push(index)));
  }
  assert.equal(owner.listenerCount('closed'), 1, '20 个订阅也只能有 1 个 closed 监听');
  assert.equal(owner.eventNames().includes('closed'), true);
  owner.emit('closed');
  assert.deepEqual(calls, Array.from({ length: 20 }, (_, index) => index), '按注册顺序执行全部清理回调');
  assert.equal(owner.listenerCount('closed'), 0, 'owner 关闭后监听自动清零');
  assert.equal(owner.eventNames().includes('closed'), false);
  for (const stop of stops) stop(); // 已触发后重复取消安全
  assert.equal(owner.listenerCount('closed'), 0);
}

// 2) 取消订阅：只剩零个时摘除 owner 监听，避免残留
{
  const owner = new EventEmitter();
  const calls = [];
  const stopFirst = onOwnerClosed(owner, () => calls.push('first'));
  const stopSecond = onOwnerClosed(owner, () => calls.push('second'));
  assert.equal(owner.listenerCount('closed'), 1);
  stopFirst();
  stopFirst(); // 幂等
  assert.equal(owner.listenerCount('closed'), 1, '仍有订阅时保留共享监听');
  stopSecond();
  assert.equal(owner.listenerCount('closed'), 0, '无订阅后摘除共享监听');
  owner.emit('closed');
  assert.deepEqual(calls, [], '取消后的回调不再执行');
  // 重新订阅仍可用
  const more = [];
  onOwnerClosed(owner, () => more.push('again'));
  assert.equal(owner.listenerCount('closed'), 1);
  owner.emit('closed');
  assert.deepEqual(more, ['again']);
}

// 3) 单个回调抛错不阻断其它模块清理
{
  const owner = new EventEmitter();
  const calls = [];
  onOwnerClosed(owner, () => { throw new Error('boom'); });
  onOwnerClosed(owner, () => calls.push('after'));
  assert.doesNotThrow(() => owner.emit('closed'));
  assert.deepEqual(calls, ['after']);
}

// 4) 已销毁的 owner 立即执行回调，不再挂监听
{
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => true });
  let called = 0;
  const stop = onOwnerClosed(owner, () => { called += 1; });
  assert.equal(called, 1);
  assert.equal(owner.listenerCount('closed'), 0);
  stop();
  assert.equal(called, 1);
}

// 5) 多窗口互不干扰：不同 owner 各自 1 个共享监听
{
  const first = new EventEmitter();
  const second = new EventEmitter();
  const calls = [];
  onOwnerClosed(first, () => calls.push('first'));
  onOwnerClosed(first, () => calls.push('first-2'));
  onOwnerClosed(second, () => calls.push('second'));
  assert.equal(first.listenerCount('closed'), 1);
  assert.equal(second.listenerCount('closed'), 1);
  first.emit('closed');
  assert.deepEqual(calls, ['first', 'first-2']);
  assert.equal(second.listenerCount('closed'), 1, '另一窗口监听不受影响');
  second.emit('closed');
  assert.deepEqual(calls, ['first', 'first-2', 'second']);
}

// 6) 非法参数安全兜底
{
  const noop = onOwnerClosed(null, () => {});
  assert.equal(typeof noop, 'function');
  noop();
  const owner = new EventEmitter();
  onOwnerClosed(owner, null);
  assert.equal(owner.listenerCount('closed'), 0);
}

console.log('owner-lifecycle tests passed');
