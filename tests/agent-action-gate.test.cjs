'use strict';

// S7/S8/S12 操作闸门与确认队列测试（纯 Node，不依赖 Electron）。
// 运行：node tests/agent-action-gate.test.cjs
// 用 fake browser + scripted AI service 驱动 createAgent，覆盖策略判定、确认队列、
// 授权记忆粒度（仅本次/会话/站点规则）、无痕与只读收紧、fill_saved_login 单次确认与 onConfirm 注入。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAgent } = require('../src/main/agent');
const { t } = require('../src/main/i18n');
const { getToolMeta } = require('../src/shared/agent-tool-meta');
const { getRuntimeModeCaps } = require('../src/shared/agent-policy');

// C3 工具路由：每条用户消息只下发命中的意图组工具（默认最多 15 个）。
// 测试按脚本实际调用的工具所属分组合成用户文本，保证被测工具被路由召回（隐藏工具守卫保持生效）。
const GROUP_HINTS = {
  settings: '设置 主题',
  browser: '标签',
  bookmarks: '书签',
  history: '历史记录',
  network: '网络请求',
  skills: '技能',
  page: '点击 登录',
  read: '读取页面内容',
};

function intentTextForScript(script) {
  const groups = new Set();
  for (const item of script) {
    const calls = item && Array.isArray(item.toolCalls) ? item.toolCalls : [];
    for (const call of calls) {
      const meta = getToolMeta(call?.name);
      if (meta) groups.add(meta.group);
    }
  }
  const hints = [...groups].map(group => GROUP_HINTS[group]).filter(Boolean);
  return '执行测试指令：' + hints.join(' ');
}

const ORIGIN = 'https://example.com';
const CREDENTIAL = { id: 'cred-1', username: 'alice@example.com', origin: ORIGIN, password: 'Alice-Passw0rd!' };

// 读取策略文件中已持久化的站点规则（预置文件只有 mode 时视为空对象）。
function siteRulesOf(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).siteRules ?? {};
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createFakeBrowser(options = {}) {
  const state = {
    origin: options.origin ?? ORIGIN,
    incognito: options.incognito === true,
    hasPage: options.hasPage !== false,
    controls: [],
    scripts: [],
    scriptResult: options.scriptResult ?? { ok: true, filled: ['password'], submitted: false, mode: 'password', usernameFieldFound: true, passwordFieldFound: true },
  };
  const page = {
    isDestroyed: () => false,
    executeJavaScript: async code => {
      state.scripts.push(code);
      return typeof state.scriptResult === 'function' ? state.scriptResult(code) : state.scriptResult;
    },
  };
  const browser = {
    page: () => (state.hasPage ? page : null),
    pageInfo: () => (state.hasPage ? {
      url: state.origin + '/page',
      title: 'Example',
      loading: false,
      incognito: state.incognito,
    } : null),
    snapshot: () => ({ ok: true }),
    control: async (name, args) => {
      state.controls.push({ name, args });
      return { ok: true, tool: name, args };
    },
    savedLogins: () => ({ candidates: [{ id: CREDENTIAL.id, username: CREDENTIAL.username, origin: CREDENTIAL.origin }] }),
    savedLoginCredential: id => (id === CREDENTIAL.id ? { ...CREDENTIAL } : null),
  };
  return { browser, state };
}

function createFakeService() {
  let queue = [];
  const requests = [];
  return {
    requests,
    script(...items) {
      queue = items.slice();
    },
    read: () => ({ providers: [{ id: 'p1', name: 'Fake', enabled: true, models: ['m1'] }], translation: null }),
    async chat(_model, request) {
      requests.push(JSON.parse(JSON.stringify(request)));
      const next = queue.shift();
      if (!next) throw new Error('unexpected model call');
      return typeof next === 'function' ? next(request) : next;
    },
  };
}

function toolCall(name, args, id) {
  return { id: id || 'call-' + name + '-' + Math.random().toString(36).slice(2, 8), name, arguments: args ?? {} };
}

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-agent-gate-'));
  tempDirs.push(dir);
  return dir;
}

async function createHarness(options = {}) {
  const dir = makeTempDir();
  const policyFile = options.policyFile === undefined
    ? (options.noPolicyFile ? undefined : path.join(dir, 'agent-policy.json'))
    : options.policyFile;
  if (options.policy && policyFile) {
    if (typeof options.policy === 'string') fs.writeFileSync(policyFile, options.policy, 'utf8');
    else fs.writeFileSync(policyFile, JSON.stringify(options.policy), 'utf8');
  }
  const fake = createFakeBrowser(options);
  const service = createFakeService();
  const agent = createAgent({
    getAI: () => service,
    browser: fake.browser,
    policyFile,
    runtimeMode: options.runtimeMode,
    onChange: () => {},
    onDelta: () => {},
    onConfirm: options.onConfirm,
  });
  await agent.whenReady();

  function lastRequest() {
    return service.requests[service.requests.length - 1];
  }

  function toolResults(name) {
    const request = lastRequest();
    return (request?.messages ?? [])
      .filter(message => message.role === 'tool' && message.name === name)
      .map(message => JSON.parse(message.content));
  }

  function lastAssistant() {
    const list = agent.snapshot().messages;
    for (let index = list.length - 1; index >= 0; index--) {
      if (list[index].role === 'assistant' && list[index].toolCalls?.length) return list[index];
    }
    return null;
  }

  // 驱动一次运行：遇到确认时记录快照并按 onConfirm 返回的 decision 回答（默认 'allow'）。
  async function drive(onConfirm) {
    const confirms = [];
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const state = agent.snapshot();
      if (state.confirm) {
        confirms.push(state.confirm);
        const decision = typeof onConfirm === 'function' ? (onConfirm(state.confirm, confirms.length - 1) ?? 'allow') : 'allow';
        const result = agent.confirmTool({ id: state.confirm.id, decision });
        assert.ok(!result.error, 'confirmTool 失败：' + result.error);
        await sleep(2);
        continue;
      }
      if (!state.running) return { confirms, state };
      await sleep(5);
    }
    throw new Error('等待 Agent 运行结束超时');
  }

  async function run(script, onConfirm) {
    service.script(...script);
    const sent = agent.send(intentTextForScript(script));
    assert.deepEqual(sent, {}, 'agent.send 应成功受理请求');
    return drive(onConfirm);
  }

  return { agent, service, browser: fake.browser, browserState: fake.state, policyFile, dir, toolResults, lastAssistant, drive, run, intentTextForScript };
}

const results = [];
async function test(name, fn) {
  const harnesses = [];
  const create = async (options = {}) => {
    const harness = await createHarness(options);
    harnesses.push(harness);
    return harness;
  };
  try {
    await fn(create);
    results.push({ name, ok: true });
    console.log('PASS', name);
  } catch (error) {
    results.push({ name, ok: false });
    console.error('FAIL', name, '\n ', error?.stack || error);
  } finally {
    for (const harness of harnesses) {
      try {
        harness.agent.cancel();
      } catch {
        // 清理失败不影响测试结论。
      }
    }
  }
}

async function main() {
  // ① 未知工具：策略直接拒绝，不执行、不弹确认，模型收到错误后继续。
  await test('未知工具被策略拒绝且不执行', async create => {
    const h = await create();
    const { confirms } = await h.run([
      { content: '', toolCalls: [toolCall('nonexistent_tool', { foo: 1 })] },
      { content: '完成' },
    ]);
    assert.equal(confirms.length, 0, '未知工具不应弹确认');
    assert.equal(h.browserState.controls.length, 0, '未知工具不应执行');
    const output = h.toolResults('nonexistent_tool')[0];
    assert.ok(typeof output.error === 'string' && output.error.includes('nonexistent_tool'), '应返回未知工具错误：' + JSON.stringify(output));
    const call = h.lastAssistant()?.toolCalls?.[0];
    assert.equal(call.status, 'denied');
    assert.equal(call.isError, true);
  });

  // ② 严格模式默认：R1 set_theme 也需确认；确认载荷符合冻结契约；allow 执行 / deny 不执行。
  await test('严格模式 R1 需确认：载荷字段、allow 执行、deny 不执行', async create => {
    const h = await create({ policy: { mode: 'strict' } });
    const snapshot0 = h.agent.snapshot();
    assert.deepEqual(snapshot0.policy, { mode: 'strict', runtimeMode: 'standard', caps: getRuntimeModeCaps('standard') });
    assert.equal(snapshot0.confirm, null);

    const { confirms } = await h.run([
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c1')] },
      { content: '完成' },
    ]);
    assert.equal(confirms.length, 1);
    const confirm = confirms[0];
    assert.equal(confirm.kind, 'action');
    assert.equal(confirm.name, 'set_theme');
    assert.equal(confirm.tool, 'set_theme');
    assert.equal(confirm.risk, 'R1');
    assert.equal(confirm.egressLevel, 'L0');
    assert.equal(confirm.templateKey, null);
    assert.equal(confirm.origin, ORIGIN);
    assert.equal(confirm.alwaysConfirm, false);
    assert.equal(confirm.persistable, false);
    assert.deepEqual(confirm.scopes, ['once']);
    assert.equal(confirm.allowRaw, false);
    assert.deepEqual(confirm.categories, []);
    assert.equal(confirm.queueLength, 1);
    assert.equal(confirm.argsSummary, JSON.stringify({ mode: 'dark' }));
    assert.equal(confirm.detail, '');
    assert.ok(typeof confirm.id === 'string' && confirm.id.length > 0);
    assert.ok(typeof confirm.createdAt === 'number' && confirm.expiresAt === confirm.createdAt + 120 * 1000);
    assert.equal(confirm.message, t('agent.confirm.actionMessage', { tool: t('agent.tool.set_theme'), origin: ORIGIN }));
    assert.equal(confirm.allowLabel, t('agent.confirm.allow'));
    assert.equal(confirm.denyLabel, t('agent.confirm.deny'));

    assert.equal(h.browserState.controls.length, 1);
    assert.deepEqual(h.browserState.controls[0], { name: 'set_theme', args: { mode: 'dark' } });
    assert.equal(h.toolResults('set_theme')[0].ok, true);
    assert.equal(h.lastAssistant()?.toolCalls?.[0].status, 'done');

    // deny：不执行并返回拒绝文案
    const denied = await h.run([
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'light' }, 'c2')] },
      { content: '完成' },
    ], () => 'deny');
    assert.equal(denied.confirms.length, 1);
    assert.equal(h.browserState.controls.length, 1, '拒绝后不应执行工具');
    const output = h.toolResults('set_theme')[1];
    assert.equal(output.error, t('agent.error.toolDenied'));
    const call = h.lastAssistant()?.toolCalls?.[0];
    assert.equal(call.status, 'denied');
    assert.equal(call.isError, true);
  });

  // ②b 非法 id / 非法 decision 返回错误且不清空队列。
  await test('confirmTool 校验 id 与 decision，错误时队列保持不变', async create => {
    const h = await create({ policy: { mode: 'strict' } });
    h.service.script(
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c1')] },
      { content: '完成' },
    );
    assert.deepEqual(h.agent.send(h.intentTextForScript([{ content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c1')] }])), {});
    const deadline = Date.now() + 2000;
    let pending = null;
    while (Date.now() < deadline) {
      pending = h.agent.snapshot().confirm;
      if (pending) break;
      await sleep(5);
    }
    assert.ok(pending, '应出现待确认项');
    assert.ok(h.agent.confirmTool({ id: 'not-the-head', decision: 'allow' }).error, 'id 不匹配应返回错误');
    assert.ok(h.agent.confirmTool({ id: pending.id, decision: 'bogus' }).error, '未知 decision 应返回错误');
    assert.equal(h.agent.snapshot().confirm.id, pending.id, '错误调用不应清空确认队列');
    assert.equal(h.browserState.controls.length, 0);
    const ok = h.agent.confirmTool({ id: pending.id, decision: 'allow' });
    assert.ok(!ok.error);
    assert.equal(ok.state.confirm, null);
    await h.drive();
    assert.equal(h.browserState.controls.length, 1);
  });

  // ③ 本次运行内被拒绝的相同工具+参数再次请求：不重复弹窗、直接 deniedBefore；新任务可再次确认。
  await test('同一次运行内拒绝后相同工具参数不再弹窗（deniedBefore），新任务恢复', async create => {
    const h = await create({ policy: { mode: 'strict' } });
    const { confirms } = await h.run([
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c1')] },
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c2')] },
      { content: '完成' },
    ], () => 'deny');
    assert.equal(confirms.length, 1, '同一参数只应确认一次');
    assert.equal(h.browserState.controls.length, 0);
    const outputs = h.toolResults('set_theme');
    assert.equal(outputs.length, 2);
    assert.equal(outputs[0].error, t('agent.error.toolDenied'));
    assert.equal(outputs[1].error, t('agent.error.deniedBefore'));
    assert.equal(h.lastAssistant()?.toolCalls?.[0].status, 'denied');

    // 新任务（新的 send）清空 deniedKeys，可再次确认并执行。
    const second = await h.run([
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c3')] },
      { content: '完成' },
    ], () => 'allow');
    assert.equal(second.confirms.length, 1, '新任务应重新确认');
    assert.equal(h.browserState.controls.length, 1);
    assert.deepEqual(h.browserState.controls[0], { name: 'set_theme', args: { mode: 'dark' } });
  });

  // ④ 标准模式：R1 自动执行；R2 确认且可会话/站点授权；deny 不执行。
  await test('标准模式 R1 自动执行、R2 确认与 allow-session 会话授权', async create => {
    const std = await create({ policy: { mode: 'standard' } });
    const r1 = await std.run([
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' })] },
      { content: '完成' },
    ]);
    assert.equal(r1.confirms.length, 0, '标准模式 R1 不应弹确认');
    assert.equal(std.browserState.controls.length, 1);

    const r2 = await std.run([
      { content: '', toolCalls: [toolCall('open_tab', { url: 'https://example.org' }, 't1')] },
      { content: '完成' },
    ], () => 'allow-session');
    assert.equal(r2.confirms.length, 1);
    const confirm = r2.confirms[0];
    assert.equal(confirm.kind, 'action');
    assert.equal(confirm.name, 'open_tab');
    assert.equal(confirm.risk, 'R2');
    assert.equal(confirm.alwaysConfirm, false);
    assert.equal(confirm.persistable, true);
    assert.deepEqual(confirm.scopes, ['once', 'session-site', 'site-rule']);
    assert.equal(confirm.argsSummary, JSON.stringify({ url: 'https://example.org' }));
    assert.equal(std.browserState.controls.length, 2, 'allow-session 应本次执行');
    assert.deepEqual(siteRulesOf(std.policyFile), {}, '会话授权不应写入站点规则文件');

    // 同一 origin 同工具再次调用：自动放行，不再确认
    const again = await std.run([
      { content: '', toolCalls: [toolCall('open_tab', { url: 'https://example.net' }, 't2')] },
      { content: '完成' },
    ]);
    assert.equal(again.confirms.length, 0, '会话授权后同工具应自动放行');
    assert.equal(std.browserState.controls.length, 3);
    assert.equal(std.browserState.controls[2].args.url, 'https://example.net');
  });

  await test('标准模式 allow-site 写入站点规则并持久生效，deny 不执行', async create => {
    const std = await create({ policy: { mode: 'standard' } });
    const allowed = await std.run([
      { content: '', toolCalls: [toolCall('open_tab', { url: 'https://example.org' }, 't1')] },
      { content: '完成' },
    ], () => 'allow-site');
    assert.equal(allowed.confirms.length, 1);
    assert.equal(std.browserState.controls.length, 1, 'allow-site 应本次执行');
    const saved = JSON.parse(fs.readFileSync(std.policyFile, 'utf8'));
    assert.deepEqual(saved.siteRules[ORIGIN], { action: null, tools: { open_tab: 'allow' }, egress: null });

    // 重新创建 agent 读取同一策略文件：站点规则自动放行
    const reloaded = await create({ policyFile: std.policyFile });
    const auto = await reloaded.run([
      { content: '', toolCalls: [toolCall('open_tab', { url: 'https://example.org' }, 't2')] },
      { content: '完成' },
    ]);
    assert.equal(auto.confirms.length, 0, '持久站点规则应自动放行');
    assert.equal(reloaded.browserState.controls.length, 1);
    assert.equal(reloaded.agent.snapshot().policy.mode, 'standard');

    // deny 不执行
    const denied = await std.run([
      { content: '', toolCalls: [toolCall('close_tab', {}, 't3')] },
      { content: '完成' },
    ], () => 'deny');
    assert.equal(denied.confirms.length, 1);
    assert.equal(std.browserState.controls.length, 1, 'deny 不应执行工具');
    assert.equal(std.toolResults('close_tab')[0].error, t('agent.error.toolDenied'));
  });

  // ⑤ R3 每次确认且不可持久放行：allow-session / allow-site 都不产生授权。
  await test('R3 navigate 每次确认，不可会话/站点授权', async create => {
    const std = await create({ policy: { mode: 'standard' } });
    const first = await std.run([
      { content: '', toolCalls: [toolCall('navigate', { url: 'https://other.example/a' }, 'n1')] },
      { content: '完成' },
    ], () => 'allow-site');
    assert.equal(first.confirms.length, 1);
    const confirm = first.confirms[0];
    assert.equal(confirm.risk, 'R3');
    assert.equal(confirm.alwaysConfirm, true);
    assert.equal(confirm.persistable, false);
    assert.deepEqual(confirm.scopes, ['once']);
    assert.equal(confirm.templateKey, 'agent.confirm.navigate');
    assert.equal(confirm.message, t('agent.confirm.navigate', { url: 'https://other.example/a' }));
    assert.equal(confirm.detail, 'https://other.example/a');
    assert.equal(confirm.origin, ORIGIN);
    assert.equal(std.browserState.controls.length, 1, 'allow-site 仍应本次执行');
    assert.deepEqual(siteRulesOf(std.policyFile), {}, 'R3 不得写入站点规则');

    const second = await std.run([
      { content: '', toolCalls: [toolCall('navigate', { url: 'https://other.example/a' }, 'n2')] },
      { content: '完成' },
    ], () => 'allow-session');
    assert.equal(second.confirms.length, 1, 'R3 后续调用仍必须确认');
    assert.equal(second.confirms[0].persistable, false);
    assert.equal(std.browserState.controls.length, 2);

    const third = await std.run([
      { content: '', toolCalls: [toolCall('navigate', { url: 'https://other.example/a' }, 'n3')] },
      { content: '完成' },
    ], () => 'allow');
    assert.equal(third.confirms.length, 1, 'allow-session 也不得产生 R3 授权');
    assert.deepEqual(siteRulesOf(std.policyFile), {});
  });

  // ⑥ 无痕：R2 仍逐次确认、persistable=false、传 allow-site 不写规则。
  await test('无痕标签：确认不可持久、allow-site 不写站点规则', async create => {
    const incog = await create({ policy: { mode: 'standard' }, incognito: true });
    const first = await incog.run([
      { content: '', toolCalls: [toolCall('open_tab', { url: 'https://example.org' }, 'i1')] },
      { content: '完成' },
    ], () => 'allow-site');
    assert.equal(first.confirms.length, 1);
    assert.equal(first.confirms[0].persistable, false);
    assert.deepEqual(first.confirms[0].scopes, ['once']);
    assert.equal(incog.browserState.controls.length, 1, '无痕下仍本次允许');
    assert.deepEqual(siteRulesOf(incog.policyFile), {}, '无痕不得写站点规则');

    const second = await incog.run([
      { content: '', toolCalls: [toolCall('open_tab', { url: 'https://example.org' }, 'i2')] },
      { content: '完成' },
    ], () => 'allow-session');
    assert.equal(second.confirms.length, 1, '无痕下每次都要确认');
    assert.equal(incog.browserState.controls.length, 2);
  });

  // ⑦ 只读运行模式：R2/R3 直接拒绝不弹确认，R1 自动放行，运行不中断。
  await test('runtimeMode=readonly：R2/R3 直接拒绝不弹确认，R1 放行，运行继续', async create => {
    const ro = await create({ runtimeMode: 'readonly' });
    assert.deepEqual(ro.agent.snapshot().policy, { mode: 'standard', runtimeMode: 'readonly', caps: getRuntimeModeCaps('readonly') });
    const { confirms, state } = await ro.run([
      {
        content: '',
        toolCalls: [
          toolCall('open_tab', { url: 'https://example.org' }, 'r1'),
          toolCall('navigate', { url: 'https://example.org' }, 'r2'),
          toolCall('set_theme', { mode: 'dark' }, 'r3'),
        ],
      },
      { content: '完成' },
    ]);
    assert.equal(confirms.length, 0, '只读模式不应弹出确认');
    assert.equal(state.error, '', '运行不应因拒绝而中断');
    assert.equal(ro.browserState.controls.length, 1, '只有 R1 工具执行');
    assert.deepEqual(ro.browserState.controls[0], { name: 'set_theme', args: { mode: 'dark' } });
    assert.equal(ro.toolResults('open_tab')[0].error, t('agent.error.runtimeDenied'));
    assert.equal(ro.toolResults('navigate')[0].error, t('agent.error.runtimeDenied'));
    assert.equal(ro.toolResults('set_theme')[0].ok, true);
    const calls = ro.lastAssistant()?.toolCalls ?? [];
    assert.deepEqual(calls.map(call => call.status), ['denied', 'denied', 'done']);
    assert.deepEqual(calls.map(call => call.isError), [true, true, false]);
    const last = ro.agent.snapshot().messages[ro.agent.snapshot().messages.length - 1];
    assert.equal(last.content, '完成', '模型在收到错误后应继续完成回答');
  });

  // ⑧ fill_saved_login：仅确认一次（含 username/origin），拒绝后同参数不再确认。
  await test('fill_saved_login 只弹一次确认，文案含账号与站点，拒绝后同参数 deniedBefore', async create => {
    const h = await create({ policy: { mode: 'standard' } });
    const args = { username: 'alice@example.com' };
    const denied = await h.run([
      { content: '', toolCalls: [toolCall('fill_saved_login', args, 'f1')] },
      { content: '', toolCalls: [toolCall('fill_saved_login', args, 'f2')] },
      { content: '完成' },
    ], () => 'deny');
    assert.equal(denied.confirms.length, 1, 'fill_saved_login 只应确认一次且不重复弹窗');
    const confirm = denied.confirms[0];
    assert.equal(confirm.kind, 'action');
    assert.equal(confirm.name, 'fill_saved_login');
    assert.equal(confirm.tool, 'fill_saved_login');
    assert.equal(confirm.risk, 'R2');
    assert.equal(confirm.alwaysConfirm, true);
    assert.equal(confirm.persistable, false);
    assert.deepEqual(confirm.scopes, ['once']);
    assert.ok(confirm.message.includes('alice@example.com'), '确认文案应包含账号：' + confirm.message);
    assert.ok(confirm.message.includes(ORIGIN), '确认文案应包含站点：' + confirm.message);
    assert.equal(confirm.message, t('agent.confirm.fillSavedLogin', { username: 'alice@example.com', origin: ORIGIN }));
    assert.equal(h.browserState.scripts.length, 0, '拒绝后不应注入页面脚本');
    const outputs = h.toolResults('fill_saved_login');
    assert.equal(outputs.length, 2);
    assert.equal(outputs[0].error, t('agent.error.toolDenied'));
    assert.equal(outputs[1].error, t('agent.error.deniedBefore'));

    const allowed = await h.run([
      { content: '', toolCalls: [toolCall('fill_saved_login', args, 'f3')] },
      { content: '完成' },
    ], () => 'allow');
    assert.equal(allowed.confirms.length, 1, '允许路径同样只确认一次');
    assert.equal(h.browserState.scripts.length, 1, '确认后应注入一次填充脚本');
    const result = h.toolResults('fill_saved_login')[2];
    assert.equal(result.ok, true);
    assert.equal(result.username, 'alice@example.com');
    assert.equal(result.origin, ORIGIN);
    assert.equal(JSON.stringify(result).includes(CREDENTIAL.password), false, '工具结果不应包含密码明文');
    assert.equal(JSON.stringify(allowed.confirms[0]).includes(CREDENTIAL.password), false, '确认载荷不应包含密码明文');
  });

  // ⑨ 确认队列：多个待确认按顺序逐个出现；cancel 清空队列且无残留。
  await test('确认队列先进先出：queueLength 变化、id 不同；cancel 清空队列', async create => {
    const std = await create({ policy: { mode: 'standard' } });
    const order = [];
    const { confirms } = await std.run([
      {
        content: '',
        toolCalls: [
          toolCall('open_tab', { url: 'https://a.example' }, 'q1'),
          toolCall('close_tab', {}, 'q2'),
        ],
      },
      { content: '完成' },
    ], confirm => {
      order.push({ name: confirm.name, queueLength: confirm.queueLength, id: confirm.id });
      return 'allow';
    });
    assert.equal(confirms.length, 2);
    assert.deepEqual(order.map(item => item.name), ['open_tab', 'close_tab']);
    assert.deepEqual(order.map(item => item.queueLength), [2, 1]);
    assert.notEqual(order[0].id, order[1].id);
    assert.deepEqual(std.browserState.controls.map(item => item.name), ['open_tab', 'close_tab']);

    // cancel：队列清空、挂起确认以取消处理、后续工具不执行。
    std.service.script(
      {
        content: '',
        toolCalls: [
          toolCall('open_tab', { url: 'https://b.example' }, 'q3'),
          toolCall('close_tab', {}, 'q4'),
        ],
      },
      { content: '完成' },
    );
    assert.deepEqual(std.agent.send(std.intentTextForScript([{
      content: '',
      toolCalls: [
        toolCall('open_tab', { url: 'https://b.example' }, 'q3'),
        toolCall('close_tab', {}, 'q4'),
      ],
    }])), {});
    const deadline = Date.now() + 2000;
    let pending = null;
    while (Date.now() < deadline) {
      pending = std.agent.snapshot().confirm;
      if (pending) break;
      await sleep(5);
    }
    assert.ok(pending, '应出现队首确认');
    assert.equal(pending.queueLength, 2);
    const controlsBefore = std.browserState.controls.length;
    assert.deepEqual(std.agent.cancel(), {});
    const after = std.agent.snapshot();
    assert.equal(after.confirm, null, 'cancel 后应清空确认队列');
    assert.equal(after.running, false);
    assert.ok(std.agent.confirmTool({ id: pending.id, decision: 'allow' }).error, '队列清空后确认应返回错误');
    await sleep(30);
    assert.equal(std.browserState.controls.length, controlsBefore, '取消后不应再执行队列中的工具');
    assert.equal(std.agent.snapshot().confirm, null);
  });

  // ⑩ onConfirm 注入：策略仍生效（strict 下 R1 经 onConfirm 放行；拒绝后同参数不重复回调）。
  await test('onConfirm 注入仍生效且策略判定不绕过', async create => {
    const calls = [];
    let answer = true;
    const h = await create({
      policy: { mode: 'strict' },
      onConfirm: payload => {
        calls.push(payload);
        return answer;
      },
    });
    const allowed = await h.run([
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'o1')] },
      { content: '完成' },
    ]);
    assert.equal(allowed.confirms.length, 0, 'onConfirm 模式下不进入侧栏队列');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'set_theme');
    assert.equal(calls[0].risk, 'R1');
    assert.equal(calls[0].scopes.join(','), 'once');
    assert.equal(h.browserState.controls.length, 1, 'onConfirm 返回 true 应执行工具');

    answer = false;
    const denied = await h.run([
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'light' }, 'o2')] },
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'light' }, 'o3')] },
      { content: '完成' },
    ]);
    assert.equal(denied.confirms.length, 0);
    assert.equal(calls.length, 2, '同一参数被拒绝后本次运行不再重复询问');
    assert.equal(h.browserState.controls.length, 1, '拒绝后不应执行工具');
    const outputs = h.toolResults('set_theme');
    assert.equal(outputs[outputs.length - 1].error, t('agent.error.deniedBefore'));
  });

  // ⑪ setPolicyMode：校验、写回 policyFile 并即时切换行为；损坏文件回退 standard 并给出警告。
  await test('setPolicyMode 写回策略文件并切换行为；损坏配置回退 standard', async create => {
    const h = await create();
    assert.deepEqual(h.agent.getPolicyState(), { mode: 'standard', runtimeMode: 'standard', siteRules: 0, warning: '' });
    assert.ok(h.agent.setPolicyMode('loose').error, '非法模式应返回错误');
    assert.equal(h.agent.snapshot().policy.mode, 'standard');

    const changed = h.agent.setPolicyMode('strict');
    assert.ok(!changed.error);
    assert.equal(changed.state.policy.mode, 'strict');
    const saved = JSON.parse(fs.readFileSync(h.policyFile, 'utf8'));
    assert.equal(saved.mode, 'strict');
    assert.equal(saved.version, 1);
    assert.equal(h.agent.setPolicyMode('strict').state.policy.mode, 'strict');

    const needConfirm = await h.run([
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'p1')] },
      { content: '完成' },
    ]);
    assert.equal(needConfirm.confirms.length, 1, '严格模式下 R1 需要确认');

    const back = h.agent.setPolicyMode('standard');
    assert.equal(back.state.policy.mode, 'standard');
    assert.equal(JSON.parse(fs.readFileSync(h.policyFile, 'utf8')).mode, 'standard');
    const auto = await h.run([
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'light' }, 'p2')] },
      { content: '完成' },
    ]);
    assert.equal(auto.confirms.length, 0, '切换标准模式后 R1 自动执行');

    // 损坏的策略文件：回退 standard 并暴露警告
    const broken = await create({ policy: '{not-json' });
    const state = broken.agent.snapshot();
    assert.equal(state.policy.mode, 'standard');
    assert.ok(typeof state.policyWarning === 'string' && state.policyWarning.length > 0, '应暴露策略读取警告');
    const guarded = await broken.run([
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'p3')] },
      { content: '完成' },
    ]);
    assert.equal(guarded.confirms.length, 0, '损坏配置回退 standard 后 R1 自动执行');
    assert.equal(broken.browserState.controls.length, 1);
  });

  // ⑫ 无页面时 origin 为空：策略仍按工具默认判定，确认 origin 为空字符串。
  await test('无页面时 origin 为空，确认仍按策略执行', async create => {
    const h = await create({ hasPage: false, policy: { mode: 'strict' } });
    const { confirms } = await h.run([
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'e1')] },
      { content: '完成' },
    ]);
    assert.equal(confirms.length, 1);
    assert.equal(confirms[0].origin, '');
    assert.ok(confirms[0].message.includes(t('agent.confirm.unknownOrigin')));
    assert.equal(h.browserState.controls.length, 1);
  });

  const failed = results.filter(item => !item.ok);
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响测试结论。
    }
  }
  console.log(`\n${results.length - failed.length}/${results.length} 项测试通过`);
  if (failed.length) process.exitCode = 1;
}

main().catch(error => {
  console.error('测试初始化失败', error?.stack || error);
  process.exitCode = 1;
});
