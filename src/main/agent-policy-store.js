'use strict';

// 燕灵 Agent 策略持久化（S6）：默认标准（standard），配置文件缺失/损坏/非法均回退 standard。
// 纯 Node 模块：不 require('electron')，可在纯 Node 单测运行；加密落盘对接留给 S13（外层包装即可）。
// 存储格式（JSON）：
//   {
//     "version": 1,
//     "mode": "strict" | "standard",
//     "switches": { "formValues": true, ... 全部 L2_CATEGORIES },
//     "siteRules": {
//       "https://example.com": {
//         "action": "allow" | "confirm" | "deny" | null,
//         "tools": { "click_element": "allow", ... },
//         "egress": "allow" | "confirm" | null
//       }
//     },
//     "budgets": { "taskMaxInputTokens": 300000 },
//     "performance": { "performanceFirst": false, "autoCollection": false },
//     "degrade": { "eventLoopDelaySustainedMs": 20, "sustainedSamples": 3 },
//     "updatedAt": 0
//   }

const fs = require('node:fs');
const path = require('node:path');
const { TOKEN_BUDGET, TOKEN_BUDGET_BOUNDS } = require('../shared/agent-budget');
const { PERF_BUDGET } = require('../shared/agent-perf-budget');
const { L2_CATEGORIES, POLICY_MODES, POLICY_MODE_LIST, CONFIRM_SCOPES } = require('../shared/agent-policy');
const { isKnownTool } = require('../shared/agent-tool-meta');
const { normalizeOrigin } = require('./agent-policy');

const POLICY_SETTINGS_VERSION = 1;
const POLICY_LOAD_ERROR_MESSAGE = 'AI 权限策略配置读取失败，已回退为标准模式默认值';
const ACTION_DECISION_VALUES = Object.freeze(['allow', 'confirm', 'deny']);
const EGRESS_DECISION_VALUES = Object.freeze(['allow', 'confirm']);
const SESSION_GRANT_SCOPES = Object.freeze([CONFIRM_SCOPES.SESSION_SITE, CONFIRM_SCOPES.SITE_RULE]);
// 自动降级阈值可配范围（S13 性能开关）：默认值取自 PERF_BUDGET.degrade（20ms / 连续 3 次采样）。
const DEGRADE_BOUNDS = Object.freeze({
  eventLoopDelaySustainedMs: Object.freeze({ min: 5, max: 200 }),
  sustainedSamples: Object.freeze({ min: 1, max: 20 }),
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function pickDecision(value, allowed) {
  return typeof value === 'string' && allowed.includes(value) ? value : null;
}

/** 默认策略设置：模式 standard、全部 L2 类别开关开启、无站点规则、预算取契约默认值。 */
function defaultPolicySettings() {
  const switches = {};
  for (const category of L2_CATEGORIES) switches[category] = true;
  return {
    version: POLICY_SETTINGS_VERSION,
    mode: POLICY_MODES.STANDARD,
    switches,
    siteRules: {},
    budgets: { taskMaxInputTokens: TOKEN_BUDGET.task.defaultMaxInputTokens },
    performance: { performanceFirst: false, autoCollection: false },
    degrade: {
      eventLoopDelaySustainedMs: PERF_BUDGET.degrade.eventLoopDelaySustainedMs,
      sustainedSamples: PERF_BUDGET.degrade.sustainedSamples,
    },
    updatedAt: 0,
  };
}

/** 归一化单条站点规则；非法工具名/决策值被丢弃，空规则视为无效。 */
function normalizeSiteRuleEntry(rule) {
  const empty = { action: null, tools: {}, egress: null };
  if (typeof rule === 'string') {
    const action = pickDecision(rule, ACTION_DECISION_VALUES);
    return action ? { action, tools: {}, egress: null } : empty;
  }
  if (!isPlainObject(rule)) return empty;
  const rawAction = rule.action !== undefined ? rule.action : rule.decision;
  const action = pickDecision(rawAction, ACTION_DECISION_VALUES);
  const tools = {};
  if (isPlainObject(rule.tools)) {
    for (const tool of Object.keys(rule.tools)) {
      if (!isKnownTool(tool)) continue;
      const decision = pickDecision(rule.tools[tool], ACTION_DECISION_VALUES);
      if (decision) tools[tool] = decision;
    }
  }
  const egress = pickDecision(rule.egress, EGRESS_DECISION_VALUES);
  return { action, tools, egress };
}

function isEmptySiteRule(rule) {
  return !rule || (!rule.action && !rule.egress && Object.keys(rule.tools).length === 0);
}

/** 归一化 siteRules：只保留合法 http/https origin（键归一化为规范 origin）与合法内容。 */
function normalizeSiteRules(value) {
  const result = {};
  if (!isPlainObject(value)) return result;
  for (const rawOrigin of Object.keys(value)) {
    const origin = normalizeOrigin(rawOrigin);
    if (!origin) continue;
    const rule = normalizeSiteRuleEntry(value[rawOrigin]);
    if (isEmptySiteRule(rule)) continue;
    result[origin] = rule;
  }
  return result;
}

/** 归一化策略设置：非法/缺失字段逐项回退默认（默认 standard），永不抛错。 */
function normalizePolicySettings(value) {
  const base = defaultPolicySettings();
  if (!isPlainObject(value)) return base;

  let mode = base.mode;
  if (typeof value.mode === 'string') {
    const lower = value.mode.trim().toLowerCase();
    if (POLICY_MODE_LIST.includes(lower)) mode = lower;
  }

  const switches = {};
  const sourceSwitches = isPlainObject(value.switches) ? value.switches : {};
  for (const category of L2_CATEGORIES) {
    switches[category] = typeof sourceSwitches[category] === 'boolean' ? sourceSwitches[category] : true;
  }

  const siteRules = normalizeSiteRules(value.siteRules);

  let taskMaxInputTokens = TOKEN_BUDGET.task.defaultMaxInputTokens;
  const bounds = TOKEN_BUDGET_BOUNDS.maxTaskInputTokens;
  if (isPlainObject(value.budgets)) {
    const raw = value.budgets.taskMaxInputTokens;
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= bounds.min && raw <= bounds.max) {
      taskMaxInputTokens = raw;
    }
  }

  const sourcePerf = isPlainObject(value.performance) ? value.performance : {};
  const performance = {
    performanceFirst: typeof sourcePerf.performanceFirst === 'boolean' ? sourcePerf.performanceFirst : base.performance.performanceFirst,
    autoCollection: typeof sourcePerf.autoCollection === 'boolean' ? sourcePerf.autoCollection : base.performance.autoCollection,
  };

  // degrade：自动降级阈值，整数且在范围内才保留，否则逐项回退默认（取自 PERF_BUDGET.degrade）。
  const sourceDegrade = isPlainObject(value.degrade) ? value.degrade : {};
  const degrade = {};
  for (const key of Object.keys(DEGRADE_BOUNDS)) {
    const bounds = DEGRADE_BOUNDS[key];
    const raw = sourceDegrade[key];
    degrade[key] = typeof raw === 'number' && Number.isInteger(raw) && raw >= bounds.min && raw <= bounds.max
      ? raw
      : base.degrade[key];
  }

  const updatedAt = typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) && value.updatedAt >= 0
    ? value.updatedAt
    : 0;

  return {
    version: POLICY_SETTINGS_VERSION,
    mode,
    switches,
    siteRules,
    budgets: { taskMaxInputTokens },
    performance,
    degrade,
    updatedAt,
  };
}

/**
 * 读取策略设置：
 * - 文件不存在：默认 standard、message 为空、fallback='default'；
 * - 读取失败 / JSON 损坏 / 顶层非法：默认 standard、message 非空、fallback='standard'；
 * - 成功：归一化后返回、fallback=null。
 */
function loadPolicySettings(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { settings: defaultPolicySettings(), message: '', fallback: 'default' };
    }
    return { settings: defaultPolicySettings(), message: POLICY_LOAD_ERROR_MESSAGE, fallback: 'standard' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { settings: defaultPolicySettings(), message: POLICY_LOAD_ERROR_MESSAGE, fallback: 'standard' };
  }
  if (!isPlainObject(parsed)) {
    return { settings: defaultPolicySettings(), message: POLICY_LOAD_ERROR_MESSAGE, fallback: 'standard' };
  }
  return { settings: normalizePolicySettings(parsed), message: '', fallback: null };
}

/**
 * 同步原子写入（mkdir -p + tmp + rename，权限 0o600），自动刷新 updatedAt=Date.now()。
 * 写入失败会清理临时文件并抛出异常；成功返回归一化后的设置（含 updatedAt）。
 */
function savePolicySettings(file, settings) {
  if (typeof file !== 'string' || !file) throw new TypeError('策略文件路径无效');
  const normalized = normalizePolicySettings(settings);
  normalized.updatedAt = Date.now();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 清理失败不覆盖原始错误
    }
    throw error;
  }
  return normalized;
}

/** 恢复默认（默认标准）并落盘。 */
function resetPolicySettings(file) {
  return savePolicySettings(file, defaultPolicySettings());
}

/** 按 origin 精确匹配站点规则（忽略末尾斜杠/大小写/路径）；无规则返回 null，返回归一化副本。 */
function matchSiteRule(settings, origin) {
  const target = normalizeOrigin(origin);
  if (!target) return null;
  const rules = isPlainObject(settings) && isPlainObject(settings.siteRules) ? settings.siteRules : null;
  if (!rules) return null;
  let raw = null;
  if (hasOwn(rules, target)) {
    raw = rules[target];
  } else {
    for (const rawKey of Object.keys(rules)) {
      if (normalizeOrigin(rawKey) === target) {
        raw = rules[rawKey];
        break;
      }
    }
  }
  if (raw === null || raw === undefined) return null;
  const rule = normalizeSiteRuleEntry(raw);
  return isEmptySiteRule(rule) ? null : rule;
}

/**
 * 写入/更新站点规则（纯函数，不修改入参），返回新的设置对象。
 * patch 字段：action（allow/confirm/deny，null 清除）、egress（allow/confirm，null 清除）、
 * tools（按键合并，值为决策或 null 表示移除该工具规则）。非法值被忽略；规则清空后移除该 origin。
 */
function setSiteRule(settings, origin, patch) {
  const key = normalizeOrigin(origin);
  if (!key) throw new TypeError('无效的站点 origin：' + String(origin));
  if (!isPlainObject(patch)) throw new TypeError('站点规则补丁必须是对象');

  const base = normalizePolicySettings(settings);
  const existing = matchSiteRule(base, key) || { action: null, tools: {}, egress: null };
  const next = { action: existing.action, tools: { ...existing.tools }, egress: existing.egress };

  if (hasOwn(patch, 'action')) {
    if (patch.action === null) next.action = null;
    else {
      const decision = pickDecision(patch.action, ACTION_DECISION_VALUES);
      if (decision) next.action = decision;
    }
  }
  if (hasOwn(patch, 'egress')) {
    if (patch.egress === null) next.egress = null;
    else {
      const decision = pickDecision(patch.egress, EGRESS_DECISION_VALUES);
      if (decision) next.egress = decision;
    }
  }
  if (hasOwn(patch, 'tools')) {
    if (patch.tools === null) {
      next.tools = {};
    } else if (isPlainObject(patch.tools)) {
      for (const tool of Object.keys(patch.tools)) {
        const value = patch.tools[tool];
        if (value === null) {
          delete next.tools[tool];
          continue;
        }
        if (!isKnownTool(tool)) continue;
        const decision = pickDecision(value, ACTION_DECISION_VALUES);
        if (decision) next.tools[tool] = decision;
      }
    }
  }

  const normalizedRule = normalizeSiteRuleEntry(next);
  const siteRules = { ...base.siteRules };
  for (const rawKey of Object.keys(siteRules)) {
    if (rawKey !== key && normalizeOrigin(rawKey) === key) delete siteRules[rawKey];
  }
  if (isEmptySiteRule(normalizedRule)) delete siteRules[key];
  else siteRules[key] = normalizedRule;

  return { ...base, siteRules };
}

/** 删除站点规则（纯函数，不修改入参），返回新的设置对象。 */
function removeSiteRule(settings, origin) {
  const base = normalizePolicySettings(settings);
  const key = normalizeOrigin(origin);
  if (!key) return base;
  const siteRules = {};
  for (const rawKey of Object.keys(base.siteRules)) {
    if (rawKey === key || normalizeOrigin(rawKey) === key) continue;
    siteRules[rawKey] = base.siteRules[rawKey];
  }
  return { ...base, siteRules };
}

/**
 * 会话授权存储（纯内存，不落盘、不持久化）：键为 actionGrantKey / egressGrantKey。
 * grant(key, { tool, origin, scope, kind, level, incognito })：
 * - incognito 为 true 时拒绝授予（返回 null，无痕标签禁止会话授权）；
 * - origin 省略或 '*' 表示任意站点；非法 origin 返回 null 且不存储。
 */
function createSessionGrantStore() {
  const grants = new Map();
  return {
    grant(key, info) {
      if (typeof key !== 'string' || !key) throw new TypeError('会话授权 key 必须是非空字符串');
      const source = isPlainObject(info) ? info : {};
      if (source.incognito === true) return null;
      let origin = '*';
      if (source.origin !== undefined && source.origin !== null && source.origin !== '' && source.origin !== '*') {
        origin = normalizeOrigin(source.origin);
        if (!origin) return null;
      }
      const scope = SESSION_GRANT_SCOPES.includes(source.scope) ? source.scope : CONFIRM_SCOPES.SESSION_SITE;
      const kind = source.kind === 'action' || source.kind === 'egress' ? source.kind : null;
      const record = {
        key,
        tool: typeof source.tool === 'string' && source.tool ? source.tool : null,
        origin,
        scope,
        kind,
        level: typeof source.level === 'string' ? source.level : null,
        createdAt: Date.now(),
      };
      grants.set(key, record);
      return { ...record };
    },
    has(key) {
      return typeof key === 'string' && grants.has(key);
    },
    get(key) {
      const record = typeof key === 'string' ? grants.get(key) : undefined;
      return record ? { ...record } : null;
    },
    clear() {
      grants.clear();
    },
    size() {
      return grants.size;
    },
  };
}

module.exports = {
  POLICY_SETTINGS_VERSION,
  POLICY_LOAD_ERROR_MESSAGE,
  DEGRADE_BOUNDS,
  defaultPolicySettings,
  normalizePolicySettings,
  loadPolicySettings,
  savePolicySettings,
  resetPolicySettings,
  matchSiteRule,
  setSiteRule,
  removeSiteRule,
  createSessionGrantStore,
};
