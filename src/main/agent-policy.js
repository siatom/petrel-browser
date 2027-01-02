'use strict';

// 燕灵 Agent 策略引擎（S5）：纯函数，只依赖工具元数据、站点归属与策略规则，
// 不读取页面文本、不做任何 IO，供 S7 操作闸门（resolveActionDecision）与 S11 外发闸门（resolveEgressDecision）直接调用。
// 优先级：硬规则 > 无痕 > 严格模式 > 站点规则 > 会话授权 > 工具默认。
//
// siteRule 形态（可传对象或直接传决策字符串）：
//   {
//     action: 'allow' | 'confirm' | 'deny' | null,       // 该站点所有工具的默认动作覆盖
//     tools: { [toolName]: 'allow' | 'confirm' | 'deny' }, // 单工具覆盖，优先于 action
//     egress: 'allow' | 'confirm' | null,                 // L1/L2 外发覆盖（仅允许放行或升级为确认）
//   }
// sessionGrant 形态：{ tool?, origin, scope, kind?, level? }，其中 scope 只能是 session-site / site-rule；
//   origin 必须为合法 http/https origin，仅显式 '*' 表示任意站点（缺失/非法不匹配）；
//   kind 为 'action' | 'egress'，不传表示两者均可。

const sharedPolicy = require('../shared/agent-policy');
const {
  DECISIONS,
  POLICY_REASONS,
  POLICY_MODES,
  POLICY_MODE_LIST,
  RUNTIME_MODES,
  RUNTIME_MODE_LIST,
  RUNTIME_MODE_CAPS,
  getRuntimeModeCaps,
  EGRESS_LEVELS,
  EGRESS_LEVEL_LIST,
  EGRESS_LEVEL_INFO,
  ACTION_RISKS,
  ACTION_RISK_LIST,
  ACTION_RISK_INFO,
  CONFIRM_SCOPES,
  L2_CATEGORIES,
  L3_KINDS,
  POLICY_PRIORITY,
  HARD_RULES,
  INCOGNITO_RESTRICTIONS,
  STRICT_MODE_OVERRIDES,
} = sharedPolicy;
const {
  TOOL_META,
  TOOL_NAMES,
  READONLY_TOOL_NAMES,
  ALWAYS_CONFIRM_TOOLS,
  getToolMeta,
  isKnownTool,
} = require('../shared/agent-tool-meta');

const ACTION_DECISION_VALUES = Object.freeze(['allow', 'confirm', 'deny']);
const EGRESS_SITE_DECISION_VALUES = Object.freeze(['allow', 'confirm']);
const INCOGNITO_MODE = 'incognito';
const EGRESS_MODE = 'egress';
const ACTION_MODE = 'action';

/** 归一化策略模式：缺省/非法一律回退 standard（默认标准）。 */
function normalizePolicyMode(value) {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (POLICY_MODE_LIST.includes(lower)) return lower;
  }
  return POLICY_MODES.STANDARD;
}

/** 归一化运行模式：缺省/非法回退 standard。 */
function normalizeRuntimeMode(value) {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (RUNTIME_MODE_LIST.includes(lower)) return lower;
  }
  return RUNTIME_MODES.STANDARD;
}

/**
 * 归一化站点归属：只接受可解析的 http/https origin（忽略末尾斜杠、路径、主机大小写与默认端口），
 * 非法输入（file:/javascript:/chrome:/带凭据/无法解析）返回 null。
 */
function normalizeOrigin(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname || url.username || url.password) return null;
  return url.origin;
}

function pickDecision(value, allowed) {
  return typeof value === 'string' && allowed.includes(value) ? value : null;
}

/** 读取站点规则对某工具的动作决策；tools[tool] 优先于站点级 action/decision。 */
function readSiteActionRule(siteRule, tool) {
  if (!siteRule) return null;
  if (typeof siteRule === 'string') return pickDecision(siteRule, ACTION_DECISION_VALUES);
  if (typeof siteRule !== 'object' || Array.isArray(siteRule)) return null;
  const tools = siteRule.tools;
  if (tools && typeof tools === 'object' && !Array.isArray(tools) && Object.prototype.hasOwnProperty.call(tools, tool)) {
    const toolDecision = pickDecision(tools[tool], ACTION_DECISION_VALUES);
    if (toolDecision) return toolDecision;
  }
  const fallback = siteRule.action !== undefined ? siteRule.action : siteRule.decision;
  return pickDecision(fallback, ACTION_DECISION_VALUES);
}

/** 读取站点规则的外发覆盖（仅 allow / confirm，不得用于 L3 或拒绝）。 */
function readSiteEgressRule(siteRule) {
  if (!siteRule) return null;
  if (typeof siteRule === 'string') return pickDecision(siteRule, EGRESS_SITE_DECISION_VALUES);
  if (typeof siteRule !== 'object' || Array.isArray(siteRule)) return null;
  return pickDecision(siteRule.egress, EGRESS_SITE_DECISION_VALUES);
}

/** 会话授权 key 中的 origin：仅显式 '*' 表示任意站点，其余按 origin 归一化，缺失/非法返回 null（不匹配）。 */
function normalizeGrantOrigin(value) {
  if (value === '*') return '*';
  return normalizeOrigin(value);
}

/**
 * 判断会话授权是否命中：
 * - scope 必须是 session-site / site-rule（“仅本次”不是会话授权）；
 * - origin 必须精确匹配，'*' 为通配；
 * - kind 若指定则必须一致；requireTool 为 true 时 tool 必须精确匹配。
 */
function matchesSessionGrant(grant, options) {
  if (!grant || typeof grant !== 'object' || Array.isArray(grant)) return false;
  const { kind, tool, origin, level, requireTool } = options || {};
  if (grant.kind !== undefined && grant.kind !== null && grant.kind !== kind) return false;
  const scope = grant.scope === undefined || grant.scope === null ? CONFIRM_SCOPES.SESSION_SITE : grant.scope;
  if (scope !== CONFIRM_SCOPES.SESSION_SITE && scope !== CONFIRM_SCOPES.SITE_RULE) return false;
  if (requireTool) {
    if (grant.tool !== tool) return false;
  } else if (typeof grant.tool === 'string' && grant.tool && tool && grant.tool !== tool) {
    return false;
  }
  const grantOrigin = normalizeGrantOrigin(grant.origin);
  if (!grantOrigin) return false;
  if (grantOrigin !== '*' && (!origin || grantOrigin !== origin)) return false;
  if (level && typeof grant.level === 'string' && grant.level !== level) return false;
  return true;
}

/** 动作类会话授权 key：action:<tool>:<origin|*>，S7/UI 写入会话授权存储时使用。 */
function actionGrantKey(tool, origin) {
  const normalized = normalizeOrigin(origin);
  return `${ACTION_MODE}:${typeof tool === 'string' ? tool : ''}:${normalized || '*'}`;
}

/** 外发类会话授权 key：egress:<level>:<origin|*>，S11/S12 写入会话授权存储时使用。 */
function egressGrantKey(level, origin) {
  const normalized = normalizeOrigin(origin);
  const normalizedLevel = EGRESS_LEVEL_LIST.includes(level) ? level : EGRESS_LEVELS.L2;
  return `${EGRESS_MODE}:${normalizedLevel}:${normalized || '*'}`;
}

function buildActionConfirm(meta, options) {
  return {
    templateKey: meta.confirmTemplate || null,
    alwaysConfirm: options.alwaysConfirm === true,
    persistable: options.persistable === true,
    scopes: options.scopes.slice(),
  };
}

function actionResult(fields) {
  return {
    action: fields.action,
    reason: fields.reason,
    tool: fields.tool,
    risk: fields.risk,
    dataLevel: fields.dataLevel,
    redactions: [],
    requires: { confirm: fields.confirm || null, grantKey: fields.grantKey || null },
  };
}

function egressResult(fields) {
  return {
    action: fields.action,
    reason: fields.reason,
    level: fields.level,
    categories: fields.categories.slice(),
    redactions: fields.redactions ? fields.redactions.slice() : [],
    requires: { confirm: fields.confirm || null, grantKey: fields.grantKey || null },
  };
}

function normalizeCategories(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const list = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    list.push(name);
  }
  return list;
}

/**
 * 动作策略判定（S5/S7）。
 * @param {object} input
 * @param {string} input.tool 工具名
 * @param {object} [input.args] 工具参数（仅透传，判定不读取参数内容）
 * @param {'strict'|'standard'} [input.mode] 隐私策略模式，缺省/非法一律 standard
 * @param {'readonly'|'standard'|'agent'} [input.runtimeMode] 运行模式，缺省 standard
 * @param {boolean} [input.incognito] 是否无痕标签
 * @param {string} [input.origin] 当前站点 origin（可传完整页面 URL，按 origin 归一化）
 * @param {object|string|null} [input.siteRule] 该站点的站点规则
 * @param {object|null} [input.sessionGrant] 会话授权 { tool, origin, scope }
 * @returns {{action:string,reason:string,tool:string,risk:string|null,dataLevel:string|null,redactions:string[],requires:{confirm:object|null,grantKey:string|null}}}
 */
function resolveActionDecision(input) {
  const opts = input && typeof input === 'object' ? input : {};
  const tool = typeof opts.tool === 'string' ? opts.tool : '';
  const mode = normalizePolicyMode(opts.mode);
  const runtimeMode = normalizeRuntimeMode(opts.runtimeMode);
  const incognito = opts.incognito === true;
  const origin = normalizeOrigin(opts.origin);

  const meta = getToolMeta(tool);
  if (!meta) {
    return actionResult({
      action: DECISIONS.DENY,
      reason: POLICY_REASONS.UNKNOWN_TOOL,
      tool,
      risk: null,
      dataLevel: null,
      confirm: null,
      grantKey: null,
    });
  }

  const risk = meta.risk;
  const dataLevel = meta.dataLevel;
  const grantKey = actionGrantKey(tool, origin);
  const siteAction = readSiteActionRule(opts.siteRule, tool);

  // 1. 站点规则显式 deny：对任何工具、任何模式（含无痕/只读/严格）都生效——只禁止“放行”，不违反任何硬规则。
  if (siteAction === 'deny') {
    return actionResult({ action: DECISIONS.DENY, reason: POLICY_REASONS.SITE_RULE, tool, risk, dataLevel, confirm: null, grantKey });
  }

  // 2. 运行模式 readonly：R2/R3 直接拒绝；R0/R1 自动允许，不受严格模式影响。
  if (runtimeMode === RUNTIME_MODES.READONLY) {
    if (risk === ACTION_RISKS.R2 || risk === ACTION_RISKS.R3) {
      return actionResult({ action: DECISIONS.DENY, reason: POLICY_REASONS.RUNTIME_MODE, tool, risk, dataLevel, confirm: null, grantKey });
    }
    return actionResult({ action: DECISIONS.ALLOW, reason: POLICY_REASONS.RUNTIME_MODE, tool, risk, dataLevel, confirm: null, grantKey });
  }

  // 3. 硬规则：R3 与 fill_saved_login（alwaysConfirm）每次确认，不可被站点规则/会话授权放行，也不可持久化。
  if (meta.alwaysConfirm === true) {
    const confirm = buildActionConfirm(meta, { alwaysConfirm: true, persistable: false, scopes: [CONFIRM_SCOPES.ONCE] });
    return actionResult({ action: DECISIONS.CONFIRM, reason: POLICY_REASONS.HARD_RULE, tool, risk, dataLevel, confirm, grantKey });
  }

  // 4. R0 只读工具自动放行（显式站点 deny 已在第 1 步处理）。
  if (risk === ACTION_RISKS.R0) {
    return actionResult({ action: DECISIONS.ALLOW, reason: POLICY_REASONS.TOOL_DEFAULT, tool, risk, dataLevel, confirm: null, grantKey });
  }

  // 此处 risk 只可能是 R1 / R2，且不是 alwaysConfirm 工具。
  const memoryAllowed = !incognito && mode === POLICY_MODES.STANDARD;
  const persistable = meta.persistable === true && memoryAllowed;
  const confirmScopes = persistable
    ? [CONFIRM_SCOPES.ONCE, CONFIRM_SCOPES.SESSION_SITE, CONFIRM_SCOPES.SITE_RULE]
    : [CONFIRM_SCOPES.ONCE];

  // 5. 无痕：不应用站点/会话放行与确认记忆（站点显式 deny 仍生效），确认只允许“仅本次”。
  if (incognito) {
    if (risk === ACTION_RISKS.R1) {
      if (siteAction === 'confirm') {
        const confirm = buildActionConfirm(meta, { alwaysConfirm: false, persistable: false, scopes: [CONFIRM_SCOPES.ONCE] });
        return actionResult({ action: DECISIONS.CONFIRM, reason: POLICY_REASONS.SITE_RULE, tool, risk, dataLevel, confirm, grantKey });
      }
      if (mode === POLICY_MODES.STRICT) {
        const confirm = buildActionConfirm(meta, { alwaysConfirm: false, persistable: false, scopes: [CONFIRM_SCOPES.ONCE] });
        return actionResult({ action: DECISIONS.CONFIRM, reason: POLICY_REASONS.STRICT_MODE, tool, risk, dataLevel, confirm, grantKey });
      }
      return actionResult({ action: DECISIONS.ALLOW, reason: POLICY_REASONS.TOOL_DEFAULT, tool, risk, dataLevel, confirm: null, grantKey });
    }
    // R2 在无痕下恒为确认，站点放行与会话授权一律不生效。
    const confirm = buildActionConfirm(meta, { alwaysConfirm: false, persistable: false, scopes: [CONFIRM_SCOPES.ONCE] });
    return actionResult({ action: DECISIONS.CONFIRM, reason: POLICY_REASONS.INCOGNITO, tool, risk, dataLevel, confirm, grantKey });
  }

  // 6. 严格模式：R1 收紧为确认，R2 恒确认；站点/会话放行一律不生效（站点 deny 已在第 1 步处理）。
  if (mode === POLICY_MODES.STRICT) {
    const confirm = buildActionConfirm(meta, { alwaysConfirm: false, persistable: false, scopes: [CONFIRM_SCOPES.ONCE] });
    return actionResult({ action: DECISIONS.CONFIRM, reason: POLICY_REASONS.STRICT_MODE, tool, risk, dataLevel, confirm, grantKey });
  }

  // 7. 标准模式：站点规则 > 会话授权 > 工具默认。
  if (siteAction === 'allow') {
    return actionResult({ action: DECISIONS.ALLOW, reason: POLICY_REASONS.SITE_RULE, tool, risk, dataLevel, confirm: null, grantKey });
  }
  if (siteAction === 'confirm') {
    const confirm = buildActionConfirm(meta, { alwaysConfirm: false, persistable, scopes: confirmScopes });
    return actionResult({ action: DECISIONS.CONFIRM, reason: POLICY_REASONS.SITE_RULE, tool, risk, dataLevel, confirm, grantKey });
  }
  if (persistable && matchesSessionGrant(opts.sessionGrant, { kind: ACTION_MODE, tool, origin, requireTool: true })) {
    return actionResult({ action: DECISIONS.ALLOW, reason: POLICY_REASONS.SESSION_GRANT, tool, risk, dataLevel, confirm: null, grantKey });
  }
  if (risk === ACTION_RISKS.R1) {
    return actionResult({ action: DECISIONS.ALLOW, reason: POLICY_REASONS.TOOL_DEFAULT, tool, risk, dataLevel, confirm: null, grantKey });
  }
  // R2 默认确认
  const confirm = buildActionConfirm(meta, { alwaysConfirm: false, persistable, scopes: confirmScopes });
  return actionResult({ action: DECISIONS.CONFIRM, reason: POLICY_REASONS.TOOL_DEFAULT, tool, risk, dataLevel, confirm, grantKey });
}

/**
 * 外发策略判定（S5/S11）。
 * @param {object} input
 * @param {'L0'|'L1'|'L2'|'L3'} input.level 数据分级（缺失/非法按 L2 保守处理）
 * @param {string[]} [input.categories] 命中的 L2 敏感类别（L2_CATEGORIES 子集）
 * @param {'strict'|'standard'} [input.mode] 隐私策略模式，缺省/非法一律 standard
 * @param {'readonly'|'standard'|'agent'} [input.runtimeMode] 运行模式，缺省 standard
 * @param {boolean} [input.incognito] 是否无痕标签
 * @param {string} [input.origin] 当前站点 origin
 * @param {object|string|null} [input.siteRule] 站点规则（读取 siteRule.egress）
 * @param {object|null} [input.sessionGrant] 会话授权 { origin, scope, kind:'egress', level? }
 * @param {object} [input.switches] 数据类别开关，switches[category] === false 时拒绝该类别的 L2 外发
 * @returns {{action:string,reason:string,level:string,categories:string[],redactions:string[],requires:{confirm:object|null,grantKey:string|null}}}
 */
function resolveEgressDecision(input) {
  const opts = input && typeof input === 'object' ? input : {};
  const mode = normalizePolicyMode(opts.mode);
  const runtimeMode = normalizeRuntimeMode(opts.runtimeMode);
  const incognito = opts.incognito === true;
  const origin = normalizeOrigin(opts.origin);
  const rawLevel = typeof opts.level === 'string' ? opts.level.trim().toUpperCase() : '';
  // 未知/缺失等级按 L2 保守处理（默认最严）
  const level = EGRESS_LEVEL_LIST.includes(rawLevel) ? rawLevel : EGRESS_LEVELS.L2;
  const categories = normalizeCategories(opts.categories);
  const switches = opts.switches && typeof opts.switches === 'object' && !Array.isArray(opts.switches) ? opts.switches : {};
  const siteEgress = readSiteEgressRule(opts.siteRule);
  const grantKey = egressGrantKey(level, origin);

  // L0 公开：直发，不受任何模式影响。
  if (level === EGRESS_LEVELS.L0) {
    return egressResult({ action: DECISIONS.ALLOW, reason: POLICY_REASONS.TOOL_DEFAULT, level, categories, redactions: [], confirm: null, grantKey });
  }

  // L3 机密：硬规则，本地脱敏为占位符后放行，原文永不出站；任何模式/站点规则/类别开关均不可覆盖。
  if (level === EGRESS_LEVELS.L3) {
    return egressResult({
      action: DECISIONS.REDACT,
      reason: POLICY_REASONS.HARD_RULE,
      level,
      categories,
      redactions: L3_KINDS.slice(),
      confirm: null,
      grantKey,
    });
  }

  // L1 页面公共：默认直发；站点规则可升为确认；严格模式与无痕不改变 L1 默认（不放宽也不收紧）。
  if (level === EGRESS_LEVELS.L1) {
    if (siteEgress === 'confirm') {
      const confirm = { scopes: [CONFIRM_SCOPES.ONCE], allowRaw: true, preview: true };
      return egressResult({ action: DECISIONS.CONFIRM, reason: POLICY_REASONS.SITE_RULE, level, categories, redactions: [], confirm, grantKey });
    }
    return egressResult({ action: DECISIONS.ALLOW, reason: POLICY_REASONS.TOOL_DEFAULT, level, categories, redactions: [], confirm: null, grantKey });
  }

  // L2 敏感：先看类别开关（关闭即拒绝），再看运行模式/无痕/严格模式，最后才是站点规则与会话授权。
  const disabledCategory = categories.find(category => switches[category] === false);
  if (disabledCategory) {
    return egressResult({ action: DECISIONS.DENY, reason: POLICY_REASONS.TOOL_DEFAULT, level, categories, redactions: [], confirm: null, grantKey });
  }
  if (runtimeMode === RUNTIME_MODES.READONLY) {
    return egressResult({ action: DECISIONS.DENY, reason: POLICY_REASONS.RUNTIME_MODE, level, categories, redactions: [], confirm: null, grantKey });
  }
  if (incognito) {
    // 无痕：强制逐次确认，只能发送脱敏版本，忽略站点/会话放行。
    const confirm = { scopes: [CONFIRM_SCOPES.ONCE], allowRaw: false, preview: true };
    return egressResult({ action: DECISIONS.CONFIRM, reason: POLICY_REASONS.INCOGNITO, level, categories, redactions: [], confirm, grantKey });
  }
  if (mode === POLICY_MODES.STRICT) {
    // 严格模式：强制逐次确认，只能发送脱敏版本，忽略站点/会话放行。
    const confirm = { scopes: [CONFIRM_SCOPES.ONCE], allowRaw: false, preview: true };
    return egressResult({ action: DECISIONS.CONFIRM, reason: POLICY_REASONS.STRICT_MODE, level, categories, redactions: [], confirm, grantKey });
  }

  // 标准模式：站点规则 > 会话授权 > 默认确认。
  if (siteEgress === 'allow') {
    return egressResult({ action: DECISIONS.ALLOW, reason: POLICY_REASONS.SITE_RULE, level, categories, redactions: [], confirm: null, grantKey });
  }
  const tool = typeof opts.tool === 'string' ? opts.tool : '';
  if (matchesSessionGrant(opts.sessionGrant, { kind: EGRESS_MODE, tool, origin, level })) {
    return egressResult({ action: DECISIONS.ALLOW, reason: POLICY_REASONS.SESSION_GRANT, level, categories, redactions: [], confirm: null, grantKey });
  }
  const confirm = {
    scopes: [CONFIRM_SCOPES.ONCE, CONFIRM_SCOPES.SESSION_SITE, CONFIRM_SCOPES.SITE_RULE],
    allowRaw: true,
    preview: true,
  };
  const reason = siteEgress === 'confirm' ? POLICY_REASONS.SITE_RULE : POLICY_REASONS.TOOL_DEFAULT;
  return egressResult({ action: DECISIONS.CONFIRM, reason, level, categories, redactions: [], confirm, grantKey });
}

/**
 * A8 运行模式能力（工具集范围 / 外发上限 / 自动上下文预算 / 记忆粒度 / 采集与截图开关）。
 * 纯查表，不改变判定结果；未知/非法模式回退 standard。
 * @param {'readonly'|'standard'|'agent'} mode
 */
function resolveRuntimeModeCapabilities(mode) {
  return getRuntimeModeCaps(normalizeRuntimeMode(mode));
}

/**
 * 单一入口（S5 文档口径）：input.kind === 'egress' 走外发判定，其余走动作判定。
 */
function resolveDecision(input) {
  const opts = input && typeof input === 'object' ? input : {};
  if (opts.kind === EGRESS_MODE) return resolveEgressDecision(opts);
  return resolveActionDecision(opts);
}

module.exports = {
  // 判定函数
  resolveActionDecision,
  resolveEgressDecision,
  resolveDecision,
  // 工具元数据
  getToolMeta,
  isKnownTool,
  TOOL_META,
  TOOL_NAMES,
  READONLY_TOOL_NAMES,
  ALWAYS_CONFIRM_TOOLS,
  // 辅助函数
  normalizeOrigin,
  normalizePolicyMode,
  normalizeRuntimeMode,
  actionGrantKey,
  egressGrantKey,
  // 契约常量再导出，便于 S7/S11/S13 只 require 本模块
  DECISIONS,
  POLICY_REASONS,
  POLICY_MODES,
  POLICY_MODE_LIST,
  RUNTIME_MODES,
  RUNTIME_MODE_LIST,
  RUNTIME_MODE_CAPS,
  resolveRuntimeModeCapabilities,
  EGRESS_LEVELS,
  EGRESS_LEVEL_LIST,
  EGRESS_LEVEL_INFO,
  ACTION_RISKS,
  ACTION_RISK_LIST,
  ACTION_RISK_INFO,
  CONFIRM_SCOPES,
  L2_CATEGORIES,
  L3_KINDS,
  POLICY_PRIORITY,
  HARD_RULES,
  INCOGNITO_RESTRICTIONS,
  STRICT_MODE_OVERRIDES,
};
