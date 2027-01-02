'use strict';

/**
 * C3 工具路由（纯函数模块，CommonJS，不依赖 Electron）。
 *
 * 目标：单次请求下发的工具 schema 不超过 TOKEN_BUDGET.toolRouting.maxTools（默认 18）个，
 * 按「固定核心工具 → 最近使用（recentTools）→ 意图命中的工具组（固定组顺序）」优先级召回，
 * 最终按 src/shared/agent-tool-meta.js 的 TOOL_NAMES 规范顺序输出，保证同一选择得到逐字节稳定的 schema 前缀（利于 Prompt 缓存）。
 *
 * 约束：不修改入参；结果 ⊆ available；无重复；同输入同输出；≤ maxTools。
 */

const { TOKEN_BUDGET } = require('../shared/agent-budget');
const { TOOL_META, TOOL_NAMES, TOOLS_BY_GROUP, TOOL_GROUP_LIST } = require('../shared/agent-tool-meta');
const { promptPrefixHash } = require('./agent-prompt');

const DEFAULT_MAX_TOOLS = TOKEN_BUDGET.toolRouting.maxTools; // 18
const MIN_MAX_TOOLS = 5;
const MAX_MAX_TOOLS = TOOL_NAMES.length; // 44

// 固定核心工具：无论用户说什么都会下发（仅当 available 包含时；get_tool_output 由 C2 artifact 工具提供，暂不在 TOOL_NAMES 时自动跳过）。
// 页面交互工具（click_element / type_text / scroll_page）与 read_page 配套：用户只说“查看某页面内容”时
// 也需要自主点击菜单、切换城市/选项或滚动页面，不能依赖用户文本出现“点击”等关键词才下发。
const CORE_TOOLS = Object.freeze([
  'get_browser_state',
  'read_page',
  'click_element',
  'type_text',
  'scroll_page',
  'wait',
  'list_skills',
  'get_tool_output',
]);

// 意图关键词表（中英文，大小写不敏感）。组名与 src/shared/agent-tool-meta.js 的 TOOL_GROUPS 一致；
// 对象键顺序即固定的意图组顺序。纯 ASCII 关键词按词边界匹配（允许复数 s/es），其余按子串匹配。
const INTENT_GROUPS = Object.freeze({
  settings: Object.freeze([
    '设置', '主题', '字体', '语言', '广告', '性能', '安全', '缩放', '面板',
    'theme', 'font', 'language', 'adblock', 'setting', 'zoom', 'panel', 'security',
  ]),
  browser: Object.freeze([
    '标签', '后退', '前进', '刷新', '打开网页', '关闭',
    '打开', '访问', '前往', '导航', '网址', '网站', '链接',
    'tab', 'back', 'forward', 'reload',
    'open', 'visit', 'navigate', 'browse', 'url', 'website', 'link', 'go to',
  ]),
  bookmarks: Object.freeze(['书签', 'bookmark']),
  history: Object.freeze(['历史', '历史记录', 'history']),
  // network 组：A4 起并入控制台/存储/下载三个 Provider 只读工具（get_console_logs / get_storage_summary / list_downloads），
  // 故把“控制台/日志/存储/下载”类关键词也归入 network；避免通用页面读取意图把诊断类工具一并召回撑大请求。
  network: Object.freeze(['请求', '接口', '抓包', 'network', 'response', 'fetch', 'api', '控制台', '日志', '存储', '下载', 'console', 'log', 'storage', 'download']),
  // skills 组：A11 起并入长期记忆工具（save_memory / list_memories / delete_memory），故把“记忆/记住”类意图也归入 skills。
  skills: Object.freeze(['技能', 'skill', '记忆', '记住', '长期记忆', 'memory', 'memories', 'remember']),
  page: Object.freeze(['点击', '输入', '填', '脚本', '滚动', '登录', 'click', 'type', 'input', 'script', 'scroll', 'login']),
  // read 组：A5 起包含 capture_screenshot（截图属只读页面工具），故把“截图/视觉/布局”类意图也归入 read；
  // 说明：read 组里 get_browser_state 与 get_tool_output 本就是核心工具，增加这些关键词实际只会多召回 read 组其余只读工具。
  read: Object.freeze([
    '读取页面', '正文', '内容', 'page content',
    '截图', '图片', '布局', '样式', '图表', '视觉', 'screenshot', 'layout', 'visual', 'chart',
  ]),
});

const INTENT_GROUP_ORDER = Object.freeze(Object.keys(INTENT_GROUPS));

// 规范顺序索引：已知工具取 TOOL_NAMES 下标；未登记（如 get_tool_output）的可用核心工具排在已知工具之后。
const CANONICAL_INDEX = (() => {
  const map = new Map();
  for (let i = 0; i < TOOL_NAMES.length; i++) map.set(TOOL_NAMES[i], i);
  for (let i = 0; i < CORE_TOOLS.length; i++) {
    const name = CORE_TOOLS[i];
    if (!map.has(name)) map.set(name, TOOL_NAMES.length + i);
  }
  return map;
})();

const CORE_SET = new Set(CORE_TOOLS);
const GROUP_SET = new Set(TOOL_GROUP_LIST);
const ASCII_WORD_RE = /^[a-z0-9]+$/;
const ASCII_PHRASE_RE = /^[a-z0-9]+(?: [a-z0-9]+)+$/;

// 关键词 → 匹配器：ASCII 单词按词边界（允许复数 s/es）；ASCII 短语按词边界 + 任意空白；其余（中文等）按子串。
const KEYWORD_MATCHERS = (() => {
  const built = {};
  for (const group of INTENT_GROUP_ORDER) {
    built[group] = INTENT_GROUPS[group].map(keyword => {
      const kw = String(keyword).toLowerCase();
      if (ASCII_WORD_RE.test(kw)) {
        return { type: 'regex', re: new RegExp('(?<![a-z0-9])' + kw + '(?:s|es)?(?![a-z0-9])') };
      }
      if (ASCII_PHRASE_RE.test(kw)) {
        return { type: 'regex', re: new RegExp('(?<![a-z0-9])' + kw.split(' ').join('\\s+') + '(?![a-z0-9])') };
      }
      return { type: 'includes', value: kw };
    });
  }
  return built;
})();

function normalizeMaxTools(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_TOOLS;
  const n = Math.floor(value);
  if (n < MIN_MAX_TOOLS) return MIN_MAX_TOOLS;
  if (n > MAX_MAX_TOOLS) return MAX_MAX_TOOLS;
  return n;
}

// available：默认全部 TOOL_NAMES；未知名（既不在 TOOL_META 也不是核心工具）忽略；去重。
function normalizeAvailable(available) {
  const list = Array.isArray(available) ? available : TOOL_NAMES;
  const set = new Set();
  for (let i = 0; i < list.length; i++) {
    const name = list[i];
    if (typeof name !== 'string' || !name) continue;
    if (Object.prototype.hasOwnProperty.call(TOOL_META, name) || CORE_SET.has(name)) set.add(name);
  }
  return set;
}

// 返回 text 命中的意图组（固定组顺序）。
function matchIntentGroups(text) {
  const haystack = typeof text === 'string' ? text.toLowerCase() : '';
  if (!haystack) return [];
  const groups = [];
  for (const group of INTENT_GROUP_ORDER) {
    const matchers = KEYWORD_MATCHERS[group];
    let hit = false;
    for (let i = 0; i < matchers.length; i++) {
      const matcher = matchers[i];
      if (matcher.type === 'regex' ? matcher.re.test(haystack) : haystack.includes(matcher.value)) {
        hit = true;
        break;
      }
    }
    if (hit) groups.push(group);
  }
  return groups;
}

/**
 * 选择本次请求要下发的工具集。
 *
 * @param {object} [options]
 * @param {string} [options.text] 用户最新消息（可含历史拼接文本）
 * @param {string[]} [options.recentTools] 最近使用过的工具名，按最近优先
 * @param {number} [options.maxTools] 工具数量上限，非法值回退默认 18，夹取到 [5, TOOL_NAMES.length]
 * @param {string[]} [options.available] 可用工具名数组，默认全部 TOOL_NAMES
 * @returns {{ tools: string[], groups: string[], reason: { intentGroups: string[], core: string[], recent: string[] }, hash: string }}
 *   - tools：最终下发的工具名，按 TOOL_NAMES 规范顺序排序；
 *   - groups：最终工具覆盖的工具组（按 TOOL_GROUP_LIST 固定顺序）；
 *   - reason.intentGroups：text 命中的意图组（固定组顺序，不因预算截断而改变）；
 *   - reason.core / reason.recent：最终入选的核心工具（CORE_TOOLS 顺序）与最近使用工具（最近优先，去重）；
 *   - hash：promptPrefixHash(tools.join(','))。
 */
function selectTools(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const text = typeof opts.text === 'string' ? opts.text : '';
  const rawRecent = Array.isArray(opts.recentTools) ? opts.recentTools : [];
  const maxTools = normalizeMaxTools(opts.maxTools);
  const available = normalizeAvailable(opts.available);

  const selected = new Set();
  const pickedCore = [];
  const pickedRecent = [];

  function tryAdd(name) {
    if (selected.has(name) || selected.size >= maxTools) return false;
    selected.add(name);
    return true;
  }

  // 1. 核心工具（只受 maxTools 约束；maxTools 最小 5 已覆盖核心数量）。
  for (let i = 0; i < CORE_TOOLS.length; i++) {
    const name = CORE_TOOLS[i];
    if (!available.has(name)) continue;
    if (tryAdd(name)) pickedCore.push(name);
  }

  // 2. 最近使用工具（优先于意图组纳入，去重；不在 available 的忽略）。
  for (let i = 0; i < rawRecent.length; i++) {
    const name = rawRecent[i];
    if (typeof name !== 'string' || !available.has(name) || selected.has(name)) continue;
    if (tryAdd(name)) pickedRecent.push(name);
  }

  // 3. 意图命中的工具组（固定组顺序，组内按 TOOL_NAMES 顺序填充；预算用尽即停）。
  const intentGroups = matchIntentGroups(text);
  for (let g = 0; g < intentGroups.length; g++) {
    const group = intentGroups[g];
    if (!GROUP_SET.has(group)) continue;
    const groupTools = TOOLS_BY_GROUP[group] || [];
    for (let i = 0; i < groupTools.length; i++) {
      const name = groupTools[i];
      if (!available.has(name) || selected.has(name)) continue;
      if (selected.size >= maxTools) break;
      tryAdd(name);
    }
  }

  // 4. 规范顺序输出（TOOL_NAMES 顺序；未登记核心工具排在其后），保证 schema 前缀逐字节稳定。
  const tools = Array.from(selected).sort((a, b) => {
    const ia = CANONICAL_INDEX.has(a) ? CANONICAL_INDEX.get(a) : Number.MAX_SAFE_INTEGER;
    const ib = CANONICAL_INDEX.has(b) ? CANONICAL_INDEX.get(b) : Number.MAX_SAFE_INTEGER;
    if (ia !== ib) return ia - ib;
    return a < b ? -1 : (a > b ? 1 : 0);
  });

  const groupSet = new Set();
  for (let i = 0; i < tools.length; i++) {
    const meta = TOOL_META[tools[i]];
    if (meta && meta.group) groupSet.add(meta.group);
  }
  const groups = TOOL_GROUP_LIST.filter(group => groupSet.has(group));

  return {
    tools,
    groups,
    reason: {
      intentGroups,
      core: pickedCore,
      recent: pickedRecent,
    },
    hash: promptPrefixHash(tools.join(',')),
  };
}

module.exports = {
  CORE_TOOLS,
  INTENT_GROUPS,
  INTENT_GROUP_ORDER,
  DEFAULT_MAX_TOOLS,
  MIN_MAX_TOOLS,
  MAX_MAX_TOOLS,
  matchIntentGroups,
  selectTools,
};
