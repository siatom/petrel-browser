'use strict';

// A8 运行模式切换（settings/侧栏后端入口）测试：agent:manage 的 set-runtime-mode 策略 action。
// 覆盖：动作注册、合法模式透传 agent.setRuntimeMode、非法入参明确报错且不改状态、
// 运行模式不改写策略文件、policy-state 契约暴露 runtimeModes。
// 纯 Node，不依赖 Electron。运行：node tests/agent-runtime-mode-action.test.cjs

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { RUNTIME_MODE_LIST } = require('../src/shared/agent-policy');
const { t } = require('../src/main/i18n');
const { defaultPolicySettings, savePolicySettings } = require('../src/main/agent-policy-store');
const { POLICY_ACTIONS, isPolicyAction, handleAgentPolicyAction } = require('../src/main/agent-policy-actions');

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-agent-runtime-mode-'));
  tempDirs.push(dir);
  return dir;
}
function cleanup() {
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  }
}

function makeStubAgent(initial = 'standard') {
  const calls = [];
  let current = initial;
  return {
    calls,
    get current() { return current; },
    getPolicyState() {
      return { mode: 'strict', runtimeMode: current, siteRules: 0 };
    },
    applyPolicySettings() {
      return { ok: true };
    },
    setRuntimeMode(mode) {
      calls.push(mode);
      current = mode;
      return { runtimeMode: current, state: { policy: { mode: 'strict', runtimeMode: current } } };
    },
  };
}

const cases = [];
function check(name, fn) {
  fn();
  cases.push(name);
}

// ① 动作注册：set-runtime-mode 纳入策略 action 白名单，不误判其它动作
check('action 注册与识别', () => {
  assert.equal(POLICY_ACTIONS.includes('set-runtime-mode'), true);
  assert.equal(isPolicyAction('set-runtime-mode'), true);
  assert.equal(isPolicyAction('set-runtime-mode-x'), false);
  assert.deepEqual([...RUNTIME_MODE_LIST], ['readonly', 'standard', 'agent']);
});

// ② 合法模式（字符串形式）透传 agent.setRuntimeMode 并返回其结果
check('字符串形式合法模式透传', () => {
  for (const mode of ['readonly', 'standard', 'agent']) {
    const agent = makeStubAgent();
    const result = handleAgentPolicyAction(agent, 'set-runtime-mode', mode, {});
    assert.equal(result.error, undefined, mode);
    assert.equal(result.runtimeMode, mode);
    assert.deepEqual(agent.calls, [mode]);
  }
});

// ③ 对象形式 { mode } 与大小写/空白归一
check('对象形式与归一化', () => {
  const agent = makeStubAgent();
  const result = handleAgentPolicyAction(agent, 'set-runtime-mode', { mode: '  AGENT ' }, {});
  assert.equal(result.runtimeMode, 'agent');
  assert.deepEqual(agent.calls, ['agent']);
  assert.equal(handleAgentPolicyAction(makeStubAgent(), 'set-runtime-mode', { mode: 'ReadOnly' }, {}).runtimeMode, 'readonly');
});

// ④ 非法模式：返回明确错误，不调用 agent，不改变状态
check('非法模式明确报错且不调用 agent', () => {
  const expected = t('agent.error.invalidRuntimeMode', { modes: RUNTIME_MODE_LIST.join(' / ') });
  const invalid = ['admin', '', '   ', null, undefined, 1, true, {}, { mode: null }, { mode: 2 }, ['agent']];
  for (const value of invalid) {
    const agent = makeStubAgent();
    const result = handleAgentPolicyAction(agent, 'set-runtime-mode', value, {});
    assert.equal(result.error, expected, JSON.stringify(value));
    assert.equal(result.runtimeMode, undefined);
    assert.deepEqual(agent.calls, []);
  }
});

// ⑤ 运行实例未实现 setRuntimeMode：回退 invalidAction，不报未捕获异常
check('缺少 setRuntimeMode 时回退 invalidAction', () => {
  const agent = { getPolicyState: () => ({ mode: 'strict', runtimeMode: 'standard' }) };
  const result = handleAgentPolicyAction(agent, 'set-runtime-mode', 'readonly', {});
  assert.equal(result.error, t('agent.error.invalidAction'));
  assert.equal(handleAgentPolicyAction(null, 'set-runtime-mode', 'readonly', {}).error, t('agent.error.invalidAction'));
});

// ⑥ setRuntimeMode 抛出异常（如写盘失败）统一回退为保存失败错误，不把未捕获异常抛给 IPC 调用方
check('setRuntimeMode 抛错回退为保存失败', () => {
  const agent = {
    getPolicyState: () => ({ mode: 'strict', runtimeMode: 'standard' }),
    setRuntimeMode() { throw new Error('boom'); },
  };
  const result = handleAgentPolicyAction(agent, 'set-runtime-mode', 'agent', {});
  assert.equal(result.error, t('agent.error.saveSettingsFailed'));
  assert.equal(result.runtimeMode, undefined);
});

// ⑦ 运行模式不写入策略文件（策略文件内容与 mtime 保持不变）
check('set-runtime-mode 不改写策略文件', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'agent-policy.json');
  savePolicySettings(file, defaultPolicySettings());
  const before = fs.readFileSync(file, 'utf8');
  const agent = makeStubAgent();
  const result = handleAgentPolicyAction(agent, 'set-runtime-mode', 'readonly', { policyFile: file });
  assert.equal(result.runtimeMode, 'readonly');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  // 反证：其它策略 action 确实会写盘（policy-set-budgets）
  const saved = handleAgentPolicyAction(agent, 'policy-set-budgets', { taskMaxInputTokens: 123456 }, { policyFile: file });
  assert.equal(saved.error, undefined);
  assert.notEqual(fs.readFileSync(file, 'utf8'), before);
});

// ⑧ policy-state 契约暴露 runtimeModes（供设置页/侧栏渲染模式列表，避免前端硬编码）
check('policy-state 契约包含 runtimeModes', () => {
  const agent = makeStubAgent('agent');
  const result = handleAgentPolicyAction(agent, 'policy-state', undefined, {});
  assert.deepEqual(result.contract.runtimeModes, ['readonly', 'standard', 'agent']);
  assert.equal(result.policy.runtimeMode, 'agent');
});

// ⑨ 错误文案为具体提示而非通用 invalidAction（非法模式场景）
check('错误文案带可选模式列表', () => {
  const result = handleAgentPolicyAction(makeStubAgent(), 'set-runtime-mode', 'super', {});
  assert.match(result.error, /readonly \/ standard \/ agent/);
  assert.notEqual(result.error, t('agent.error.invalidAction'));
});

try {
  cleanup();
  console.log(`agent-runtime-mode-action tests passed: ${cases.length} cases`);
} catch (error) {
  cleanup();
  console.error(error?.stack || error);
  process.exit(1);
}
