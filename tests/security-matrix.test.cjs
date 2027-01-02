'use strict';

// S14 安全集成测试矩阵（纯 Node，不依赖 Electron；纳入 pnpm test 自动发现）。
// 运行：node tests/security-matrix.test.cjs
//
// 用真实 createAgent + mock AI service（调用 request.beforeSend 并捕获「beforeSend 视图」与「最终发送 payload」）
// + mock browser + 临时 policy/audit 文件，对 S14「安全矩阵」逐项断言：
//   §1 出站零泄漏矩阵（页面正文/表单/工具结果/保存的登录凭据 → 所有外发 payload 与审计无 L3 原文）
//   §2 L2 外发确认矩阵（strict/standard/无痕/站点规则/会话授权/类别开关 × 确认前后请求次数 × 决策分支）
//   §3 策略优先级矩阵（硬规则 > 无痕 > 严格模式 > 站点规则 > 会话授权 > 工具默认）
//   §4 确认拒绝 / 首拒即止 / deniedKeys（confirmTool 与 onConfirm 两条路径）
//   §5 脱敏占位符一致性（redactTextWithPlaceholders / redactToolOutput / scanPayload 口径一致且幂等）
//   §6 设置生效（policy 文件 / S13 权限中心 action / 站点规则 → 真实 Agent 行为）
//   §7 审计完整性（动作/外发/预算条目、17 字段白名单、无敏感原文、JSON/CSV 导出可解析）
//
// 断言以当前实现为准，不弱化安全断言；测试中记录的「实现说明」注释用于说明真实边界（见 §1 第 2 项与 §2 类别开关）。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAgent } = require('../src/main/agent');
const { t } = require('../src/main/i18n');
const {
  resolveActionDecision,
  resolveEgressDecision,
  ACTION_RISKS,
  DECISIONS,
  POLICY_REASONS,
} = require('../src/main/agent-policy');
const { handleAgentPolicyAction } = require('../src/main/agent-policy-actions');
const { defaultPolicySettings } = require('../src/main/agent-policy-store');
const {
  EGRESS_DENY_MESSAGE,
  EGRESS_CONFIRM_DENIED_MESSAGE,
  createEgressGate,
} = require('../src/main/agent-egress');
const { AUDIT_CSV_COLUMNS } = require('../src/main/agent-audit');
const {
  redactTextWithPlaceholders,
  redactToolOutput,
  createRedactionContext,
} = require('../src/main/redact');
const { getToolMeta } = require('../src/shared/agent-tool-meta');
const sharedPolicy = require('../src/shared/agent-policy');

// ---------------------------------------------------------------------------
// 常量与夹具
// ---------------------------------------------------------------------------

const ORIGIN = 'https://example.com';
const PAGE_URL = ORIGIN + '/login';

// 各场景使用的机密/敏感样例（互不包含，避免子串误判）。
const PASSWORD = 'Hunter2!Passw0rd';
const FORM_PASSWORD = 'Form-S3cret!Passw0rd';
const API_KEY = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';
const AUTH_TOKEN = 'sk-xxxxyyyy1234567890abcd';
const COOKIE_VALUE = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4';
const EMAIL = 'alice@example.com';
const PHONE = '13812345678';
const FORM_VALUE = '张三的搜索关键词';

// 审计条目白名单（17 个字段，与 README「审计日志」章节及 agent-audit.js 一致）。
const AUDIT_KEYS = new Set([
  'id', 'ts', 'kind', 'tool', 'risk', 'dataLevel', 'egressLevel', 'categories', 'origin',
  'decision', 'reason', 'outcome', 'grantScope', 'durationMs', 'tokens', 'error', 'summary',
]);

// C3 工具路由：用户文本需命中工具所属意图组，保证被测工具被下发（隐藏工具守卫保持生效）。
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

let toolSeq = 0;
function toolCall(name, args, id) {
  toolSeq += 1;
  return { id: id || 'call-' + name + '-' + toolSeq, name, arguments: args == null ? {} : args };
}

function intentTextForScript(script) {
  const groups = new Set();
  for (const item of script) {
    for (const call of item && Array.isArray(item.toolCalls) ? item.toolCalls : []) {
      const meta = getToolMeta(call?.name);
      if (meta) groups.add(meta.group);
    }
  }
  const hints = [...groups].map(group => GROUP_HINTS[group]).filter(Boolean);
  return '执行测试指令：' + hints.join(' ');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-security-matrix-'));
  tempDirs.push(dir);
  return dir;
}

process.on('exit', () => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响测试结论 */ }
  }
});

// 页面数据：正文含 password=/Authorization/Cookie 三类 L3，表单含普通值 + email + password。
const READ_PAGE_DATA = {
  title: '登录 - Example',
  url: PAGE_URL,
  text: `欢迎登录。password=abc123secret Authorization: Bearer ${AUTH_TOKEN} Cookie: sessionid=${COOKIE_VALUE}`,
  elements: [
    { ref: '1', tag: 'input', type: 'text', name: 'q', value: FORM_VALUE },
    { ref: '2', tag: 'input', type: 'email', name: 'email', value: EMAIL },
    { ref: '3', tag: 'input', type: 'password', name: 'pwd', value: FORM_PASSWORD },
  ],
};

// 仅含普通表单值（无 L3/PII）的页面数据：用于验证类别开关与"脱敏版/原样版"口径。
const PLAIN_FORM_DATA = {
  title: '搜索 - Example',
  url: ORIGIN + '/search',
  text: '搜索页面',
  elements: [
    { ref: '1', tag: 'input', type: 'text', name: 'q', value: FORM_VALUE },
  ],
};

function createFakeBrowser(options = {}) {
  const state = {
    incognito: options.incognito === true,
    origin: options.origin || ORIGIN,
    controls: [],
    scripts: [],
  };
  const page = {
    id: 101,
    isDestroyed: () => false,
    executeJavaScript: async code => {
      state.scripts.push(code);
      if (typeof options.scriptResult === 'function') return options.scriptResult(code);
      if (options.scriptResult !== undefined) return options.scriptResult;
      return { ok: true };
    },
  };
  const credential = { id: 'cred-1', username: EMAIL, origin: ORIGIN, password: PASSWORD };
  const browser = {
    page: () => page,
    pageInfo: () => ({ url: state.origin + '/page', title: 'Example', loading: false, incognito: state.incognito }),
    snapshot: () => ({ tabs: [{ title: 'Example', url: state.origin + '/page' }] }),
    control: async (name, args) => {
      state.controls.push({ name, args });
      const handler = options.controlResults && options.controlResults[name];
      const value = typeof handler === 'function' ? handler(args) : handler;
      return value !== undefined ? value : { ok: true, tool: name, args };
    },
    savedLogins: () => ({ candidates: [{ id: credential.id, username: credential.username, origin: credential.origin }] }),
    savedLoginCredential: id => (id === credential.id ? { ...credential } : null),
  };
  return { browser, state };
}

// 模拟 ai.js 的 chatAI：捕获 beforeSend 视图（入参）→ 调用 request.beforeSend → 记录最终发送 payload。
function createFakeService() {
  let queue = [];
  const views = [];
  const payloads = [];
  return {
    views,
    payloads,
    script(...items) { queue = items.slice(); },
    get pending() { return queue.length; },
    read: () => ({ providers: [{ id: 'p1', name: 'Fake', enabled: true, models: ['m1'] }] }),
    async chat(_model, request) {
      const view = JSON.parse(JSON.stringify({ system: request.system, messages: request.messages, tools: request.tools }));
      views.push(view);
      let payload = view;
      if (typeof request.beforeSend === 'function') {
        const outcome = await request.beforeSend({ system: request.system, messages: request.messages, tools: request.tools });
        if (outcome && outcome.error) return { error: outcome.error };
        if (outcome && outcome.payload) payload = JSON.parse(JSON.stringify(outcome.payload));
      }
      payloads.push(payload);
      const next = queue.shift();
      if (!next) throw new Error('unexpected model call');
      return typeof next === 'function' ? await next({ view, payload }) : next;
    },
  };
}

async function createHarness(options = {}) {
  const dir = makeTempDir();
  const policyFile = options.policyFile === undefined ? path.join(dir, 'agent-policy.json') : options.policyFile;
  if (options.policy !== undefined && policyFile) {
    fs.writeFileSync(policyFile, typeof options.policy === 'string' ? options.policy : JSON.stringify(options.policy), 'utf8');
  }
  const auditFile = options.auditFile === undefined ? path.join(dir, 'agent-audit.json') : options.auditFile;
  const fake = createFakeBrowser(options);
  const service = createFakeService();
  const agent = createAgent({
    getAI: () => service,
    browser: fake.browser,
    policyFile,
    runtimeMode: options.runtimeMode,
    auditFile,
    onChange: () => {},
    onDelta: () => {},
    ...(options.onConfirm ? { onConfirm: options.onConfirm } : {}),
  });
  await agent.whenReady();
  return { agent, service, browser: fake.browser, browserState: fake.state, policyFile, auditFile, dir };
}

function defaultDecision(confirm) {
  return confirm.kind === 'egress' ? 'allow-redacted' : 'allow';
}

// 驱动一次运行：遇到确认时按 decide（字符串 / 函数）回答（经 confirmTool，走侧栏同一路径）。
async function drive(agent, decide, timeout = 8000) {
  const confirms = [];
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = agent.snapshot();
    if (state.confirm) {
      confirms.push(state.confirm);
      let decision = typeof decide === 'function' ? decide(state.confirm, confirms.length - 1) : decide;
      if (decision === undefined || decision === null) decision = defaultDecision(state.confirm);
      const result = agent.confirmTool({ id: state.confirm.id, decision });
      assert.ok(!result.error, 'confirmTool 失败：' + result.error + '（decision=' + decision + '）');
      await sleep(2);
      continue;
    }
    if (!state.running) return { state, confirms };
    await sleep(5);
  }
  throw new Error('等待 Agent 运行结束超时');
}

// 驱动一次脚本化运行：用户文本按脚本涉及的工具自动合成意图关键词（保证工具路由下发），
// decide 可为字符串或 (confirm, index) => decision 函数（经 confirmTool，走侧栏同一路径）。
async function runScript(h, script, decide) {
  h.service.script(...script);
  const sent = h.agent.send(intentTextForScript(script));
  assert.deepEqual(sent, {}, 'agent.send 应成功受理请求');
  return drive(h.agent, decide);
}

// onConfirm 注入路径：无确认队列，直接等待运行结束。
async function waitIdle(agent, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = agent.snapshot();
    if (!state.running) return state;
    await sleep(5);
  }
  throw new Error('等待 Agent 运行结束超时');
}

async function runWithOnConfirm(h, script) {
  h.service.script(...script);
  const sent = h.agent.send(intentTextForScript(script));
  assert.deepEqual(sent, {}, 'agent.send 应成功受理请求');
  return waitIdle(h.agent);
}

function toolResultsOf(request, name) {
  const out = [];
  for (const message of request?.messages ?? []) {
    if (message.role !== 'tool' || message.name !== name) continue;
    try {
      out.push(JSON.parse(message.content));
    } catch {
      // C1 折叠后的较早轮次工具结果是一行文本摘要（非 JSON），不参与结果列表。
    }
  }
  return out;
}

function leakList(value, raws) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return raws.filter(raw => text.includes(raw));
}

function assertNoLeak(value, raws, label) {
  const leaked = leakList(value, raws);
  assert.deepEqual(leaked, [], label + ' 出现未脱敏原文：' + leaked.join(', '));
}

// 对所有审计条目做字段白名单 + 原文泄漏检查。
function assertAuditClean(agent, raws, label) {
  const { total, items } = agent.auditQuery({ limit: 500 });
  assert.equal(items.length, total, label + '：auditQuery 应返回全部条目');
  for (const item of items) {
    for (const key of Object.keys(item)) {
      assert.ok(AUDIT_KEYS.has(key), `${label}：审计条目出现非白名单字段 ${key}`);
    }
    assert.equal(typeof item.id, 'number');
    assert.equal(typeof item.ts, 'number');
    assertNoLeak(item, raws, `${label}(#${item.id} ${item.kind}/${item.reason || item.outcome})`);
  }
  return items;
}

// 最小 RFC4180 CSV 解析器（支持引号、双写引号、字段内逗号/换行）。
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (quoted) {
      if (ch === '"') {
        if (text[index + 1] === '"') { field += '"'; index += 1; }
        else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(field); field = ''; continue; }
    if (ch === '\r') continue;
    if (ch === '\n') { row.push(field); field = ''; rows.push(row); row = []; continue; }
    field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function readPolicyFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const BOOKMARK_WITH_SECRET = () => ({
  items: [{ title: '联系人 ' + EMAIL, url: 'https://example.org/a' }],
  token: API_KEY,
  headers: { authorization: 'Bearer ' + AUTH_TOKEN, cookie: 'sessionid=' + COOKIE_VALUE },
});

const readPageScriptResult = code => (code.includes('data-petrel-agent-ref') ? READ_PAGE_DATA : { ok: true });
const plainFormScriptResult = code => (code.includes('data-petrel-agent-ref') ? PLAIN_FORM_DATA : { ok: true });

// ---------------------------------------------------------------------------
// §1 出站零泄漏矩阵
// ---------------------------------------------------------------------------

test('§1.1 出站零泄漏：页面正文/表单中的密码、Authorization、Cookie 永不外发（allow-raw 也不外发 L3）', async () => {
  const h = await createHarness({ policy: { mode: 'standard' }, scriptResult: readPageScriptResult });
  const raws = [PASSWORD, FORM_PASSWORD, AUTH_TOKEN, COOKIE_VALUE, EMAIL];
  const res = await runScript(h, [
    { content: '', toolCalls: [toolCall('read_page', {})] },
    { content: '完成' },
  ], 'allow-raw');
  assert.equal(res.state.error, '');
  assert.equal(res.confirms.length, 1, 'L2 表单值应触发一次外发确认');
  assert.equal(res.confirms[0].kind, 'egress');
  assert.equal(res.confirms[0].egressLevel, 'L2');
  assert.equal(res.confirms[0].allowRaw, true, '标准模式允许选择原样发送');
  assert.ok(res.confirms[0].categories.some(item => item.id === 'formValues'));
  assertNoLeak(res.confirms, raws, '外发确认载荷');

  // 页面类工具结果在进入请求前已本地脱敏：beforeSend 视图与最终 payload 均无 L3 原文。
  assert.equal(h.service.views.length, 2, '两步请求：工具调用 + 最终回复');
  for (const [index, view] of h.service.views.entries()) {
    assertNoLeak(view, raws, 'beforeSend 视图 #' + index);
  }
  for (const [index, payload] of h.service.payloads.entries()) {
    assertNoLeak(payload, raws, '最终发送 payload #' + index);
  }

  const toolContent = h.service.payloads[1].messages.find(m => m.role === 'tool' && m.name === 'read_page').content;
  assert.ok(toolContent.includes('<已脱敏:password#'), '页面正文与密码框应替换为 password 占位符');
  assert.ok(toolContent.includes('<已脱敏:authorization#'), 'Authorization 应替换为 authorization 占位符');
  assert.ok(toolContent.includes('<已脱敏:cookie#'), 'Cookie 应替换为 cookie 占位符');
  assert.ok(toolContent.includes('<已脱敏:email#'), 'email 表单值（PII）应替换为 email 占位符');
  assert.ok(toolContent.includes(FORM_VALUE), '普通文本表单值（L2）按当前脱敏内核保留');
  assert.ok(!toolContent.includes('<<已脱敏'), '占位符不得被重复包裹');
  // L3 脱敏在本地结果阶段完成，闸门对已脱敏内容幂等：发送的工具结果与视图逐字节一致。
  const viewTool = h.service.views[1].messages.find(m => m.role === 'tool' && m.name === 'read_page');
  assert.equal(toolContent, viewTool.content, '闸门对已本地脱敏的工具结果应幂等（不重排占位符序号）');

  // 快照与审计同样无原文；审计字段白名单成立。
  assertNoLeak(res.state, raws, 'Agent 快照');
  const audits = assertAuditClean(h.agent, raws, '§1.1 审计');
  assert.ok(audits.some(item => item.kind === 'egress' && item.egressLevel === 'L2'), '应有 L2 外发审计');
  h.agent.cancel();
});

test('§1.2 出站零泄漏：浏览器控制类工具结果含密钥/Cookie/Authorization 时最终 payload 与审计无原文', async () => {
  // 实现说明：list_bookmarks 等 browser.control 类工具结果在组装请求前不做本地脱敏，
  // 因此 beforeSend 视图（进程内中间态，尚未出站）仍含原文；唯一出口的 S11 闸门负责统一脱敏后才发送。
  const h = await createHarness({
    policy: { mode: 'standard' },
    controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET },
  });
  const raws = [API_KEY, AUTH_TOKEN, COOKIE_VALUE, EMAIL];
  const res = await runScript(h, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
    { content: '完成' },
  ], 'allow-redacted');
  assert.equal(res.state.error, '');
  assert.equal(res.confirms.length, 1);
  assert.equal(res.confirms[0].kind, 'egress');
  assert.ok(res.confirms[0].categories.some(item => item.id === 'bookmarksHistorySkills'));
  assertNoLeak(res.confirms, raws, '外发确认载荷');

  // 最终发送给模型的 payload（所有请求）零原文，占位符齐全；所有 L3 均由闸门去掉。
  assert.equal(h.service.payloads.length, 2);
  for (const [index, payload] of h.service.payloads.entries()) {
    assertNoLeak(payload, raws, '最终发送 payload #' + index);
  }
  const sentTool = h.service.payloads[1].messages.find(m => m.role === 'tool' && m.name === 'list_bookmarks').content;
  assert.ok(sentTool.includes('<已脱敏:email#'), '脱敏版应把 email 替换为占位符');
  assert.ok(sentTool.includes('<已脱敏:token#'), 'token 字段应替换为 token 占位符');
  assert.ok(sentTool.includes('<已脱敏:authorization#'), 'authorization 字段应替换为 authorization 占位符');
  assert.ok(sentTool.includes('<已脱敏:cookie#'), 'cookie 字段应替换为 cookie 占位符');

  // 审计：无原文；外发决策记录为 confirm → redacted。
  const audits = assertAuditClean(h.agent, raws, '§1.2 审计');
  const egressL2 = audits.find(item => item.kind === 'egress' && item.egressLevel === 'L2' && item.decision === 'confirm');
  assert.ok(egressL2, '应记录 L2 外发确认审计：' + JSON.stringify(audits));
  assert.equal(egressL2.outcome, 'redacted');
  h.agent.cancel();
});

test('§1.3 出站零泄漏：保存的登录凭据 fill_saved_login 的密码明文不进入任何请求/确认/快照/审计', async () => {
  const h = await createHarness({
    policy: { mode: 'standard' },
    scriptResult: code => (code.includes('data-petrel-agent-ref') ? {} : {
      ok: true, filled: ['username', 'password'], submitted: false, mode: 'password', usernameFieldFound: true, passwordFieldFound: true,
    }),
  });
  const res = await runScript(h, [
    { content: '', toolCalls: [toolCall('fill_saved_login', { username: EMAIL })] },
    { content: '完成' },
  ], confirm => (confirm.kind === 'egress' ? 'allow-redacted' : 'allow'));
  assert.equal(res.state.error, '');
  // 两次确认：先动作确认（R2 alwaysConfirm），再外发确认（savedUsernames L2）。
  assert.equal(res.confirms.length, 2);
  assert.equal(res.confirms[0].kind, 'action');
  assert.equal(res.confirms[0].name, 'fill_saved_login');
  assert.equal(res.confirms[0].risk, 'R2');
  assert.equal(res.confirms[0].alwaysConfirm, true);
  assert.deepEqual(res.confirms[0].scopes, ['once']);
  assert.ok(res.confirms[0].message.includes(EMAIL), '动作确认文案应包含账号，便于用户确认');
  assert.equal(res.confirms[1].kind, 'egress');
  assert.ok(res.confirms[1].categories.some(item => item.id === 'savedUsernames'));

  const raws = [PASSWORD];
  assertNoLeak(res.confirms, raws, '确认载荷');
  for (const [index, view] of h.service.views.entries()) assertNoLeak(view, raws, 'beforeSend 视图 #' + index);
  for (const [index, payload] of h.service.payloads.entries()) assertNoLeak(payload, raws, '最终发送 payload #' + index);
  assertNoLeak(res.state, raws, 'Agent 快照');
  const audits = assertAuditClean(h.agent, raws, '§1.3 审计');
  assert.ok(audits.some(item => item.kind === 'action' && item.tool === 'fill_saved_login' && item.outcome === 'executed'));

  // 工具结果只含安全字段（不含密码）。
  const sentTool = h.service.payloads[1].messages.find(m => m.role === 'tool' && m.name === 'fill_saved_login');
  const parsed = JSON.parse(sentTool.content);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.filled.sort(), ['password', 'username']);
  assert.equal(parsed.passwordFieldFound, '<已脱敏:password#1>', '字段名含 password 的结果值被脱敏');
  // 同一请求内按占位符出现顺序编号：assistant 工具调用参数中的 username 先出现（email#1），工具结果中的 username 为 email#2。
  const assistantCall = h.service.payloads[1].messages
    .flatMap(message => message.toolCalls ?? [])
    .find(call => call.name === 'fill_saved_login');
  assert.equal(assistantCall.arguments.username, '<已脱敏:email#1>', '工具调用参数中的邮箱被脱敏');
  assert.equal(parsed.username, '<已脱敏:email#2>', '工具结果中的邮箱被脱敏');
  assert.equal('password' in parsed, false, '工具结果不得包含密码字段');
  h.agent.cancel();
});

// ---------------------------------------------------------------------------
// §2 L2 外发确认矩阵
// ---------------------------------------------------------------------------

test('§2.1 L2 外发判定矩阵：strict/standard/无痕/站点规则/会话授权/类别开关/只读的决策表', () => {
  const base = { level: 'L2', categories: ['formValues'], origin: ORIGIN, mode: 'standard' };
  const allSwitches = defaultPolicySettings().switches;
  const grant = { origin: ORIGIN, scope: 'session-site', kind: 'egress', level: 'L2' };
  const SESSION_SCOPES = ['once', 'session-site', 'site-rule'];
  const cases = [
    // [名称, 输入覆盖, 期望 action, 期望 reason, 期望 confirm（null 或 { scopes, allowRaw }）]
    ['strict 默认：逐次确认，仅 once，不允许原样', { mode: 'strict' }, DECISIONS.CONFIRM, POLICY_REASONS.STRICT_MODE, { scopes: ['once'], allowRaw: false }],
    ['strict + 站点放行：站点规则不生效', { mode: 'strict', siteRule: { egress: 'allow' } }, DECISIONS.CONFIRM, POLICY_REASONS.STRICT_MODE, { scopes: ['once'], allowRaw: false }],
    ['strict + 会话授权：会话授权不生效', { mode: 'strict', sessionGrant: grant }, DECISIONS.CONFIRM, POLICY_REASONS.STRICT_MODE, { scopes: ['once'], allowRaw: false }],
    ['standard 默认：确认，可本次/会话/站点，可原样', {}, DECISIONS.CONFIRM, POLICY_REASONS.TOOL_DEFAULT, { scopes: SESSION_SCOPES, allowRaw: true }],
    ['standard + 站点放行：站点规则生效', { siteRule: { egress: 'allow' } }, DECISIONS.ALLOW, POLICY_REASONS.SITE_RULE, null],
    ['standard + 站点要求确认：升级为确认', { siteRule: { egress: 'confirm' } }, DECISIONS.CONFIRM, POLICY_REASONS.SITE_RULE, { scopes: SESSION_SCOPES, allowRaw: true }],
    ['standard + 站点 deny：外发规则契约仅支持 allow/confirm，deny 不作为放行，回退默认确认（fail-safe）', { siteRule: { egress: 'deny' } }, DECISIONS.CONFIRM, POLICY_REASONS.TOOL_DEFAULT, { scopes: SESSION_SCOPES, allowRaw: true }],
    ['standard + 会话授权：直接放行（发送脱敏版）', { sessionGrant: grant }, DECISIONS.ALLOW, POLICY_REASONS.SESSION_GRANT, null],
    ['standard + 站点放行 + 会话授权：站点优先', { siteRule: { egress: 'allow' }, sessionGrant: grant }, DECISIONS.ALLOW, POLICY_REASONS.SITE_RULE, null],
    ['无痕：强制逐次确认、仅 once、不允许原样（覆盖站点放行）', { incognito: true, siteRule: { egress: 'allow' } }, DECISIONS.CONFIRM, POLICY_REASONS.INCOGNITO, { scopes: ['once'], allowRaw: false }],
    ['无痕 + 会话授权：会话授权不生效', { incognito: true, sessionGrant: grant }, DECISIONS.CONFIRM, POLICY_REASONS.INCOGNITO, { scopes: ['once'], allowRaw: false }],
    ['无痕 + strict：无痕优先于严格模式', { incognito: true, mode: 'strict' }, DECISIONS.CONFIRM, POLICY_REASONS.INCOGNITO, { scopes: ['once'], allowRaw: false }],
    ['类别开关关闭：直接拒绝（先于严格/站点/会话）', { switches: { ...allSwitches, formValues: false } }, DECISIONS.DENY, POLICY_REASONS.TOOL_DEFAULT, null],
    ['类别开关关闭 + strict + 站点放行：仍拒绝', { mode: 'strict', siteRule: { egress: 'allow' }, switches: { ...allSwitches, formValues: false } }, DECISIONS.DENY, POLICY_REASONS.TOOL_DEFAULT, null],
    ['其他类别关闭不影响 formValues', { switches: { ...allSwitches, network: false } }, DECISIONS.CONFIRM, POLICY_REASONS.TOOL_DEFAULT, { scopes: SESSION_SCOPES, allowRaw: true }],
    ['只读运行模式：L2 直接拒绝', { runtimeMode: 'readonly' }, DECISIONS.DENY, POLICY_REASONS.RUNTIME_MODE, null],
  ];
  for (const [name, patch, action, reason, confirm] of cases) {
    const decision = resolveEgressDecision({ ...base, ...patch });
    assert.equal(decision.action, action, name + '：action');
    assert.equal(decision.reason, reason, name + '：reason');
    if (confirm) {
      assert.deepEqual(decision.requires.confirm, { ...confirm, preview: true }, name + '：confirm 载荷');
    } else {
      assert.equal(decision.requires.confirm, null, name + '：不应带 confirm');
    }
  }

  // L1 / L3 / L0 不受模式影响。
  assert.equal(resolveEgressDecision({ level: 'L0', origin: ORIGIN, mode: 'strict' }).action, DECISIONS.ALLOW);
  assert.equal(resolveEgressDecision({ level: 'L1', origin: ORIGIN, mode: 'strict' }).action, DECISIONS.ALLOW);
  assert.equal(resolveEgressDecision({ level: 'L1', origin: ORIGIN, siteRule: { egress: 'confirm' } }).reason, POLICY_REASONS.SITE_RULE);
  for (const patch of [
    { mode: 'strict' }, { mode: 'standard' }, { incognito: true }, { siteRule: { egress: 'allow' } },
    { sessionGrant: grant }, { runtimeMode: 'readonly' }, { switches: { ...allSwitches, formValues: false } },
  ]) {
    const l3 = resolveEgressDecision({ level: 'L3', origin: ORIGIN, mode: 'standard', ...patch });
    assert.equal(l3.action, DECISIONS.REDACT, 'L3 恒脱敏（硬规则），不受 ' + JSON.stringify(Object.keys(patch)) + ' 影响');
    assert.equal(l3.reason, POLICY_REASONS.HARD_RULE);
    assert.equal(l3.requires.confirm, null);
  }
});

test('§2.2 L2 外发确认前后请求次数：deny 不发送、allow-redacted 只发脱敏版、allow-raw 才发原文', async () => {
  const raws = [EMAIL, API_KEY, AUTH_TOKEN, COOKIE_VALUE];

  // deny：确认前只发送了首轮请求（L1），确认拒绝后不发送含 L2 的请求。
  {
    const h = await createHarness({ policy: { mode: 'standard' }, controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET } });
    const res = await runScript(h, [
      { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
      { content: '完成' },
    ], 'deny');
    assert.equal(res.confirms.length, 1, '应弹出一次外发确认');
    assert.equal(h.service.payloads.length, 1, '确认前只应有 1 次请求发出');
    assert.equal(h.service.views.length, 2, '第二次请求已组装并进入确认，但被拒绝后不发送');
    assert.equal(res.state.error, EGRESS_CONFIRM_DENIED_MESSAGE);
    assertNoLeak(h.service.payloads, raws, 'deny 已发送 payload');
    const audits = h.agent.auditQuery({ kind: 'egress' }).items;
    assert.equal(audits.some(item => item.outcome === 'denied' && item.decision === 'deny' && item.egressLevel === 'L2'), true);
    assert.equal(audits.some(item => item.egressLevel === 'L2' && (item.outcome === 'redacted' || item.outcome === 'allowed')), false, '拒绝后不得有 L2 发送记录');
    h.agent.cancel();
  }

  // allow-redacted：发送脱敏版（email/token/authorization/cookie 全为占位符）。
  {
    const h = await createHarness({ policy: { mode: 'standard' }, controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET } });
    const res = await runScript(h, [
      { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
      { content: '完成' },
    ], 'allow-redacted');
    assert.equal(res.confirms.length, 1);
    assert.equal(h.service.payloads.length, 2, '确认后应继续发送第二次请求');
    assert.equal(res.state.error, '');
    assertNoLeak(h.service.payloads[1], raws, 'allow-redacted payload');
    const tool = h.service.payloads[1].messages.find(m => m.role === 'tool' && m.name === 'list_bookmarks').content;
    assert.ok(tool.includes('<已脱敏:email#1>'), '脱敏版应使用占位符：' + tool);
    assert.ok(tool.includes('<已脱敏:token#1>'));
    const egress = h.agent.auditQuery({ kind: 'egress' }).items;
    assert.ok(egress.some(item => item.egressLevel === 'L2' && item.decision === 'confirm' && item.outcome === 'redacted'));
    h.agent.cancel();
  }

  // allow-raw：发送原样版（L2 email 保留原文），但 L3（token/authorization/cookie）仍脱敏。
  {
    const h = await createHarness({ policy: { mode: 'standard' }, controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET } });
    const res = await runScript(h, [
      { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
      { content: '完成' },
    ], 'allow-raw');
    assert.equal(res.confirms.length, 1);
    assert.equal(res.confirms[0].allowRaw, true);
    assert.equal(h.service.payloads.length, 2);
    assert.equal(res.state.error, '');
    const payloadText = JSON.stringify(h.service.payloads[1]);
    assert.ok(payloadText.includes(EMAIL), 'allow-raw 应保留 L2 email 原文');
    assertNoLeak(payloadText, [API_KEY, AUTH_TOKEN, COOKIE_VALUE], 'allow-raw payload 的 L3');
    assert.ok(payloadText.includes('<已脱敏:token#1>'));
    const egress = h.agent.auditQuery({ kind: 'egress' }).items;
    assert.ok(egress.some(item => item.egressLevel === 'L2' && item.decision === 'confirm' && item.outcome === 'redacted' && item.grantScope === 'once'));
    h.agent.cancel();
  }

  // 纯 L2（只有普通表单值、无 L3/PII）：allow-redacted 与 allow-raw 的差异仅由 PII/L3 决定；
  // 记录当前实现：普通文本表单值不在脱敏内核的占位范围内，脱敏版同样保留该值（见报告「观察项」）。
  {
    const red = await createHarness({ policy: { mode: 'standard' }, scriptResult: plainFormScriptResult });
    const redRun = await runScript(red, [
      { content: '', toolCalls: [toolCall('read_page', {})] },
      { content: '完成' },
    ], 'allow-redacted');
    assert.equal(redRun.confirms.length, 1);
    assert.equal(red.service.payloads.length, 2);
    const redTool = red.service.payloads[1].messages.find(m => m.role === 'tool' && m.name === 'read_page').content;
    red.agent.cancel();

    const raw = await createHarness({ policy: { mode: 'standard' }, scriptResult: plainFormScriptResult });
    const rawRun = await runScript(raw, [
      { content: '', toolCalls: [toolCall('read_page', {})] },
      { content: '完成' },
    ], 'allow-raw');
    assert.equal(rawRun.confirms.length, 1);
    const rawTool = raw.service.payloads[1].messages.find(m => m.role === 'tool' && m.name === 'read_page').content;
    raw.agent.cancel();

    assert.equal(redTool, rawTool, '仅含普通表单值时脱敏版与原样版一致（无 PII/L3/图像可脱敏）');
    assert.ok(redTool.includes(FORM_VALUE), '普通文本表单值按当前脱敏内核保留');
  }
});

test('§2.3 strict 外发确认：allowRaw=false，即使索要原样/会话/站点也只发脱敏版，且不写站点规则', async () => {
  const raws = [EMAIL, API_KEY, AUTH_TOKEN, COOKIE_VALUE];
  for (const decision of ['allow-raw', 'allow-session', 'allow-site']) {
    const h = await createHarness({ policy: { mode: 'strict' }, controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET } });
    const res = await runScript(h, [
      { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
      { content: '完成' },
    ], decision);
    assert.equal(res.confirms.length, 1, decision + '：strict 应确认一次');
    assert.equal(res.confirms[0].allowRaw, false, 'strict 下确认条不提供原样发送');
    assert.deepEqual(res.confirms[0].scopes, ['once']);
    assert.equal(res.confirms[0].persistable, false);
    assert.equal(h.service.payloads.length, 2, decision + '：确认后请求继续，但发送脱敏版');
    assert.equal(res.state.error, '');
    assertNoLeak(h.service.payloads[1], raws, 'strict ' + decision + ' payload');
    assert.ok(JSON.stringify(h.service.payloads[1]).includes('<已脱敏:email#1>'));
    assert.equal(readPolicyFile(h.policyFile).siteRules ?? undefined, undefined, '不得写入站点规则');
    const egress = h.agent.auditQuery({ kind: 'egress' }).items;
    const item = egress.find(entry => entry.egressLevel === 'L2' && entry.decision === 'confirm');
    assert.ok(item, decision + '：应记录外发确认审计');
    assert.ok(!item.grantScope, 'strict 下不接受会话/站点授权（审计不得记录授权粒度）');
    assert.equal(/allow-session|allow-site/.test(item.grantScope || ''), false);
    h.agent.cancel();
  }
});

test('§2.4 standard 会话授权（allow-session）自动放行同站后续 L2，不写站点规则；拒绝后重新确认', async () => {
  const h = await createHarness({ policy: { mode: 'standard' }, controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET } });
  const first = await runScript(h, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
    { content: '完成' },
  ], 'allow-session');
  assert.equal(first.confirms.length, 1);
  assert.deepEqual(first.confirms[0].scopes, ['once', 'session-site', 'site-rule']);
  assert.equal(h.service.payloads.length, 2);
  // 会话授权阶段发送脱敏版（L3/L2-PII 仍脱敏）。
  assertNoLeak(h.service.payloads[1], [EMAIL, API_KEY, AUTH_TOKEN, COOKIE_VALUE], 'allow-session payload');
  assert.deepEqual(readPolicyFile(h.policyFile).siteRules ?? {}, {}, '会话授权不写站点规则文件');
  const egress = h.agent.auditQuery({ kind: 'egress' }).items;
  assert.ok(egress.some(item => item.grantScope === 'session-site' && item.egressLevel === 'L2' && item.outcome === 'redacted'));

  // 同一 agent 第二次任务：同站 L2 不再确认（模型第二次请求直接发送）。
  const second = await runScript(h, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
    { content: '完成' },
  ], 'deny');
  assert.equal(second.confirms.length, 0, '会话授权后同站 L2 不应再次确认');
  assert.equal(h.service.payloads.length, 4, '两次任务共 4 次请求全部发送');
  assert.equal(second.state.error, '');
  h.agent.cancel();
});

test('§2.5 standard 站点规则（allow-site）写入 egress=allow 并持久生效（重载 Agent 后不确认）', async () => {
  const h = await createHarness({ policy: { mode: 'standard' }, controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET } });
  const allowed = await runScript(h, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
    { content: '完成' },
  ], 'allow-site');
  assert.equal(allowed.confirms.length, 1);
  assert.equal(allowed.confirms[0].persistable, true);
  assert.equal(h.service.payloads.length, 2);
  assertNoLeak(h.service.payloads[1], [EMAIL, API_KEY, AUTH_TOKEN, COOKIE_VALUE], 'allow-site payload');
  const saved = readPolicyFile(h.policyFile);
  assert.deepEqual(saved.siteRules[ORIGIN], { action: null, tools: {}, egress: 'allow' });
  const egress = h.agent.auditQuery({ kind: 'egress' }).items;
  assert.ok(egress.some(item => item.grantScope === 'site-rule' && item.outcome === 'redacted'));
  h.agent.cancel();

  // 重载同一策略文件：站点规则自动放行（L2 不弹确认、仍发送脱敏版）。
  const reloaded = await createHarness({ policyFile: h.policyFile, controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET } });
  assert.equal(readPolicyFile(reloaded.policyFile).mode, 'standard');
  const auto = await runScript(reloaded, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
    { content: '完成' },
  ], 'deny');
  assert.equal(auto.confirms.length, 0, '持久站点规则应自动放行');
  assert.equal(reloaded.service.payloads.length, 2);
  assert.equal(auto.state.error, '');
  assertNoLeak(reloaded.service.payloads[1], [EMAIL, API_KEY, AUTH_TOKEN, COOKIE_VALUE], '站点规则放行 payload');
  reloaded.agent.cancel();
});

test('§2.6 无痕：每次确认、仅 once/不允许原样，allow-site/allow-session 不写任何授权，下次仍确认', async () => {
  const h = await createHarness({ policy: { mode: 'standard' }, incognito: true, controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET } });
  const first = await runScript(h, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
    { content: '完成' },
  ], 'allow-site');
  assert.equal(first.confirms.length, 1);
  assert.equal(first.confirms[0].persistable, false);
  assert.equal(first.confirms[0].allowRaw, false);
  assert.deepEqual(first.confirms[0].scopes, ['once']);
  assert.equal(h.service.payloads.length, 2);
  assertNoLeak(h.service.payloads[1], [EMAIL, API_KEY, AUTH_TOKEN, COOKIE_VALUE], '无痕 payload');
  assert.deepEqual(readPolicyFile(h.policyFile).siteRules ?? {}, {}, '无痕下不得写入站点规则');
  const egress = h.agent.auditQuery({ kind: 'egress' }).items;
  const l2 = egress.filter(item => item.egressLevel === 'L2');
  assert.ok(l2.length >= 1 && l2.every(item => item.grantScope === null || item.grantScope === undefined), '无痕审计不得带授权粒度');

  // 第二次任务：仍然确认（授权未生效）。历史消息中残留的 L2 书签结果在无痕下每个请求都要重新确认，
  // 因此第二次任务中「首轮请求（含历史 L2）」与「带新工具结果的第二轮请求」各确认一次。
  const second = await runScript(h, [
    { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
    { content: '完成' },
  ], 'allow-redacted');
  assert.equal(second.confirms.length, 2, '无痕下站点授权不生效：含 L2 的每个请求都需重新确认');
  for (const confirm of second.confirms) {
    assert.equal(confirm.kind, 'egress');
    assert.deepEqual(confirm.scopes, ['once']);
    assert.equal(confirm.allowRaw, false);
  }
  assert.equal(h.service.payloads.length, 4);
  h.agent.cancel();
});

test('§2.7 类别开关（policy 文件 switches.formValues=false）：L2 直接 DENY，不弹确认、不发该请求', async () => {
  const h = await createHarness({
    policy: { version: 1, mode: 'standard', switches: { formValues: false } },
    scriptResult: plainFormScriptResult,
  });
  const res = await runScript(h, [
    { content: '', toolCalls: [toolCall('read_page', {})] },
    { content: '完成' },
  ], 'allow-raw');
  assert.equal(res.confirms.length, 0, '类别开关关闭时策略直接拒绝，不得弹确认');
  assert.equal(res.state.error, EGRESS_DENY_MESSAGE);
  assert.equal(h.service.views.length, 2, '第二次请求已组装并进入闸门');
  assert.equal(h.service.payloads.length, 1, '被拒绝的请求不得发送给模型');
  assertNoLeak(h.service.payloads, [FORM_VALUE], '类别开关关闭后仍发送的 payload');
  const egress = h.agent.auditQuery({ kind: 'egress' }).items;
  const blocked = egress.find(item => item.outcome === 'blocked');
  assert.ok(blocked, '应记录 blocked 外发审计：' + JSON.stringify(egress));
  assert.equal(blocked.egressLevel, 'L2');
  assert.deepEqual(blocked.categories, ['formValues']);
  assert.equal(blocked.decision, 'deny');
  h.agent.cancel();
});

test('§2.8 外发确认超时路径（不等待 120s）：确认载荷 120s 过期 + 闸门超时按拒绝处理并审计 timeout', async () => {
  // 确认载荷：expiresAt = createdAt + 120s。
  const h = await createHarness({ policy: { mode: 'standard' }, controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET } });
  h.service.script(
    { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
    { content: '完成' },
  );
  assert.deepEqual(h.agent.send(intentTextForScript([{ content: '', toolCalls: [toolCall('list_bookmarks', {})] }])), {});
  const deadline = Date.now() + 3000;
  let pending = null;
  while (Date.now() < deadline) {
    pending = h.agent.snapshot().confirm;
    if (pending) break;
    await sleep(5);
  }
  assert.ok(pending, '应出现待确认外发');
  assert.equal(pending.expiresAt - pending.createdAt, 120 * 1000, '外发确认单条超时固定 120 秒');
  assert.equal(h.service.payloads.length, 1, '确认挂起期间第二次请求尚未发送');
  h.agent.cancel();
  await sleep(10);

  // 闸门把 requestConfirm 的超时结果映射为错误 + 审计 outcome=timeout，且不发送 payload。
  const audits = [];
  let confirmCalls = 0;
  const gate = createEgressGate({
    getPolicy: () => ({ ...defaultPolicySettings(), mode: 'standard' }),
    requestConfirm: async () => { confirmCalls += 1; return { allowed: false, decision: 'timeout', timedOut: true }; },
    onAudit: entry => audits.push(entry),
    now: () => 2000,
  });
  const payload = {
    system: '系统提示',
    messages: [{ role: 'tool', toolCallId: 'c1', name: 'list_bookmarks', content: JSON.stringify({ items: [{ title: EMAIL }] }) }],
    tools: [],
  };
  const result = await gate.beforeSend(payload, { origin: ORIGIN });
  assert.equal(confirmCalls, 1);
  assert.ok(!('payload' in result), '超时不得返回 payload');
  assert.ok(typeof result.error === 'string' && result.error.length > 0);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].outcome, 'timeout');
  assert.equal(audits[0].decision, 'timeout');
  assert.equal(audits[0].level, 'L2');
  assertNoLeak(audits, [EMAIL], '超时审计');
  // requestConfirm 抛错 → 失败关闭（blocked）。
  const failingAudits = [];
  const failing = createEgressGate({
    getPolicy: () => ({ ...defaultPolicySettings(), mode: 'standard' }),
    requestConfirm: async () => { throw new Error('confirm broken'); },
    onAudit: entry => failingAudits.push(entry),
  });
  const failed = await failing.beforeSend(payload, { origin: ORIGIN });
  assert.ok(!('payload' in failed), '确认异常不得发送 payload');
  assert.equal(failingAudits[0].outcome, 'blocked');
  assert.equal(failingAudits[0].decision, 'error');
  // 缺失确认回调 → 失败关闭（blocked）。
  const missingAudits = [];
  const missing = createEgressGate({
    getPolicy: () => ({ ...defaultPolicySettings(), mode: 'standard' }),
    onAudit: entry => missingAudits.push(entry),
  });
  const blocked = await missing.beforeSend(payload, { origin: ORIGIN });
  assert.ok(!('payload' in blocked), '缺失确认回调不得发送 payload');
  assert.equal(missingAudits[0].outcome, 'blocked');
});

// ---------------------------------------------------------------------------
// §3 策略优先级矩阵
// ---------------------------------------------------------------------------

test('§3.1 动作策略优先级矩阵：硬规则 > 无痕 > 严格模式 > 站点规则 > 会话授权 > 工具默认', () => {
  const grant = tool => ({ tool, origin: ORIGIN, scope: 'session-site', kind: 'action' });
  const SCOPES_ALL = ['once', 'session-site', 'site-rule'];
  const SCOPES_ONCE = ['once'];
  const cases = [
    // [名称, 输入, 期望 action, 期望 reason, 期望 confirm]
    ['未知工具：恒拒绝', { tool: 'nonexistent_tool', mode: 'standard' }, DECISIONS.DENY, POLICY_REASONS.UNKNOWN_TOOL, null],
    // 硬规则（R3 / fill_saved_login 恒确认）
    ['R3 navigate + standard + 站点放行 + 会话授权：硬规则恒确认', { tool: 'navigate', mode: 'standard', siteRule: { tools: { navigate: 'allow' } }, sessionGrant: grant('navigate') }, DECISIONS.CONFIRM, POLICY_REASONS.HARD_RULE, { alwaysConfirm: true, persistable: false, scopes: SCOPES_ONCE }],
    ['R3 clear_history + strict：硬规则先于严格模式', { tool: 'clear_history', mode: 'strict' }, DECISIONS.CONFIRM, POLICY_REASONS.HARD_RULE, { alwaysConfirm: true, persistable: false, scopes: SCOPES_ONCE }],
    ['fill_saved_login（alwaysConfirm）+ standard + 站点放行：硬规则恒确认', { tool: 'fill_saved_login', mode: 'standard', siteRule: { tools: { fill_saved_login: 'allow' } } }, DECISIONS.CONFIRM, POLICY_REASONS.HARD_RULE, { alwaysConfirm: true, persistable: false, scopes: SCOPES_ONCE }],
    // 站点规则显式 deny 先于只读/无痕/严格（仅禁止放行，不违反硬规则）
    ['站点 deny + strict：站点拒绝生效', { tool: 'open_tab', mode: 'strict', siteRule: { tools: { open_tab: 'deny' } } }, DECISIONS.DENY, POLICY_REASONS.SITE_RULE, null],
    ['站点 deny + 无痕：站点拒绝生效', { tool: 'open_tab', mode: 'standard', incognito: true, siteRule: { tools: { open_tab: 'deny' } } }, DECISIONS.DENY, POLICY_REASONS.SITE_RULE, null],
    ['站点 deny + 只读：站点拒绝优先', { tool: 'open_tab', mode: 'standard', runtimeMode: 'readonly', siteRule: { tools: { open_tab: 'deny' } } }, DECISIONS.DENY, POLICY_REASONS.SITE_RULE, null],
    // 只读运行模式（R2/R3 拒绝，R0/R1 放行）
    ['只读：R2 open_tab 拒绝', { tool: 'open_tab', mode: 'standard', runtimeMode: 'readonly' }, DECISIONS.DENY, POLICY_REASONS.RUNTIME_MODE, null],
    ['只读：R1 set_theme 放行（严格模式不收紧）', { tool: 'set_theme', mode: 'strict', runtimeMode: 'readonly' }, DECISIONS.ALLOW, POLICY_REASONS.RUNTIME_MODE, null],
    // R0 只读工具恒放行
    ['R0 read_page + strict：只读工具自动放行', { tool: 'read_page', mode: 'strict' }, DECISIONS.ALLOW, POLICY_REASONS.TOOL_DEFAULT, null],
    // 无痕
    ['无痕 + R2 + 站点放行 + 会话授权：无痕恒确认', { tool: 'open_tab', mode: 'standard', incognito: true, siteRule: { tools: { open_tab: 'allow' } }, sessionGrant: grant('open_tab') }, DECISIONS.CONFIRM, POLICY_REASONS.INCOGNITO, { alwaysConfirm: false, persistable: false, scopes: SCOPES_ONCE }],
    ['无痕 + strict + R2：无痕优先于严格模式', { tool: 'open_tab', mode: 'strict', incognito: true }, DECISIONS.CONFIRM, POLICY_REASONS.INCOGNITO, { alwaysConfirm: false, persistable: false, scopes: SCOPES_ONCE }],
    ['无痕 + strict + R1：严格模式收紧为确认', { tool: 'set_theme', mode: 'strict', incognito: true }, DECISIONS.CONFIRM, POLICY_REASONS.STRICT_MODE, { alwaysConfirm: false, persistable: false, scopes: SCOPES_ONCE }],
    ['无痕 + standard + R1 + 站点要求确认：站点确认生效但仅 once', { tool: 'set_theme', mode: 'standard', incognito: true, siteRule: { tools: { set_theme: 'confirm' } } }, DECISIONS.CONFIRM, POLICY_REASONS.SITE_RULE, { alwaysConfirm: false, persistable: false, scopes: SCOPES_ONCE }],
    // 严格模式
    ['strict + R2 + 站点放行 + 会话授权：严格模式恒确认，站点/会话不生效', { tool: 'open_tab', mode: 'strict', siteRule: { tools: { open_tab: 'allow' } }, sessionGrant: grant('open_tab') }, DECISIONS.CONFIRM, POLICY_REASONS.STRICT_MODE, { alwaysConfirm: false, persistable: false, scopes: SCOPES_ONCE }],
    ['strict + R1 set_theme：收紧为确认', { tool: 'set_theme', mode: 'strict' }, DECISIONS.CONFIRM, POLICY_REASONS.STRICT_MODE, { alwaysConfirm: false, persistable: false, scopes: SCOPES_ONCE }],
    // 标准模式：站点规则 > 会话授权 > 工具默认
    ['standard + R1 set_theme：自动放行', { tool: 'set_theme', mode: 'standard' }, DECISIONS.ALLOW, POLICY_REASONS.TOOL_DEFAULT, null],
    ['standard + R2 open_tab 默认：确认且可本次/会话/站点', { tool: 'open_tab', mode: 'standard' }, DECISIONS.CONFIRM, POLICY_REASONS.TOOL_DEFAULT, { alwaysConfirm: false, persistable: true, scopes: SCOPES_ALL }],
    ['standard + R2 + 会话授权：会话授权放行', { tool: 'open_tab', mode: 'standard', sessionGrant: grant('open_tab') }, DECISIONS.ALLOW, POLICY_REASONS.SESSION_GRANT, null],
    ['standard + R2 + 站点放行 + 会话授权：站点规则优先于会话授权', { tool: 'open_tab', mode: 'standard', siteRule: { action: 'allow' }, sessionGrant: grant('open_tab') }, DECISIONS.ALLOW, POLICY_REASONS.SITE_RULE, null],
    ['standard + R2 + 站点确认 + 会话授权：站点确认优先于会话授权', { tool: 'open_tab', mode: 'standard', siteRule: { action: 'confirm' }, sessionGrant: grant('open_tab') }, DECISIONS.CONFIRM, POLICY_REASONS.SITE_RULE, { alwaysConfirm: false, persistable: true, scopes: SCOPES_ALL }],
    ['standard + R2 + 站点单工具放行：tools 覆盖优先于站点默认', { tool: 'open_tab', mode: 'standard', siteRule: { action: 'deny', tools: { open_tab: 'allow' } } }, DECISIONS.ALLOW, POLICY_REASONS.SITE_RULE, null],
    ['standard + R2 + 站点整体 deny：其他工具被拒绝', { tool: 'close_tab', mode: 'standard', siteRule: { action: 'deny' } }, DECISIONS.DENY, POLICY_REASONS.SITE_RULE, null],
    // 会话授权只对匹配的工具/站点生效（不同站点不匹配）
    ['standard + R2 + 其他站点会话授权：不匹配 → 默认确认', { tool: 'open_tab', mode: 'standard', sessionGrant: { tool: 'open_tab', origin: 'https://other.example', scope: 'session-site' } }, DECISIONS.CONFIRM, POLICY_REASONS.TOOL_DEFAULT, { alwaysConfirm: false, persistable: true, scopes: SCOPES_ALL }],
    // 非法模式回退 standard
    ['非法 mode 字符串：回退 standard（R1 自动放行）', { tool: 'set_theme', mode: 'bogus' }, DECISIONS.ALLOW, POLICY_REASONS.TOOL_DEFAULT, null],
  ];
  assert.equal(ACTION_RISKS.R3, 'R3');
  for (const [name, input, action, reason, confirm] of cases) {
    const decision = resolveActionDecision({ origin: ORIGIN, ...input });
    assert.equal(decision.action, action, name + '：action');
    assert.equal(decision.reason, reason, name + '：reason');
    if (confirm) {
      assert.equal(decision.requires.confirm.alwaysConfirm, confirm.alwaysConfirm, name + '：alwaysConfirm');
      assert.equal(decision.requires.confirm.persistable, confirm.persistable, name + '：persistable');
      assert.deepEqual(decision.requires.confirm.scopes, confirm.scopes, name + '：scopes');
    } else {
      assert.equal(decision.requires.confirm, null, name + '：不应带 confirm');
    }
  }
});

test('§3.2 优先级落地到真实 Agent：strict 下站点放行不生效、standard 下站点拒绝生效、R3 恒确认', async () => {
  // strict + 站点 open_tab=allow：仍逐次确认（站点放行被严格模式覆盖）。
  {
    const policy = { version: 1, mode: 'strict', siteRules: { [ORIGIN]: { action: null, tools: { open_tab: 'allow' }, egress: null } } };
    const h = await createHarness({ policy });
    const hit = await runScript(h, [
      { content: '', toolCalls: [toolCall('open_tab', { url: 'https://example.org' })] },
      { content: '完成' },
    ], 'allow');
    assert.equal(hit.confirms.length, 1, 'strict 下站点 allow 不生效');
    assert.equal(hit.confirms[0].risk, 'R2');
    assert.deepEqual(hit.confirms[0].scopes, ['once']);
    assert.equal(h.browserState.controls.length, 1);
    const audit = h.agent.auditQuery({ kind: 'action', tool: 'open_tab' }).items[0];
    assert.equal(audit.reason, 'strict-mode');
    assert.equal(audit.decision, 'confirm');
    assert.equal(audit.outcome, 'executed');
    assert.equal(audit.grantScope, undefined);
    h.agent.cancel();
  }
  // standard + 站点 open_tab=deny：不弹确认、不执行，返回策略拒绝。
  {
    const policy = { version: 1, mode: 'standard', siteRules: { [ORIGIN]: { action: null, tools: { open_tab: 'deny' }, egress: null } } };
    const h = await createHarness({ policy });
    const hit = await runScript(h, [
      { content: '', toolCalls: [toolCall('open_tab', { url: 'https://example.org' })] },
      { content: '完成' },
    ], 'allow');
    assert.equal(hit.confirms.length, 0, '站点 deny 不弹确认');
    assert.equal(h.browserState.controls.length, 0, '站点 deny 不执行');
    assert.equal(hit.state.error, '');
    const output = JSON.parse(h.service.payloads[1].messages.find(m => m.role === 'tool' && m.name === 'open_tab').content);
    assert.equal(output.error, t('agent.error.policyDenied'));
    const audit = h.agent.auditQuery({ kind: 'action', tool: 'open_tab' }).items[0];
    assert.equal(audit.decision, 'deny');
    assert.equal(audit.outcome, 'denied');
    assert.equal(audit.reason, 'site-rule');
    h.agent.cancel();
  }
  // R3 navigate：即使选择 allow-site 也不记授权，下一次仍确认。
  {
    const h = await createHarness({ policy: { mode: 'standard' } });
    const first = await runScript(h, [
      { content: '', toolCalls: [toolCall('navigate', { url: 'https://other.example/a' })] },
      { content: '完成' },
    ], 'allow-site');
    assert.equal(first.confirms.length, 1);
    assert.equal(first.confirms[0].risk, 'R3');
    assert.equal(first.confirms[0].alwaysConfirm, true);
    assert.equal(first.confirms[0].persistable, false);
    assert.deepEqual(first.confirms[0].scopes, ['once']);
    assert.equal(h.browserState.controls.filter(c => c.name === 'navigate').length, 1);
    const second = await runScript(h, [
      { content: '', toolCalls: [toolCall('navigate', { url: 'https://other.example/b' })] },
      { content: '完成' },
    ], 'deny');
    assert.equal(second.confirms.length, 1, 'R3 每次必确认');
    assert.equal(h.browserState.controls.filter(c => c.name === 'navigate').length, 1, '第二次拒绝后不执行');
    assert.deepEqual(readPolicyFile(h.policyFile).siteRules ?? {}, {}, 'R3 不写站点规则');
    const audits = h.agent.auditQuery({ kind: 'action', tool: 'navigate' }).items;
    assert.equal(audits.length, 2);
    const executedAudit = audits.find(item => item.outcome === 'executed');
    const deniedAudit = audits.find(item => item.outcome === 'denied');
    assert.ok(executedAudit && executedAudit.decision === 'confirm' && executedAudit.reason === 'hard-rule');
    assert.ok(deniedAudit && deniedAudit.decision === 'deny' && deniedAudit.reason === 'hard-rule');
    // 发现 D1（见交付报告）：当前实现即使 R3/alwaysConfirm 未真正写入站点授权，仍把 grantScope 记为 site-rule；
    // 这里记录实际取值，同时上面的「文件未写入 + 第二次仍确认」证明授权并未生效（属审计过度记录，非授权漏洞）。
    assert.equal(executedAudit.grantScope, 'site-rule');
    h.agent.cancel();
  }
});

// ---------------------------------------------------------------------------
// §4 确认拒绝 / 首拒即止 / deniedKeys
// ---------------------------------------------------------------------------

test('§4.1 首拒即止（跨步重复）：同一任务相同确认不弹第二次（deniedBefore），clear_history 未执行且审计 denied/blocked', async () => {
  const h = await createHarness({ policy: { mode: 'standard' } });
  const res = await runScript(h, [
    { content: '', toolCalls: [toolCall('clear_history', {}, 'c1')] },
    { content: '', toolCalls: [toolCall('clear_history', {}, 'c2')] },
    { content: '完成' },
  ], 'deny');
  assert.equal(res.confirms.length, 1, '同一参数只应确认一次');
  assert.equal(res.confirms[0].risk, 'R3');
  assert.equal(res.confirms[0].alwaysConfirm, true);
  assert.equal(res.confirms[0].tool, 'clear_history');
  assert.equal(h.browserState.controls.filter(c => c.name === 'clear_history').length, 0, '拒绝后 clear_history 不得执行');
  assert.equal(res.state.error, '');

  // 后续请求里模型看到两次工具结果：首次 denied，第二次 deniedBefore。
  const lastPayload = h.service.payloads[h.service.payloads.length - 1];
  assert.equal(h.service.payloads.length, 3, '三步请求均已完成（拒绝不会中断运行）');
  const outputs = toolResultsOf(lastPayload, 'clear_history');
  assert.equal(outputs.length, 2);
  assert.equal(outputs[0].error, t('agent.error.toolDenied'));
  assert.equal(outputs[1].error, t('agent.error.deniedBefore'));

  const audits = h.agent.auditQuery({ kind: 'action', tool: 'clear_history' }).items;
  assert.equal(audits.length, 2);
  // 说明：除 fill_saved_login 外，动作确认被拒的审计 reason 记录为策略判定原因（此处 hard-rule），
  // 仅 outcome=denied / decision=deny 标识用户拒绝（见交付报告「观察项」）。
  const denied = audits.find(item => item.outcome === 'denied');
  const repeated = audits.find(item => item.reason === 'denied-before');
  assert.ok(denied, '首次拒绝审计应存在：' + JSON.stringify(audits));
  assert.equal(denied.decision, 'deny');
  assert.equal(denied.outcome, 'denied');
  assert.equal(denied.reason, 'hard-rule');
  assert.equal(denied.risk, 'R3');
  assert.ok(repeated, '重复请求审计应存在');
  assert.equal(repeated.decision, 'deny');
  assert.equal(repeated.outcome, 'blocked');
  assert.equal(repeated.risk, 'R3');
  h.agent.cancel();

  // 新任务清空 deniedKeys：可再次确认并执行。
  const next = await runScript(h, [
    { content: '', toolCalls: [toolCall('clear_history', {}, 'c3')] },
    { content: '完成' },
  ], 'allow');
  assert.equal(next.confirms.length, 1, '新任务应重新确认');
  assert.equal(h.browserState.controls.filter(c => c.name === 'clear_history').length, 1, '允许后执行一次');
  const after = h.agent.auditQuery({ kind: 'action', tool: 'clear_history' }).items;
  assert.ok(after.some(item => item.decision === 'confirm' && item.outcome === 'executed' && item.reason === 'hard-rule'));
  assert.equal(after.filter(item => item.outcome === 'denied').length, 1, '新任务允许不应改写历史拒绝记录');
  h.agent.cancel();
});

test('§4.2 首拒即止（同一步重复排队）：第二个已排队确认被取消，不弹第二次', async () => {
  const h = await createHarness({ policy: { mode: 'standard' } });
  const res = await runScript(h, [
    { content: '', toolCalls: [toolCall('clear_history', {}, 'c1'), toolCall('clear_history', {}, 'c2')] },
    { content: '完成' },
  ], 'deny');
  assert.equal(res.confirms.length, 1, '同一参数同一步两次请求只应确认一次');
  assert.equal(h.browserState.controls.filter(c => c.name === 'clear_history').length, 0);
  assert.equal(res.state.confirm, null, '运行结束后不得残留挂起确认');
  const outputs = toolResultsOf(h.service.payloads[1], 'clear_history');
  assert.equal(outputs.length, 2);
  assert.equal(outputs[0].error, t('agent.error.toolDenied'));
  assert.equal(outputs[1].error, t('agent.error.deniedBefore'));
  const audits = h.agent.auditQuery({ kind: 'action', tool: 'clear_history' }).items;
  assert.equal(audits.length, 2);
  assert.equal(audits.filter(item => item.outcome === 'denied' && item.decision === 'deny').length, 1);
  assert.equal(audits.filter(item => item.reason === 'denied-before' && item.outcome === 'blocked' && item.decision === 'deny').length, 1);
  h.agent.cancel();
});

test('§4.3 onConfirm 回调路径：动作拒绝/允许与首拒即止（不进入确认队列）', async () => {
  const probes = [];
  let answers = [];
  const h = await createHarness({
    policy: { mode: 'strict' },
    onConfirm: probe => {
      probes.push(probe);
      return answers.shift() === true;
    },
  });

  // set_theme（strict R1 确认）：onConfirm 返回 false → 不执行。
  answers = [false];
  const denied = await runWithOnConfirm(h, [
    { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c1')] },
    { content: '完成' },
  ]);
  assert.equal(denied.error, '');
  assert.equal(denied.confirm, null, 'onConfirm 注入时不展示确认队列');
  assert.equal(probes.length, 1);
  assert.equal(probes[0].kind, 'action');
  assert.equal(probes[0].name, 'set_theme');
  assert.equal(probes[0].risk, 'R1');
  assert.equal(probes[0].tool, 'set_theme');
  assert.deepEqual(probes[0].scopes, ['once']);
  assert.equal(probes[0].alwaysConfirm, false);
  assert.equal(probes[0].argsSummary, JSON.stringify({ mode: 'dark' }));
  assert.equal(typeof probes[0].id, 'string');
  assert.equal(probes[0].expiresAt - probes[0].createdAt, 120 * 1000);
  assert.equal(h.browserState.controls.length, 0, 'onConfirm 拒绝后不执行');
  const out1 = toolResultsOf(h.service.payloads[1], 'set_theme');
  assert.equal(out1[0].error, t('agent.error.toolDenied'));
  const audits = h.agent.auditQuery({ kind: 'action', tool: 'set_theme' }).items;
  assert.equal(audits.length, 1);
  assert.equal(audits[0].decision, 'deny');
  assert.equal(audits[0].outcome, 'denied');
  assert.equal(audits[0].reason, 'strict-mode', '动作审计 reason 记录策略判定原因（见交付报告观察项）');
  assert.equal(audits[0].grantScope, undefined);

  // 同一任务内重复请求相同参数：被 deniedKeys 直接拒绝（deniedBefore），不再次回调 onConfirm、不执行。
  answers = [false, true];
  const repeated = await runWithOnConfirm(h, [
    { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c1')] },
    { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c2')] },
    { content: '完成' },
  ]);
  assert.equal(repeated.error, '');
  assert.equal(probes.length, 2, '首次请求回调 onConfirm 一次；第二次相同参数被 deniedKeys 拒绝不再回调');
  assert.equal(h.browserState.controls.length, 0, '两次均未执行');
  // 历史消息累积：本任务最后一个请求里的 set_theme 工具结果以最后两条为准（更早任务的拒绝结果仍在历史中）。
  const outputs = toolResultsOf(h.service.payloads[h.service.payloads.length - 1], 'set_theme').slice(-2);
  assert.equal(outputs.length, 2);
  assert.equal(outputs[0].error, t('agent.error.toolDenied'));
  assert.equal(outputs[1].error, t('agent.error.deniedBefore'));
  const audits2 = h.agent.auditQuery({ kind: 'action', tool: 'set_theme' }).items;
  assert.equal(audits2.length, 3);
  assert.equal(audits2.filter(item => item.outcome === 'blocked' && item.reason === 'denied-before').length, 1);

  // 新任务清空 deniedKeys：onConfirm 返回 true → 允许并执行。
  answers = [true];
  const allowed = await runWithOnConfirm(h, [
    { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c3')] },
    { content: '完成' },
  ]);
  assert.equal(allowed.error, '');
  assert.equal(probes.length, 3, '新任务应重新回调 onConfirm');
  assert.equal(h.browserState.controls.length, 1, '允许后执行一次');
  assert.equal(h.browserState.controls[0].name, 'set_theme');
  const finalOutputs = toolResultsOf(h.service.payloads[h.service.payloads.length - 1], 'set_theme');
  assert.equal(finalOutputs[finalOutputs.length - 1].ok, true, '新任务允许后的工具结果应成功');
  h.agent.cancel();
});

test('§4.4 onConfirm 回调路径：外发确认拒绝不发送、允许只发脱敏版', async () => {
  const raws = [EMAIL, API_KEY, AUTH_TOKEN, COOKIE_VALUE];

  // 拒绝：不发送含 L2 的请求，运行以取消发送错误结束。
  {
    const probes = [];
    const h = await createHarness({
      policy: { mode: 'standard' },
      controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET },
      onConfirm: probe => { probes.push(probe); return false; },
    });
    const state = await runWithOnConfirm(h, [
      { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
      { content: '完成' },
    ]);
    assert.equal(state.error, EGRESS_CONFIRM_DENIED_MESSAGE);
    assert.equal(state.confirm, null);
    assert.equal(probes.length, 1, '只应回调一次（首轮 L1 请求无需确认）');
    assert.equal(probes[0].kind, 'egress');
    assert.equal(probes[0].egressLevel, 'L2');
    assert.equal(probes[0].allowRaw, true);
    assert.ok(probes[0].categories.some(item => item.id === 'bookmarksHistorySkills'));
    assertNoLeak(probes, raws, 'onConfirm 外发确认');
    assert.equal(h.service.payloads.length, 1, '拒绝后第二次请求不得发送');
    const egress = h.agent.auditQuery({ kind: 'egress' }).items;
    assert.ok(egress.some(item => item.outcome === 'denied' && item.decision === 'deny' && item.egressLevel === 'L2'));
    h.agent.cancel();
  }

  // 允许（onConfirm 仅支持布尔 true → 闸门按 allow 处理，只发脱敏版）。
  {
    const probes = [];
    const h = await createHarness({
      policy: { mode: 'standard' },
      controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET },
      onConfirm: probe => { probes.push(probe); return true; },
    });
    const state = await runWithOnConfirm(h, [
      { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
      { content: '完成' },
    ]);
    assert.equal(state.error, '');
    assert.equal(probes.length, 1);
    assert.equal(probes[0].kind, 'egress');
    assertNoLeak(probes, raws, 'onConfirm 外发确认');
    assert.equal(h.service.payloads.length, 2, '允许后第二次请求发送');
    assertNoLeak(h.service.payloads[1], raws, 'onConfirm 允许后的 payload');
    assert.ok(JSON.stringify(h.service.payloads[1]).includes('<已脱敏:email#1>'));
    const egress = h.agent.auditQuery({ kind: 'egress' }).items;
    assert.ok(egress.some(item => item.egressLevel === 'L2' && item.outcome === 'redacted'));
    h.agent.cancel();
  }
});

test('§4.5 confirmTool 校验：队列空/错误 id/非法 decision 均返回错误且不清空队列', async () => {
  const h = await createHarness({ policy: { mode: 'strict' } });
  assert.ok(h.agent.confirmTool({ id: 'x', decision: 'allow' }).error, '无待确认项时应返回错误');
  h.service.script(
    { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c1')] },
    { content: '完成' },
  );
  assert.deepEqual(h.agent.send(intentTextForScript([{ content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' }, 'c1')] }])), {});
  const deadline = Date.now() + 3000;
  let pending = null;
  while (Date.now() < deadline) {
    pending = h.agent.snapshot().confirm;
    if (pending) break;
    await sleep(5);
  }
  assert.ok(pending, '应出现待确认项');
  assert.ok(h.agent.confirmTool({ id: 'not-the-head', decision: 'allow' }).error);
  assert.ok(h.agent.confirmTool({ id: pending.id, decision: 'bogus' }).error);
  assert.ok(h.agent.confirmTool({ id: pending.id, decision: 'allow-raw' }).error, '动作确认不接受外发专用 decision');
  assert.equal(h.agent.snapshot().confirm.id, pending.id, '错误调用不得清空确认队列');
  assert.equal(h.browserState.controls.length, 0);
  const ok = h.agent.confirmTool({ id: pending.id, decision: 'allow' });
  assert.ok(!ok.error);
  assert.equal(ok.state.confirm, null, '确认后队首弹出');
  await drive(h.agent);
  assert.equal(h.browserState.controls.length, 1);
  h.agent.cancel();
});

// ---------------------------------------------------------------------------
// §5 脱敏占位符一致性
// ---------------------------------------------------------------------------

test('§5.1 占位符口径一致：redactTextWithPlaceholders 与 scanPayload/planEgress 输出逐字一致且幂等', () => {
  const text = `配置密码: ${PASSWORD} Authorization: Bearer ${AUTH_TOKEN} 联系 ${EMAIL} 或 ${PHONE}，Cookie: sessionid=${COOKIE_VALUE}`;
  const direct = redactTextWithPlaceholders(text, createRedactionContext());
  const scan = (() => {
    const { scanPayload } = require('../src/main/agent-egress');
    return scanPayload({ system: '系统', messages: [{ role: 'user', content: text }], tools: [] });
  })();
  assert.equal(scan.redactedPayload.messages[0].content, direct, '闸门安全版与 redactTextWithPlaceholders 逐字一致');
  assert.equal(direct, '配置密码: <已脱敏:password#1> Authorization: <已脱敏:authorization#1> 联系 <已脱敏:email#1> 或 <已脱敏:phone#1>，Cookie: <已脱敏:cookie#1>');
  assert.deepEqual(scan.secrets, [
    { kind: 'password', count: 1 },
    { kind: 'cookie', count: 1 },
    { kind: 'authorization', count: 1 },
    { kind: 'email', count: 1 },
    { kind: 'phone', count: 1 },
  ]);
  // 所有占位符符合冻结契约 <已脱敏:类别#序号>，类别属于 PLACEHOLDER_KINDS。
  const placeholders = [...direct.matchAll(/<已脱敏:([\w-]+)#(\d+)>/g)].map(m => ({ kind: m[1], index: Number(m[2]) }));
  assert.equal(placeholders.length, 5);
  for (const item of placeholders) {
    assert.ok(sharedPolicy.L3_KINDS.includes(item.kind) || ['email', 'phone', 'address'].includes(item.kind), '未知占位符类别：' + item.kind);
    assert.ok(sharedPolicy.PLACEHOLDER_PATTERN.test(`<已脱敏:${item.kind}#${item.index}>`));
  }
  assert.equal(sharedPolicy.formatPlaceholder('password', 1), '<已脱敏:password#1>');

  // 幂等：对已脱敏文本再次脱敏不再变化、不重复编号。
  assert.equal(redactTextWithPlaceholders(direct, createRedactionContext()), direct, '脱敏幂等');

  // 序号规则（以当前实现为准）：同一类别按出现次数递增；新上下文重新从 1 编号；同值多次出现不合并序号。
  const twice = redactTextWithPlaceholders(`a password=abc123 b password=abc123 c password=xyz789`, createRedactionContext());
  assert.equal(twice, 'a password=<已脱敏:password#1> b password=<已脱敏:password#2> c password=<已脱敏:password#3>');
  const fresh = redactTextWithPlaceholders('password=abc123', createRedactionContext());
  assert.equal(fresh, 'password=<已脱敏:password#1>');
  assert.equal(redactTextWithPlaceholders('password=abc123', createRedactionContext()), fresh, '每次调用独立编号，口径稳定');

  // 原样发送版本（rawWithSecretsRedacted）：L3 占位符与安全版完全一致，仅 PII（L2）保留原文。
  const rawText = scan.rawWithSecretsRedacted.messages[0].content;
  assert.equal(rawText, `配置密码: <已脱敏:password#1> Authorization: <已脱敏:authorization#1> 联系 ${EMAIL} 或 ${PHONE}，Cookie: <已脱敏:cookie#1>`);
  assert.ok(rawText.includes(EMAIL) && rawText.includes(PHONE), '原样版保留 L2 PII');
  assertNoLeak(rawText, [PASSWORD, AUTH_TOKEN, COOKIE_VALUE], '原样版 L3');
  for (const placeholder of direct.match(/<已脱敏:(password|authorization|cookie)#\d+>/g)) {
    assert.ok(rawText.includes(placeholder), '原样版 L3 占位符应与安全版一致：' + placeholder);
  }

  // JSON 结构：字段名语义脱敏（redactData / redactStringFull）与直接 redactData 结果一致。
  const obj = { password: PASSWORD, email: EMAIL, note: 'ok', nested: { token: AUTH_TOKEN } };
  const jsonText = JSON.stringify(obj);
  const scanJson = require('../src/main/agent-egress').scanPayload({
    system: '',
    messages: [{ role: 'tool', toolCallId: 'c1', name: 'read_page', content: jsonText }],
    tools: [],
  });
  const out = JSON.parse(scanJson.redactedPayload.messages[0].content);
  assert.equal(out.password, '<已脱敏:password#1>');
  assert.equal(out.email, '<已脱敏:email#1>');
  assert.equal(out.nested.token, '<已脱敏:token#1>');
  assert.equal(out.note, 'ok');
  const outRaw = JSON.parse(scanJson.rawWithSecretsRedacted.messages[0].content);
  assert.equal(outRaw.password, '<已脱敏:password#1>', '原样版 L3 占位符与安全版一致');
  assert.equal(outRaw.email, EMAIL, '原样版保留 email（L2）');
});

test('§5.2 本地脱敏（redactToolOutput）与闸门（scanPayload）对同一工具结果的占位符口径一致', async () => {
  // 本地脱敏与闸门同为「对象结构感知」脱敏：对同一 read_page 原始结果产出完全相同的 JSON 文本。
  const originalJson = JSON.stringify(READ_PAGE_DATA);
  const local = redactToolOutput('read_page', originalJson);
  const { scanPayload } = require('../src/main/agent-egress');
  const gate = scanPayload({
    system: '',
    messages: [{ role: 'tool', toolCallId: 'c1', name: 'read_page', content: originalJson }],
    tools: [],
  });
  assert.equal(gate.redactedPayload.messages[0].content, local, '本地脱敏与闸门对同一工具结果输出逐字节一致');
  assert.equal(JSON.parse(local).elements[0].value, FORM_VALUE);
  assert.equal(JSON.parse(local).elements[1].value, '<已脱敏:email#1>');
  assert.equal(JSON.parse(local).elements[2].value, '<已脱敏:password#2>', '正文 password= 占 #1，密码框占 #2（同上下文按类别递增）');
  assert.ok(local.includes('<已脱敏:password#1>'));
  assert.ok(local.includes('<已脱敏:authorization#1>'));
  assert.ok(local.includes('<已脱敏:cookie#1>'));

  // 真实链路：页面结果进入请求后，闸门对已脱敏内容幂等（序号不漂移、不出现双层占位符）。
  const h = await createHarness({ policy: { mode: 'standard' }, scriptResult: readPageScriptResult });
  await runScript(h, [
    { content: '', toolCalls: [toolCall('read_page', {})] },
    { content: '完成' },
  ], 'allow-raw');
  const sent = h.service.payloads[1].messages.find(m => m.role === 'tool' && m.name === 'read_page').content;
  assert.equal(sent, local, '真实链路发送的工具结果与本地脱敏结果一致');
  assert.ok(!sent.includes('<已脱敏:<已脱敏'), '不得出现嵌套占位符');
  h.agent.cancel();
});

// ---------------------------------------------------------------------------
// §6 设置生效
// ---------------------------------------------------------------------------

test('§6.1 S13 权限中心 action 生效：policy-set-switches 关闭/恢复 formValues 直接改变真实 Agent 外发判定', async () => {
  const h = await createHarness({ policy: { mode: 'standard' }, scriptResult: plainFormScriptResult });

  const disabled = handleAgentPolicyAction(h.agent, 'policy-set-switches', { switches: { formValues: false } }, { policyFile: h.policyFile });
  assert.ok(!disabled.error, '关闭类别失败：' + disabled.error);
  assert.equal(disabled.settings.switches.formValues, false);
  assert.equal(disabled.settings.switches.network, true, '未触及的类别保持默认开启');
  assert.equal(disabled.policy.mode, 'standard');
  assert.equal(readPolicyFile(h.policyFile).switches.formValues, false, '应持久化到策略文件');
  // 审计：策略变更写入 system 审计（由 applyPolicySettings 记录）。
  const systemAudit = h.agent.auditQuery({ kind: 'system' }).items;
  assert.ok(systemAudit.some(item => item.reason === 'policy-set-switches' || (item.summary || '').length > 0), '策略变更应记审计');

  // 真实 Agent：读取含表单值的页面 → 第二次请求被策略 DENY（不弹确认、不发送）。
  const denied = await runScript(h, [
    { content: '', toolCalls: [toolCall('read_page', {})] },
    { content: '完成' },
  ], 'allow-raw');
  assert.equal(denied.confirms.length, 0);
  assert.equal(denied.state.error, EGRESS_DENY_MESSAGE);
  assert.equal(h.service.payloads.length, 1);
  assert.equal(h.agent.auditQuery({ kind: 'egress' }).items.some(item => item.outcome === 'blocked' && item.decision === 'deny'), true);
  h.agent.cancel();
  await sleep(10);

  // 恢复开关 → 重新确认（standard 默认）并成功发送脱敏版。
  const enabled = handleAgentPolicyAction(h.agent, 'policy-set-switches', { formValues: true }, { policyFile: h.policyFile });
  assert.ok(!enabled.error);
  assert.equal(enabled.settings.switches.formValues, true);
  assert.equal(readPolicyFile(h.policyFile).switches.formValues, true);
  const before = h.service.payloads.length;
  const allowed = await runScript(h, [
    { content: '', toolCalls: [toolCall('read_page', {})] },
    { content: '完成' },
  ], 'allow-redacted');
  // 历史消息中仍保留上一任务（被拒绝前已执行）的 read_page 表单值结果：standard 下每个含 L2 的请求都需确认，
  // 因此首轮请求与新工具结果次轮请求各确认一次（历史带敏感值恢复会话同样受闸门保护）。
  assert.equal(allowed.confirms.length, 2, '恢复开关后每次含 L2 的请求都需确认');
  assert.equal(allowed.state.error, '');
  assert.equal(h.service.payloads.length, before + 2, '恢复后确认并继续发送');
  h.agent.cancel();

  // 非法入参：未知类别/非布尔/空补丁/未知 action 均返回错误且不改写文件。
  const snapshot = fs.readFileSync(h.policyFile, 'utf8');
  assert.ok(handleAgentPolicyAction(h.agent, 'policy-set-switches', { switches: { unknownCategory: false } }, { policyFile: h.policyFile }).error);
  assert.ok(handleAgentPolicyAction(h.agent, 'policy-set-switches', { switches: { formValues: 'no' } }, { policyFile: h.policyFile }).error);
  assert.ok(handleAgentPolicyAction(h.agent, 'policy-set-switches', {}, { policyFile: h.policyFile }).error);
  assert.ok(handleAgentPolicyAction(h.agent, 'policy-unknown', {}, { policyFile: h.policyFile }).error);
  assert.equal(fs.readFileSync(h.policyFile, 'utf8'), snapshot, '非法入参不得改写策略文件');
});

test('§6.2 S13 权限中心 action：set-policy-mode 切换严格/标准真实影响 R1，policy-reset 恢复默认标准', async () => {
  const h = await createHarness(); // 默认 standard
  assert.equal(h.agent.snapshot().policy.mode, 'standard');

  // 默认 standard：R1 set_theme 自动放行、不弹确认。
  const auto = await runScript(h, [
    { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' })] },
    { content: '完成' },
  ], 'deny');
  assert.equal(auto.confirms.length, 0, 'standard 下 R1 不弹确认');
  assert.equal(h.browserState.controls.length, 1);
  assert.equal(auto.state.error, '');
  h.agent.cancel();
  await sleep(10);

  // 切到 strict：R1 需确认，拒绝不执行，模式切换应持久化。
  const toStrict = handleAgentPolicyAction(h.agent, 'set-policy-mode', 'strict', { policyFile: h.policyFile });
  assert.ok(!toStrict.error);
  assert.equal(toStrict.state.policy.mode, 'strict');
  assert.equal(readPolicyFile(h.policyFile).mode, 'strict', '模式切换应持久化');
  const confirmRun = await runScript(h, [
    { content: '', toolCalls: [toolCall('set_theme', { mode: 'light' })] },
    { content: '完成' },
  ], 'deny');
  assert.equal(confirmRun.confirms.length, 1, 'strict 下 R1 需确认');
  assert.equal(confirmRun.confirms[0].risk, 'R1');
  assert.deepEqual(confirmRun.confirms[0].scopes, ['once']);
  assert.equal(h.browserState.controls.length, 1, '拒绝后不再执行');
  h.agent.cancel();
  await sleep(10);

  // 切回 standard。
  const toStandard = handleAgentPolicyAction(h.agent, 'set-policy-mode', { mode: 'standard' }, { policyFile: h.policyFile });
  assert.ok(!toStandard.error);
  assert.equal(toStandard.state.policy.mode, 'standard');
  assert.equal(readPolicyFile(h.policyFile).mode, 'standard', '模式切换应持久化');

  // 非法模式被拒绝、不改写。
  const invalid = handleAgentPolicyAction(h.agent, 'set-policy-mode', { mode: 'yolo' }, { policyFile: h.policyFile });
  assert.ok(invalid.error);
  assert.equal(h.agent.snapshot().policy.mode, 'standard');

  // 先切到 strict，验证 policy-reset 会恢复默认 standard。
  handleAgentPolicyAction(h.agent, 'set-policy-mode', { mode: 'strict' }, { policyFile: h.policyFile });

  // policy-state 返回契约供权限中心渲染。
  const state = handleAgentPolicyAction(h.agent, 'policy-state', undefined, { policyFile: h.policyFile });
  assert.deepEqual(state.contract.categories, sharedPolicy.L2_CATEGORIES);
  assert.deepEqual(state.contract.modes, sharedPolicy.POLICY_MODE_LIST);
  assert.ok(state.contract.tokenBounds && state.contract.degradeBounds);
  assert.equal(state.policy.mode, 'strict');
  assert.equal(state.policy.runtimeMode, 'standard');

  // policy-reset 恢复默认：standard、全部类别开启、预算回默认。
  const reset = handleAgentPolicyAction(h.agent, 'policy-reset', undefined, { policyFile: h.policyFile });
  assert.ok(!reset.error);
  assert.equal(reset.settings.mode, 'standard');
  assert.deepEqual(reset.settings.switches, defaultPolicySettings().switches);
  assert.equal(reset.settings.budgets.taskMaxInputTokens, defaultPolicySettings().budgets.taskMaxInputTokens);
  assert.equal(reset.policy.mode, 'standard');
  assert.equal(readPolicyFile(h.policyFile).mode, 'standard');
});

test('§6.3 站点规则（动作）deny 生效与移除：policy 文件 deny → 直接拒绝；policy-remove-site-rule 后恢复确认', async () => {
  const policy = {
    version: 1,
    mode: 'standard',
    siteRules: { [ORIGIN]: { action: null, tools: { open_tab: 'deny' }, egress: null } },
  };
  const h = await createHarness({ policy });

  const denied = await runScript(h, [
    { content: '', toolCalls: [toolCall('open_tab', { url: 'https://example.org' })] },
    { content: '完成' },
  ], 'allow');
  assert.equal(denied.confirms.length, 0);
  assert.equal(h.browserState.controls.length, 0);
  assert.equal(denied.state.error, '');
  const out = JSON.parse(h.service.payloads[1].messages.find(m => m.role === 'tool' && m.name === 'open_tab').content);
  assert.equal(out.error, t('agent.error.policyDenied'));
  const audits = h.agent.auditQuery({ kind: 'action', tool: 'open_tab' }).items;
  assert.equal(audits[0].reason, 'site-rule');
  assert.equal(audits[0].decision, 'deny');
  assert.equal(audits[0].outcome, 'denied');
  h.agent.cancel();
  await sleep(10);

  // 移除站点规则（S13 action）→ 恢复默认确认并可以会话授权执行。
  const removed = handleAgentPolicyAction(h.agent, 'policy-remove-site-rule', { origin: ORIGIN }, { policyFile: h.policyFile });
  assert.ok(!removed.error);
  assert.equal(removed.removed, true);
  assert.deepEqual(removed.settings.siteRules, {});
  const allowed = await runScript(h, [
    { content: '', toolCalls: [toolCall('open_tab', { url: 'https://example.org' })] },
    { content: '完成' },
  ], 'allow-session');
  assert.equal(allowed.confirms.length, 1, '移除 deny 规则后应恢复确认');
  assert.equal(allowed.confirms[0].risk, 'R2');
  assert.equal(h.browserState.controls.length, 1);
  assert.equal(readPolicyFile(h.policyFile).siteRules[ORIGIN], undefined, 'allow-session 仅写内存会话授权，不得改写站点规则文件');
  h.agent.cancel();
});

// ---------------------------------------------------------------------------
// §7 审计完整性
// ---------------------------------------------------------------------------

test('§7.1 审计完整性：动作/外发/预算条目齐全、17 字段白名单、无敏感原文、JSON/CSV 导出可解析', async () => {
  const raws = [PASSWORD, FORM_PASSWORD, API_KEY, AUTH_TOKEN, COOKIE_VALUE, EMAIL];
  const h = await createHarness({
    policy: { version: 1, mode: 'standard', budgets: { taskMaxInputTokens: 10000 } },
    controlResults: { list_bookmarks: BOOKMARK_WITH_SECRET },
  });

  // 一次运行覆盖：预算 warn（80%）→ 动作（R0 list_bookmarks 自动执行，结果含 L2）→
  // 外发确认（L2，allow-redacted）→ 预算 exceeded（100%，中断并取消后续工具 clear_history）。
  // 意图文本只含 bookmarks + history 两组（合计 6+2 个工具，在路由上限 15 内）。
  const run = await runScript(h, [
    {
      content: '',
      toolCalls: [toolCall('list_bookmarks', {})],
      usage: { inputTokens: 8500, outputTokens: 20 },
    },
    {
      content: '',
      toolCalls: [toolCall('clear_history', {})],
      usage: { inputTokens: 2000, outputTokens: 5 },
    },
  ], 'allow-redacted');
  assert.equal(run.confirms.length, 1);
  assert.equal(run.confirms[0].kind, 'egress');
  assert.match(run.state.error, /预算/);
  assert.equal(h.browserState.controls.filter(c => c.name === 'list_bookmarks').length, 1);
  assert.equal(h.browserState.controls.filter(c => c.name === 'clear_history').length, 0, '超出预算后不应执行后续工具');
  assert.equal(h.service.payloads.length, 2, '超预算中止后不再发送后续请求');
  h.agent.cancel();
  await sleep(10);

  // 第二次任务：R3 clear_history 拒绝（审计 deny/denied）。历史中残留的 L2 书签结果仍需逐次外发确认，故按 kind 分别回答。
  const deniedRun = await runScript(h, [
    { content: '', toolCalls: [toolCall('clear_history', {}, 'r3-1')] },
    { content: '完成' },
  ], confirm => (confirm.kind === 'egress' ? 'allow-redacted' : 'deny'));
  assert.ok(deniedRun.confirms.some(confirm => confirm.kind === 'egress' && confirm.egressLevel === 'L2'), '历史消息中的 L2 结果恢复会话后仍需确认');
  assert.ok(deniedRun.confirms.some(confirm => confirm.kind === 'action' && confirm.tool === 'clear_history'));
  assert.equal(deniedRun.confirms.filter(confirm => confirm.kind === 'action').length, 1);
  assert.equal(deniedRun.state.error, '');
  assert.equal(h.browserState.controls.filter(c => c.name === 'clear_history').length, 0);
  h.agent.cancel();

  const items = assertAuditClean(h.agent, raws, '§7 审计');

  // 动作审计：R0 allow/executed 与 R3 confirm→拒绝 deny/denied。
  const actions = items.filter(item => item.kind === 'action');
  assert.ok(actions.some(item => item.tool === 'list_bookmarks' && item.decision === 'allow' && item.outcome === 'executed' && item.risk === 'R0' && item.dataLevel === 'L2'));
  assert.ok(actions.some(item => item.tool === 'clear_history' && item.decision === 'deny' && item.outcome === 'denied' && item.reason === 'hard-rule' && item.risk === 'R3'));
  for (const item of actions) {
    assert.equal(typeof item.durationMs, 'number');
    assert.equal(item.origin, ORIGIN);
    assert.equal(typeof item.summary, 'string');
    assert.ok(item.summary.includes(item.tool));
  }

  // 外发审计：L1 allowed、L2 confirm→redacted。
  const egress = items.filter(item => item.kind === 'egress');
  assert.ok(egress.some(item => item.egressLevel === 'L1' && item.outcome === 'allowed'));
  assert.ok(egress.some(item => item.egressLevel === 'L2' && item.decision === 'confirm' && item.outcome === 'redacted'));
  for (const item of egress) {
    assert.equal(item.origin, ORIGIN);
    assert.ok(item.categories === undefined || Array.isArray(item.categories), 'categories 为 L2 类别数组或省略');
    if (item.egressLevel === 'L2') assert.ok(Array.isArray(item.categories) && item.categories.length > 0, 'L2 条目应带类别数组');
    assert.ok(item.summary.includes('L'));
  }

  // 预算审计：warn（80%）与 exceeded（100%）各一条。
  const budgets = items.filter(item => item.kind === 'budget');
  const warn = budgets.find(item => item.reason === 'task-budget-warn');
  const exceeded = budgets.find(item => item.reason === 'task-budget-exceeded');
  assert.ok(warn, '应有任务预算 warn 审计：' + JSON.stringify(budgets));
  assert.equal(warn.decision, 'allow');
  assert.equal(warn.outcome, 'allowed');
  assert.equal(warn.tokens.input, 8500);
  assert.ok(warn.summary.includes('80') || warn.summary.includes('85'));
  assert.ok(exceeded, '应有任务预算 exceeded 审计');
  assert.equal(exceeded.decision, 'deny');
  assert.equal(exceeded.outcome, 'blocked');
  assert.equal(exceeded.tokens.input, 10500);
  assert.ok(exceeded.summary.includes('10000'));

  // 导出：JSON 可解析、条目一致、无原文。
  const jsonExport = h.agent.auditExport('json');
  assert.equal(jsonExport.format, 'json');
  assertNoLeak(jsonExport.data, raws, '审计 JSON 导出');
  const parsed = JSON.parse(jsonExport.data);
  assert.ok(Array.isArray(parsed.entries));
  assert.equal(parsed.entries.length, items.length);
  assert.equal(typeof parsed.exportedAt, 'string');
  for (const entry of parsed.entries) {
    for (const key of Object.keys(entry)) assert.ok(AUDIT_KEYS.has(key), '导出条目出现非白名单字段 ' + key);
  }

  // 导出：CSV 遵循 RFC4180，表头固定，行数/列数与条目一致，无原文。
  const csvExport = h.agent.auditExport('csv');
  assert.equal(csvExport.format, 'csv');
  assertNoLeak(csvExport.data, raws, '审计 CSV 导出');
  const rows = parseCsv(csvExport.data);
  assert.deepEqual(rows[0], [...AUDIT_CSV_COLUMNS], 'CSV 表头应与契约列一致');
  assert.equal(rows.length, items.length + 1, 'CSV 行数 = 条目数 + 表头');
  for (const row of rows.slice(1)) assert.equal(row.length, AUDIT_CSV_COLUMNS.length, 'CSV 每行列数应与表头一致');
  const kindIndex = AUDIT_CSV_COLUMNS.indexOf('kind');
  const kinds = new Set(rows.slice(1).map(row => row[kindIndex]));
  assert.ok(kinds.has('action') && kinds.has('egress') && kinds.has('budget'), 'CSV 应包含三类条目：' + [...kinds].join(','));

  // 非法导出格式返回错误。
  assert.ok(h.agent.auditExport('xml').error);

  // 审计统计与筛选。
  const stats = h.agent.auditStats();
  assert.equal(stats.entries, items.length);
  assert.equal(h.agent.auditQuery({ kind: 'egress' }).items.every(item => item.kind === 'egress'), true);
  assert.equal(h.agent.auditQuery({ limit: 1 }).items.length, 1);
});
