'use strict';

// A3 自动上下文装配（纯函数模块，无定时器 / 无监听 / 无 IO，不触发页面注入）。
//
// 设计约束（agent-todo.md §2.5 T1/T2/T5、§4 A3、docs/agent-adr.md D6/D7、docs/agent-context-adr.md）：
// - 只消费调用方传入的「已有」快照 / diff / 事件 / 标签页数据；需要实时快照时由调用方用
//   page-snapshot 的 captureSnapshot/captureDiff 获取并写入 snapshotCache，本模块从不发起注入；
// - 在已有快照摘要上做纯字符串拼接：page(55%) → diff(15%) → events(20%) → tabs(5%)，
//   字符上限由 token 预算按混合中英文近似系数（DEFAULT_CHARS_PER_TOKEN）换算，单遍拼接 + 少量估算；
// - 硬上限：最终 text 必须满足 estimateTextTokens(text) ≤ maxTokens（默认 1200，取
//   TOKEN_BUDGET.segments.autoContext）；超预算时从最低优先级段开始裁剪（先截断到 50% 再判，
//   仍超则整段丢弃并记入 dropped），最高优先级段最后做逼近截断、尽量保留；
// - 默认最省：只注入摘要（当前页摘要 / 变化 / 近期事件 / 标签页计数），完整内容仍靠工具按需拉取；
// - 标签页段只输出计数：其他标签页的标题 / URL 属 L2（docs/agent-adr.md D1），自动注入不携带，
//   否则会在用户无感知的情况下把 L2 内容带进外发请求；
// - 事件摘要只读白名单字段（url/title/filename/focused），URL 去掉 query/hash 与凭据、只留
//   origin+path（≤120 字符），标题 ≤60 字符；高频事件（网络 / 控制台 / dom:ready）只做聚合计数；
// - 确定性：同输入同输出；不读全局、不依赖当前时间（now 仅保留在签名中，不参与计算）；
//   不修改任何入参。

const { TOKEN_BUDGET } = require('../shared/agent-budget');
const { estimateTextTokens } = require('./agent-budget');
const { formatSummary, compactDiff } = require('./page-snapshot');
const { AGENT_EVENTS } = require('./context/events');

// 自动上下文默认 token 预算（与 C1 契约 TOKEN_BUDGET.segments.autoContext 同源）。
const DEFAULT_AUTO_CONTEXT_TOKENS = TOKEN_BUDGET.segments.autoContext; // 1200

// 段顺序即优先级（从高到低），也是最终 text 的拼接顺序。
const AUTO_CONTEXT_SECTIONS = Object.freeze(['page', 'diff', 'events', 'tabs']);

// 混合内容的字符/ token 近似系数：CJK≈1 token/字、拉丁≈4 字符/token，取 1.5 作规划系数
// （1200 token → 1800 字符的分配基线；纯中文页面会在裁剪阶段进一步让出低优先段的字符，
// 由 estimateTextTokens 复算保证永不超预算）。
const DEFAULT_CHARS_PER_TOKEN = 1.5;

// 各段默认上限：ratio 为占总字符配额的近似比例（按 AUTO_CONTEXT_SECTIONS 优先级从高到低），
// minChars / maxChars 为单段字符的钳制区间；events.maxLines 为逐条输出的低频道事件行上限。
const SECTION_DEFAULTS = Object.freeze({
  page: Object.freeze({ ratio: 0.55, minChars: 80, maxChars: 2400 }),
  diff: Object.freeze({ ratio: 0.15, minChars: 40, maxChars: 600 }),
  events: Object.freeze({ ratio: 0.2, minChars: 24, maxChars: 800, maxLines: 5 }),
  tabs: Object.freeze({ ratio: 0.05, minChars: 12, maxChars: 160 }),
});

// 事件摘要的默认上限（字符数）：行数 / 总长 / 标题 / URL。
const EVENT_SUMMARY_DEFAULTS = Object.freeze({
  maxLines: 5,
  maxChars: 400,
  titleMaxChars: 60,
  urlMaxChars: 120,
});

// 摘要层的高频聚合集合。说明：A1 事件总线的 HIGH_FREQUENCY_EVENTS 还包含 title:update；
// title:update 在总线层是高频（合批），但在摘要层价值高且做了「连续同类型只保留最后一条」的
// 折叠（一次连续更新最多产出 1 行），因此默认逐条折叠输出；network:request / console:message /
// dom:ready 对上下文是噪声，只给聚合计数。调用方可用 highFrequencyTypes 覆盖（传 HIGH_FREQUENCY_EVENTS
// 即把 title:update 也并入聚合；传 [] 表示不做聚合）。
const HIGH_FREQ_EVENT_TYPES = Object.freeze([
  AGENT_EVENTS.NETWORK_REQUEST,
  AGENT_EVENTS.CONSOLE_MESSAGE,
  AGENT_EVENTS.DOM_READY,
]);

const HIGH_FREQ_LABELS = Object.freeze({
  [AGENT_EVENTS.NETWORK_REQUEST]: '网络请求',
  [AGENT_EVENTS.CONSOLE_MESSAGE]: '控制台消息',
  [AGENT_EVENTS.TITLE_UPDATE]: '标题更新',
  [AGENT_EVENTS.DOM_READY]: '页面就绪',
});

// 聚合行的固定输出顺序（未知高频类型排在后面并按字典序）。
const HIGH_FREQ_ORDER = Object.freeze([
  AGENT_EVENTS.NETWORK_REQUEST,
  AGENT_EVENTS.CONSOLE_MESSAGE,
  AGENT_EVENTS.TITLE_UPDATE,
  AGENT_EVENTS.DOM_READY,
]);

// 连续同类型只保留最后一条的事件类型（标题更新 / 导航）。
const MERGE_CONSECUTIVE_TYPES = new Set([
  AGENT_EVENTS.TITLE_UPDATE,
  AGENT_EVENTS.NAVIGATION_START,
  AGENT_EVENTS.NAVIGATION_FINISH,
]);

// 只保留协议名的 URL 类型（内联内容 / 脚本不得进入上下文）。
const OPAQUE_PROTOCOLS = new Set(['data:', 'blob:', 'javascript:', 'vbscript:']);

const ELLIPSIS = '…';

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  const base = Number.isFinite(n) ? Math.floor(n) : fallback;
  return Math.min(Math.max(base, min), max);
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  const base = Number.isFinite(n) ? n : fallback;
  return Math.min(Math.max(base, min), max);
}

// 单行化：折叠所有空白，去掉首尾空白（标题 / URL / 文件名共用）。
function cleanInline(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

// 截取前 length 个 UTF-16 码元，不拆代理对。
function safeSlice(text, length) {
  if (length <= 0) return '';
  if (length >= text.length) return text;
  let end = length;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

// 带省略号的截断：结果长度 ≤ maxChars；maxChars 为 0 时返回空串。
function clipText(text, maxChars) {
  if (typeof text !== 'string' || !text) return '';
  const limit = Math.floor(Number(maxChars));
  if (!Number.isFinite(limit) || limit <= 0) return '';
  if (text.length <= limit) return text;
  if (limit === 1) return ELLIPSIS;
  return safeSlice(text, limit - 1) + ELLIPSIS;
}

// ---------------------------------------------------------------------------
// URL 摘要（去 query/hash/凭据，只留 origin + path）
// ---------------------------------------------------------------------------

function summarizeUrl(url, maxChars = EVENT_SUMMARY_DEFAULTS.urlMaxChars) {
  const limit = clampInt(maxChars, EVENT_SUMMARY_DEFAULTS.urlMaxChars, 8, 500);
  const raw = cleanInline(url);
  if (!raw) return '';
  let summary = raw;
  try {
    const parsed = new URL(raw);
    const protocol = parsed.protocol || '';
    if (protocol === 'http:' || protocol === 'https:') {
      // origin 不含用户名/密码；根路径只留 origin（如 https://example.com）。
      const origin = parsed.origin && parsed.origin !== 'null'
        ? parsed.origin
        : protocol + '//' + parsed.host;
      const pathname = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
      summary = origin + pathname;
    } else if (protocol === 'file:') {
      summary = 'file://' + parsed.pathname;
    } else if (OPAQUE_PROTOCOLS.has(protocol)) {
      summary = protocol;
    } else {
      // about:/chrome: 等：保留原文但同样去掉 query/hash。
      const cut = raw.search(/[?#]/);
      summary = cut >= 0 ? raw.slice(0, cut) : raw;
    }
  } catch (error) {
    // 非标准 URL（缺协议等）：退化为手工去掉 query/hash。
    const cut = raw.search(/[?#]/);
    summary = cut >= 0 ? raw.slice(0, cut) : raw;
  }
  return clipText(summary, limit);
}

// ---------------------------------------------------------------------------
// 事件摘要（summarizeEvents）
// ---------------------------------------------------------------------------

function buildHighFreqSet(input) {
  const set = new Set();
  const add = (type) => {
    if (typeof type === 'string' && type) set.add(type);
  };
  if (typeof input === 'string') {
    add(input);
    return set;
  }
  if (input instanceof Set) {
    for (const type of input) add(type);
    return set;
  }
  if (Array.isArray(input)) {
    for (const type of input) add(type);
    return set;
  }
  // undefined / null / 其它非法值：回退默认集合。
  for (const type of HIGH_FREQ_EVENT_TYPES) set.add(type);
  return set;
}

function orderedHighFreqTypes(counts) {
  const ordered = [];
  for (const type of HIGH_FREQ_ORDER) {
    if (counts[type] > 0) ordered.push(type);
  }
  const extras = Object.keys(counts)
    .filter(type => counts[type] > 0 && !HIGH_FREQ_ORDER.includes(type))
    .sort();
  for (const type of extras) ordered.push(type);
  return ordered;
}

function highFreqLabel(type) {
  return HIGH_FREQ_LABELS[type] || type;
}

function summarizeFileName(payload, urlMaxChars, maxChars) {
  if (!payload || typeof payload !== 'object') return '';
  const keys = ['filename', 'fileName', 'name', 'file', 'suggestedFilename'];
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim()) {
      return clipText(cleanInline(value), maxChars);
    }
  }
  return summarizeUrl(payload.url, urlMaxChars);
}

// 把单条低频道事件（或未知事件）归纳为一行简短中文。payload 只读白名单字段。
function formatEventLine(event, limits) {
  const type = event.type;
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  const title = clipText(cleanInline(payload.title), limits.titleMaxChars);
  const url = summarizeUrl(payload.url, limits.urlMaxChars);
  const place = title && url ? title + '（' + url + '）' : (title || url);

  switch (type) {
    case AGENT_EVENTS.NAVIGATION_START:
      return url ? '开始导航：' + url : '开始导航';
    case AGENT_EVENTS.NAVIGATION_FINISH:
      return place ? '导航完成：' + place : '导航完成';
    case AGENT_EVENTS.TITLE_UPDATE:
      return title ? '标题更新：' + title : '标题更新';
    case AGENT_EVENTS.DOM_READY:
      return url ? '页面已就绪：' + url : '页面已就绪';
    case AGENT_EVENTS.TAB_ACTIVATE:
      return place ? '切换标签：' + place : '切换标签';
    case AGENT_EVENTS.TAB_CREATE:
      return url ? '新建标签：' + url : '新建标签';
    case AGENT_EVENTS.TAB_CLOSE:
      return url ? '关闭标签：' + url : '关闭标签';
    case AGENT_EVENTS.TAB_SLEEP:
      return place ? '标签已休眠：' + place : '标签已休眠';
    case AGENT_EVENTS.TAB_WAKE:
      return url ? '标签已唤醒：' + url : '标签已唤醒';
    case AGENT_EVENTS.DOWNLOAD_START: {
      const file = summarizeFileName(payload, limits.urlMaxChars, limits.titleMaxChars);
      return file ? '下载开始：' + file : '下载开始';
    }
    case AGENT_EVENTS.DOWNLOAD_DONE: {
      const file = summarizeFileName(payload, limits.urlMaxChars, limits.titleMaxChars);
      return file ? '下载完成：' + file : '下载完成';
    }
    case AGENT_EVENTS.WINDOW_FOCUS:
      return payload.focused === false ? '窗口失去焦点' : '窗口获得焦点';
    default:
      // 未知事件类型：只输出类型名与（去 query/hash 的）URL 摘要，避免 payload 任意字段进入上下文。
      if (url) return '事件：' + type + '（' + url + '）';
      return '事件：' + type;
  }
}

/**
 * 归纳近期事件为简短中文摘要。
 *
 * @param {Array} events 事件数组（A1 事件对象 { seq, type, payload, at, bytes } 或 { type, payload, at }）
 * @param {Object} [options]
 * @param {number} [options.maxLines=5] 低频道事件最多输出的行数（取最近 N 条，更早的计入 dropped）
 * @param {number} [options.maxChars=400] 摘要总长度上限
 * @param {Array|Set|string} [options.highFrequencyTypes] 只做聚合计数的高频事件类型（默认 HIGH_FREQ_EVENT_TYPES）
 * @param {number} [options.titleMaxChars=60] 标题截断上限
 * @param {number} [options.urlMaxChars=120] URL 摘要截断上限
 * @returns {{ text: string, lines: string[], dropped: number, counts: Record<string, number> }}
 */
function summarizeEvents(events = [], options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxLines = clampInt(opts.maxLines, EVENT_SUMMARY_DEFAULTS.maxLines, 0, 50);
  const maxChars = clampInt(opts.maxChars, EVENT_SUMMARY_DEFAULTS.maxChars, 0, 4000);
  const limits = {
    titleMaxChars: clampInt(opts.titleMaxChars, EVENT_SUMMARY_DEFAULTS.titleMaxChars, 4, 300),
    urlMaxChars: clampInt(opts.urlMaxChars, EVENT_SUMMARY_DEFAULTS.urlMaxChars, 8, 500),
  };
  const highFreqSet = buildHighFreqSet(opts.highFrequencyTypes);
  const list = Array.isArray(events) ? events : [];

  const rawCounts = {};
  const lowEntries = [];

  for (let i = 0; i < list.length; i += 1) {
    const event = list[i];
    if (!event || typeof event !== 'object') continue;
    const type = typeof event.type === 'string' ? event.type : '';
    if (!type) continue;
    if (highFreqSet.has(type)) {
      rawCounts[type] = (rawCounts[type] || 0) + 1;
      continue;
    }
    const line = formatEventLine({ type, payload: event.payload }, limits);
    if (!line) continue;
    const last = lowEntries.length ? lowEntries[lowEntries.length - 1] : null;
    if (last && last.type === type && MERGE_CONSECUTIVE_TYPES.has(type)) {
      // 连续同类型（标题更新 / 导航）只保留最后一条：替换已入队的最后一条。
      last.line = line;
      continue;
    }
    lowEntries.push({ type, line });
  }

  // 规范化 counts：只保留出现过的类型，键顺序固定（便于确定性比较）。
  const orderedTypes = orderedHighFreqTypes(rawCounts);
  const counts = {};
  for (const type of orderedTypes) counts[type] = rawCounts[type];
  const aggregateLine = orderedTypes
    .map(type => highFreqLabel(type) + ' ×' + rawCounts[type])
    .join('、');

  // 只保留最近 maxLines 条低频道事件行，更早的计入 dropped。
  let dropped = 0;
  if (lowEntries.length > maxLines) {
    dropped += lowEntries.length - maxLines;
    lowEntries.splice(0, lowEntries.length - maxLines);
  }
  const lowLines = lowEntries.map(entry => entry.line);

  const joined = (low, agg) => (agg ? low.concat(agg) : low).join('\n');

  // 超长时先丢最旧的低频道行（计入 dropped）；只剩单条且无聚合行时改为截断。
  while (lowLines.length > 0 && joined(lowLines, aggregateLine).length > maxChars) {
    if (lowLines.length === 1 && !aggregateLine) {
      lowLines[0] = clipText(lowLines[0], maxChars);
      if (!lowLines[0]) {
        lowLines.length = 0;
        dropped += 1;
      }
      break;
    }
    lowLines.shift();
    dropped += 1;
  }

  // 聚合行最后再按剩余空间截断（高频计数优先于逐条行保留）。
  let aggregateOut = aggregateLine;
  if (aggregateOut && joined(lowLines, aggregateOut).length > maxChars) {
    const room = maxChars - (lowLines.length ? joined(lowLines, '').length + 1 : 0);
    aggregateOut = room > 0 ? clipText(aggregateOut, room) : '';
  }

  const lines = lowLines.slice();
  if (aggregateOut) lines.push(aggregateOut);
  const text = lines.join('\n');

  return { text, lines, dropped, counts };
}

// ---------------------------------------------------------------------------
// 标签页计数摘要（summarizeTabs）
// ---------------------------------------------------------------------------

/**
 * 仅输出标签页计数摘要：不读取（也绝不输出）任何标签页的标题 / URL。
 * 其他标签页内容属 L2（docs/agent-adr.md D1），当前页信息由 page 段提供。
 *
 * @param {Array} tabs 标签页数组（只读 active / isActive / current 标志）
 * @returns {{ text: string, count: number, otherCount: number }}
 */
function summarizeTabs(tabs = []) {
  const list = Array.isArray(tabs) ? tabs : [];
  let count = 0;
  let active = 0;
  for (let i = 0; i < list.length; i += 1) {
    const tab = list[i];
    if (!tab || typeof tab !== 'object') continue;
    count += 1;
    if (tab.active === true || tab.isActive === true || tab.current === true) active += 1;
  }
  if (count === 0) return { text: '', count: 0, otherCount: 0 };
  const otherCount = Math.max(0, count - active);
  let text = '标签页：共 ' + count + ' 个';
  if (active > 0) text += '（当前 ' + active + ' 个）';
  if (otherCount > 0) text += '；其他标签页 ' + otherCount + ' 个';
  return { text, count, otherCount };
}

// ---------------------------------------------------------------------------
// 装配（assembleAutoContext）
// ---------------------------------------------------------------------------

// diff 是否有内容：无变化（全空且各 changed 标志为假）视为无 diff，不占用预算。
function isMeaningfulDiff(diff) {
  if (!diff || typeof diff !== 'object') return false;
  if (Array.isArray(diff.added) && diff.added.length) return true;
  if (Array.isArray(diff.removed) && diff.removed.length) return true;
  if (Array.isArray(diff.changed) && diff.changed.length) return true;
  if (diff.textChanged === true || diff.titleChanged === true || diff.urlChanged === true) return true;
  if (diff.fullRefresh === true) return true;
  return false;
}

// maxTokens 解析顺序：显式 maxTokens → budget（数字 / planBudget 输出 segments.autoContext /
// { autoContext }）→ options.maxTokens → 默认 1200。
function resolveMaxTokens(explicit, budget, options) {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    return Math.max(0, Math.floor(explicit));
  }
  let fromBudget;
  if (typeof budget === 'number' && Number.isFinite(budget)) {
    fromBudget = budget;
  } else if (budget && typeof budget === 'object') {
    const segments = budget.segments;
    if (segments && typeof segments === 'object' && Number.isFinite(segments.autoContext)) {
      fromBudget = segments.autoContext;
    } else if (Number.isFinite(budget.autoContext)) {
      fromBudget = budget.autoContext;
    }
  }
  if (fromBudget !== undefined && fromBudget > 0) return Math.floor(fromBudget);
  if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
    return Math.floor(options.maxTokens);
  }
  return DEFAULT_AUTO_CONTEXT_TOKENS;
}

function resolveCharsPerToken(options) {
  const n = Number(options.charsPerToken);
  return Number.isFinite(n) && n > 0 ? clampNumber(n, DEFAULT_CHARS_PER_TOKEN, 0.25, 8) : DEFAULT_CHARS_PER_TOKEN;
}

function resolveTotalChars(maxTokens, options) {
  const explicit = Number(options.maxChars);
  if (Number.isFinite(explicit) && explicit >= 0) return Math.floor(explicit);
  return Math.floor(maxTokens * resolveCharsPerToken(options));
}

// 单段字符上限：options.sections[id].maxChars 显式覆盖 > ratio × 总字符（再按 minChars/maxChars 钳制）。
function resolveSectionChars(id, totalChars, options) {
  const defaults = SECTION_DEFAULTS[id];
  const sections = options.sections && typeof options.sections === 'object' ? options.sections : null;
  const override = sections && sections[id] && typeof sections[id] === 'object' ? sections[id] : {};
  if (typeof override.maxChars === 'number' && Number.isFinite(override.maxChars)) {
    return Math.max(0, Math.floor(override.maxChars));
  }
  const ratioRaw = Number(override.ratio);
  const ratio = Number.isFinite(ratioRaw) && ratioRaw > 0 ? ratioRaw : defaults.ratio;
  const minRaw = Number(override.minChars);
  const minChars = Number.isFinite(minRaw) && minRaw >= 0 ? Math.floor(minRaw) : defaults.minChars;
  const computed = Math.floor(totalChars * ratio);
  const lower = Math.min(minChars, defaults.maxChars);
  return Math.min(Math.max(computed, lower), defaults.maxChars);
}

function resolveEventsOptions(options, maxChars) {
  const sections = options.sections && typeof options.sections === 'object' ? options.sections : null;
  const override = sections && sections.events && typeof sections.events === 'object' ? sections.events : {};
  return {
    maxLines: clampInt(override.maxLines, SECTION_DEFAULTS.events.maxLines, 0, 50),
    maxChars,
    highFrequencyTypes: override.highFrequencyTypes !== undefined ? override.highFrequencyTypes : options.highFrequencyTypes,
    titleMaxChars: override.titleMaxChars !== undefined ? override.titleMaxChars : options.titleMaxChars,
    urlMaxChars: override.urlMaxChars !== undefined ? override.urlMaxChars : options.urlMaxChars,
  };
}

/**
 * 在 autoContext 预算内按优先级装配自动上下文。
 *
 * @param {Object} [input]
 * @param {Object|null} [input.snapshot] A2 页面快照（buildSnapshot/captureSnapshot 输出）；无则跳过 page 段
 * @param {Object|null} [input.diff] A2 增量 diff（diffSnapshots 输出）；无变化/无则跳过 diff 段
 * @param {Array} [input.events] A1 近期事件（agentEvents.recent() 输出或 { type, payload, at } 数组）
 * @param {Array} [input.tabs] 标签页数组（只取计数，不读标题/URL）
 * @param {Object|number} [input.budget] C1 planBudget 输出（取 segments.autoContext）或数字
 * @param {number} [input.maxTokens] 显式 token 预算（优先于 budget）
 * @param {Function} [input.now] 保留参数，不参与计算（确定性）
 * @param {Object} [input.options] 覆盖项：{ maxChars?, charsPerToken?, maxTokens?, highFrequencyTypes?,
 *   titleMaxChars?, urlMaxChars?, sections: { page|diff|events|tabs: { ratio?, minChars?, maxChars?, maxLines? } } }
 * @returns {{ text: string, tokens: number, sections: Array<{ id: string, tokens: number, included: boolean, truncated: boolean, chars: number }>, dropped: string[] }}
 */
function assembleAutoContext(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const options = source.options && typeof source.options === 'object' ? source.options : {};
  const maxTokens = resolveMaxTokens(source.maxTokens, source.budget, options);
  const snapshot = source.snapshot && typeof source.snapshot === 'object' ? source.snapshot : null;
  const diff = source.diff && typeof source.diff === 'object' ? source.diff : null;
  const events = Array.isArray(source.events) ? source.events : [];
  const tabs = Array.isArray(source.tabs) ? source.tabs : [];

  const totalChars = resolveTotalChars(maxTokens, options);
  const limits = {
    page: resolveSectionChars('page', totalChars, options),
    diff: resolveSectionChars('diff', totalChars, options),
    events: resolveSectionChars('events', totalChars, options),
    tabs: resolveSectionChars('tabs', totalChars, options),
  };

  // 1. 各段候选文本（只做纯字符串拼接，不触发任何页面注入）。
  const present = [];

  if (snapshot) {
    const pageText = clipText(formatSummary(snapshot, { maxChars: limits.page }), limits.page);
    if (pageText) present.push({ id: 'page', text: pageText });
  }
  if (diff && isMeaningfulDiff(diff)) {
    const diffText = clipText(compactDiff(diff, { maxChars: limits.diff }), limits.diff);
    if (diffText) present.push({ id: 'diff', text: diffText });
  }
  if (events.length) {
    const summary = summarizeEvents(events, resolveEventsOptions(options, limits.events));
    if (summary.text) present.push({ id: 'events', text: summary.text });
  }
  if (tabs.length) {
    const tabsText = clipText(summarizeTabs(tabs).text, limits.tabs);
    if (tabsText) present.push({ id: 'tabs', text: tabsText });
  }

  if (!present.length) return { text: '', tokens: 0, sections: [], dropped: [] };

  // 2. 预算裁剪：sections 按优先级从高到低排列，从最低优先级（数组末尾）开始处理。
  const sections = present.map(item => ({
    id: item.id,
    original: item.text,
    text: item.text,
    included: true,
    truncated: false,
  }));
  const dropped = [];

  const joinIncluded = () => sections
    .filter(section => section.included && section.text)
    .map(section => section.text)
    .join('\n');

  let text = joinIncluded();
  let tokens = estimateTextTokens(text);

  for (let index = sections.length - 1; index >= 0 && tokens > maxTokens; index -= 1) {
    const section = sections[index];
    if (!section.included) continue;

    if (index === 0) {
      // 最高优先级段（page 或仅存的最高优先段）：逐次减半逼近预算，尽量保留而非丢弃。
      let current = section.text;
      let candidateTokens = tokens;
      while (candidateTokens > maxTokens && current.length > 0) {
        const next = clipText(current, Math.max(1, Math.floor(current.length / 2)));
        if (next === current) {
          current = '';
          break;
        }
        current = next;
        section.text = current;
        candidateTokens = estimateTextTokens(joinIncluded());
      }
      if (!current || candidateTokens > maxTokens) {
        // 连 1 个字符都放不下（例如预算为 0）。
        section.included = false;
        section.truncated = false;
        section.text = '';
        dropped.push(section.id);
      } else {
        section.truncated = section.text !== section.original;
      }
      text = joinIncluded();
      tokens = estimateTextTokens(text);
      break;
    }

    // 非最高优先段：先尝试截断到 50% 再判；仍超则整段丢弃并记入 dropped。
    const original = section.text;
    const half = clipText(original, Math.max(1, Math.floor(original.length / 2)));
    let truncatedFits = false;
    if (half !== original) {
      section.text = half;
      const candidate = joinIncluded();
      const candidateTokens = estimateTextTokens(candidate);
      if (candidateTokens <= maxTokens) {
        section.truncated = true;
        text = candidate;
        tokens = candidateTokens;
        truncatedFits = true;
      }
    }
    if (!truncatedFits) {
      section.included = false;
      section.truncated = false;
      section.text = '';
      dropped.push(section.id);
      text = joinIncluded();
      tokens = estimateTextTokens(text);
    }
  }

  // 3. 元数据与最终文本（保证 sections 与 text 可复算一致）。
  const finalText = joinIncluded();
  const finalTokens = estimateTextTokens(finalText);
  const sectionMeta = sections.map(section => {
    const included = section.included && Boolean(section.text);
    return {
      id: section.id,
      tokens: included ? estimateTextTokens(section.text) : 0,
      included,
      truncated: included ? section.truncated === true : false,
      chars: included ? section.text.length : 0,
    };
  });

  return { text: finalText, tokens: finalTokens, sections: sectionMeta, dropped };
}

module.exports = {
  DEFAULT_AUTO_CONTEXT_TOKENS,
  AUTO_CONTEXT_SECTIONS,
  SECTION_DEFAULTS,
  EVENT_SUMMARY_DEFAULTS,
  DEFAULT_CHARS_PER_TOKEN,
  HIGH_FREQ_EVENT_TYPES,
  summarizeUrl,
  summarizeEvents,
  summarizeTabs,
  assembleAutoContext,
};
