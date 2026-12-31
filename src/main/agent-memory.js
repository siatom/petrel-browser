'use strict';

/**
 * A11 长期记忆存储与按需召回（纯 Node 模块，CommonJS）。
 *
 * 职责：
 * - createMemoryStore：事实记忆（用户偏好 / 站点知识 / 常用操作）的本地存储与关键词召回；
 * - sanitizeMemoryEntry：入库前脱敏 + 截断 + 字段校验（纯函数）；
 * - scoreMemoryEntry / tokenizeQuery：关键词打分（纯函数）；
 * - MEMORY_TOOL_META：供集成方并入 src/shared/agent-tool-meta.js 的工具元数据（本模块不修改工具表）。
 *
 * 设计要点（契约见 agent-todo.md A11）：
 * 1. 入库前脱敏：text / tags 先经 redact.js 的占位符脱敏（`<已脱敏:类别#序号>`）再截断（默认 ≤240 字符），
 *    脱敏内核异常时 fail-closed 拒绝入库；`load()` 读入的旧条目会重新脱敏校验，防旧文件带原文。
 * 2. 有界：最多 maxEntries 条（默认 200），超出按 LRU（lastUsedAt 最旧）淘汰并累计 evictions；
 *    超长输入先截到 4096 字符再脱敏，避免大文本拖慢主线程。
 * 3. 召回：关键词/规则优先（tag 命中权重最高 > scope 匹配 > 正文关键词），hits 与时间衰减可配置；
 *    默认最多返回 2 条、摘要总长 ≤120 token（estimateTextTokens 估算），不匹配返回 { entries: [], tokens: 0 }。
 * 4. 落盘安全：有 file 时按原子写（tmp + rename，mode 0o600）；
 *    - 提供 encryption 适配器（{ encrypt(text) -> string|Buffer|Promise, decrypt(buffer|string) -> string|Promise }）时，
 *      写入 `MAGIC + 密文`，明文 JSON 永不落盘；
 *    - 未提供 encryption 时：只要存在 L2（或非 L1）条目即拒绝落盘并记录 saveWarning（不静默降级明文）；
 *      仅全部为 L1 条目时允许明文 JSON 落盘，并在文件内记录 `"encryption": "none"`。
 * 5. 容错：文件损坏 / 解密失败 → 隔离为 file + '.corrupt'，空存储启动且可继续 add（下次 flush 重写新文件）；
 *    加密文件但缺少适配器时保留原文件不隔离（加密服务可能稍后恢复）。
 * 6. 空闲零开销：不创建任何定时器 / 监听；写盘只发生在显式 flush() 或变更操作（add/update/remove/clear 默认落盘，
 *    可用 { persist: false } 合并后统一 flush；recall 默认只更新内存命中计数，persist: true 才写盘）。
 * 7. 纯 Node：只用 node:fs / node:fs/promises / node:path，不 require('electron')，可直接单测。
 *
 * 文件格式（明文或解密后）：
 *   { "version": 1, "savedAt": <epoch ms>, "encryption": "none" | "adapter", "entries": [ ... ] }
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { estimateTextTokens } = require('./agent-budget');
const { redactTextWithPlaceholders, createRedactionContext } = require('./redact');
const { REDACT_PLACEHOLDER } = require('../shared/agent-policy');

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 记忆条目类别：用户偏好 / 站点知识 / 常用操作 */
const MEMORY_KINDS = Object.freeze(['preference', 'site', 'action']);
/** 记忆条目允许的外发数据等级（L1 公开页面事实 / L2 用户数据） */
const MEMORY_DATA_LEVELS = Object.freeze(['L1', 'L2']);
/** 记忆文件格式版本 */
const MEMORY_FILE_VERSION = 1;
/** 加密文件魔数前缀：带该前缀表示密文（明文 JSON 以 '{' 开头，不会误判） */
const MEMORY_FILE_MAGIC = Buffer.from('PBM1');

/** text 截断上限（字符，脱敏后） */
const MEMORY_TEXT_MAX = 240;
/** 存储容量上限（条） */
const MEMORY_MAX_ENTRIES = 200;
/** 每条记忆最多保留的标签数 */
const MEMORY_MAX_TAGS = 8;
/** 单个标签最大长度（字符） */
const MEMORY_TAG_MAX = 32;
/** scope 最大长度（字符） */
const MEMORY_SCOPE_MAX = 200;
/** 进入脱敏内核前的原始输入上限（字符），防超长文本拖慢运行循环 */
const MEMORY_TEXT_INPUT_MAX = 4096;
/** 召回默认最多返回条数（验收：默认最多注入 1–2 条） */
const MEMORY_RECALL_DEFAULT_ENTRIES = 2;
/** 召回默认摘要 token 上限 */
const MEMORY_RECALL_DEFAULT_MAX_TOKENS = 120;
/** 召回调用的 maxEntries 硬上限（防止调用方一次注入过多） */
const MEMORY_RECALL_HARD_MAX_ENTRIES = 20;
/** 召回摘要装配时，剩余 token 预算低于该值即停止追加条目 */
const MEMORY_RECALL_MIN_TOKENS = 6;
/** 单次 query / scope 参与分词的字符上限 */
const MEMORY_QUERY_INPUT_MAX = 2048;
/** 单次查询最多保留的 token 数（有界） */
const MAX_QUERY_TOKENS = 32;
/** 召回摘要中每条记忆的类别短标签 */
const MEMORY_KIND_LABELS = Object.freeze({ preference: '偏好', site: '站点', action: '操作' });
/** 缺省数据等级（可按 kind 覆盖，或由条目显式声明 dataLevel） */
const DEFAULT_DATA_LEVEL_BY_KIND = Object.freeze({ preference: 'L2', site: 'L1', action: 'L1' });
/** 记忆条目在外发闸门中的 L2 类别归属（与 L2_CATEGORIES 中「书签/历史/技能」同类：用户数据） */
const MEMORY_L2_CATEGORY = 'bookmarksHistorySkills';

const MEMORY_CORRUPT_WARNING = '记忆文件损坏或无法解密，已隔离备份并重置为空记忆';
const MEMORY_QUARANTINE_FAILED_WARNING = '记忆文件损坏或无法解密，已重置为空记忆（隔离备份失败）';
const MEMORY_READ_WARNING = '记忆文件读取失败，已以空记忆启动';
const MEMORY_ENCRYPTION_UNAVAILABLE_WARNING = '记忆文件已加密但未提供加密适配器，已跳过载入（保留原文件）';
const MEMORY_SAVE_BLOCKED_WARNING = '记忆包含 L2 条目且未提供加密适配器，已拒绝明文落盘';
const MEMORY_DISPOSED_ERROR = '记忆存储已释放';

/** 召回打分默认权重（可在 createMemoryStore({ scoring }) 或 scoreMemoryEntry 第 4 参数覆盖） */
const SCORING_DEFAULTS = Object.freeze({
  tagWeight: 3,           // 命中 tag（完全相等）
  tagPartialWeight: 1.5,  // tag 部分包含
  scopeWeight: 2,         // 命中 scope
  maxScopeMatches: 2,     // scope 最多累计的命中 token 数
  textWeight: 1,          // 正文关键词命中（每个 token）
  maxTextMatches: 4,      // 正文最多累计的命中 token 数
  hitsWeight: 0.25,       // 命中次数加成：log2(1 + hits) * hitsWeight
  halfLifeMs: 30 * 24 * 60 * 60 * 1000, // 时间衰减半衰期（默认 30 天）
  decayFloor: 0.5,        // 时间衰减系数下限：score = (base + hitsBonus) * (decayFloor + (1 - decayFloor) * freshness)
});

// 分词停用词：协议/常见 TLD 与英文虚词，避免 "com"/"https" 让所有站点的 scope 都加权。
const STOP_WORDS = new Set([
  'www', 'com', 'cn', 'net', 'org', 'io', 'http', 'https', 'html', 'htm',
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'you', 'not', 'but', 'was', 'all', 'can', 'has',
]);

const KIND_SET = new Set(MEMORY_KINDS);
const DATA_LEVEL_SET = new Set(MEMORY_DATA_LEVELS);
const MEMORY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const FORMAT_ID_PATTERN = /^m(\d+)$/;
// 控制字符（\t \n \r 交由空白折叠处理，其余直接剔除）
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const SURROGATE_HIGH_MIN = 0xd800;
const SURROGATE_HIGH_MAX = 0xdbff;
const SURROGATE_LOW_MIN = 0xdc00;
const SURROGATE_LOW_MAX = 0xdfff;

// ---------------------------------------------------------------------------
// 基础工具函数（纯函数）
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isThenable(value) {
  return Boolean(value) && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';
}

function toNonNegativeNumber(value) {
  let num;
  if (typeof value === 'number') num = value;
  else if (typeof value === 'string' && value.trim() !== '') num = Number(value);
  else return undefined;
  if (!Number.isFinite(num)) return undefined;
  return num < 0 ? 0 : num;
}

function normalizePositiveInt(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  return n >= 1 ? n : fallback;
}

function errorMessage(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' && error.message ? error.message : String(error);
}

// 截取前 length 个字符，不拆 UTF-16 代理对。
function safeSlice(text, length) {
  if (length <= 0) return '';
  if (length >= text.length) return text;
  let end = length;
  const last = text.charCodeAt(end - 1);
  if (last >= SURROGATE_HIGH_MIN && last <= SURROGATE_HIGH_MAX) {
    const next = text.charCodeAt(end);
    if (next >= SURROGATE_LOW_MIN && next <= SURROGATE_LOW_MAX) end -= 1;
  }
  return text.slice(0, end);
}

// 若截断点落在 `<已脱敏:...>` 占位符中间，回退到占位符起点，避免输出半截占位符。
function shrinkPastPlaceholder(text, length) {
  if (length >= text.length) return text.length;
  const head = text.slice(0, length);
  const lastOpen = head.lastIndexOf('<');
  if (lastOpen < 0) return length;
  if (head.indexOf('>', lastOpen) !== -1) return length;
  const tail = head.slice(lastOpen);
  if (tail.length >= 2 && (REDACT_PLACEHOLDER.PREFIX.startsWith(tail) || tail.startsWith(REDACT_PLACEHOLDER.PREFIX))) {
    return lastOpen;
  }
  return length;
}

// 截断到 limit 字符以内，超长时末尾补 '…'（总长恒 ≤ limit，不拆代理对、不切半截占位符）。
function cutText(text, limit) {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  if (limit === 1) return '…';
  const length = shrinkPastPlaceholder(text, limit - 1);
  const head = safeSlice(text, length).replace(/\s+$/, '');
  return head + '…';
}

/** 默认脱敏：每次调用新建占位符上下文（占位符序号从 #1 开始，结果确定、可去重）。 */
function defaultRedactText(text) {
  return redactTextWithPlaceholders(text, createRedactionContext());
}

// 脱敏 + 清洗为单行文本（空白折叠、去控制字符）；脱敏异常由调用方 fail-closed 处理。
function redactLine(raw, redact) {
  if (typeof raw !== 'string') return '';
  let text = raw.length > MEMORY_TEXT_INPUT_MAX ? safeSlice(raw, MEMORY_TEXT_INPUT_MAX) : raw;
  text = text.replace(CONTROL_CHARS, '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const redacted = redact(text);
  if (typeof redacted !== 'string') throw new TypeError('redact 必须返回字符串');
  return redacted.replace(CONTROL_CHARS, '').replace(/\s+/g, ' ').trim();
}

function pickDataLevel(value, kind) {
  if (typeof value === 'string' && DATA_LEVEL_SET.has(value.trim())) return value.trim();
  return DEFAULT_DATA_LEVEL_BY_KIND[kind] || 'L2';
}

function pickSource(value) {
  return value === 'auto' ? 'auto' : 'user';
}

/**
 * scope 归一化：默认 'global'；http/https URL 归一化为 origin（去 userinfo / 路径 / query / hash）；
 * 其余字符串小写并限制在 MEMORY_SCOPE_MAX 字符内。
 */
function normalizeScope(value) {
  if (typeof value !== 'string') return 'global';
  let scope = value.replace(CONTROL_CHARS, '').trim();
  if (!scope) return 'global';
  if (/^https?:\/\//i.test(scope)) {
    if (scope.length <= 2048) {
      try {
        const url = new URL(scope);
        if (url.hostname) return url.origin.toLowerCase();
      } catch {
        // 非法 URL 继续按普通字符串处理。
      }
    }
  }
  if (scope.length > MEMORY_SCOPE_MAX) scope = safeSlice(scope, MEMORY_SCOPE_MAX);
  return scope.toLowerCase();
}

// ---------------------------------------------------------------------------
// 分词与打分（纯函数）
// ---------------------------------------------------------------------------

/**
 * 查询分词：拉丁/数字词（长度 ≥2、去停用词）+ CJK 连续串二元组（单字串保留单字）。
 * 返回去重后的小写 token 数组（最多 MAX_QUERY_TOKENS 个，保证有界）。
 */
function tokenizeQuery(text) {
  const tokens = new Set();
  if (typeof text !== 'string' || !text) return [];
  let lower = text.toLowerCase();
  if (lower.length > MEMORY_QUERY_INPUT_MAX) lower = safeSlice(lower, MEMORY_QUERY_INPUT_MAX);
  const wordRe = /[a-z0-9]+/g;
  let match;
  while ((match = wordRe.exec(lower))) {
    const word = match[0];
    if (word.length < 2 || STOP_WORDS.has(word)) continue;
    tokens.add(word);
    if (tokens.size >= MAX_QUERY_TOKENS) return [...tokens];
  }
  const cjkRe = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
  while ((match = cjkRe.exec(lower))) {
    const run = match[0];
    if (run.length === 1) {
      tokens.add(run);
    } else {
      for (let i = 0; i + 1 < run.length; i++) {
        tokens.add(run.slice(i, i + 2));
        if (tokens.size >= MAX_QUERY_TOKENS) return [...tokens];
      }
    }
    if (tokens.size >= MAX_QUERY_TOKENS) return [...tokens];
  }
  return [...tokens];
}

function normalizeQueryTokens(queryTokens) {
  const out = [];
  const seen = new Set();
  const push = token => {
    if (typeof token !== 'string') return;
    const name = token.trim().toLowerCase();
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  if (typeof queryTokens === 'string') return tokenizeQuery(queryTokens);
  if (Array.isArray(queryTokens)) {
    for (const item of queryTokens) {
      push(item);
      if (out.length >= MAX_QUERY_TOKENS) break;
    }
  } else if (queryTokens instanceof Set) {
    for (const item of queryTokens) {
      push(item);
      if (out.length >= MAX_QUERY_TOKENS) break;
    }
  }
  return out;
}

function resolveScoring(config) {
  const out = { ...SCORING_DEFAULTS };
  if (!isPlainObject(config)) return out;
  for (const key of Object.keys(SCORING_DEFAULTS)) {
    const value = config[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
  }
  if (!(out.halfLifeMs > 0)) out.halfLifeMs = SCORING_DEFAULTS.halfLifeMs;
  if (out.decayFloor > 1) out.decayFloor = 1;
  out.maxTextMatches = Math.max(1, Math.floor(out.maxTextMatches));
  out.maxScopeMatches = Math.max(0, Math.floor(out.maxScopeMatches));
  return out;
}

/**
 * 记忆条目打分（纯函数）：
 *   base = tagScore（完全命中 tagWeight / 部分命中 tagPartialWeight）
 *        + scopeScore（查询 token 命中 scope，最多 maxScopeMatches 个 × scopeWeight）
 *        + textScore（查询 token 出现在正文，最多 maxTextMatches 个 × textWeight）
 *   hitsBonus = log2(1 + hits) * hitsWeight
 *   freshness = 0.5 ^ (age / halfLifeMs)，age = max(0, now - max(lastUsedAt, updatedAt, createdAt))
 *   score = (base + hitsBonus) * (decayFloor + (1 - decayFloor) * freshness)
 * 无任何命中（base ≤ 0）恒返回 0（时间/hits 不会让不相关条目变成命中）。
 *
 * @param {object} entry 记忆条目
 * @param {string[]|Set<string>|string} queryTokens 查询 token（或原始查询串）
 * @param {number} [now] 当前时间（epoch ms）
 * @param {object} [config] 打分权重覆盖
 * @returns {number}
 */
function scoreMemoryEntry(entry, queryTokens, now = Date.now(), config) {
  if (!isPlainObject(entry)) return 0;
  const tokens = normalizeQueryTokens(queryTokens);
  if (!tokens.length) return 0;
  const cfg = resolveScoring(config);
  const nowMs = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();

  const tags = Array.isArray(entry.tags)
    ? entry.tags.filter(tag => typeof tag === 'string' && tag).map(tag => tag.toLowerCase())
    : [];
  const scope = typeof entry.scope === 'string' ? entry.scope.toLowerCase() : '';
  const scopeTokens = new Set(tokenizeQuery(scope));
  const text = typeof entry.text === 'string' ? entry.text.toLowerCase() : '';

  let tagScore = 0;
  let scopeScore = 0;
  let scopeMatches = 0;
  let textScore = 0;
  let textMatches = 0;

  for (const token of tokens) {
    // 1) tag：命中权重最高
    let exact = false;
    let partial = false;
    for (const tag of tags) {
      if (tag === token) {
        exact = true;
        break;
      }
      if (tag.includes(token) || (tag.length >= 2 && token.includes(tag))) partial = true;
    }
    if (exact) tagScore += cfg.tagWeight;
    else if (partial) tagScore += cfg.tagPartialWeight;

    // 2) scope 匹配加权
    if (scope && scopeMatches < cfg.maxScopeMatches && (scopeTokens.has(token) || scope.includes(token))) {
      scopeScore += cfg.scopeWeight;
      scopeMatches += 1;
    }

    // 3) 正文关键词命中（次之）
    if (text && textMatches < cfg.maxTextMatches && text.includes(token)) {
      textScore += cfg.textWeight;
      textMatches += 1;
    }
  }

  const base = tagScore + scopeScore + textScore;
  if (!(base > 0)) return 0;

  const hits = typeof entry.hits === 'number' && Number.isFinite(entry.hits) && entry.hits > 0 ? entry.hits : 0;
  const hitsBonus = Math.log2(1 + hits) * cfg.hitsWeight;

  const stamps = [entry.lastUsedAt, entry.updatedAt, entry.createdAt]
    .filter(value => typeof value === 'number' && Number.isFinite(value));
  const reference = stamps.length ? Math.max(...stamps) : nowMs;
  const age = Math.max(0, nowMs - reference);
  const freshness = Math.pow(0.5, age / cfg.halfLifeMs);
  const factor = cfg.decayFloor + (1 - cfg.decayFloor) * freshness;
  return (base + hitsBonus) * factor;
}

// ---------------------------------------------------------------------------
// 条目脱敏 / 校验（纯函数）
// ---------------------------------------------------------------------------

/**
 * 记忆条目规范化（脱敏 + 截断 + 校验，纯函数，不修改入参）：
 * - kind 必须为 preference / site / action 之一；
 * - scope 归一化（默认 'global'）；
 * - text 先脱敏（默认 redact.js 占位符口径）再截断到 maxTextLength；脱敏异常/结果为空 → 拒绝入库；
 * - tags 逐项脱敏 + 截断（≤ tagMaxLength）+ 去重（大小写不敏感）+ 最多 maxTags 个；
 * - dataLevel ∈ {L1, L2}，缺省按 kind 取 DEFAULT_DATA_LEVEL_BY_KIND；
 * - source ∈ {user, auto}，缺省 'user'。
 *
 * @param {object} input 原始条目（可含 kind/scope/text/tags/dataLevel/source）
 * @param {{ maxTextLength?: number, maxTags?: number, tagMaxLength?: number, redact?: Function }} [options]
 * @returns {{ ok: true, entry: { kind: string, scope: string, text: string, tags: string[], dataLevel: string, source: string } } | { ok: false, error: string }}
 */
function sanitizeMemoryEntry(input, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const maxTextLength = normalizePositiveInt(opts.maxTextLength, MEMORY_TEXT_MAX);
  const maxTags = normalizePositiveInt(opts.maxTags, MEMORY_MAX_TAGS);
  const tagMaxLength = normalizePositiveInt(opts.tagMaxLength, MEMORY_TAG_MAX);
  const redact = typeof opts.redact === 'function' ? opts.redact : defaultRedactText;

  if (!isPlainObject(input)) return { ok: false, error: '记忆条目必须是对象' };
  const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
  if (!KIND_SET.has(kind)) return { ok: false, error: 'kind 非法：需为 ' + MEMORY_KINDS.join(' / ') + ' 之一' };
  if (typeof input.text !== 'string') return { ok: false, error: 'text 必须是非空字符串' };

  let text;
  try {
    text = redactLine(input.text, redact);
  } catch {
    return { ok: false, error: 'text 脱敏失败，已拒绝入库' };
  }
  if (!text) return { ok: false, error: 'text 不能为空' };
  text = cutText(text, maxTextLength);

  const scope = normalizeScope(input.scope);

  const tags = [];
  if (Array.isArray(input.tags)) {
    const seen = new Set();
    for (const rawTag of input.tags) {
      if (typeof rawTag !== 'string') continue;
      let tag;
      try {
        tag = cutText(redactLine(rawTag, redact), tagMaxLength);
      } catch {
        continue;
      }
      if (!tag) continue;
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tags.push(tag);
      if (tags.length >= maxTags) break;
    }
  }

  return {
    ok: true,
    entry: {
      kind,
      scope,
      text,
      tags,
      dataLevel: pickDataLevel(input.dataLevel, kind),
      source: pickSource(input.source),
    },
  };
}

// ---------------------------------------------------------------------------
// 召回摘要 token 预算辅助
// ---------------------------------------------------------------------------

// 在 token 预算内返回 text 能保留的最大前缀字符数（不切半截占位符）。
function fitPrefixLength(text, budget) {
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (estimateTextTokens(safeSlice(text, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return shrinkPastPlaceholder(text, lo);
}

// 把 text 裁剪到 ≤ maxTokens（estimateTextTokens 口径）：二分字符数（估算对前缀长度单调不减）；
// 截断时预留省略号空间，输出以 '…' 收尾。
function fitTokens(text, maxTokens) {
  if (maxTokens <= 0 || typeof text !== 'string' || !text) return '';
  if (estimateTextTokens(text) <= maxTokens) return text;
  if (maxTokens > 1) {
    const length = fitPrefixLength(text, maxTokens - 1);
    const head = safeSlice(text, length).replace(/\s+$/, '');
    if (head && estimateTextTokens(head + '…') <= maxTokens) return head + '…';
  }
  return safeSlice(text, fitPrefixLength(text, maxTokens)).replace(/\s+$/, '');
}

function shortScope(scope) {
  if (typeof scope !== 'string' || !scope || scope === 'global') return '';
  return scope.replace(/^https?:\/\//i, '');
}

// 召回摘要行格式：`- [偏好] 内容` / `- [站点@github.com] 内容` / `- [操作@...] 内容`
function formatRecallLine(entry) {
  const label = MEMORY_KIND_LABELS[entry.kind] || entry.kind;
  const scope = shortScope(entry.scope);
  return '- [' + (scope ? label + '@' + scope : label) + '] ' + entry.text;
}

// ---------------------------------------------------------------------------
// 索引键 / 排序辅助
// ---------------------------------------------------------------------------

function canonicalText(text) {
  return String(text).toLowerCase().replace(/\s+/g, ' ').trim();
}

function dedupeKey(kind, scope, text) {
  return kind + '\u0000' + scope + '\u0000' + canonicalText(text);
}

function idNumber(id) {
  const match = typeof id === 'string' ? FORMAT_ID_PATTERN.exec(id) : null;
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function compareId(a, b) {
  const left = idNumber(a);
  const right = idNumber(b);
  if (left !== right) return left - right;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function mergeTags(existing, incoming) {
  const out = [];
  const seen = new Set();
  for (const tag of [...(existing || []), ...(incoming || [])]) {
    if (typeof tag !== 'string' || !tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MEMORY_MAX_TAGS) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 记忆存储
// ---------------------------------------------------------------------------

/**
 * 创建长期记忆存储。
 *
 * @param {object} [options]
 * @param {string} [options.file] 持久化文件路径；空串 = 纯内存（不触碰磁盘）
 * @param {number} [options.maxEntries] 容量上限（默认 200）
 * @param {number} [options.maxTextLength] text 截断上限（默认 240）
 * @param {{ encrypt: Function, decrypt: Function }|null} [options.encryption] 加密适配器（同步或 Promise 返回值均可）
 * @param {Function|number} [options.now] 时间源（默认 Date.now）
 * @param {Function} [options.redact] 脱敏函数（默认 redact.js 占位符脱敏，每次调用新建上下文）
 * @param {object} [options.scoring] 召回打分权重覆盖（见 SCORING_DEFAULTS）
 */
function createMemoryStore(options = {}) {
  const settings = isPlainObject(options) ? options : {};
  const file = typeof settings.file === 'string' && settings.file.trim() ? settings.file.trim() : '';
  const clock = typeof settings.now === 'function' || typeof settings.now === 'number' ? settings.now : Date.now;
  const maxEntries = normalizePositiveInt(settings.maxEntries, MEMORY_MAX_ENTRIES);
  const maxTextLength = normalizePositiveInt(settings.maxTextLength, MEMORY_TEXT_MAX);
  const redact = typeof settings.redact === 'function' ? settings.redact : defaultRedactText;
  const scoring = resolveScoring(settings.scoring);
  const encryption = settings.encryption || null;
  if (encryption !== null) {
    if (typeof encryption !== 'object' || typeof encryption.encrypt !== 'function' || typeof encryption.decrypt !== 'function') {
      throw new TypeError('memory encryption adapter must provide encrypt() and decrypt()');
    }
  }
  const sanitizeOptions = {
    maxTextLength,
    maxTags: MEMORY_MAX_TAGS,
    tagMaxLength: MEMORY_TAG_MAX,
    redact,
  };

  /** @type {Map<string, object>} id → 内部条目 */
  const entries = new Map();
  let nextId = 1;
  let evictions = 0;   // 累计 LRU 淘汰条数（不随 clear 重置）
  let recalls = 0;     // 累计成功召回次数（返回 ≥1 条；不随 clear 重置）
  let writes = 0;      // 成功落盘次数
  let loadWarning = '';
  let saveWarning = '';
  let lastWriteError = '';
  let disposed = false;
  let tmpSeq = 0;
  let writePromise = null;
  let dirty = false;           // 内存状态相对磁盘是否存在未落盘变更

  let readyResolve;
  const ready = new Promise(resolve => { readyResolve = resolve; });
  let loadDone = false;
  let loadReport = { ok: true, loaded: 0, skipped: 0, warning: '', source: 'memory' };

  function currentTime() {
    let value;
    try {
      value = typeof clock === 'function' ? clock() : clock;
    } catch {
      value = Date.now();
    }
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value);
    if (value instanceof Date && Number.isFinite(value.getTime())) return Math.floor(value.getTime());
    return Date.now();
  }

  // 对外返回的条目副本：浅拷贝 + tags 冻结，整体冻结（调用方无法篡改内部状态）。
  function toPublicEntry(entry) {
    return Object.freeze({ ...entry, tags: Object.freeze(entry.tags.slice()) });
  }

  function findByKey(key) {
    for (const entry of entries.values()) {
      if (dedupeKey(entry.kind, entry.scope, entry.text) === key) return entry;
    }
    return null;
  }

  function allocateId() {
    let id = 'm' + nextId;
    nextId += 1;
    while (entries.has(id)) {
      id = 'm' + nextId;
      nextId += 1;
    }
    return id;
  }

  // 按 LRU（lastUsedAt 最旧；其次 createdAt 最旧；再其次 id 小）淘汰一条。
  function evictOne() {
    let victim = null;
    for (const entry of entries.values()) {
      if (!victim) {
        victim = entry;
        continue;
      }
      if (entry.lastUsedAt < victim.lastUsedAt
        || (entry.lastUsedAt === victim.lastUsedAt && entry.createdAt < victim.createdAt)
        || (entry.lastUsedAt === victim.lastUsedAt && entry.createdAt === victim.createdAt && compareId(entry.id, victim.id) < 0)) {
        victim = entry;
      }
    }
    if (!victim) return null;
    entries.delete(victim.id);
    evictions += 1;
    return victim;
  }

  function hasNonPublicEntry() {
    for (const entry of entries.values()) {
      if (entry.dataLevel !== 'L1') return true;
    }
    return false;
  }

  // --- 持久化原语 ---

  function atomicWriteSync(target, buffer) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      fs.writeFileSync(temporary, buffer, { mode: 0o600 });
      fs.renameSync(temporary, target);
    } finally {
      try { fs.unlinkSync(temporary); } catch { /* 已 rename 或无需清理 */ }
    }
  }

  async function atomicWriteAsync(target, buffer) {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      await fsp.writeFile(temporary, buffer, { mode: 0o600 });
      await fsp.rename(temporary, target);
    } finally {
      await fsp.rm(temporary, { force: true }).catch(() => {});
    }
  }

  function toWritableBuffer(encoded) {
    if (typeof encoded === 'string') return Buffer.from(encoded, 'utf8');
    if (Buffer.isBuffer(encoded)) return encoded;
    if (encoded instanceof Uint8Array) return Buffer.from(encoded);
    throw new TypeError('memory encryption adapter must return string or Buffer');
  }

  function encodePayload() {
    const payload = {
      version: MEMORY_FILE_VERSION,
      savedAt: Date.now(),
      encryption: encryption ? 'adapter' : 'none',
      entries: Array.from(entries.values(), entry => ({ ...entry, tags: entry.tags.slice() })),
    };
    return JSON.stringify(payload);
  }

  function markSaveFailure(message) {
    lastWriteError = message;
    saveWarning = message;
    dirty = true;
  }

  function markSaveSuccess() {
    writes += 1;
    lastWriteError = '';
    saveWarning = '';
    loadWarning = '';
    dirty = false;
  }

  /**
   * 立即落盘：
   * - 无 file / 已 dispose → false；
   * - 无 encryption 且存在 L2（非 L1）条目 → 拒绝明文落盘，返回 false 并记录 saveWarning；
   * - 同步适配器 / 明文：返回 boolean；异步适配器：返回 Promise<boolean>。
   */
  function flush() {
    if (disposed || !file) return false;
    if (!loadDone) return ready.then(() => flush());
    if (writePromise) {
      return writePromise.then(() => flush(), () => flush());
    }
    // 未提供加密适配器时绝不把 L2 条目明文落盘（不静默降级）。
    if (!encryption && hasNonPublicEntry()) {
      markSaveFailure(MEMORY_SAVE_BLOCKED_WARNING);
      return false;
    }
    let json;
    try {
      json = encodePayload();
    } catch (error) {
      markSaveFailure(errorMessage(error));
      return false;
    }
    if (!encryption) {
      try {
        atomicWriteSync(file, Buffer.from(json, 'utf8'));
        markSaveSuccess();
        return true;
      } catch (error) {
        markSaveFailure(errorMessage(error));
        return false;
      }
    }
    let encoded;
    try {
      encoded = encryption.encrypt(json);
    } catch (error) {
      markSaveFailure(errorMessage(error));
      return false;
    }
    if (isThenable(encoded)) {
      let task;
      task = Promise.resolve(encoded)
        .then(buffer => atomicWriteAsync(file, Buffer.concat([MEMORY_FILE_MAGIC, toWritableBuffer(buffer)])))
        .then(() => {
          markSaveSuccess();
          return true;
        }, error => {
          markSaveFailure(errorMessage(error));
          return false;
        })
        .finally(() => {
          if (writePromise === task) writePromise = null;
        });
      writePromise = task;
      return task;
    }
    try {
      atomicWriteSync(file, Buffer.concat([MEMORY_FILE_MAGIC, toWritableBuffer(encoded)]));
      markSaveSuccess();
      return true;
    } catch (error) {
      markSaveFailure(errorMessage(error));
      return false;
    }
  }

  // 变更操作后的自动落盘：异步适配器时后台写盘、不阻塞调用方（错误记录在 stats 中）。
  function persistNow() {
    if (!file || disposed) return false;
    const result = flush();
    if (isThenable(result)) result.catch(() => {});
    return result;
  }

  // --- 载入 ---

  function startsWithMagic(buffer) {
    return buffer.length >= MEMORY_FILE_MAGIC.length
      && buffer.subarray(0, MEMORY_FILE_MAGIC.length).equals(MEMORY_FILE_MAGIC);
  }

  function quarantine() {
    const backup = file + '.corrupt';
    let isolated = false;
    try {
      fs.rmSync(backup, { force: true });
      fs.renameSync(file, backup);
      isolated = true;
    } catch {
      isolated = false;
    }
    return isolated;
  }

  function parsePayload(text) {
    let content = text;
    if (Buffer.isBuffer(content)) content = content.toString('utf8');
    if (typeof content !== 'string') throw new TypeError('memory decrypt result must be string or Buffer');
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed)) return parsed;
    if (isPlainObject(parsed) && Array.isArray(parsed.entries)) return parsed.entries;
    throw new TypeError('memory payload shape invalid');
  }

  // 读入条目重新脱敏校验 + 去重 + 保留最近使用的 maxEntries 条。
  function adoptLoaded(list) {
    if (disposed) return { loaded: 0, skipped: 0 };
    const base = currentTime();
    const candidates = [];
    let skipped = 0;
    for (const raw of list) {
      if (!isPlainObject(raw)) {
        skipped += 1;
        continue;
      }
      const result = sanitizeMemoryEntry(raw, sanitizeOptions);
      if (!result.ok) {
        skipped += 1;
        continue;
      }
      const createdAtRaw = toNonNegativeNumber(raw.createdAt);
      const createdAt = createdAtRaw === undefined ? base : Math.floor(createdAtRaw);
      const updatedAtRaw = toNonNegativeNumber(raw.updatedAt);
      const updatedAt = updatedAtRaw === undefined ? createdAt : Math.floor(updatedAtRaw);
      const lastUsedRaw = toNonNegativeNumber(raw.lastUsedAt);
      const lastUsedAt = lastUsedRaw === undefined ? updatedAt : Math.floor(lastUsedRaw);
      const hitsRaw = toNonNegativeNumber(raw.hits);
      const hits = hitsRaw === undefined ? 0 : Math.floor(hitsRaw);
      candidates.push({
        id: typeof raw.id === 'string' && MEMORY_ID_PATTERN.test(raw.id) ? raw.id : '',
        entry: result.entry,
        createdAt,
        updatedAt,
        lastUsedAt,
        hits,
      });
    }
    if (!candidates.length) return { loaded: 0, skipped };

    // 同一 (kind, scope, 规范化 text) 去重：按最后使用时间升序，保留更新的那条。
    candidates.sort((a, b) => (a.lastUsedAt - b.lastUsedAt) || (a.createdAt - b.createdAt));
    let selected = candidates;
    if (candidates.length > maxEntries) {
      skipped += candidates.length - maxEntries;
      selected = candidates.slice(candidates.length - maxEntries);
    }

    const usedIds = new Set(entries.keys());
    const seenKeys = new Set();
    for (const entry of entries.values()) seenKeys.add(dedupeKey(entry.kind, entry.scope, entry.text));

    let loaded = 0;
    for (const item of selected) {
      const key = dedupeKey(item.entry.kind, item.entry.scope, item.entry.text);
      if (seenKeys.has(key)) {
        skipped += 1;
        continue;
      }
      seenKeys.add(key);
      let id = '';
      if (item.id && !usedIds.has(item.id)) {
        id = item.id;
        const match = FORMAT_ID_PATTERN.exec(id);
        if (match) {
          const number = Number(match[1]);
          if (Number.isSafeInteger(number) && number >= nextId) nextId = number + 1;
        }
      } else {
        id = allocateId();
      }
      usedIds.add(id);
      entries.set(id, {
        id,
        kind: item.entry.kind,
        scope: item.entry.scope,
        text: item.entry.text,
        tags: item.entry.tags.slice(),
        dataLevel: item.entry.dataLevel,
        source: item.entry.source,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        hits: item.hits,
        lastUsedAt: item.lastUsedAt,
      });
      loaded += 1;
    }
    while (entries.size > maxEntries) {
      if (!evictOne()) break;
    }
    return { loaded, skipped };
  }

  function finishLoad(report) {
    if (loadDone) return;
    loadDone = true;
    loadReport = report;
    readyResolve({ ...report });
  }

  function finishCorrupt() {
    const isolated = quarantine();
    loadWarning = isolated ? MEMORY_CORRUPT_WARNING : MEMORY_QUARANTINE_FAILED_WARNING;
    finishLoad({ ok: false, loaded: 0, skipped: 0, warning: loadWarning, source: 'corrupt' });
  }

  function finishAdopted(list, source) {
    const adopted = adoptLoaded(list);
    finishLoad({ ok: true, loaded: adopted.loaded, skipped: adopted.skipped, warning: '', source });
  }

  function startLoad() {
    if (!file) {
      finishLoad({ ok: true, loaded: 0, skipped: 0, warning: '', source: 'memory' });
      return;
    }
    let buffer;
    try {
      buffer = fs.readFileSync(file);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        finishLoad({ ok: true, loaded: 0, skipped: 0, warning: '', source: 'file' });
        return;
      }
      loadWarning = MEMORY_READ_WARNING;
      finishLoad({ ok: false, loaded: 0, skipped: 0, warning: loadWarning, source: 'file' });
      return;
    }

    if (startsWithMagic(buffer)) {
      if (!encryption) {
        // 加密文件需要适配器；保留原文件不隔离（加密服务可能稍后恢复），跳过载入。
        loadWarning = MEMORY_ENCRYPTION_UNAVAILABLE_WARNING;
        finishLoad({ ok: false, loaded: 0, skipped: 0, warning: loadWarning, source: 'encrypted' });
        return;
      }
      let decrypted;
      try {
        decrypted = encryption.decrypt(buffer.subarray(MEMORY_FILE_MAGIC.length));
      } catch {
        finishCorrupt();
        return;
      }
      if (isThenable(decrypted)) {
        Promise.resolve(decrypted).then(text => {
          let list;
          try {
            list = parsePayload(text);
          } catch {
            finishCorrupt();
            return;
          }
          finishAdopted(list, 'encrypted');
        }, () => {
          finishCorrupt();
        }).then(() => {}, () => {});
        return;
      }
      let list;
      try {
        list = parsePayload(decrypted);
      } catch {
        finishCorrupt();
        return;
      }
      finishAdopted(list, 'encrypted');
      return;
    }

    // 明文 JSON（仅 L1 条目时写入，或历史明文文件）：读入后同样重新脱敏校验。
    let list;
    try {
      list = parsePayload(buffer.toString('utf8'));
    } catch {
      finishCorrupt();
      return;
    }
    finishAdopted(list, 'plain');
  }

  // --- 对外 API ---

  /**
   * 新增记忆条目（入库前强制脱敏 + 截断）：
   * - 同 (kind, scope, 规范化 text) 去重合并：保留原 id/createdAt，合并 tags，hits 递增，更新 updatedAt/lastUsedAt；
   * - 容量满时按 LRU 淘汰一条（evictions 累加）；
   * - 返回冻结的条目副本；非法入参返回 { error }，不抛。
   * @param {object} input
   * @param {{ persist?: boolean }} [addOptions] persist=false 时只改内存，稍后统一 flush()
   */
  function add(input, addOptions = {}) {
    if (disposed) return { error: MEMORY_DISPOSED_ERROR };
    const opts = isPlainObject(addOptions) ? addOptions : {};
    const persist = opts.persist !== false;
    const result = sanitizeMemoryEntry(input, sanitizeOptions);
    if (!result.ok) return { error: result.error };
    const sanitized = result.entry;
    const nowValue = currentTime();
    const key = dedupeKey(sanitized.kind, sanitized.scope, sanitized.text);
    const existing = findByKey(key);
    if (existing) {
      existing.tags = mergeTags(existing.tags, sanitized.tags);
      existing.dataLevel = existing.dataLevel === 'L2' || sanitized.dataLevel === 'L2' ? 'L2' : 'L1';
      existing.source = existing.source === 'user' || sanitized.source === 'user' ? 'user' : 'auto';
      existing.hits += 1;
      existing.updatedAt = nowValue;
      existing.lastUsedAt = nowValue;
      dirty = true;
      if (persist) persistNow();
      return toPublicEntry(existing);
    }
    if (entries.size >= maxEntries) evictOne();
    const id = allocateId();
    const entry = {
      id,
      kind: sanitized.kind,
      scope: sanitized.scope,
      text: sanitized.text,
      tags: sanitized.tags.slice(),
      dataLevel: sanitized.dataLevel,
      source: sanitized.source,
      createdAt: nowValue,
      updatedAt: nowValue,
      hits: 0,
      lastUsedAt: nowValue,
    };
    entries.set(id, entry);
    dirty = true;
    if (persist) persistNow();
    return toPublicEntry(entry);
  }

  /**
   * 更新条目内容字段（kind/scope/text/tags/dataLevel/source；id/createdAt/hits/lastUsedAt 由存储管理）。
   * 修改后的内容会重新脱敏 + 校验；与其它条目重复时拒绝。返回冻结副本或 { error }。
   */
  function update(id, patch, updateOptions = {}) {
    if (disposed) return { error: MEMORY_DISPOSED_ERROR };
    const current = typeof id === 'string' ? entries.get(id) : undefined;
    if (!current) return { error: '记忆条目不存在：' + String(id) };
    if (!isPlainObject(patch)) return { error: '更新内容必须是对象' };
    const opts = isPlainObject(updateOptions) ? updateOptions : {};
    const persist = opts.persist !== false;
    const merged = {
      kind: patch.kind !== undefined ? patch.kind : current.kind,
      scope: patch.scope !== undefined ? patch.scope : current.scope,
      text: patch.text !== undefined ? patch.text : current.text,
      tags: patch.tags !== undefined ? patch.tags : current.tags,
      dataLevel: patch.dataLevel !== undefined ? patch.dataLevel : current.dataLevel,
      source: patch.source !== undefined ? patch.source : current.source,
    };
    const result = sanitizeMemoryEntry(merged, sanitizeOptions);
    if (!result.ok) return { error: result.error };
    const next = result.entry;
    const key = dedupeKey(next.kind, next.scope, next.text);
    const conflict = findByKey(key);
    if (conflict && conflict.id !== id) return { error: '与已有记忆条目重复：' + conflict.id };
    current.kind = next.kind;
    current.scope = next.scope;
    current.text = next.text;
    current.tags = next.tags.slice();
    current.dataLevel = next.dataLevel;
    current.source = next.source;
    current.updatedAt = currentTime();
    dirty = true;
    if (persist) persistNow();
    return toPublicEntry(current);
  }

  /** 删除条目：存在并删除返回 true；不存在/已释放返回 false。 */
  function remove(id, removeOptions = {}) {
    if (disposed) return false;
    if (typeof id !== 'string' || !entries.has(id)) return false;
    const opts = isPlainObject(removeOptions) ? removeOptions : {};
    entries.delete(id);
    dirty = true;
    if (opts.persist !== false) persistNow();
    return true;
  }

  /**
   * 清空全部条目（evictions / recalls / writes 统计保持累计不清零）。
   * 有 file 且 persist !== false 时立即落盘：返回 true（无 file）/ boolean / Promise<boolean>（异步适配器）。
   */
  function clear(clearOptions = {}) {
    if (disposed) return false;
    const opts = isPlainObject(clearOptions) ? clearOptions : {};
    entries.clear();
    if (file) dirty = true;
    if (opts.persist === false || !file) return true;
    return flush();
  }

  /**
   * 列出条目（冻结副本），按 updatedAt 倒序（最新在前）；支持 kind / scope 过滤与 limit。
   */
  function list(filter = {}) {
    const opts = isPlainObject(filter) ? filter : {};
    let kindSet = null;
    if (opts.kind !== undefined && opts.kind !== null) {
      const wanted = typeof opts.kind === 'string' ? [opts.kind] : Array.isArray(opts.kind) ? opts.kind : [];
      kindSet = new Set(wanted.filter(item => typeof item === 'string' && KIND_SET.has(item.trim())).map(item => item.trim()));
    }
    let scope = null;
    if (typeof opts.scope === 'string' && opts.scope.trim()) scope = normalizeScope(opts.scope);
    let limit = null;
    if (typeof opts.limit === 'number' && Number.isFinite(opts.limit)) limit = Math.max(0, Math.floor(opts.limit));

    const out = [];
    for (const entry of entries.values()) {
      if (kindSet && !kindSet.has(entry.kind)) continue;
      if (scope && entry.scope !== scope) continue;
      out.push(entry);
    }
    out.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt) || compareId(b.id, a.id));
    const sliced = limit === null ? out : out.slice(0, limit);
    return sliced.map(toPublicEntry);
  }

  /** 读取单条（冻结副本）；不存在返回 null。 */
  function get(id) {
    const entry = typeof id === 'string' ? entries.get(id) : undefined;
    return entry ? toPublicEntry(entry) : null;
  }

  /**
   * 按需召回（关键词/规则优先）：
   * - query 分词后与 tag（权重最高）/ scope / 正文关键词匹配；显式 scope 参与过滤（精确匹配或 'global' 条目）
   *   并作为附加关键词参与打分；无任何匹配返回 { entries: [], tokens: 0 }；
   * - 按分数倒序取前 maxEntries 条（默认 2），装配为可直接注入提示的摘要串 text，
   *   text 的 token 估算（estimateTextTokens）不超过 maxTokens（默认 120）；超预算时截断该条并停止追加；
   * - 返回的条目 hits 递增、lastUsedAt 更新为当前时间；默认只在内存更新（不写盘），persist: true 才触发 flush()。
   *
   * @param {string} query
   * @param {{ maxEntries?: number, scope?: string, kinds?: string[]|string, maxTokens?: number, persist?: boolean, now?: number }} [recallOptions]
   * @returns {{ entries: object[], tokens: number, text?: string }}
   */
  function recall(query, recallOptions = {}) {
    if (disposed) return { entries: [], tokens: 0 };
    const opts = isPlainObject(recallOptions) ? recallOptions : {};

    const rawLimit = opts.maxEntries === undefined || opts.maxEntries === null
      ? MEMORY_RECALL_DEFAULT_ENTRIES
      : opts.maxEntries;
    let entryLimit = normalizePositiveInt(rawLimit, MEMORY_RECALL_DEFAULT_ENTRIES);
    if (entryLimit > MEMORY_RECALL_HARD_MAX_ENTRIES) entryLimit = MEMORY_RECALL_HARD_MAX_ENTRIES;

    const rawTokens = opts.maxTokens === undefined || opts.maxTokens === null
      ? MEMORY_RECALL_DEFAULT_MAX_TOKENS
      : opts.maxTokens;
    let maxTokens = typeof rawTokens === 'number' && Number.isFinite(rawTokens) ? Math.floor(rawTokens) : MEMORY_RECALL_DEFAULT_MAX_TOKENS;
    if (maxTokens < 1) return { entries: [], tokens: 0 };

    const scopeFilter = typeof opts.scope === 'string' && opts.scope.trim() ? normalizeScope(opts.scope) : '';
    let kindSet = null;
    if (opts.kinds !== undefined && opts.kinds !== null) {
      const wanted = typeof opts.kinds === 'string' ? [opts.kinds] : Array.isArray(opts.kinds) ? opts.kinds : [];
      kindSet = new Set(wanted.filter(item => typeof item === 'string' && KIND_SET.has(item.trim())).map(item => item.trim()));
    }
    const queryText = typeof query === 'string' ? query : '';
    if (!queryText.trim() && !scopeFilter) return { entries: [], tokens: 0 };
    const tokens = tokenizeQuery(queryText);
    if (scopeFilter) {
      // 显式 scope 作为附加关键词参与打分（让站点相关条目获得 scope 加权）。
      const seen = new Set(tokens);
      for (const token of tokenizeQuery(scopeFilter)) {
        if (seen.has(token)) continue;
        seen.add(token);
        tokens.push(token);
        if (tokens.length >= MAX_QUERY_TOKENS) break;
      }
    }
    if (!tokens.length) return { entries: [], tokens: 0 };

    const nowMs = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : currentTime();
    const scored = [];
    for (const entry of entries.values()) {
      if (kindSet && !kindSet.has(entry.kind)) continue;
      if (scopeFilter && entry.scope !== scopeFilter && entry.scope !== 'global') continue;
      const score = scoreMemoryEntry(entry, tokens, nowMs, scoring);
      if (score > 0) scored.push({ entry, score });
    }
    if (!scored.length) return { entries: [], tokens: 0 };
    scored.sort((a, b) => (b.score - a.score)
      || (b.entry.lastUsedAt - a.entry.lastUsedAt)
      || (b.entry.updatedAt - a.entry.updatedAt)
      || compareId(a.entry.id, b.entry.id));

    // 按 token 预算装配摘要：完整装得下就装，装不下则裁剪当前这条后停止追加。
    const chosen = [];
    const lines = [];
    let usedTokens = 0;
    for (const item of scored) {
      if (chosen.length >= entryLimit) break;
      const line = formatRecallLine(item.entry);
      const joined = lines.length ? lines.join('\n') + '\n' + line : line;
      const total = estimateTextTokens(joined);
      if (total <= maxTokens) {
        lines.push(line);
        chosen.push(item.entry);
        usedTokens = total;
        continue;
      }
      const remain = maxTokens - usedTokens;
      if (remain < MEMORY_RECALL_MIN_TOKENS) break;
      const fitted = fitTokens(line, remain);
      if (!fitted) break;
      const nextText = lines.length ? lines.join('\n') + '\n' + fitted : fitted;
      const nextTotal = estimateTextTokens(nextText);
      if (nextTotal > maxTokens) break;
      lines.push(fitted);
      chosen.push(item.entry);
      usedTokens = nextTotal;
      break;
    }
    if (!chosen.length) return { entries: [], tokens: 0 };

    const text = lines.join('\n');
    const tokensUsed = estimateTextTokens(text);
    for (const entry of chosen) {
      entry.hits += 1;
      entry.lastUsedAt = nowMs;
    }
    recalls += 1;
    if (opts.persist === true) {
      dirty = true;
      persistNow();
    }
    return { entries: chosen.map(toPublicEntry), tokens: tokensUsed, text };
  }

  /** 统计快照（只读）；persisted 表示「磁盘与内存一致」（无未落盘变更、无在途写、无落盘告警）。 */
  function stats() {
    const byKind = { preference: 0, site: 0, action: 0 };
    const byDataLevel = { L1: 0, L2: 0 };
    let hits = 0;
    let totalBytes = 0;
    for (const entry of entries.values()) {
      if (Object.prototype.hasOwnProperty.call(byKind, entry.kind)) byKind[entry.kind] += 1;
      if (entry.dataLevel === 'L1' || entry.dataLevel === 'L2') byDataLevel[entry.dataLevel] += 1;
      hits += entry.hits;
      try {
        totalBytes += Buffer.byteLength(JSON.stringify(entry), 'utf8');
      } catch {
        // 序列化异常不计入字节数。
      }
    }
    return {
      entries: entries.size,
      byKind,
      byDataLevel,
      maxEntries,
      maxTextLength,
      totalBytes,
      hits,
      evictions,
      recalls,
      file,
      encryption: encryption ? 'adapter' : 'none',
      persisted: Boolean(file) && loadDone && !writePromise && !dirty && !saveWarning && !disposed,
      writes,
      loadWarning,
      saveWarning,
      storageWarning: saveWarning || loadWarning,
      lastWriteError,
      disposed,
    };
  }

  /**
   * 读取初始化载入报告：同步适配器返回对象，异步适配器返回 Promise；初始化时已自动载入，再次调用幂等。
   * @returns {{ ok: boolean, loaded: number, skipped: number, warning: string, source: string } | Promise<{ ok: boolean, loaded: number, skipped: number, warning: string, source: string }>}
   */
  function load() {
    if (loadDone) return { ...loadReport };
    return ready.then(report => ({ ...report }));
  }

  /** 初始化（载入 / 解密）完成的 Promise；始终 resolve。 */
  function whenReady() {
    return ready.then(report => ({ ...report }));
  }

  /** 释放存储：置 disposed（无定时器/监听需要清理）；之后写操作返回错误/false，召回返回空结果。 */
  function dispose() {
    disposed = true;
  }

  startLoad();

  return {
    add,
    update,
    remove,
    clear,
    list,
    get,
    recall,
    stats,
    flush,
    load,
    whenReady,
    dispose,
  };
}

// ---------------------------------------------------------------------------
// 工具元数据（供集成方并入 src/shared/agent-tool-meta.js；字段形状与 TOOL_META 项一致）
// ---------------------------------------------------------------------------

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

/**
 * 记忆工具元数据建议值：
 * - save_memory：R1（可逆本地变更，可被 delete_memory 撤销）、dataLevel L2（写入内容属用户数据）、
 *   persistable true（同站点可记住放行，与 save_skill 同属本地写入）；
 * - list_memories：R0 只读、dataLevel L2（返回用户记忆内容，与 list_skills 口径一致）、persistable false；
 * - delete_memory：R2（影响用户数据）、alwaysConfirm true（不可逆删除用户数据须逐次确认）、persistable false、
 *   dataLevel L0（仅回执，不外发记忆内容）。
 * group 暂用既有 'skills'（记忆与技能同属助手持久化知识域）；若集成方在 TOOL_GROUPS 新增 'memory' 可同步改换。
 */
const MEMORY_TOOL_META = deepFreeze({
  save_memory: {
    name: 'save_memory',
    group: 'skills',
    risk: 'R1',
    dataLevel: 'L2',
    reads: ['user-data:memory'],
    sideEffects: 'local-write',
    alwaysConfirm: false,
    persistable: true,
    confirmTemplate: null,
    outputProfile: { tier: 'tiny', typicalChars: 180, maxChars: 1000 },
    duration: 'instant',
  },
  list_memories: {
    name: 'list_memories',
    group: 'skills',
    risk: 'R0',
    dataLevel: 'L2',
    reads: ['user-data:memory'],
    sideEffects: 'read',
    alwaysConfirm: false,
    persistable: false,
    confirmTemplate: null,
    outputProfile: { tier: 'small', typicalChars: 800, maxChars: 4000 },
    duration: 'instant',
  },
  delete_memory: {
    name: 'delete_memory',
    group: 'skills',
    risk: 'R2',
    dataLevel: 'L0',
    reads: ['user-data:memory'],
    sideEffects: 'local-write',
    alwaysConfirm: true,
    persistable: false,
    confirmTemplate: null,
    outputProfile: { tier: 'tiny', typicalChars: 80, maxChars: 300 },
    duration: 'instant',
  },
});

const MEMORY_TOOL_NAMES = Object.freeze(Object.keys(MEMORY_TOOL_META));

module.exports = {
  // 常量
  MEMORY_KINDS,
  MEMORY_DATA_LEVELS,
  MEMORY_FILE_VERSION,
  MEMORY_FILE_MAGIC,
  MEMORY_TEXT_MAX,
  MEMORY_MAX_ENTRIES,
  MEMORY_MAX_TAGS,
  MEMORY_TAG_MAX,
  MEMORY_SCOPE_MAX,
  MEMORY_TEXT_INPUT_MAX,
  MEMORY_RECALL_DEFAULT_ENTRIES,
  MEMORY_RECALL_DEFAULT_MAX_TOKENS,
  MEMORY_RECALL_HARD_MAX_ENTRIES,
  MEMORY_RECALL_MIN_TOKENS,
  MEMORY_KIND_LABELS,
  DEFAULT_DATA_LEVEL_BY_KIND,
  MEMORY_L2_CATEGORY,
  MEMORY_CORRUPT_WARNING,
  MEMORY_QUARANTINE_FAILED_WARNING,
  MEMORY_READ_WARNING,
  MEMORY_ENCRYPTION_UNAVAILABLE_WARNING,
  MEMORY_SAVE_BLOCKED_WARNING,
  MEMORY_DISPOSED_ERROR,
  SCORING_DEFAULTS,
  MEMORY_TOOL_META,
  MEMORY_TOOL_NAMES,
  // 函数
  createMemoryStore,
  sanitizeMemoryEntry,
  scoreMemoryEntry,
  tokenizeQuery,
  normalizeScope,
  defaultRedactText,
};
