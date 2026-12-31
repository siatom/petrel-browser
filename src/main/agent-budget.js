'use strict';

/**
 * C1 Token 预算管理器（纯函数模块，CommonJS）。
 *
 * 职责：
 * - 统一估算：单遍 charCodeAt 扫描（CJK ≈ 1 token/字、拉丁 ≈ 4 字符/token），可带校准系数；
 * - 预算分配：planBudget 基于共享契约 src/shared/agent-budget.js 计算各段上限；
 * - 确定性裁剪：trimToBudget 按「系统核心 > 最新用户消息 > 最近 2 轮工具结果 > 会话摘要 > 更早历史」裁剪；
 * - 任务累计预算：createTaskBudget（80% 警告、100% 暂停）；
 * - 估算校准：createUsageCalibrator（按真实 usage 样本给出校准系数与 MAPE）。
 *
 * 约束：不读取页面文本、不做 IO、不依赖 Electron，可独立单测；不修改任何入参对象。
 */

const { TOKEN_BUDGET, TOKEN_BUDGET_BOUNDS } = require('../shared/agent-budget');

// 未配置/非法上下文窗口时的回退值（与 agent.js 的 FALLBACK_CONTEXT_WINDOW 一致）。
const FALLBACK_CONTEXT_WINDOW = 128000;
// 小于该值的上下文窗口视为非法。
const MIN_PLAN_CONTEXT_WINDOW = 1000;
// 仅传入 system 字符串时默认保留的核心前缀长度（字符）。
const DEFAULT_SYSTEM_CORE_CHARS = 600;
// 安全回退序列化的最大深度，避免超深对象再次爆栈。
const MAX_SERIALIZE_DEPTH = 24;
// 校准系数允许范围。
const CALIBRATION_MIN = 0.5;
const CALIBRATION_MAX = 2;
const MAX_RECENT_FULL_ROUNDS = 50;
// 比例比较容差，避免 240000/300000 之类的浮点误差漏判阈值。
const RATIO_EPSILON = 1e-9;

// 原子值参与估算时的小常量（避免对每个标量做字符串化）。
const ATOM_TOKENS = Object.freeze({ undefined: 0, null: 1, boolean: 1, number: 2 });
// A5 多模态：单个图像内容块的 token 估值（不读 base64 原文；约等于 1 张 1024px 图的常见消耗）。
const IMAGE_BLOCK_TOKENS = 1024;

// ---------------------------------------------------------------------------
// 估算配置与单遍扫描
// ---------------------------------------------------------------------------

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

// estimate 配置：默认取契约 TOKEN_BUDGET.estimate，可经 options.estimate 或 options 顶层字段覆盖。
function resolveEstimateConfig(options) {
  const base = TOKEN_BUDGET.estimate;
  let cjkPerToken = base.cjkPerToken;
  let latinCharsPerToken = base.latinCharsPerToken;
  let otherCharsPerToken = base.otherCharsPerToken;
  let calibration = base.calibration;
  function apply(source) {
    if (!source || typeof source !== 'object') return;
    cjkPerToken = positiveNumber(source.cjkPerToken, cjkPerToken);
    latinCharsPerToken = positiveNumber(source.latinCharsPerToken, latinCharsPerToken);
    otherCharsPerToken = positiveNumber(source.otherCharsPerToken, otherCharsPerToken);
    calibration = positiveNumber(source.calibration, calibration);
  }
  if (options && typeof options === 'object') {
    apply(options.estimate);
    apply(options);
  }
  return Object.freeze({
    cjkPerToken,
    latinCharsPerToken,
    otherCharsPerToken,
    calibration,
    invCjk: 1 / cjkPerToken,
    invLatin: 1 / latinCharsPerToken,
    invOther: 1 / otherCharsPerToken,
  });
}

// 字符分类（单遍）：CJK 1 token/字类、拉丁 4 字符/token 类，其余归 other。
// CJK 区间：0x2E80–0x9FFF、0xF900–0xFAFF、0xFF00–0xFFEF、0x3000–0x303F（0x3000–0x303F 已被 0x2E80–0x9FFF 覆盖，保留语义）。
function scanText(text) {
  let cjk = 0;
  let latin = 0;
  const length = text.length;
  for (let i = 0; i < length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x2e80) {
      if (code < 0x250) latin++;
    } else if (code <= 0x9fff
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xff00 && code <= 0xffef)
      || (code >= 0x3000 && code <= 0x303f)) {
      cjk++;
    }
  }
  return { cjk, latin, other: length - cjk - latin };
}

// 由字符计数得到 token（向上取整后乘校准系数，保证单调）。
function tokensFromCounts(counts, cfg) {
  const raw = counts.cjk * cfg.invCjk + counts.latin * cfg.invLatin + counts.other * cfg.invOther;
  return Math.ceil(raw * cfg.calibration);
}

function stringTokens(text, cfg) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  return tokensFromCounts(scanText(text), cfg);
}

// 在已消耗 base 计数的前提下，返回 text 能保留的最大前缀长度（字符），使总 token ≤ maxTokens。
// 与 stringTokens 使用同一套系数与取整方式，保证结果与重新估算一致。
function fitPrefixLength(base, text, maxTokens, cfg) {
  if (maxTokens <= 0) return 0;
  let cjk = base.cjk;
  let latin = base.latin;
  let other = base.other;
  const invCjk = cfg.invCjk;
  const invLatin = cfg.invLatin;
  const invOther = cfg.invOther;
  const calibration = cfg.calibration;
  const tokensNow = () => Math.ceil((cjk * invCjk + latin * invLatin + other * invOther) * calibration);
  if (tokensNow() > maxTokens) return 0;
  const length = text.length;
  for (let i = 0; i < length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x2e80) {
      if (code < 0x250) latin++;
      else other++;
    } else if (code <= 0x9fff
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xff00 && code <= 0xffef)
      || (code >= 0x3000 && code <= 0x303f)) {
      cjk++;
    } else {
      other++;
    }
    if (tokensNow() > maxTokens) return i;
  }
  return length;
}

// ---------------------------------------------------------------------------
// 安全序列化（对象/数组只序列化一次；循环引用、超深对象、BigInt、抛错 getter 均不抛出）
// ---------------------------------------------------------------------------

function safeKey(key) {
  try {
    return JSON.stringify(key);
  } catch {
    return '""';
  }
}

function safeStringify(value, maxDepth = MAX_SERIALIZE_DEPTH) {
  const seen = new Set();
  function walk(current, depth) {
    if (current === null) return 'null';
    const type = typeof current;
    if (type === 'string') {
      try {
        return JSON.stringify(current);
      } catch {
        return '""';
      }
    }
    if (type === 'number') return Number.isFinite(current) ? String(current) : 'null';
    if (type === 'boolean') return current ? 'true' : 'false';
    if (type === 'bigint') return '"' + String(current) + '"';
    if (type !== 'object') return 'null';
    if (depth >= maxDepth) return '"[MaxDepth]"';
    if (seen.has(current)) return '"[Circular]"';
    seen.add(current);
    let text;
    try {
      if (Array.isArray(current)) {
        const items = [];
        for (let i = 0; i < current.length; i++) items.push(walk(current[i], depth + 1));
        text = '[' + items.join(',') + ']';
      } else {
        const parts = [];
        const keys = Object.keys(current);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          let child;
          try {
            child = current[key];
          } catch {
            continue;
          }
          const childType = typeof child;
          if (childType === 'undefined' || childType === 'function' || childType === 'symbol') continue;
          parts.push(safeKey(key) + ':' + walk(child, depth + 1));
        }
        text = '{' + parts.join(',') + '}';
      }
    } catch {
      text = '"[Unserializable]"';
    }
    seen.delete(current);
    return text;
  }
  try {
    return walk(value, 0);
  } catch {
    return '';
  }
}

// 只做一次 JSON.stringify；失败（循环引用/超深/BigInt/toJSON 抛错）时回退安全序列化。
function stringifyValue(value) {
  if (typeof value === 'string') return value;
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = undefined;
  }
  if (typeof text === 'string') return text;
  return safeStringify(value);
}

// PF5 估算结果复用：对象 / 工具 schema 的 token 估算按对象身份缓存（WeakMap，不阻止 GC、无定时器）。
// 同一配置下重复请求（工具路由每次从同一 TOOLS 表选取同一 schema 对象）不再重复 JSON.stringify 大对象；
// 估算配置（校准系数/比例）变化时缓存自动失效并重算。仅缓存对象，字符串/标量直接单遍扫描。
const objectTokenMemo = new WeakMap();
const tokenMemoStats = { hits: 0, misses: 0 };

function cfgSignature(cfg) {
  return cfg.cjkPerToken + '/' + cfg.latinCharsPerToken + '/' + cfg.otherCharsPerToken + '/' + cfg.calibration;
}

// 任意值 → token（对象/数组整次序列化后单遍扫描；对象结果按身份+估算配置复用）。
function valueTokens(value, cfg) {
  if (value === undefined) return ATOM_TOKENS.undefined;
  if (value === null) return ATOM_TOKENS.null;
  const type = typeof value;
  if (type === 'string') return stringTokens(value, cfg);
  if (type === 'boolean') return ATOM_TOKENS.boolean;
  if (type === 'number') return ATOM_TOKENS.number;
  if (type === 'bigint') return stringTokens(String(value), cfg);
  if (type === 'object') {
    const sig = cfgSignature(cfg);
    const cached = objectTokenMemo.get(value);
    if (cached && cached.sig === sig) {
      tokenMemoStats.hits += 1;
      return cached.tokens;
    }
    tokenMemoStats.misses += 1;
    let text;
    try {
      text = JSON.stringify(value);
    } catch {
      text = undefined;
    }
    const tokens = stringTokens(typeof text === 'string' ? text : safeStringify(value), cfg);
    try {
      objectTokenMemo.set(value, { sig, tokens });
    } catch {
      // 不可作为 WeakMap 键（极端宿主环境）时退化为不缓存，不影响估算结果。
    }
    return tokens;
  }
  // function / symbol 在 JSON 语义下被省略，按 0 计。
  return 0;
}

function contentTokens(content, cfg) {
  if (content === undefined || content === null) return 0;
  if (typeof content === 'string') return stringTokens(content, cfg);
  if (Array.isArray(content)) {
    let total = 0;
    for (let i = 0; i < content.length; i++) {
      const part = content[i];
      if (part === undefined || part === null) continue;
      if (typeof part === 'string') {
        total += stringTokens(part, cfg);
      } else if (typeof part === 'object') {
        if (typeof part.text === 'string') total += stringTokens(part.text, cfg);
        else if (typeof part.content === 'string') total += stringTokens(part.content, cfg);
        // A5 多模态：图像块按固定估值计入（不能按 base64 原文长度估，否则会把预算算爆）；
        // 具体值取视觉模型单图常见消耗区间（约 1 张 1024px 图 ≈ 1k token）。
        else if (part.type === 'image' || part.type === 'image_url') total += IMAGE_BLOCK_TOKENS;
        else total += valueTokens(part, cfg);
      } else {
        total += valueTokens(part, cfg);
      }
    }
    return total;
  }
  return valueTokens(content, cfg);
}

function toolCallsTokens(toolCalls, cfg) {
  if (!Array.isArray(toolCalls)) return 0;
  let total = 0;
  for (let i = 0; i < toolCalls.length; i++) {
    const call = toolCalls[i];
    if (!call || typeof call !== 'object') {
      total += valueTokens(call, cfg);
      continue;
    }
    if (call.name !== undefined && call.name !== null) total += valueTokens(call.name, cfg);
    if (call.arguments !== undefined && call.arguments !== null) total += valueTokens(call.arguments, cfg);
  }
  return total;
}

// 单条消息估算：user/summary → content；assistant → content + toolCalls(name/arguments)；tool → name + content。
function messageTokens(message, cfg) {
  if (!message || typeof message !== 'object') return valueTokens(message, cfg);
  if (message.summary === true || message.role === 'summary') return contentTokens(message.content, cfg);
  if (message.role === 'assistant') return contentTokens(message.content, cfg) + toolCallsTokens(message.toolCalls, cfg);
  if (message.role === 'tool') {
    const nameTokens = message.name === undefined || message.name === null ? 0 : valueTokens(message.name, cfg);
    return nameTokens + contentTokens(message.content, cfg);
  }
  return contentTokens(message.content, cfg) + toolCallsTokens(message.toolCalls, cfg);
}

function estimateMessagesTokens(messages, cfg) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message === undefined || message === null) continue;
    total += messageTokens(message, cfg);
  }
  return total;
}

function toolTokens(tool, cfg) {
  if (!tool || typeof tool !== 'object') return valueTokens(tool, cfg);
  let total = 0;
  if (tool.name !== undefined && tool.name !== null) total += valueTokens(tool.name, cfg);
  if (tool.description !== undefined && tool.description !== null) total += valueTokens(tool.description, cfg);
  if (tool.parameters !== undefined && tool.parameters !== null) total += valueTokens(tool.parameters, cfg);
  return total;
}

function toolsTokensOf(tools, cfg) {
  if (!Array.isArray(tools)) return 0;
  let total = 0;
  for (let i = 0; i < tools.length; i++) {
    const tool = tools[i];
    if (tool === undefined || tool === null) continue;
    total += toolTokens(tool, cfg);
  }
  return total;
}

// ---------------------------------------------------------------------------
// 估算导出
// ---------------------------------------------------------------------------

// 文本估算：仅接受字符串，非字符串返回 0；options 可含 calibration / cjkPerToken / latinCharsPerToken / otherCharsPerToken（或其 estimate 子对象）。
function estimateTextTokens(text, options) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  const cfg = resolveEstimateConfig(options);
  return stringTokens(text, cfg);
}

// 任意值估算：字符串直接扫描；数字/布尔/null 返回小常量（2/1/1）；undefined 为 0；对象/数组只序列化一次后单遍扫描；异常输入不抛错。
function estimateTokens(value, options) {
  const cfg = resolveEstimateConfig(options);
  return valueTokens(value, cfg);
}

// 请求分段估算：返回 { system, tools, messages, total }，空/缺失字段安全为 0。
function estimateRequestTokens(request, options) {
  const cfg = resolveEstimateConfig(options);
  const req = request && typeof request === 'object' ? request : {};
  const system = req.system === undefined || req.system === null ? 0 : valueTokens(req.system, cfg);
  const tools = toolsTokensOf(req.tools, cfg);
  const messages = estimateMessagesTokens(req.messages, cfg);
  return { system, tools, messages, total: system + tools + messages };
}

// ---------------------------------------------------------------------------
// 预算配置与分配（planBudget）
// ---------------------------------------------------------------------------

// 契约未给「历史绝对 token 上限」单独定义边界，这里复用单次请求的边界范围（100..2,000,000）。
const HISTORY_MAX_TOKENS_BOUNDS = Object.freeze({
  min: 100,
  max: TOKEN_BUDGET_BOUNDS.maxRequestInputTokens.max,
});

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function intInBounds(value, bounds) {
  if (!Number.isInteger(value)) return null;
  if (value < bounds.min || value > bounds.max) return null;
  return value;
}

function ratioInBounds(value, bounds) {
  if (!isFiniteNumber(value)) return null;
  if (value < bounds.min || value > bounds.max) return null;
  return value;
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

// 预算配置默认值（S13 持久化 / C4 展示共用）。
const DEFAULT_BUDGET_CONFIG = Object.freeze({
  taskMaxInputTokens: TOKEN_BUDGET.task.defaultMaxInputTokens,
  requestMaxInputTokens: null, // null 表示按上下文窗口比例推导
  historyMaxTokens: null, // null 表示按 historyWindowRatio 推导
  historyWindowRatio: TOKEN_BUDGET.history.maxWindowRatio,
  segments: Object.freeze({
    toolResult: TOKEN_BUDGET.segments.toolResult,
    autoContext: TOKEN_BUDGET.segments.autoContext,
  }),
});

// 合并默认与合法覆盖；越界/非法项回退默认值。
function normalizeBudgetConfig(value) {
  const source = value && typeof value === 'object' ? value : {};
  const segmentSource = source.segments && typeof source.segments === 'object' ? source.segments : {};
  const taskMaxInputTokens = intInBounds(source.taskMaxInputTokens, TOKEN_BUDGET_BOUNDS.maxTaskInputTokens)
    ?? DEFAULT_BUDGET_CONFIG.taskMaxInputTokens;
  const requestMaxInputTokens = intInBounds(source.requestMaxInputTokens, TOKEN_BUDGET_BOUNDS.maxRequestInputTokens);
  const toolResult = intInBounds(segmentSource.toolResult, TOKEN_BUDGET_BOUNDS.toolResultTokens)
    ?? DEFAULT_BUDGET_CONFIG.segments.toolResult;
  const autoContext = intInBounds(segmentSource.autoContext, TOKEN_BUDGET_BOUNDS.autoContextTokens)
    ?? DEFAULT_BUDGET_CONFIG.segments.autoContext;
  const historyMaxTokens = intInBounds(source.historyMaxTokens, HISTORY_MAX_TOKENS_BOUNDS);
  const historyWindowRatio = ratioInBounds(source.historyWindowRatio, TOKEN_BUDGET_BOUNDS.historyWindowRatio)
    ?? DEFAULT_BUDGET_CONFIG.historyWindowRatio;
  return {
    taskMaxInputTokens,
    requestMaxInputTokens: requestMaxInputTokens === null ? null : requestMaxInputTokens,
    historyMaxTokens: historyMaxTokens === null ? null : historyMaxTokens,
    historyWindowRatio,
    segments: { toolResult, autoContext },
  };
}

// 预算分配：contextWindow 缺失/非法时回退 FALLBACK_CONTEXT_WINDOW 并在 contextWindowFallback 标记；
// config 为持久化配置，overrides 为单次调用级覆盖（均经 TOKEN_BUDGET_BOUNDS 校验，非法项回退）。
function planBudget(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const kind = typeof source.kind === 'string' && source.kind ? source.kind : 'chat';
  const config = normalizeBudgetConfig(source.config);
  const overrides = source.overrides && typeof source.overrides === 'object' ? source.overrides : {};
  const overrideSegments = overrides.segments && typeof overrides.segments === 'object' ? overrides.segments : {};

  const windowValid = isFiniteNumber(source.contextWindow) && source.contextWindow >= MIN_PLAN_CONTEXT_WINDOW;
  const contextWindow = windowValid ? Math.floor(source.contextWindow) : FALLBACK_CONTEXT_WINDOW;
  const contextWindowFallback = !windowValid;

  const segments = {
    systemSkills: positiveInt(overrideSegments.systemSkills, TOKEN_BUDGET.segments.systemSkills),
    toolSchemas: positiveInt(overrideSegments.toolSchemas, TOKEN_BUDGET.segments.toolSchemas),
    autoContext: intInBounds(overrideSegments.autoContext, TOKEN_BUDGET_BOUNDS.autoContextTokens) ?? config.segments.autoContext,
    toolResult: intInBounds(overrideSegments.toolResult, TOKEN_BUDGET_BOUNDS.toolResultTokens) ?? config.segments.toolResult,
  };

  const historyRatio = ratioInBounds(overrides.historyWindowRatio, TOKEN_BUDGET_BOUNDS.historyWindowRatio)
    ?? config.historyWindowRatio;
  const historyMaxTokens = intInBounds(overrides.historyMaxTokens, HISTORY_MAX_TOKENS_BOUNDS)
    ?? (config.historyMaxTokens !== null
      ? config.historyMaxTokens
      : Math.floor(contextWindow * historyRatio + RATIO_EPSILON));

  const requestMaxInputTokens = intInBounds(overrides.requestMaxInputTokens, TOKEN_BUDGET_BOUNDS.maxRequestInputTokens)
    ?? (config.requestMaxInputTokens !== null
      ? config.requestMaxInputTokens
      : Math.floor(contextWindow * TOKEN_BUDGET.request.maxWindowRatio + RATIO_EPSILON));

  const taskMaxInputTokens = intInBounds(overrides.taskMaxInputTokens, TOKEN_BUDGET_BOUNDS.maxTaskInputTokens)
    ?? config.taskMaxInputTokens;

  const recentFullToolRounds = Number.isInteger(overrides.recentFullToolRounds)
    && overrides.recentFullToolRounds >= 0
    && overrides.recentFullToolRounds <= MAX_RECENT_FULL_ROUNDS
    ? overrides.recentFullToolRounds
    : TOKEN_BUDGET.history.recentFullToolRounds;

  return {
    kind,
    contextWindow,
    contextWindowFallback,
    segments,
    historyMaxTokens,
    requestMaxInputTokens,
    taskMaxInputTokens,
    recentFullToolRounds,
    skills: { maxInjected: TOKEN_BUDGET.skills.maxInjected, maxCharsPerSkill: TOKEN_BUDGET.skills.maxCharsPerSkill },
    toolRouting: { maxTools: TOKEN_BUDGET.toolRouting.maxTools },
    warnRatio: TOKEN_BUDGET.task.warnRatio,
    pauseRatio: TOKEN_BUDGET.task.pauseRatio,
  };
}

// ---------------------------------------------------------------------------
// 裁剪（trimToBudget）
// ---------------------------------------------------------------------------

// 浅拷贝消息（仅深拷贝 toolCalls 数组及其元素），不修改入参。
function cloneMessage(message) {
  const out = {};
  const keys = Object.keys(message);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = message[key];
    if (key === 'toolCalls' && Array.isArray(value)) {
      out.toolCalls = value.map(call => (call && typeof call === 'object' ? { ...call } : call));
    } else {
      out[key] = value;
    }
  }
  return out;
}

// 截取前 length 个字符，不拆 UTF-16 代理对。
function cutChars(text, length) {
  if (length <= 0) return '';
  if (length >= text.length) return text;
  let end = length;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

// 折叠后的单行摘要：tool=<名> chars=<原字符数> [artifact=<id>] [truncated]
function buildFoldedLine(name, chars, artifactId, truncated) {
  let line = 'tool=' + (name || 'unknown') + ' chars=' + chars;
  if (artifactId !== undefined && artifactId !== null && artifactId !== '') {
    line += ' artifact=' + (typeof artifactId === 'number' ? '#' + artifactId : String(artifactId));
  }
  if (truncated) line += ' truncated';
  return line;
}

// 系统核心长度：优先 options.systemCore（若出现在 system 中则取到该片段末尾），否则前 systemCoreChars（默认 600）字符。
function resolveSystemCoreLength(system, options) {
  if (typeof options.systemCore === 'string' && options.systemCore.length > 0) {
    const index = system.indexOf(options.systemCore);
    if (index >= 0) return index + options.systemCore.length;
  }
  const limit = Number.isInteger(options.systemCoreChars) && options.systemCoreChars >= 0
    ? options.systemCoreChars
    : DEFAULT_SYSTEM_CORE_CHARS;
  return Math.min(system.length, limit);
}

// 工具 schema 超段预算：先按统一上限截断 description（保留 name 与完整 parameters/必填结构），
// 仍超限时从尾部丢弃工具。入参 tool 对象不修改。
function shrinkTools(tools, limit, cfg) {
  const dropped = [];
  const count = tools.length;
  if (!count) return { tools: [], tokens: 0, dropped };

  const base = new Array(count);
  const descriptions = new Array(count);
  for (let i = 0; i < count; i++) {
    const tool = tools[i];
    const nameTokens = tool.name === undefined || tool.name === null ? 0 : valueTokens(tool.name, cfg);
    const paramTokens = tool.parameters === undefined || tool.parameters === null ? 0 : valueTokens(tool.parameters, cfg);
    base[i] = nameTokens + paramTokens;
    descriptions[i] = typeof tool.description === 'string'
      ? tool.description
      : (tool.description === undefined || tool.description === null ? '' : stringifyValue(tool.description));
  }

  const tokensWithDescLimit = (maxChars) => {
    let total = 0;
    for (let i = 0; i < count; i++) {
      total += base[i];
      const description = descriptions[i];
      if (description) {
        total += stringTokens(description.length <= maxChars ? description : cutChars(description, maxChars), cfg);
      }
    }
    return total;
  };

  let maxChars = 0;
  if (tokensWithDescLimit(0) <= limit) {
    let hi = 0;
    for (let i = 0; i < count; i++) {
      if (descriptions[i].length > hi) hi = descriptions[i].length;
    }
    let lo = 0;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (tokensWithDescLimit(mid) <= limit) lo = mid;
      else hi = mid - 1;
    }
    maxChars = lo;
  }

  const out = new Array(count);
  const partTokens = new Array(count);
  let total = 0;
  for (let i = 0; i < count; i++) {
    const tool = tools[i];
    const description = descriptions[i];
    const kept = description.length <= maxChars ? description : cutChars(description, maxChars);
    partTokens[i] = base[i] + (description ? stringTokens(kept, cfg) : 0);
    total += partTokens[i];
    const changed = typeof tool.description === 'string'
      ? kept.length < tool.description.length
      : (tool.description !== undefined && tool.description !== null);
    out[i] = changed ? { ...tool, description: kept } : tool;
  }

  let keptCount = count;
  while (keptCount > 0 && total > limit) {
    keptCount--;
    total -= partTokens[keptCount];
    const removed = tools[keptCount];
    dropped.push(typeof removed.name === 'string' ? removed.name : String(removed.name ?? ''));
  }

  return { tools: out.slice(0, keptCount), tokens: Math.max(0, total), dropped };
}

// budget 兼容：既接受 planBudget 的输出，也接受 planBudget 的入参（{ contextWindow, config, overrides }）。
function resolveTrimPlan(budget) {
  if (budget && typeof budget === 'object' && isFiniteNumber(budget.requestMaxInputTokens)) {
    const segmentSource = budget.segments && typeof budget.segments === 'object' ? budget.segments : {};
    return {
      requestMaxInputTokens: Math.max(1, Math.floor(budget.requestMaxInputTokens)),
      historyMaxTokens: isFiniteNumber(budget.historyMaxTokens) && budget.historyMaxTokens > 0
        ? Math.floor(budget.historyMaxTokens)
        : null,
      segments: {
        systemSkills: positiveInt(segmentSource.systemSkills, TOKEN_BUDGET.segments.systemSkills),
        toolSchemas: positiveInt(segmentSource.toolSchemas, TOKEN_BUDGET.segments.toolSchemas),
        autoContext: positiveInt(segmentSource.autoContext, TOKEN_BUDGET.segments.autoContext),
        toolResult: positiveInt(segmentSource.toolResult, TOKEN_BUDGET.segments.toolResult),
      },
      recentFullToolRounds: Number.isInteger(budget.recentFullToolRounds)
        && budget.recentFullToolRounds >= 0
        && budget.recentFullToolRounds <= MAX_RECENT_FULL_ROUNDS
        ? budget.recentFullToolRounds
        : TOKEN_BUDGET.history.recentFullToolRounds,
    };
  }
  return planBudget(budget && typeof budget === 'object' ? budget : {});
}

/**
 * 确定性裁剪（纯函数，不修改入参）。
 *
 * 顺序：
 * 1. 段上限：system 截断核心之后的动态尾巴（核心永不截断）；工具 schema 截断描述/丢尾部工具；
 * 2. T4 折叠：早于最近 recentFullToolRounds（默认 2）轮的工具结果折叠为单行摘要（保留 tool 消息与 toolCallId 配对）；
 * 3. 按优先级继续压缩直到满足 requestMaxInputTokens 与 historyMaxTokens：
 *    更早历史整轮移除 → 会话摘要截断/移除 → 折叠最近轮次的工具结果 → 移除最近轮次（保留最新一轮）→ 截断系统尾巴（保核心）→ 丢尾部工具；
 * 4. 系统核心与最新一条 user 消息永不丢弃/截断；整轮删除按“user + 其后 assistant/tool 消息”为单位，不拆散 toolCalls 与 tool 结果；
 *    withinBudget 如实反映最终 total ≤ requestMaxInputTokens。
 *
 * trimmed 字段：
 * - removedTurns：整轮移除的轮次数；
 * - foldedToolResults：新折叠为单行摘要的工具结果条数；
 * - truncatedSystem：系统尾巴是否被截断（布尔）；
 * - truncatedMessages：被单独截断或移除的消息数（摘要截断/移除、孤立 tool 消息清理等，不含整轮移除）；
 * - droppedTools：被丢弃的工具名（按丢弃顺序：尾部 → 头部，段预算丢弃在前、总预算丢弃在后）。
 */
function trimToBudget(request, budget, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const cfg = resolveEstimateConfig(opts);
  const plan = resolveTrimPlan(budget);
  const maxTotal = plan.requestMaxInputTokens;
  const historyLimit = plan.historyMaxTokens === null ? Infinity : plan.historyMaxTokens;
  const recentFull = plan.recentFullToolRounds;
  const req = request && typeof request === 'object' ? request : {};

  // ---- 1. system：核心永不截断，仅可截断核心之后的动态部分 ----
  const systemSource = typeof req.system === 'string'
    ? req.system
    : (req.system === undefined || req.system === null ? '' : stringifyValue(req.system));
  let systemText = systemSource;
  const coreLength = resolveSystemCoreLength(systemSource, opts);
  const coreText = systemSource.slice(0, coreLength);
  const coreCounts = scanText(coreText);
  const coreTokens = tokensFromCounts(coreCounts, cfg);
  let systemTokens = stringTokens(systemText, cfg);
  let truncatedSystem = false;

  function applySystemLimit(limit) {
    if (systemTokens <= limit) return;
    if (systemText.length <= coreText.length) return; // 仅剩核心：永不截断
    const tail = systemText.slice(coreText.length);
    const tailLength = limit <= coreTokens ? 0 : fitPrefixLength(coreCounts, tail, limit, cfg);
    if (tailLength >= tail.length) return;
    truncatedSystem = true;
    if (tailLength <= 0) {
      systemText = coreText;
      systemTokens = coreTokens;
    } else {
      systemText = coreText + tail.slice(0, tailLength);
      systemTokens = stringTokens(systemText, cfg);
    }
  }

  applySystemLimit(plan.segments.systemSkills);

  // ---- 2. 工具 schema：先截断描述，仍超限再从尾部丢工具 ----
  const sourceTools = Array.isArray(req.tools) ? req.tools.filter(tool => tool && typeof tool === 'object') : [];
  let tools = sourceTools.map(tool => ({ ...tool }));
  let droppedTools = [];
  let toolsTokens = toolsTokensOf(tools, cfg);
  if (toolsTokens > plan.segments.toolSchemas) {
    const shrunk = shrinkTools(tools, plan.segments.toolSchemas, cfg);
    tools = shrunk.tools;
    toolsTokens = shrunk.tokens;
    droppedTools = shrunk.dropped;
  }

  // ---- 3. 消息分组：以 user 消息开启一轮；assistant/tool/其他消息归入最近一轮；summary 为独立单元 ----
  const sourceMessages = Array.isArray(req.messages) ? req.messages.filter(m => m && typeof m === 'object') : [];
  const states = [];
  const turns = [];
  const summaryStates = [];
  const callNames = new Map();
  let currentTurn = null;

  for (let i = 0; i < sourceMessages.length; i++) {
    const message = cloneMessage(sourceMessages[i]);
    const isSummary = message.summary === true || message.role === 'summary';
    const state = { msg: message, kind: message.role || 'other', summary: isSummary, turnIdx: -1, inHistory: false, tokens: 0, removed: false };
    if (isSummary) {
      state.kind = 'summary';
      states.push(state);
      summaryStates.push(state);
      continue;
    }
    if (message.role === 'user') {
      currentTurn = { idx: turns.length, user: state, members: [], removed: false };
      turns.push(currentTurn);
      currentTurn.members.push(state);
      state.turnIdx = currentTurn.idx;
    } else {
      if (!currentTurn) {
        currentTurn = { idx: turns.length, user: null, members: [], removed: false };
        turns.push(currentTurn);
      }
      currentTurn.members.push(state);
      state.turnIdx = currentTurn.idx;
      if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
        for (let c = 0; c < message.toolCalls.length; c++) {
          const call = message.toolCalls[c];
          if (call && typeof call === 'object' && call.id !== undefined && call.id !== null && !callNames.has(call.id)) {
            const name = typeof call.name === 'string' && call.name ? call.name : String(call.name ?? 'unknown');
            callNames.set(call.id, name);
          }
        }
      }
    }
    states.push(state);
  }

  const turnCount = turns.length;
  // 折叠边界：idx < foldStart 的轮次属于“更早历史”，工具结果折叠为单行。
  const foldStart = Math.max(0, turnCount - recentFull);
  // 历史预算计入范围：早于最近 max(recentFull, 1) 轮（最新一轮含当前用户输入，不计入历史预算）。
  const historyStart = Math.max(0, turnCount - Math.max(recentFull, 1));

  let totalMessages = 0;
  let historyTokens = 0;
  for (let i = 0; i < states.length; i++) {
    const state = states[i];
    state.tokens = messageTokens(state.msg, cfg);
    state.inHistory = state.summary ? true : (state.turnIdx >= 0 && state.turnIdx < historyStart);
    totalMessages += state.tokens;
    if (state.inHistory) historyTokens += state.tokens;
  }

  const totalNow = () => systemTokens + toolsTokens + totalMessages;
  const needTrim = () => totalNow() > maxTotal || historyTokens > historyLimit;

  let foldedToolResults = 0;
  let removedTurns = 0;
  let truncatedMessages = 0;

  function foldToolState(state) {
    if (!state || state.removed || state.kind !== 'tool') return false;
    const message = state.msg;
    if (message.folded === true) return false; // 已折叠：不重复处理
    const rawContent = typeof message.content === 'string'
      ? message.content
      : (message.content === undefined || message.content === null ? '' : stringifyValue(message.content));
    const name = typeof message.name === 'string' && message.name
      ? message.name
      : (callNames.get(message.toolCallId) || 'unknown');
    const truncated = message.truncated === true || message.truncated === 1 || message.meta?.truncated === true;
    const oldTokens = state.tokens;
    message.content = buildFoldedLine(name, rawContent.length, message.artifactId, truncated);
    message.folded = true;
    const newTokens = messageTokens(message, cfg);
    state.tokens = newTokens;
    totalMessages += newTokens - oldTokens;
    if (state.inHistory) historyTokens += newTokens - oldTokens;
    foldedToolResults++;
    return true;
  }

  function removeTurn(turn) {
    if (!turn || turn.removed) return false;
    turn.removed = true;
    for (let i = 0; i < turn.members.length; i++) {
      const state = turn.members[i];
      if (state.removed) continue;
      state.removed = true;
      totalMessages -= state.tokens;
      if (state.inHistory) historyTokens -= state.tokens;
    }
    removedTurns++;
    return true;
  }

  // ---- 4. 折叠更早轮次（早于最近 recentFull 轮）的工具结果，保持 tool 消息与 toolCallId 配对 ----
  for (let t = 0; t < foldStart; t++) {
    const members = turns[t].members;
    for (let m = 0; m < members.length; m++) foldToolState(members[m]);
  }

  // ---- 5. 超预算：按优先级压缩 ----
  // 5.1 更早历史整轮移除（从最旧开始）
  for (let t = 0; t < historyStart && needTrim(); t++) {
    if (!turns[t].removed) removeTurn(turns[t]);
  }

  // 5.2 会话摘要：先截断内容到可用预算，无法保留则移除（从最旧摘要开始）
  for (let s = 0; s < summaryStates.length && needTrim(); s++) {
    const state = summaryStates[s];
    if (state.removed) continue;
    const content = state.msg.content;
    if (typeof content !== 'string' || content.length === 0) {
      state.removed = true;
      totalMessages -= state.tokens;
      historyTokens -= state.tokens;
      truncatedMessages++;
      continue;
    }
    const oldTokens = state.tokens;
    const restTotal = systemTokens + toolsTokens + totalMessages - oldTokens;
    const restHistory = historyTokens - oldTokens;
    let allowed = maxTotal - restTotal;
    if (historyLimit !== Infinity) allowed = Math.min(allowed, historyLimit - restHistory);
    if (allowed <= 0) {
      state.removed = true;
      totalMessages -= oldTokens;
      historyTokens -= oldTokens;
      truncatedMessages++;
      continue;
    }
    if (oldTokens <= allowed) continue;
    const keep = fitPrefixLength({ cjk: 0, latin: 0, other: 0 }, content, allowed, cfg);
    if (keep <= 0) {
      state.removed = true;
      totalMessages -= oldTokens;
      historyTokens -= oldTokens;
      truncatedMessages++;
      continue;
    }
    state.msg.content = cutChars(content, keep);
    const newTokens = messageTokens(state.msg, cfg);
    state.tokens = newTokens;
    totalMessages += newTokens - oldTokens;
    historyTokens += newTokens - oldTokens;
    truncatedMessages++;
  }

  // 5.3 折叠最近轮次的工具结果（从较旧到最新；oldest first 减少信息损失）
  for (let t = foldStart; t < turnCount && needTrim(); t++) {
    const members = turns[t].members;
    for (let m = 0; m < members.length && needTrim(); m++) foldToolState(members[m]);
  }

  // 5.4 移除最近轮次（从较旧开始，最新一轮始终保留：含最新用户消息与最新 assistant）
  const latestTurnIdx = turnCount - 1;
  for (let t = foldStart; t < latestTurnIdx && needTrim(); t++) {
    if (!turns[t].removed) removeTurn(turns[t]);
  }

  // 5.5 继续截断系统尾巴（保留核心），满足单次请求硬上限
  if (totalNow() > maxTotal) {
    const allowedSystem = maxTotal - (toolsTokens + totalMessages);
    applySystemLimit(Math.max(coreTokens, allowedSystem));
  }

  // 5.6 仍超限：从尾部丢弃工具（系统核心与最新用户消息不可裁剪）
  while (tools.length > 0 && totalNow() > maxTotal) {
    const removed = tools.pop();
    const removedTokens = toolTokens(removed, cfg);
    toolsTokens = Math.max(0, toolsTokens - removedTokens);
    droppedTools.push(typeof removed.name === 'string' ? removed.name : String(removed.name ?? ''));
  }

  // ---- 6. 输出重建 + 配对兜底 ----
  // 移除找不到对应 assistant.toolCalls 的孤立 tool 消息（仅输入本身不合法时触发）。
  const activeCallIds = new Set();
  const finalStates = [];
  for (let i = 0; i < states.length; i++) {
    const state = states[i];
    if (state.removed) continue;
    const message = state.msg;
    if (state.kind === 'assistant' && Array.isArray(message.toolCalls)) {
      for (let c = 0; c < message.toolCalls.length; c++) {
        const call = message.toolCalls[c];
        if (call && typeof call === 'object' && call.id !== undefined && call.id !== null) activeCallIds.add(call.id);
      }
      finalStates.push(state);
    } else if (state.kind === 'tool') {
      if (message.toolCallId === undefined || message.toolCallId === null || activeCallIds.has(message.toolCallId)) {
        finalStates.push(state);
      } else {
        totalMessages -= state.tokens;
        if (state.inHistory) historyTokens -= state.tokens;
        truncatedMessages++;
      }
    } else {
      finalStates.push(state);
    }
  }

  const finalMessages = finalStates.map(state => state.msg);
  const estimate = {
    system: systemTokens,
    tools: toolsTokens,
    messages: totalMessages,
    total: systemTokens + toolsTokens + totalMessages,
  };
  return {
    request: { system: systemText, messages: finalMessages, tools },
    estimate,
    trimmed: {
      removedTurns,
      foldedToolResults,
      truncatedSystem,
      truncatedMessages,
      droppedTools,
    },
    withinBudget: estimate.total <= maxTotal,
  };
}

// ---------------------------------------------------------------------------
// 任务累计预算（createTaskBudget）
// ---------------------------------------------------------------------------

// 单任务累计输入预算：达到 warnRatio（默认 80%）→ warn，达到 pauseRatio（默认 100%）→ exceeded（暂停并询问）。
function createTaskBudget(options = {}) {
  const source = options && typeof options === 'object' ? options : {};
  let maxInputTokens = source.maxInputTokens === undefined
    ? TOKEN_BUDGET.task.defaultMaxInputTokens
    : source.maxInputTokens;
  if (!isFiniteNumber(maxInputTokens) || maxInputTokens <= 0) {
    throw new TypeError('createTaskBudget: maxInputTokens 必须是正数');
  }
  const warnRatio = isFiniteNumber(source.warnRatio) && source.warnRatio > 0 && source.warnRatio <= 1
    ? source.warnRatio
    : TOKEN_BUDGET.task.warnRatio;
  let pauseRatio = isFiniteNumber(source.pauseRatio) && source.pauseRatio > 0 && source.pauseRatio <= 2
    ? source.pauseRatio
    : TOKEN_BUDGET.task.pauseRatio;
  if (pauseRatio < warnRatio) pauseRatio = warnRatio;

  let used = 0;
  const status = () => {
    const ratio = used / maxInputTokens;
    if (ratio + RATIO_EPSILON >= pauseRatio) return 'exceeded';
    if (ratio + RATIO_EPSILON >= warnRatio) return 'warn';
    return 'ok';
  };
  const snapshot = () => {
    const ratio = used / maxInputTokens;
    return {
      maxInputTokens,
      used,
      remaining: Math.max(0, maxInputTokens - used),
      ratio,
      status: status(),
      warnRatio,
      pauseRatio,
    };
  };
  const stateView = () => {
    const view = snapshot();
    return { used: view.used, status: view.status, remaining: view.remaining, ratio: view.ratio };
  };

  // 累计输入；非数值/非正数/NaN/Infinity 等非法值忽略并返回当前状态。
  function add(tokens) {
    if (isFiniteNumber(tokens) && tokens > 0) used += tokens;
    return stateView();
  }

  function reset() {
    used = 0;
    return snapshot();
  }

  /**
   * C4 超预算继续：追加任务预算上限（已用 token 不重置，状态按新上限重新计算）。
   * 仅接受有限正数（向下取整后 > 0），非法值忽略并返回当前快照。
   * @param {number} tokens 追加的输入 token 预算
   * @returns {object} 新的 snapshot()
   */
  function extend(tokens) {
    if (isFiniteNumber(tokens) && tokens > 0) {
      const delta = Math.floor(tokens);
      if (delta > 0) maxInputTokens += delta;
    }
    return snapshot();
  }

  return { add, status, snapshot, reset, extend };
}

// ---------------------------------------------------------------------------
// 估算校准（createUsageCalibrator，T8 / S11 / C4 统计用）
// ---------------------------------------------------------------------------

function medianOf(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// 记录 estimate 与真实 usage 的对照样本：建议校准系数 = clamp(median(actual/estimated), [0.5, 2])；report 给出 MAPE。
function createUsageCalibrator() {
  const samples = [];

  function observe(estimated, actual) {
    if (!isFiniteNumber(estimated) || !isFiniteNumber(actual) || estimated <= 0 || actual <= 0) return null;
    samples.push({ estimated, actual, ratio: actual / estimated });
    return { samples: samples.length, ratio: actual / estimated };
  }

  function suggestedCalibration() {
    if (!samples.length) return 1;
    const ratio = medianOf(samples.map(sample => sample.ratio));
    const clamped = Math.min(CALIBRATION_MAX, Math.max(CALIBRATION_MIN, ratio));
    return Math.round(clamped * 10000) / 10000;
  }

  function report() {
    const count = samples.length;
    const targetErrorRatio = TOKEN_BUDGET.estimate.targetErrorRatio;
    if (!count) {
      return {
        samples: 0,
        meanEstimated: 0,
        meanActual: 0,
        meanRatio: 0,
        medianRatio: 0,
        meanAbsErrorRatio: 0,
        mapeRatio: 0,
        mape: 0,
        suggestedCalibration: 1,
        targetErrorRatio,
        withinTarget: true,
      };
    }
    let sumEstimated = 0;
    let sumActual = 0;
    let sumRatio = 0;
    let sumAbsError = 0;
    const ratios = new Array(count);
    for (let i = 0; i < count; i++) {
      const sample = samples[i];
      sumEstimated += sample.estimated;
      sumActual += sample.actual;
      sumRatio += sample.ratio;
      ratios[i] = sample.ratio;
      sumAbsError += Math.abs(sample.actual - sample.estimated) / sample.actual;
    }
    const mapeRatio = sumAbsError / count;
    return {
      samples: count,
      meanEstimated: sumEstimated / count,
      meanActual: sumActual / count,
      meanRatio: sumRatio / count,
      medianRatio: medianOf(ratios),
      meanAbsErrorRatio: mapeRatio,
      mapeRatio,
      mape: mapeRatio * 100,
      suggestedCalibration: suggestedCalibration(),
      targetErrorRatio,
      withinTarget: mapeRatio <= targetErrorRatio,
    };
  }

  function reset() {
    samples.length = 0;
  }

  return {
    observe,
    suggestedCalibration,
    report,
    reset,
    get size() {
      return samples.length;
    },
  };
}

module.exports = {
  FALLBACK_CONTEXT_WINDOW,
  MIN_PLAN_CONTEXT_WINDOW,
  DEFAULT_SYSTEM_CORE_CHARS,
  DEFAULT_BUDGET_CONFIG,
  estimateTextTokens,
  estimateTokens,
  estimateRequestTokens,
  planBudget,
  trimToBudget,
  createTaskBudget,
  normalizeBudgetConfig,
  createUsageCalibrator,
  tokenMemoStats() {
    return { hits: tokenMemoStats.hits, misses: tokenMemoStats.misses };
  },
  resetTokenMemoStats() {
    tokenMemoStats.hits = 0;
    tokenMemoStats.misses = 0;
  },
};
