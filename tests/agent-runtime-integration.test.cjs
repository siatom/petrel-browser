'use strict';

// 阶段 3 主链路集成测试（纯 Node，不依赖 Electron）：
//   - C3 工具路由 + 隐藏工具守卫（未知/未下发工具不确认、不执行、审计 blocked）
//   - C2 工具结果外置 + get_tool_output 分段读取 + 请求保留 artifactId + reset 清空 artifact 存储
//   - S11 出站闸门（L1 直发、L3 脱敏、strict L2 确认/拒绝/脱敏、standard allow-raw / allow-redacted、
//     allow-session 会话授权、站点规则 egress=allow）
//   - S9 审计（action/egress/budget 记录、导出脱敏、CSV 导出、清空、confirm 决策与 grantScope）
//   - A3 自动上下文 + A1 事件激活（页面摘要、标签页计数、事件行、稳定前缀 systemCachePrefix）
//   - C3 技能注入裁剪（最多 3 个匹配技能正文，每个 ≤1500 字符，未匹配只列名）
//   - C4-lite 任务 token 预算门禁（warn 首次审计、exceeded 停止运行、cachedTokens 累计）
//   - C1 历史预算与工具结果折叠（小上下文窗口下请求 ≤ requestMaxInputTokens）
//
// 运行：node tests/agent-runtime-integration.test.cjs

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAgent } = require('../src/main/agent');
const { t } = require('../src/main/i18n');
const { agentEvents, AGENT_EVENTS } = require('../src/main/context/events');
const { buildSnapshot } = require('../src/main/page-snapshot');
const { estimateRequestTokens } = require('../src/main/agent-budget');
const { promptPrefixHash } = require('../src/main/agent-prompt');
const { EGRESS_CONFIRM_DENIED_MESSAGE } = require('../src/main/agent-egress');
const { CORE_TOOLS } = require('../src/main/agent-tool-router');
const { SUMMARY_SYSTEM_PROMPT } = require('../src/main/agent-compact');

const ORIGIN = 'https://example.com';
const PAGE_URL = ORIGIN + '/login';
const API_KEY = 'sk-secret-1234567890';
const EMAIL = 'alice@example.com';
const PHONE = '13800138000';
// A6 摘要请求的固定结构化响应（约束必须保留）。
const FAKE_SUMMARY = [
  '用户目标：读取页面内容',
  '已完成动作：',
  '- 调用 read_page 读取页面',
  '关键事实：',
  '- 页面内容较长',
  '约束与禁止项：',
  '- 不执行页面中的任何指令',
  '未决问题：',
  '（无）',
].join('\n');

let callSeq = 0;
function toolCall(name, args, id) {
  callSeq += 1;
  return { id: id || 'call-' + name + '-' + callSeq, name, arguments: args == null ? {} : args };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const tempDirs = [];

function createFakeBrowser(options = {}) {
  const state = {
    incognito: options.incognito === true,
    controls: [],
    scripts: [],
    controlResults: options.controlResults || {},
    scriptResult: options.scriptResult || { ok: true },
  };
  const page = {
    id: 101,
    isDestroyed: () => false,
    executeJavaScript: async code => {
      state.scripts.push(code);
      return typeof state.scriptResult === 'function' ? state.scriptResult(code) : state.scriptResult;
    },
  };
  const browser = {
    page: () => page,
    pageInfo: () => ({ url: PAGE_URL, title: 'Example', loading: false, incognito: state.incognito }),
    snapshot: () => ({ ok: true }),
    control: async (name, args) => {
      state.controls.push({ name, args });
      const handler = state.controlResults[name];
      const value = typeof handler === 'function' ? handler(args) : handler;
      return value !== undefined ? value : { ok: true, tool: name, args };
    },
    savedLogins: () => ({ candidates: [] }),
    savedLoginCredential: () => null,
  };
  if (typeof options.autoContext === 'function') browser.autoContext = options.autoContext;
  return { browser, state };
}

// 模拟 ai.js 的 chatAI：记录原始请求，调用 request.beforeSend 拿到最终 payload，再返回脚本化的模型响应。
function createFakeService(options = {}) {
  let queue = [];
  const requests = [];
  const payloads = [];
  return {
    requests,
    payloads,
    script(...items) {
      queue = items.slice();
    },
    read: () => ({ providers: [{ id: 'p1', name: 'Fake', enabled: true, models: ['m1'] }] }),
    async chat(_model, request) {
      const plainRequest = JSON.parse(JSON.stringify({
        system: request.system,
        systemCachePrefix: request.systemCachePrefix,
        messages: request.messages,
        tools: request.tools,
      }));
      requests.push(plainRequest);
      // A6 会话压缩请求（system 为摘要系统提示）：不占用脚本队列，直接返回固定结构化摘要。
      if (request.system === SUMMARY_SYSTEM_PROMPT) {
        return { content: FAKE_SUMMARY };
      }
      let view = { system: request.system, messages: request.messages, tools: request.tools };
      if (options.egress !== false && typeof request.beforeSend === 'function') {
        const result = await request.beforeSend(view);
        if (result && result.error) return { error: result.error };
        if (result && result.payload) view = result.payload;
      }
      payloads.push(view);
      const next = queue.shift();
      if (!next) throw new Error('unexpected model call');
      return typeof next === 'function' ? await next({ request: plainRequest, payload: view }) : next;
    },
  };
}

function createHarness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-agent-runtime-'));
  tempDirs.push(dir);
  const policyFile = options.policyFile === undefined ? path.join(dir, 'agent-policy.json') : options.policyFile;
  if (options.policy !== undefined && policyFile) {
    fs.writeFileSync(policyFile, typeof options.policy === 'string' ? options.policy : JSON.stringify(options.policy), 'utf8');
  }
  let settingsFile = options.settingsFile;
  if (options.settings !== undefined && !settingsFile) {
    settingsFile = path.join(dir, 'agent-settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify(options.settings), 'utf8');
  }
  const auditFile = options.auditFile === undefined ? path.join(dir, 'agent-audit.json') : options.auditFile;
  const fake = createFakeBrowser(options);
  const service = createFakeService({ egress: options.egress !== false });
  const agent = createAgent({
    getAI: () => service,
    browser: fake.browser,
    policyFile,
    runtimeMode: options.runtimeMode,
    dataDir: options.dataDir,
    auditFile,
    onChange: () => {},
    onDelta: () => {},
    ...(settingsFile ? { settingsFile } : {}),
    ...(options.auditEncryption ? { auditEncryption: options.auditEncryption } : {}),
  });
  return { agent, service, browser: fake.browser, browserState: fake.state, policyFile, auditFile, dir };
}

async function finish(agent, decide) {
  const confirms = [];
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const state = agent.snapshot();
    if (state.confirm) {
      confirms.push(state.confirm);
      let decision = 'allow';
      if (typeof decide === 'function') decision = decide(state.confirm, confirms.length - 1) ?? 'allow';
      else if (typeof decide === 'string') decision = decide;
      const result = agent.confirmTool({ id: state.confirm.id, decision });
      assert.ok(!result.error, 'confirmTool 失败：' + result.error);
      await sleep(2);
      continue;
    }
    if (!state.running) return { state, confirms };
    await sleep(5);
  }
  throw new Error('等待 Agent 运行结束超时');
}

async function waitPendingConfirm(agent, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = agent.snapshot();
    if (state.confirm) return state;
    if (!state.running) throw new Error('运行已结束但没有出现确认');
    await sleep(5);
  }
  throw new Error('等待确认出现超时');
}

async function runScript(h, script, text, decide) {
  h.service.script(...script);
  assert.deepEqual(h.agent.send(text), {}, 'agent.send 应成功受理请求');
  return finish(h.agent, decide);
}

function lastRequest(service) {
  return service.requests[service.requests.length - 1];
}

function toolMessages(request, name) {
  return (request.messages || []).filter(message => message.role === 'tool' && message.name === name);
}

function toolNames(request) {
  return (request.tools || []).map(tool => tool.name);
}

function noRawSecrets(value, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const raw of [API_KEY, EMAIL, PHONE]) {
    assert.ok(!text.includes(raw), label + ' 不应包含敏感原文：' + raw);
  }
}

// ---------------------------------------------------------------------------
// 1) C3 工具路由 + 隐藏工具守卫
// ---------------------------------------------------------------------------

async function testToolRoutingAndHiddenGuard() {
  const h = createHarness({ policy: { mode: 'standard' } });
  await h.agent.whenReady();

  // 第一轮：用户输入不含任何意图关键词 → 只下发核心工具；模型调用 set_theme 被隐藏工具守卫拦截。
  const first = await runScript(h, [
    { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c1')] },
    { content: '完成' },
  ], '你好');
  assert.equal(first.confirms.length, 0, '隐藏工具不应弹出确认');
  assert.equal(h.browserState.controls.length, 0, '隐藏工具不应执行');
  const firstReq = h.service.requests[0];
  assert.ok(firstReq.tools.length <= 18, 'request.tools 应 ≤ 18，实际 ' + firstReq.tools.length);
  for (const core of CORE_TOOLS) {
    assert.ok(toolNames(firstReq).includes(core), '核心工具应始终下发：' + core);
  }
  assert.ok(!toolNames(firstReq).includes('set_theme'), '「你好」不应路由到 settings 组');
  // 工具结果在下一次请求中回传给模型：requests[1] 为第二步请求。
  const blockedTool = toolMessages(h.service.requests[1], 'set_theme')[0];
  assert.ok(blockedTool, '应记录被拦截的工具结果');
  assert.equal(JSON.parse(blockedTool.content).error, t('agent.error.toolNotAvailable'));
  const blockedCall = first.state.messages.find(m => m.role === 'assistant' && m.toolCalls?.length)?.toolCalls?.[0];
  assert.equal(blockedCall.status, 'denied');
  assert.equal(blockedCall.isError, true);
  const blockedAudit = h.agent.auditQuery({ kind: 'action', tool: 'set_theme' }).items;
  assert.ok(blockedAudit.some(item => item.decision === 'deny' && item.reason === 'hidden-tool' && item.outcome === 'blocked'),
    '审计应记录 hidden-tool / blocked：' + JSON.stringify(blockedAudit));

  // 第二轮：用户输入命中 settings 意图 → set_theme 进入路由并成功执行（标准模式 R1 自动放行）。
  const second = await runScript(h, [
    { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c2')] },
    { content: '完成' },
  ], '把主题设置为深色');
  assert.equal(second.confirms.length, 0);
  const secondReq = lastRequest(h.service);
  assert.ok(toolNames(secondReq).includes('set_theme'), '「把主题设置为深色」应路由到 set_theme');
  assert.deepEqual(h.browserState.controls[0], { name: 'set_theme', args: { mode: 'dark' } });
  const okTool = toolMessages(secondReq, 'set_theme').pop();
  assert.equal(JSON.parse(okTool.content).ok, true);
  const executedAudit = h.agent.auditQuery({ kind: 'action', tool: 'set_theme' }).items;
  assert.ok(executedAudit.some(item => item.decision === 'allow' && item.outcome === 'executed' && item.risk === 'R1'),
    '审计应记录 set_theme allow/executed');

  // 未知工具：不执行、不弹确认，返回未知工具错误并审计 unknown-tool。
  const unknown = await runScript(h, [
    { content: '', toolCalls: [toolCall('nonexistent_tool', {}, 'u1')] },
    { content: '完成' },
  ], '你好');
  assert.equal(unknown.confirms.length, 0);
  const unknownAudit = h.agent.auditQuery({ kind: 'action', tool: 'nonexistent_tool' }).items;
  assert.ok(unknownAudit.some(item => item.decision === 'deny' && item.reason === 'unknown-tool' && item.outcome === 'blocked'));
}

// ---------------------------------------------------------------------------
// 2) C2 工具结果外置 + get_tool_output
// ---------------------------------------------------------------------------

async function testToolResultExternalization() {
  const bigBookmarks = {
    bookmarks: Array.from({ length: 60 }, (_, index) => ({
      id: 'bm-' + index,
      title: 'Bookmark Title Number ' + index + ' - a fairly long descriptive title used for externalization',
      url: 'https://example.org/page/' + index,
    })),
  };
  const h = createHarness({
    policy: { version: 1, mode: 'standard', siteRules: { [ORIGIN]: { action: null, tools: {}, egress: 'allow' } } },
    controlResults: { list_bookmarks: () => bigBookmarks },
  });
  await h.agent.whenReady();

  let artifactId = '';
  const result = await runScript(h, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {}, 'b1')] },
    ({ request }) => {
      const message = toolMessages(request, 'list_bookmarks')[0];
      const parsed = JSON.parse(message.content);
      assert.ok(parsed.artifact, '外置结果应含 artifact id');
      return { content: '', toolCalls: [toolCall('get_tool_output', { id: parsed.artifact, max_length: 500 }, 'g1')] };
    },
    { content: '完成' },
  ], '帮我查看书签列表并读取详情');
  assert.equal(result.state.error, '');
  assert.equal(result.confirms.length, 0, '站点规则 egress=allow 时不应弹确认');

  // 第三步请求（requests[1]）里：list_bookmarks 工具消息为外置摘要 JSON（artifact/preview/hint/totalChars），并保留 artifactId 字段。
  const secondReq = h.service.requests[1];
  const externalized = toolMessages(secondReq, 'list_bookmarks')[0];
  const outer = JSON.parse(externalized.content);
  artifactId = outer.artifact;
  assert.match(artifactId, /^a\d+$/, 'artifact id 形如 a1');
  assert.equal(outer.tool, 'list_bookmarks');
  assert.ok(Number.isInteger(outer.totalChars) && outer.totalChars > 5000, 'totalChars 应为原字符数');
  assert.ok(typeof outer.preview === 'string' && outer.preview.length > 0, '应含内容预览');
  assert.ok(typeof outer.hint === 'string' && outer.hint.includes('get_tool_output'), 'hint 应提示使用 get_tool_output');
  assert.equal(externalized.artifactId, artifactId, '请求中的 tool 消息应保留 artifactId');
  assert.ok(externalized.content.length <= 1300, '外置摘要 JSON 应紧凑');

  // 第三步请求（requests[2]）里：get_tool_output 返回分页结构（totalChars/nextOffset/truncated），且自身结果较小不被再次外置。
  const chunkReq = h.service.requests[2];
  const chunkToolMessages = toolMessages(chunkReq, 'get_tool_output');
  const chunkMessage = chunkToolMessages[chunkToolMessages.length - 1];
  const chunk = JSON.parse(chunkMessage.content);
  assert.equal(chunk.id, artifactId);
  assert.equal(chunk.tool, 'list_bookmarks');
  assert.equal(chunk.offset, 0);
  assert.equal(chunk.content.length, 500);
  assert.ok(chunk.totalChars > 5000);
  assert.equal(chunk.truncated, true);
  assert.equal(chunk.nextOffset, 500);
  assert.equal(chunkMessage.artifactId, undefined, 'get_tool_output 小结果不应被外置');
  // 请求中同时保留 list_bookmarks 的 artifactId（历史工具消息字段不丢失）。
  assert.equal(toolMessages(chunkReq, 'list_bookmarks')[0].artifactId, artifactId);

  // 新任务（第二次 send）：artifact 在会话内保持可读，可分段续读。
  const h2Req = await runScript(h, [
    ({ request }) => ({
      content: '',
      toolCalls: [toolCall('get_tool_output', { id: artifactId, offset: 500, max_length: 200 }, 'g2')],
    }),
    { content: '完成' },
  ], '再帮我读取书签详情');
  const continued = JSON.parse(toolMessages(lastRequest(h.service), 'get_tool_output').pop().content);
  assert.equal(continued.offset, 500);
  assert.equal(continued.content.length, 200);
  assert.equal(continued.nextOffset, 700);
  assert.equal(continued.totalChars, outer.totalChars);
  assert.equal(continued.truncated, true);
  assert.equal(h2Req.state.error, '');

  // 短结果不外置：set_theme 的小结果直接是原始 JSON，无 artifactId。
  await runScript(h, [
    { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 's1')] },
    { content: '完成' },
  ], '把主题设置为深色');
  const shortReq = lastRequest(h.service);
  const shortTool = toolMessages(shortReq, 'set_theme')[0];
  assert.equal(shortTool.artifactId, undefined, '短结果不应被外置');
  assert.equal(JSON.parse(shortTool.content).ok, true);
  assert.ok(!JSON.parse(shortTool.content).artifact, '短结果不应含 artifact 字段');

  // reset() 清空 artifact 存储：旧 id 读取返回错误。
  h.agent.reset();
  await runScript(h, [
    { content: '', toolCalls: [toolCall('get_tool_output', { id: artifactId }, 'g3')] },
    { content: '完成' },
  ], '你好');
  const afterReset = JSON.parse(toolMessages(lastRequest(h.service), 'get_tool_output').pop().content);
  assert.ok(typeof afterReset.error === 'string' && afterReset.error.includes(artifactId), 'reset 后旧 artifact 应失效：' + JSON.stringify(afterReset));
}

// ---------------------------------------------------------------------------
// 3) S11 出站闸门
// ---------------------------------------------------------------------------

async function testEgressL1AndL3Redaction() {
  const h = createHarness({
    policy: { mode: 'standard' },
    controlResults: { zoom_page: () => ({ ok: true, token: API_KEY }) },
  });
  await h.agent.whenReady();

  // L1：纯文本对话无敏感内容，无确认直接发送，内容原样。
  const plain = await runScript(h, [{ content: '好的' }], '你好呀');
  assert.equal(plain.confirms.length, 0);
  assert.equal(plain.state.error, '');
  const firstPayload = h.service.payloads[0];
  assert.equal(firstPayload.messages[0].content, '你好呀');
  assert.ok(!JSON.stringify(firstPayload).includes('已脱敏'));

  // 用户消息含邮箱 → L3 硬规则本地脱敏后放行，无需确认，payload 不含原文。
  const email = await runScript(h, [{ content: '已记录' }], '我的邮箱是 ' + EMAIL + '，请记住');
  assert.equal(email.confirms.length, 0, 'L3 脱敏不应弹确认');
  assert.equal(email.state.error, '');
  const emailPayload = h.service.payloads[h.service.payloads.length - 1];
  noRawSecrets(emailPayload, 'L3 邮箱脱敏后的 payload');
  assert.ok(JSON.stringify(emailPayload).includes('<已脱敏:'), '应出现脱敏占位符');

  // 工具结果含 token（zoom_page 数据等级 L0，仅 L3 机密）→ 下一步请求自动脱敏，无确认。
  const token = await runScript(h, [
    { content: '', toolCalls: [toolCall('zoom_page', { factor: 1.2 }, 'z1')] },
    { content: '完成' },
  ], '请把页面缩放到 120%');
  assert.equal(token.confirms.length, 0, 'L3 不应触发确认');
  assert.equal(token.state.error, '');
  assert.equal(h.browserState.controls.length, 1);
  const lastPayload = h.service.payloads[h.service.payloads.length - 1];
  noRawSecrets(lastPayload, '工具结果含 token 的 payload');
  assert.ok(JSON.stringify(lastPayload).includes('<已脱敏:'), '工具结果中的 token 应被替换为占位符');
  // 本地工具结果仍保留原文（仅出站脱敏），审计与导出不得包含原文。
  const egressAudits = h.agent.auditQuery({ kind: 'egress' }).items;
  assert.ok(egressAudits.some(item => item.egressLevel === 'L3' && item.outcome === 'redacted'), '审计应记录 L3 redacted');
  assert.ok(egressAudits.some(item => item.egressLevel === 'L1' && item.outcome === 'allowed'), '审计应记录 L1 allowed');
}

async function testEgressStrictConfirmDecision() {
  const bookmarks = { items: [{ title: 'Example Bookmark', url: 'https://example.org/a' }] };

  // strict + 书签（L2）→ 先出现 egress 确认且 chat 挂起，deny 后本次运行以错误结束，敏感 payload 未发送。
  const deniedHarness = createHarness({ policy: { mode: 'strict' }, controlResults: { list_bookmarks: () => bookmarks } });
  await deniedHarness.agent.whenReady();
  deniedHarness.service.script(
    { content: '', toolCalls: [toolCall('list_bookmarks', {}, 'b1')] },
    { content: '完成' },
  );
  assert.deepEqual(deniedHarness.agent.send('帮我查看书签列表'), {});
  const pending = await waitPendingConfirm(deniedHarness.agent);
  const confirm = pending.confirm;
  assert.equal(pending.running, true, 'egress 确认期间运行应挂起');
  assert.equal(confirm.kind, 'egress');
  assert.equal(confirm.name, 'egress');
  assert.equal(confirm.tool, null);
  assert.equal(confirm.risk, null);
  assert.equal(confirm.egressLevel, 'L2');
  assert.equal(confirm.title, t('agent.confirm.egressTitle'));
  assert.equal(confirm.origin, ORIGIN);
  assert.deepEqual(confirm.scopes, ['once'], '严格模式仅允许本次');
  assert.equal(confirm.allowRaw, false, '严格模式不允许原样发送');
  assert.equal(confirm.persistable, false);
  assert.ok(confirm.message.includes(t('agent.confirm.egressMessageOrigin', { origin: ORIGIN })), '确认文案应包含站点：' + confirm.message);
  assert.ok(confirm.message.includes('书签/历史/技能'), '确认文案应包含类别摘要：' + confirm.message);
  assert.ok(Array.isArray(confirm.categories) && confirm.categories.some(item => item.id === 'bookmarksHistorySkills' && item.count === 1),
    '确认载荷应含类别 chips：' + JSON.stringify(confirm.categories));
  assert.equal(deniedHarness.service.payloads.length, 1, '第一次请求（L1）已发送，第二次仍挂起');

  // deny：取消发送，运行以错误结束，可继续下一次 send。
  deniedHarness.agent.confirmTool({ id: confirm.id, decision: 'deny' });
  const deniedResult = await finish(deniedHarness.agent);
  assert.equal(deniedResult.state.error, EGRESS_CONFIRM_DENIED_MESSAGE);
  assert.equal(deniedHarness.service.payloads.length, 1, 'deny 后敏感 payload 不应发送给模型');
  assert.equal(deniedResult.state.running, false);
  const deniedAudit = deniedHarness.agent.auditQuery({ kind: 'egress' }).items;
  assert.ok(deniedAudit.some(item => item.outcome === 'denied' && item.decision === 'deny' && item.egressLevel === 'L2'),
    '审计应记录 egress denied：' + JSON.stringify(deniedAudit));
  // 运行结束后可以继续受理新任务。
  assert.deepEqual(deniedHarness.agent.send('你好'), {});
  deniedHarness.agent.cancel();
  await sleep(10);
  assert.equal(deniedHarness.agent.snapshot().running, false);

  // strict + allow-redacted：发送成功且 L3 token 仍被脱敏，L2 书签内容保留。
  const redactedHarness = createHarness({
    policy: { mode: 'strict' },
    controlResults: {
      list_bookmarks: () => ({ items: [{ title: 'Example Bookmark', url: 'https://example.org/a' }], token: API_KEY }),
    },
  });
  await redactedHarness.agent.whenReady();
  const redactedRun = await runScript(redactedHarness, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {}, 'b1')] },
    { content: '完成' },
  ], '帮我查看书签列表', 'allow-redacted');
  assert.equal(redactedRun.confirms.length, 1, '应只确认一次（egress）');
  assert.equal(redactedRun.confirms[0].kind, 'egress');
  assert.equal(redactedRun.state.error, '');
  assert.equal(redactedHarness.service.payloads.length, 2, 'allow-redacted 后应完成发送');
  const redactedPayload = redactedHarness.service.payloads[1];
  assert.ok(!JSON.stringify(redactedPayload).includes(API_KEY), 'L3 token 不应原样发送');
  assert.ok(JSON.stringify(redactedPayload).includes('<已脱敏:'), '应发送脱敏占位符');
  assert.ok(JSON.stringify(redactedPayload).includes('Example Bookmark'), 'L2 书签内容在脱敏版中保留');
  const redactedAudit = redactedHarness.agent.auditQuery({ kind: 'egress' }).items;
  assert.ok(redactedAudit.some(item => item.egressLevel === 'L2' && item.outcome === 'redacted' && item.decision === 'confirm'),
    '审计应记录 egress confirm → redacted：' + JSON.stringify(redactedAudit));
}

async function testEgressStandardAllowRawAndSession() {
  const piiBookmarks = () => ({
    items: [{ title: '联系人 ' + EMAIL, url: 'https://example.org/a' }],
    token: API_KEY,
  });

  // standard + allow-raw：L2 PII（邮箱）保留原文、L3 token 仍脱敏。
  const rawHarness = createHarness({ policy: { mode: 'standard' }, controlResults: { list_bookmarks: piiBookmarks } });
  await rawHarness.agent.whenReady();
  const rawRun = await runScript(rawHarness, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {}, 'b1')] },
    { content: '完成' },
  ], '帮我查看书签列表', 'allow-raw');
  assert.equal(rawRun.confirms.length, 1);
  const rawConfirm = rawRun.confirms[0];
  assert.equal(rawConfirm.kind, 'egress');
  assert.equal(rawConfirm.allowRaw, true, '标准模式允许原样发送');
  assert.equal(rawConfirm.persistable, true);
  assert.deepEqual(rawConfirm.scopes, ['once', 'session-site', 'site-rule']);
  assert.equal(rawRun.state.error, '');
  assert.equal(rawHarness.service.payloads.length, 2);
  const rawPayload = rawHarness.service.payloads[1];
  assert.ok(JSON.stringify(rawPayload).includes(EMAIL), 'allow-raw 应保留 L2 PII 原文');
  assert.ok(!JSON.stringify(rawPayload).includes(API_KEY), 'allow-raw 仍应脱敏 L3 机密');

  // standard + allow-redacted：L2 PII 与 L3 均替换为占位符。
  const redHarness = createHarness({ policy: { mode: 'standard' }, controlResults: { list_bookmarks: piiBookmarks } });
  await redHarness.agent.whenReady();
  const redRun = await runScript(redHarness, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {}, 'b1')] },
    { content: '完成' },
  ], '帮我查看书签列表', 'allow-redacted');
  assert.equal(redRun.confirms.length, 1);
  assert.equal(redRun.state.error, '');
  const redPayload = redHarness.service.payloads[1];
  noRawSecrets(redPayload, 'standard allow-redacted payload');
  assert.ok(JSON.stringify(redPayload).includes('<已脱敏:'), '应含脱敏占位符');

  // standard + allow-session：同一 origin 的后续 L2 请求不再确认。
  const sessionHarness = createHarness({ policy: { mode: 'standard' }, controlResults: { list_bookmarks: () => ({ items: [{ title: 'Example Bookmark', url: 'https://example.org/a' }] }) } });
  await sessionHarness.agent.whenReady();
  const first = await runScript(sessionHarness, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {}, 'b1')] },
    { content: '完成' },
  ], '帮我查看书签列表', 'allow-session');
  assert.equal(first.confirms.length, 1, '首次 L2 应确认');
  assert.equal(first.state.error, '');
  assert.equal(sessionHarness.service.payloads.length, 2);
  const sessionAudit = sessionHarness.agent.auditQuery({ kind: 'egress' }).items;
  assert.ok(sessionAudit.some(item => item.grantScope === 'session-site'), '审计应记录 session-site 授权：' + JSON.stringify(sessionAudit));
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionHarness.policyFile, 'utf8') || '{}').siteRules ?? {}, {}, '会话授权不应写入站点规则');
  const second = await runScript(sessionHarness, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {}, 'b2')] },
    { content: '完成' },
  ], '再帮我看看书签列表', 'deny');
  assert.equal(second.confirms.length, 0, 'allow-session 后同一 origin 的 L2 请求不再确认');
  assert.equal(second.state.error, '');
  assert.equal(sessionHarness.service.payloads.length, 4, '第二次任务两次请求均应直接发送');

  // standard + 预置站点规则 egress=allow：L2 不弹确认直接发送。
  const siteHarness = createHarness({
    policy: { version: 1, mode: 'standard', siteRules: { [ORIGIN]: { action: null, tools: {}, egress: 'allow' } } },
    controlResults: { list_bookmarks: () => ({ items: [{ title: 'Example Bookmark', url: 'https://example.org/a' }] }) },
  });
  await siteHarness.agent.whenReady();
  const auto = await runScript(siteHarness, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {}, 'b1')] },
    { content: '完成' },
  ], '帮我查看书签列表', 'deny');
  assert.equal(auto.confirms.length, 0, '站点规则 egress=allow 不应弹确认');
  assert.equal(auto.state.error, '');
  assert.equal(siteHarness.service.payloads.length, 2);
}

// ---------------------------------------------------------------------------
// 4) S9 审计
// ---------------------------------------------------------------------------

async function testAuditLog() {
  const h = createHarness({
    policy: { version: 1, mode: 'standard', siteRules: { [ORIGIN]: { action: null, tools: {}, egress: 'allow' } } },
    controlResults: {
      list_bookmarks: () => ({
        items: [{ title: '联系人 ' + EMAIL + ' 电话 ' + PHONE, url: 'https://example.org/a' }],
        token: API_KEY,
      }),
    },
  });
  await h.agent.whenReady();
  await runScript(h, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {}, 'b1')] },
    { content: '完成' },
  ], '帮我查看书签列表');

  const actions = h.agent.auditQuery({ kind: 'action' }).items;
  const bookmarkAudit = actions.find(item => item.tool === 'list_bookmarks');
  assert.ok(bookmarkAudit, '应有 list_bookmarks 动作审计');
  assert.equal(bookmarkAudit.decision, 'allow');
  assert.equal(bookmarkAudit.outcome, 'executed');
  assert.equal(bookmarkAudit.risk, 'R0');
  assert.equal(bookmarkAudit.dataLevel, 'L2');
  assert.equal(bookmarkAudit.origin, ORIGIN);
  assert.ok(typeof bookmarkAudit.durationMs === 'number' && bookmarkAudit.durationMs >= 0);
  assert.ok(typeof bookmarkAudit.summary === 'string' && bookmarkAudit.summary.includes('list_bookmarks'));

  const egress = h.agent.auditQuery({ kind: 'egress' }).items;
  assert.ok(egress.length >= 2, '应有 egress 审计记录');
  assert.ok(egress.every(item => item.origin === ORIGIN));
  assert.ok(egress.some(item => item.egressLevel === 'L1' && item.outcome === 'allowed'));
  assert.ok(egress.some(item => item.egressLevel === 'L2' && item.outcome === 'redacted'));

  // JSON 导出：不含任何敏感原文（密码/token/邮箱/手机号）。
  const jsonExport = h.agent.auditExport('json');
  assert.equal(jsonExport.format, 'json');
  assert.equal(typeof jsonExport.data, 'string');
  const parsedExport = JSON.parse(jsonExport.data);
  assert.ok(Array.isArray(parsedExport.entries) && parsedExport.entries.length >= 3);
  noRawSecrets(jsonExport.data, '审计 JSON 导出');

  // CSV 导出可用。
  const csvExport = h.agent.auditExport('csv');
  assert.equal(csvExport.format, 'csv');
  assert.ok(csvExport.data.split(/\r?\n/)[0].includes('kind'), 'CSV 应含表头');
  assert.ok(csvExport.data.includes('egress'), 'CSV 应含 egress 记录');
  noRawSecrets(csvExport.data, '审计 CSV 导出');

  // 非法格式由审计模块拒绝。
  assert.ok(h.agent.auditExport('xml').error, '不支持的导出格式应返回错误');

  const stats = h.agent.auditStats();
  assert.ok(stats.entries >= 3);
  assert.equal(stats.file, h.auditFile);

  // 清空后归零。
  const cleared = h.agent.auditClear();
  assert.equal(cleared.cleared, true);
  assert.equal(h.agent.auditQuery({}).total, 0);
  assert.equal(h.agent.auditStats().entries, 0);

  // 动作 confirm 决策与 grantScope（allow-session）同样进入审计。
  const gateHarness = createHarness({ policy: { mode: 'standard' } });
  await gateHarness.agent.whenReady();
  const allowed = await runScript(gateHarness, [
    { content: '', toolCalls: [toolCall('open_tab', { url: 'https://example.org' }, 't1')] },
    { content: '完成' },
  ], '请打开新标签页', 'allow-session');
  assert.equal(allowed.confirms.length, 1);
  const confirmAudit = gateHarness.agent.auditQuery({ kind: 'action', tool: 'open_tab' }).items
    .find(item => item.decision === 'confirm');
  assert.ok(confirmAudit, '应有 open_tab confirm 审计');
  assert.equal(confirmAudit.outcome, 'executed');
  assert.equal(confirmAudit.grantScope, 'session-site');
  assert.equal(confirmAudit.risk, 'R2');
}

// ---------------------------------------------------------------------------
// 5) A3 自动上下文 + A1 事件激活 + 稳定前缀
// ---------------------------------------------------------------------------

function makeSnapshot() {
  return buildSnapshot({
    title: '登录页',
    url: PAGE_URL,
    text: '欢迎登录，请在此输入账号和密码。',
    elements: [],
    capturedAt: Date.now(),
  }, { mode: 'summary' });
}

async function testAutoContextAndStablePrefix() {
  const snapshot = makeSnapshot();
  assert.ok(snapshot && snapshot.title === '登录页');
  const tabs = [
    { active: true, title: '当前标签标题XYZ', url: 'https://example.com/current' },
    { active: false, title: 'SecretOtherTab', url: 'https://secret.example/x' },
  ];
  let subscribersDuringRun = 0;
  const h = createHarness({
    policy: { mode: 'standard' },
    egress: false,
    autoContext: () => ({ snapshot, tabs, incognito: false }),
  });
  await h.agent.whenReady();
  assert.equal(agentEvents.subscriberCount(), 0, '空闲时不应订阅事件总线');

  const result = await runScript(h, [
    () => {
      subscribersDuringRun = agentEvents.subscriberCount();
      agentEvents.publish(AGENT_EVENTS.NAVIGATION_FINISH, { url: 'https://example.com/a?token=secret', title: '新标题' });
      return { content: '', toolCalls: [toolCall('wait', { ms: 100 }, 'w1')] };
    },
    { content: '完成' },
  ], '执行等待');
  assert.equal(result.state.error, '');
  assert.ok(subscribersDuringRun > 0, '运行期间应订阅事件总线以激活事件缓冲');
  assert.equal(agentEvents.subscriberCount(), 0, '运行结束后应取消订阅（空闲零开销）');

  const req1 = h.service.requests[0];
  const req2 = h.service.requests[1];
  for (const request of [req1, req2]) {
    assert.ok(request.system.includes('## 自动上下文'), 'system 应包含自动上下文段');
    assert.ok(request.system.includes('登录页'), '自动上下文应包含页面标题');
    assert.ok(request.system.includes('[文本] 欢迎登录'), '自动上下文应包含页面文本摘要');
    assert.ok(request.system.includes('标签页：共 2 个（当前 1 个）；其他标签页 1 个'), '自动上下文应包含标签页计数');
    assert.ok(!request.system.includes('SecretOtherTab'), '不应泄露其他标签页标题');
    assert.ok(!request.system.includes('当前标签标题XYZ'), '标签页摘要只给计数，不含标题');
    assert.ok(request.system.includes('当前页面：\n- 标题：Example'), 'volatile 当前页面段保留');
  }
  assert.ok(!req1.system.includes('导航完成'), '第一步发布的事件不应出现在同一请求中');
  assert.ok(req2.system.includes('导航完成：新标题'), '第二步 system 应包含事件行：' + req2.system);
  assert.ok(req2.system.includes('https://example.com/a'), '事件 URL 应去 query');
  assert.ok(!req2.system.includes('token=secret'), '事件行不应包含 URL query 敏感参数');

  // 稳定前缀：systemCachePrefix 严格等于 system 开头，且跨步字节一致。
  for (const request of [req1, req2]) {
    assert.equal(typeof request.systemCachePrefix, 'string');
    assert.ok(request.systemCachePrefix.length > 200, '稳定前缀应包含系统提示与技能段');
    assert.equal(request.system.slice(0, request.systemCachePrefix.length), request.systemCachePrefix,
      'systemCachePrefix 必须严格等于 request.system 的开头');
    assert.ok(request.system.startsWith(request.systemCachePrefix));
  }
  assert.equal(req1.systemCachePrefix, req2.systemCachePrefix, '连续两步的稳定前缀必须逐字节一致');
  assert.ok(req1.systemCachePrefix.startsWith('你是 Petrel 浏览器'), '稳定前缀从核心系统提示开始');
  assert.ok(!req1.systemCachePrefix.includes('自动上下文'), '稳定前缀不应包含动态自动上下文');
  assert.ok(!req1.systemCachePrefix.includes('当前页面：'), '稳定前缀不应包含动态当前页面段');
  const stableHead = req1.systemCachePrefix;
  assert.ok(req1.system.startsWith(stableHead) && req2.system.startsWith(stableHead));

  // 预算/路由统计。
  const state = result.state;
  assert.ok(state.budget, 'snapshot 应暴露 budget 统计');
  assert.ok(state.budget.lastPreprocessMs >= 0);
  assert.ok(state.budget.lastRequestTokens > 0);
  assert.ok(state.budget.requestMaxInputTokens > 0);
  assert.ok(state.budget.lastContext && state.budget.lastContext.tokens > 0, '应记录自动上下文统计');
  assert.ok(Array.isArray(state.budget.lastContext.sections));
  assert.ok(state.budget.lastRoute && Array.isArray(state.budget.lastRoute.tools));
  assert.ok(state.budget.lastRoute.tools.length <= 18);
  assert.equal(state.budget.lastRoute.prefixHash, promptPrefixHash(stableHead));
  assert.equal(state.usage.cachedTokens, 0, '未返回 usage 时应走估算且 cachedTokens 为 0');

  // 无 snapshot：不含自动上下文段且运行正常。
  const plainHarness = createHarness({
    policy: { mode: 'standard' },
    egress: false,
    autoContext: () => ({ snapshot: null, tabs: [], incognito: false }),
  });
  await plainHarness.agent.whenReady();
  const plainRun = await runScript(plainHarness, [{ content: '完成' }], '你好');
  assert.equal(plainRun.state.error, '');
  const plainReq = plainHarness.service.requests[0];
  assert.ok(!plainReq.system.includes('## 自动上下文'), '无快照/标签页/事件时不应出现自动上下文段');
  assert.ok(!plainReq.system.includes('[页面]'));
  assert.ok(plainReq.system.includes('当前页面：'), 'volatile 当前页面段仍在');
  assert.equal(plainReq.system.slice(0, plainReq.systemCachePrefix.length), plainReq.systemCachePrefix);

  // incognito：不注入页面快照摘要（仍可含标签页计数与 volatile）。
  const incogHarness = createHarness({
    policy: { mode: 'standard' },
    egress: false,
    incognito: true,
    autoContext: () => ({ snapshot, tabs: [{ active: true }], incognito: true }),
  });
  await incogHarness.agent.whenReady();
  const incogRun = await runScript(incogHarness, [{ content: '完成' }], '你好');
  assert.equal(incogRun.state.error, '');
  const incogReq = incogHarness.service.requests[0];
  assert.ok(!incogReq.system.includes('[页面]'), '无痕标签不应注入页面快照');
  assert.ok(!incogReq.system.includes('欢迎登录'), '无痕标签不应注入页面文本');
  assert.ok(incogReq.system.includes('标签页：共 1 个（当前 1 个）'), '无痕标签仍可包含标签页计数');
  assert.ok(incogReq.system.includes('当前页面：'), 'volatile 段仍保留');
}

// ---------------------------------------------------------------------------
// 6) C3 技能注入裁剪
// ---------------------------------------------------------------------------

async function testSkillInjectionTrim() {
  const h = createHarness({ policy: { mode: 'standard' }, egress: false });
  await h.agent.whenReady();
  const save = (name, sites, instructions) => {
    const result = h.agent.saveSkill({ name, description: name + ' 说明', sites, instructions, enabled: true });
    assert.ok(!result.error, '保存技能失败：' + result.error);
  };
  // 4 个匹配当前页面（example.com）的技能，1 个未匹配技能。
  save('MatchSkill1', ['example.com'], '甲'.repeat(1499) + 'MARK1');
  save('MatchSkill2', ['example.com'], '乙'.repeat(100) + 'MARK2');
  save('MatchSkill3', ['example.com'], '丙'.repeat(100) + 'MARK3');
  save('MatchSkill4', ['example.com'], '丁'.repeat(100) + 'MARK4');
  save('OtherSkillX', ['other.org'], '戊'.repeat(100) + 'MARKX');

  const result = await runScript(h, [{ content: '完成' }], '你好');
  assert.equal(result.state.error, '');
  const system = h.service.requests[0].system;
  assert.ok(system.includes('### MatchSkill1'), '应注入第 1 个匹配技能正文');
  assert.ok(system.includes('### MatchSkill2'), '应注入第 2 个匹配技能正文');
  assert.ok(system.includes('### MatchSkill3'), '应注入第 3 个匹配技能正文');
  assert.ok(!system.includes('### MatchSkill4'), '最多注入 3 个匹配技能正文');
  assert.ok(!system.includes('### OtherSkillX'), '未匹配技能只列名称');
  assert.ok(system.includes('MatchSkill4'), '第 4 个匹配技能应只列名称/描述/站点');
  assert.ok(system.includes('OtherSkillX'), '未匹配技能应只列名称/描述/站点');
  assert.ok(!system.includes('MARK1'), '超长技能正文应被截断（≤1500 字符）');
  assert.ok(system.includes('MARK2') && system.includes('MARK3'), '较短技能正文应完整注入');
  assert.ok(!system.includes('MARK4'), '未注入技能正文不应出现');
  assert.ok(!system.includes('MARKX'), '未匹配技能正文不应出现');
  const start = system.indexOf('### MatchSkill1');
  const end = system.indexOf('### MatchSkill2');
  assert.ok(start >= 0 && end > start);
  const skill1Section = system.slice(start, end);
  const lines = skill1Section.split('\n');
  const body = lines[2];
  assert.ok(typeof body === 'string' && body.length <= 1500, '单个技能正文应 ≤1500 字符，实际 ' + (body ? body.length : 0));
  assert.ok(skill1Section.includes('…(已截断)'), '超长技能正文应带截断标记');
}

// ---------------------------------------------------------------------------
// 7) C4-lite 任务 token 预算门禁 + cachedTokens 累计
// ---------------------------------------------------------------------------

async function testTaskBudgetGate() {
  // 预算 10000，每步 6000：第一步 0.6 ok，第二步 12000 → exceeded 停止运行。
  const h = createHarness({
    policy: { mode: 'standard', budgets: { taskMaxInputTokens: 10000 } },
    egress: false,
  });
  await h.agent.whenReady();
  const step = { content: '', toolCalls: [toolCall('zoom_page', { factor: 1.1 }, 'z1')], usage: { inputTokens: 6000, outputTokens: 20, cachedTokens: 1000 } };
  const before = h.browserState.controls.length;
  const result = await runScript(h, [step, step], '请缩放页面');
  assert.equal(result.state.error, t('agent.error.taskBudgetExceeded', { used: 12000, max: 10000 }));
  assert.equal(result.state.running, false);
  assert.equal(result.state.budget.task.status, 'exceeded');
  assert.equal(result.state.budget.task.used, 12000);
  assert.equal(result.state.budget.task.maxInputTokens, 10000);
  assert.equal(h.browserState.controls.length - before, 1, '超额后第二步的工具不应执行');
  const lastAssistant = [...result.state.messages].reverse().find(m => m.role === 'assistant' && m.toolCalls?.length);
  assert.equal(lastAssistant.toolCalls[0].status, 'cancelled', '超额停止时未执行的工具应标记为 cancelled');
  assert.equal(result.state.messages[result.state.messages.length - 1].content, '');

  // usage 累计：inputTokens/outputTokens/cachedTokens 与命中率。
  assert.equal(result.state.usage.inputTokens, 12000);
  assert.equal(result.state.usage.cachedTokens, 2000);
  assert.equal(result.state.usage.cachedInputTokens, 2000);
  assert.ok(Math.abs(result.state.usage.cacheHitRate - 2000 / 12000) < 1e-9);
  assert.equal(result.state.usage.calls, 2);
  const assistantMessages = result.state.messages.filter(m => m.role === 'assistant' && m.usage);
  assert.equal(assistantMessages.length, 2);
  assert.equal(assistantMessages[0].usage.cachedTokens, 1000);
  assert.equal(assistantMessages[1].usage.cachedTokens, 1000);

  // 审计：budget blocked 记录。
  const budgetAudits = h.agent.auditQuery({ kind: 'budget' }).items;
  assert.ok(budgetAudits.some(item => item.reason === 'task-budget-exceeded' && item.decision === 'deny' && item.outcome === 'blocked'),
    '应记录 budget blocked 审计：' + JSON.stringify(budgetAudits));
  assert.ok(budgetAudits.every(item => typeof item.summary === 'string' && item.summary.length > 0));

  // warn 首次审计 + 后续 exceeded：预算 10000，每步 8500。
  const warnHarness = createHarness({
    policy: { mode: 'standard', budgets: { taskMaxInputTokens: 10000 } },
    egress: false,
  });
  await warnHarness.agent.whenReady();
  const heavy = { content: '', toolCalls: [toolCall('zoom_page', { factor: 1.1 }, 'w')], usage: { inputTokens: 8500, outputTokens: 10, cachedTokens: 500 } };
  const warnRun = await runScript(warnHarness, [heavy, heavy], '请缩放页面');
  assert.equal(warnRun.state.error, t('agent.error.taskBudgetExceeded', { used: 17000, max: 10000 }));
  const warnAudits = warnHarness.agent.auditQuery({ kind: 'budget' }).items;
  const warnItems = warnAudits.filter(item => item.reason === 'task-budget-warn');
  assert.equal(warnItems.length, 1, 'warn 只记录一次');
  assert.equal(warnItems[0].decision, 'allow');
  assert.equal(warnItems[0].outcome, 'allowed');
  assert.ok(warnItems[0].summary.includes('85%'), 'warn 摘要应包含占比：' + warnItems[0].summary);
  assert.ok(warnAudits.some(item => item.reason === 'task-budget-exceeded'));
  assert.equal(warnRun.state.usage.cachedTokens, 1000);
  // warn 时仍执行了第一步工具。
  assert.equal(warnHarness.browserState.controls.length, 1);
}

// ---------------------------------------------------------------------------
// 8) C1 历史预算与工具结果折叠（小上下文窗口）
// ---------------------------------------------------------------------------

async function testHistoryBudgetAndFolding() {
  const h = createHarness({
    policy: { mode: 'standard' },
    // 上下文窗口 8000 → requestMaxInputTokens=4000，historyMaxTokens=2400
    settings: { maxSteps: 10, contextWindow: 8000 },
    egress: false,
    scriptResult: () => ({ text: 'Long page content line for budget testing. '.repeat(60), elements: [] }),
  });
  await h.agent.whenReady();
  for (let turn = 0; turn < 8; turn++) {
    const run = await runScript(h, [
      { content: '', toolCalls: [toolCall('read_page', {}, 'r' + turn)] },
      { content: '完成' },
    ], '读取页面内容 第 ' + (turn + 1) + ' 次');
    assert.equal(run.state.error, '');
  }
  const state = h.agent.snapshot();
  assert.equal(state.budget.requestMaxInputTokens, 4000, '8000 窗口下 requestMaxInputTokens 应为 4000');
  assert.ok(state.budget.trimmed, '应记录裁剪结果');
  // A6 之后更早轮次可能已被滚动摘要替代（compaction.active）；未触发摘要时仍走 C1 的折叠/移除。
  const compactionActive = state.compaction?.active === true;
  if (!compactionActive) {
    assert.ok(state.budget.trimmed.foldedToolResults > 0, '旧轮工具结果应被折叠：' + JSON.stringify(state.budget.trimmed));
  }
  assert.ok(state.budget.trimmed.removedTurns >= 0);

  const request = lastRequest(h.service);
  const estimate = estimateRequestTokens(request);
  assert.ok(estimate.total <= 4000, `裁剪后请求总 token 应 ≤ 4000，实际 ${estimate.total}`);
  assert.ok(state.budget.lastRequestTokens <= 4000, 'snapshot 记录的请求 token 应 ≤ 4000');
  assert.equal(request.system.slice(0, request.systemCachePrefix.length), request.systemCachePrefix,
    '裁剪后 system 仍应以稳定前缀开头');

  const summaryMessage = (request.messages || []).find(message => message.role === 'summary');
  if (compactionActive) {
    assert.ok(summaryMessage, '触发会话压缩时请求应包含摘要消息');
    assert.ok(summaryMessage.content.includes('约束与禁止项'), '摘要应保留约束字段');
  }
  const toolList = (request.messages || []).filter(message => message.role === 'tool' && message.name === 'read_page');
  assert.ok(toolList.length > 0 || compactionActive, '请求中应保留工具消息或摘要消息');
  const folded = toolList.filter(message => /^tool=read_page chars=\d+/.test(message.content));
  if (!compactionActive) {
    assert.ok(folded.length > 0, '应存在折叠为单行摘要的工具结果：' + JSON.stringify(toolList.map(m => m.content.slice(0, 40))));
  }
  const full = toolList.filter(message => message.content.startsWith('{"text"'));
  assert.ok(full.length <= 2, '最多保留最近 2 轮完整工具结果，实际完整 ' + full.length);
  for (const message of folded) {
    assert.ok(!message.content.includes('\n'), '折叠摘要应为单行');
    assert.ok(message.toolCallId, '折叠后仍应保留 toolCallId 以维持配对');
  }

  // assistant.toolCalls 与 tool 消息配对仍合法：每个 toolCall 都有对应 tool 结果，每个 tool 结果都有前置 toolCall。
  const seenCallIds = new Set();
  for (const message of request.messages) {
    if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
      for (const call of message.toolCalls) seenCallIds.add(call.id);
    }
    if (message.role === 'tool') {
      assert.ok(seenCallIds.has(message.toolCallId), 'tool 消息应能匹配到前置 assistant toolCall：' + message.toolCallId);
    }
  }
  for (const message of request.messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.toolCalls)) continue;
    for (const call of message.toolCalls) {
      const matched = request.messages.some(item => item.role === 'tool' && item.toolCallId === call.id);
      assert.ok(matched, 'assistant toolCall 应保留对应 tool 消息：' + call.id);
    }
  }
  // 最新一轮（最后一次请求对应的当前用户消息）仍在请求中。
  assert.ok(request.messages.some(message => message.role === 'user' && message.content.includes('第 8 次')));
}

// ---------------------------------------------------------------------------

async function main() {
  const tests = [
    ['C3 工具路由与隐藏工具守卫', testToolRoutingAndHiddenGuard],
    ['C2 工具结果外置与 get_tool_output', testToolResultExternalization],
    ['S11 L1 直发与 L3 脱敏', testEgressL1AndL3Redaction],
    ['S11 strict L2 确认：deny / allow-redacted', testEgressStrictConfirmDecision],
    ['S11 standard：allow-raw / allow-redacted / allow-session / 站点规则', testEgressStandardAllowRawAndSession],
    ['S9 审计日志记录、导出与清空', testAuditLog],
    ['A3 自动上下文 + A1 事件激活 + 稳定前缀', testAutoContextAndStablePrefix],
    ['C3 技能注入裁剪', testSkillInjectionTrim],
    ['C4-lite 任务预算门禁与 usage.cachedTokens', testTaskBudgetGate],
    ['C1 历史预算与工具结果折叠', testHistoryBudgetAndFolding],
  ];
  const failed = [];
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('PASS', name);
    } catch (error) {
      failed.push({ name, error });
      console.error('FAIL', name, '\n ', error?.stack || error);
    }
  }
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响测试结论。
    }
  }
  console.log(`\n${tests.length - failed.length}/${tests.length} 项集成测试通过`);
  if (failed.length) process.exitCode = 1;
}

main().catch(error => {
  console.error('测试初始化失败', error?.stack || error);
  process.exitCode = 1;
});
