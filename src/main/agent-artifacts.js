'use strict';

/**
 * C2 工具结果外置与渐进披露（Artifact Store，CommonJS）。
 *
 * 职责：
 * - createArtifactStore：会话内 artifact 存储（条数/字节双上限、最旧优先驱逐、单条超限截断、分页读取）；
 * - buildPreview：纯函数预览（JSON 结构摘要 + 原文 head 节选；非 JSON head/tail 节选）；
 * - externalizeToolResult：工具结果超过单次进入模型上限（TOKEN_BUDGET.segments.toolResult）时外置，
 *   仅向模型返回紧凑合法 JSON（摘要预览 + artifact id + 长度 + 续读提示）；
 * - GET_TOOL_OUTPUT_*：新增工具 get_tool_output 的元数据/描述/参数定义（供集成方复制进
 *   src/main/agent.js 的 TOOLS 与 src/shared/agent-tool-meta.js）。
 *
 * 约束：
 * - 纯数据结构与纯函数：不创建定时器/监听、不做 IO、不依赖 Electron，可独立单测；
 * - 不修改任何入参对象（put/get/list/read 均返回新对象；meta 仅做浅拷贝）；
 * - 存储内容为调用方传入的已脱敏文本（“先脱敏再存”由上游 S11 闸门保证，本模块不负责脱敏）；
 * - 外置与预览只在数据产生时计算一次，后续复用引用（artifactId / 折叠行）不做重复序列化。
 */

const { TOKEN_BUDGET } = require('../shared/agent-budget');
const { PERF_BUDGET } = require('../shared/agent-perf-budget');
const { estimateTextTokens } = require('./agent-budget');

// 单次工具结果进入模型的 token 上限：超过即外置（契约 src/shared/agent-budget.js → segments.toolResult = 800）。
const TOOL_RESULT_TOKEN_THRESHOLD = TOKEN_BUDGET.segments.toolResult;

// 会话级 artifact 上限（契约 src/shared/agent-perf-budget.js → memory.artifactSessionMaxEntries / MaxBytes）。
const DEFAULT_ARTIFACT_MAX_ENTRIES = PERF_BUDGET.memory.artifactSessionMaxEntries;
const DEFAULT_ARTIFACT_MAX_BYTES = PERF_BUDGET.memory.artifactSessionMaxBytes;

// get_tool_output 分页读取边界。
const ARTIFACT_READ_LIMITS = Object.freeze({ min: 200, default: 8000, max: 20000 });

// 外置后回给模型的紧凑 JSON 文本上限（字符）。
const MAX_EXTERNALIZED_TEXT_CHARS = 1200;
// 外置 JSON 中 preview 的初始预算（超总长上限时按需收缩）。
const EXTERNALIZED_PREVIEW_INITIAL_CHARS = 560;
const EXTERNALIZED_PREVIEW_MIN_CHARS = 24;
// tool 名在对外 JSON 中最多保留的字符数（防御异常超长工具名撑爆上限）。
const TOOL_LABEL_MAX_CHARS = 64;

// buildPreview 默认参数。
const PREVIEW_DEFAULTS = Object.freeze({ headChars: 400, tailChars: 200, maxChars: 700 });

// put 摘要中的短预览上限（字符）。
const SUMMARY_PREVIEW_MAX_CHARS = 200;
// 结构摘要：顶层键最多列 12 个；嵌套（深度 2）最多展开 6 个字段、每个容器最多 3 个子键。
const SUMMARY_MAX_KEYS = 12;
const SUMMARY_NESTED_MAX = 6;
const SUMMARY_NESTED_PER_KEY = 3;

const EMPTY_PREVIEW = '(空结果)';
const PREVIEW_ELLIPSIS = '…';
const SURROGATE_HIGH_MIN = 0xd800;
const SURROGATE_HIGH_MAX = 0xdbff;
const SURROGATE_LOW_MIN = 0xdc00;
const SURROGATE_LOW_MAX = 0xdfff;

// ---------------------------------------------------------------------------
// 基础工具函数（纯函数）
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampInt(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function safeStringify(value) {
  try {
    const text = JSON.stringify(value);
    if (typeof text === 'string') return text;
  } catch {
    // 循环引用 / BigInt 等：回退到 String
  }
  try {
    return String(value);
  } catch {
    return '';
  }
}

// 入参 content 规范为字符串（不改写入参；非字符串安全序列化）。
function normalizeContent(content) {
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return '';
  return safeStringify(content);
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

// 截取末尾 length 个字符，不拆 UTF-16 代理对。
function safeTail(text, length) {
  if (length <= 0) return '';
  if (length >= text.length) return text;
  let start = text.length - length;
  const first = text.charCodeAt(start);
  if (first >= SURROGATE_LOW_MIN && first <= SURROGATE_LOW_MAX) {
    const prev = text.charCodeAt(start - 1);
    if (prev >= SURROGATE_HIGH_MIN && prev <= SURROGATE_HIGH_MAX) start -= 1;
  }
  return text.slice(start);
}

// 截断到 limit 字符以内，超长时末尾补 '…'（总长恒 ≤ limit）。
function cutWithEllipsis(text, limit) {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  if (limit === 1) return PREVIEW_ELLIPSIS;
  return safeSlice(text, limit - 1) + PREVIEW_ELLIPSIS;
}

// 压缩连续空白为单个空格并去首尾空白。
function collapseWhitespace(text) {
  return text.replace(/\s+/g, ' ').trim();
}

// 短节选预览：压缩空白后截断到 maxChars 以内（空内容返回 '(空结果)'）。
function makeExcerpt(text, maxChars) {
  const limit = clampInt(maxChars, 1, 10000, SUMMARY_PREVIEW_MAX_CHARS);
  if (typeof text !== 'string' || text.length === 0) return EMPTY_PREVIEW;
  const collapsed = collapseWhitespace(text);
  if (!collapsed) return EMPTY_PREVIEW;
  return cutWithEllipsis(collapsed, limit);
}

// 按 UTF-8 字节上限截取前缀：单遍遍历，不拆代理对，结果字节数 ≤ maxBytes。
function truncateToBytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let i = 0;
  const length = text.length;
  while (i < length) {
    const code = text.charCodeAt(i);
    let size;
    let step = 1;
    if (code < 0x80) {
      size = 1;
    } else if (code < 0x800) {
      size = 2;
    } else if (code >= SURROGATE_HIGH_MIN && code <= SURROGATE_HIGH_MAX && i + 1 < length) {
      const next = text.charCodeAt(i + 1);
      if (next >= SURROGATE_LOW_MIN && next <= SURROGATE_LOW_MAX) {
        size = 4;
        step = 2;
      } else {
        size = 3; // 孤立高代理按 U+FFFD 计 3 字节
      }
    } else {
      size = 3; // 其余 BMP（含孤立低代理，按 U+FFFD 计 3 字节）
    }
    if (bytes + size > maxBytes) break;
    bytes += size;
    i += step;
  }
  return text.slice(0, i);
}

// ---------------------------------------------------------------------------
// buildPreview：紧凑可读预览（纯函数，确定性）
// ---------------------------------------------------------------------------

function describeType(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return 'string(' + value.length + ')';
  if (type === 'number') return 'number';
  if (type === 'boolean') return 'boolean';
  if (Array.isArray(value)) return 'array(' + value.length + ')';
  if (type === 'object') return 'object(' + Object.keys(value).length + ' 键)';
  return type;
}

// 键名安全展示：压缩空白并限制长度。
function printableKey(key) {
  const text = collapseWhitespace(typeof key === 'string' ? key : safeStringify(key));
  if (!text) return '""';
  return cutWithEllipsis(text, 40);
}

// 展开一个容器的前几个子键（深度 2），写入 nested 列表并受总预算限制。
function addNestedFields(nested, prefix, container) {
  if (nested.length >= SUMMARY_NESTED_MAX) return;
  const keys = Object.keys(container);
  const limit = Math.min(keys.length, SUMMARY_NESTED_PER_KEY, SUMMARY_NESTED_MAX - nested.length);
  for (let i = 0; i < limit; i++) {
    const key = keys[i];
    nested.push(prefix + printableKey(key) + ': ' + describeType(container[key]));
  }
}

/**
 * JSON 结构摘要：
 * - 根为对象：`对象(N 键) key: string(20) | elements: array(80) | elements[0].ref: string(2) | …另有M键`；
 * - 根为数组：`数组(N 项) [0].name: string(5) | …`（只取首元素，避免把大数组塞进预览）；
 * - 顶层只列前 12 个键；嵌套只展开一层（总深度 ≤2），最多 6 个嵌套字段；不展示数组元素内容本身。
 */
function summarizeStructure(root) {
  if (Array.isArray(root)) {
    const header = '数组(' + root.length + ' 项)';
    const parts = [];
    if (root.length > 0) {
      const first = root[0];
      if (isPlainObject(first)) {
        addNestedFields(parts, '[0].', first);
      } else {
        parts.push('[0]: ' + describeType(first));
      }
    }
    return header + (parts.length ? ' ' + parts.join(' | ') : '');
  }

  const keys = Object.keys(root);
  const header = '对象(' + keys.length + ' 键)';
  const top = [];
  const nested = [];
  const keyLimit = Math.min(keys.length, SUMMARY_MAX_KEYS);
  for (let i = 0; i < keyLimit; i++) {
    const key = keys[i];
    const value = root[key];
    const label = printableKey(key);
    top.push(label + ': ' + describeType(value));
    if (nested.length >= SUMMARY_NESTED_MAX) continue;
    if (isPlainObject(value)) {
      addNestedFields(nested, label + '.', value);
    } else if (Array.isArray(value) && value.length > 0 && isPlainObject(value[0])) {
      addNestedFields(nested, label + '[0].', value[0]);
    }
  }
  const parts = top.concat(nested);
  let text = header + (parts.length ? ' ' + parts.join(' | ') : '');
  if (keys.length > keyLimit) text += ' | 另有' + (keys.length - keyLimit) + '键';
  return text;
}

function tryParseJson(text) {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, value: undefined };
  const first = trimmed.charCodeAt(0);
  // 仅对象/数组走结构化预览；原始标量按普通文本处理。
  if (first !== 0x7b && first !== 0x5b) return { ok: false, value: undefined };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false, value: undefined };
  }
}

// JSON 预览：结构摘要 + ' | 原文: ' + 压缩后的原始内容 head 节选（总长 ≤ maxChars）。
function buildStructuredPreview(value, collapsedRaw, maxChars) {
  const summary = summarizeStructure(value);
  const separator = ' | 原文: ';
  // 留给原文节选的空间不足 8 字符时只返回结构摘要（截断到上限内）。
  if (summary.length + separator.length + 8 > maxChars) {
    return cutWithEllipsis(summary, maxChars);
  }
  const prefix = summary + separator;
  const rawBudget = maxChars - prefix.length;
  return prefix + cutWithEllipsis(collapsedRaw, rawBudget);
}

// 文本预览：head + '…' + tail（总长 ≤ maxChars；必要时按比例压缩 head/tail）。
function buildTextPreview(collapsed, headChars, tailChars, maxChars) {
  if (collapsed.length <= maxChars) return collapsed;
  const budget = maxChars - PREVIEW_ELLIPSIS.length;
  if (budget <= 0) return safeSlice(collapsed, maxChars);
  let head = Math.max(0, headChars);
  let tail = Math.max(0, tailChars);
  const total = head + tail;
  if (total === 0) return cutWithEllipsis(collapsed, maxChars);
  if (total > budget) {
    head = Math.floor((budget * head) / total);
    tail = budget - head;
  }
  if (head + tail <= 0) return cutWithEllipsis(collapsed, maxChars);
  return safeSlice(collapsed, head) + PREVIEW_ELLIPSIS + safeTail(collapsed, tail);
}

/**
 * 生成紧凑可读预览（纯函数：同输入同输出，不修改入参）。
 *
 * - content 可 JSON.parse 且根为对象/数组：返回“结构摘要 + 原文 head 节选”（避免整段塞入大数组）；
 * - 否则：压缩连续空白后返回 head + '…' + tail；
 * - 空内容返回 '(空结果)'；任何情况下结果长度 ≤ maxChars。
 *
 * @param {string} content 工具输出原文（JSON 或纯文本）
 * @param {{ headChars?: number, tailChars?: number, maxChars?: number }} [options]
 * @returns {string}
 */
function buildPreview(content, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxChars = clampInt(opts.maxChars, 1, 100000, PREVIEW_DEFAULTS.maxChars);
  const headChars = clampInt(opts.headChars, 0, 100000, PREVIEW_DEFAULTS.headChars);
  const tailChars = clampInt(opts.tailChars, 0, 100000, PREVIEW_DEFAULTS.tailChars);

  const text = normalizeContent(content);
  const collapsed = collapseWhitespace(text);
  if (!collapsed) return safeSlice(EMPTY_PREVIEW, maxChars);

  const parsed = tryParseJson(text);
  if (parsed.ok && parsed.value !== null && typeof parsed.value === 'object') {
    return buildStructuredPreview(parsed.value, collapsed, maxChars);
  }
  return buildTextPreview(collapsed, headChars, tailChars, maxChars);
}

// ---------------------------------------------------------------------------
// Artifact Store（会话内本地存储，纯数据结构）
// ---------------------------------------------------------------------------

/**
 * 创建会话级 artifact 存储。
 *
 * - 上限：entries ≤ maxEntries 且总字节 ≤ maxBytes（默认取 PERF_BUDGET.memory 契约 20 条 / 2MB）；
 * - id：`a1`、`a2`… 单调递增，永不复用（驱逐/clear 后也继续递增）；
 * - 写入：单条超 maxBytes 时按 UTF-8 字节截断并标记 truncated（originalBytes 记录原始字节数）；
 * - 驱逐：写入后按“最旧优先”（插入顺序，FIFO）驱逐直到满足两个上限，累计到 stats().evicted；
 * - 读取不改变顺序（无 LRU touch，无定时器/监听）。
 */
function createArtifactStore(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxEntries = Number.isInteger(opts.maxEntries) && opts.maxEntries >= 1
    ? opts.maxEntries
    : DEFAULT_ARTIFACT_MAX_ENTRIES;
  const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes >= 1
    ? opts.maxBytes
    : DEFAULT_ARTIFACT_MAX_BYTES;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;

  /** @type {Map<string, object>} id → 内部条目（按插入顺序，最旧在前） */
  const entries = new Map();
  let nextId = 1;
  let totalBytes = 0;
  let evicted = 0;

  function getEntry(id) {
    if (typeof id !== 'string' || id.length === 0) return undefined;
    return entries.get(id);
  }

  /**
   * 写入一个工具结果 artifact。
   * @param {{ tool?: string, content?: string, meta?: object }} [input]
   * @returns {{ id: string, tool: string, chars: number, bytes: number, tokens: number, truncated: boolean, originalBytes: number, preview: string, createdAt: number }}
   */
  function put(input = {}) {
    const source = input && typeof input === 'object' ? input : {};
    const tool = typeof source.tool === 'string' && source.tool ? source.tool : 'unknown';
    const raw = normalizeContent(source.content);
    const originalBytes = Buffer.byteLength(raw, 'utf8');
    let stored = raw;
    let truncated = false;
    if (originalBytes > maxBytes) {
      stored = truncateToBytes(raw, maxBytes);
      truncated = true;
    }
    const chars = stored.length;
    const bytes = truncated ? Buffer.byteLength(stored, 'utf8') : originalBytes;
    const tokens = estimateTextTokens(stored);
    const createdAt = now();
    const id = 'a' + nextId;
    nextId += 1;
    const preview = makeExcerpt(stored, SUMMARY_PREVIEW_MAX_CHARS);
    const meta = isPlainObject(source.meta) ? { ...source.meta } : null;

    entries.set(id, { id, tool, content: stored, chars, bytes, tokens, truncated, originalBytes, preview, createdAt, meta });
    totalBytes += bytes;

    // 最旧优先驱逐，直到满足条数与字节双上限。
    while (entries.size > maxEntries || totalBytes > maxBytes) {
      const oldestId = entries.keys().next().value;
      if (oldestId === undefined) break;
      const oldest = entries.get(oldestId);
      entries.delete(oldestId);
      totalBytes -= oldest.bytes;
      evicted += 1;
    }

    return { id, tool, chars, bytes, tokens, truncated, originalBytes, preview, createdAt };
  }

  /**
   * 读取完整条目（返回副本；不存在返回 null）。
   */
  function get(id) {
    const entry = getEntry(id);
    if (!entry) return null;
    return {
      id: entry.id,
      tool: entry.tool,
      content: entry.content,
      chars: entry.chars,
      bytes: entry.bytes,
      tokens: entry.tokens,
      truncated: entry.truncated,
      originalBytes: entry.originalBytes,
      preview: entry.preview,
      createdAt: entry.createdAt,
      meta: entry.meta ? { ...entry.meta } : null,
    };
  }

  /**
   * 分页读取（get_tool_output 使用）。
   * maxLength 被钳制在 [200, 20000]（默认 8000）；offset 需为 ≥0 的整数且 < totalChars（空内容仅允许 offset=0）。
   * @param {string} id
   * @param {{ maxLength?: number, offset?: number }} [readOptions]
   * @returns {{ id: string, tool: string, totalChars: number, offset: number, content: string, truncated: boolean, nextOffset: number|null } | { error: string }}
   */
  function read(id, readOptions = {}) {
    const entry = getEntry(id);
    if (!entry) return { error: 'artifact 不存在或已过期：' + safeStringify(id) };

    const opts = readOptions && typeof readOptions === 'object' ? readOptions : {};
    const totalChars = entry.chars;

    const rawOffset = opts.offset === undefined || opts.offset === null ? 0 : opts.offset;
    if (typeof rawOffset !== 'number' || !Number.isInteger(rawOffset) || rawOffset < 0) {
      return { error: 'offset 非法：需为不小于 0 的整数' };
    }
    const offset = rawOffset;
    if (totalChars === 0) {
      if (offset !== 0) return { error: 'offset 越界：artifact ' + entry.id + ' 为空（totalChars=0）' };
      return { id: entry.id, tool: entry.tool, totalChars: 0, offset: 0, content: '', truncated: false, nextOffset: null };
    }
    if (offset >= totalChars) {
      return { error: 'offset 越界：offset=' + offset + '，totalChars=' + totalChars };
    }

    let maxLength = opts.maxLength === undefined || opts.maxLength === null
      ? ARTIFACT_READ_LIMITS.default
      : opts.maxLength;
    if (typeof maxLength !== 'number' || !Number.isFinite(maxLength)) maxLength = ARTIFACT_READ_LIMITS.default;
    maxLength = Math.floor(maxLength);
    if (maxLength < ARTIFACT_READ_LIMITS.min) maxLength = ARTIFACT_READ_LIMITS.min;
    if (maxLength > ARTIFACT_READ_LIMITS.max) maxLength = ARTIFACT_READ_LIMITS.max;

    const end = Math.min(totalChars, offset + maxLength);
    let content = entry.content.slice(offset, end);
    // 末尾落在代理对中间时回退 1 个字符，避免返回孤立高代理；nextOffset 仍指向该代理对起点。
    if (end < totalChars && content.length > 0) {
      const last = content.charCodeAt(content.length - 1);
      if (last >= SURROGATE_HIGH_MIN && last <= SURROGATE_HIGH_MAX) {
        const next = entry.content.charCodeAt(end);
        if (next >= SURROGATE_LOW_MIN && next <= SURROGATE_LOW_MAX) content = content.slice(0, -1);
      }
    }
    const truncated = offset + content.length < totalChars;
    return {
      id: entry.id,
      tool: entry.tool,
      totalChars,
      offset,
      content,
      truncated,
      nextOffset: truncated ? offset + content.length : null,
    };
  }

  /** 列出条目摘要（按插入顺序，最旧在前；每项为新对象）。 */
  function list() {
    const out = [];
    for (const entry of entries.values()) {
      out.push({
        id: entry.id,
        tool: entry.tool,
        chars: entry.chars,
        bytes: entry.bytes,
        tokens: entry.tokens,
        createdAt: entry.createdAt,
        preview: entry.preview,
      });
    }
    return out;
  }

  /** 统计：当前条数/总字节/上限/累计驱逐条数。 */
  function stats() {
    return { entries: entries.size, bytes: totalBytes, maxEntries, maxBytes, evicted };
  }

  /** 清空当前会话内容（id 计数不复位，后续仍单调递增；evicted 归零）。 */
  function clear() {
    entries.clear();
    totalBytes = 0;
    evicted = 0;
  }

  /** 是否存在指定 id。 */
  function has(id) {
    return getEntry(id) !== undefined;
  }

  return { put, get, read, list, stats, clear, has };
}

// ---------------------------------------------------------------------------
// 外置（externalizeToolResult）与提示文案
// ---------------------------------------------------------------------------

/** 外置提示固定文案（中文）。 */
function formatArtifactHint(id) {
  return '完整结果已外置为 artifact ' + id
    + '。需要更多内容时调用 get_tool_output（参数 id="' + id + '"，可选 offset / max_length 分段读取）。';
}

// 构造外置 JSON 文本，必要时收缩 preview 预算，保证总长 ≤ MAX_EXTERNALIZED_TEXT_CHARS。
function buildExternalizedText({ artifactId, tool, totalChars, tokens, hint, contentForPreview }) {
  const toolLabel = cutWithEllipsis(tool, TOOL_LABEL_MAX_CHARS);
  let previewMax = EXTERNALIZED_PREVIEW_INITIAL_CHARS;
  let text = '';
  for (let attempt = 0; attempt < 10; attempt++) {
    const preview = buildPreview(contentForPreview, { maxChars: previewMax });
    const payload = { artifact: artifactId, tool: toolLabel, totalChars, tokens, preview, hint };
    text = JSON.stringify(payload);
    if (text.length <= MAX_EXTERNALIZED_TEXT_CHARS) return { text, preview };
    const excess = text.length - MAX_EXTERNALIZED_TEXT_CHARS;
    const next = previewMax - Math.max(16, excess + 8);
    if (next < EXTERNALIZED_PREVIEW_MIN_CHARS) break;
    previewMax = next;
  }
  // 极端兜底：preview 只剩极短节选，仍保证是合法 JSON 且 ≤ 上限。
  for (let small = EXTERNALIZED_PREVIEW_MIN_CHARS; small >= 0; small -= 8) {
    const preview = small > 0 ? buildPreview(contentForPreview, { maxChars: small }) : '';
    const payload = { artifact: artifactId, tool: toolLabel, totalChars, tokens, preview, hint };
    text = JSON.stringify(payload);
    if (text.length <= MAX_EXTERNALIZED_TEXT_CHARS) return { text, preview };
  }
  const fallback = { artifact: artifactId, tool: '', totalChars, tokens, preview: '', hint };
  return { text: JSON.stringify(fallback), preview: '' };
}

/**
 * 工具结果外置：
 * - tokens ≤ TOOL_RESULT_TOKEN_THRESHOLD（800）：原文返回，不入 store；
 * - tokens > 800：写入 store，返回紧凑合法 JSON 字符串（artifact/tool/totalChars/tokens/preview/hint）。
 *
 * 返回对象的 chars 表示“返回给模型的 content 字符数”；externalized=true 时原文字符数见 originalChars。
 * 不修改入参对象；不修改 content 字符串。
 *
 * @param {ReturnType<typeof createArtifactStore>} store
 * @param {{ tool?: string, content?: string, toolCallId?: string }} [input]
 */
function externalizeToolResult(store, input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const tool = typeof source.tool === 'string' && source.tool ? source.tool : 'unknown';
  const raw = normalizeContent(source.content);
  const tokens = estimateTextTokens(raw);
  const originalChars = raw.length;

  if (tokens <= TOOL_RESULT_TOKEN_THRESHOLD) {
    return { content: raw, artifactId: null, externalized: false, tokens, chars: originalChars };
  }

  if (!store || typeof store.put !== 'function' || typeof store.read !== 'function') {
    throw new TypeError('externalizeToolResult: 结果超过 token 上限，需要有效的 artifact store');
  }

  const toolCallId = source.toolCallId === undefined ? null : source.toolCallId;
  const summary = store.put({ tool, content: raw, meta: { toolCallId } });
  const artifactId = summary.id;

  // 预览与 totalChars 描述“实际可读回的内容”：被 maxBytes 截断时以存储内容为准。
  let contentForPreview = raw;
  if (summary.truncated && typeof store.get === 'function') {
    const stored = store.get(artifactId);
    if (stored) contentForPreview = stored.content;
  }

  const hint = formatArtifactHint(artifactId);
  const built = buildExternalizedText({
    artifactId,
    tool,
    totalChars: summary.chars,
    tokens,
    hint,
    contentForPreview,
  });

  return {
    content: built.text,
    artifactId,
    externalized: true,
    tokens,
    chars: built.text.length,
    originalChars,
  };
}

// ---------------------------------------------------------------------------
// get_tool_output 工具定义（供集成方加入 agent.js TOOLS 与 shared/agent-tool-meta.js）
// ---------------------------------------------------------------------------

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

// 字段结构与 src/shared/agent-tool-meta.js 现有条目完全一致（冻结常量）。
const GET_TOOL_OUTPUT_META = deepFreeze({
  name: 'get_tool_output',
  group: 'read',
  risk: 'R0',
  dataLevel: 'L2',
  reads: ['artifacts'],
  sideEffects: 'read',
  alwaysConfirm: false,
  persistable: false,
  confirmTemplate: null,
  outputProfile: { tier: 'large', typicalChars: 4000, maxChars: 12000 },
  duration: 'fast',
});

const GET_TOOL_OUTPUT_DESCRIPTION = '按 artifact id 读取被外置的完整工具结果。'
  + '当某个工具结果过大时，只会返回摘要、artifact id（形如 a1）与总字符数，完整内容保存在本次会话的本地 artifact 存储中；'
  + '需要细节时用本工具按 id 读取。支持 max_length 与 offset 分段续读：返回的 nextOffset 为下一段起始偏移，truncated 为 true 表示还有剩余内容。'
  + 'artifact 仅在当前会话内有效，会话结束或超出会话容量被淘汰后失效；读取内容与原始工具结果一致（已按策略脱敏），并仍受外发策略约束。';

const GET_TOOL_OUTPUT_PARAMETERS = deepFreeze({
  type: 'object',
  properties: {
    id: { type: 'string', description: 'artifact id，例如 a1' },
    offset: { type: 'integer', description: '起始字符偏移，默认 0' },
    max_length: { type: 'integer', description: '本次最多返回字符数，默认 8000，最大 20000' },
  },
  required: ['id'],
});

module.exports = {
  TOOL_RESULT_TOKEN_THRESHOLD,
  DEFAULT_ARTIFACT_MAX_ENTRIES,
  DEFAULT_ARTIFACT_MAX_BYTES,
  ARTIFACT_READ_LIMITS,
  MAX_EXTERNALIZED_TEXT_CHARS,
  PREVIEW_DEFAULTS,
  createArtifactStore,
  buildPreview,
  externalizeToolResult,
  formatArtifactHint,
  GET_TOOL_OUTPUT_META,
  GET_TOOL_OUTPUT_DESCRIPTION,
  GET_TOOL_OUTPUT_PARAMETERS,
};
