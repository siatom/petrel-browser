'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const shared = require('../src/shared/agent-policy');
const { TOOL_META, TOOL_NAMES, getToolMeta, isKnownTool, READONLY_TOOL_NAMES, ALWAYS_CONFIRM_TOOLS } = require('../src/shared/agent-tool-meta');
const { TOKEN_BUDGET, TOKEN_BUDGET_BOUNDS } = require('../src/shared/agent-budget');
const {
  resolveActionDecision,
  resolveEgressDecision,
  resolveDecision,
  normalizeOrigin,
  actionGrantKey,
  egressGrantKey,
  POLICY_REASONS,
  DECISIONS,
  ACTION_RISK_LIST,
  EGRESS_LEVEL_LIST,
  L2_CATEGORIES,
  L3_KINDS,
  CONFIRM_SCOPES,
} = require('../src/main/agent-policy');
const {
  POLICY_SETTINGS_VERSION,
  POLICY_LOAD_ERROR_MESSAGE,
  defaultPolicySettings,
  normalizePolicySettings,
  loadPolicySettings,
  savePolicySettings,
  resetPolicySettings,
  matchSiteRule,
  setSiteRule,
  removeSiteRule,
  createSessionGrantStore,
} = require('../src/main/agent-policy-store');

const ORIGIN = 'https://example.com';
const ALL_MEMORY_SCOPES = [CONFIRM_SCOPES.ONCE, CONFIRM_SCOPES.SESSION_SITE, CONFIRM_SCOPES.SITE_RULE];

function toolsByRisk(risk) {
  return TOOL_NAMES.filter(name => TOOL_META[name].risk === risk);
}

function assertActionResultShape(result, tool) {
  assert.deepStrictEqual(
    Object.keys(result).sort(),
    ['action', 'dataLevel', 'reason', 'redactions', 'requires', 'risk', 'tool'],
    '动作判定返回结构应稳定：' + tool,
  );
  assert.strictEqual(result.tool, tool);
  assert.ok(DECISIONS && ['allow', 'redact', 'confirm', 'deny'].includes(result.action), 'action 非法：' + result.action);
  assert.ok(Object.values(POLICY_REASONS).includes(result.reason), 'reason 必须是契约原因码：' + result.reason);
  assert.ok(Array.isArray(result.redactions), 'redactions 必须是数组');
  assert.deepStrictEqual(result.redactions, [], '动作判定不得读取/脱敏内容，redactions 恒为空');
  assert.deepStrictEqual(Object.keys(result.requires).sort(), ['confirm', 'grantKey']);
  assert.ok(typeof result.requires.grantKey === 'string' && result.requires.grantKey.length > 0);
  if (result.requires.confirm) {
    assert.deepStrictEqual(Object.keys(result.requires.confirm).sort(), ['alwaysConfirm', 'persistable', 'scopes', 'templateKey']);
    assert.ok(Array.isArray(result.requires.confirm.scopes) && result.requires.confirm.scopes.length > 0);
    assert.strictEqual(typeof result.requires.confirm.alwaysConfirm, 'boolean');
    assert.strictEqual(typeof result.requires.confirm.persistable, 'boolean');
  }
}

function assertEgressResultShape(result, level) {
  assert.deepStrictEqual(
    Object.keys(result).sort(),
    ['action', 'categories', 'level', 'reason', 'redactions', 'requires'],
  );
  assert.strictEqual(result.level, level);
  assert.ok(['allow', 'redact', 'confirm', 'deny'].includes(result.action));
  assert.ok(Object.values(POLICY_REASONS).includes(result.reason));
  assert.ok(Array.isArray(result.categories));
  assert.ok(Array.isArray(result.redactions));
  assert.deepStrictEqual(Object.keys(result.requires).sort(), ['confirm', 'grantKey']);
  assert.ok(typeof result.requires.grantKey === 'string' && result.requires.grantKey.length > 0);
  if (result.requires.confirm) {
    assert.deepStrictEqual(Object.keys(result.requires.confirm).sort(), ['allowRaw', 'preview', 'scopes']);
    assert.strictEqual(typeof result.requires.confirm.allowRaw, 'boolean');
    assert.strictEqual(typeof result.requires.confirm.preview, 'boolean');
    assert.ok(Array.isArray(result.requires.confirm.scopes) && result.requires.confirm.scopes.length > 0);
  }
}

function testMetadataIntegrity() {
  // 44 个工具元数据完整（含 C2 get_tool_output、A5 capture_screenshot、A4 provider 工具与 A11 记忆工具），无“未分级”项。
  assert.strictEqual(TOOL_NAMES.length, 44);
  assert.strictEqual(Object.keys(TOOL_META).length, 44);
  const sideEffects = ['none', 'read', 'local-write', 'external', 'script', 'credential'];
  const durations = ['instant', 'fast', 'medium', 'slow', 'variable'];
  const tiers = ['tiny', 'small', 'medium', 'large'];
  for (const name of TOOL_NAMES) {
    const meta = TOOL_META[name];
    assert.strictEqual(meta.name, name, 'name 字段应与键一致：' + name);
    assert.ok(ACTION_RISK_LIST.includes(meta.risk), name + ' 缺少合法 risk');
    assert.ok(EGRESS_LEVEL_LIST.includes(meta.dataLevel), name + ' 缺少合法 dataLevel');
    assert.ok(sideEffects.includes(meta.sideEffects), name + ' sideEffects 非法');
    assert.ok(Array.isArray(meta.reads), name + ' reads 必须是数组');
    assert.strictEqual(typeof meta.alwaysConfirm, 'boolean', name + ' alwaysConfirm 必须是布尔值');
    assert.strictEqual(typeof meta.persistable, 'boolean', name + ' persistable 必须是布尔值');
    assert.ok(meta.confirmTemplate === null || (typeof meta.confirmTemplate === 'string' && meta.confirmTemplate.length > 0), name + ' confirmTemplate 非法');
    assert.ok(meta.outputProfile && typeof meta.outputProfile === 'object', name + ' 缺少 outputProfile');
    assert.ok(tiers.includes(meta.outputProfile.tier), name + ' outputProfile.tier 非法');
    assert.ok(Number.isFinite(meta.outputProfile.typicalChars) && meta.outputProfile.typicalChars > 0, name + ' typicalChars 非法');
    assert.ok(Number.isFinite(meta.outputProfile.maxChars) && meta.outputProfile.maxChars >= meta.outputProfile.typicalChars, name + ' maxChars 非法');
    assert.ok(durations.includes(meta.duration), name + ' duration 非法');
  }

  // 只读工具集合 = R0/R1；必确认集合 = R3 + fill_saved_login + delete_memory（A11 记忆删除不可逆，须逐次确认）。
  const expectedReadonly = TOOL_NAMES.filter(name => ['R0', 'R1'].includes(TOOL_META[name].risk));
  assert.deepStrictEqual([...READONLY_TOOL_NAMES].sort(), expectedReadonly.sort());
  const expectedAlways = [...toolsByRisk('R3'), 'fill_saved_login', 'delete_memory'].sort();
  assert.deepStrictEqual([...ALWAYS_CONFIRM_TOOLS].sort(), expectedAlways);
  assert.deepStrictEqual(toolsByRisk('R3').sort(), ['clear_history', 'delete_skill', 'navigate', 'run_page_script']);

  // ADR 边界工具归类固定（默认最严）。
  for (const name of ['click_element', 'type_text', 'open_tab', 'close_tab', 'page_history', 'set_security', 'fill_saved_login']) {
    assert.strictEqual(TOOL_META[name].risk, 'R2', name + ' 应归 R2');
  }
  assert.strictEqual(TOOL_META.set_security.dataLevel, 'L2');
  for (const name of ['scroll_page', 'switch_tab', 'open_panel', 'close_panel', 'zoom_page', 'set_theme', 'set_language', 'set_font', 'set_adblock', 'set_performance', 'set_bookmark_bar_mode']) {
    assert.strictEqual(TOOL_META[name].risk, 'R1', name + ' 应归 R1');
  }
  for (const name of ['navigate', 'run_page_script', 'clear_history', 'delete_skill']) {
    assert.strictEqual(TOOL_META[name].risk, 'R3', name + ' 应归 R3');
    assert.strictEqual(TOOL_META[name].persistable, false, name + ' 不可持久放行');
    assert.strictEqual(TOOL_META[name].alwaysConfirm, true, name + ' 必须每次确认');
  }
  assert.strictEqual(TOOL_META.fill_saved_login.risk, 'R2');
  assert.strictEqual(TOOL_META.fill_saved_login.alwaysConfirm, true);
  assert.strictEqual(TOOL_META.fill_saved_login.persistable, false);
  assert.strictEqual(TOOL_META.fill_saved_login.confirmTemplate, 'agent.confirm.fillSavedLogin');
}

function testToolsSyncWithAgentJs() {
  // P3/PF7：TOOLS / SYSTEM_PROMPT / 页面脚本已拆到按需加载的 src/main/agent-tools.js（agent.js 顶层不再内联大块 schema，
  // 避免启动冷加载承担 ~40KB 数据与模块解析）；这里改为读取拆分后的工具表，仍与元数据表一一对应校验。
  const agentSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'agent.js'), 'utf8');
  assert.ok(!agentSource.includes('const TOOLS = ['), 'agent.js 不应再在顶层内联 TOOLS（应由 agent-tools.js 按需加载）');
  const toolsSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'agent-tools.js'), 'utf8');
  const start = toolsSource.indexOf('const TOOLS = [');
  const end = toolsSource.indexOf('\n];', start);
  assert.ok(start >= 0 && end > start, '未能定位 agent-tools.js 的 TOOLS 定义');
  const block = toolsSource.slice(start, end);
  const names = [...block.matchAll(/^    name: '([^']+)'/gm)].map(match => match[1]);
  assert.strictEqual(names.length, 44, 'agent-tools.js TOOLS 应有 44 个工具');
  assert.deepStrictEqual([...names].sort(), [...TOOL_NAMES].sort(), 'agent.js TOOLS 与元数据表必须一一对应');
  for (const name of names) {
    assert.ok(isKnownTool(name), name + ' 未登记元数据');
    assert.ok(getToolMeta(name), name + ' getToolMeta 应返回元数据');
    assert.notStrictEqual(getToolMeta(name).risk, undefined);
  }
  assert.strictEqual(getToolMeta('not_registered'), null);
  assert.strictEqual(isKnownTool('not_registered'), false);
}

function testActionDecisionExhaustive() {
  const modes = [['strict', 'strict'], ['standard', 'standard'], [undefined, 'standard'], ['bogus', 'standard']];
  for (const name of TOOL_NAMES) {
    const meta = TOOL_META[name];
    for (const [inputMode, effectiveMode] of modes) {
      const result = resolveActionDecision({ tool: name, args: {}, mode: inputMode, origin: ORIGIN, siteRule: null, sessionGrant: null, incognito: false });
      assertActionResultShape(result, name);
      assert.strictEqual(result.risk, meta.risk);
      assert.strictEqual(result.dataLevel, meta.dataLevel);
      assert.strictEqual(result.requires.grantKey, `action:${name}:${ORIGIN}`);

      if (meta.alwaysConfirm) {
        // R3 与 fill_saved_login：恒确认、不可持久、只允许本次。
        assert.strictEqual(result.action, 'confirm', name + ' 必须确认');
        assert.strictEqual(result.reason, 'hard-rule', name + ' 应命中硬规则');
        assert.deepStrictEqual(result.requires.confirm, {
          templateKey: meta.confirmTemplate,
          alwaysConfirm: true,
          persistable: false,
          scopes: ['once'],
        });
        continue;
      }

      if (meta.risk === 'R0') {
        assert.strictEqual(result.action, 'allow', name + ' R0 应自动放行');
        assert.strictEqual(result.reason, 'tool-default');
        assert.strictEqual(result.requires.confirm, null);
        continue;
      }

      if (meta.risk === 'R1') {
        if (effectiveMode === 'strict') {
          assert.strictEqual(result.action, 'confirm', name + ' R1 严格模式应确认');
          assert.strictEqual(result.reason, 'strict-mode');
          assert.deepStrictEqual(result.requires.confirm, {
            templateKey: meta.confirmTemplate,
            alwaysConfirm: false,
            persistable: false,
            scopes: ['once'],
          });
        } else {
          assert.strictEqual(result.action, 'allow', name + ' R1 标准模式应自动');
          assert.strictEqual(result.reason, 'tool-default');
          assert.strictEqual(result.requires.confirm, null);
        }
        continue;
      }

      // R2（非 alwaysConfirm）
      assert.strictEqual(meta.risk, 'R2');
      assert.strictEqual(result.action, 'confirm', name + ' R2 必须确认');
      if (effectiveMode === 'strict') {
        assert.strictEqual(result.reason, 'strict-mode');
        assert.deepStrictEqual(result.requires.confirm, {
          templateKey: meta.confirmTemplate,
          alwaysConfirm: false,
          persistable: false,
          scopes: ['once'],
        });
      } else {
        assert.strictEqual(result.reason, 'tool-default');
        assert.deepStrictEqual(result.requires.confirm, {
          templateKey: meta.confirmTemplate,
          alwaysConfirm: false,
          persistable: meta.persistable,
          scopes: meta.persistable ? ALL_MEMORY_SCOPES : ['once'],
        });
      }
    }
  }

  // 缺省入参：mode 缺省 standard。
  assert.strictEqual(resolveActionDecision({ tool: 'set_theme' }).action, 'allow');
  assert.strictEqual(resolveActionDecision({ tool: 'set_theme' }).reason, 'tool-default');
  assert.strictEqual(resolveActionDecision({ tool: 'set_theme' }).requires.grantKey, 'action:set_theme:*');
  // 显式 strict 下 R1 收紧为确认。
  assert.strictEqual(resolveActionDecision({ tool: 'set_theme', mode: 'strict' }).action, 'confirm');
  assert.strictEqual(resolveActionDecision({ tool: 'set_theme', mode: 'strict' }).reason, 'strict-mode');
  // R0 缺省允许，无 origin 时 grantKey 带 '*'。
  const readPage = resolveActionDecision({ tool: 'read_page' });
  assert.strictEqual(readPage.action, 'allow');
  assert.strictEqual(readPage.requires.grantKey, 'action:read_page:*');
  // fill_saved_login 提交仍逐次确认。
  const fillSubmit = resolveActionDecision({ tool: 'fill_saved_login', args: { submit: true }, mode: 'standard', origin: ORIGIN });
  assert.strictEqual(fillSubmit.action, 'confirm');
  assert.strictEqual(fillSubmit.reason, 'hard-rule');
  assert.deepStrictEqual(fillSubmit.requires.confirm.scopes, ['once']);
  // 未知工具一律拒绝。
  for (const unknown of ['not_a_tool', '', 'toString', '__proto__', 'constructor', undefined, null, 42]) {
    const result = resolveActionDecision({ tool: unknown, mode: 'standard', runtimeMode: 'readonly' });
    assert.strictEqual(result.action, 'deny');
    assert.strictEqual(result.reason, 'unknown-tool');
    assert.strictEqual(result.risk, null);
    assert.strictEqual(result.dataLevel, null);
    assert.strictEqual(result.requires.confirm, null);
    assert.strictEqual(result.requires.grantKey, null);
    assert.strictEqual(result.tool, typeof unknown === 'string' ? unknown : '');
  }
  assert.strictEqual(resolveActionDecision().action, 'deny');
  assert.strictEqual(resolveActionDecision().reason, 'unknown-tool');
}

function testRuntimeReadonly() {
  for (const name of TOOL_NAMES) {
    const meta = TOOL_META[name];
    for (const mode of ['strict', 'standard']) {
      for (const incognito of [false, true]) {
        const result = resolveActionDecision({
          tool: name,
          mode,
          runtimeMode: 'readonly',
          incognito,
          origin: ORIGIN,
          siteRule: { action: 'allow' },
          sessionGrant: { tool: name, origin: ORIGIN, scope: 'session-site' },
        });
        assertActionResultShape(result, name);
        if (meta.risk === 'R2' || meta.risk === 'R3') {
          assert.strictEqual(result.action, 'deny', name + ' 只读模式必须拒绝 R2/R3');
          assert.strictEqual(result.reason, 'runtime-mode');
          assert.strictEqual(result.requires.confirm, null);
        } else {
          assert.strictEqual(result.action, 'allow', name + ' 只读模式应自动允许 R0/R1');
          assert.strictEqual(result.reason, 'runtime-mode');
          assert.strictEqual(result.requires.confirm, null);
        }
      }
    }
  }
  // 只读模式 R1 不受 strict 影响；R2/R3 不可被站点/会话放行。
  assert.strictEqual(resolveActionDecision({ tool: 'set_theme', mode: 'strict', runtimeMode: 'readonly' }).action, 'allow');
  assert.strictEqual(resolveActionDecision({ tool: 'navigate', mode: 'standard', runtimeMode: 'readonly', siteRule: 'allow' }).action, 'deny');
  // 只读模式站点显式 deny 仍生效（拒绝任何工具）。
  const denied = resolveActionDecision({ tool: 'read_page', mode: 'standard', runtimeMode: 'readonly', origin: ORIGIN, siteRule: { action: 'deny' } });
  assert.strictEqual(denied.action, 'deny');
  assert.strictEqual(denied.reason, 'site-rule');
  // runtimeMode 非法回退 standard。
  assert.strictEqual(resolveActionDecision({ tool: 'set_theme', mode: 'standard', runtimeMode: 'weird' }).action, 'allow');
}

function testActionPriority() {
  const grantFor = (tool, extra) => ({ tool, origin: ORIGIN, scope: 'session-site', ...(extra || {}) });

  // 硬规则：R3 与 fill_saved_login 不可被站点规则/会话授权放行（任意模式）。
  for (const tool of [...toolsByRisk('R3'), 'fill_saved_login']) {
    for (const mode of ['strict', 'standard']) {
      for (const siteRule of [{ action: 'allow' }, { tools: { [tool]: 'allow' } }, { action: 'confirm' }, 'allow']) {
        const result = resolveActionDecision({ tool, mode, origin: ORIGIN, siteRule, sessionGrant: grantFor(tool) });
        assert.strictEqual(result.action, 'confirm', tool + ' 不能被站点规则放行');
        assert.strictEqual(result.reason, 'hard-rule');
        assert.strictEqual(result.requires.confirm.alwaysConfirm, true);
        assert.strictEqual(result.requires.confirm.persistable, false);
        assert.deepStrictEqual(result.requires.confirm.scopes, ['once']);
      }
    }
  }

  // 严格模式：R1 默认确认，站点/会话放行均不生效。
  for (const siteRule of [{ action: 'allow' }, { tools: { set_theme: 'allow' } }, { action: 'confirm' }, 'allow']) {
    const result = resolveActionDecision({ tool: 'set_theme', mode: 'strict', origin: ORIGIN, siteRule, sessionGrant: grantFor('set_theme') });
    assert.strictEqual(result.action, 'confirm');
    assert.strictEqual(result.reason, 'strict-mode');
    assert.deepStrictEqual(result.requires.confirm.scopes, ['once']);
    assert.strictEqual(result.requires.confirm.persistable, false);
  }
  // 严格模式 R2 不被站点/会话放行。
  for (const siteRule of [{ action: 'allow' }, { tools: { click_element: 'allow' } }, 'allow']) {
    const result = resolveActionDecision({ tool: 'click_element', mode: 'strict', origin: ORIGIN, siteRule, sessionGrant: grantFor('click_element') });
    assert.strictEqual(result.action, 'confirm');
    assert.strictEqual(result.reason, 'strict-mode');
    assert.strictEqual(result.requires.confirm.persistable, false);
    assert.deepStrictEqual(result.requires.confirm.scopes, ['once']);
  }

  // 站点显式 deny：对任何工具生效，且优先于默认放行与站点 allow。
  for (const tool of ['read_page', 'set_theme', 'scroll_page', 'click_element', 'type_text', 'navigate', 'fill_saved_login']) {
    for (const mode of ['strict', 'standard']) {
      const siteWide = resolveActionDecision({ tool, mode, origin: ORIGIN, siteRule: { action: 'deny' } });
      assert.strictEqual(siteWide.action, 'deny', tool + ' 站点 deny 应生效');
      assert.strictEqual(siteWide.reason, 'site-rule');
      assert.strictEqual(siteWide.requires.confirm, null);
      const perTool = resolveActionDecision({ tool, mode, origin: ORIGIN, siteRule: { tools: { [tool]: 'deny' } } });
      assert.strictEqual(perTool.action, 'deny', tool + ' 单工具 deny 应生效');
      assert.strictEqual(perTool.reason, 'site-rule');
      const stringRule = resolveActionDecision({ tool, mode, origin: ORIGIN, siteRule: 'deny' });
      assert.strictEqual(stringRule.action, 'deny');
    }
  }
  // 单工具规则优先于站点级规则。
  const perToolAllow = resolveActionDecision({
    tool: 'click_element', mode: 'standard', origin: ORIGIN,
    siteRule: { action: 'deny', tools: { click_element: 'allow' } },
  });
  assert.strictEqual(perToolAllow.action, 'allow');
  assert.strictEqual(perToolAllow.reason, 'site-rule');
  const perToolDeny = resolveActionDecision({
    tool: 'click_element', mode: 'standard', origin: ORIGIN,
    siteRule: { action: 'allow', tools: { click_element: 'deny' } },
  });
  assert.strictEqual(perToolDeny.action, 'deny');
  assert.strictEqual(perToolDeny.reason, 'site-rule');
  // 针对其他工具的站点规则不影响本工具。
  const otherTool = resolveActionDecision({
    tool: 'type_text', mode: 'standard', origin: ORIGIN,
    siteRule: { tools: { click_element: 'allow' } },
  });
  assert.strictEqual(otherTool.action, 'confirm');
  assert.strictEqual(otherTool.reason, 'tool-default');

  // 标准模式：站点规则覆盖 R1/R2（allow / confirm）。
  const r1SiteAllow = resolveActionDecision({ tool: 'scroll_page', mode: 'standard', origin: ORIGIN, siteRule: { action: 'allow' } });
  assert.strictEqual(r1SiteAllow.action, 'allow');
  assert.strictEqual(r1SiteAllow.reason, 'site-rule');
  const r1SiteConfirm = resolveActionDecision({ tool: 'scroll_page', mode: 'standard', origin: ORIGIN, siteRule: { action: 'confirm' } });
  assert.strictEqual(r1SiteConfirm.action, 'confirm');
  assert.strictEqual(r1SiteConfirm.reason, 'site-rule');
  assert.strictEqual(r1SiteConfirm.requires.confirm.persistable, true);
  assert.deepStrictEqual(r1SiteConfirm.requires.confirm.scopes, ALL_MEMORY_SCOPES);
  const r2SiteAllow = resolveActionDecision({ tool: 'click_element', mode: 'standard', origin: ORIGIN, siteRule: { action: 'allow' } });
  assert.strictEqual(r2SiteAllow.action, 'allow');
  assert.strictEqual(r2SiteAllow.reason, 'site-rule');
  assert.strictEqual(r2SiteAllow.requires.confirm, null);
  const r2SiteConfirm = resolveActionDecision({ tool: 'click_element', mode: 'standard', origin: ORIGIN, siteRule: { action: 'confirm' } });
  assert.strictEqual(r2SiteConfirm.action, 'confirm');
  assert.strictEqual(r2SiteConfirm.reason, 'site-rule');
  assert.strictEqual(r2SiteConfirm.requires.confirm.persistable, true);
  assert.deepStrictEqual(r2SiteConfirm.requires.confirm.scopes, ALL_MEMORY_SCOPES);

  // 会话授权：标准模式 + persistable + R1/R2 + 匹配 tool/origin/scope + 非无痕 → allow。
  for (const scope of ['session-site', 'site-rule', undefined]) {
    const result = resolveActionDecision({
      tool: 'click_element', mode: 'standard', origin: ORIGIN,
      sessionGrant: { tool: 'click_element', origin: ORIGIN, scope },
    });
    assert.strictEqual(result.action, 'allow', '会话授权应放行 R2：' + scope);
    assert.strictEqual(result.reason, 'session-grant');
    assert.strictEqual(result.requires.confirm, null);
  }
  const r1Grant = resolveActionDecision({ tool: 'set_theme', mode: 'standard', origin: ORIGIN, sessionGrant: grantFor('set_theme') });
  assert.strictEqual(r1Grant.action, 'allow');
  assert.strictEqual(r1Grant.reason, 'session-grant');
  const wildcardGrant = resolveActionDecision({ tool: 'click_element', mode: 'standard', origin: ORIGIN, sessionGrant: { tool: 'click_element', origin: '*', scope: 'session-site' } });
  assert.strictEqual(wildcardGrant.action, 'allow');
  assert.strictEqual(wildcardGrant.reason, 'session-grant');
  const originSlashGrant = resolveActionDecision({ tool: 'click_element', mode: 'standard', origin: 'https://EXAMPLE.com:443/path', sessionGrant: { tool: 'click_element', origin: 'HTTPS://example.com/', scope: 'session-site' } });
  assert.strictEqual(originSlashGrant.action, 'allow');
  assert.strictEqual(originSlashGrant.reason, 'session-grant');

  // 会话授权不生效：scope=once / tool 不匹配 / origin 不匹配 / origin 缺失 / 无 origin。
  const notGranted = [
    { tool: 'click_element', origin: ORIGIN, scope: 'once' },
    { tool: 'type_text', origin: ORIGIN, scope: 'session-site' },
    { tool: 'click_element', origin: 'https://other.com', scope: 'session-site' },
    { tool: 'click_element', origin: 'ftp://example.com', scope: 'session-site' },
    { origin: ORIGIN, scope: 'session-site' },
    { tool: 'click_element', scope: 'session-site' },
  ];
  for (const sessionGrant of notGranted) {
    const result = resolveActionDecision({ tool: 'click_element', mode: 'standard', origin: ORIGIN, sessionGrant });
    assert.strictEqual(result.action, 'confirm', '会话授权不应命中：' + JSON.stringify(sessionGrant));
    assert.strictEqual(result.reason, 'tool-default');
  }
  // 会话授权的 kind 必须匹配。
  assert.strictEqual(
    resolveActionDecision({ tool: 'click_element', mode: 'standard', origin: ORIGIN, sessionGrant: { tool: 'click_element', origin: ORIGIN, scope: 'session-site', kind: 'egress' } }).action,
    'confirm',
  );
  assert.strictEqual(
    resolveActionDecision({ tool: 'click_element', mode: 'standard', origin: ORIGIN, sessionGrant: { tool: 'click_element', origin: ORIGIN, scope: 'session-site', kind: 'action' } }).action,
    'allow',
  );
  // 站点规则优先级高于会话授权。
  const siteWins = resolveActionDecision({
    tool: 'click_element', mode: 'standard', origin: ORIGIN,
    siteRule: { action: 'confirm' }, sessionGrant: grantFor('click_element'),
  });
  assert.strictEqual(siteWins.action, 'confirm');
  assert.strictEqual(siteWins.reason, 'site-rule');
  const siteAllowWins = resolveActionDecision({
    tool: 'click_element', mode: 'standard', origin: ORIGIN,
    siteRule: { action: 'allow' }, sessionGrant: grantFor('click_element'),
  });
  assert.strictEqual(siteAllowWins.action, 'allow');
  assert.strictEqual(siteAllowWins.reason, 'site-rule');
  // R0/R3/fill_saved_login 不使用会话授权。
  assert.strictEqual(resolveActionDecision({ tool: 'read_page', mode: 'standard', origin: ORIGIN, sessionGrant: grantFor('read_page') }).reason, 'tool-default');
  assert.strictEqual(resolveActionDecision({ tool: 'navigate', mode: 'standard', origin: ORIGIN, sessionGrant: grantFor('navigate') }).reason, 'hard-rule');
  assert.strictEqual(resolveActionDecision({ tool: 'fill_saved_login', mode: 'standard', origin: ORIGIN, sessionGrant: grantFor('fill_saved_login') }).reason, 'hard-rule');
  // 严格模式/只读模式不使用会话授权。
  assert.strictEqual(resolveActionDecision({ tool: 'click_element', mode: 'strict', origin: ORIGIN, sessionGrant: grantFor('click_element') }).reason, 'strict-mode');
  assert.strictEqual(resolveActionDecision({ tool: 'click_element', mode: 'standard', runtimeMode: 'readonly', origin: ORIGIN, sessionGrant: grantFor('click_element') }).reason, 'runtime-mode');

  // 无痕：忽略站点/会话放行，确认只允许本次。
  for (const siteRule of [null, { action: 'allow' }, 'allow', { action: 'confirm' }]) {
    const r2 = resolveActionDecision({ tool: 'click_element', mode: 'standard', incognito: true, origin: ORIGIN, siteRule, sessionGrant: grantFor('click_element') });
    assert.strictEqual(r2.action, 'confirm', '无痕下 R2 恒确认');
    assert.strictEqual(r2.reason, 'incognito');
    assert.strictEqual(r2.requires.confirm.alwaysConfirm, false);
    assert.strictEqual(r2.requires.confirm.persistable, false);
    assert.deepStrictEqual(r2.requires.confirm.scopes, ['once']);
  }
  const incognitoStrictR2 = resolveActionDecision({ tool: 'click_element', mode: 'strict', incognito: true, origin: ORIGIN, siteRule: 'allow', sessionGrant: grantFor('click_element') });
  assert.strictEqual(incognitoStrictR2.action, 'confirm');
  assert.strictEqual(incognitoStrictR2.reason, 'incognito');
  assert.deepStrictEqual(incognitoStrictR2.requires.confirm.scopes, ['once']);
  const incognitoR1Allow = resolveActionDecision({ tool: 'set_theme', mode: 'standard', incognito: true, origin: ORIGIN, siteRule: 'allow', sessionGrant: grantFor('set_theme') });
  assert.strictEqual(incognitoR1Allow.action, 'allow');
  assert.strictEqual(incognitoR1Allow.reason, 'tool-default');
  const incognitoR1Confirm = resolveActionDecision({ tool: 'set_theme', mode: 'standard', incognito: true, origin: ORIGIN, siteRule: { action: 'confirm' } });
  assert.strictEqual(incognitoR1Confirm.action, 'confirm');
  assert.strictEqual(incognitoR1Confirm.reason, 'site-rule');
  assert.deepStrictEqual(incognitoR1Confirm.requires.confirm.scopes, ['once']);
  assert.strictEqual(incognitoR1Confirm.requires.confirm.persistable, false);
  const incognitoStrictR1 = resolveActionDecision({ tool: 'set_theme', mode: 'strict', incognito: true, origin: ORIGIN });
  assert.strictEqual(incognitoStrictR1.action, 'confirm');
  assert.strictEqual(incognitoStrictR1.reason, 'strict-mode');
  assert.deepStrictEqual(incognitoStrictR1.requires.confirm.scopes, ['once']);
  const incognitoR0 = resolveActionDecision({ tool: 'read_page', mode: 'standard', incognito: true, origin: ORIGIN });
  assert.strictEqual(incognitoR0.action, 'allow');
  assert.strictEqual(incognitoR0.requires.confirm, null);
  // 无痕下站点显式 deny 仍生效（拒绝不是放行）。
  const incognitoDeny = resolveActionDecision({ tool: 'click_element', mode: 'standard', incognito: true, origin: ORIGIN, siteRule: { action: 'deny' } });
  assert.strictEqual(incognitoDeny.action, 'deny');
  assert.strictEqual(incognitoDeny.reason, 'site-rule');

  // origin 归一化：完整 URL/大小写/末尾斜杠归一为 origin。
  assert.strictEqual(normalizeOrigin('HTTPS://Example.COM:443/path?q=1#h'), 'https://example.com');
  assert.strictEqual(normalizeOrigin('http://example.com:8080/'), 'http://example.com:8080');
  assert.strictEqual(normalizeOrigin('https://example.com/'), 'https://example.com');
  for (const bad of ['file:///c:/x', 'javascript:alert(1)', 'chrome://settings', 'about:blank', 'https://user:pass@example.com', 'not a url', '', null, 42]) {
    assert.strictEqual(normalizeOrigin(bad), null, '非法 origin 应返回 null：' + String(bad));
  }
  assert.strictEqual(
    resolveActionDecision({ tool: 'click_element', mode: 'standard', origin: 'HTTPS://Example.COM/page' }).requires.grantKey,
    'action:click_element:https://example.com',
  );
}

function testEgressDecision() {
  // L0：任何模式/无痕/只读/站点规则都直发。
  for (const opts of [{}, { mode: 'strict' }, { mode: 'standard', incognito: true }, { runtimeMode: 'readonly', mode: 'strict' }, { siteRule: { egress: 'confirm' } }]) {
    const result = resolveEgressDecision({ level: 'L0', categories: [], origin: ORIGIN, ...opts });
    assertEgressResultShape(result, 'L0');
    assert.strictEqual(result.action, 'allow');
    assert.strictEqual(result.reason, 'tool-default');
    assert.strictEqual(result.requires.confirm, null);
    assert.deepStrictEqual(result.redactions, []);
    assert.strictEqual(result.requires.grantKey, 'egress:L0:' + ORIGIN);
  }

  // L1：默认直发（strict/incognito 仍 allow）；站点规则可升为 confirm（收紧，无痕/严格下也保持收紧）。
  for (const opts of [{}, { mode: 'strict' }, { mode: 'standard' }, { mode: 'strict', incognito: true }, { runtimeMode: 'readonly' }]) {
    const result = resolveEgressDecision({ level: 'L1', categories: [], origin: ORIGIN, ...opts });
    assertEgressResultShape(result, 'L1');
    assert.strictEqual(result.action, 'allow', 'L1 默认应放行');
    assert.strictEqual(result.reason, 'tool-default');
    assert.strictEqual(result.requires.confirm, null);
  }
  for (const opts of [{}, { mode: 'strict' }, { mode: 'standard', incognito: true }]) {
    const result = resolveEgressDecision({ level: 'L1', categories: [], origin: ORIGIN, siteRule: { egress: 'confirm' }, ...opts });
    assert.strictEqual(result.action, 'confirm', 'L1 站点规则应升为确认');
    assert.strictEqual(result.reason, 'site-rule');
    assert.deepStrictEqual(result.requires.confirm, { scopes: ['once'], allowRaw: true, preview: true });
  }
  assert.strictEqual(resolveEgressDecision({ level: 'L1', origin: ORIGIN, siteRule: { egress: 'allow' } }).reason, 'tool-default');
  // egress 不支持 deny，非法值被忽略。
  assert.strictEqual(resolveEgressDecision({ level: 'L1', origin: ORIGIN, siteRule: { egress: 'deny' } }).action, 'allow');

  // L2 标准模式默认确认：可原样、可记忆（本会话/站点规则）。
  const l2Standard = resolveEgressDecision({ level: 'L2', categories: ['formValues'], mode: 'standard', origin: ORIGIN });
  assertEgressResultShape(l2Standard, 'L2');
  assert.strictEqual(l2Standard.action, 'confirm');
  assert.strictEqual(l2Standard.reason, 'tool-default');
  assert.deepStrictEqual(l2Standard.categories, ['formValues']);
  assert.deepStrictEqual(l2Standard.redactions, []);
  assert.deepStrictEqual(l2Standard.requires.confirm, { scopes: ALL_MEMORY_SCOPES, allowRaw: true, preview: true });
  assert.strictEqual(l2Standard.requires.grantKey, 'egress:L2:' + ORIGIN);

  // 缺省 mode 为 standard：L2 默认确认，可原样、可记忆。
  for (const opts of [{}, { mode: 'standard' }, { mode: 'bogus' }]) {
    const result = resolveEgressDecision({ level: 'L2', categories: ['network'], origin: ORIGIN, ...opts });
    assert.strictEqual(result.action, 'confirm');
    assert.strictEqual(result.reason, 'tool-default');
    assert.deepStrictEqual(result.requires.confirm, { scopes: ALL_MEMORY_SCOPES, allowRaw: true, preview: true });
  }
  // strict 强制逐次确认且只能发脱敏版。
  {
    const result = resolveEgressDecision({ level: 'L2', categories: ['network'], mode: 'strict', origin: ORIGIN });
    assert.strictEqual(result.action, 'confirm');
    assert.strictEqual(result.reason, 'strict-mode');
    assert.deepStrictEqual(result.requires.confirm, { scopes: ['once'], allowRaw: false, preview: true });
  }
  // 严格模式忽略站点/会话放行；站点 confirm 也不降低为更松等级（仍 strict-mode + 仅本次）。
  for (const siteRule of [{ egress: 'allow' }, 'allow', { egress: 'confirm' }]) {
    const result = resolveEgressDecision({
      level: 'L2', categories: ['formValues'], mode: 'strict', origin: ORIGIN, siteRule,
      sessionGrant: { origin: ORIGIN, scope: 'session-site', kind: 'egress' },
    });
    assert.strictEqual(result.action, 'confirm', '严格模式不可被站点/会话放行');
    assert.strictEqual(result.reason, 'strict-mode');
    assert.deepStrictEqual(result.requires.confirm, { scopes: ['once'], allowRaw: false, preview: true });
  }
  // 无痕：强制逐次确认、只能脱敏版、忽略站点/会话放行、scopes 仅 once。
  for (const siteRule of [null, { egress: 'allow' }, 'allow']) {
    const result = resolveEgressDecision({
      level: 'L2', categories: ['formValues'], mode: 'standard', incognito: true, origin: ORIGIN, siteRule,
      sessionGrant: { origin: ORIGIN, scope: 'session-site', kind: 'egress' },
    });
    assert.strictEqual(result.action, 'confirm', '无痕下 L2 强制确认');
    assert.strictEqual(result.reason, 'incognito');
    assert.deepStrictEqual(result.requires.confirm, { scopes: ['once'], allowRaw: false, preview: true });
  }
  const incognitoStrict = resolveEgressDecision({ level: 'L2', mode: 'strict', incognito: true, origin: ORIGIN });
  assert.strictEqual(incognitoStrict.reason, 'incognito');
  assert.strictEqual(incognitoStrict.requires.confirm.allowRaw, false);

  // 标准模式：站点 allow 或会话授权可放行 L2。
  const l2SiteAllow = resolveEgressDecision({ level: 'L2', categories: ['formValues'], mode: 'standard', origin: ORIGIN, siteRule: { egress: 'allow' } });
  assert.strictEqual(l2SiteAllow.action, 'allow');
  assert.strictEqual(l2SiteAllow.reason, 'site-rule');
  assert.strictEqual(l2SiteAllow.requires.confirm, null);
  const l2SiteConfirm = resolveEgressDecision({ level: 'L2', categories: ['formValues'], mode: 'standard', origin: ORIGIN, siteRule: { egress: 'confirm' } });
  assert.strictEqual(l2SiteConfirm.action, 'confirm');
  assert.strictEqual(l2SiteConfirm.reason, 'site-rule');
  assert.deepStrictEqual(l2SiteConfirm.requires.confirm, { scopes: ALL_MEMORY_SCOPES, allowRaw: true, preview: true });
  const l2Grant = resolveEgressDecision({
    level: 'L2', categories: ['formValues'], mode: 'standard', origin: ORIGIN,
    sessionGrant: { origin: ORIGIN, scope: 'session-site', kind: 'egress' },
  });
  assert.strictEqual(l2Grant.action, 'allow');
  assert.strictEqual(l2Grant.reason, 'session-grant');
  assert.strictEqual(l2Grant.requires.confirm, null);
  const l2WildcardGrant = resolveEgressDecision({
    level: 'L2', mode: 'standard', origin: ORIGIN,
    sessionGrant: { origin: '*', scope: 'site-rule', kind: 'egress', level: 'L2' },
  });
  assert.strictEqual(l2WildcardGrant.action, 'allow');
  assert.strictEqual(l2WildcardGrant.reason, 'session-grant');
  // 会话授权不匹配：level 不同 / kind=action / scope=once / origin 不同。
  for (const sessionGrant of [
    { origin: ORIGIN, scope: 'session-site', kind: 'egress', level: 'L1' },
    { origin: ORIGIN, scope: 'session-site', kind: 'action' },
    { origin: ORIGIN, scope: 'once', kind: 'egress' },
    { origin: 'https://other.com', scope: 'session-site', kind: 'egress' },
  ]) {
    const result = resolveEgressDecision({ level: 'L2', mode: 'standard', origin: ORIGIN, sessionGrant });
    assert.strictEqual(result.action, 'confirm', '会话授权不应命中：' + JSON.stringify(sessionGrant));
    assert.strictEqual(result.reason, 'tool-default');
  }
  // 站点规则优先级高于会话授权。
  const egressSiteWins = resolveEgressDecision({
    level: 'L2', mode: 'standard', origin: ORIGIN,
    siteRule: { egress: 'allow' }, sessionGrant: { origin: ORIGIN, scope: 'session-site', kind: 'egress' },
  });
  assert.strictEqual(egressSiteWins.reason, 'site-rule');

  // 类别开关关闭 → 拒绝，且不可被站点/会话/运行模式放行。
  for (const opts of [{}, { mode: 'standard' }, { mode: 'strict' }, { mode: 'standard', incognito: true }, { mode: 'standard', runtimeMode: 'readonly' }]) {
    const result = resolveEgressDecision({
      level: 'L2', categories: ['formValues', 'network'], switches: { formValues: false }, origin: ORIGIN,
      siteRule: { egress: 'allow' }, sessionGrant: { origin: ORIGIN, scope: 'session-site', kind: 'egress' }, ...opts,
    });
    assertEgressResultShape(result, 'L2');
    assert.strictEqual(result.action, 'deny', '类别开关关闭应拒绝');
    assert.strictEqual(result.reason, 'tool-default');
    assert.strictEqual(result.requires.confirm, null);
    assert.deepStrictEqual(result.categories, ['formValues', 'network']);
    assert.deepStrictEqual(result.redactions, []);
  }
  // 仅命中开启的类别 / 仅开关===false 才拒绝 / 未命中开关不影响。
  assert.strictEqual(
    resolveEgressDecision({ level: 'L2', categories: ['network'], switches: { formValues: false }, mode: 'standard' }).action,
    'confirm',
  );
  assert.strictEqual(
    resolveEgressDecision({ level: 'L2', categories: ['formValues'], switches: { formValues: true }, mode: 'standard' }).action,
    'confirm',
  );
  assert.strictEqual(
    resolveEgressDecision({ level: 'L2', categories: [], switches: { formValues: false }, mode: 'standard' }).action,
    'confirm',
  );
  assert.strictEqual(
    resolveEgressDecision({ level: 'L2', categories: ['formValues'], switches: { formValues: 0 }, mode: 'standard' }).action,
    'confirm',
  );

  // readonly：L2 拒绝（拒绝优先于确认与站点/会话放行），L1/L0 允许，L3 脱敏。
  for (const mode of ['strict', 'standard']) {
    const result = resolveEgressDecision({ level: 'L2', categories: ['formValues'], mode, runtimeMode: 'readonly', origin: ORIGIN, siteRule: { egress: 'allow' } });
    assert.strictEqual(result.action, 'deny');
    assert.strictEqual(result.reason, 'runtime-mode');
    assert.strictEqual(result.requires.confirm, null);
  }
  assert.strictEqual(resolveEgressDecision({ level: 'L2', categories: ['formValues'], mode: 'standard', runtimeMode: 'readonly', incognito: true }).reason, 'runtime-mode');
  assert.strictEqual(resolveEgressDecision({ level: 'L1', runtimeMode: 'readonly' }).action, 'allow');

  // L3：硬规则，恒为本地脱敏后放行，不可覆盖，无原样发送路径。
  for (const opts of [
    {}, { mode: 'strict' }, { mode: 'standard' }, { mode: 'standard', incognito: true },
    { runtimeMode: 'readonly' }, { mode: 'standard', siteRule: { egress: 'allow' } },
    { mode: 'standard', siteRule: { egress: 'confirm' } }, { mode: 'standard', siteRule: 'allow' },
    { mode: 'standard', switches: { formValues: false }, categories: ['formValues'] },
    { mode: 'standard', sessionGrant: { origin: ORIGIN, scope: 'session-site', kind: 'egress' } },
  ]) {
    const result = resolveEgressDecision({ level: 'L3', categories: ['savedUsernames'], origin: ORIGIN, ...opts });
    assertEgressResultShape(result, 'L3');
    assert.strictEqual(result.action, 'redact', 'L3 必须脱敏放行');
    assert.strictEqual(result.reason, 'hard-rule');
    assert.strictEqual(result.requires.confirm, null, 'L3 不提供原样发送/确认路径');
    assert.deepStrictEqual(result.redactions, [...L3_KINDS]);
    for (const kind of ['password', 'cookie', 'authorization', 'token', 'apikey', 'privateKey', 'idNumber', 'bankCard', 'otherSiteData']) {
      assert.ok(result.redactions.includes(kind), 'L3 redactions 应包含 ' + kind);
    }
    assert.ok(!result.requires.confirm || result.requires.confirm.allowRaw !== true, 'L3 allowRaw 永不为 true');
    assert.strictEqual(result.requires.grantKey, 'egress:L3:' + ORIGIN);
  }

  // 未知/缺失等级按 L2 保守处理；类别归一化去重、过滤非法值。
  for (const level of [undefined, null, '', 'L9', 'L2 ', 2]) {
    const result = resolveEgressDecision({ level, mode: 'strict', origin: ORIGIN });
    assert.strictEqual(result.level, 'L2');
    assert.strictEqual(result.action, 'confirm');
    assert.strictEqual(result.requires.confirm.allowRaw, false);
  }
  assert.deepStrictEqual(
    resolveEgressDecision({ level: 'L2', categories: ['formValues', 'formValues', 42, '', ' network ', null], mode: 'standard' }).categories,
    ['formValues', 'network'],
  );
  assert.deepStrictEqual(resolveEgressDecision({ level: 'L2', categories: 'formValues', mode: 'standard' }).categories, []);
  assert.deepStrictEqual(resolveEgressDecision({ level: 'L3', categories: ['formValues'], origin: ORIGIN }).categories, ['formValues']);

  // 全部 L2 类别在默认开关下都是 confirm（不会误拒）。
  const allCategories = resolveEgressDecision({ level: 'L2', categories: [...L2_CATEGORIES], mode: 'standard', origin: ORIGIN, switches: defaultPolicySettings().switches });
  assert.strictEqual(allCategories.action, 'confirm');
  assert.strictEqual(allCategories.categories.length, L2_CATEGORIES.length);
}

function testResolveDecisionDispatch() {
  assert.strictEqual(resolveDecision({ tool: 'read_page', mode: 'strict' }).action, 'allow');
  assert.strictEqual(resolveDecision({ kind: 'action', tool: 'set_theme', mode: 'strict' }).action, 'confirm');
  const egress = resolveDecision({ kind: 'egress', level: 'L0', origin: ORIGIN });
  assert.strictEqual(egress.action, 'allow');
  assert.strictEqual(egress.level, 'L0');
  assert.strictEqual(resolveDecision({ kind: 'egress', level: 'L3', origin: ORIGIN }).action, 'redact');
  assert.strictEqual(resolveDecision({ kind: 'egress', level: 'L2', mode: 'standard' }).reason, 'tool-default');
  assert.strictEqual(resolveDecision({ tool: 'nope' }).reason, 'unknown-tool');
  assert.strictEqual(resolveDecision().reason, 'unknown-tool');
  assert.strictEqual(resolveDecision(null).reason, 'unknown-tool');

  // 授权 key 辅助。
  assert.strictEqual(actionGrantKey('click_element', 'https://Example.com/page'), 'action:click_element:https://example.com');
  assert.strictEqual(actionGrantKey('read_page', null), 'action:read_page:*');
  assert.strictEqual(egressGrantKey('L2', 'https://example.com/x'), 'egress:L2:https://example.com');
  assert.strictEqual(egressGrantKey('bogus', null), 'egress:L2:*');

  // 契约常量再导出。
  assert.strictEqual(DECISIONS, shared.DECISIONS);
  assert.strictEqual(POLICY_REASONS, shared.POLICY_REASONS);
  assert.strictEqual(L2_CATEGORIES, shared.L2_CATEGORIES);
  assert.strictEqual(L3_KINDS, shared.L3_KINDS);
}

function testStoreDefaultsAndNormalize() {
  const defaults = defaultPolicySettings();
  assert.strictEqual(POLICY_SETTINGS_VERSION, 1);
  assert.strictEqual(defaults.version, 1);
  assert.strictEqual(defaults.mode, 'standard', '默认应为标准模式');
  assert.deepStrictEqual(Object.keys(defaults.switches).sort(), [...L2_CATEGORIES].sort());
  for (const category of L2_CATEGORIES) assert.strictEqual(defaults.switches[category], true);
  assert.deepStrictEqual(defaults.siteRules, {});
  assert.deepStrictEqual(defaults.budgets, { taskMaxInputTokens: TOKEN_BUDGET.task.defaultMaxInputTokens });
  assert.deepStrictEqual(defaults.performance, { performanceFirst: false, autoCollection: false });
  assert.strictEqual(defaults.updatedAt, 0);

  // 非对象输入整体回退默认。
  for (const bad of [null, undefined, 'strict', 42, [], true]) {
    assert.deepStrictEqual(normalizePolicySettings(bad), defaultPolicySettings(), '非对象应回退默认：' + String(bad));
  }

  // mode 仅 strict/standard，非法回退 standard。
  assert.strictEqual(normalizePolicySettings({ mode: 'standard' }).mode, 'standard');
  assert.strictEqual(normalizePolicySettings({ mode: 'strict' }).mode, 'strict');
  for (const badMode of ['permissive', 'off', '', null, 1, 'STANDARD!']) {
    assert.strictEqual(normalizePolicySettings({ mode: badMode }).mode, 'standard');
  }

  // switches：缺失默认 true，只保留契约类别，非法值回退 true。
  const normalizedSwitches = normalizePolicySettings({ switches: { formValues: false, network: 'no', clipboard: 0, unknownCategory: false } });
  assert.deepStrictEqual(Object.keys(normalizedSwitches.switches).sort(), [...L2_CATEGORIES].sort());
  assert.strictEqual(normalizedSwitches.switches.formValues, false);
  assert.strictEqual(normalizedSwitches.switches.network, true);
  assert.strictEqual(normalizedSwitches.switches.clipboard, true);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(normalizedSwitches.switches, 'unknownCategory'), false);

  // budgets 越界/非整数回退默认；合法值保留。
  const defaultBudget = TOKEN_BUDGET.task.defaultMaxInputTokens;
  const bounds = TOKEN_BUDGET_BOUNDS.maxTaskInputTokens;
  for (const badBudget of [bounds.min - 1, bounds.max + 1, 0, -1, 123456.5, '300000', null, NaN, Infinity]) {
    assert.strictEqual(normalizePolicySettings({ budgets: { taskMaxInputTokens: badBudget } }).budgets.taskMaxInputTokens, defaultBudget, '越界预算应回退：' + String(badBudget));
  }
  assert.strictEqual(normalizePolicySettings({ budgets: { taskMaxInputTokens: bounds.min } }).budgets.taskMaxInputTokens, bounds.min);
  assert.strictEqual(normalizePolicySettings({ budgets: { taskMaxInputTokens: bounds.max } }).budgets.taskMaxInputTokens, bounds.max);
  assert.strictEqual(normalizePolicySettings({ budgets: { taskMaxInputTokens: 500000 } }).budgets.taskMaxInputTokens, 500000);
  assert.strictEqual(normalizePolicySettings({ budgets: 'x' }).budgets.taskMaxInputTokens, defaultBudget);

  // performance 布尔字段。
  assert.deepStrictEqual(normalizePolicySettings({ performance: { performanceFirst: true, autoCollection: 'yes' } }).performance, { performanceFirst: true, autoCollection: false });
  assert.deepStrictEqual(normalizePolicySettings({ performance: { autoCollection: true } }).performance, { performanceFirst: false, autoCollection: true });
  assert.deepStrictEqual(normalizePolicySettings({ performance: null }).performance, { performanceFirst: false, autoCollection: false });

  // updatedAt 非负数保留，非法回退 0。
  assert.strictEqual(normalizePolicySettings({ updatedAt: 1234 }).updatedAt, 1234);
  assert.strictEqual(normalizePolicySettings({ updatedAt: -5 }).updatedAt, 0);
  assert.strictEqual(normalizePolicySettings({ updatedAt: 'now' }).updatedAt, 0);

  // siteRules 清洗：合法 origin 归一化，丢弃非法 origin/未知工具/非法决策/空规则。
  const rawRules = JSON.parse(JSON.stringify({
    siteRules: {
      'https://Example.com/': {
        action: 'allow',
        tools: { click_element: 'allow', unknown_tool: 'allow', scroll_page: 'bogus' },
        egress: 'confirm',
      },
      'http://plain.org': { action: 'deny' },
      'ftp://files.example.com': { action: 'allow' },
      'file:///c:/tmp': { action: 'allow' },
      'javascript:alert(1)': { action: 'allow' },
      'not a url': { action: 'allow' },
      'https://empty.example.com': { tools: { fake_tool: 'deny' }, egress: 'deny' },
      'https://partial.example.com': { tools: { read_page: 'deny', navigate: 'confirm' }, egress: 'never' },
      'https://stringrule.example.com': 'allow',
      'https://badstring.example.com': 'maybe',
      'https://arr.example.com': ['allow'],
    },
  }));
  const cleaned = normalizePolicySettings(rawRules);
  assert.deepStrictEqual(Object.keys(cleaned.siteRules).sort(), [
    'http://plain.org',
    'https://example.com',
    'https://partial.example.com',
    'https://stringrule.example.com',
  ]);
  assert.deepStrictEqual(cleaned.siteRules['https://example.com'], {
    action: 'allow',
    tools: { click_element: 'allow' },
    egress: 'confirm',
  });
  assert.deepStrictEqual(cleaned.siteRules['http://plain.org'], { action: 'deny', tools: {}, egress: null });
  assert.deepStrictEqual(cleaned.siteRules['https://partial.example.com'], {
    action: null,
    tools: { read_page: 'deny', navigate: 'confirm' },
    egress: null,
  });
  assert.deepStrictEqual(cleaned.siteRules['https://stringrule.example.com'], { action: 'allow', tools: {}, egress: null });

  // __proto__ 等原型污染键不作为合法 origin 保留。
  const polluted = JSON.parse('{"siteRules":{"__proto__":{"action":"allow"},"constructor":{"action":"allow"}}}');
  assert.deepStrictEqual(normalizePolicySettings(polluted).siteRules, {});

  // 归一化不修改入参且可重复调用（幂等）。
  const frozen = deepFreeze(JSON.parse(JSON.stringify(rawRules)));
  assert.deepStrictEqual(normalizePolicySettings(normalizePolicySettings(frozen)), normalizePolicySettings(frozen));
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function testStoreLoadSaveFallback() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-agent-policy-'));
  try {
    const file = path.join(dir, 'agent-policy.json');

    // 文件不存在：默认 standard，无提示，fallback='default'。
    const missing = loadPolicySettings(file);
    assert.deepStrictEqual(missing, { settings: defaultPolicySettings(), message: '', fallback: 'default' });
    assert.strictEqual(missing.settings.mode, 'standard');

    // JSON 损坏：默认 standard + 非空 message + fallback='standard'。
    fs.writeFileSync(file, '{ broken json', 'utf8');
    const corrupt = loadPolicySettings(file);
    assert.deepStrictEqual(corrupt.settings, defaultPolicySettings());
    assert.ok(corrupt.message.length > 0);
    assert.strictEqual(corrupt.message, POLICY_LOAD_ERROR_MESSAGE);
    assert.strictEqual(corrupt.fallback, 'standard');

    // 空文件同样视为损坏。
    fs.writeFileSync(file, '', 'utf8');
    assert.strictEqual(loadPolicySettings(file).fallback, 'standard');
    assert.strictEqual(loadPolicySettings(file).message, POLICY_LOAD_ERROR_MESSAGE);

    // 顶层非对象（数组/null/数字/字符串）视为非法：回退 standard 并提示。
    for (const invalid of ['[]', 'null', '123', '"text"', 'true']) {
      fs.writeFileSync(file, invalid, 'utf8');
      const result = loadPolicySettings(file);
      assert.deepStrictEqual(result.settings, defaultPolicySettings(), '非法 JSON 顶层应回退默认：' + invalid);
      assert.strictEqual(result.message, POLICY_LOAD_ERROR_MESSAGE);
      assert.strictEqual(result.fallback, 'standard');
    }

    // 读取失败（目录）：回退 standard 并提示。
    const directoryResult = loadPolicySettings(dir);
    assert.deepStrictEqual(directoryResult.settings, defaultPolicySettings());
    assert.strictEqual(directoryResult.message, POLICY_LOAD_ERROR_MESSAGE);
    assert.strictEqual(directoryResult.fallback, 'standard');

    // 成功读取：归一化后返回，fallback=null。
    fs.writeFileSync(file, JSON.stringify({ mode: 'standard', budgets: { taskMaxInputTokens: 999999999 }, siteRules: { 'https://example.com': { action: 'allow', tools: { ghost: 'allow' } } } }), 'utf8');
    const loaded = loadPolicySettings(file);
    assert.strictEqual(loaded.message, '');
    assert.strictEqual(loaded.fallback, null);
    assert.strictEqual(loaded.settings.mode, 'standard');
    assert.strictEqual(loaded.settings.budgets.taskMaxInputTokens, TOKEN_BUDGET.task.defaultMaxInputTokens);
    assert.deepStrictEqual(loaded.settings.siteRules, { 'https://example.com': { action: 'allow', tools: {}, egress: null } });

    // save/load 往返一致、自动 mkdir、无 tmp 残留、原子写。
    const nested = path.join(dir, 'nested', 'deeper', 'policy.json');
    const input = {
      mode: 'standard',
      switches: { formValues: false, clipboard: false },
      siteRules: { 'https://Example.com/path': { action: 'confirm', tools: { click_element: 'allow' }, egress: 'allow' } },
      budgets: { taskMaxInputTokens: 250000 },
      performance: { performanceFirst: true, autoCollection: true },
    };
    const before = Date.now();
    const saved = savePolicySettings(nested, input);
    assert.ok(saved.updatedAt >= before && saved.updatedAt <= Date.now());
    assert.strictEqual(saved.mode, 'standard');
    const raw = JSON.parse(fs.readFileSync(nested, 'utf8'));
    assert.strictEqual(raw.updatedAt, saved.updatedAt);
    assert.strictEqual(raw.mode, 'standard');
    const loadedSaved = loadPolicySettings(nested);
    assert.strictEqual(loadedSaved.fallback, null);
    assert.strictEqual(loadedSaved.message, '');
    assert.deepStrictEqual(loadedSaved.settings, saved);
    assert.deepStrictEqual(loadedSaved.settings.switches.formValues, false);
    assert.strictEqual(loadedSaved.settings.switches.network, true);
    assert.strictEqual(loadedSaved.settings.budgets.taskMaxInputTokens, 250000);
    assert.deepStrictEqual(loadedSaved.settings.performance, { performanceFirst: true, autoCollection: true });
    assert.deepStrictEqual(loadedSaved.settings.siteRules, {
      'https://example.com': { action: 'confirm', tools: { click_element: 'allow' }, egress: 'allow' },
    });
    const leftover = fs.readdirSync(path.dirname(nested)).filter(name => name.endsWith('.tmp'));
    assert.deepStrictEqual(leftover, [], '保存后不得残留临时文件');
    const topLevelLeftover = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
    assert.deepStrictEqual(topLevelLeftover, []);

    // 保存时会归一化非法输入（越界预算/非法模式不会写入）。
    const normalizedOnSave = savePolicySettings(path.join(dir, 'sanitize.json'), {
      mode: 'yolo',
      budgets: { taskMaxInputTokens: 1 },
      siteRules: { 'ftp://x': { action: 'allow' } },
    });
    assert.strictEqual(normalizedOnSave.mode, 'standard');
    assert.strictEqual(normalizedOnSave.budgets.taskMaxInputTokens, TOKEN_BUDGET.task.defaultMaxInputTokens);
    assert.deepStrictEqual(normalizedOnSave.siteRules, {});
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'sanitize.json'), 'utf8')).mode, 'standard');

    // resetPolicySettings：恢复默认 standard 并落盘。
    const reset = resetPolicySettings(nested);
    assert.deepStrictEqual({ ...reset, updatedAt: 0 }, defaultPolicySettings());
    assert.strictEqual(loadPolicySettings(nested).settings.mode, 'standard');
    assert.strictEqual(loadPolicySettings(nested).settings.updatedAt, reset.updatedAt);

    // 写失败抛错（父路径是文件）且不残留 tmp。
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'x', 'utf8');
    assert.throws(() => savePolicySettings(path.join(blocker, 'policy.json'), defaultPolicySettings()));
    assert.throws(() => savePolicySettings('', defaultPolicySettings()), TypeError);
    assert.deepStrictEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testStoreSiteRuleHelpers() {
  const base = defaultPolicySettings();

  // matchSiteRule：无规则/非法 origin 返回 null。
  assert.strictEqual(matchSiteRule(base, ORIGIN), null);
  assert.strictEqual(matchSiteRule(base, 'not a url'), null);
  assert.strictEqual(matchSiteRule(null, ORIGIN), null);
  assert.strictEqual(matchSiteRule({}, ORIGIN), null);

  // setSiteRule 纯函数：不修改入参，返回新对象。
  const snapshot = JSON.stringify(base);
  const withRule = setSiteRule(base, 'HTTPS://Example.com/', { action: 'deny', tools: { click_element: 'allow' } });
  assert.strictEqual(JSON.stringify(base), snapshot, 'setSiteRule 不得修改入参');
  assert.notStrictEqual(withRule, base);
  assert.notStrictEqual(withRule.siteRules, base.siteRules);
  assert.deepStrictEqual(base.siteRules, {});
  assert.deepStrictEqual(withRule.siteRules, {
    'https://example.com': { action: 'deny', tools: { click_element: 'allow' }, egress: null },
  });

  // matchSiteRule：忽略大小写/末尾斜杠/路径，返回归一化副本。
  for (const candidate of ['https://example.com', 'https://example.com/', 'HTTPS://EXAMPLE.COM', 'https://example.com/page?x=1']) {
    assert.deepStrictEqual(matchSiteRule(withRule, candidate), {
      action: 'deny',
      tools: { click_element: 'allow' },
      egress: null,
    }, '应匹配站点规则：' + candidate);
  }
  assert.strictEqual(matchSiteRule(withRule, 'https://other.com'), null);
  // 入参是归一化前的脏键（大小写/末尾斜杠）时也能匹配。
  const dirty = { siteRules: { 'HTTPS://Example.COM/': { action: 'confirm' } } };
  assert.deepStrictEqual(matchSiteRule(dirty, 'https://example.com'), { action: 'confirm', tools: {}, egress: null });

  // patch 合并：保留未提及字段，支持清除（null）与移除单工具规则。
  const merged = setSiteRule(withRule, ORIGIN, { egress: 'confirm' });
  assert.deepStrictEqual(matchSiteRule(merged, ORIGIN), {
    action: 'deny',
    tools: { click_element: 'allow' },
    egress: 'confirm',
  });
  const clearedAction = setSiteRule(merged, ORIGIN, { action: null });
  assert.deepStrictEqual(matchSiteRule(clearedAction, ORIGIN), {
    action: null,
    tools: { click_element: 'allow' },
    egress: 'confirm',
  });
  const removedTool = setSiteRule(clearedAction, ORIGIN, { tools: { click_element: null } });
  assert.deepStrictEqual(matchSiteRule(removedTool, ORIGIN), { action: null, tools: {}, egress: 'confirm' });
  assert.deepStrictEqual(matchSiteRule(withRule, ORIGIN).tools, { click_element: 'allow' }, '合并不得修改原规则对象');

  // 非法补丁值被忽略（保留原值），未知工具被丢弃。
  const ignored = setSiteRule(withRule, ORIGIN, {
    action: 'nonsense',
    egress: 'deny',
    tools: { click_element: 'bogus', ghost_tool: 'allow', read_page: 'deny' },
  });
  assert.deepStrictEqual(matchSiteRule(ignored, ORIGIN), {
    action: 'deny',
    tools: { click_element: 'allow', read_page: 'deny' },
    egress: null,
  });

  // 规则全部清空后移除该 origin。
  const emptied = setSiteRule(withRule, ORIGIN, { action: null, tools: null });
  assert.strictEqual(emptied.siteRules['https://example.com'], undefined);
  assert.deepStrictEqual(emptied.siteRules, {});
  assert.deepStrictEqual(matchSiteRule(emptied, ORIGIN), null);

  // 非法 origin / 非对象补丁抛 TypeError。
  assert.throws(() => setSiteRule(base, 'ftp://example.com', { action: 'allow' }), TypeError);
  assert.throws(() => setSiteRule(base, '', { action: 'allow' }), TypeError);
  assert.throws(() => setSiteRule(base, ORIGIN, null), TypeError);
  assert.throws(() => setSiteRule(base, ORIGIN, 'allow'), TypeError);

  // 多个站点规则互不影响，updatedAt 等其他字段保留。
  const withUpdated = { ...base, updatedAt: 777 };
  const twoRules = setSiteRule(setSiteRule(withUpdated, 'https://a.com', { action: 'allow' }), 'https://b.com', { egress: 'confirm' });
  assert.deepStrictEqual(Object.keys(twoRules.siteRules).sort(), ['https://a.com', 'https://b.com']);
  assert.strictEqual(twoRules.updatedAt, 777);
  assert.strictEqual(twoRules.mode, 'standard');

  // removeSiteRule 纯函数。
  const beforeRemove = JSON.stringify(twoRules);
  const removed = removeSiteRule(twoRules, 'HTTPS://A.com/');
  assert.strictEqual(JSON.stringify(twoRules), beforeRemove, 'removeSiteRule 不得修改入参');
  assert.notStrictEqual(removed, twoRules);
  assert.deepStrictEqual(Object.keys(removed.siteRules), ['https://b.com']);
  // 删除不存在的站点/非法 origin 时返回归一化副本，不抛错。
  const noop = removeSiteRule(removed, 'https://missing.com');
  assert.deepStrictEqual(noop, removed);
  assert.notStrictEqual(noop, removed);
  const badOriginNoop = removeSiteRule(removed, 'not a url');
  assert.deepStrictEqual(badOriginNoop, removed);

  // 与策略引擎联动：站点规则 → matchSiteRule → resolveActionDecision / resolveEgressDecision。
  const settings = setSiteRule(setSiteRule(defaultPolicySettings(), ORIGIN, { tools: { click_element: 'allow' }, egress: 'allow' }), 'https://strict.example.com', { action: 'deny' });
  const settingsMode = settings.mode;
  const standardDecision = resolveActionDecision({
    tool: 'click_element',
    mode: settingsMode,
    origin: 'https://example.com/page',
    siteRule: matchSiteRule(settings, 'https://example.com/page'),
  });
  // 默认 standard 下站点 allow 生效。
  assert.strictEqual(standardDecision.action, 'allow');
  assert.strictEqual(standardDecision.reason, 'site-rule');
  const strictSettings = { ...settings, mode: 'strict' };
  const strictDecision = resolveActionDecision({
    tool: 'click_element',
    mode: strictSettings.mode,
    origin: ORIGIN,
    siteRule: matchSiteRule(strictSettings, ORIGIN),
  });
  assert.strictEqual(strictDecision.action, 'confirm');
  assert.strictEqual(strictDecision.reason, 'strict-mode');
  const standardSettings = { ...settings, mode: 'standard' };
  const allowedDecision = resolveActionDecision({
    tool: 'click_element',
    mode: standardSettings.mode,
    origin: ORIGIN,
    siteRule: matchSiteRule(standardSettings, ORIGIN),
  });
  assert.strictEqual(allowedDecision.action, 'allow');
  assert.strictEqual(allowedDecision.reason, 'site-rule');
  const egressAllowed = resolveEgressDecision({
    level: 'L2',
    categories: ['formValues'],
    mode: standardSettings.mode,
    origin: ORIGIN,
    siteRule: matchSiteRule(standardSettings, ORIGIN),
    switches: standardSettings.switches,
  });
  assert.strictEqual(egressAllowed.action, 'allow');
  assert.strictEqual(egressAllowed.reason, 'site-rule');
  const deniedDecision = resolveActionDecision({
    tool: 'read_page',
    mode: standardSettings.mode,
    origin: 'https://strict.example.com',
    siteRule: matchSiteRule(standardSettings, 'https://strict.example.com/'),
  });
  assert.strictEqual(deniedDecision.action, 'deny');
  assert.strictEqual(deniedDecision.reason, 'site-rule');
}

function testSessionGrantStore() {
  const store = createSessionGrantStore();
  assert.strictEqual(store.size(), 0);
  assert.strictEqual(store.has('action:click_element:https://example.com'), false);
  assert.strictEqual(store.get('missing'), null);

  const key = actionGrantKey('click_element', ORIGIN);
  const record = store.grant(key, { tool: 'click_element', origin: 'HTTPS://Example.com/', scope: 'session-site' });
  assert.strictEqual(store.size(), 1);
  assert.strictEqual(store.has(key), true);
  assert.strictEqual(record.key, key);
  assert.strictEqual(record.tool, 'click_element');
  assert.strictEqual(record.origin, ORIGIN);
  assert.strictEqual(record.scope, 'session-site');
  assert.strictEqual(record.kind, null);
  assert.ok(Number.isFinite(record.createdAt));
  // 返回副本：外部修改不影响存储。
  record.tool = 'tampered';
  assert.strictEqual(store.get(key).tool, 'click_element');
  const fetched = store.get(key);
  fetched.origin = 'https://evil.com';
  assert.strictEqual(store.get(key).origin, ORIGIN);

  // 同 key 再授予覆盖，不增加条数；scope 非法回退 session-site。
  store.grant(key, { tool: 'click_element', origin: ORIGIN, scope: 'weird' });
  assert.strictEqual(store.size(), 1);
  assert.strictEqual(store.get(key).scope, 'session-site');

  // origin 省略/星号为通配；非法 origin 不授予。
  const wildcard = store.grant('action:set_theme:*', { tool: 'set_theme' });
  assert.strictEqual(wildcard.origin, '*');
  assert.strictEqual(store.size(), 2);
  const invalid = store.grant('action:bad:ftp', { tool: 'type_text', origin: 'ftp://example.com' });
  assert.strictEqual(invalid, null);
  assert.strictEqual(store.has('action:bad:ftp'), false);
  assert.strictEqual(store.size(), 2);

  // 无痕禁止授予（不落任何记录）。
  const incognitoGrant = store.grant('action:type_text:https://example.com', { tool: 'type_text', origin: ORIGIN, scope: 'session-site', incognito: true });
  assert.strictEqual(incognitoGrant, null);
  assert.strictEqual(store.has('action:type_text:https://example.com'), false);
  assert.strictEqual(store.size(), 2);

  // 非法 key 抛 TypeError。
  assert.throws(() => store.grant('', { tool: 'click_element' }), TypeError);
  assert.throws(() => store.grant(null, { tool: 'click_element' }), TypeError);

  // clear 清空。
  store.clear();
  assert.strictEqual(store.size(), 0);
  assert.strictEqual(store.has(key), false);

  // 与策略引擎联动：标准模式下会话授权放行；严格/无痕/站点 deny 下不放行。
  const grant = store.grant(key, { tool: 'click_element', origin: ORIGIN, scope: 'session-site', kind: 'action' });
  const granted = resolveActionDecision({ tool: 'click_element', mode: 'standard', origin: ORIGIN, sessionGrant: store.get(key) });
  assert.strictEqual(granted.action, 'allow');
  assert.strictEqual(granted.reason, 'session-grant');
  assert.strictEqual(grant.kind, 'action');
  assert.strictEqual(resolveActionDecision({ tool: 'click_element', mode: 'standard', origin: ORIGIN, siteRule: { action: 'deny' }, sessionGrant: store.get(key) }).action, 'deny');
  assert.strictEqual(resolveActionDecision({ tool: 'click_element', mode: 'strict', origin: ORIGIN, sessionGrant: store.get(key) }).reason, 'strict-mode');
  assert.strictEqual(resolveActionDecision({ tool: 'click_element', mode: 'standard', origin: ORIGIN, incognito: true, sessionGrant: store.get(key) }).reason, 'incognito');

  // 外发会话授权联动。
  const egressKey = egressGrantKey('L2', ORIGIN);
  store.grant(egressKey, { origin: ORIGIN, scope: 'session-site', kind: 'egress', level: 'L2' });
  const egressGranted = resolveEgressDecision({ level: 'L2', categories: ['formValues'], mode: 'standard', origin: ORIGIN, sessionGrant: store.get(egressKey) });
  assert.strictEqual(egressGranted.action, 'allow');
  assert.strictEqual(egressGranted.reason, 'session-grant');
  // 外发授权（kind=egress）不能用于动作判定。
  assert.strictEqual(
    resolveActionDecision({ tool: 'click_element', mode: 'standard', origin: ORIGIN, sessionGrant: store.get(egressKey) }).action,
    'confirm',
  );
}

function main() {
  testMetadataIntegrity();
  testToolsSyncWithAgentJs();
  testActionDecisionExhaustive();
  testRuntimeReadonly();
  testActionPriority();
  testEgressDecision();
  testResolveDecisionDispatch();
  testStoreDefaultsAndNormalize();
  testStoreLoadSaveFallback();
  testStoreSiteRuleHelpers();
  testSessionGrantStore();
  console.log('agent-policy tests passed');
}

main();
