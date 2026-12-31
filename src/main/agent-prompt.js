'use strict';

/**
 * C3 稳定系统前缀、技能段裁剪与 Prompt 摘要缓存（纯函数/纯内存模块，CommonJS，不依赖 Electron）。
 *
 * 职责：
 * - matchSkillUrl / normalizeSite：技能适用站点匹配（与 src/main/agent.js 现有规则一致，抽出便于测试与复用）；
 * - buildSkillsSection：技能段按预算裁剪（仅启用技能；匹配当前页面优先注入 ≤maxInjected 个，正文 ≤maxCharsPerSkill 字符，
 *   描述 ≤400 字符；其余启用技能仅列名称 + 描述（≤80 字符）+ 站点，最多 maxOthers 个；总长 ≤SKILLS_SECTION_MAX_CHARS，
 *   且估算 token ≤SKILLS_SECTION_MAX_TOKENS）；
 * - composeSystemPrompt：固定顺序拼接 core → skills → autoContext → volatile，前段为字节稳定的可缓存前缀，动态内容只进 volatile 尾部；
 * - createPromptCache：LRU 摘要缓存（命中/未命中/淘汰计数，builder 抛错不缓存）；
 * - promptPrefixHash：FNV-1a 32bit hex，用于前缀稳定性观测（A9）与工具路由 hash。
 *
 * 约束：不读取页面文本、不做 IO、不修改入参；相同入参输出逐字节一致。
 */

const { TOKEN_BUDGET } = require('../shared/agent-budget');
const { estimateTextTokens } = require('./agent-budget');

// 技能段总长上限（字符）。7500 字符约等于 2500 tokens 的拉丁文本近似；中文场景由 SKILLS_SECTION_MAX_TOKENS 再兜底。
const SKILLS_SECTION_MAX_CHARS = 7500;
// 技能段总 token 上限（与契约 segments.systemSkills 同口径，见 src/shared/agent-budget.js）。
const SKILLS_SECTION_MAX_TOKENS = TOKEN_BUDGET.segments.systemSkills;
// 单条技能描述上限（匹配注入时）。
const SKILL_DESCRIPTION_MAX_CHARS = 400;
// 其他技能列表中的描述上限。
const SKILL_OTHER_DESCRIPTION_MAX_CHARS = 80;
// 默认「其他已启用技能」列表条数上限。
const DEFAULT_MAX_OTHERS = 20;
// 截断标记（与 agent.js truncate 语义一致；计入上限，保证总长不超过限制）。
const TRUNCATE_MARKER = '\n…(已截断)';
// 无启用技能时的提示（与 agent.js buildSkillsPrompt 现文案一致）。
const SKILLS_EMPTY_HINT = '## 技能（Skills）\n当前没有配置技能。如果用户希望记住某个网站的操作方法，可以调用 save_skill 保存为技能。';
const SKILLS_HEADER = '## 技能（Skills）';
const SKILLS_INTRO = '技能是用户沉淀的针对特定网站的操作方法。匹配当前页面的技能应优先遵循；未匹配的技能仅在用户明确要求时参考。';
// 系统提示固定段顺序：前三段属于稳定前缀，volatile（当前页面/时间等动态内容）只放末尾。
const SYSTEM_SECTIONS = Object.freeze(['core', 'skills', 'autoContext', 'volatile']);
const DEFAULT_PROMPT_CACHE_MAX_ENTRIES = 8;

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

function normalizeCount(value, fallback, min) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  return n < min ? min : n;
}

function toText(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return String(value);
}

// 截断到不超过 limit 个字符（含截断标记）；limit 过小时硬切；不拆 UTF-16 代理对。
function truncateChars(text, limit, marker = TRUNCATE_MARKER) {
  const value = toText(text);
  const max = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  if (max <= 0) return '';
  if (value.length <= max) return value;
  if (max <= marker.length) return value.slice(0, max);
  let cut = max - marker.length;
  if (cut > 0) {
    const last = value.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  }
  return value.slice(0, cut) + marker;
}

// ---------------------------------------------------------------------------
// 技能站点匹配（与 agent.js normalizeSite/skillMatchesUrl 规则一致）
// ---------------------------------------------------------------------------

function normalizeSite(value) {
  return String(value ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
}

/**
 * 判断技能是否适用于某 URL（仅启用技能可匹配）：
 * - `*.example.com`：匹配 example.com 自身与其子域；
 * - `example.com`：匹配该主机与其子域（规则不带端口时忽略 URL 端口）；
 * - `example.com/path`：主机 + 路径前缀匹配（含该路径自身及其子路径）；
 * - 规则显式带端口（如 `localhost:3000`）时按 host:port 匹配；
 * - 忽略协议、大小写、查询串/哈希与尾斜杠。非法 URL 返回 false。
 */
function matchSkillUrl(skill, url) {
  if (!skill || typeof skill !== 'object' || !skill.enabled) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const hostWithPort = parsed.host.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '');
  const targets = [hostname + pathname, hostWithPort + pathname];
  const sites = Array.isArray(skill.sites) ? skill.sites : [];
  return sites.some(raw => {
    const pattern = normalizeSite(raw);
    if (!pattern) return false;
    if (pattern.includes('/')) {
      return targets.some(target => target === pattern || target.startsWith(pattern + '/'));
    }
    const candidate = pattern.includes(':') ? hostWithPort : hostname;
    if (pattern.startsWith('*.')) {
      const base = pattern.slice(2);
      return candidate === base || candidate.endsWith('.' + base);
    }
    return candidate === pattern || candidate.endsWith('.' + pattern);
  });
}

function skillName(skill) {
  const name = toText(skill && skill.name).trim();
  return name || '未命名技能';
}

function skillDescription(skill) {
  return toText(skill && skill.description);
}

function skillSitesText(skill) {
  const raw = skill && Array.isArray(skill.sites) ? skill.sites : [];
  const list = [];
  for (let i = 0; i < raw.length; i++) {
    const item = toText(raw[i]).trim();
    if (item) list.push(item);
  }
  return list.length ? list.join(', ') : '不限';
}

// ---------------------------------------------------------------------------
// 技能段（buildSkillsSection）
// ---------------------------------------------------------------------------

// 在 maxTokens 内保留 text 的最长前缀；被截断时追加截断标记（标记的 token 也计入预算）。
function fitTokenPrefix(text, maxTokens, marker = TRUNCATE_MARKER) {
  if (estimateTextTokens(text) <= maxTokens) return text;
  const markerTokens = estimateTextTokens(marker);
  if (markerTokens > maxTokens) {
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (estimateTextTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
      else hi = mid - 1;
    }
    return lo > 0 ? text.slice(0, lo) : '';
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (estimateTextTokens(text.slice(0, mid) + marker) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo) + marker : '';
}

function capSkillsSection(text, maxChars, maxTokens) {
  let out = text;
  if (out.length > maxChars) out = truncateChars(out, maxChars);
  if (estimateTextTokens(out) > maxTokens) out = fitTokenPrefix(out, maxTokens);
  return out;
}

/**
 * 生成技能段文本（替代 agent.js buildSkillsPrompt，语义一致但按预算裁剪）。
 * 入参不修改；返回逐字节确定的字符串。
 */
function buildSkillsSection(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const source = Array.isArray(opts.skills) ? opts.skills : [];
  const pageInfo = opts.pageInfo && typeof opts.pageInfo === 'object' ? opts.pageInfo : null;
  const maxInjected = normalizeCount(opts.maxInjected, TOKEN_BUDGET.skills.maxInjected, 0);
  const maxCharsPerSkill = normalizeCount(opts.maxCharsPerSkill, TOKEN_BUDGET.skills.maxCharsPerSkill, 1);
  const maxOthers = normalizeCount(opts.maxOthers, DEFAULT_MAX_OTHERS, 0);
  const maxChars = normalizeCount(opts.maxChars, SKILLS_SECTION_MAX_CHARS, 1);
  const maxTokens = normalizeCount(opts.maxTokens, SKILLS_SECTION_MAX_TOKENS, 1);

  const enabled = source.filter(item => item && typeof item === 'object' && item.enabled);
  if (!enabled.length) return SKILLS_EMPTY_HINT;

  const url = pageInfo && typeof pageInfo.url === 'string' ? pageInfo.url : '';
  const matched = url ? enabled.filter(item => matchSkillUrl(item, url)) : [];
  const injected = maxInjected > 0 ? matched.slice(0, maxInjected) : [];
  const injectedSet = new Set(injected);
  const matchedSet = new Set(matched);

  const lines = [SKILLS_HEADER, SKILLS_INTRO];

  if (injected.length) {
    lines.push('', '当前页面匹配的技能：');
    for (const skill of injected) {
      const description = skillDescription(skill);
      lines.push(
        '### ' + skillName(skill) + (description ? ' — ' + truncateChars(description, SKILL_DESCRIPTION_MAX_CHARS) : ''),
        '适用站点：' + skillSitesText(skill),
        truncateChars(skill && skill.instructions, maxCharsPerSkill),
        '',
      );
    }
  }

  // 其余启用技能：未注入的（未匹配当前页面，或匹配但超出注入上限）一律只列名称+描述+站点。
  const others = enabled.filter(item => !injectedSet.has(item));
  if (others.length && maxOthers > 0) {
    const allUnmatched = others.every(item => !matchedSet.has(item));
    lines.push('', allUnmatched ? '其他已启用技能（当前页面未匹配）：' : '其他已启用技能：');
    for (const skill of others.slice(0, maxOthers)) {
      const description = skillDescription(skill);
      lines.push(
        '- ' + skillName(skill)
        + (description ? '：' + truncateChars(description, SKILL_OTHER_DESCRIPTION_MAX_CHARS) : '')
        + '（' + skillSitesText(skill) + '）',
      );
    }
  }

  return capSkillsSection(lines.join('\n'), maxChars, maxTokens);
}

// ---------------------------------------------------------------------------
// 系统提示组合（composeSystemPrompt）
// ---------------------------------------------------------------------------

/**
 * 固定顺序拼接非空段：core → skills → autoContext → volatile，段间 '\n\n'。
 * core/skills/autoContext 为稳定前缀（同入参逐字节一致），volatile（当前页面、时间戳等动态内容）只放末尾，
 * 使前缀不随页面/时间变化，便于供应商 Prompt Caching。
 * 非字符串或纯空白段省略。
 */
function composeSystemPrompt(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const parts = [];
  for (let i = 0; i < SYSTEM_SECTIONS.length; i++) {
    const value = opts[SYSTEM_SECTIONS[i]];
    if (typeof value === 'string' && value.trim().length > 0) parts.push(value);
  }
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// Prompt 摘要缓存（createPromptCache，LRU）
// ---------------------------------------------------------------------------

function normalizeCacheKey(key) {
  return typeof key === 'string' ? key : String(key);
}

function normalizeMaxEntries(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_PROMPT_CACHE_MAX_ENTRIES;
  const n = Math.floor(value);
  return n < 1 ? 1 : n;
}

/**
 * LRU 摘要缓存（Map 插入序：每次命中/set 刷新到末尾，超出 maxEntries 淘汰最旧并计 evictions）。
 * - getOrBuild(key, builder)：命中直接返回且不调用 builder；未命中调用 builder(k) 并缓存，builder 抛错不缓存且向上抛；
 * - stats() 的 hits/misses/evictions 为累计计数，clear() 只清空条目、不清零计数。
 */
function createPromptCache(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxEntries = normalizeMaxEntries(opts.maxEntries);
  const store = new Map();
  let hits = 0;
  let misses = 0;
  let evictions = 0;

  function touch(key, value) {
    if (store.has(key)) store.delete(key);
    store.set(key, value);
  }

  function evictIfNeeded() {
    while (store.size > maxEntries) {
      const oldest = store.keys().next();
      if (oldest.done) break;
      store.delete(oldest.value);
      evictions++;
    }
  }

  function get(key) {
    const k = normalizeCacheKey(key);
    if (!store.has(k)) {
      misses++;
      return undefined;
    }
    hits++;
    const value = store.get(k);
    touch(k, value);
    return value;
  }

  function set(key, value) {
    const k = normalizeCacheKey(key);
    touch(k, value);
    evictIfNeeded();
    return value;
  }

  function has(key) {
    return store.has(normalizeCacheKey(key));
  }

  function remove(key) {
    return store.delete(normalizeCacheKey(key));
  }

  function clear() {
    store.clear();
  }

  function getOrBuild(key, builder) {
    const k = normalizeCacheKey(key);
    if (store.has(k)) {
      hits++;
      const value = store.get(k);
      touch(k, value);
      return value;
    }
    misses++;
    if (typeof builder !== 'function') throw new TypeError('getOrBuild: builder 必须是函数');
    const value = builder(k);
    touch(k, value);
    evictIfNeeded();
    return value;
  }

  function stats() {
    return { size: store.size, hits, misses, evictions, maxEntries };
  }

  return { get, set, has, getOrBuild, delete: remove, clear, stats };
}

// ---------------------------------------------------------------------------
// 前缀哈希（FNV-1a 32bit hex）
// ---------------------------------------------------------------------------

/** 确定性非加密哈希：FNV-1a 32bit（按 UTF-16 码元，ASCII 输入与标准字节实现一致），返回 8 位小写 hex。 */
function promptPrefixHash(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

module.exports = {
  SKILLS_SECTION_MAX_CHARS,
  SKILLS_SECTION_MAX_TOKENS,
  SKILLS_EMPTY_HINT,
  SKILL_DESCRIPTION_MAX_CHARS,
  SKILL_OTHER_DESCRIPTION_MAX_CHARS,
  DEFAULT_MAX_OTHERS,
  TRUNCATE_MARKER,
  SYSTEM_SECTIONS,
  DEFAULT_PROMPT_CACHE_MAX_ENTRIES,
  normalizeSite,
  matchSkillUrl,
  buildSkillsSection,
  composeSystemPrompt,
  createPromptCache,
  promptPrefixHash,
  truncateChars,
};
