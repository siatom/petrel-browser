'use strict';

// S13 权限中心（设置页后端）测试：src/main/agent-policy-actions.js、agent-policy-store 的 degrade 归一化、
// 以及 createAgent.applyPolicySettings 对运行实例的回灌（预算/模式/站点规则即时生效 + system 审计）。
// 纯 Node，不依赖 Electron。运行：node tests/agent-security-settings.test.cjs

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAgent } = require('../src/main/agent');
const { t } = require('../src/main/i18n');
const { resolveEgressDecision, DECISIONS, L2_CATEGORIES, POLICY_MODE_LIST } = require('../src/main/agent-policy');
const { TOKEN_BUDGET, TOKEN_BUDGET_BOUNDS } = require('../src/shared/agent-budget');
const { PERF_BUDGET } = require('../src/shared/agent-perf-budget');
const {
  DEGRADE_BOUNDS,
  defaultPolicySettings,
  loadPolicySettings,
  normalizePolicySettings,
  savePolicySettings,
} = require('../src/main/agent-policy-store');
const {
  POLICY_ACTIONS,
  isPolicyAction,
  handleAgentPolicyAction,
  mergeSwitches,
  mergeBudgets,
  mergePerformance,
  clearSiteRules,
} = require('../src/main/agent-policy-actions');

const ORIGIN = 'https://example.com';
const OTHER_ORIGIN = 'https://docs.example.org';
const MIN_BUDGET = TOKEN_BUDGET_BOUNDS.maxTaskInputTokens.min;
const MAX_BUDGET = TOKEN_BUDGET_BOUNDS.maxTaskInputTokens.max;
const DEFAULT_BUDGET = TOKEN_BUDGET.task.defaultMaxInputTokens;

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-agent-security-'));
  tempDirs.push(dir);
  return dir;
}

function tempPolicyFile() {
  return path.join(makeTempDir(), 'agent-policy.json');
}

function writePolicy(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2), 'utf8');
}

function readPolicy(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sampleSettings(overrides = {}) {
  const base = defaultPolicySettings();
  return {
    ...base,
    mode: 'standard',
    siteRules: {
      [ORIGIN]: { action: 'allow', tools: { open_tab: 'allow' }, egress: 'allow' },
      [OTHER_ORIGIN]: { action: null, tools: {}, egress: 'confirm' },
    },
    ...overrides,
  };
}

// 轻量桩实例：记录回灌内容，不落盘、不启动运行循环。
function createStubAgent(mode = 'strict') {
  const calls = { apply: [], mode: [] };
  let policy = { mode, runtimeMode: 'standard', siteRules: 0, warning: '' };
  return {
    calls,
    getPolicyState() {
      return { ...policy };
    },
    applyPolicySettings(next, meta) {
      calls.apply.push({ next: JSON.parse(JSON.stringify(next)), meta });
      policy = { ...policy, mode: next.mode, siteRules: Object.keys(next.siteRules ?? {}).length };
      return {};
    },
    setPolicyMode(next) {
      calls.mode.push(next);
      if (!POLICY_MODE_LIST.includes(next)) return { error: t('agent.error.invalidPolicyMode') };
      policy = { ...policy, mode: next };
      return { state: { policy: { ...policy } } };
    },
  };
}

function createFakeBrowser() {
  const page = { isDestroyed: () => false, executeJavaScript: async () => ({ ok: true }) };
  const state = { controls: [] };
  const browser = {
    page: () => page,
    pageInfo: () => ({ url: ORIGIN + '/page', title: 'Example', loading: false, incognito: false }),
    snapshot: () => ({ ok: true }),
    control: async (name, args) => {
      state.controls.push({ name, args });
      return { ok: true, tool: name, args };
    },
  };
  return { browser, state };
}

// 真实 createAgent 实例（临时 policyFile，fake browser / 不会真正被调用的 AI service）。
async function createAgentHarness(options = {}) {
  const dir = makeTempDir();
  const policyFile = path.join(dir, 'agent-policy.json');
  if (options.settings) writePolicy(policyFile, options.settings);
  const fake = createFakeBrowser();
  const service = {
    read: () => ({ providers: [{ id: 'p1', name: 'Fake', enabled: true, models: ['m1'] }], translation: null }),
    chat: async () => {
      throw new Error('unexpected model call');
    },
  };
  const agent = createAgent({
    getAI: () => service,
    browser: fake.browser,
    policyFile,
    runtimeMode: 'standard',
    onChange: () => {},
    onDelta: () => {},
    onConfirm: () => true,
  });
  await agent.whenReady();
  return { agent, policyFile, dir, browser: fake.browser };
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('PASS', name);
  } catch (error) {
    results.push({ name, ok: false });
    console.error('FAIL', name, '\n ', error?.stack || error);
  }
}

async function main() {
  // ① action 路由：9 个策略 action 全部识别（含 A8 set-runtime-mode），其余不误判。
  await test('isPolicyAction 识别全部策略 action 且不误判审计/状态 action', async () => {
    assert.deepEqual(POLICY_ACTIONS.slice().sort(), [
      'policy-clear-site-rules',
      'policy-remove-site-rule',
      'policy-reset',
      'policy-set-budgets',
      'policy-set-performance',
      'policy-set-switches',
      'policy-state',
      'set-policy-mode',
      'set-runtime-mode',
    ]);
    for (const action of POLICY_ACTIONS) assert.equal(isPolicyAction(action), true, action);
    for (const action of ['state', 'send', 'audit-query', 'audit-export', 'audit-clear', 'audit-stats', 'policy-unknown', '', null, undefined, 1]) {
      assert.equal(isPolicyAction(action), false, String(action));
    }
  });

  // ② policy-state：兼容既有 { policy } 并追加 settings / contract。
  await test('policy-state 返回 policy + settings + contract（保留既有 policy 字段）', async () => {
    const policyFile = tempPolicyFile();
    writePolicy(policyFile, sampleSettings({ siteRules: {} }));
    const agent = createStubAgent('standard');
    const result = handleAgentPolicyAction(agent, 'policy-state', undefined, { policyFile });
    assert.equal(result.error, undefined);
    assert.equal(result.policy.mode, 'standard');
    assert.equal(result.settings.mode, 'standard');
    assert.equal(result.settings.updatedAt, 0);
    assert.deepEqual(result.contract.categories, L2_CATEGORIES.slice());
    assert.deepEqual(result.contract.modes, POLICY_MODE_LIST.slice());
    assert.deepEqual(result.contract.tokenBounds, TOKEN_BUDGET_BOUNDS.maxTaskInputTokens);
    assert.equal(result.contract.defaultTaskMaxInputTokens, DEFAULT_BUDGET);
    assert.deepEqual(result.contract.degradeBounds, DEGRADE_BOUNDS);
    assert.deepEqual(result.contract.defaultDegrade, PERF_BUDGET.degrade);
    assert.equal(result.settings.budgets.taskMaxInputTokens, DEFAULT_BUDGET);
    assert.equal(result.settings.degrade.eventLoopDelaySustainedMs, PERF_BUDGET.degrade.eventLoopDelaySustainedMs);
    assert.equal(result.settings.degrade.sustainedSamples, PERF_BUDGET.degrade.sustainedSamples);
  });

  // ③ set-policy-mode：保持既有透传行为（成功返回 state，非法模式返回既有错误）。
  await test('set-policy-mode 透传 agent.setPolicyMode，保持既有返回结构', async () => {
    const agent = createStubAgent('strict');
    const ok = handleAgentPolicyAction(agent, 'set-policy-mode', { mode: 'standard' }, { policyFile: '' });
    assert.deepEqual(agent.calls.mode, ['standard']);
    assert.equal(ok.error, undefined);
    assert.equal(ok.state.policy.mode, 'standard');

    const bad = handleAgentPolicyAction(agent, 'set-policy-mode', 'turbo', { policyFile: '' });
    assert.equal(bad.error, t('agent.error.invalidPolicyMode'));
    assert.deepEqual(agent.calls.mode, ['standard', 'turbo']);
  });

  // ④ 类别开关：真实生效语义为 switches[category] === false → L2 外发拒绝。
  await test('policy-set-switches 合并、落盘、回灌并驱动 L2 外发拒绝', async () => {
    const policyFile = tempPolicyFile();
    writePolicy(policyFile, sampleSettings({ siteRules: {} }));
    const agent = createStubAgent('standard');
    const result = handleAgentPolicyAction(agent, 'policy-set-switches', { switches: { formValues: false } }, { policyFile });
    assert.equal(result.error, undefined);
    assert.equal(result.settings.switches.formValues, false);
    assert.equal(result.settings.switches.clipboard, true);
    assert.equal(result.policy.mode, 'standard');

    const disk = readPolicy(policyFile);
    assert.equal(disk.switches.formValues, false);
    assert.ok(disk.updatedAt > 0);
    assert.equal(agent.calls.apply.length, 1);
    assert.equal(agent.calls.apply[0].next.switches.formValues, false);
    assert.equal(agent.calls.apply[0].meta.action, 'policy-set-switches');
    assert.equal(agent.calls.apply[0].meta.summary, t('agent.security.audit.switches', { disabled: 1 }));

    // 回灌后的 switches 直接参与外发判定：关闭 formValues 后即使标准模式 + 站点放行也必须拒绝。
    const decision = resolveEgressDecision({
      level: 'L2',
      categories: ['formValues'],
      mode: 'standard',
      runtimeMode: 'standard',
      origin: ORIGIN,
      siteRule: { action: null, tools: {}, egress: 'allow' },
      switches: agent.calls.apply[0].next.switches,
    });
    assert.equal(decision.action, DECISIONS.DENY);
    // 未关闭的类别仍按标准模式 + 站点放行处理（允许）。
    const allowed = resolveEgressDecision({
      level: 'L2',
      categories: ['clipboard'],
      mode: 'standard',
      runtimeMode: 'standard',
      origin: ORIGIN,
      siteRule: { action: null, tools: {}, egress: 'allow' },
      switches: agent.calls.apply[0].next.switches,
    });
    assert.equal(allowed.action, DECISIONS.ALLOW);
    // 直接传平铺 patch 形式（不带 switches 外层）同样接受。
    const flat = handleAgentPolicyAction(agent, 'policy-set-switches', { formValues: true }, { policyFile });
    assert.equal(flat.error, undefined);
    assert.equal(flat.settings.switches.formValues, true);
    assert.equal(readPolicy(policyFile).switches.formValues, true);
  });

  await test('policy-set-switches 拒绝非布尔、全未知类别与非法入参', async () => {
    const policyFile = tempPolicyFile();
    writePolicy(policyFile, sampleSettings({ siteRules: {} }));
    const agent = createStubAgent('standard');
    const invalid = t('agent.error.invalidAction');
    assert.deepEqual(handleAgentPolicyAction(agent, 'policy-set-switches', { switches: { formValues: 'no' } }, { policyFile }), { error: invalid });
    assert.deepEqual(handleAgentPolicyAction(agent, 'policy-set-switches', { switches: { notACategory: false } }, { policyFile }), { error: invalid });
    assert.deepEqual(handleAgentPolicyAction(agent, 'policy-set-switches', { switches: {} }, { policyFile }), { error: invalid });
    assert.deepEqual(handleAgentPolicyAction(agent, 'policy-set-switches', null, { policyFile }), { error: invalid });
    assert.deepEqual(handleAgentPolicyAction(agent, 'policy-set-switches', [], { policyFile }), { error: invalid });
    assert.equal(agent.calls.apply.length, 0, '非法入参不得回灌运行实例');
    assert.equal(readPolicy(policyFile).updatedAt, 0, '非法入参不得写盘');
    // 混合未知类别时只应用已知类别。
    const mixed = handleAgentPolicyAction(agent, 'policy-set-switches', { switches: { notACategory: false, clipboard: false } }, { policyFile });
    assert.equal(mixed.error, undefined);
    assert.equal(mixed.settings.switches.clipboard, false);
    assert.equal('notACategory' in mixed.settings.switches, false);
    assert.equal(mergeSwitches(sampleSettings(), { storage: false }).settings.switches.storage, false);
    assert.deepEqual(mergeSwitches(sampleSettings(), { switches: { storage: false } }), { error: invalid });
  });

  // ⑤ token 预算：范围校验 + 落盘 + 回灌。
  await test('policy-set-budgets 校验整数范围并落盘回灌', async () => {
    const policyFile = tempPolicyFile();
    writePolicy(policyFile, sampleSettings({ siteRules: {} }));
    const agent = createStubAgent('standard');
    const expectedError = t('agent.error.invalidTokenBudget', { min: MIN_BUDGET, max: MAX_BUDGET });

    for (const bad of [MIN_BUDGET - 1, MAX_BUDGET + 1, 12345.5, '200000', null, undefined, NaN]) {
      const result = handleAgentPolicyAction(agent, 'policy-set-budgets', { taskMaxInputTokens: bad }, { policyFile });
      assert.deepEqual(result, { error: expectedError }, '非法预算应报错：' + String(bad));
    }
    assert.deepEqual(handleAgentPolicyAction(agent, 'policy-set-budgets', {}, { policyFile }), { error: t('agent.error.invalidAction') });
    assert.deepEqual(handleAgentPolicyAction(agent, 'policy-set-budgets', { budgets: {} }, { policyFile }), { error: t('agent.error.invalidAction') });
    assert.equal(agent.calls.apply.length, 0);

    const minOk = handleAgentPolicyAction(agent, 'policy-set-budgets', { taskMaxInputTokens: MIN_BUDGET }, { policyFile });
    assert.equal(minOk.error, undefined);
    assert.equal(minOk.settings.budgets.taskMaxInputTokens, MIN_BUDGET);
    const maxOk = handleAgentPolicyAction(agent, 'policy-set-budgets', { budgets: { taskMaxInputTokens: MAX_BUDGET } }, { policyFile });
    assert.equal(maxOk.error, undefined);
    assert.equal(maxOk.settings.budgets.taskMaxInputTokens, MAX_BUDGET);
    assert.equal(readPolicy(policyFile).budgets.taskMaxInputTokens, MAX_BUDGET);
    assert.equal(agent.calls.apply.length, 2);
    assert.equal(agent.calls.apply[1].meta.summary, t('agent.security.audit.budgets', { max: MAX_BUDGET }));
    assert.equal(mergeBudgets(sampleSettings(), { taskMaxInputTokens: '1' }).error, expectedError);
  });

  // ⑥ 性能开关与自动降级阈值。
  await test('policy-set-performance 写入性能开关与 degrade 阈值并校验范围', async () => {
    const policyFile = tempPolicyFile();
    writePolicy(policyFile, sampleSettings({ siteRules: {} }));
    const agent = createStubAgent('standard');

    const toggles = handleAgentPolicyAction(agent, 'policy-set-performance', { performanceFirst: true, autoCollection: true }, { policyFile });
    assert.equal(toggles.error, undefined);
    assert.deepEqual(toggles.settings.performance, { performanceFirst: true, autoCollection: true });
    assert.deepEqual(readPolicy(policyFile).performance, { performanceFirst: true, autoCollection: true });
    assert.equal(agent.calls.apply[0].meta.summary, t('agent.security.audit.performance'));

    // degrade 边界合法值：只传 degrade 也接受，未传的开关保持原值。
    const degrade = handleAgentPolicyAction(agent, 'policy-set-performance', {
      degrade: { eventLoopDelaySustainedMs: 50, sustainedSamples: 5 },
    }, { policyFile });
    assert.equal(degrade.error, undefined);
    assert.deepEqual(degrade.settings.degrade, { eventLoopDelaySustainedMs: 50, sustainedSamples: 5 });
    assert.deepEqual(degrade.settings.performance, { performanceFirst: true, autoCollection: true });
    assert.deepEqual(readPolicy(policyFile).degrade, { eventLoopDelaySustainedMs: 50, sustainedSamples: 5 });

    // 边界值（min/max）可写入。
    const bounds = handleAgentPolicyAction(agent, 'policy-set-performance', {
      degrade: { eventLoopDelaySustainedMs: DEGRADE_BOUNDS.eventLoopDelaySustainedMs.min, sustainedSamples: DEGRADE_BOUNDS.sustainedSamples.max },
    }, { policyFile });
    assert.equal(bounds.error, undefined);
    assert.deepEqual(bounds.settings.degrade, {
      eventLoopDelaySustainedMs: DEGRADE_BOUNDS.eventLoopDelaySustainedMs.min,
      sustainedSamples: DEGRADE_BOUNDS.sustainedSamples.max,
    });

    const degradeError = t('agent.error.invalidDegradeThreshold', {
      minMs: DEGRADE_BOUNDS.eventLoopDelaySustainedMs.min,
      maxMs: DEGRADE_BOUNDS.eventLoopDelaySustainedMs.max,
      minSamples: DEGRADE_BOUNDS.sustainedSamples.min,
      maxSamples: DEGRADE_BOUNDS.sustainedSamples.max,
    });
    for (const patch of [
      { degrade: { eventLoopDelaySustainedMs: DEGRADE_BOUNDS.eventLoopDelaySustainedMs.min - 1 } },
      { degrade: { eventLoopDelaySustainedMs: DEGRADE_BOUNDS.eventLoopDelaySustainedMs.max + 1 } },
      { degrade: { sustainedSamples: DEGRADE_BOUNDS.sustainedSamples.min - 1 } },
      { degrade: { sustainedSamples: DEGRADE_BOUNDS.sustainedSamples.max + 1 } },
      { degrade: { sustainedSamples: 2.5 } },
      { degrade: { eventLoopDelaySustainedMs: '20' } },
    ]) {
      assert.deepEqual(handleAgentPolicyAction(agent, 'policy-set-performance', patch, { policyFile }), { error: degradeError }, JSON.stringify(patch));
    }
    assert.deepEqual(handleAgentPolicyAction(agent, 'policy-set-performance', { performanceFirst: 'yes' }, { policyFile }), { error: t('agent.error.invalidAction') });
    assert.deepEqual(handleAgentPolicyAction(agent, 'policy-set-performance', { degrade: {} }, { policyFile }), { error: t('agent.error.invalidAction') });
    assert.deepEqual(handleAgentPolicyAction(agent, 'policy-set-performance', { degrade: null }, { policyFile }), { error: t('agent.error.invalidAction') });
    assert.deepEqual(handleAgentPolicyAction(agent, 'policy-set-performance', {}, { policyFile }), { error: t('agent.error.invalidAction') });
    assert.equal(agent.calls.apply.length, 3, '非法性能入参不得回灌');
    assert.equal(mergePerformance(sampleSettings(), { autoCollection: true }).settings.performance.autoCollection, true);
  });

  // ⑦ 站点规则：删除单条 / 清空全部。
  await test('policy-remove-site-rule 与 policy-clear-site-rules 精确删除并落盘回灌', async () => {
    const policyFile = tempPolicyFile();
    writePolicy(policyFile, sampleSettings({ switches: { ...defaultPolicySettings().switches, clipboard: false } }));
    const agent = createStubAgent('standard');

    // 支持 { origin } 与字符串两种入参；带路径/大小写差异也能归一化命中。
    const removed = handleAgentPolicyAction(agent, 'policy-remove-site-rule', { origin: ORIGIN.toUpperCase() + '/some/path' }, { policyFile });
    assert.equal(removed.error, undefined);
    assert.equal(removed.removed, true);
    assert.deepEqual(Object.keys(removed.settings.siteRules), [OTHER_ORIGIN]);
    assert.deepEqual(Object.keys(readPolicy(policyFile).siteRules), [OTHER_ORIGIN]);
    assert.equal(agent.calls.apply[0].meta.summary, t('agent.security.audit.removeSiteRule', { origin: ORIGIN }));

    const missing = handleAgentPolicyAction(agent, 'policy-remove-site-rule', ORIGIN, { policyFile });
    assert.equal(missing.error, undefined);
    assert.equal(missing.removed, false);
    assert.deepEqual(Object.keys(missing.settings.siteRules), [OTHER_ORIGIN]);

    for (const bad of ['', 'file:///c:/x', 'javascript:alert(1)', { origin: 42 }, null]) {
      assert.deepEqual(handleAgentPolicyAction(agent, 'policy-remove-site-rule', bad, { policyFile }), {
        error: t('agent.error.invalidPolicyOrigin'),
      }, '非法 origin 应报错：' + JSON.stringify(bad));
    }

    // 清空：返回被清除条数，且不影响模式/开关/预算/性能配置。
    const cleared = handleAgentPolicyAction(agent, 'policy-clear-site-rules', undefined, { policyFile });
    assert.equal(cleared.error, undefined);
    assert.equal(cleared.removed, 1);
    assert.deepEqual(cleared.settings.siteRules, {});
    assert.equal(cleared.settings.mode, 'standard');
    assert.equal(cleared.settings.switches.clipboard, false);
    assert.equal(cleared.settings.budgets.taskMaxInputTokens, DEFAULT_BUDGET);
    assert.equal(cleared.policy.mode, 'standard');
    const disk = readPolicy(policyFile);
    assert.deepEqual(disk.siteRules, {});
    assert.equal(disk.switches.clipboard, false);
    assert.equal(agent.calls.apply[agent.calls.apply.length - 1].meta.summary, t('agent.security.audit.clearSiteRules', { count: 1 }));
    assert.deepEqual(clearSiteRules(sampleSettings()).siteRules, {});
  });

  // ⑧ 恢复默认：回到严格模式默认值，并回灌。
  await test('policy-reset 恢复严格模式默认值并回灌', async () => {
    const policyFile = tempPolicyFile();
    const custom = sampleSettings({
      mode: 'standard',
      switches: { ...defaultPolicySettings().switches, formValues: false, network: false },
      budgets: { taskMaxInputTokens: 420000 },
      performance: { performanceFirst: true, autoCollection: true },
      degrade: { eventLoopDelaySustainedMs: 80, sustainedSamples: 8 },
    });
    writePolicy(policyFile, custom);
    const agent = createStubAgent('standard');
    const result = handleAgentPolicyAction(agent, 'policy-reset', undefined, { policyFile });
    assert.equal(result.error, undefined);
    assert.equal(result.settings.mode, 'strict');
    assert.deepEqual(result.settings.siteRules, {});
    assert.deepEqual(result.settings.switches, defaultPolicySettings().switches);
    assert.equal(result.settings.budgets.taskMaxInputTokens, DEFAULT_BUDGET);
    assert.deepEqual(result.settings.performance, { performanceFirst: false, autoCollection: false });
    assert.deepEqual(result.settings.degrade, PERF_BUDGET.degrade);
    assert.equal(result.policy.mode, 'strict');
    assert.equal(result.policy.siteRules, 0);
    assert.equal(agent.calls.apply.length, 1);
    assert.equal(agent.calls.apply[0].meta.action, 'policy-reset');
    assert.equal(agent.calls.apply[0].meta.summary, t('agent.security.audit.reset'));
    const disk = readPolicy(policyFile);
    assert.equal(disk.mode, 'strict');
    assert.ok(disk.updatedAt > 0);
  });

  // ⑨ 容错：损坏文件回退默认 strict；写盘失败返回错误而不抛出。
  await test('损坏策略文件回退默认 strict，写盘失败返回 saveSettingsFailed', async () => {
    const policyFile = tempPolicyFile();
    fs.writeFileSync(policyFile, '{broken json', 'utf8');
    const agent = createStubAgent('strict');
    const state = handleAgentPolicyAction(agent, 'policy-state', undefined, { policyFile });
    assert.equal(state.error, undefined);
    assert.equal(state.settings.mode, 'strict');
    assert.deepEqual(state.settings.switches, defaultPolicySettings().switches);
    assert.equal(state.settings.budgets.taskMaxInputTokens, DEFAULT_BUDGET);

    const broken = handleAgentPolicyAction(agent, 'policy-set-budgets', { taskMaxInputTokens: 120000 }, { policyFile });
    assert.equal(broken.error, undefined, '损坏文件应被合法写入覆盖');
    assert.equal(readPolicy(policyFile).budgets.taskMaxInputTokens, 120000);

    // policyFile 指向目录：写入必然失败。
    const dir = makeTempDir();
    const failed = handleAgentPolicyAction(agent, 'policy-set-budgets', { taskMaxInputTokens: 130000 }, { policyFile: dir });
    assert.deepEqual(failed, { error: t('agent.error.saveSettingsFailed') });
    const failedReset = handleAgentPolicyAction(agent, 'policy-reset', undefined, { policyFile: dir });
    assert.deepEqual(failedReset, { error: t('agent.error.saveSettingsFailed') });
    assert.equal(agent.getPolicyState().mode, 'strict');
  });

  // ⑩ 未提供 policyFile（仅内存）时同样归一化并回灌。
  await test('无 policyFile 时仅在内存中归一化并回灌运行实例', async () => {
    const agent = createStubAgent('strict');
    const result = handleAgentPolicyAction(agent, 'policy-set-performance', { performanceFirst: true }, {});
    assert.equal(result.error, undefined);
    assert.equal(result.settings.performance.performanceFirst, true);
    assert.ok(result.settings.updatedAt >= 0);
    assert.equal(agent.calls.apply.length, 1);
    assert.equal(agent.calls.apply[0].next.performance.performanceFirst, true);
  });

  // ⑪ 回灌失败（运行实例抛错/返回 error）时透传错误但设置已落盘。
  await test('applyPolicySettings 返回错误时透传 error 并附带已保存设置', async () => {
    const policyFile = tempPolicyFile();
    writePolicy(policyFile, sampleSettings({ siteRules: {} }));
    const agent = {
      calls: [],
      getPolicyState: () => ({ mode: 'strict', runtimeMode: 'standard', siteRules: 0 }),
      applyPolicySettings() { return { error: '回灌失败' }; },
    };
    const result = handleAgentPolicyAction(agent, 'policy-set-budgets', { taskMaxInputTokens: 150000 }, { policyFile });
    assert.equal(result.error, '回灌失败');
    assert.equal(result.settings.budgets.taskMaxInputTokens, 150000);
    assert.equal(readPolicy(policyFile).budgets.taskMaxInputTokens, 150000);
  });

  // ⑫ 真实 createAgent：预算/模式/站点规则即时生效，并写入 system 审计。
  await test('真实 agent：预算与模式即时生效、站点规则计数更新、写入 system 审计', async () => {
    const h = await createAgentHarness();
    try {
      assert.equal(h.agent.getPolicyState().mode, 'strict');

      // 模式切换即时生效（沿用 set-policy-mode 的既有行为）。
      const modeResult = handleAgentPolicyAction(h.agent, 'set-policy-mode', { mode: 'standard' }, { policyFile: h.policyFile });
      assert.equal(modeResult.error, undefined);
      assert.equal(h.agent.getPolicyState().mode, 'standard');
      assert.equal(h.agent.snapshot().policy.mode, 'standard');

      // 预算即时生效：snapshot().budget.task.maxInputTokens 随任务预算配置更新。
      assert.equal(h.agent.snapshot().budget.task.maxInputTokens, DEFAULT_BUDGET);
      const budgetResult = handleAgentPolicyAction(h.agent, 'policy-set-budgets', { taskMaxInputTokens: 234567 }, { policyFile: h.policyFile });
      assert.equal(budgetResult.error, undefined);
      assert.equal(h.agent.snapshot().budget.task.maxInputTokens, 234567);
      assert.equal(readPolicy(h.policyFile).budgets.taskMaxInputTokens, 234567);

      // 类别开关：落盘并由 applyPolicySettings 回灌（summary 进入 system 审计）。
      const switchResult = handleAgentPolicyAction(h.agent, 'policy-set-switches', { switches: { clipboard: false } }, { policyFile: h.policyFile });
      assert.equal(switchResult.error, undefined);
      assert.equal(readPolicy(h.policyFile).switches.clipboard, false);

      const systemAudit = h.agent.auditQuery({ kind: 'system' });
      assert.ok(systemAudit.total >= 2, '应记录 system 审计：' + JSON.stringify(systemAudit));
      const latest = systemAudit.items[0];
      assert.equal(latest.kind, 'system');
      assert.equal(latest.tool, 'policy');
      assert.equal(latest.reason, 'policy-set-switches');
      assert.equal(latest.summary, t('agent.security.audit.switches', { disabled: 1 }));
      assert.ok(systemAudit.items.some(item => item.reason === 'policy-set-budgets'));

      // 站点规则：写入后删除/清空即时更新 getPolicyState().siteRules 计数。
      const custom = { ...readPolicy(h.policyFile), siteRules: { [ORIGIN]: { action: 'allow', tools: {}, egress: null } } };
      writePolicy(h.policyFile, custom);
      const removeResult = handleAgentPolicyAction(h.agent, 'policy-remove-site-rule', { origin: ORIGIN }, { policyFile: h.policyFile });
      assert.equal(removeResult.error, undefined);
      assert.equal(removeResult.removed, true);
      assert.equal(h.agent.getPolicyState().siteRules, 0);

      // 恢复默认：回到严格模式 + 默认预算，运行实例同步。
      const resetResult = handleAgentPolicyAction(h.agent, 'policy-reset', undefined, { policyFile: h.policyFile });
      assert.equal(resetResult.error, undefined);
      assert.equal(h.agent.getPolicyState().mode, 'strict');
      assert.equal(h.agent.snapshot().policy.mode, 'strict');
      assert.equal(h.agent.snapshot().budget.task.maxInputTokens, DEFAULT_BUDGET);
      assert.equal(readPolicy(h.policyFile).mode, 'strict');
    } finally {
      try { h.agent.cancel(); } catch { /* 清理失败不影响测试结论 */ }
    }
  });

  // ⑬ applyPolicySettings 入参防御：非法设置返回错误且不记录审计。
  await test('真实 agent：applyPolicySettings 拒绝非法入参', async () => {
    const h = await createAgentHarness();
    try {
      const before = h.agent.auditQuery({ kind: 'system' }).total;
      for (const bad of [null, undefined, [], 'strict', 1]) {
        assert.deepEqual(h.agent.applyPolicySettings(bad), { error: t('agent.error.saveSettingsFailed') });
      }
      assert.equal(h.agent.auditQuery({ kind: 'system' }).total, before);
    } finally {
      try { h.agent.cancel(); } catch { /* 清理失败不影响测试结论 */ }
    }
  });

  // ⑭ 回灌后损坏文件提示被清除（policyWarning 清空）。
  await test('真实 agent：损坏策略文件回灌后清除 policyWarning 并保留合法设置', async () => {
    const dir = makeTempDir();
    const policyFile = path.join(dir, 'agent-policy.json');
    fs.writeFileSync(policyFile, '{not json', 'utf8');
    const fake = createFakeBrowser();
    const service = {
      read: () => ({ providers: [{ id: 'p1', name: 'Fake', enabled: true, models: ['m1'] }], translation: null }),
      chat: async () => {
        throw new Error('unexpected model call');
      },
    };
    const agent = createAgent({
      getAI: () => service,
      browser: fake.browser,
      policyFile,
      runtimeMode: 'standard',
      onChange: () => {},
      onDelta: () => {},
      onConfirm: () => true,
    });
    await agent.whenReady();
    try {
      assert.ok(agent.getPolicyState().warning, '损坏文件应带 policyWarning');
      const applied = agent.applyPolicySettings(normalizePolicySettings(savePolicySettings(policyFile, defaultPolicySettings())), {
        action: 'policy-reset',
        summary: t('agent.security.audit.reset'),
      });
      assert.deepEqual(applied, {});
      assert.equal(agent.getPolicyState().warning, '');
    } finally {
      try { agent.cancel(); } catch { /* 清理失败不影响测试结论 */ }
    }
  });

  // ⑮ degrade 归一化：合法整数保留，越界/非整数/缺失逐项回退默认。
  await test('normalizePolicySettings 对 degrade 做范围校验并逐项回退默认', async () => {
    const defaults = defaultPolicySettings();
    assert.deepEqual(defaults.degrade, PERF_BUDGET.degrade);

    const kept = normalizePolicySettings({ degrade: { eventLoopDelaySustainedMs: 120, sustainedSamples: 9 } });
    assert.deepEqual(kept.degrade, { eventLoopDelaySustainedMs: 120, sustainedSamples: 9 });

    const fallback = normalizePolicySettings({ degrade: { eventLoopDelaySustainedMs: 999, sustainedSamples: 0 } });
    assert.deepEqual(fallback.degrade, defaults.degrade);

    const partial = normalizePolicySettings({ degrade: { eventLoopDelaySustainedMs: 60, sustainedSamples: 'many' } });
    assert.deepEqual(partial.degrade, { eventLoopDelaySustainedMs: 60, sustainedSamples: defaults.degrade.sustainedSamples });

    const floats = normalizePolicySettings({ degrade: { eventLoopDelaySustainedMs: 20.5, sustainedSamples: 3.5 } });
    assert.deepEqual(floats.degrade, defaults.degrade);

    const notObject = normalizePolicySettings({ degrade: 'fast' });
    assert.deepEqual(notObject.degrade, defaults.degrade);

    // 落盘后再读回保持一致（degrade 随策略文件持久化）。
    const file = tempPolicyFile();
    const saved = savePolicySettings(file, { ...defaults, degrade: { eventLoopDelaySustainedMs: 75, sustainedSamples: 4 } });
    assert.deepEqual(saved.degrade, { eventLoopDelaySustainedMs: 75, sustainedSamples: 4 });
    assert.deepEqual(loadPolicySettings(file).settings.degrade, { eventLoopDelaySustainedMs: 75, sustainedSamples: 4 });
    assert.deepEqual(normalizePolicySettings(defaults).degrade, defaults.degrade);
  });

  // ⑯ i18n：设置页与权限中心新增键在中英文双语目录齐全。
  await test('新增 i18n 键在中英文目录成对存在', async () => {
    const zh = require('../src/shared/i18n/zh-CN.json');
    const en = require('../src/shared/i18n/en-US.json');
    const keys = [
      'settings.category.agentSecurity',
      'settings.agentSecurity.loading',
      'settings.agentSecurity.loadFailed',
      'settings.agentSecurity.saved',
      'settings.agentSecurity.mode.section',
      'settings.agentSecurity.mode.description',
      'settings.agentSecurity.mode.strictHint',
      'settings.agentSecurity.mode.standardHint',
      'settings.agentSecurity.categories.section',
      'settings.agentSecurity.categories.description',
      'settings.agentSecurity.categories.allow',
      'settings.agentSecurity.categories.block',
      'settings.agentSecurity.categories.toggle',
      'settings.agentSecurity.siteRules.section',
      'settings.agentSecurity.siteRules.description',
      'settings.agentSecurity.siteRules.empty',
      'settings.agentSecurity.siteRules.remove',
      'settings.agentSecurity.siteRules.clear',
      'settings.agentSecurity.siteRules.clearTitle',
      'settings.agentSecurity.siteRules.clearMessage',
      'settings.agentSecurity.siteRules.actionLabel',
      'settings.agentSecurity.siteRules.egressLabel',
      'settings.agentSecurity.siteRules.toolsLabel',
      'settings.agentSecurity.decision.allow',
      'settings.agentSecurity.decision.confirm',
      'settings.agentSecurity.decision.deny',
      'settings.agentSecurity.decision.redact',
      'settings.agentSecurity.decision.allowed',
      'settings.agentSecurity.decision.denied',
      'settings.agentSecurity.outcome.allowed',
      'settings.agentSecurity.outcome.denied',
      'settings.agentSecurity.outcome.timeout',
      'settings.agentSecurity.outcome.executed',
      'settings.agentSecurity.outcome.error',
      'settings.agentSecurity.outcome.blocked',
      'settings.agentSecurity.outcome.redacted',
      'settings.agentSecurity.outcome.skipped',
      'settings.agentSecurity.audit.section',
      'settings.agentSecurity.audit.description',
      'settings.agentSecurity.audit.refresh',
      'settings.agentSecurity.audit.empty',
      'settings.agentSecurity.audit.toolLabel',
      'settings.agentSecurity.audit.toolPlaceholder',
      'settings.agentSecurity.audit.decisionLabel',
      'settings.agentSecurity.audit.rangeLabel',
      'settings.agentSecurity.audit.range.all',
      'settings.agentSecurity.audit.range.hour',
      'settings.agentSecurity.audit.range.day',
      'settings.agentSecurity.audit.range.week',
      'settings.agentSecurity.audit.allDecisions',
      'settings.agentSecurity.audit.exportJson',
      'settings.agentSecurity.audit.exportCsv',
      'settings.agentSecurity.audit.exportFailed',
      'settings.agentSecurity.audit.clear',
      'settings.agentSecurity.audit.clearTitle',
      'settings.agentSecurity.audit.clearMessage',
      'settings.agentSecurity.audit.total',
      'settings.agentSecurity.audit.stats',
      'settings.agentSecurity.audit.loadMore',
      'settings.agentSecurity.audit.kind.action',
      'settings.agentSecurity.audit.kind.egress',
      'settings.agentSecurity.audit.kind.tool',
      'settings.agentSecurity.audit.kind.budget',
      'settings.agentSecurity.audit.kind.system',
      'settings.agentSecurity.budget.section',
      'settings.agentSecurity.budget.description',
      'settings.agentSecurity.budget.taskMax',
      'settings.agentSecurity.budget.hint',
      'settings.agentSecurity.budget.usage',
      'settings.agentSecurity.perf.section',
      'settings.agentSecurity.perf.description',
      'settings.agentSecurity.perf.performanceFirst',
      'settings.agentSecurity.perf.performanceFirstHint',
      'settings.agentSecurity.perf.autoCollection',
      'settings.agentSecurity.perf.autoCollectionHint',
      'settings.agentSecurity.perf.degradeTitle',
      'settings.agentSecurity.perf.degradeDelay',
      'settings.agentSecurity.perf.degradeSamples',
      'settings.agentSecurity.perf.degradeHint',
      'settings.agentSecurity.perf.openPerformance',
      'settings.agentSecurity.reset.section',
      'settings.agentSecurity.reset.description',
      'settings.agentSecurity.reset.button',
      'settings.agentSecurity.reset.confirm',
      'settings.agentSecurity.reset.cancel',
      'settings.agentSecurity.reset.confirmTitle',
      'settings.agentSecurity.reset.confirmMessage',
      'agent.security.audit.switches',
      'agent.security.audit.budgets',
      'agent.security.audit.performance',
      'agent.security.audit.removeSiteRule',
      'agent.security.audit.clearSiteRules',
      'agent.security.audit.reset',
      'agent.error.invalidTokenBudget',
      'agent.error.invalidDegradeThreshold',
      'agent.error.invalidPolicyOrigin',
    ];
    for (const key of keys) {
      assert.ok(typeof zh[key] === 'string' && zh[key].length > 0, '缺少中文键：' + key);
      assert.ok(typeof en[key] === 'string' && en[key].length > 0, '缺少英文键：' + key);
    }
    // 主进程错误文案模板与前端参数占位符一致。
    assert.ok(zh['agent.error.invalidTokenBudget'].includes('{min}') && zh['agent.error.invalidTokenBudget'].includes('{max}'));
    for (const placeholder of ['{minMs}', '{maxMs}', '{minSamples}', '{maxSamples}']) {
      assert.ok(zh['agent.error.invalidDegradeThreshold'].includes(placeholder), '缺少占位符 ' + placeholder);
    }
  });
}

main().then(() => {
  const failed = results.filter(item => !item.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 项通过');
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败忽略 */ }
  }
  if (failed.length) {
    console.error('失败：' + failed.map(item => item.name).join('；'));
    process.exit(1);
  }
}).catch(error => {
  console.error(error?.stack || error);
  process.exit(1);
});
