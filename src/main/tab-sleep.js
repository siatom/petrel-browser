// 标签页休眠的纯逻辑：不依赖 Electron，便于单元测试。
// info 字段说明：id、sleeping、home、panel、error、pendingUrl、hasView、audible、loading、devtools、lastActiveAt。

function sleepBlockReason(info, activeId) {
  if (!info) return 'missing';
  if (info.sleeping) return 'sleeping';
  if (info.id === activeId) return 'active';
  if (info.home) return 'home';
  if (info.panel) return 'panel';
  if (info.error) return 'error';
  if (info.pendingUrl) return 'pending';
  if (!info.hasView) return 'no-view';
  if (info.audible) return 'audible';
  if (info.loading) return 'loading';
  if (info.devtools) return 'devtools';
  return '';
}

function canSleepTab(info, activeId) {
  return sleepBlockReason(info, activeId) === '';
}

function shouldSleepIdleTab(info, { activeId, now, timeout } = {}) {
  if (!Number.isFinite(timeout) || timeout < 0) return false;
  if (sleepBlockReason(info, activeId)) return false;
  const lastActiveAt = Number.isFinite(info.lastActiveAt) ? info.lastActiveAt : 0;
  return now - lastActiveAt >= timeout;
}

function idleSleepTabIds(infos, options) {
  const ids = [];
  for (const info of infos || []) {
    if (shouldSleepIdleTab(info, options)) ids.push(info.id);
  }
  return ids;
}

// 休眠前决定恢复地址：优先使用界面显示的地址，其次使用页面当前地址。
function resolveSleepUrl(initialUrl, currentUrl, normalize) {
  return normalize(initialUrl) || normalize(currentUrl) || '';
}

// 唤醒时只恢复合法的 http/https 地址。
function wakeUrl(sleepUrl, normalize) {
  return normalize(sleepUrl) || '';
}

// 根据进程指标估算渲染进程占用的内存（MB）。
function rendererMemoryMB(metrics, pid) {
  if (!Number.isFinite(pid) || pid <= 0 || !Array.isArray(metrics)) return 0;
  const metric = metrics.find(item => item && item.pid === pid);
  const kilobytes = metric?.memory?.workingSetSize;
  return Number.isFinite(kilobytes) && kilobytes > 0 ? Math.round(kilobytes / 1024) : 0;
}

// 汇总所有已休眠标签页记录的释放内存估算值。
function sleepingMemoryMB(tabs) {
  let total = 0;
  for (const tab of tabs || []) {
    if (!tab?.sleeping) continue;
    const value = Number(tab.sleepMemoryMB);
    if (Number.isFinite(value) && value > 0) total += value;
  }
  return Math.round(total);
}

module.exports = {
  sleepBlockReason,
  canSleepTab,
  shouldSleepIdleTab,
  idleSleepTabIds,
  resolveSleepUrl,
  wakeUrl,
  rendererMemoryMB,
  sleepingMemoryMB,
};
