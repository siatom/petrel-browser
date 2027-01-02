'use strict';

// 燕灵 Agent 权限中心（S13）：设置页经 agent:manage 读写策略配置的统一入口。
// 纯 Node 模块（不 require('electron')），流程固定为：
//   校验入参 → 读盘归一化 → 纯函数改写 → 原子落盘 → 回灌运行实例（agent.applyPolicySettings，使模式/开关/预算即时生效）。
//
// action 与返回结构：
//   policy-state            -> { policy, settings }
//   set-policy-mode         -> 透传 agent.setPolicyMode（{ state } / { error }，保持既有行为）
//   set-runtime-mode        -> 透传 agent.setRuntimeMode（A8 运行模式 readonly/standard/agent，{ runtimeMode, state } / { error }）
//   policy-set-switches     -> { settings, policy }
//   policy-set-budgets      -> { settings, policy }
//   policy-set-performance  -> { settings, policy }
//   policy-remove-site-rule -> { settings, policy, removed }
//   policy-clear-site-rules -> { settings, policy, removed }
//   policy-reset            -> { settings, policy }
// 任何非法入参或写盘失败统一返回 { error: t('agent.error.*') }，不抛未捕获异常；审计日志不受策略写操作影响。

const { L2_CATEGORIES, POLICY_MODE_LIST, RUNTIME_MODE_LIST } = require('../shared/agent-policy');
const { TOKEN_BUDGET, TOKEN_BUDGET_BOUNDS } = require('../shared/agent-budget');
const { normalizeOrigin } = require('./agent-policy');
const {
  DEGRADE_BOUNDS,
  defaultPolicySettings,
  normalizePolicySettings,
  loadPolicySettings,
  savePolicySettings,
  resetPolicySettings,
  removeSiteRule,
} = require('./agent-policy-store');
const { t } = require('./i18n');

const POLICY_ACTIONS = Object.freeze([
  'policy-state',
  'set-policy-mode',
  'set-runtime-mode',
  'policy-set-switches',
  'policy-set-budgets',
  'policy-set-performance',
  'policy-remove-site-rule',
  'policy-clear-site-rules',
  'policy-reset',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function isPolicyAction(action) {
  return typeof action === 'string' && POLICY_ACTIONS.includes(action);
}

function invalidAction() {
  return { error: t('agent.error.invalidAction') };
}

/** 读取落盘策略（文件缺失/损坏由 loadPolicySettings 回退 standard 默认，不抛错）。 */
function readSettings(policyFile) {
  if (!policyFile) return defaultPolicySettings();
  return loadPolicySettings(policyFile).settings;
}

/**
 * 纯函数：合并 L2 数据类别开关补丁（未知类别忽略；已知类别值必须是布尔；至少命中一个已知类别）。
 * switches[category] === false 表示拒绝该类别 L2 外发（由 resolveEgressDecision 消费）。
 */
function mergeSwitches(settings, patch) {
  if (!isPlainObject(patch)) return invalidAction();
  const base = normalizePolicySettings(settings);
  const switches = { ...base.switches };
  let touched = 0;
  for (const key of Object.keys(patch)) {
    if (!L2_CATEGORIES.includes(key)) continue;
    if (typeof patch[key] !== 'boolean') return invalidAction();
    switches[key] = patch[key];
    touched += 1;
  }
  if (!touched) return invalidAction();
  return { settings: { ...base, switches } };
}

/** 纯函数：写入任务输入 token 上限（taskMaxInputTokens 必须在契约范围内且为整数）。 */
function mergeBudgets(settings, patch) {
  if (!isPlainObject(patch) || !hasOwn(patch, 'taskMaxInputTokens')) return invalidAction();
  const bounds = TOKEN_BUDGET_BOUNDS.maxTaskInputTokens;
  const raw = patch.taskMaxInputTokens;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < bounds.min || raw > bounds.max) {
    return { error: t('agent.error.invalidTokenBudget', { min: bounds.min, max: bounds.max }) };
  }
  const base = normalizePolicySettings(settings);
  return { settings: { ...base, budgets: { ...base.budgets, taskMaxInputTokens: raw } } };
}

/** 纯函数：写入性能开关（performanceFirst / autoCollection 布尔）与自动降级阈值（degrade 整数范围校验）。 */
function mergePerformance(settings, patch) {
  if (!isPlainObject(patch)) return invalidAction();
  const base = normalizePolicySettings(settings);
  const performance = { ...base.performance };
  const degrade = { ...base.degrade };
  let touched = 0;
  for (const key of ['performanceFirst', 'autoCollection']) {
    if (!hasOwn(patch, key)) continue;
    if (typeof patch[key] !== 'boolean') return invalidAction();
    performance[key] = patch[key];
    touched += 1;
  }
  if (hasOwn(patch, 'degrade')) {
    if (!isPlainObject(patch.degrade)) return invalidAction();
    let degradeTouched = 0;
    for (const key of Object.keys(DEGRADE_BOUNDS)) {
      if (!hasOwn(patch.degrade, key)) continue;
      const bounds = DEGRADE_BOUNDS[key];
      const raw = patch.degrade[key];
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < bounds.min || raw > bounds.max) {
        const delay = DEGRADE_BOUNDS.eventLoopDelaySustainedMs;
        const samples = DEGRADE_BOUNDS.sustainedSamples;
        return {
          error: t('agent.error.invalidDegradeThreshold', {
            minMs: delay.min, maxMs: delay.max, minSamples: samples.min, maxSamples: samples.max,
          }),
        };
      }
      degrade[key] = raw;
      degradeTouched += 1;
    }
    if (!degradeTouched) return invalidAction();
    touched += 1;
  }
  if (!touched) return invalidAction();
  return { settings: { ...base, performance, degrade } };
}

/** 纯函数：清空全部站点规则（保留模式/开关/预算/性能配置）。 */
function clearSiteRules(settings) {
  const base = normalizePolicySettings(settings);
  return { ...base, siteRules: {} };
}

/** 解析站点 origin 入参（字符串或 { origin }），仅接受合法 http/https origin。 */
function parseOrigin(value) {
  const raw = typeof value === 'string' ? value : (isPlainObject(value) ? value.origin : null);
  return normalizeOrigin(raw);
}

/** 把已落盘的完整策略回灌运行实例（agent.applyPolicySettings 会同步 taskBudget 并记一条审计）。 */
function applyToAgent(agent, settings, meta) {
  let applyError = '';
  if (agent && typeof agent.applyPolicySettings === 'function') {
    try {
      const result = agent.applyPolicySettings(settings, meta);
      if (result && typeof result === 'object' && result.error) applyError = String(result.error);
    } catch {
      applyError = t('agent.error.saveSettingsFailed');
    }
  }
  const policy = agent && typeof agent.getPolicyState === 'function' ? agent.getPolicyState() : null;
  return applyError ? { error: applyError } : { policy };
}

function persistAndApply(agent, policyFile, next, meta) {
  let saved;
  try {
    saved = policyFile ? savePolicySettings(policyFile, next) : normalizePolicySettings(next);
  } catch {
    return { error: t('agent.error.saveSettingsFailed') };
  }
  const applied = applyToAgent(agent, saved, meta);
  if (applied.error) return { error: applied.error, settings: saved };
  return { settings: saved, policy: applied.policy };
}

/**
 * 权限中心动作入口（供 agent:manage 委托，也可脱离 Electron 直接单测）。
 * @param {object|null} agent createAgent 返回的运行实例（至少提供 getPolicyState / applyPolicySettings / setPolicyMode）
 * @param {string} action 动作名（见 POLICY_ACTIONS）
 * @param {unknown} value 入参
 * @param {{ policyFile?: string }} [options] 策略文件路径（空串表示仅内存）
 */
function handleAgentPolicyAction(agent, action, value, options) {
  const policyFile = options && typeof options.policyFile === 'string' ? options.policyFile : '';

  if (action === 'policy-state') {
    return {
      policy: agent && typeof agent.getPolicyState === 'function' ? agent.getPolicyState() : null,
      settings: readSettings(policyFile),
      contract: {
        categories: L2_CATEGORIES.slice(),
        modes: POLICY_MODE_LIST.slice(),
        runtimeModes: RUNTIME_MODE_LIST.slice(),
        tokenBounds: TOKEN_BUDGET_BOUNDS.maxTaskInputTokens,
        defaultTaskMaxInputTokens: TOKEN_BUDGET.task.defaultMaxInputTokens,
        degradeBounds: DEGRADE_BOUNDS,
        defaultDegrade: defaultPolicySettings().degrade,
      },
    };
  }
  if (action === 'set-policy-mode') {
    if (!agent || typeof agent.setPolicyMode !== 'function') return invalidAction();
    const mode = isPlainObject(value) ? value.mode : value;
    return agent.setPolicyMode(mode);
  }
  if (action === 'set-runtime-mode') {
    // A8 运行模式：只接受 readonly / standard / agent（大小写与空白归一），非法值明确报错且不改动任何状态。
    // 运行模式持久化在 agent-settings.json（由 agent.setRuntimeMode 负责），不改写策略文件。
    const raw = isPlainObject(value) ? value.mode : value;
    const mode = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!RUNTIME_MODE_LIST.includes(mode)) return { error: t('agent.error.invalidRuntimeMode', { modes: RUNTIME_MODE_LIST.join(' / ') }) };
    if (!agent || typeof agent.setRuntimeMode !== 'function') return invalidAction();
    try {
      const result = agent.setRuntimeMode(mode);
      if (result && typeof result === 'object') return result;
      return { runtimeMode: mode };
    } catch {
      // 持久化失败等异常统一回退为保存失败，避免把未捕获异常抛给 IPC 调用方。
      return { error: t('agent.error.saveSettingsFailed') };
    }
  }

  const current = readSettings(policyFile);

  if (action === 'policy-set-switches') {
    if (!isPlainObject(value)) return invalidAction();
    const patch = hasOwn(value, 'switches') ? value.switches : value;
    const merged = mergeSwitches(current, patch);
    if (merged.error) return merged;
    const disabled = L2_CATEGORIES.filter(category => merged.settings.switches[category] === false).length;
    return persistAndApply(agent, policyFile, merged.settings, {
      action,
      summary: t('agent.security.audit.switches', { disabled }),
    });
  }

  if (action === 'policy-set-budgets') {
    if (!isPlainObject(value)) return invalidAction();
    const patch = hasOwn(value, 'budgets') ? value.budgets : value;
    const merged = mergeBudgets(current, patch);
    if (merged.error) return merged;
    return persistAndApply(agent, policyFile, merged.settings, {
      action,
      summary: t('agent.security.audit.budgets', { max: merged.settings.budgets.taskMaxInputTokens }),
    });
  }

  if (action === 'policy-set-performance') {
    if (!isPlainObject(value)) return invalidAction();
    const merged = mergePerformance(current, value);
    if (merged.error) return merged;
    return persistAndApply(agent, policyFile, merged.settings, {
      action,
      summary: t('agent.security.audit.performance'),
    });
  }

  if (action === 'policy-remove-site-rule') {
    const origin = parseOrigin(value);
    if (!origin) return { error: t('agent.error.invalidPolicyOrigin') };
    const existed = Object.keys(current.siteRules).some(key => normalizeOrigin(key) === origin);
    const next = removeSiteRule(current, origin);
    const result = persistAndApply(agent, policyFile, next, {
      action,
      summary: t('agent.security.audit.removeSiteRule', { origin }),
    });
    return result.error ? result : { ...result, removed: existed };
  }

  if (action === 'policy-clear-site-rules') {
    const removed = Object.keys(current.siteRules).length;
    const next = clearSiteRules(current);
    const result = persistAndApply(agent, policyFile, next, {
      action,
      summary: t('agent.security.audit.clearSiteRules', { count: removed }),
    });
    return result.error ? result : { ...result, removed };
  }

  if (action === 'policy-reset') {
    let saved;
    try {
      saved = policyFile ? resetPolicySettings(policyFile) : defaultPolicySettings();
    } catch {
      return { error: t('agent.error.saveSettingsFailed') };
    }
    const applied = applyToAgent(agent, saved, { action, summary: t('agent.security.audit.reset') });
    if (applied.error) return { error: applied.error, settings: saved };
    return { settings: saved, policy: applied.policy };
  }

  return invalidAction();
}

module.exports = {
  POLICY_ACTIONS,
  isPolicyAction,
  handleAgentPolicyAction,
  mergeSwitches,
  mergeBudgets,
  mergePerformance,
  clearSiteRules,
};
