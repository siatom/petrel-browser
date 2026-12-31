'use strict';

// A8 运行模式能力矩阵测试：覆盖能力表、回退与三模式在判定器中的差异断言。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const shared = require('../src/shared/agent-policy');
const policy = require('../src/main/agent-policy');

const { RUNTIME_MODE_CAPS, RUNTIME_MODE_LIST, RUNTIME_MODES, getRuntimeModeCaps } = shared;
const {
  resolveRuntimeModeCapabilities,
  resolveActionDecision,
  resolveEgressDecision,
  READONLY_TOOL_NAMES,
  TOOL_NAMES,
  getToolMeta,
} = policy;

test('能力表覆盖三种运行模式且冻结', () => {
  assert.deepEqual(Object.keys(RUNTIME_MODE_CAPS).sort(), RUNTIME_MODE_LIST.slice().sort());
  for (const mode of RUNTIME_MODE_LIST) {
    const caps = RUNTIME_MODE_CAPS[mode];
    assert.equal(caps.id, mode);
    assert.ok(Object.isFrozen(caps), `${mode} caps 应冻结`);
    assert.ok(['readonly', 'all'].includes(caps.toolScope));
    assert.ok(['L1', 'L2'].includes(caps.egressMaxLevel));
    assert.ok(caps.autoContextTokens > 0);
    assert.ok(['none', 'session', 'site'].includes(caps.memoryGranularity));
    assert.equal(typeof caps.confirmMemory, 'boolean');
    assert.ok(['off', 'on-demand'].includes(caps.collect));
    assert.equal(typeof caps.screenshot, 'boolean');
    assert.equal(typeof caps.screenshotPrefetch, 'boolean');
    assert.ok(caps.labelKey.startsWith('agent.policy.mode.'));
  }
});

test('标签键在 zh-CN / en-US i18n 中均存在', () => {
  const read = lang => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'shared', 'i18n', `${lang}.json`), 'utf8'));
  const zh = read('zh-CN');
  const en = read('en-US');
  for (const mode of RUNTIME_MODE_LIST) {
    const key = RUNTIME_MODE_CAPS[mode].labelKey;
    assert.equal(typeof zh[key], 'string', `zh 缺少 ${key}`);
    assert.equal(typeof en[key], 'string', `en 缺少 ${key}`);
  }
});

test('三种模式差异：只读收紧能力与预算，代理放宽记忆粒度，硬规则不变', () => {
  const ro = getRuntimeModeCaps(RUNTIME_MODES.READONLY);
  const std = getRuntimeModeCaps(RUNTIME_MODES.STANDARD);
  const agent = getRuntimeModeCaps(RUNTIME_MODES.AGENT);

  assert.equal(ro.toolScope, 'readonly');
  assert.equal(ro.egressMaxLevel, 'L1');
  assert.equal(ro.memoryGranularity, 'none');
  assert.equal(ro.confirmMemory, false);
  assert.equal(ro.collect, 'off');
  assert.equal(ro.screenshot, false);
  assert.equal(ro.screenshotPrefetch, false);
  assert.ok(ro.autoContextTokens < std.autoContextTokens, '只读模式上下文预算应更小');

  assert.equal(std.toolScope, 'all');
  assert.equal(std.egressMaxLevel, 'L2');
  assert.equal(std.memoryGranularity, 'session');
  assert.equal(std.screenshot, true);
  assert.equal(std.screenshotPrefetch, false);
  assert.equal(std.collect, 'on-demand');

  assert.equal(agent.toolScope, 'all');
  assert.equal(agent.egressMaxLevel, 'L2');
  assert.equal(agent.memoryGranularity, 'site');
  assert.equal(agent.autoContextTokens, std.autoContextTokens, '代理模式不得突破请求预算上限');
  assert.equal(agent.screenshotPrefetch, false);
});

test('resolveRuntimeModeCapabilities 归一化并回退 standard', () => {
  assert.equal(resolveRuntimeModeCapabilities('READONLY').id, 'readonly');
  assert.equal(resolveRuntimeModeCapabilities('  agent ').id, 'agent');
  assert.equal(resolveRuntimeModeCapabilities('unknown').id, 'standard');
  assert.equal(resolveRuntimeModeCapabilities(undefined).id, 'standard');
  assert.equal(resolveRuntimeModeCapabilities(null).id, 'standard');
  assert.equal(resolveRuntimeModeCapabilities(123).id, 'standard');
});

test('动作判定差异：只读拒绝 R2/R3、放行 R1；代理不放松严格模式与硬规则', () => {
  // 只读：R2 直接拒绝（原因 runtime-mode），R1 放行
  const roDeny = resolveActionDecision({ tool: 'click_element', mode: 'strict', runtimeMode: 'readonly' });
  assert.equal(roDeny.action, 'deny');
  assert.equal(roDeny.reason, 'runtime-mode');
  const roAllow = resolveActionDecision({ tool: 'set_theme', mode: 'strict', runtimeMode: 'readonly' });
  assert.equal(roAllow.action, 'allow');
  assert.equal(roAllow.reason, 'runtime-mode');
  // R3 在只读下也是 runtime-mode 拒绝
  const roR3 = resolveActionDecision({ tool: 'clear_history', mode: 'standard', runtimeMode: 'readonly' });
  assert.equal(roR3.action, 'deny');

  // 代理 + 严格：R1 仍需确认（不放宽策略模式）
  const agentR1 = resolveActionDecision({ tool: 'set_theme', mode: 'strict', runtimeMode: 'agent' });
  assert.equal(agentR1.action, 'confirm');
  assert.equal(agentR1.reason, 'strict-mode');

  // 任何模式都守 R3 硬规则
  for (const runtimeMode of RUNTIME_MODE_LIST) {
    const res = resolveActionDecision({ tool: 'clear_history', mode: 'standard', runtimeMode });
    if (runtimeMode === 'readonly') {
      assert.equal(res.action, 'deny');
      assert.equal(res.reason, 'runtime-mode');
    } else {
      assert.equal(res.action, 'confirm', `${runtimeMode} 下 R3 应要求确认`);
      assert.equal(res.reason, 'hard-rule');
      assert.equal(res.requires.confirm.alwaysConfirm, true);
    }
  }
});

test('外发判定差异：只读拒绝 L2，L3 恒为硬规则脱敏', () => {
  const l2 = { kind: 'egress', level: 'L2', categories: ['otherTabs'], origin: 'https://example.com' };
  const l3 = { kind: 'egress', level: 'L3', categories: ['password'], origin: 'https://example.com' };

  assert.equal(resolveEgressDecision({ ...l2, mode: 'standard', runtimeMode: 'readonly' }).action, 'deny');
  const std = resolveEgressDecision({ ...l2, mode: 'standard', runtimeMode: 'standard' });
  assert.equal(std.action, 'confirm');
  const agent = resolveEgressDecision({ ...l2, mode: 'standard', runtimeMode: 'agent' });
  assert.equal(agent.action, 'confirm');
  assert.equal(agent.requires.confirm.allowRaw, true, '代理模式允许原样发送选项（仍需确认）');

  for (const runtimeMode of RUNTIME_MODE_LIST) {
    const redacted = resolveEgressDecision({ ...l3, mode: 'standard', runtimeMode });
    assert.equal(redacted.action, 'redact', `${runtimeMode} 下 L3 应恒脱敏`);
    assert.equal(redacted.reason, 'hard-rule');
  }
});

test('代理模式不解除无痕收紧', () => {
  const res = resolveEgressDecision({
    kind: 'egress', level: 'L2', categories: ['otherTabs'], origin: 'https://example.com',
    mode: 'standard', runtimeMode: 'agent', incognito: true,
  });
  assert.equal(res.action, 'confirm');
  assert.equal(res.reason, 'incognito');
  assert.equal(res.requires.confirm.allowRaw, false);
});

test('只读工具集 = 全部 R0/R1 工具，不包含 R2/R3', () => {
  assert.ok(READONLY_TOOL_NAMES.length > 0);
  for (const name of READONLY_TOOL_NAMES) {
    assert.ok(TOOL_NAMES.includes(name), `${name} 应在 TOOL_NAMES 中`);
    const meta = getToolMeta(name);
    assert.ok(['R0', 'R1'].includes(meta.risk), `${name} 只能是 R0/R1，实际 ${meta.risk}`);
  }
  const expected = TOOL_NAMES.filter(name => ['R0', 'R1'].includes(getToolMeta(name).risk));
  assert.deepEqual(READONLY_TOOL_NAMES.slice(), expected);
  assert.ok(!READONLY_TOOL_NAMES.includes('click_element'), 'R2 工具不应出现在只读工具集');
  assert.ok(!READONLY_TOOL_NAMES.includes('run_page_script'), 'R3 工具不应出现在只读工具集');
});
