// 宿主窗口关闭生命周期：把各弹层/子模块对 owner 'closed' 的清理回调收敛到同一个监听，
// 避免每个模块各自 owner.once('closed') 叠加触发 MaxListenersExceededWarning。
// 无订阅时自动摘除 owner 上的监听，保持 owner 事件监听数最小。

const states = new WeakMap();

function dispatch(owner) {
  const state = states.get(owner);
  if (!state) return;
  states.delete(owner);
  const entries = [...state.callbacks];
  state.callbacks.clear();
  state.listener = null;
  for (const entry of entries) {
    try {
      entry.callback();
    } catch {
      // 单个清理回调异常不得阻断其它模块的清理。
    }
  }
}

// 订阅宿主窗口关闭；返回取消订阅函数（幂等）。同一 owner 无论订阅数量多少只挂 1 个 'closed' 监听。
function onOwnerClosed(owner, callback) {
  if (!owner || typeof owner.once !== 'function' || typeof callback !== 'function') return () => {};
  if (typeof owner.isDestroyed === 'function' && owner.isDestroyed()) {
    try {
      callback();
    } catch {
      // 忽略回调异常
    }
    return () => {};
  }
  let state = states.get(owner);
  if (!state) {
    state = { callbacks: new Set(), listener: null };
    states.set(owner, state);
  }
  const entry = { callback };
  state.callbacks.add(entry);
  if (!state.listener) {
    const listener = () => dispatch(owner);
    state.listener = listener;
    owner.once('closed', listener);
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = states.get(owner);
    if (!current) return;
    current.callbacks.delete(entry);
    if (current.callbacks.size === 0) {
      const listener = current.listener;
      current.listener = null;
      states.delete(owner);
      if (listener && typeof owner.removeListener === 'function') owner.removeListener('closed', listener);
      else if (listener && typeof owner.off === 'function') owner.off('closed', listener);
    }
  };
}

module.exports = { onOwnerClosed };
