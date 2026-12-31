'use strict';

// 宿主层纯逻辑（不 require electron / 不注册监听 / 无定时器），供 index.js 与单测共用：
// - A4 Provider 宿主侧：事件 payload 规整、存储摘要读取脚本与规整；
// - P4 降级控制：静态降级快照、状态合并、采集启动判定、策略阈值映射；
// - A7 入口：选区 payload 校验、视口坐标 → 主窗口内容区坐标换算、入口动作与图标映射。
// 所有函数无副作用、可独立单测；index.js 只做薄接线。

const MAX_SELECTION_CHARS = 2000;
const MAX_STORAGE_KEYS = 50;
const MAX_STORAGE_VALUE_CHARS = 1024;
const MAX_CONSOLE_TEXT_CHARS = 2000;

const AGENT_ENTRY_ACTIONS = Object.freeze(['ask', 'summarize', 'explain', 'translate']);

// A7 右键菜单图标：必须使用 menu-icons.js 内置图标集已有名字（agent-entries 的语义图标不在图标集中）。
const ENTRY_ICON_BY_ACTION = Object.freeze({
  ask: 'sparkles',
  summarize: 'text-cursor-input',
  explain: 'search',
  translate: 'languages',
});

function clampNumber(value, min, max) {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

// 按码点截断，避免把代理对切成半个字符。
function clipChars(value, max) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (!Number.isFinite(max) || max <= 0 || text.length <= max) return text;
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') : text;
}

// ---------------------------------------------------------------------------
// P4 降级控制
// ---------------------------------------------------------------------------

// 与 runtime-mode.js createDegradeController().snapshot() 同形状的静态默认（controller 尚未创建时使用）。
// 注意：controller 快照没有 active 字段，判定降级请读 state === 'degraded' 或 autoCollect === false。
function defaultDegradeSnapshot() {
  return {
    state: 'normal',
    level: 0,
    reason: null,
    reasons: [],
    preferPerformance: false,
    autoCollect: true,
    bufferFactor: 1,
    diffHistory: true,
    screenshotPrefetch: true,
    hardRulesIntact: true,
  };
}

// 把 degrade 快照合并进 agent 状态快照（所有 agent:state 推送与 manageAgent('state') 统一走这里）。
function mergeDegradeState(state, degrade) {
  const snapshot = degrade && typeof degrade === 'object' ? degrade : defaultDegradeSnapshot();
  if (!state || typeof state !== 'object') return state;
  return { ...state, degrade: snapshot };
}

function isDegraded(degrade) {
  if (!degrade || typeof degrade !== 'object') return false;
  return degrade.state === 'degraded' || degrade.autoCollect === false;
}

// 常驻采集（provider registry）是否应运行：侧栏打开 + 策略开启自动采集 + 当前未降级。
function shouldStartCollectors({ open, policy, degrade } = {}) {
  if (open !== true) return false;
  const performance = policy && typeof policy === 'object' && policy.performance && typeof policy.performance === 'object'
    ? policy.performance
    : null;
  if (!performance || performance.autoCollection !== true) return false;
  if (isDegraded(degrade)) return false;
  return true;
}

// 策略文件里的自动降级阈值 → runtime-mode createDegradeController thresholds 子集。
function degradeThresholdsFromPolicy(policy) {
  const out = {};
  const degrade = policy && typeof policy === 'object' && policy.degrade && typeof policy.degrade === 'object' ? policy.degrade : null;
  if (!degrade) return out;
  const lag = Number(degrade.eventLoopDelaySustainedMs);
  if (Number.isFinite(lag) && lag > 0) out.lagThresholdMs = lag;
  const samples = Number(degrade.sustainedSamples);
  if (Number.isFinite(samples) && samples > 0) out.minOverSamples = Math.floor(samples);
  return out;
}

// 判断 controller 当前 thresholds 是否与策略阈值一致（不一致时宿主重建控制器使阈值生效）。
function thresholdsMatch(current, next) {
  if (!next || typeof next !== 'object') return true;
  const keys = Object.keys(next);
  if (!keys.length) return true;
  const base = current && typeof current === 'object' ? current : {};
  return keys.every(key => base[key] === next[key]);
}

// ---------------------------------------------------------------------------
// A7 入口
// ---------------------------------------------------------------------------

function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const { x, y, width, height } = rect;
  if (![x, y, width, height].every(value => typeof value === 'number' && Number.isFinite(value))) return null;
  if (width < 0 || height < 0) return null;
  return { x, y, width, height };
}

function validBounds(bounds) {
  if (!bounds || typeof bounds !== 'object') return false;
  return ['x', 'y', 'width', 'height'].every(key => typeof bounds[key] === 'number' && Number.isFinite(bounds[key])) &&
    bounds.width > 0 && bounds.height > 0;
}

// 标签页视口坐标 → 主窗口内容区坐标：viewBounds 来自 layout() 的 view.setBounds（与窗口内容区同一参考系），
// 选区 rect 来自页面 getBoundingClientRect()（相对视口左上角）。结果夹紧在内容区范围内。
function toOwnerRect(viewBounds, rect, bounds) {
  if (!validBounds(viewBounds)) return null;
  const local = normalizeRect(rect);
  if (!local) return null;
  let x = viewBounds.x + local.x;
  let y = viewBounds.y + local.y;
  if (validBounds(bounds)) {
    x = clampNumber(x, 0, bounds.width);
    y = clampNumber(y, 0, bounds.height);
  }
  return { x, y, width: local.width, height: local.height };
}

function normalizeEntryText(text) {
  if (typeof text !== 'string') return '';
  return clipChars(text.trim(), MAX_SELECTION_CHARS);
}

// 来自 preload/selection-watch.js 的 'page:selection' payload 校验与规整；非法返回 null。
function normalizeSelectionPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const text = normalizeEntryText(payload.text);
  if (!text) return null;
  const rect = normalizeRect(payload.rect);
  if (!rect) return null;
  const url = typeof payload.url === 'string' ? payload.url.slice(0, 2048) : '';
  return { text, rect, url };
}

function isAgentEntryAction(action) {
  return typeof action === 'string' && AGENT_ENTRY_ACTIONS.includes(action);
}

// ---------------------------------------------------------------------------
// A4 Provider 宿主侧：事件 payload 规整
// ---------------------------------------------------------------------------

// Electron console-message 回调存在两种签名：
//   旧版 (event, level, message, line, sourceId)，level 为 0..3（verbose/info/warning/error）；
//   新版 (event, details)，details = { level: 'info'|'warning'|'error'|'debug'|number, message, lineNumber, sourceId, frame }。
const CONSOLE_LEVEL_NAMES = Object.freeze({
  0: 'verbose', 1: 'info', 2: 'warn', 3: 'error',
  verbose: 'verbose', log: 'log', info: 'info', warning: 'warn', warn: 'warn', error: 'error', debug: 'debug',
});

function normalizeConsoleLevel(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw)) return CONSOLE_LEVEL_NAMES[raw] || 'log';
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (!key) return 'log';
    return CONSOLE_LEVEL_NAMES[key] || key.slice(0, 16);
  }
  return 'log';
}

// args 为 page.on('console-message', (...args) => ...) 收到的参数数组；无有效文本返回 null。
function consoleEventPayload(args, tabId, fallbackUrl) {
  if (!Array.isArray(args) || !args.length) return null;
  let rawLevel;
  let rawText;
  let rawLine;
  let rawUrl;
  const second = args[1];
  if (second && typeof second === 'object') {
    rawLevel = second.level;
    rawText = second.message;
    rawLine = second.lineNumber;
    rawUrl = second.sourceId;
  } else {
    rawLevel = second;
    rawText = args[2];
    rawLine = args[3];
    rawUrl = args[4];
  }
  const text = clipChars(typeof rawText === 'string' ? rawText : String(rawText ?? ''), MAX_CONSOLE_TEXT_CHARS);
  if (!text) return null;
  const line = Number.isFinite(rawLine) && rawLine >= 0 ? Math.floor(rawLine) : 0;
  const url = typeof rawUrl === 'string' && rawUrl ? rawUrl.slice(0, 1024)
    : (typeof fallbackUrl === 'string' ? fallbackUrl.slice(0, 1024) : '');
  return {
    tabId: Number.isInteger(tabId) ? tabId : null,
    level: normalizeConsoleLevel(rawLevel),
    text,
    url,
    line,
  };
}

// A4 网络事件上游：当前活动标签 id 解析器（由 index.js 在 ensureAgent 时注入，避免 network-capture 依赖标签表）。
// 未注入或解析失败时 tabId 回退 null（network provider 接受 null）。
let activeTabIdResolver = null;

function setActiveTabIdResolver(resolver) {
  activeTabIdResolver = typeof resolver === 'function' ? resolver : null;
}

function resolveActiveTabId() {
  if (!activeTabIdResolver) return null;
  try {
    const id = activeTabIdResolver();
    return Number.isInteger(id) ? id : null;
  } catch {
    return null;
  }
}

// network-capture 记录（已完成/失败）→ network provider ingest 摘要（不含 headers/body 原文）。
function networkEventPayload(record, tabId) {
  if (!record || typeof record !== 'object') return null;
  const url = typeof record.url === 'string' ? record.url.trim() : '';
  if (!url) return null;
  const status = Number.isFinite(record.status) && record.status > 0 ? Math.floor(record.status) : null;
  const duration = Number.isFinite(record.durationMs) && record.durationMs >= 0 ? Math.round(record.durationMs) : null;
  const startedAt = Number.isFinite(record.startedAt) && record.startedAt > 0 ? Math.floor(record.startedAt) : Date.now();
  const resolvedTabId = Number.isInteger(tabId) ? tabId : (Number.isInteger(record.tabId) ? record.tabId : null);
  return {
    tabId: resolvedTabId,
    url,
    method: typeof record.method === 'string' && record.method ? record.method : 'GET',
    status,
    type: typeof record.resourceType === 'string' ? record.resourceType : '',
    duration,
    ts: startedAt,
  };
}

// downloads.js row → download provider ingest 摘要（filename 用 basename 语义：row.name 已是 basename）。
function downloadEventPayload(row) {
  if (!row || typeof row !== 'object') return null;
  const id = typeof row.id === 'string' && row.id ? row.id : (Number.isInteger(row.id) ? row.id : null);
  const filename = typeof row.name === 'string' ? row.name : (typeof row.filename === 'string' ? row.filename : '');
  const url = typeof row.url === 'string' ? row.url : '';
  if (id === null && !filename && !url) return null;
  const size = Number.isFinite(row.total) ? row.total : (Number.isFinite(row.size) ? row.size : null);
  const received = Number.isFinite(row.received) ? row.received : null;
  return {
    id,
    filename,
    url,
    state: typeof row.state === 'string' && row.state ? row.state : 'started',
    size,
    received,
  };
}

// 读取当前页面 localStorage / sessionStorage 摘要的注入脚本（只读、限量、截断，不修改页面状态）。
const STORAGE_SUMMARY_SCRIPT = `(() => {
  var MAX_KEYS = ${MAX_STORAGE_KEYS};
  var MAX_VALUE_CHARS = ${MAX_STORAGE_VALUE_CHARS};
  var read = function (store) {
    var out = {};
    try {
      if (!store) return out;
      var total = Math.min(store.length, MAX_KEYS);
      for (var i = 0; i < total; i += 1) {
        var key = store.key(i);
        if (typeof key !== 'string') continue;
        var value = store.getItem(key);
        if (typeof value !== 'string') value = '';
        out[key] = value.length > MAX_VALUE_CHARS ? value.slice(0, MAX_VALUE_CHARS) + '…' : value;
      }
    } catch (e) {}
    return out;
  };
  return { localStorage: read(window.localStorage), sessionStorage: read(window.sessionStorage) };
})()`;

// 规整 executeJavaScript 返回的存储摘要：只保留字符串/数值/布尔值，限量并截断超长值。
function normalizeStorageSnapshot(raw, options = {}) {
  const maxKeys = Number.isInteger(options.maxKeys) && options.maxKeys > 0 ? options.maxKeys : MAX_STORAGE_KEYS;
  const maxValueChars = Number.isInteger(options.maxValueChars) && options.maxValueChars > 0
    ? options.maxValueChars : MAX_STORAGE_VALUE_CHARS;
  const out = { localStorage: {}, sessionStorage: {} };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const name of ['localStorage', 'sessionStorage']) {
    const source = raw[name];
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    const keys = Object.keys(source).slice(0, maxKeys);
    for (const key of keys) {
      const value = source[key];
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
      const text = String(value);
      out[name][key] = text.length > maxValueChars ? text.slice(0, maxValueChars) + '…' : text;
    }
  }
  return out;
}

module.exports = {
  MAX_SELECTION_CHARS,
  MAX_STORAGE_KEYS,
  MAX_STORAGE_VALUE_CHARS,
  AGENT_ENTRY_ACTIONS,
  ENTRY_ICON_BY_ACTION,
  clipChars,
  defaultDegradeSnapshot,
  mergeDegradeState,
  isDegraded,
  shouldStartCollectors,
  degradeThresholdsFromPolicy,
  thresholdsMatch,
  normalizeRect,
  toOwnerRect,
  normalizeEntryText,
  normalizeSelectionPayload,
  isAgentEntryAction,
  normalizeConsoleLevel,
  consoleEventPayload,
  setActiveTabIdResolver,
  resolveActiveTabId,
  networkEventPayload,
  downloadEventPayload,
  STORAGE_SUMMARY_SCRIPT,
  normalizeStorageSnapshot,
};
