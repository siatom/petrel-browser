'use strict';

/**
 * A9 工具调用 trace 记录器（纯模块，不依赖 Electron，零定时器 / 零监听）。
 *
 * 目标：
 * - 记录每次任务运行的工具调用链、耗时、决策、脱敏摘要与 token 明细（输入/输出/缓存命中/估算标记）；
 * - 耗时明细：每步预处理耗时、工具本地耗时、模型等待耗时、首 token 时间、总耗时、峰值事件循环延迟；
 * - 为 C4（token 成本门禁）与 P4（性能门禁）提供同一份数据结构与读取接口；
 * - 落盘/导出前统一再次脱敏，任何时刻都不保留原始敏感参数、页面正文或密码。
 *
 * 设计约定：
 * - 写入路径 O(1) 均摊：recordStep 只做有界浅层摘要 + sha256（不 JSON.stringify 大对象）；
 * - 任务环形上限 maxTasks、每任务步骤环形上限 maxSteps，超出丢最旧并计 dropped；
 * - 本模块不创建任何定时器、不注册任何监听（空闲零开销）；峰值事件循环延迟由调用方采样后传入；
 * - 时间源可注入（options.now），便于测试。
 */

const crypto = require('node:crypto');
const { redactTextWithPlaceholders, createRedactionContext } = require('./redact');

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** trace 记录格式版本（导出 JSON 的 version 字段） */
const TRACE_VERSION = 1;
/** 保留的任务数上限（环形，超出丢最旧） */
const MAX_TRACE_TASKS = 20;
/** 单个任务保留的步骤数上限（环形，超出丢最旧） */
const MAX_TRACE_STEPS = 60;
/** 任务终态白名单（endTask.status 必须是其中之一；运行中状态单独为 running） */
const TRACE_STATUSES = Object.freeze(['completed', 'error', 'cancelled', 'exceeded']);
/** 运行中任务的 status 值（内部初值，不在终态白名单内） */
const TRACE_RUNNING_STATUS = 'running';
/** 步骤决策白名单：allow 直接放行 / confirm 确认后执行 / deny 拒绝 / blocked 隐藏工具或既有拒绝 / timeout 确认超时 */
const TRACE_DECISIONS = Object.freeze(['allow', 'confirm', 'deny', 'blocked', 'timeout']);
/** 步骤执行结果参考集合（非强制白名单：未知值会按安全 token 截断保留） */
const TRACE_OUTCOMES = Object.freeze(['executed', 'denied', 'blocked', 'timeout', 'error', 'cancelled', 'skipped', 'redacted', 'allowed']);
/** 导出格式 */
const TRACE_FORMATS = Object.freeze(['json', 'jsonl']);

const GOAL_MAX_CHARS = 200;
const BRIEF_MAX_CHARS = 160;
const ARG_VALUE_MAX_CHARS = 48;
const MAX_ARG_KEYS = 8;
const MAX_DECISIONS = 100;
const MAX_ARTIFACTS = 50;
const MAX_REASON_CHARS = 120;
const MAX_ERROR_CHARS = 200;
const MAX_REDACT_DEPTH = 12;

// 这些参数键的值可能是密码 / 用户输入 / 页面正文 / 脚本，摘要里只保留长度，绝不保留内容。
const OPAQUE_ARG_KEYS = /^(?:password|passwd|pwd|pass|passcode|token|access_?token|refresh_?token|secret|apikey|api_?key|authorization|cookie|cookies|session|csrf|xsrf|credential|credentials|text|value|content|body|code|script|html|payload|query)$/i;

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegNumber(value, fallback = 0) {
  const num = finiteNumber(value);
  return num === null || num < 0 ? fallback : num;
}

function nonNegInt(value, fallback = 0) {
  const num = finiteNumber(value);
  return num === null || num < 0 ? fallback : Math.round(num);
}

function roundTo(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function round2(value) {
  return roundTo(value, 2);
}

function round3(value) {
  return roundTo(value, 3);
}

function round6(value) {
  return roundTo(value, 6);
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);
}

/** 脱敏 + 截断：所有进入 trace 的自由文本都必须经过这里。 */
function redactSlice(value, maxChars, ctx) {
  if (value === undefined || value === null) return '';
  let text;
  try {
    text = typeof value === 'string' ? value : String(value);
  } catch {
    text = '';
  }
  if (!text) return '';
  let out;
  try {
    out = redactTextWithPlaceholders(text, ctx);
  } catch {
    // 脱敏异常时宁可丢失内容也不落原始文本。
    return '<摘要不可用>';
  }
  if (out.length > maxChars) out = out.slice(0, maxChars) + '…';
  return out;
}

/** 工具名 / 枚举 token：只保留安全字符，避免任意文本进入结构化字段。 */
function sanitizeToken(value, maxChars = 64, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const text = String(value).trim();
  if (!text) return fallback;
  const cleaned = text.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, maxChars);
  return cleaned || fallback;
}

function sanitizeToolName(value) {
  const name = sanitizeToken(value, 48, '');
  return name || 'unknown';
}

function normalizeDecision(value, fallback = 'allow') {
  if (value === undefined || value === null || value === '') return fallback;
  const token = sanitizeToken(value, 16, '').toLowerCase();
  if (TRACE_DECISIONS.includes(token)) return token;
  // 未知决策值保守落为 blocked，避免把异常状态当成 allow。
  return 'blocked';
}

function normalizeOutcome(value) {
  if (value === undefined || value === null || value === '') return 'executed';
  const token = sanitizeToken(value, 24, '').toLowerCase();
  return token || 'executed';
}

function normalizeRisk(value) {
  const token = sanitizeToken(value, 4, '').toUpperCase();
  return /^R[0-3]$/.test(token) ? token : '';
}

function normalizeDataLevel(value) {
  const token = sanitizeToken(value, 4, '').toUpperCase();
  return /^L[0-3]$/.test(token) ? token : '';
}

/** 有界浅层参数摘要：脱敏 + 截断，不 JSON.stringify 大对象；摘要文本本身不含敏感原文。 */
function summarizeArgs(args, ctx) {
  if (args === undefined || args === null) {
    return { hash: hashText('null'), keys: [], brief: '（无参数）', chars: 0 };
  }
  if (typeof args !== 'object') {
    let text;
    try {
      text = String(args);
    } catch {
      text = '';
    }
    const redacted = redactSlice(text, ARG_VALUE_MAX_CHARS, ctx);
    return {
      hash: hashText('v|' + redacted + '|' + text.length),
      keys: [],
      brief: redacted || '（空）',
      chars: text.length,
    };
  }
  let rawKeys = [];
  try {
    rawKeys = Object.keys(args);
  } catch {
    rawKeys = [];
  }
  const totalKeys = rawKeys.length;
  const picked = rawKeys.slice(0, MAX_ARG_KEYS).sort();
  const parts = [];
  const keyNames = [];
  let chars = 0;
  for (let i = 0; i < picked.length; i++) {
    const key = picked[i];
    const safeKey = /^[A-Za-z0-9_$.-]{1,32}$/.test(key) ? key : 'key';
    if (!keyNames.includes(safeKey)) keyNames.push(safeKey);
    let value;
    try {
      value = args[key];
    } catch {
      value = undefined;
    }
    if (typeof value === 'string') {
      chars += value.length;
      if (OPAQUE_ARG_KEYS.test(key)) {
        // 敏感 / 正文 / 脚本类参数：只记录长度，不落任何字符。
        parts.push(safeKey + '=<' + value.length + '字>');
      } else {
        const redacted = redactSlice(value, ARG_VALUE_MAX_CHARS, ctx);
        parts.push(safeKey + '=' + JSON.stringify(redacted));
      }
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      const text = String(value);
      chars += text.length;
      parts.push(safeKey + '=' + redactSlice(text, ARG_VALUE_MAX_CHARS, ctx));
    } else if (Array.isArray(value)) {
      chars += value.length;
      parts.push(safeKey + '=[' + value.length + '项]');
    } else if (value === null) {
      parts.push(safeKey + '=null');
    } else if (value && typeof value === 'object') {
      let count = 0;
      try {
        count = Object.keys(value).length;
      } catch {
        count = 0;
      }
      parts.push(safeKey + '={' + count + '项}');
    } else if (value !== undefined) {
      parts.push(safeKey + '=…');
    }
  }
  if (totalKeys > picked.length) parts.push('…+' + (totalKeys - picked.length) + '项');
  let brief = parts.join(', ');
  if (brief.length > BRIEF_MAX_CHARS) brief = brief.slice(0, BRIEF_MAX_CHARS) + '…';
  return {
    // 哈希输入只包含脱敏后的摘要与形状信息，不包含任何敏感原文（避免弱口令被离线碰撞）。
    hash: hashText(brief + '|' + keyNames.join(',') + '|' + chars),
    keys: keyNames.slice(0, MAX_ARG_KEYS),
    brief,
    chars,
  };
}

/** 调用方预计算好的 argsDigest：校验形状并再次脱敏 brief。 */
function normalizeDigest(input, ctx) {
  const src = isObject(input) ? input : {};
  const keys = Array.isArray(src.keys)
    ? src.keys.slice(0, MAX_ARG_KEYS).map(key => sanitizeToken(key, 32, 'key'))
    : [];
  return {
    hash: sanitizeToken(src.hash, 32, '') || hashText(JSON.stringify(src)),
    keys,
    brief: redactSlice(src.brief, BRIEF_MAX_CHARS, ctx),
    chars: nonNegInt(src.chars, 0),
  };
}

function cloneValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneValue);
  const out = {};
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    out[keys[i]] = cloneValue(value[keys[i]]);
  }
  return out;
}

/** 递归冻结（只处理可枚举自有属性），用于 endTask 后防止内部状态被改写。 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  Object.freeze(value);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const child = value[keys[i]];
    if (child && typeof child === 'object' && !Object.isFrozen(child)) deepFreeze(child);
  }
  return value;
}

/** 导出前再次深脱敏：所有字符串统一过占位符脱敏（对已有占位符幂等）。 */
function redactDeep(value, ctx, depth) {
  if (typeof value === 'string') {
    try {
      return redactTextWithPlaceholders(value, ctx);
    } catch {
      return '<摘要不可用>';
    }
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_DEPTH) return '[嵌套过深已截断]';
  if (Array.isArray(value)) return value.map(item => redactDeep(item, ctx, depth + 1));
  const out = {};
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    out[keys[i]] = redactDeep(value[keys[i]], ctx, depth + 1);
  }
  return out;
}

// ---------------------------------------------------------------------------
// trace 记录器
// ---------------------------------------------------------------------------

/**
 * 创建 trace 记录器。
 *
 * @param {object} [options]
 * @param {number} [options.maxTasks=20] 保留的任务数上限（环形，超出丢最旧并计 tasksDropped）
 * @param {number} [options.maxSteps=60] 每任务保留的步骤数上限（环形，超出丢最旧并计 stepsDropped）
 * @param {() => number} [options.now=Date.now] 时间源（毫秒）
 */
function createTraceRecorder(options = {}) {
  const opts = isObject(options) ? options : {};
  const maxTasks = Number.isInteger(opts.maxTasks) && opts.maxTasks > 0 ? opts.maxTasks : MAX_TRACE_TASKS;
  const maxSteps = Number.isInteger(opts.maxSteps) && opts.maxSteps > 0 ? opts.maxSteps : MAX_TRACE_STEPS;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;

  // 每个记录器独占一个脱敏上下文（占位符序号在记录器内递增）。
  const redactCtx = createRedactionContext();
  const byId = new Map();
  let tasks = [];
  let current = '';
  let seq = 0;
  let tasksDropped = 0;
  let stepsDropped = 0;
  let disposed = false;

  function getLiveTask(taskId) {
    if (typeof taskId !== 'string' || !taskId) return null;
    const task = byId.get(taskId);
    if (!task || task.status !== TRACE_RUNNING_STATUS) return null;
    return task;
  }

  /**
   * 开始一个任务。
   * @param {{ goal?: string, model?: string, protocol?: string, text?: string }} [meta]
   * @returns {string|null} taskId（recorder 已 dispose 时返回 null）
   */
  function startTask(meta) {
    if (disposed) return null;
    const src = isObject(meta) ? meta : {};
    seq += 1;
    const id = 't' + seq;
    const startedAt = nonNegNumber(now(), 0);
    const task = {
      id,
      startedAt,
      endedAt: null,
      goal: redactSlice(src.goal ?? src.text ?? src.userMessage ?? '', GOAL_MAX_CHARS, redactCtx),
      model: redactSlice(src.model ?? '', 64, redactCtx),
      protocol: redactSlice(src.protocol ?? '', 16, redactCtx),
      status: TRACE_RUNNING_STATUS,
      steps: [],
      stepsDropped: 0,
      tokens: { input: 0, output: 0, cached: 0, estimated: false, calls: 0 },
      timings: {
        preprocessMs: 0,
        modelWaitMs: 0,
        firstTokenMs: null,
        totalMs: 0,
        peakEventLoopLagMs: 0,
        toolLocalMs: 0,
      },
      decisions: [],
      artifacts: [],
      error: '',
    };
    // 步骤序号内部计数器：不可枚举，不进入导出 / 克隆。
    Object.defineProperty(task, '_stepSeq', { value: 0, writable: true, enumerable: false });
    tasks.push(task);
    byId.set(id, task);
    if (tasks.length > maxTasks) {
      const dropped = tasks.shift();
      byId.delete(dropped.id);
      tasksDropped += 1;
    }
    current = id;
    return id;
  }

  /**
   * 追加一次工具调用步骤（环形上限 maxSteps）。
   *
   * 字段说明（除 index 外均可选，缺失走安全默认值）：
   * - tool：工具名；args / argsDigest：参数（只保存脱敏摘要与哈希，禁止原始敏感参数）；
   * - risk / dataLevel：策略元数据；route：{ allowed, hash } 路由结果；
   * - decision：TRACE_DECISIONS 之一；reason / outcome / error：脱敏文本；
   * - localMs：工具本地耗时；preprocessMs：本步请求预处理耗时；modelWaitMs：本步模型等待耗时；
   *   firstTokenMs：本步首 token 等待；eventLoopLagMs：事件循环延迟采样（用于峰值）；
   * - inputTokens / cachedTokens / outputTokens：本步所对应模型调用的 usage 明细（仅作步骤明细，
   *   不会自动累加到 task.tokens，任务累计以 addUsage 为准，避免重复计数）；
   * - artifactId：C2 外置结果 id（形如 a1）。
   *
   * 耗时自动并入任务级 timings：localMs → toolLocalMs，preprocessMs → preprocessMs，
   * modelWaitMs → modelWaitMs，firstTokenMs 取首个非空，eventLoopLagMs 取峰值。
   *
   * @returns {object|null} 归一化后的步骤副本；task 不存在 / 已结束 / 已 dispose 时返回 null
   */
  function recordStep(taskId, input) {
    if (disposed) return null;
    const task = getLiveTask(taskId);
    if (!task) return null;
    const src = isObject(input) ? input : {};
    const decision = normalizeDecision(src.decision, 'allow');
    const routeSrc = isObject(src.route) ? src.route : {};
    const localMs = round3(nonNegNumber(src.localMs, 0));
    const preprocessMs = round3(nonNegNumber(src.preprocessMs, 0));
    const modelWaitMs = round3(nonNegNumber(src.modelWaitMs, 0));
    const firstTokenMs = finiteNumber(src.firstTokenMs);
    const eventLoopLagMs = finiteNumber(src.eventLoopLagMs);
    const inputTokens = nonNegInt(src.inputTokens, 0);
    const cachedTokens = nonNegInt(src.cachedTokens, 0);
    const outputTokens = nonNegInt(src.outputTokens, 0);
    const artifactRaw = typeof src.artifactId === 'string' || typeof src.artifactId === 'number'
      ? String(src.artifactId).trim()
      : '';
    const artifactId = /^[A-Za-z0-9_-]{1,32}$/.test(artifactRaw) ? artifactRaw : null;
    const argsDigest = isObject(src.argsDigest)
      ? normalizeDigest(src.argsDigest, redactCtx)
      : summarizeArgs(src.args, redactCtx);

    const step = {
      index: task._stepSeq + 1,
      tool: sanitizeToolName(src.tool),
      argsDigest,
      risk: normalizeRisk(src.risk),
      dataLevel: normalizeDataLevel(src.dataLevel),
      route: {
        allowed: routeSrc.allowed === undefined
          ? decision !== 'deny' && decision !== 'blocked' && decision !== 'timeout'
          : Boolean(routeSrc.allowed),
        hash: sanitizeToken(routeSrc.hash, 32, ''),
      },
      decision,
      reason: redactSlice(src.reason, MAX_REASON_CHARS, redactCtx),
      outcome: normalizeOutcome(src.outcome),
      localMs,
      preprocessMs,
      modelWaitMs,
      firstTokenMs: firstTokenMs === null || firstTokenMs < 0 ? null : round3(firstTokenMs),
      inputTokens,
      cachedTokens,
      outputTokens,
      artifactId,
    };
    if (src.error !== undefined && src.error !== null && src.error !== '') {
      step.error = redactSlice(src.error, MAX_ERROR_CHARS, redactCtx);
    }

    task._stepSeq = step.index;
    task.steps.push(step);
    if (task.steps.length > maxSteps) {
      // 环形上限：丢最旧（maxSteps 默认 60，数组 shift 为有界常数开销）。
      task.steps.shift();
      task.stepsDropped += 1;
      stepsDropped += 1;
    }

    // 耗时并入任务级 timings。
    task.timings.toolLocalMs = round3(task.timings.toolLocalMs + localMs);
    task.timings.preprocessMs = round3(task.timings.preprocessMs + preprocessMs);
    task.timings.modelWaitMs = round3(task.timings.modelWaitMs + modelWaitMs);
    if (step.firstTokenMs !== null && task.timings.firstTokenMs === null) {
      task.timings.firstTokenMs = step.firstTokenMs;
    }
    if (eventLoopLagMs !== null && eventLoopLagMs > task.timings.peakEventLoopLagMs) {
      task.timings.peakEventLoopLagMs = round3(eventLoopLagMs);
    }
    if (artifactId && !task.artifacts.some(item => item.id === artifactId)) {
      if (task.artifacts.length >= MAX_ARTIFACTS) task.artifacts.shift();
      task.artifacts.push({ id: artifactId, tool: step.tool, stepIndex: step.index });
    }
    return {
      ...step,
      argsDigest: { ...step.argsDigest, keys: step.argsDigest.keys.slice() },
      route: { ...step.route },
    };
  }

  /**
   * 累加一次模型调用的 token 用量。
   * - 字段兼容 { inputTokens, outputTokens, cachedTokens } 与 { input, output, cached }；
   * - cachedTokens 缺失按 0；estimated=true 时任务级 tokens.estimated 置真（不可逆标记）；
   * - 非对象 / 任务不存在 / 任务已结束返回 null。
   *
   * @returns {{ input: number, output: number, cached: number, estimated: boolean, calls: number }|null}
   */
  function addUsage(taskId, usage) {
    if (disposed) return null;
    const task = getLiveTask(taskId);
    if (!task || !isObject(usage)) return null;
    const input = nonNegInt(usage.inputTokens !== undefined ? usage.inputTokens : usage.input, 0);
    const output = nonNegInt(usage.outputTokens !== undefined ? usage.outputTokens : usage.output, 0);
    const cached = nonNegInt(usage.cachedTokens !== undefined ? usage.cachedTokens : usage.cached, 0);
    task.tokens.input += input;
    task.tokens.output += output;
    task.tokens.cached += cached;
    task.tokens.calls += 1;
    if (usage.estimated === true) task.tokens.estimated = true;
    return { ...task.tokens };
  }

  /**
   * 合并一段耗时（可与 recordStep 配合，也可单独记录没有工具步骤的模型调用）。
   *
   * 口径：
   * - preprocessMs / toolLocalMs / modelWaitMs：累加（每次传入的是“片段耗时”）；
   * - firstTokenMs：取首个非空值（任务级“首 token 等待”= 第一次观测到的首 token 等待），每步的值保存在 steps[].firstTokenMs；
   * - peakEventLoopLagMs：取最大值（必填字段式峰值）；支持别名 eventLoopLagMs / peakEventLoopLagMs；
   * - totalMs 不在此设置，由 endTask 计算（显式 totalMs 优先，否则 endedAt - startedAt）。
   *
   * @returns {object|null} timings 副本
   */
  function addTiming(taskId, timing) {
    if (disposed) return null;
    const task = getLiveTask(taskId);
    if (!task) return null;
    const src = isObject(timing) ? timing : {};
    const preprocessMs = round3(nonNegNumber(src.preprocessMs, 0));
    const toolLocalMs = round3(nonNegNumber(src.toolLocalMs, 0));
    const modelWaitMs = round3(nonNegNumber(src.modelWaitMs, 0));
    task.timings.preprocessMs = round3(task.timings.preprocessMs + preprocessMs);
    task.timings.toolLocalMs = round3(task.timings.toolLocalMs + toolLocalMs);
    task.timings.modelWaitMs = round3(task.timings.modelWaitMs + modelWaitMs);
    const firstTokenMs = finiteNumber(src.firstTokenMs);
    if (firstTokenMs !== null && firstTokenMs >= 0 && task.timings.firstTokenMs === null) {
      task.timings.firstTokenMs = round3(firstTokenMs);
    }
    const lagA = finiteNumber(src.eventLoopLagMs);
    const lagB = finiteNumber(src.peakEventLoopLagMs);
    const lag = lagA !== null && lagB !== null ? Math.max(lagA, lagB) : (lagA !== null ? lagA : lagB);
    if (lag !== null && lag > task.timings.peakEventLoopLagMs) {
      task.timings.peakEventLoopLagMs = round3(lag);
    }
    return { ...task.timings };
  }

  /**
   * 追加一条非步骤级决策（例如外发确认、任务预算门禁、运行模式降级），最多 MAX_DECISIONS 条。
   * @param {{ tool?: string, decision?: string, reason?: string }} input
   */
  function addDecision(taskId, input) {
    if (disposed) return null;
    const task = getLiveTask(taskId);
    if (!task) return null;
    const src = isObject(input) ? input : {};
    const entry = {
      at: nonNegNumber(now(), 0),
      tool: sanitizeToolName(src.tool),
      decision: normalizeDecision(src.decision, 'allow'),
      reason: redactSlice(src.reason, MAX_REASON_CHARS, redactCtx),
    };
    task.decisions.push(entry);
    if (task.decisions.length > MAX_DECISIONS) task.decisions.shift();
    return { ...entry };
  }

  /**
   * 结束任务：写入终态、错误摘要与总耗时，冻结任务并返回。
   * - status 不在 TRACE_STATUSES 白名单内时按 'error' 处理；缺省为 'completed'；
   * - 重复调用幂等：已结束任务直接返回冻结对象；
   * - totalMs 缺省按 endedAt - startedAt 计算。
   *
   * @param {{ status?: string, error?: string, totalMs?: number }} [result]
   * @returns {object|null} 冻结后的任务对象
   */
  function endTask(taskId, result) {
    if (disposed) return null;
    if (typeof taskId !== 'string' || !taskId) return null;
    const task = byId.get(taskId);
    if (!task) return null;
    if (task.status !== TRACE_RUNNING_STATUS) return task;
    const src = isObject(result) ? result : {};
    const requested = src.status === undefined || src.status === null || src.status === '' ? 'completed' : src.status;
    const status = TRACE_STATUSES.includes(requested) ? requested : 'error';
    const endedAt = nonNegNumber(now(), task.startedAt);
    task.status = status;
    task.endedAt = endedAt;
    const explicitMs = finiteNumber(src.totalMs);
    task.timings.totalMs = explicitMs !== null && explicitMs >= 0 ? round3(explicitMs) : round3(Math.max(0, endedAt - task.startedAt));
    if (src.error !== undefined && src.error !== null && src.error !== '') {
      task.error = redactSlice(src.error, MAX_ERROR_CHARS, redactCtx);
    }
    if (status === 'exceeded' && !task.error) task.error = 'task-budget-exceeded';
    deepFreeze(task);
    return task;
  }

  /** 读取单个任务（深拷贝；不存在返回 null）。 */
  function getTask(id) {
    if (typeof id !== 'string' || !id) return null;
    const task = byId.get(id);
    return task ? cloneValue(task) : null;
  }

  /**
   * 列出任务（按启动时间倒序，即最新在前）。
   * @param {{ status?: string, since?: number, limit?: number }} [filter]
   *   - status：按状态过滤（含 'running'）；
   *   - since：仅保留 startedAt >= since 的任务；
   *   - limit：最多返回条数（正整数；0/缺失表示不限）。
   */
  function listTasks(filter) {
    const src = isObject(filter) ? filter : {};
    const statusFilter = typeof src.status === 'string' && src.status ? src.status : '';
    const since = finiteNumber(src.since);
    const limit = Number.isInteger(src.limit) && src.limit > 0 ? src.limit : 0;
    const out = [];
    // tasks 按启动顺序追加，倒序遍历即“最新在前”；同一毫秒启动时后启动者仍然在前。
    for (let i = tasks.length - 1; i >= 0; i--) {
      const task = tasks[i];
      if (statusFilter && task.status !== statusFilter) continue;
      if (since !== null && task.startedAt < since) continue;
      out.push(cloneValue(task));
      if (limit > 0 && out.length >= limit) break;
    }
    return out;
  }

  /** 深拷贝视图，避免外部直接改写内部状态。 */
  function peek() {
    return {
      tasks: tasks.map(cloneValue),
      current,
      maxTasks,
      maxSteps,
      tasksDropped,
      stepsDropped,
    };
  }

  /**
   * 汇总统计（0 任务时所有比值/均值为 0，不产生 NaN）。
   * - successRate = completed / finished（finished = 四个终态之和，不含 running）；
   * - tokens 均值/峰值为“每任务”口径（任务累计的 input/output/cached）；
   * - timings 均值为“每任务”口径；avgFirstTokenMs 仅统计有首 token 记录的任务；
   * - ratios 为各阶段平均耗时占平均总耗时比例（other = 总耗时 - 预处理 - 工具本地 - 模型等待，下限 0）；
   * - decisions 为步骤级决策直方图（TRACE_DECISIONS 维度）。
   */
  function stats() {
    const counts = { completed: 0, error: 0, cancelled: 0, exceeded: 0, running: 0 };
    const decisionCounts = { allow: 0, confirm: 0, deny: 0, blocked: 0, timeout: 0 };
    let stepsTotal = 0;
    let stepsMax = 0;
    let inputSum = 0;
    let inputPeak = 0;
    let outputSum = 0;
    let outputPeak = 0;
    let cachedSum = 0;
    let cachedPeak = 0;
    let totalMsSum = 0;
    let totalMsPeak = 0;
    let firstTokenSum = 0;
    let firstTokenCount = 0;
    let preprocessSum = 0;
    let toolLocalSum = 0;
    let modelWaitSum = 0;
    let lagSum = 0;
    let lagPeak = 0;
    let lagCount = 0;
    let estimatedTasks = 0;

    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      if (task.status === TRACE_RUNNING_STATUS) counts.running += 1;
      else if (Object.prototype.hasOwnProperty.call(counts, task.status)) counts[task.status] += 1;

      const steps = task.steps.length;
      stepsTotal += steps;
      if (steps > stepsMax) stepsMax = steps;
      for (let s = 0; s < task.steps.length; s++) {
        const decision = task.steps[s].decision;
        if (Object.prototype.hasOwnProperty.call(decisionCounts, decision)) decisionCounts[decision] += 1;
      }

      const tokens = task.tokens;
      inputSum += tokens.input;
      if (tokens.input > inputPeak) inputPeak = tokens.input;
      outputSum += tokens.output;
      if (tokens.output > outputPeak) outputPeak = tokens.output;
      cachedSum += tokens.cached;
      if (tokens.cached > cachedPeak) cachedPeak = tokens.cached;
      if (tokens.estimated) estimatedTasks += 1;

      const timings = task.timings;
      totalMsSum += timings.totalMs;
      if (timings.totalMs > totalMsPeak) totalMsPeak = timings.totalMs;
      if (timings.firstTokenMs !== null && Number.isFinite(timings.firstTokenMs)) {
        firstTokenSum += timings.firstTokenMs;
        firstTokenCount += 1;
      }
      preprocessSum += timings.preprocessMs;
      toolLocalSum += timings.toolLocalMs;
      modelWaitSum += timings.modelWaitMs;
      if (Number.isFinite(timings.peakEventLoopLagMs) && timings.peakEventLoopLagMs > 0) {
        lagSum += timings.peakEventLoopLagMs;
        lagCount += 1;
        if (timings.peakEventLoopLagMs > lagPeak) lagPeak = timings.peakEventLoopLagMs;
      }
    }

    const total = tasks.length;
    const finished = counts.completed + counts.error + counts.cancelled + counts.exceeded;
    const avgTotalMs = total > 0 ? round3(totalMsSum / total) : 0;
    const avgPreprocessMs = total > 0 ? round3(preprocessSum / total) : 0;
    const avgToolLocalMs = total > 0 ? round3(toolLocalSum / total) : 0;
    const avgModelWaitMs = total > 0 ? round3(modelWaitSum / total) : 0;
    const otherMs = Math.max(0, round3(avgTotalMs - avgPreprocessMs - avgToolLocalMs - avgModelWaitMs));
    const ratioOfTotal = value => (avgTotalMs > 0 ? round6(value / avgTotalMs) : 0);

    return {
      tasks: total,
      finished,
      running: counts.running,
      counts,
      successRate: finished > 0 ? round6(counts.completed / finished) : 0,
      tasksDropped,
      stepsDropped,
      steps: {
        total: stepsTotal,
        avg: total > 0 ? round2(stepsTotal / total) : 0,
        max: stepsMax,
      },
      tokens: {
        totalInput: inputSum,
        totalCached: cachedSum,
        totalOutput: outputSum,
        avgInput: total > 0 ? round2(inputSum / total) : 0,
        peakInput: inputPeak,
        avgCached: total > 0 ? round2(cachedSum / total) : 0,
        peakCached: cachedPeak,
        avgOutput: total > 0 ? round2(outputSum / total) : 0,
        peakOutput: outputPeak,
        cacheHitRate: inputSum > 0 ? round6(cachedSum / inputSum) : 0,
        estimatedTasks,
      },
      timings: {
        avgTotalMs,
        peakTotalMs: round3(totalMsPeak),
        avgFirstTokenMs: firstTokenCount > 0 ? round3(firstTokenSum / firstTokenCount) : 0,
        firstTokenSamples: firstTokenCount,
        avgModelWaitMs,
        avgToolLocalMs,
        avgPreprocessMs,
        avgPeakEventLoopLagMs: lagCount > 0 ? round3(lagSum / lagCount) : 0,
        peakEventLoopLagMs: round3(lagPeak),
        otherMs,
      },
      ratios: {
        preprocess: ratioOfTotal(avgPreprocessMs),
        toolLocal: ratioOfTotal(avgToolLocalMs),
        modelWait: ratioOfTotal(avgModelWaitMs),
        other: ratioOfTotal(otherMs),
      },
      decisions: decisionCounts,
      peak: {
        inputTokens: inputPeak,
        cachedTokens: cachedPeak,
        outputTokens: outputPeak,
        totalMs: round3(totalMsPeak),
        eventLoopLagMs: round3(lagPeak),
      },
    };
  }

  /**
   * 导出 trace 字符串（导出前统一再次深脱敏，不包含任何原文敏感值）。
   * - format='json'：{ version, exportedAt, stats, tasks } 格式化 JSON；
   * - format='jsonl'：每行一个任务 JSON（可逐行解析）；
   * - 未知格式回退为 'json'。
   */
  function exportTrace(exportOptions) {
    const src = isObject(exportOptions) ? exportOptions : {};
    const requested = typeof src.format === 'string' ? src.format.trim().toLowerCase() : 'json';
    const format = requested === 'jsonl' ? 'jsonl' : 'json';
    const payload = {
      version: TRACE_VERSION,
      exportedAt: nonNegNumber(now(), 0),
      stats: stats(),
      tasks: tasks.map(cloneValue),
    };
    const ctx = createRedactionContext();
    const redacted = redactDeep(payload, ctx, 0);
    if (format === 'jsonl') return redacted.tasks.map(task => JSON.stringify(task)).join('\n');
    return JSON.stringify(redacted, null, 2);
  }

  /** 清空全部任务与计数（实例可继续使用）。 */
  function clear() {
    tasks = [];
    byId.clear();
    current = '';
    tasksDropped = 0;
    stepsDropped = 0;
  }

  /** 释放：清空并停止接收写入（不创建/清理任何定时器或监听）。 */
  function dispose() {
    disposed = true;
    clear();
    byId.clear();
  }

  return {
    startTask,
    recordStep,
    addUsage,
    addTiming,
    addDecision,
    endTask,
    getTask,
    listTasks,
    peek,
    stats,
    exportTrace,
    clear,
    dispose,
    get size() {
      return tasks.length;
    },
    get current() {
      return current;
    },
  };
}

// ---------------------------------------------------------------------------
// 纯函数：单任务摘要 / 分段 token 占比
// ---------------------------------------------------------------------------

function summaryNumber(value) {
  const num = finiteNumber(value);
  return num === null ? 0 : num;
}

/**
 * 单任务可读摘要（脱敏后的单行文本，或 format='json' 的紧凑 JSON 行）。
 * 用于日志、侧栏摘要与导出；再次脱敏，不修改入参。
 *
 * @param {object} task trace 任务对象（endTask 返回值 / getTask 返回值 / peek 视图中的任务）
 * @param {{ format?: 'text'|'json' }} [options]
 * @returns {string}
 */
function summarizeTraceTask(task, options) {
  if (!isObject(task)) return '';
  const opts = isObject(options) ? options : {};
  const ctx = createRedactionContext();
  let safe;
  try {
    safe = redactDeep(cloneValue(task), ctx, 0);
  } catch {
    safe = {};
  }
  const tokens = isObject(safe.tokens) ? safe.tokens : {};
  const timings = isObject(safe.timings) ? safe.timings : {};
  const steps = Array.isArray(safe.steps) ? safe.steps : [];
  const firstTokenRaw = finiteNumber(timings.firstTokenMs);
  const summary = {
    id: typeof safe.id === 'string' ? safe.id : '',
    status: typeof safe.status === 'string' ? safe.status : '',
    goal: typeof safe.goal === 'string' ? safe.goal.replace(/\s+/g, ' ') : '',
    model: typeof safe.model === 'string' ? safe.model : '',
    protocol: typeof safe.protocol === 'string' ? safe.protocol : '',
    steps: steps.length,
    stepsDropped: summaryNumber(safe.stepsDropped),
    tokens: {
      input: summaryNumber(tokens.input),
      output: summaryNumber(tokens.output),
      cached: summaryNumber(tokens.cached),
      estimated: tokens.estimated === true,
      calls: summaryNumber(tokens.calls),
    },
    timings: {
      totalMs: summaryNumber(timings.totalMs),
      firstTokenMs: firstTokenRaw === null ? null : firstTokenRaw,
      modelWaitMs: summaryNumber(timings.modelWaitMs),
      toolLocalMs: summaryNumber(timings.toolLocalMs),
      preprocessMs: summaryNumber(timings.preprocessMs),
      peakEventLoopLagMs: summaryNumber(timings.peakEventLoopLagMs),
    },
    decisions: Array.isArray(safe.decisions) ? safe.decisions.length : 0,
    artifacts: Array.isArray(safe.artifacts) ? safe.artifacts.length : 0,
    error: typeof safe.error === 'string' ? safe.error.replace(/\s+/g, ' ') : '',
  };
  if (opts.format === 'json') return JSON.stringify(summary);
  const parts = [
    '[trace] ' + (summary.id || '-') + ' status=' + (summary.status || '-'),
    'steps=' + summary.steps + (summary.stepsDropped > 0 ? '(+' + summary.stepsDropped + 'dropped)' : ''),
    'tokens=in:' + summary.tokens.input
      + '/cached:' + summary.tokens.cached
      + '/out:' + summary.tokens.output
      + (summary.tokens.estimated ? '(estimated)' : ''),
    'totalMs=' + summary.timings.totalMs,
    'firstTokenMs=' + (summary.timings.firstTokenMs === null ? '-' : summary.timings.firstTokenMs),
    'preprocessMs=' + summary.timings.preprocessMs,
    'toolLocalMs=' + summary.timings.toolLocalMs,
    'modelWaitMs=' + summary.timings.modelWaitMs,
    'lagMs=' + summary.timings.peakEventLoopLagMs,
  ];
  if (summary.goal) parts.push('goal="' + summary.goal.replace(/"/g, "'") + '"');
  if (summary.error) parts.push('error="' + summary.error.replace(/"/g, "'") + '"');
  return parts.join(' ');
}

/**
 * 按 planBudget / trimToBudget 口径计算各段 token 占比（纯函数，不改入参，缺失字段安全回退）。
 *
 * 支持的入参形态（自动适配）：
 * 1. trimToBudget() 返回值 `{ request, estimate: { system, tools, messages, total }, trimmed, withinBudget }`；
 * 2. estimateRequestTokens() 返回值 `{ system, tools, messages, total }`；
 * 3. snapshot.budget 的 lastBudgetStats 形态（含 estimate / lastRequestTokens / lastContext.tokens）；
 * 4. planBudget() 返回值 `{ segments: { systemSkills, toolSchemas, autoContext, toolResult }, ... }`（预算段口径）；
 * 5. 任意缺失字段的对象（缺失按 0，不会产生 NaN）。
 *
 * 返回：
 * - source：'estimate'（实际请求估算口径：systemSkills=system，toolSchemas=tools，messages=messages）
 *            | 'segments'（planBudget 预算段口径：systemSkills/toolSchemas/autoContext/toolResult）
 *            | 'none'（无可用分段字段）；
 * - total：分段之和（若入参给出更大的 total/lastRequestTokens 则以其为分母）；
 * - sections：[{ id, tokens, ratio }]（固定顺序）；
 * - ratios：{ [id]: ratio }；
 * - autoContext：{ tokens, ratio }（自动上下文实际注入 token，可为 0；相对 total 的占比）；
 * - missing：缺失而回退为 0 的段 id 列表。
 */
function computeTokenSectionRatios(budgetStats) {
  const src = isObject(budgetStats) ? budgetStats : {};
  const estimateSrc = isObject(src.estimate) ? src.estimate : src;
  const segmentsSrc = isObject(src.segments) ? src.segments : {};
  const pick = (...values) => {
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    }
    return null;
  };
  const autoContextRaw = pick(
    isObject(src.lastContext) ? src.lastContext.tokens : null,
    isObject(src.context) ? src.context.tokens : null,
    src.autoContextTokens,
    isObject(src.autoContext) ? src.autoContext.tokens : null,
  );
  const externalTotal = pick(isObject(src.estimate) ? src.estimate.total : null, src.total, src.lastRequestTokens);

  const build = (source, parts, missing) => {
    let sum = 0;
    for (let i = 0; i < parts.length; i++) sum += parts[i][1];
    const total = Math.max(externalTotal === null ? sum : externalTotal, sum);
    const sections = parts.map(([id, tokens]) => ({
      id,
      tokens,
      ratio: total > 0 ? round6(tokens / total) : 0,
    }));
    const ratios = {};
    for (let i = 0; i < sections.length; i++) ratios[sections[i].id] = sections[i].ratio;
    const autoTokens = autoContextRaw === null ? 0 : autoContextRaw;
    return {
      source,
      total,
      sections,
      ratios,
      autoContext: {
        tokens: autoTokens,
        ratio: total > 0 && autoTokens > 0 ? round6(autoTokens / total) : 0,
      },
      missing,
    };
  };

  // 1) 实际请求估算口径
  const estimateSystem = pick(estimateSrc.system, estimateSrc.systemSkills);
  const estimateTools = pick(estimateSrc.tools, estimateSrc.toolSchemas);
  const estimateMessages = pick(estimateSrc.messages);
  if (estimateSystem !== null || estimateTools !== null || estimateMessages !== null) {
    const missing = [];
    if (estimateSystem === null) missing.push('systemSkills');
    if (estimateTools === null) missing.push('toolSchemas');
    if (estimateMessages === null) missing.push('messages');
    return build('estimate', [
      ['systemSkills', estimateSystem === null ? 0 : estimateSystem],
      ['toolSchemas', estimateTools === null ? 0 : estimateTools],
      ['messages', estimateMessages === null ? 0 : estimateMessages],
    ], missing);
  }

  // 2) planBudget 预算段口径（segments.* 或顶层同名字段）
  const segSystem = pick(segmentsSrc.systemSkills, src.systemSkills);
  const segTools = pick(segmentsSrc.toolSchemas, src.toolSchemas);
  const segAuto = pick(segmentsSrc.autoContext, src.autoContextTokens);
  const segToolResult = pick(segmentsSrc.toolResult, src.toolResult);
  if (segSystem !== null || segTools !== null || segAuto !== null || segToolResult !== null) {
    const missing = [];
    if (segSystem === null) missing.push('systemSkills');
    if (segTools === null) missing.push('toolSchemas');
    if (segAuto === null) missing.push('autoContext');
    if (segToolResult === null) missing.push('toolResult');
    return build('segments', [
      ['systemSkills', segSystem === null ? 0 : segSystem],
      ['toolSchemas', segTools === null ? 0 : segTools],
      ['autoContext', segAuto === null ? 0 : segAuto],
      ['toolResult', segToolResult === null ? 0 : segToolResult],
    ], missing);
  }

  // 3) 无任何分段字段：仅保留已知总量与自动上下文信息性占比。
  return build('none', [], ['systemSkills', 'toolSchemas', 'messages']);
}

module.exports = {
  createTraceRecorder,
  summarizeTraceTask,
  computeTokenSectionRatios,
  TRACE_VERSION,
  TRACE_STATUSES,
  TRACE_RUNNING_STATUS,
  TRACE_DECISIONS,
  TRACE_OUTCOMES,
  TRACE_FORMATS,
  MAX_TRACE_TASKS,
  MAX_TRACE_STEPS,
};
