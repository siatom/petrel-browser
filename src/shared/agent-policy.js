'use strict';

// 海燕 Agent 权限与数据分级契约（S2 冻结口径，变更须同步 docs/agent-adr.md）。
// 纯常量与纯数据，供主进程与单测直接 require；渲染进程通过 snapshot/i18n 获取展示文案，不直接引用本文件。

/** 统一决策结果 */
const DECISIONS = Object.freeze({
  ALLOW: 'allow',
  REDACT: 'redact',
  CONFIRM: 'confirm',
  DENY: 'deny',
});

/** 外发数据分级（2.1） */
const EGRESS_LEVELS = Object.freeze({ L0: 'L0', L1: 'L1', L2: 'L2', L3: 'L3' });
const EGRESS_LEVEL_LIST = Object.freeze(['L0', 'L1', 'L2', 'L3']);
const EGRESS_LEVEL_INFO = Object.freeze({
  L0: Object.freeze({
    id: 'L0', name: 'public', order: 0,
    defaultDecision: 'allow', strictDecision: 'allow', siteRuleOverridable: false,
    labelKey: 'agent.policy.egress.L0',
    description: '系统提示、工具 schema、用户提问、模型自身输出',
  }),
  L1: Object.freeze({
    id: 'L1', name: 'page-public', order: 1,
    defaultDecision: 'allow', strictDecision: 'allow', siteRuleOverridable: true,
    labelKey: 'agent.policy.egress.L1',
    description: '当前页标题、去敏感参数的 URL、正文文本',
  }),
  L2: Object.freeze({
    id: 'L2', name: 'sensitive', order: 2,
    defaultDecision: 'confirm', strictDecision: 'confirm', siteRuleOverridable: true,
    labelKey: 'agent.policy.egress.L2',
    description: '表单值、网络请求/响应、书签/历史/技能、其他标签页内容、截图、已保存账号用户名、剪贴板',
  }),
  L3: Object.freeze({
    id: 'L3', name: 'secret', order: 3,
    defaultDecision: 'redact', strictDecision: 'redact', siteRuleOverridable: false,
    labelKey: 'agent.policy.egress.L3',
    description: '密码明文、Cookie 值、Authorization/Token/API Key、私钥、证件号、银行卡号、其他站点数据',
  }),
});

/** L2 敏感数据类别（用于外发确认预览计数与站点规则粒度） */
const L2_CATEGORIES = Object.freeze([
  'formValues',
  'network',
  'bookmarksHistorySkills',
  'otherTabs',
  'screenshot',
  'savedUsernames',
  'clipboard',
  'console',
  'storage',
  'downloads',
]);

/** L3 机密数据类别（只做本地脱敏占位符，原文永不出站） */
const L3_KINDS = Object.freeze([
  'password',
  'cookie',
  'authorization',
  'token',
  'apikey',
  'privateKey',
  'idNumber',
  'bankCard',
  'otherSiteData',
]);

/** 动作风险分级（2.2） */
const ACTION_RISKS = Object.freeze({ R0: 'R0', R1: 'R1', R2: 'R2', R3: 'R3' });
const ACTION_RISK_LIST = Object.freeze(['R0', 'R1', 'R2', 'R3']);
const ACTION_RISK_INFO = Object.freeze({
  R0: Object.freeze({
    id: 'R0', name: 'read', order: 0,
    defaultDecision: 'allow', strictDecision: 'allow',
    persistableAllow: false, alwaysConfirm: false,
    labelKey: 'agent.policy.risk.R0',
    description: '只读本地/页面状态',
  }),
  R1: Object.freeze({
    id: 'R1', name: 'reversible-local', order: 1,
    defaultDecision: 'allow', strictDecision: 'confirm',
    persistableAllow: true, alwaysConfirm: false,
    labelKey: 'agent.policy.risk.R1',
    description: '可逆本地变更',
  }),
  R2: Object.freeze({
    id: 'R2', name: 'external-or-user-data', order: 2,
    defaultDecision: 'confirm', strictDecision: 'confirm',
    persistableAllow: true, alwaysConfirm: false,
    labelKey: 'agent.policy.risk.R2',
    description: '影响外部网站或用户数据',
  }),
  R3: Object.freeze({
    id: 'R3', name: 'irreversible-or-code', order: 3,
    defaultDecision: 'confirm', strictDecision: 'confirm',
    persistableAllow: false, alwaysConfirm: true,
    labelKey: 'agent.policy.risk.R3',
    description: '不可逆 / 执行代码 / 破坏性',
  }),
});

/** 策略模式（隐私严格程度，S6/A8）与运行模式（能力范围，A8） */
const POLICY_MODES = Object.freeze({ STRICT: 'strict', STANDARD: 'standard' });
const POLICY_MODE_LIST = Object.freeze(['strict', 'standard']);
const RUNTIME_MODES = Object.freeze({ READONLY: 'readonly', STANDARD: 'standard', AGENT: 'agent' });
const RUNTIME_MODE_LIST = Object.freeze(['readonly', 'standard', 'agent']);

/**
 * 运行模式能力矩阵（A8，2.2）：三种会话模式在「能力 / 成本 / 安全」上的显式差异。
 * - readonly（只读）：仅 R0/R1 与 L0/L1；L2 外发与 R2/R3 动作直接拒绝；工具集仅只读工具；
 *   自动上下文预算收紧到 600 token；关闭常驻采集、截图与视觉预取。
 * - standard（标准）：默认策略与预算（自动上下文 1200 token）；全部工具；R2 按策略确认。
 * - agent（代理）：与 standard 同等预算上限，但放宽 L1/L2 确认记忆粒度（允许会话级与站点级记忆），
 *   常驻采集可按需开启；仍守全部硬规则（L3 恒脱敏、R3 每次确认、无痕收紧、预算硬上限）。
 * 注意：能力矩阵只描述上限，不放宽任何硬规则；实际判定仍由 resolveActionDecision/resolveEgressDecision 给出。
 */
const RUNTIME_MODE_CAPS = Object.freeze({
  readonly: Object.freeze({
    id: 'readonly',
    toolScope: 'readonly',
    egressMaxLevel: 'L1',
    autoContextTokens: 600,
    memoryGranularity: 'none',
    confirmMemory: false,
    collect: 'off',
    screenshot: false,
    screenshotPrefetch: false,
    labelKey: 'agent.policy.mode.readonly',
    description: '仅读取与可逆本地操作；敏感外发与写操作一律拒绝',
  }),
  standard: Object.freeze({
    id: 'standard',
    toolScope: 'all',
    egressMaxLevel: 'L2',
    autoContextTokens: 1200,
    memoryGranularity: 'session',
    confirmMemory: true,
    collect: 'on-demand',
    screenshot: true,
    screenshotPrefetch: false,
    labelKey: 'agent.policy.mode.standard',
    description: '默认策略与预算；外部影响操作与敏感外发需确认',
  }),
  agent: Object.freeze({
    id: 'agent',
    toolScope: 'all',
    egressMaxLevel: 'L2',
    autoContextTokens: 1200,
    memoryGranularity: 'site',
    confirmMemory: true,
    collect: 'on-demand',
    screenshot: true,
    screenshotPrefetch: false,
    labelKey: 'agent.policy.mode.agent',
    description: '放宽确认记忆粒度（会话/站点级），仍守硬规则与预算上限',
  }),
});

/** 取运行模式能力（未知/非法回退 standard，默认最稳妥）。 */
function getRuntimeModeCaps(mode) {
  const key = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  return RUNTIME_MODE_CAPS[key] || RUNTIME_MODE_CAPS.standard;
}

/** 策略优先级（2.3，由高到低） */
const POLICY_PRIORITY = Object.freeze(['hard', 'incognito', 'strictMode', 'siteRule', 'sessionGrant', 'toolDefault']);

/** 判定原因码 */
const POLICY_REASONS = Object.freeze({
  HARD_RULE: 'hard-rule',
  INCOGNITO: 'incognito',
  STRICT_MODE: 'strict-mode',
  RUNTIME_MODE: 'runtime-mode',
  SITE_RULE: 'site-rule',
  SESSION_GRANT: 'session-grant',
  TOOL_DEFAULT: 'tool-default',
  UNKNOWN_TOOL: 'unknown-tool',
});

/** 确认记忆粒度（2.3） */
const CONFIRM_SCOPES = Object.freeze({
  ONCE: 'once',
  SESSION_SITE: 'session-site',
  SITE_RULE: 'site-rule',
});

/** 不可覆盖的硬规则（2.4） */
const HARD_RULES = Object.freeze({
  L3_NEVER_EGRESS: 'l3-never-egress',
  R3_ALWAYS_CONFIRM: 'r3-always-confirm',
  POLICY_NO_PAGE_TEXT: 'policy-no-page-text',
  AUDIT_NO_SECRET: 'audit-no-secret',
  BUDGET_HARD_CAP: 'budget-hard-cap',
  IDLE_ZERO_OVERHEAD: 'idle-zero-overhead',
});

/**
 * 无痕/严格模式的收紧规则：
 * - 无痕：禁止 L2 确认记忆与持久站点规则；L2 每次确认且只能发送脱敏版本；L2 数据不写审计/会话/技能持久化。
 * - 严格：R1 动作由自动收紧为确认；L2 外发无会话/站点级放行，只能逐次确认（脱敏版本）。
 */
const INCOGNITO_RESTRICTIONS = Object.freeze({
  allowL2ConfirmMemory: false,
  allowPersistentSiteRules: false,
  allowL2RawSend: false,
  allowSessionGrant: false,
});
const STRICT_MODE_OVERRIDES = Object.freeze({
  action: Object.freeze({ R1: 'confirm' }),
  egress: Object.freeze({ L2: 'confirm' }),
});

/** 脱敏占位符约定：<已脱敏:类别#序号> */
const REDACT_PLACEHOLDER = Object.freeze({
  PREFIX: '<已脱敏:',
  SUFFIX: '>',
  SEPARATOR: '#',
  LEGACY_MARKER: '[已脱敏]',
});

const PLACEHOLDER_PATTERN = /<已脱敏:([\w-]+)#(\d+)>/;

/** 生成占位符，例如 formatPlaceholder('password', 1) -> '<已脱敏:password#1>' */
function formatPlaceholder(kind, index) {
  return REDACT_PLACEHOLDER.PREFIX + String(kind || 'secret') + REDACT_PLACEHOLDER.SEPARATOR + String(index) + REDACT_PLACEHOLDER.SUFFIX;
}

/** 比较两个分级，返回较高者（L0 < L1 < L2 < L3） */
function maxEgressLevel(a, b) {
  const order = { L0: 0, L1: 1, L2: 2, L3: 3 };
  const left = order[a] ?? 0;
  const right = order[b] ?? 0;
  return left >= right ? (a || 'L0') : (b || 'L0');
}

/** 比较两个风险等级，返回较高者（R0 < R1 < R2 < R3） */
function maxRiskLevel(a, b) {
  const order = { R0: 0, R1: 1, R2: 2, R3: 3 };
  const left = order[a] ?? 0;
  const right = order[b] ?? 0;
  return left >= right ? (a || 'R0') : (b || 'R0');
}

module.exports = {
  DECISIONS,
  EGRESS_LEVELS,
  EGRESS_LEVEL_LIST,
  EGRESS_LEVEL_INFO,
  L2_CATEGORIES,
  L3_KINDS,
  ACTION_RISKS,
  ACTION_RISK_LIST,
  ACTION_RISK_INFO,
  POLICY_MODES,
  POLICY_MODE_LIST,
  RUNTIME_MODES,
  RUNTIME_MODE_LIST,
  RUNTIME_MODE_CAPS,
  getRuntimeModeCaps,
  POLICY_PRIORITY,
  POLICY_REASONS,
  CONFIRM_SCOPES,
  HARD_RULES,
  INCOGNITO_RESTRICTIONS,
  STRICT_MODE_OVERRIDES,
  REDACT_PLACEHOLDER,
  PLACEHOLDER_PATTERN,
  formatPlaceholder,
  maxEgressLevel,
  maxRiskLevel,
};
