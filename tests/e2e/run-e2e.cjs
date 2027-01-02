'use strict';

// S14 Electron E2E：确认条交互 / 外发预览（kind:'egress'）/ 权限中心设置生效。
//
// 运行（任选其一；需要先在项目根目录执行 `pnpm build` 生成 dist/renderer）：
//   node tests/e2e/run-e2e.cjs
//   env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron tests/e2e/run-e2e.cjs
//
// 设计：
// - 普通 Node 下运行时，脚本用 require('electron') 解析出的 Electron 二进制重新拉起自身（移除 ELECTRON_RUN_AS_NODE）。
// - 主进程：真实 createAgent + handleAgentPolicyAction（策略判定、确认队列、外发闸门、审计落盘均为真实实现）；
//   仅替换 AI 服务（脚本化假模型，真实调用 request.beforeSend 并捕获最终发送 payload）、
//   浏览器控制通道（browser.control / page）与页面外壳 IPC（browser:state / browser:action 等）。
// - 渲染层：真实 dist/renderer/index.html + 真实 src/preload/shell.js，窗口离屏隐藏（show:false），
//   使用临时 userData 与临时策略/审计文件，不访问外网，不读写用户真实数据。

const bootstrapElectron = require('electron');

// 普通 Node 运行时：重新以 Electron 应用模式启动本脚本。
// 由父进程创建临时目录并透传 PETREL_E2E_TEMP_ROOT，子进程退出后再由父进程彻底清理（Windows 下子进程退出瞬间仍可能占用缓存文件）。
if (typeof bootstrapElectron === 'string') {
  const { spawnSync } = require('node:child_process');
  const nodeFs = require('node:fs');
  const nodeOs = require('node:os');
  const nodePath = require('node:path');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const tempRoot = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'petrel-e2e-'));
  env.PETREL_E2E_TEMP_ROOT = tempRoot;
  const result = spawnSync(bootstrapElectron, [__filename, ...process.argv.slice(2)], { stdio: 'inherit', env });
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      nodeFs.rmSync(tempRoot, { recursive: true, force: true });
      break;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    }
  }
  process.exit(typeof result.status === 'number' ? result.status : 1);
}

const { app, BrowserWindow, ipcMain } = bootstrapElectron;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const RENDERER_INDEX = path.join(ROOT, 'dist', 'renderer', 'index.html');

if (!fs.existsSync(RENDERER_INDEX)) {
  console.error('未找到渲染层产物 ' + RENDERER_INDEX + '，请先在项目根目录执行 pnpm build');
  process.exit(1);
}

const { createAgent } = require('../../src/main/agent');
const { handleAgentPolicyAction, isPolicyAction } = require('../../src/main/agent-policy-actions');
const { defaultPolicySettings } = require('../../src/main/agent-policy-store');
const { EGRESS_DENY_MESSAGE } = require('../../src/main/agent-egress');

// ---------------------------------------------------------------------------
// 常量与夹具
// ---------------------------------------------------------------------------

const ORIGIN = 'https://example.com';
const PAGE_URL = ORIGIN + '/login';
const EMAIL = 'alice@example.com';
const API_KEY = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';
const AUTH_TOKEN = 'sk-xxxxyyyy1234567890abcd';
const COOKIE_VALUE = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4';
const FORM_PASSWORD = 'Form-S3cret!Passw0rd';
const FORM_VALUE = '张三的搜索关键词';

// 外发必须永不包含的 L3 原文（含 read_page 正文中的 password= 值）。
const L3_SECRETS = [API_KEY, AUTH_TOKEN, COOKIE_VALUE, FORM_PASSWORD, 'abc123secret'];
// 外发脱敏版本必须去除的 L2 原文。
const L2_EMAIL = EMAIL;
// 审计条目在任何情况下都不应出现的原文。
const AUDIT_RAWS = [...L3_SECRETS, EMAIL];

const BOOKMARK_WITH_SECRET = () => ({
  items: [{ title: '联系人 ' + EMAIL, url: 'https://example.org/a' }],
  token: API_KEY,
  headers: { authorization: 'Bearer ' + AUTH_TOKEN, cookie: 'sessionid=' + COOKIE_VALUE },
});

const READ_PAGE_DATA = {
  title: '登录 - Example',
  url: PAGE_URL,
  text: '欢迎登录。password=abc123secret Authorization: Bearer ' + AUTH_TOKEN + ' Cookie: sessionid=' + COOKIE_VALUE,
  elements: [
    { ref: '1', tag: 'input', type: 'text', name: 'q', value: FORM_VALUE },
    { ref: '2', tag: 'input', type: 'email', name: 'email', value: EMAIL },
    { ref: '3', tag: 'input', type: 'password', name: 'pwd', value: FORM_PASSWORD },
  ],
};

let toolSeq = 0;
function toolCall(name, args) {
  toolSeq += 1;
  return { id: 'call-' + name + '-' + toolSeq, name, arguments: args == null ? {} : args };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function leakList(value, raws) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return raws.filter(raw => text.includes(raw));
}

function assertNoLeak(value, raws, label) {
  const leaked = leakList(value, raws);
  assert.deepEqual(leaked, [], label + ' 出现未脱敏原文：' + leaked.join(', '));
}

// ---------------------------------------------------------------------------
// 临时目录（userData / 策略 / 审计），退出时清理
// ---------------------------------------------------------------------------

const tempRoot = process.env.PETREL_E2E_TEMP_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-e2e-'));
const userDataDir = path.join(tempRoot, 'user-data');
fs.mkdirSync(userDataDir, { recursive: true });
app.setPath('userData', userDataDir);
app.disableHardwareAcceleration();
// 离屏 E2E 不需要 GPU/磁盘缓存：既减少临时目录体积，也降低 Windows 下退出后缓存文件被占用的概率。
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('in-process-gpu');
app.commandLine.appendSwitch('disable-http-cache');
// 关闭最后一个窗口时不要自动退出（否则会以 0 退出并吞掉失败用例的退出码），由脚本显式 app.exit(code)。
app.on('window-all-closed', () => {});

// 退出时尽力清理临时目录（被父进程托管时由父进程兜底清理）。
async function cleanupTemp() {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      return true;
    } catch {
      await sleep(80);
    }
  }
  return false;
}

process.on('exit', () => {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* 清理失败不影响测试结论 */ }
});

// ---------------------------------------------------------------------------
// 主进程夹具：假 AI 服务 / 假浏览器 / 假页面外壳 IPC
// ---------------------------------------------------------------------------

function createFakeBrowser() {
  const log = { controls: [], scripts: [] };
  const page = {
    id: 101,
    isDestroyed: () => false,
    executeJavaScript: async code => {
      log.scripts.push(code);
      if (code.includes('data-petrel-agent-ref')) return READ_PAGE_DATA;
      return { ok: true };
    },
  };
  const browser = {
    page: () => page,
    pageInfo: () => ({ url: PAGE_URL, title: '登录 - Example', loading: false, incognito: false }),
    snapshot: () => ({ tabs: [{ title: '登录 - Example', url: PAGE_URL }] }),
    control: async (name, args) => {
      let copied = {};
      try { copied = args && typeof args === 'object' ? JSON.parse(JSON.stringify(args)) : {}; } catch { copied = {}; }
      log.controls.push({ name, args: copied });
      if (name === 'list_bookmarks') return BOOKMARK_WITH_SECRET();
      return { ok: true, tool: name, args: copied };
    },
    savedLogins: () => ({ candidates: [] }),
    savedLoginCredential: () => null,
  };
  return { browser, log };
}

// 模拟 ai.js 的 chatAI：真实调用 request.beforeSend，记录最终发送的 payload（失败/被拒则不入列）。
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
      if (!next) throw new Error('E2E 假模型脚本已耗尽，收到预期之外的模型调用');
      return typeof next === 'function' ? await next({ view, payload }) : next;
    },
  };
}

let win = null;
let agent = null;
let service = null;
let fakeBrowser = null;
let policyFile = '';
let auditFile = '';

const actionLog = [];   // 渲染层经 browser:action 发出的动作
const agentCalls = [];  // 渲染层经 agent:manage 发出的动作

function cloneForLog(value) {
  try {
    return value === undefined ? null : JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function readPolicy() {
  try {
    return JSON.parse(fs.readFileSync(policyFile, 'utf8'));
  } catch {
    return null;
  }
}

// 审计条目按时间倒序返回（[0] 为最新一条）。
function auditItems() {
  return agent.auditQuery({ limit: 500 }).items;
}

function initialBrowserState() {
  return {
    language: 'zh-CN',
    agent: { open: true, width: 380, position: 'right' },
    tabs: [{
      id: 1, title: '登录 - Example', url: PAGE_URL, muted: false, loading: false, error: '',
      back: false, forward: false, incognito: false, adblockCount: 0,
    }],
    active: 1,
    panel: null,
    theme: { mode: 'system', dark: false, message: '' },
    pageControls: { zoomFactor: 1, canZoomIn: false, canZoomOut: false, canResetZoom: false, fullScreen: false, devToolsOpen: false },
  };
}

function pushBrowserState(patch) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send('browser:state', patch);
}

function pushAgentState(state) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send('agent:state', state);
}

// 与 src/main/index.js 的 manageAgent 保持一致的路由（策略/审计/确认委托真实实现）。
async function manageAgent(action, value) {
  agentCalls.push({ action, value: cloneForLog(value) });
  if (action === 'state') return { state: agent.snapshot() };
  if (action === 'send') return agent.send(value);
  if (action === 'cancel') return agent.cancel();
  if (action === 'confirm-tool') return agent.confirmTool(value);
  if (action === 'reset') return agent.reset();
  if (action === 'select-model') return agent.selectModel(value);
  if (action === 'set-max-steps') return agent.setMaxSteps(value);
  if (action === 'set-context-window') return agent.setContextWindow(value);
  if (isPolicyAction(action)) {
    return handleAgentPolicyAction(agent, action, value, { policyFile });
  }
  if (action === 'audit-query') {
    if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
      return { error: '无效操作' };
    }
    return { audit: agent.auditQuery(value ?? {}) };
  }
  if (action === 'audit-export') {
    const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const format = typeof input.format === 'string' ? input.format.trim().toLowerCase() : 'json';
    if (format !== 'json' && format !== 'csv') return { error: '无效操作' };
    return { audit: agent.auditExport(format, input.filter ?? {}) };
  }
  if (action === 'audit-clear') return { audit: agent.auditClear(), stats: agent.auditStats() };
  if (action === 'audit-stats') return { audit: agent.auditStats() };
  return { error: 'E2E 桩未实现的 agent 动作：' + action };
}

// AI 设置桩：默认无已配置提供商（与旧断言一致）；拖动排序用例可临时注入已配置提供商。
const aiPresetIds = require('../../src/shared/ai-providers.json').filter(item => item.id !== 'custom').map(item => item.id);
const aiStub = {
  providers: [],
  translation: null,
  presetOrder: null,
  reorderCalls: [],
  reorderPresetCalls: [],
};

function aiStubResult() {
  const settings = { providers: aiStub.providers, translation: aiStub.translation };
  if (aiStub.presetOrder) settings.presetOrder = aiStub.presetOrder;
  return { settings };
}

function handleAiSettings(action, value) {
  if (action === 'read') return aiStubResult();
  if (action === 'reorder-providers') {
    const ids = value && Array.isArray(value.ids) ? value.ids.slice() : value;
    aiStub.reorderCalls.push(ids);
    const byId = new Map(aiStub.providers.map(item => [item.id, item]));
    if (!Array.isArray(ids) || ids.length !== aiStub.providers.length || ids.some(id => !byId.has(id))) return { error: 'invalid reorder' };
    aiStub.providers = ids.map(id => byId.get(id));
    return aiStubResult();
  }
  if (action === 'reorder-presets') {
    const ids = value && Array.isArray(value.ids) ? value.ids.slice() : value;
    aiStub.reorderPresetCalls.push(ids);
    if (!Array.isArray(ids) || ids.length !== aiPresetIds.length || new Set(ids).size !== aiPresetIds.length || ids.some(id => !aiPresetIds.includes(id))) return { error: 'invalid reorder' };
    aiStub.presetOrder = ids;
    return aiStubResult();
  }
  if (action === 'toggle-provider') {
    aiStub.providers = aiStub.providers.map(item => item.id === value?.id ? { ...item, enabled: Boolean(value.enabled) } : item);
    return aiStubResult();
  }
  if (action === 'remove-provider') {
    aiStub.providers = aiStub.providers.filter(item => item.id !== value?.id);
    return aiStubResult();
  }
  if (action === 'save') {
    aiStub.providers = Array.isArray(value?.providers) ? value.providers : [];
    aiStub.translation = value?.translation ?? null;
    aiStub.presetOrder = null;
    return aiStubResult();
  }
  if (action === 'save-provider') {
    const provider = value && typeof value === 'object' ? value : {};
    const existing = aiStub.providers.find(item => item.id === provider.id);
    if (existing) Object.assign(existing, provider);
    else aiStub.providers = [...aiStub.providers, { ...provider, id: provider.id || 'stub-' + aiStub.providers.length }];
    return aiStubResult();
  }
  return aiStubResult();
}

function registerIpc() {
  ipcMain.handle('browser:state', () => initialBrowserState());
  ipcMain.on('browser:action', (event, action, value) => {
    actionLog.push({ action, value: cloneForLog(value) });
    // 仅模拟页面外壳的面板开关（真实应用里由主进程 togglePanel 完成并 publish）。
    if (action === 'open-settings') pushBrowserState({ panel: 'settings' });
    else if (action === 'close-panel' || action === 'toggle-settings') pushBrowserState({ panel: null });
  });
  ipcMain.handle('agent:manage', async (event, action, value) => manageAgent(action, value));
  // 设置页其余分区/子组件挂载时会读取的外壳 IPC：返回安全的空数据，避免未注册报错。
  ipcMain.handle('font:list', async () => ({ fonts: [] }));
  ipcMain.handle('ai:settings', async (event, action, value) => handleAiSettings(action, value));
  ipcMain.handle('translation:settings', async () => ({ settings: null, providers: [] }));
  ipcMain.handle('password:manage', async () => ({}));
  ipcMain.handle('history:manage', async () => ({ rows: [], hasMore: false }));
  ipcMain.handle('browser:clear-data', async () => ({}));
  ipcMain.handle('about:manage', async () => ({ state: null }));
  ipcMain.handle('download-engines:settings', async () => ({ state: null }));
  ipcMain.handle('download:settings', async () => ({ settings: null }));
  ipcMain.handle('print:manage', async () => ({ printers: [], ok: true }));
  ipcMain.on('i18n:sync', event => { event.returnValue = {}; });
}

// ---------------------------------------------------------------------------
// 渲染层交互辅助（通过 executeJavaScript 操作真实 DOM）
// ---------------------------------------------------------------------------

function pageEval(code) {
  return win.webContents.executeJavaScript(code, true);
}

async function waitFor(description, probe, timeout = 8000, interval = 25) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  for (;;) {
    try {
      if (await probe()) return;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() >= deadline) {
      throw new Error('等待超时：' + description + (lastError ? '（' + lastError.message + '）' : ''));
    }
    await sleep(interval);
  }
}

// 读取侧栏确认条（.agent-confirm）的可见文案与按钮；不存在时返回 null。
function readConfirm() {
  return pageEval(`(() => {
    const bar = document.querySelector('#agent-sidebar .agent-confirm');
    if (!bar) return null;
    const textOf = el => (el ? el.textContent.trim() : null);
    const risk = bar.querySelector('.agent-confirm-risk');
    return {
      title: textOf(bar.querySelector('.agent-confirm-title')),
      badge: textOf(risk),
      badgeLevel: risk ? risk.getAttribute('data-level') : null,
      origin: textOf(bar.querySelector('.agent-confirm-origin')),
      queue: textOf(bar.querySelector('.agent-confirm-queue')),
      message: textOf(bar.querySelector('.agent-confirm-message')),
      detail: textOf(bar.querySelector('.agent-confirm-detail')),
      args: textOf(bar.querySelector('.agent-confirm-args')),
      hint: textOf(bar.querySelector('.agent-confirm-hint')),
      categories: Array.from(bar.querySelectorAll('.agent-confirm-categories li')).map(li => ({
        label: (li.querySelector('span') ? li.querySelector('span').textContent : '').trim(),
        count: (li.querySelector('.agent-confirm-count') ? li.querySelector('.agent-confirm-count').textContent : '').trim(),
      })),
      buttons: Array.from(bar.querySelectorAll('.agent-confirm-btn')).map(btn => ({
        cls: btn.className,
        title: btn.getAttribute('title'),
        aria: btn.getAttribute('aria-label'),
      })),
      text: bar.textContent,
    };
  })()`);
}

async function waitConfirmBar(timeout = 8000) {
  await waitFor('侧栏确认条出现', async () => (await readConfirm()) !== null, timeout);
  return readConfirm();
}

async function waitConfirmGone(timeout = 8000) {
  await waitFor('侧栏确认条消失', async () => (await pageEval("!document.querySelector('#agent-sidebar .agent-confirm')")) === true, timeout);
}

async function clickConfirm(selector) {
  const clicked = await pageEval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
  assert.equal(clicked, true, '未找到确认条按钮：' + selector);
}

async function waitAgentIdle(timeout = 8000) {
  await waitFor('Agent 运行结束', () => agent.snapshot().running === false, timeout);
}

function sidebarText() {
  return pageEval("(document.querySelector('#agent-sidebar') ? document.querySelector('#agent-sidebar').textContent : '')");
}

// 通过侧栏输入框真实提交一条用户消息（触发 renderer → agent:manage('send') → 真实 Agent 运行）。
async function sendViaUi(text) {
  const filled = await pageEval(`(() => {
    const input = document.querySelector('#agent-sidebar textarea.agent-input');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  assert.equal(filled, true, '应找到侧栏输入框');
  await waitFor('发送按钮可点击', async () => (await pageEval(`(() => {
    const btn = document.querySelector('#agent-sidebar button.agent-send[type="submit"]');
    return Boolean(btn) && !btn.disabled;
  })()`)) === true, 3000);
  const clicked = await pageEval(`(() => {
    const btn = document.querySelector('#agent-sidebar button.agent-send[type="submit"]');
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  })()`);
  assert.equal(clicked, true, '发送按钮应可点击');
}

// 与 renderer 的 bridge.manageAgent('send', text) 等价（主进程侧直接发起，用于非输入框场景）。
async function sendFromMain(text) {
  const result = await manageAgent('send', text);
  assert.deepEqual(result, {}, 'agent.send 应成功受理请求');
}

async function resetConversation() {
  const result = await manageAgent('reset');
  assert.ok(!result.error, '重置对话失败：' + result.error);
  await waitFor('对话已清空', () => agent.snapshot().messages.length === 0, 3000);
  await sleep(60);
}

// ---------------------------------------------------------------------------
// 权限中心（SettingsPanel → AgentSecuritySettings）交互辅助
// ---------------------------------------------------------------------------

// 「AI 权限与隐私」已并入设置「AI」分类（不再有独立导航项），AI 分类内分为「模型」「智能体」「技能」「隐私与权限」「审计日志」五个页签；
// 权限中心区域定位到 AI 分区内的 AgentSecuritySettings 根节点。
const SECTION = '#settings-section-ai .agent-security';

async function openAiCategory() {
  // 真实应用里由主进程 togglePanel('settings') → publish({ panel: 'settings' })；这里直接推送等价状态。
  pushBrowserState({ panel: 'settings' });
  await waitFor('设置面板挂载', async () => (await pageEval(`(() => {
    const panel = document.querySelector('#settings-panel');
    return Boolean(panel) && !panel.hidden;
  })()`)) === true, 10000);
  const clicked = await pageEval(`(() => {
    const item = document.querySelector('.settings-nav-item[data-category="ai"]');
    if (!item) return false;
    item.click();
    return true;
  })()`);
  assert.equal(clicked, true, '应找到“AI”导航项');
}

async function clickAiTab(tab) {
  const clicked = await pageEval(`(() => {
    const el = document.querySelector('#settings-section-ai .settings-subtab[data-ai-tab="' + ${JSON.stringify(tab)} + '"]');
    if (!el) return false;
    el.click();
    return true;
  })()`);
  assert.equal(clicked, true, '应找到 AI 分类页签：' + tab);
}

async function waitSecurityReady() {
  await waitFor('权限中心加载完成', async () => (await pageEval(`(() => {
    const root = document.querySelector('${SECTION}');
    if (!root) return false;
    if (root.querySelector('.as-retry')) return false;
    return root.querySelectorAll('.as-mode-option').length >= 2;
  })()`)) === true, 10000);
}

async function openAgentSecurityPanel() {
  await openAiCategory();
  await clickAiTab('security');
  await waitSecurityReady();
}

function readStatus() {
  return pageEval(`(() => {
    const el = document.querySelector('${SECTION} .as-status');
    return el ? { text: el.textContent.trim(), state: el.getAttribute('data-state') } : null;
  })()`);
}

async function waitSavedStatus() {
  await waitFor('权限中心显示“已保存并生效”', async () => {
    const status = await readStatus();
    return Boolean(status) && status.state === 'success' && status.text === '已保存并生效';
  }, 5000);
}

// S13 策略模式选项（排除 A8 运行模式分组 .as-runtime-options，两者共用 .as-mode-option 外观类）。
const POLICY_MODES = `${SECTION} .as-mode-options:not(.as-runtime-options) .as-mode-option`;
function readRuntimeModes() {
  return pageEval(`Array.from(document.querySelectorAll('${SECTION} .as-runtime-options .as-mode-option')).map(btn => ({
    title: (btn.querySelector('.as-mode-title') ? btn.querySelector('.as-mode-title').textContent : '').trim(),
    checked: btn.getAttribute('aria-checked') === 'true',
    active: btn.classList.contains('is-active'),
    disabled: btn.disabled,
  }))`);
}
function readModes() {
  return pageEval(`Array.from(document.querySelectorAll('${POLICY_MODES}')).map(btn => ({
    title: (btn.querySelector('.as-mode-title') ? btn.querySelector('.as-mode-title').textContent : '').trim(),
    checked: btn.getAttribute('aria-checked') === 'true',
    active: btn.classList.contains('is-active'),
    disabled: btn.disabled,
  }))`);
}

async function clickMode(title) {
  const clicked = await pageEval(`(() => {
    const btn = Array.from(document.querySelectorAll('${POLICY_MODES}')).find(el =>
      (el.querySelector('.as-mode-title') ? el.querySelector('.as-mode-title').textContent : '').trim() === ${JSON.stringify(title)});
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  })()`);
  assert.equal(clicked, true, '模式按钮不可点击：' + title);
}

async function toggleCategorySwitch(label, checked) {
  const selector = 'input[aria-label="允许外发 ' + label + '"]';
  const outcome = await pageEval(`(() => {
    const input = document.querySelector('${SECTION} ' + ${JSON.stringify(selector)});
    if (!input) return 'missing';
    if (input.disabled) return 'disabled';
    if (input.checked === ${checked ? 'true' : 'false'}) return 'same';
    input.click();
    return 'clicked';
  })()`);
  assert.equal(outcome, 'clicked', '类别开关无法切换：' + label + '（' + outcome + '）');
}

function readCategorySwitch(label) {
  const selector = 'input[aria-label="允许外发 ' + label + '"]';
  return pageEval(`(() => {
    const input = document.querySelector('${SECTION} ' + ${JSON.stringify(selector)});
    if (!input) return null;
    return { checked: input.checked, disabled: input.disabled };
  })()`);
}

async function clickResetButton() {
  // 设置页每个分类右上角（关闭按钮左侧）均有统一的恢复默认图标按钮。
  const clicked = await pageEval(`(() => {
    const btn = document.querySelector('#settings-reset');
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  })()`);
  assert.equal(clicked, true, '应找到可用的“恢复默认”按钮');
}

function readDialog() {
  return pageEval(`(() => {
    const el = document.querySelector('${SECTION} .confirm-dialog');
    if (!el) return null;
    return {
      title: (el.querySelector('.confirm-title') ? el.querySelector('.confirm-title').textContent : '').trim(),
      message: (el.querySelector('.confirm-message') ? el.querySelector('.confirm-message').textContent : '').trim(),
      buttons: Array.from(el.querySelectorAll('.confirm-btn')).map(btn => ({
        cls: btn.className,
        aria: btn.getAttribute('aria-label'),
      })),
    };
  })()`);
}

async function waitDialogGone() {
  await waitFor('确认弹窗关闭', async () => (await pageEval(`!document.querySelector('${SECTION} .confirm-dialog')`)) === true, 5000);
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

const results = [];
const startedAt = Date.now();

async function test(name, fn) {
  const began = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('PASS  ' + name + '  (' + (Date.now() - began) + 'ms)');
  } catch (err) {
    results.push({ name, ok: false, error: err });
    console.log('FAIL  ' + name + '  (' + (Date.now() - began) + 'ms)');
    console.log(String(err && err.stack ? err.stack : err).split('\n').map(line => '      ' + line).join('\n'));
  }
}

async function runTests() {
  // -------------------------------------------------------------------------
  // 一、确认条交互
  // -------------------------------------------------------------------------

  await test('确认条交互：R2 外部操作（open_tab）展示标题/风险/来源/参数/四个按钮，点击“允许本次”后执行一次', async () => {
    const controlsBefore = fakeBrowser.log.controls.length;
    service.script(
      { content: '', toolCalls: [toolCall('open_tab', { url: 'https://example.org/page' })] },
      { content: '已打开新标签页。' },
    );
    // 真实经侧栏输入框提交，验证 renderer → agent:manage('send') → 真实 Agent → agent:state → 确认条渲染。
    await sendViaUi('帮我打开标签页');
    await waitFor('侧栏出现动作确认条', async () => (await pageEval("Boolean(document.querySelector('#agent-sidebar .agent-confirm'))")) === true, 6000);

    const confirm = await readConfirm();
    const pending = agent.snapshot().confirm;
    assert.ok(pending, '主进程应存在待确认项');
    assert.equal(pending.kind, 'action');
    assert.equal(pending.tool, 'open_tab');
    assert.equal(pending.risk, 'R2');
    assert.equal(pending.origin, ORIGIN);
    assert.equal(pending.alwaysConfirm, false);
    assert.equal(pending.persistable, true);
    assert.deepEqual(pending.scopes, ['once', 'session-site', 'site-rule']);
    assert.ok(!pending.argsSummary.includes('undefined'), '参数摘要应为合法 JSON');

    assert.equal(confirm.title, '新建标签页');
    assert.equal(confirm.badgeLevel, 'R2');
    assert.equal(confirm.badge, '外部');
    assert.equal(confirm.origin, 'example.com');
    assert.equal(confirm.message, '将执行操作：新建标签页（' + ORIGIN + '）');
    assert.equal(confirm.args, '{"url":"https://example.org/page"}');
    assert.equal(confirm.hint, null, '非 alwaysConfirm 操作不显示“每次都需要确认”提示');
    assert.equal(confirm.queue, null, '队列只有 1 项时不显示排队提示');
    // 模板顺序：拒绝 / 本会话允许 / 始终允许该站点 / 允许本次。
    assert.deepEqual(confirm.buttons.map(item => item.title), ['拒绝', '本会话允许', '始终允许该站点', '允许本次']);
    assert.deepEqual(
      confirm.buttons.map(item => (item.cls.includes('is-deny') ? 'deny' : item.cls.includes('is-grant') ? 'grant' : item.cls.includes('is-allow') ? 'allow' : 'other')),
      ['deny', 'grant', 'grant', 'allow'],
    );
    assert.deepEqual(confirm.categories, [], '动作确认不展示外发敏感类别');

    await clickConfirm('#agent-sidebar .agent-confirm .agent-confirm-btn.is-allow');
    await waitAgentIdle();
    await waitConfirmGone();

    // 渲染层确实发出了 confirm-tool，且 id 与主进程待确认项一致、decision 为 allow。
    const confirmCall = agentCalls.find(item => item.action === 'confirm-tool');
    assert.ok(confirmCall, '应通过 agent:manage 提交 confirm-tool');
    assert.equal(confirmCall.value.id, pending.id);
    assert.equal(confirmCall.value.decision, 'allow');

    // 工具真实执行且仅执行一次。
    const executed = fakeBrowser.log.controls.slice(controlsBefore).filter(item => item.name === 'open_tab');
    assert.equal(executed.length, 1, 'open_tab 应执行一次');
    assert.deepEqual(executed[0].args, { url: 'https://example.org/page' });
    assert.ok((await sidebarText()).includes('已打开新标签页。'), '侧栏应展示助手最终回复');

    // 仅本次允许：不写入任何站点规则。
    const policy = readPolicy();
    assert.deepEqual(Object.keys(policy.siteRules || {}), [], '“允许本次”不应写入站点规则');
    assert.equal(agent.snapshot().confirm, null, '确认完成后不应残留待确认项');
    assert.deepEqual(actionLog.filter(item => item.action === 'send'), [], '发送走 agent:manage 而非 browser:action');
  });

  await test('确认条交互：R3 高危操作（clear_history）仅“拒绝/允许本次”，点击拒绝后不执行且侧栏展示取消结果', async () => {
    await resetConversation();
    const controlsBefore = fakeBrowser.log.controls.length;
    const payloadsBefore = service.payloads.length;
    service.script(
      { content: '', toolCalls: [toolCall('clear_history', {})] },
      { content: '已取消清除历史记录。' },
    );
    await sendFromMain('清除历史记录');
    await waitFor('侧栏出现 R3 确认条', async () => (await pageEval("Boolean(document.querySelector('#agent-sidebar .agent-confirm'))")) === true, 6000);

    const confirm = await readConfirm();
    const pending = agent.snapshot().confirm;
    assert.equal(pending.kind, 'action');
    assert.equal(pending.tool, 'clear_history');
    assert.equal(pending.risk, 'R3');
    assert.equal(pending.alwaysConfirm, true);
    assert.equal(pending.persistable, false);
    assert.deepEqual(pending.scopes, ['once'], 'R3 硬规则只允许逐次确认');

    assert.equal(confirm.title, '清除历史记录');
    assert.equal(confirm.badgeLevel, 'R3');
    assert.equal(confirm.badge, '高危');
    assert.equal(confirm.origin, 'example.com');
    assert.equal(confirm.message, '将清空全部浏览历史记录，此操作不可恢复。');
    assert.equal(confirm.hint, '此操作每次执行前都需要确认');
    assert.deepEqual(confirm.buttons.map(item => item.title), ['拒绝', '允许本次'], 'alwaysConfirm 操作不显示会话/站点授权按钮');
    assert.equal(confirm.buttons.filter(item => item.cls.includes('is-grant')).length, 0);

    await clickConfirm('#agent-sidebar .agent-confirm .agent-confirm-btn.is-deny');
    await waitAgentIdle();
    await waitConfirmGone();

    // 拒绝后：工具未执行、模型带着拒绝结果继续完成本轮。
    assert.equal(fakeBrowser.log.controls.slice(controlsBefore).filter(item => item.name === 'clear_history').length, 0, '拒绝后 clear_history 不应执行');
    assert.equal(service.payloads.length - payloadsBefore, 2, '拒绝后应把拒绝结果回传模型一次（共 2 次请求）');
    assert.ok((await sidebarText()).includes('已取消清除历史记录。'), '侧栏应展示拒绝后的助手回复');
    assert.equal(agent.snapshot().confirm, null, '拒绝后不应残留确认项');

    const confirmCall = agentCalls.filter(item => item.action === 'confirm-tool').pop();
    assert.equal(confirmCall.value.decision, 'deny');
    assert.equal(confirmCall.value.id, pending.id);

    const actionAudit = auditItems().filter(item => item.kind === 'action' && item.tool === 'clear_history')[0];
    assert.ok(actionAudit, '应记录 clear_history 动作审计');
    assert.equal(actionAudit.decision, 'deny');
    assert.equal(actionAudit.outcome, 'denied');
    assert.equal(actionAudit.risk, 'R3');
  });

  // -------------------------------------------------------------------------
  // 二、外发预览（kind:'egress'）
  // -------------------------------------------------------------------------

  await test('外发预览：L2 书签结果触发外发确认（标题/敏感徽标/类别/五个按钮），选择“只发送脱敏版”后最终 payload 零原文且无 L3/L2 泄漏', async () => {
    await resetConversation();
    const payloadsBefore = service.payloads.length;
    service.script(
      { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
      { content: '书签查看完成。' },
    );
    await sendViaUi('查看书签');
    await waitFor('侧栏出现外发确认条', async () => (await pageEval("Boolean(document.querySelector('#agent-sidebar .agent-confirm'))")) === true, 6000);

    const confirm = await readConfirm();
    const pending = agent.snapshot().confirm;
    assert.ok(pending, '主进程应存在待确认的外发请求');
    assert.equal(pending.kind, 'egress', '外发确认必须使用 kind:egress');
    assert.equal(pending.egressLevel, 'L2');
    assert.equal(pending.origin, ORIGIN);
    assert.equal(pending.risk, null);
    assert.equal(pending.allowRaw, true, '标准模式确认条应提供“原样发送”');
    assert.deepEqual(pending.scopes, ['once', 'session-site', 'site-rule']);
    assert.ok(pending.categories.some(item => item.id === 'bookmarksHistorySkills'));
    assertNoLeak(pending, [...L3_SECRETS, L2_EMAIL], '外发确认载荷');

    assert.equal(confirm.title, '外发确认');
    assert.equal(confirm.badgeLevel, 'L2');
    assert.equal(confirm.badge, '敏感');
    assert.equal(confirm.origin, 'example.com');
    assert.ok(confirm.message.startsWith('将向模型发送以下敏感内容（' + ORIGIN + '）'), '确认文案应说明外发去向：' + confirm.message);
    assert.ok(confirm.detail && confirm.detail.length > 0, '外发预览应展示摘要（detail）');
    assert.equal(confirm.args, null, '外发确认不展示动作参数摘要');
    assert.equal(confirm.hint, null, '外发确认不显示动作类 alwaysConfirm 提示');
    assert.ok(confirm.categories.some(item => item.label === '书签/历史/技能'), '应展示“书签/历史/技能”类别：' + JSON.stringify(confirm.categories));
    for (const item of confirm.categories) {
      assert.ok(item.label && item.label.length > 0, '类别标签不应为空');
      assert.match(item.count, /^×\d+$/, '类别计数格式应为 ×n：' + item.count);
    }
    assert.deepEqual(
      confirm.buttons.map(item => item.title),
      ['拒绝', '本会话允许', '始终允许该站点', '原样发送', '只发送脱敏版'],
    );
    assert.deepEqual(
      confirm.buttons.map(item => (item.cls.includes('is-deny') ? 'deny' : item.cls.includes('is-grant') ? 'grant' : item.cls.includes('is-raw') ? 'raw' : item.cls.includes('is-allow') ? 'allow' : 'other')),
      ['deny', 'grant', 'grant', 'raw', 'allow'],
    );
    // 确认条界面本身不得显示任何机密/敏感原文。
    assertNoLeak(confirm.text, [...L3_SECRETS, L2_EMAIL], '外发确认条 DOM');
    assert.equal(service.payloads.length - payloadsBefore, 1, '用户确认前只应发出第一次请求');

    await clickConfirm('#agent-sidebar .agent-confirm .agent-confirm-btn.is-allow');
    await waitAgentIdle();
    await waitConfirmGone();

    const confirmCall = agentCalls.filter(item => item.action === 'confirm-tool').pop();
    assert.equal(confirmCall.value.decision, 'allow-redacted');
    assert.equal(confirmCall.value.id, pending.id);

    // 最终发送给模型的 payload：第二次请求已发出，且零原文、占位符齐全。
    assert.equal(service.payloads.length - payloadsBefore, 2, '脱敏确认后应继续发送第二次请求');
    const sent = service.payloads[service.payloads.length - 1];
    assertNoLeak(sent, [...L3_SECRETS, L2_EMAIL], '最终发送 payload');
    const toolMessage = sent.messages.find(message => message.role === 'tool' && message.name === 'list_bookmarks');
    assert.ok(toolMessage, '最终 payload 应包含 list_bookmarks 工具结果');
    assert.ok(toolMessage.content.includes('<已脱敏:token#'), 'L3 token 应替换为占位符');
    assert.ok(toolMessage.content.includes('<已脱敏:authorization#'), 'L3 authorization 应替换为占位符');
    assert.ok(toolMessage.content.includes('<已脱敏:cookie#'), 'L3 cookie 应替换为占位符');
    assert.ok(toolMessage.content.includes('<已脱敏:email#'), 'L2 email 在脱敏版中应替换为占位符');
    assert.ok((await sidebarText()).includes('书签查看完成。'), '侧栏应展示助手最终回复');

    // 审计：外发条目记录 confirm → allow-redacted → redacted，且全量审计无原文。
    const egressAudit = auditItems().filter(item => item.kind === 'egress')[0];
    assert.ok(egressAudit, '应记录外发审计');
    assert.equal(egressAudit.egressLevel, 'L2');
    // 审计 decision 只允许契约白名单值（allow/confirm/deny/redact），用户选择的 allow-redacted 由 outcome=redacted 体现。
    assert.equal(egressAudit.decision, 'confirm');
    assert.equal(egressAudit.outcome, 'redacted');
    assert.ok(!egressAudit.grantScope, '逐次脱敏发送不记录授权范围');
    assert.ok(egressAudit.categories.includes('bookmarksHistorySkills'));
    assertNoLeak(auditItems(), AUDIT_RAWS, '外发脱敏场景审计');
    const policy = readPolicy();
    assert.deepEqual(Object.keys(policy.siteRules || {}), [], '只发送脱敏版不应写入站点规则');
  });

  await test('外发预览：选择“原样发送”后仅 L2 原文保留、L3 仍为占位符，审计记录 allow-raw 且授权范围 once', async () => {
    await resetConversation();
    const payloadsBefore = service.payloads.length;
    service.script(
      { content: '', toolCalls: [toolCall('list_bookmarks', {})] },
      { content: '已按原样发送。' },
    );
    await sendViaUi('查看书签');
    await waitFor('侧栏出现外发确认条', async () => (await pageEval("Boolean(document.querySelector('#agent-sidebar .agent-confirm'))")) === true, 6000);

    const confirm = await readConfirm();
    assert.equal(confirm.title, '外发确认');
    assert.equal(confirm.badgeLevel, 'L2');
    assert.equal(confirm.buttons.filter(item => item.cls.includes('is-raw')).length, 1, '应展示“原样发送”按钮');
    assert.equal(confirm.buttons.find(item => item.cls.includes('is-raw')).title, '原样发送');
    assertNoLeak(confirm.text, [...L3_SECRETS, L2_EMAIL], '外发确认条 DOM');

    await clickConfirm('#agent-sidebar .agent-confirm .agent-confirm-btn.is-raw');
    await waitAgentIdle();
    await waitConfirmGone();

    const confirmCall = agentCalls.filter(item => item.action === 'confirm-tool').pop();
    assert.equal(confirmCall.value.decision, 'allow-raw');

    assert.equal(service.payloads.length - payloadsBefore, 2, '原样确认后应继续发送第二次请求');
    const sent = service.payloads[service.payloads.length - 1];
    // L3 机密无论何种确认都不得原样出站。
    assertNoLeak(sent, L3_SECRETS, '原样发送 payload 的 L3 机密');
    const toolMessage = sent.messages.find(message => message.role === 'tool' && message.name === 'list_bookmarks');
    assert.ok(toolMessage, '最终 payload 应包含 list_bookmarks 工具结果');
    assert.ok(toolMessage.content.includes(EMAIL), '“原样发送”下 L2 email 应保留原文');
    assert.ok(toolMessage.content.includes('<已脱敏:token#'), 'L3 token 仍为占位符');
    assert.ok(toolMessage.content.includes('<已脱敏:authorization#'), 'L3 authorization 仍为占位符');
    assert.ok(toolMessage.content.includes('<已脱敏:cookie#'), 'L3 cookie 仍为占位符');

    const egressAudit = auditItems().filter(item => item.kind === 'egress')[0];
    assert.ok(egressAudit, '应记录外发审计');
    assert.equal(egressAudit.egressLevel, 'L2');
    // allow-raw 不在审计 decision 白名单内，落盘回退为 plan.action=confirm；原样放行由 grantScope=once + outcome 体现。
    assert.equal(egressAudit.decision, 'confirm');
    assert.equal(egressAudit.outcome, 'redacted', '存在 L3 脱敏时结果仍记为 redacted');
    assert.equal(egressAudit.grantScope, 'once', '原样发送仅本次有效');
    assertNoLeak(auditItems(), AUDIT_RAWS, '原样发送场景审计');
    const policy = readPolicy();
    assert.deepEqual(Object.keys(policy.siteRules || {}), [], '原样发送不应写入站点规则');
    assert.ok((await sidebarText()).includes('已按原样发送。'), '侧栏应展示助手最终回复');
  });

  // -------------------------------------------------------------------------
  // 三、权限中心设置生效
  // -------------------------------------------------------------------------

  await test('权限中心：并入设置“AI”分类的五个页签（模型 / 智能体 / 技能 / 隐私与权限 / 审计日志）：模型展示模型提供商，智能体展示智能体/任务 Token 预算/性能与降级，技能展示技能管理，隐私与权限展示策略模式/运行模式/敏感数据类别/站点规则，审计页签展示审计日志', async () => {
    await openAiCategory();
    // 合并后不再有独立的“AI 权限与隐私”导航项；AI 分类默认展示「模型」页签（模型提供商），翻译设置卡片已移除。
    const nav = await pageEval(`Array.from(document.querySelectorAll('.settings-nav-item')).map(el => ({ category: el.getAttribute('data-category'), text: el.textContent.trim() }))`);
    assert.equal(nav.some(item => item.category === 'agentSecurity' || item.text === 'AI 权限与隐私'), false, '不应再有独立的“AI 权限与隐私”导航项');
    assert.equal(nav.some(item => item.category === 'ai'), true, '应保留 AI 导航项');
    await waitFor('AI 模型配置加载完成', async () => (await pageEval(`Boolean(document.querySelector('#settings-section-ai .ai-settings .ai-providers'))`)) === true, 10000);
    const initial = await pageEval(`(() => {
      const section = document.querySelector('#settings-section-ai');
      if (!section) return null;
      const paneModel = section.querySelector('#settings-ai-pane-model');
      const paneAgent = section.querySelector('#settings-ai-pane-agent');
      const paneSkills = section.querySelector('#settings-ai-pane-skills');
      const paneSecurity = section.querySelector('#settings-ai-pane-security');
      const paneAudit = section.querySelector('#settings-ai-pane-audit');
      return {
        tabs: Array.from(section.querySelectorAll('.settings-subtab')).map(el => ({ id: el.getAttribute('data-ai-tab'), text: el.textContent.trim(), active: el.classList.contains('active'), selected: el.getAttribute('aria-selected') === 'true' })),
        modelVisible: Boolean(paneModel) && getComputedStyle(paneModel).display !== 'none',
        agentVisible: Boolean(paneAgent) && getComputedStyle(paneAgent).display !== 'none',
        skillsVisible: Boolean(paneSkills) && getComputedStyle(paneSkills).display !== 'none',
        securityVisible: Boolean(paneSecurity) && getComputedStyle(paneSecurity).display !== 'none',
        auditVisible: Boolean(paneAudit) && getComputedStyle(paneAudit).display !== 'none',
        hasFeatures: Boolean(section.querySelector('.ai-features')),
        hasTranslationLink: Array.from(section.querySelectorAll('#settings-section-ai .ai-settings button')).some(el => el.textContent.includes('翻译')),
      };
    })()`);
    assert.ok(initial, '应找到 AI 分类分区');
    assert.deepEqual(initial.tabs.map(tab => tab.text), ['模型', '智能体', '技能', '隐私与权限', '审计日志'], 'AI 分类应有五个分组页签');
    assert.deepEqual(initial.tabs.map(tab => tab.id), ['model', 'agent', 'skills', 'security', 'audit']);
    assert.equal(initial.tabs[0].active, true, '默认激活「模型」页签');
    assert.equal(initial.tabs[0].selected, true);
    assert.equal(initial.modelVisible, true, '「模型」页签应展示模型提供商配置');
    assert.equal(initial.agentVisible, false, '未切换页签时智能体配置应隐藏');
    assert.equal(initial.skillsVisible, false, '未切换页签时技能管理应隐藏');
    assert.equal(initial.securityVisible, false, '未切换页签时权限中心应隐藏');
    assert.equal(initial.auditVisible, false, '未切换页签时审计日志应隐藏');
    assert.equal(initial.hasFeatures, false, 'AI 分类不应再有翻译设置卡片');
    assert.equal(initial.hasTranslationLink, false, 'AI 分类内不应再有翻译设置入口');

    // 「模型」页签只保留模型提供商配置（智能体、任务 Token 预算与性能与降级已拆到「智能体」页签）。
    const modelPane = await pageEval(`(() => {
      const pane = document.querySelector('#settings-section-ai #settings-ai-pane-model');
      return {
        hasProviders: Boolean(pane && pane.querySelector('.ai-providers')),
        hasBudget: Boolean(pane && pane.querySelector('.ai-budget')),
        hasPerf: Boolean(pane && pane.querySelector('.ai-performance')),
        hasAgentCard: Boolean(pane && pane.querySelector('.ai-agent')),
      };
    })()`);
    assert.equal(modelPane.hasProviders, true, '「模型」页签应展示模型提供商配置');
    assert.equal(modelPane.hasBudget, false, '「模型」页签不应包含任务 Token 预算');
    assert.equal(modelPane.hasPerf, false, '「模型」页签不应包含性能开关');
    assert.equal(modelPane.hasAgentCard, false, '「模型」页签不应包含智能体配置');

    // 模型页签以「每个提供商一行卡片 + switch 开关」列出主流提供商（10 个预设 + 自定义接口入口），且不展示翻译使用标记。
    const providerTiles = await pageEval(`(() => {
      const pane = document.querySelector('#settings-section-ai #settings-ai-pane-model');
      if (!pane) return null;
      const cards = Array.from(pane.querySelectorAll('.ai-provider-card'));
      return {
        count: cards.length,
        presets: cards.map(el => el.getAttribute('data-preset')),
        switches: cards.filter(el => el.querySelector('.ai-switch[role="switch"]')).length,
        list: Boolean(pane.querySelector('.ai-provider-list')),
        rows: new Set(cards.map(el => Math.round(el.getBoundingClientRect().top))).size,
        translationUsage: Array.from(pane.querySelectorAll('.ai-providers .ai-badge')).some(el => el.textContent.includes('翻译')),
        translationNotice: Boolean(pane.querySelector('.ai-warning')),
      };
    })()`);
    assert.ok(providerTiles, '应找到模型提供商列表区域');
    assert.equal(providerTiles.list, true, '模型提供商应以一行一张卡片的列表展示');
    assert.ok(providerTiles.count >= 11, '应列出主流模型提供商与自定义接口入口，实际 ' + providerTiles.count);
    assert.equal(providerTiles.rows, providerTiles.count, '每个提供商应独占一行卡片');
    assert.ok(
      ['openai', 'deepseek', 'qwen', 'moonshot', 'zhipu', 'siliconflow', 'anthropic', 'gemini', 'grok', 'ollama', 'custom'].every(id => providerTiles.presets.includes(id)),
      '应包含全部主流模型提供商预设，实际 ' + providerTiles.presets.join(','),
    );
    assert.equal(providerTiles.switches, 10, '每个主流提供商卡片应带 switch 启动/关闭开关');
    assert.equal(providerTiles.translationUsage, false, '模型页签不应展示翻译使用标记');
    assert.equal(providerTiles.translationNotice, false, '模型页签不应展示翻译使用提示');

    // 切到「智能体」页签：展示智能体、任务 Token 预算与性能与降级，加载策略状态后展示默认值。
    await clickAiTab('agent');
    await waitFor('智能体页签加载完成', async () => (await pageEval(`(() => {
      const root = document.querySelector('#settings-section-ai #settings-ai-pane-agent .ai-agent-settings');
      if (!root) return false;
      const budgetInput = root.querySelector('.ai-budget input');
      return Boolean(budgetInput) && !budgetInput.disabled && Boolean(root.querySelector('.ai-agent'));
    })()`)) === true, 10000);
    const agentTab = await pageEval(`(() => {
      const section = document.querySelector('#settings-section-ai');
      const root = section.querySelector('#settings-ai-pane-agent .ai-agent-settings');
      const paneModel = section.querySelector('#settings-ai-pane-model');
      const paneAgent = section.querySelector('#settings-ai-pane-agent');
      const paneSecurity = section.querySelector('#settings-ai-pane-security');
      const paneAudit = section.querySelector('#settings-ai-pane-audit');
      const activeTab = section.querySelector('.settings-subtab.active');
      const budget = root ? root.querySelector('.ai-budget') : null;
      const perf = root ? root.querySelector('.ai-performance') : null;
      const budgetInput = budget ? budget.querySelector('input[type="number"]') : null;
      return {
        activeTab: activeTab ? activeTab.getAttribute('data-ai-tab') : '',
        modelVisible: Boolean(paneModel) && getComputedStyle(paneModel).display !== 'none',
        agentVisible: Boolean(paneAgent) && getComputedStyle(paneAgent).display !== 'none',
        securityVisible: Boolean(paneSecurity) && getComputedStyle(paneSecurity).display !== 'none',
        auditVisible: Boolean(paneAudit) && getComputedStyle(paneAudit).display !== 'none',
        headings: root ? Array.from(root.querySelectorAll('.settings-card h2')).map(el => el.textContent.trim()) : [],
        budgetValue: budgetInput ? budgetInput.value : '',
        budgetDisabled: budgetInput ? budgetInput.disabled : true,
        perfSwitches: perf ? Array.from(perf.querySelectorAll('input[type="checkbox"]')).map(el => el.checked) : [],
        degradeInputs: perf ? Array.from(perf.querySelectorAll('input[type="number"]')).map(el => el.value) : [],
        openPerfLink: perf ? Array.from(perf.querySelectorAll('button')).some(el => el.textContent.includes('性能')) : false,
      };
    })()`);
    assert.equal(agentTab.activeTab, 'agent');
    assert.equal(agentTab.modelVisible, false, '切到智能体页签时模型配置应隐藏');
    assert.equal(agentTab.agentVisible, true, '智能体页签应显示');
    assert.equal(agentTab.securityVisible, false, '切到智能体页签时权限中心应隐藏');
    assert.equal(agentTab.auditVisible, false, '切到智能体页签时审计日志应隐藏');
    assert.deepEqual(agentTab.headings, ['智能体', '任务 Token 预算', '性能与降级'], '智能体页签应包含智能体、任务 Token 预算与性能与降级三张卡片');
    assert.ok(Number(agentTab.budgetValue) > 0, '任务 Token 预算输入框应加载策略当前值，实际 ' + agentTab.budgetValue);
    assert.equal(agentTab.budgetDisabled, false, '策略加载完成后预算输入框应可编辑');
    assert.deepEqual(agentTab.perfSwitches, [false, false], '性能开关默认均关闭');
    assert.equal(agentTab.degradeInputs.length, 2, '应展示降级延迟与连续采样两个阈值输入框');
    assert.equal(agentTab.openPerfLink, true, '性能与降级卡片应保留“打开性能设置”入口');

    // 切换到「隐私与权限」页签：显示权限中心，隐藏模型配置与智能体配置。
    await clickAiTab('security');
    await waitSecurityReady();
    assert.ok((await pageEval(`(() => { const el = document.querySelector('${SECTION}'); return Boolean(el) && getComputedStyle(el).display !== 'none'; })()`)) === true, '权限分区应可见');
    const switched = await pageEval(`(() => {
      const section = document.querySelector('#settings-section-ai');
      const paneModel = section.querySelector('#settings-ai-pane-model');
      const paneAgent = section.querySelector('#settings-ai-pane-agent');
      const paneSecurity = section.querySelector('#settings-ai-pane-security');
      const paneAudit = section.querySelector('#settings-ai-pane-audit');
      const activeTab = section.querySelector('.settings-subtab.active');
      return {
        activeTab: activeTab ? activeTab.getAttribute('data-ai-tab') : '',
        modelVisible: Boolean(paneModel) && getComputedStyle(paneModel).display !== 'none',
        agentVisible: Boolean(paneAgent) && getComputedStyle(paneAgent).display !== 'none',
        securityVisible: Boolean(paneSecurity) && getComputedStyle(paneSecurity).display !== 'none',
        auditVisible: Boolean(paneAudit) && getComputedStyle(paneAudit).display !== 'none',
      };
    })()`);
    assert.equal(switched.activeTab, 'security');
    assert.equal(switched.modelVisible, false, '切到隐私与权限页签时模型配置应隐藏');
    assert.equal(switched.agentVisible, false, '切到隐私与权限页签时智能体配置应隐藏');
    assert.equal(switched.securityVisible, true, '隐私与权限页签应显示权限中心');
    assert.equal(switched.auditVisible, false, '切到隐私与权限页签时审计日志应隐藏');

    const headings = await pageEval(`Array.from(document.querySelectorAll('${SECTION} .settings-card h2')).map(el => el.textContent.trim())`);
    assert.deepEqual(headings, ['策略模式', '运行模式', '敏感数据类别', '站点规则'], '任务 Token 预算与性能开关已迁到智能体页签；“恢复默认”卡片已移除，改由设置页右上角图标按钮提供');

    // 切到「审计日志」页签：显示独立审计日志（从真实审计日志加载条目并显示「共 N 条」），隐藏权限中心。
    await clickAiTab('audit');
    await waitFor('审计日志加载完成', async () => (await pageEval(`document.querySelectorAll('#settings-section-ai .agent-audit .as-audit-row').length`)) >= 1, 10000);
    const auditTab = await pageEval(`(() => {
      const section = document.querySelector('#settings-section-ai');
      const root = section.querySelector('.agent-audit');
      const paneModel = section.querySelector('#settings-ai-pane-model');
      const paneAgent = section.querySelector('#settings-ai-pane-agent');
      const paneSecurity = section.querySelector('#settings-ai-pane-security');
      const paneAudit = section.querySelector('#settings-ai-pane-audit');
      const activeTab = section.querySelector('.settings-subtab.active');
      return {
        activeTab: activeTab ? activeTab.getAttribute('data-ai-tab') : '',
        modelVisible: Boolean(paneModel) && getComputedStyle(paneModel).display !== 'none',
        agentVisible: Boolean(paneAgent) && getComputedStyle(paneAgent).display !== 'none',
        securityVisible: Boolean(paneSecurity) && getComputedStyle(paneSecurity).display !== 'none',
        auditVisible: Boolean(paneAudit) && getComputedStyle(paneAudit).display !== 'none',
        headings: root ? Array.from(root.querySelectorAll('.settings-card h2')).map(el => el.textContent.trim()) : [],
        rows: root ? root.querySelectorAll('.as-audit-row').length : 0,
        summary: root && root.querySelector('.as-audit-summary') ? root.querySelector('.as-audit-summary').textContent : '',
      };
    })()`);
    assert.equal(auditTab.activeTab, 'audit');
    assert.equal(auditTab.modelVisible, false, '切到审计页签时模型配置应隐藏');
    assert.equal(auditTab.agentVisible, false, '切到审计页签时智能体配置应隐藏');
    assert.equal(auditTab.securityVisible, false, '切到审计页签时权限中心应隐藏');
    assert.equal(auditTab.auditVisible, true, '审计页签应显示审计日志');
    assert.deepEqual(auditTab.headings, ['审计日志']);
    assert.ok(auditTab.rows >= 1, '审计页签应能从真实审计日志加载到条目，实际 ' + auditTab.rows);
    assert.match(auditTab.summary, /共 \d+ 条/, '应显示审计总条数');

    // 切回「隐私与权限」页签，后续用例继续操作权限中心。
    await clickAiTab('security');
    await waitSecurityReady();
    assert.ok((await pageEval(`(() => { const el = document.querySelector('${SECTION}'); return Boolean(el) && getComputedStyle(el).display !== 'none'; })()`)) === true, '切回隐私与权限页签后权限分区应可见');

    // 初始（策略文件预置为 standard）：两个模式选项，当前激活“标准模式”。
    const modes = await readModes();
    assert.deepEqual(modes.map(item => item.title), ['严格模式', '标准模式']);
    assert.equal(modes.find(item => item.active).title, '标准模式');
    assert.equal(modes.find(item => item.checked).title, '标准模式');

    // A8 运行模式分组（只读/标准/代理），默认激活标准模式；与策略模式分组互不干扰。
    const runtimeModes = await readRuntimeModes();
    assert.deepEqual(runtimeModes.map(item => item.title), ['只读模式', '标准模式', '代理模式']);
    assert.equal(runtimeModes.find(item => item.active).title, '标准模式');
    assert.equal(runtimeModes.find(item => item.checked).title, '标准模式');

    // 类别开关覆盖契约里的全部 L2 类别；初始全部允许。
    const categorySwitches = await pageEval(`document.querySelectorAll('${SECTION} section[aria-label="敏感数据类别"] .settings-switch input[type="checkbox"]').length`);
    assert.equal(categorySwitches, 10, '敏感数据类别开关应覆盖契约全部 10 个 L2 类别，实际 ' + categorySwitches);
    const formSwitch = await readCategorySwitch('表单值');
    assert.ok(formSwitch, '应展示“表单值”类别开关');
    assert.equal(formSwitch.checked, true, '默认允许外发表单值');

    // 站点规则为空（初始提示文案）。
    const siteRulesEmpty = await pageEval(`(() => { const root = document.querySelector('${SECTION}'); return root.textContent.includes('站点规则') && !root.querySelector('.as-rule-row'); })()`);
    assert.equal(siteRulesEmpty, true, '初始不应存在站点规则');
    // 审计日志已拆为独立页签：权限页签内不应再出现审计列表/摘要区域。
    const auditInSecurity = await pageEval(`(() => { const root = document.querySelector('${SECTION}'); return Boolean(root.querySelector('.as-audit-row, .as-audit-summary')); })()`);
    assert.equal(auditInSecurity, false, '权限中心页签内不应再包含审计日志');
  });

  await test('模型提供商：已配置的始终置顶（按持久化顺序），已配置与未配置卡片均可拖动排序，分别调用 reorder-providers / reorder-presets 并持久化新顺序', async () => {
    // 注入 3 个已配置提供商（含一个自定义接口），随后切回「模型」页签触发重新读取。
    const configured = [
      { id: 'p-deepseek', preset: 'deepseek', name: 'DeepSeek', protocol: 'openai', endpoint: 'https://api.deepseek.com/v1/chat/completions', key: 'sk-test', models: ['deepseek-chat'], enabled: true },
      { id: 'p-openai', preset: 'openai', name: 'OpenAI', protocol: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', key: 'sk-test', models: ['gpt-4o'], enabled: false },
      { id: 'p-custom', preset: 'custom', name: '内网网关', protocol: 'openai', endpoint: 'https://ai.internal/v1/chat/completions', key: '', models: ['gw-model'], enabled: true },
    ];
    aiStub.providers = configured.map(item => ({ ...item }));
    aiStub.presetOrder = null;
    aiStub.reorderCalls.length = 0;
    aiStub.reorderPresetCalls.length = 0;
    await clickAiTab('model');
    await waitFor('已配置提供商置顶渲染', async () => (await pageEval(`document.querySelectorAll('#settings-section-ai #settings-ai-pane-model .ai-provider-card[data-provider]:not([data-provider=""])').length`)) === 3, 10000);
    await sleep(120);

    const layout = await pageEval(`(() => {
      const pane = document.querySelector('#settings-section-ai #settings-ai-pane-model');
      const cards = Array.from(pane.querySelectorAll('.ai-provider-card'));
      return {
        presets: cards.map(el => el.getAttribute('data-preset')),
        providers: cards.map(el => el.getAttribute('data-provider')),
        handles: cards.map(el => Boolean(el.querySelector('.ai-drag-handle'))),
        spacers: cards.map(el => Boolean(el.querySelector('.ai-drag-spacer'))),
        firstHandleLabel: cards[0] && cards[0].querySelector('.ai-drag-handle') ? cards[0].querySelector('.ai-drag-handle').getAttribute('aria-label') : '',
        switchCount: cards.filter(el => el.querySelector('.ai-switch[role="switch"]')).length,
        configuredSwitchStates: cards.slice(0, 3).map(el => {
          const sw = el.querySelector('.ai-switch[role="switch"]');
          return sw ? sw.getAttribute('aria-checked') : '';
        }),
      };
    })()`);
    assert.deepEqual(layout.providers.slice(0, 3), ['p-deepseek', 'p-openai', 'p-custom'], '已配置提供商应按持久化顺序置顶');
    assert.deepEqual(layout.presets.slice(0, 3), ['deepseek', 'openai', 'custom'], '已配置提供商的预设顺序应与持久化顺序一致');
    assert.deepEqual(
      layout.presets.slice(3),
      ['qwen', 'moonshot', 'zhipu', 'siliconflow', 'anthropic', 'gemini', 'grok', 'ollama', 'custom'],
      '未配置预设按默认顺序排在已配置之后，自定义入口固定最后',
    );
    assert.deepEqual(layout.handles.slice(0, 3), [true, true, true], '已配置卡片应带拖动手柄');
    assert.deepEqual(layout.handles.slice(3, 11), [true, true, true, true, true, true, true, true], '未配置预设卡片也应带拖动手柄');
    assert.equal(layout.handles[11], false, '自定义入口不应有拖动手柄');
    assert.deepEqual(layout.spacers.slice(0, 11), [false, false, false, false, false, false, false, false, false, false, false], '可拖动卡片不应有占位符');
    assert.equal(layout.spacers[11], true, '自定义入口应保留占位符对齐');
    assert.match(layout.firstHandleLabel, /拖动排序 DeepSeek/, '拖动手柄应有无障碍标签，实际 ' + layout.firstHandleLabel);
    assert.equal(layout.switchCount, 11, '除自定义入口外每个卡片均带 switch（3 个已配置 + 8 个未配置预设）');
    assert.deepEqual(layout.configuredSwitchStates, ['true', 'false', 'true'], '已配置卡片的 switch 应反映启停状态');

    // 模拟拖动：把第一个已配置提供商（p-deepseek）拖到第三个（p-custom）之后。
    const drag = await pageEval(`(() => {
      const pane = document.querySelector('#settings-section-ai #settings-ai-pane-model');
      const cards = Array.from(pane.querySelectorAll('.ai-provider-card[data-provider]:not([data-provider=""])'));
      const sourceCard = cards[0];
      const targetCard = cards[2];
      const handle = sourceCard.querySelector('.ai-drag-handle');
      if (!handle || !targetCard) return { ok: false };
      const dt = new DataTransfer();
      handle.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const rect = targetCard.getBoundingClientRect();
      const clientY = rect.top + rect.height - 2;
      targetCard.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientY }));
      const drop = targetCard.dataset.drop || '';
      targetCard.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientY }));
      handle.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return { ok: true, drop, dragging: sourceCard.classList.contains('is-dragging') };
    })()`);
    assert.equal(drag.ok, true, '应找到拖动源与目标卡片');
    assert.equal(drag.drop, 'after', '拖到目标卡片下半区应显示 after 插入指示');

    await waitFor('拖动排序请求已发送', async () => aiStub.reorderCalls.length === 1, 5000);
    assert.deepEqual(aiStub.reorderCalls[0], ['p-openai', 'p-custom', 'p-deepseek'], '应按拖动结果提交完整的新顺序');
    assert.deepEqual(aiStub.providers.map(item => item.id), ['p-openai', 'p-custom', 'p-deepseek'], '新顺序应持久化到设置');
    await waitFor('拖动后 DOM 顺序更新', async () => (await pageEval(`Array.from(document.querySelectorAll('#settings-section-ai #settings-ai-pane-model .ai-provider-card[data-provider]:not([data-provider=""])')).map(el => el.getAttribute('data-provider')).join(',')`)) === 'p-openai,p-custom,p-deepseek', 5000);
    const afterDrag = await pageEval(`(() => {
      const cards = Array.from(document.querySelectorAll('#settings-section-ai #settings-ai-pane-model .ai-provider-card'));
      return {
        providers: cards.map(el => el.getAttribute('data-provider')),
        dropMarks: cards.filter(el => el.hasAttribute('data-drop')).length,
        dragging: cards.filter(el => el.classList.contains('is-dragging')).length,
      };
    })()`);
    assert.equal(afterDrag.dropMarks, 0, '放置完成后应清除插入指示');
    assert.equal(afterDrag.dragging, 0, '拖动结束后应清除拖动中状态');

    // 未配置预设拖动：把第一个未配置预设（qwen）拖到第三个未配置预设（zhipu）之后。
    const presetDrag = await pageEval(`(() => {
      const pane = document.querySelector('#settings-section-ai #settings-ai-pane-model');
      const cards = Array.from(pane.querySelectorAll('.ai-provider-card[data-key^="preset:"]:not(.is-add)'));
      const sourceCard = cards[0];
      const targetCard = cards[2];
      const handle = sourceCard ? sourceCard.querySelector('.ai-drag-handle') : null;
      if (!handle || !targetCard) return { ok: false };
      const dt = new DataTransfer();
      handle.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const rect = targetCard.getBoundingClientRect();
      const clientY = rect.top + rect.height - 2;
      targetCard.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientY }));
      const drop = targetCard.dataset.drop || '';
      targetCard.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientY }));
      handle.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return { ok: true, source: sourceCard.getAttribute('data-preset'), target: targetCard.getAttribute('data-preset'), drop };
    })()`);
    assert.equal(presetDrag.ok, true, '应找到未配置预设的拖动源与目标卡片');
    assert.equal(presetDrag.source, 'qwen');
    assert.equal(presetDrag.target, 'zhipu');
    assert.equal(presetDrag.drop, 'after', '拖到未配置卡片下半区应显示 after 插入指示');

    const expectedPresetOrder = ['openai', 'deepseek', 'moonshot', 'zhipu', 'qwen', 'siliconflow', 'anthropic', 'gemini', 'grok', 'ollama'];
    await waitFor('预设排序请求已发送', async () => aiStub.reorderPresetCalls.length === 1, 5000);
    assert.deepEqual(aiStub.reorderPresetCalls[0], expectedPresetOrder, '应提交完整预设顺序，并保持已配置预设的位置不变');
    assert.deepEqual(aiStub.presetOrder, expectedPresetOrder, '预设新顺序应持久化到设置');
    await waitFor('预设拖动后 DOM 顺序更新', async () => (await pageEval(`Array.from(document.querySelectorAll('#settings-section-ai #settings-ai-pane-model .ai-provider-card[data-key^="preset:"]:not(.is-add)')).map(el => el.getAttribute('data-preset')).join(',')`)) === 'moonshot,zhipu,qwen,siliconflow,anthropic,gemini,grok,ollama', 5000);
    const afterPresetDrag = await pageEval(`(() => {
      const pane = document.querySelector('#settings-section-ai #settings-ai-pane-model');
      const cards = Array.from(pane.querySelectorAll('.ai-provider-card'));
      return {
        providers: cards.filter(el => el.getAttribute('data-provider')).map(el => el.getAttribute('data-provider')),
        presets: cards.filter(el => el.getAttribute('data-key').startsWith('preset:') && !el.classList.contains('is-add')).map(el => el.getAttribute('data-preset')),
        lastKey: cards.length ? cards[cards.length - 1].getAttribute('data-key') : '',
        dropMarks: cards.filter(el => el.hasAttribute('data-drop')).length,
      };
    })()`);
    assert.deepEqual(afterPresetDrag.providers, ['p-openai', 'p-custom', 'p-deepseek'], '预设排序后已配置提供商仍应置顶且顺序不变');
    assert.deepEqual(afterPresetDrag.presets, ['moonshot', 'zhipu', 'qwen', 'siliconflow', 'anthropic', 'gemini', 'grok', 'ollama'], '未配置预设应按新顺序展示');
    assert.equal(afterPresetDrag.lastKey, 'preset:custom', '自定义入口仍固定最后');
    assert.equal(afterPresetDrag.dropMarks, 0, '预设放置完成后应清除插入指示');

    // 跨组拖动应被忽略：未配置预设拖到已配置卡片上不触发任何重排请求。
    const crossGroup = await pageEval(`(() => {
      const pane = document.querySelector('#settings-section-ai #settings-ai-pane-model');
      const sourceCard = pane.querySelector('.ai-provider-card[data-key^="preset:"]:not(.is-add)');
      const targetCard = pane.querySelector('.ai-provider-card[data-provider]:not([data-provider=""])');
      const handle = sourceCard ? sourceCard.querySelector('.ai-drag-handle') : null;
      if (!handle || !targetCard) return { ok: false };
      const dt = new DataTransfer();
      handle.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const rect = targetCard.getBoundingClientRect();
      const clientY = rect.top + rect.height - 2;
      targetCard.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientY }));
      const drop = targetCard.dataset.drop || '';
      targetCard.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientY }));
      handle.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return { ok: true, drop };
    })()`);
    assert.equal(crossGroup.ok, true, '应找到跨组拖动源与目标卡片');
    assert.equal(crossGroup.drop, '', '跨组拖动不应出现插入指示');
    await sleep(100);
    assert.equal(aiStub.reorderCalls.length, 1, '跨组拖动不应触发 reorder-providers');
    assert.equal(aiStub.reorderPresetCalls.length, 1, '跨组拖动不应触发 reorder-presets');

    // 还原桩状态并切回「隐私与权限」页签，避免影响后续用例。
    aiStub.providers = [];
    aiStub.presetOrder = null;
    aiStub.reorderCalls.length = 0;
    aiStub.reorderPresetCalls.length = 0;
    await clickAiTab('security');
    await waitSecurityReady();
  });

  await test('权限中心：切换“严格模式”立即生效并落盘，严格模式下 R1 本地操作（set_theme）也需确认且仅“拒绝/允许本次”', async () => {
    assert.equal(agent.snapshot().policy.mode, 'standard', '进入本用例前应为标准模式');
    await clickMode('严格模式');
    await waitFor('策略文件切换为 strict', () => {
      const policy = readPolicy();
      return Boolean(policy) && policy.mode === 'strict';
    }, 4000);
    await waitSavedStatus();

    assert.equal(agent.snapshot().policy.mode, 'strict', '运行实例应即时切换为严格模式');
    const modeCall = agentCalls.filter(item => item.action === 'set-policy-mode').pop();
    assert.ok(modeCall, '应通过 agent:manage 调用 set-policy-mode');
    assert.deepEqual(modeCall.value, { mode: 'strict' });
    const modes = await readModes();
    assert.equal(modes.find(item => item.active).title, '严格模式');
    assert.equal(modes.find(item => item.active).checked, true);
    assert.deepEqual(modes.map(item => item.checked), [true, false]);

    // 设置生效验证：严格模式下 R1（set_theme）默认升级为逐次确认，侧栏确认条只有“拒绝/允许本次”。
    await resetConversation();
    const controlsBefore = fakeBrowser.log.controls.length;
    service.script(
      { content: '', toolCalls: [toolCall('set_theme', { mode: 'dark' })] },
      { content: '已取消主题切换。' },
    );
    await sendFromMain('设置 主题');
    await waitFor('严格模式下出现 R1 确认条', async () => (await pageEval("Boolean(document.querySelector('#agent-sidebar .agent-confirm'))")) === true, 6000);

    const confirm = await readConfirm();
    const pending = agent.snapshot().confirm;
    assert.equal(pending.kind, 'action');
    assert.equal(pending.tool, 'set_theme');
    assert.equal(pending.risk, 'R1');
    assert.equal(pending.alwaysConfirm, false);
    assert.equal(pending.persistable, false, '严格模式确认不提供持久授权');
    assert.deepEqual(pending.scopes, ['once'], '严格模式仅逐次确认');
    assert.equal(confirm.badgeLevel, 'R1');
    assert.equal(confirm.badge, '本地');
    assert.equal(confirm.title, '设置主题');
    assert.equal(confirm.args, '{"mode":"dark"}');
    assert.deepEqual(confirm.buttons.map(item => item.title), ['拒绝', '允许本次'], '严格模式不显示会话/站点授权按钮');

    await clickConfirm('#agent-sidebar .agent-confirm .agent-confirm-btn.is-deny');
    await waitAgentIdle();
    await waitConfirmGone();

    assert.equal(fakeBrowser.log.controls.slice(controlsBefore).filter(item => item.name === 'set_theme').length, 0, '拒绝后 set_theme 不应执行');
    assert.ok((await sidebarText()).includes('已取消主题切换。'), '侧栏应展示拒绝后的助手回复');
    const actionAudit = auditItems().filter(item => item.kind === 'action' && item.tool === 'set_theme')[0];
    assert.ok(actionAudit, '应记录 set_theme 动作审计');
    assert.equal(actionAudit.decision, 'deny');
    assert.equal(actionAudit.outcome, 'denied');
    assert.equal(actionAudit.reason, 'strict-mode', '审计应记录严格模式这一判定原因');
    assert.deepEqual(Object.keys(readPolicy().siteRules || {}), [], '严格模式拒绝不应写入站点规则');
  });

  await test('权限中心：关闭“表单值”类别开关后页面外发被拒，侧栏展示拒绝错误且仅发出 1 次请求', async () => {
    await toggleCategorySwitch('表单值', false);
    await waitFor('策略文件关闭 formValues 开关', () => {
      const policy = readPolicy();
      return Boolean(policy) && policy.switches.formValues === false;
    }, 4000);
    await waitSavedStatus();
    const switchCall = agentCalls.filter(item => item.action === 'policy-set-switches').pop();
    assert.ok(switchCall, '应通过 agent:manage 调用 policy-set-switches');
    assert.deepEqual(switchCall.value, { switches: { formValues: false } });
    const formSwitch = await readCategorySwitch('表单值');
    assert.equal(formSwitch.checked, false, '开关 UI 应同步为关闭');
    assert.equal(formSwitch.disabled, false, '保存完成后开关应恢复可操作');

    // 设置生效验证：read_page 结果含普通表单值（L2 formValues）→ 类别被关闭 → 外发闸门直接拒绝，不弹确认。
    await resetConversation();
    const payloadsBefore = service.payloads.length;
    service.script(
      { content: '', toolCalls: [toolCall('read_page', {})] },
      { content: '不应到达的回复。' },
    );
    await sendFromMain('读取页面内容');
    await waitAgentIdle();

    assert.equal(agent.snapshot().error, EGRESS_DENY_MESSAGE, '应因外发被策略拒绝而终止');
    assert.equal(agent.snapshot().confirm, null, '类别关闭时不应弹出外发确认');
    assert.equal(service.payloads.length - payloadsBefore, 1, '被拒绝后不应再发出含页面数据的请求');
    // 第一次请求不含页面数据，仍不得泄漏任何机密。
    assertNoLeak(service.payloads[service.payloads.length - 1], L3_SECRETS, '被拒绝前的请求 payload');

    await waitFor('侧栏展示外发拒绝错误', async () => {
      const text = await pageEval(`(() => { const el = document.querySelector('#agent-sidebar .agent-error'); return el ? el.textContent.trim() : ''; })()`);
      return text === EGRESS_DENY_MESSAGE;
    }, 5000);
    assert.equal(await pageEval("document.querySelector('#agent-sidebar .agent-confirm') === null"), true, '侧栏不应出现确认条');
    assert.ok(!(await sidebarText()).includes('不应到达的回复。'), '模型不应再被调用返回第二次回复');

    const egressAudit = auditItems().filter(item => item.kind === 'egress')[0];
    assert.ok(egressAudit, '应记录外发审计');
    assert.equal(egressAudit.egressLevel, 'L2');
    assert.equal(egressAudit.decision, 'deny');
    assert.equal(egressAudit.outcome, 'blocked');
    assert.deepEqual(egressAudit.categories, ['formValues']);
    assertNoLeak(auditItems(), AUDIT_RAWS, '类别关闭场景审计');
  });

  await test('权限中心：恢复默认需二次确认（取消不生效；确认后回到默认标准模式/全类别允许/无站点规则，并写入系统审计）', async () => {
    // 先取消一次：弹窗关闭且策略保持不变。
    await clickResetButton();
    await waitFor('恢复默认确认弹窗出现', async () => (await readDialog()) !== null, 4000);
    const dialog = await readDialog();
    assert.equal(dialog.title, '恢复默认策略');
    assert.ok(dialog.message.includes('将清除全部自定义站点规则、类别开关、预算与性能开关'), '弹窗应说明影响范围：' + dialog.message);
    assert.deepEqual(dialog.buttons.map(item => item.aria), ['取消', '确认恢复']);
    assert.ok(dialog.buttons[0].cls.includes('is-cancel'));
    assert.ok(dialog.buttons[1].cls.includes('is-danger'));

    await pageEval(`document.querySelector('${SECTION} .confirm-dialog .confirm-btn.is-cancel').click()`);
    await waitDialogGone();
    assert.equal(readPolicy().switches.formValues, false, '取消后策略不应变化');
    assert.equal(agentCalls.filter(item => item.action === 'policy-reset').length, 0, '取消时不应调用 policy-reset');

    // 再确认：策略回到默认，界面同步。
    await clickResetButton();
    await waitFor('恢复默认确认弹窗再次出现', async () => (await readDialog()) !== null, 4000);
    await pageEval(`document.querySelector('${SECTION} .confirm-dialog .confirm-btn.is-danger').click()`);
    await waitDialogGone();

    const defaults = defaultPolicySettings();
    await waitFor('策略恢复为默认值', () => {
      const policy = readPolicy();
      return Boolean(policy) && policy.mode === 'standard' && policy.switches.formValues === true;
    }, 4000);
    await waitSavedStatus();

    const policy = readPolicy();
    assert.equal(policy.mode, 'standard');
    assert.deepEqual(policy.switches, defaults.switches, '全部敏感类别应恢复为默认允许');
    assert.deepEqual(policy.siteRules, {}, '站点规则应清空');
    assert.deepEqual(policy.budgets, defaults.budgets, '预算应恢复默认');
    assert.deepEqual(policy.performance, defaults.performance, '性能开关应恢复默认');
    const resetCall = agentCalls.filter(item => item.action === 'policy-reset').pop();
    assert.ok(resetCall, '应通过 agent:manage 调用 policy-reset');

    // 真实运行实例同步生效。
    assert.equal(agent.snapshot().policy.mode, 'standard');
    const modes = await readModes();
    assert.equal(modes.find(item => item.active).title, '标准模式');
    const formSwitch = await readCategorySwitch('表单值');
    assert.equal(formSwitch.checked, true, '“表单值”开关应恢复为开启');
    await waitFor('“表单值”开关 UI 恢复为开启', async () => (await readCategorySwitch('表单值')).checked === true, 3000);

    // 系统审计：策略变更（类别开关 + 恢复默认）均记录 kind=system / tool=policy。
    const systemAudits = auditItems().filter(item => item.kind === 'system' && item.tool === 'policy');
    assert.ok(systemAudits.some(item => item.reason === 'policy-set-switches'), '应记录类别开关变更的系统审计');
    assert.ok(systemAudits.some(item => item.reason === 'policy-reset'), '应记录恢复默认的系统审计');
    assertNoLeak(auditItems(), AUDIT_RAWS, '权限中心场景审计');
  });

  await test('petrel://ai：与设置“AI”分类一致的五页签（模型 / 智能体 / 技能 / 隐私与权限 / 审计日志），模型只含模型提供商、智能体含智能体/任务 Token 预算/性能与降级，无翻译设置卡片，且与设置页同时挂载时元素 ID 不冲突', async () => {
    // 切换到 petrel://ai 页面（App.vue 中已打开过的设置面板仍保留在 DOM 中，仅隐藏）。
    pushBrowserState({ panel: 'ai' });
    await waitFor('petrel://ai 面板挂载并显示', async () => (await pageEval(`(() => {
      const panel = document.querySelector('#ai-panel');
      return Boolean(panel) && !panel.hidden && Boolean(panel.querySelector('.ai-settings-tabs'));
    })()`)) === true, 10000);
    await waitFor('petrel://ai 模型配置渲染', async () => (await pageEval(`Boolean(document.querySelector('#ai-panel .ai-settings .ai-providers'))`)) === true, 10000);

    const initial = await pageEval(`(() => {
      const panel = document.querySelector('#ai-panel');
      const paneModel = panel.querySelector('#ai-pane-model');
      const paneAgent = panel.querySelector('#ai-pane-agent');
      const paneSkills = panel.querySelector('#ai-pane-skills');
      const paneSecurity = panel.querySelector('#ai-pane-security');
      const paneAudit = panel.querySelector('#ai-pane-audit');
      return {
        tabs: Array.from(panel.querySelectorAll('.settings-subtab')).map(el => ({ id: el.getAttribute('data-ai-tab'), text: el.textContent.trim(), active: el.classList.contains('active'), selected: el.getAttribute('aria-selected') === 'true' })),
        modelVisible: Boolean(paneModel) && getComputedStyle(paneModel).display !== 'none',
        agentVisible: Boolean(paneAgent) && getComputedStyle(paneAgent).display !== 'none',
        skillsVisible: Boolean(paneSkills) && getComputedStyle(paneSkills).display !== 'none',
        securityVisible: Boolean(paneSecurity) && getComputedStyle(paneSecurity).display !== 'none',
        auditVisible: Boolean(paneAudit) && getComputedStyle(paneAudit).display !== 'none',
        hasFeatures: Boolean(panel.querySelector('.ai-features')),
        hasTranslationLink: Array.from(panel.querySelectorAll('.ai-settings button')).some(el => el.textContent.includes('翻译')),
        modelHasBudget: Boolean(panel.querySelector('#ai-pane-model .ai-budget')),
        modelHasPerf: Boolean(panel.querySelector('#ai-pane-model .ai-performance')),
        modelHasAgentCard: Boolean(panel.querySelector('#ai-pane-model .ai-agent')),
        agentCardInAgentPane: Boolean(panel.querySelector('#ai-pane-agent .ai-agent')),
      };
    })()`);
    assert.deepEqual(initial.tabs.map(tab => tab.text), ['模型', '智能体', '技能', '隐私与权限', '审计日志'], 'petrel://ai 应有与设置一致的五分组页签');
    assert.deepEqual(initial.tabs.map(tab => tab.id), ['model', 'agent', 'skills', 'security', 'audit']);
    assert.equal(initial.tabs[0].active, true, 'petrel://ai 默认激活「模型」页签');
    assert.equal(initial.tabs[0].selected, true);
    assert.equal(initial.modelVisible, true, '「模型」页签应展示模型配置');
    assert.equal(initial.agentVisible, false, '未切换页签时智能体配置应隐藏');
    assert.equal(initial.skillsVisible, false, '未切换页签时技能管理应隐藏');
    assert.equal(initial.securityVisible, false, '未切换页签时权限中心应隐藏');
    assert.equal(initial.auditVisible, false, '未切换页签时审计日志应隐藏');
    assert.equal(initial.hasFeatures, false, 'petrel://ai 不应再有翻译设置卡片');
    assert.equal(initial.hasTranslationLink, false, 'petrel://ai 不应再有翻译设置入口');
    assert.equal(initial.modelHasBudget, false, 'petrel://ai 的「模型」页签不应包含任务 Token 预算');
    assert.equal(initial.modelHasPerf, false, 'petrel://ai 的「模型」页签不应包含性能开关');
    assert.equal(initial.modelHasAgentCard, false, 'petrel://ai 的「模型」页签不应包含智能体配置');
    assert.equal(initial.agentCardInAgentPane, true, 'petrel://ai 的「智能体」页签应保留智能体配置');

    // 切到「智能体」页签：显示智能体 + 任务 Token 预算 + 性能与降级，并加载策略值。
    const clickedAgent = await pageEval(`(() => {
      const btn = document.querySelector('#ai-panel .settings-subtab[data-ai-tab="agent"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert.equal(clickedAgent, true, '应能点击 petrel://ai 的「智能体」页签');
    await waitFor('petrel://ai 智能体页签加载完成', async () => (await pageEval(`(() => {
      const root = document.querySelector('#ai-panel #ai-pane-agent .ai-agent-settings');
      if (!root) return false;
      const budgetInput = root.querySelector('.ai-budget input');
      return Boolean(budgetInput) && !budgetInput.disabled && Boolean(root.querySelector('.ai-agent'));
    })()`)) === true, 10000);
    const agentTab = await pageEval(`(() => {
      const panel = document.querySelector('#ai-panel');
      const root = panel.querySelector('#ai-pane-agent .ai-agent-settings');
      const paneModel = panel.querySelector('#ai-pane-model');
      const paneAgent = panel.querySelector('#ai-pane-agent');
      const paneSecurity = panel.querySelector('#ai-pane-security');
      const paneAudit = panel.querySelector('#ai-pane-audit');
      const activeTab = panel.querySelector('.settings-subtab.active');
      return {
        activeTab: activeTab ? activeTab.getAttribute('data-ai-tab') : '',
        modelVisible: Boolean(paneModel) && getComputedStyle(paneModel).display !== 'none',
        agentVisible: Boolean(paneAgent) && getComputedStyle(paneAgent).display !== 'none',
        securityVisible: Boolean(paneSecurity) && getComputedStyle(paneSecurity).display !== 'none',
        auditVisible: Boolean(paneAudit) && getComputedStyle(paneAudit).display !== 'none',
        headings: root ? Array.from(root.querySelectorAll('.settings-card h2')).map(el => el.textContent.trim()) : [],
      };
    })()`);
    assert.equal(agentTab.activeTab, 'agent');
    assert.equal(agentTab.modelVisible, false, '切到智能体页签时模型配置应隐藏');
    assert.equal(agentTab.agentVisible, true, '智能体页签应显示');
    assert.equal(agentTab.securityVisible, false, '切到智能体页签时权限中心应隐藏');
    assert.equal(agentTab.auditVisible, false, '切到智能体页签时审计日志应隐藏');
    assert.deepEqual(agentTab.headings, ['智能体', '任务 Token 预算', '性能与降级'], 'petrel://ai 的智能体页签应包含智能体、任务 Token 预算与性能与降级三张卡片');

    // 切到「隐私与权限」页签：显示权限中心并隐藏模型与智能体配置。
    const clicked = await pageEval(`(() => {
      const btn = document.querySelector('#ai-panel .settings-subtab[data-ai-tab="security"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert.equal(clicked, true, '应能点击 petrel://ai 的「隐私与权限」页签');
    await waitFor('petrel://ai 权限页签加载完成', async () => (await pageEval(`(() => {
      const root = document.querySelector('#ai-panel .agent-security');
      if (!root) return false;
      if (root.querySelector('.as-retry')) return false;
      return root.querySelectorAll('.as-mode-option').length >= 2;
    })()`)) === true, 10000);
    const security = await pageEval(`(() => {
      const panel = document.querySelector('#ai-panel');
      const root = panel.querySelector('.agent-security');
      const paneModel = panel.querySelector('#ai-pane-model');
      const paneAgent = panel.querySelector('#ai-pane-agent');
      const paneSecurity = panel.querySelector('#ai-pane-security');
      const paneAudit = panel.querySelector('#ai-pane-audit');
      const activeTab = panel.querySelector('.settings-subtab.active');
      return {
        headings: Array.from(root.querySelectorAll('.settings-card h2')).map(el => el.textContent.trim()),
        modelVisible: Boolean(paneModel) && getComputedStyle(paneModel).display !== 'none',
        agentVisible: Boolean(paneAgent) && getComputedStyle(paneAgent).display !== 'none',
        securityVisible: Boolean(paneSecurity) && getComputedStyle(paneSecurity).display !== 'none',
        auditVisible: Boolean(paneAudit) && getComputedStyle(paneAudit).display !== 'none',
        activeTab: activeTab ? activeTab.getAttribute('data-ai-tab') : '',
      };
    })()`);
    assert.deepEqual(security.headings, ['策略模式', '运行模式', '敏感数据类别', '站点规则']);
    assert.equal(security.activeTab, 'security');
    assert.equal(security.modelVisible, false, '切到隐私与权限页签时模型配置应隐藏');
    assert.equal(security.agentVisible, false, '切到隐私与权限页签时智能体配置应隐藏');
    assert.equal(security.securityVisible, true, '隐私与权限页签应显示权限中心');
    assert.equal(security.auditVisible, false, '切到隐私与权限页签时审计日志应隐藏');

    // 切到「审计日志」页签：显示审计日志（加载真实条目并显示「共 N 条」），隐藏权限中心。
    const clickedAudit = await pageEval(`(() => {
      const btn = document.querySelector('#ai-panel .settings-subtab[data-ai-tab="audit"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert.equal(clickedAudit, true, '应能点击 petrel://ai 的「审计日志」页签');
    await waitFor('petrel://ai 审计日志加载完成', async () => (await pageEval(`document.querySelectorAll('#ai-panel .agent-audit .as-audit-row').length`)) >= 1, 10000);
    const auditTab = await pageEval(`(() => {
      const panel = document.querySelector('#ai-panel');
      const root = panel.querySelector('.agent-audit');
      const paneModel = panel.querySelector('#ai-pane-model');
      const paneAgent = panel.querySelector('#ai-pane-agent');
      const paneSecurity = panel.querySelector('#ai-pane-security');
      const paneAudit = panel.querySelector('#ai-pane-audit');
      const activeTab = panel.querySelector('.settings-subtab.active');
      return {
        activeTab: activeTab ? activeTab.getAttribute('data-ai-tab') : '',
        modelVisible: Boolean(paneModel) && getComputedStyle(paneModel).display !== 'none',
        agentVisible: Boolean(paneAgent) && getComputedStyle(paneAgent).display !== 'none',
        securityVisible: Boolean(paneSecurity) && getComputedStyle(paneSecurity).display !== 'none',
        auditVisible: Boolean(paneAudit) && getComputedStyle(paneAudit).display !== 'none',
        headings: root ? Array.from(root.querySelectorAll('.settings-card h2')).map(el => el.textContent.trim()) : [],
        rows: root ? root.querySelectorAll('.as-audit-row').length : 0,
        summary: root && root.querySelector('.as-audit-summary') ? root.querySelector('.as-audit-summary').textContent : '',
      };
    })()`);
    assert.equal(auditTab.activeTab, 'audit');
    assert.equal(auditTab.modelVisible, false, '切到审计页签时模型配置应隐藏');
    assert.equal(auditTab.agentVisible, false, '切到审计页签时智能体配置应隐藏');
    assert.equal(auditTab.securityVisible, false, '切到审计页签时权限中心应隐藏');
    assert.equal(auditTab.auditVisible, true, '审计页签应显示审计日志');
    assert.deepEqual(auditTab.headings, ['审计日志']);
    assert.ok(auditTab.rows >= 1, 'petrel://ai 审计页签应能加载到真实审计条目，实际 ' + auditTab.rows);
    assert.match(auditTab.summary, /共 \d+ 条/, 'petrel://ai 审计页签应显示审计总条数');

    // 设置面板与 petrel://ai 同时挂载时，智能体页签里的预算/降级阈值输入 ID 必须各自带前缀，避免 label/for 指向隐藏面板。
    const ids = await pageEval(`(() => {
      const all = Array.from(document.querySelectorAll('[id]')).map(el => el.id);
      const scopedIds = all.filter(id => id.includes('agent-security') || id.includes('agent-token-budget') || id.includes('agent-degrade'));
      const budgetInputs = Array.from(document.querySelectorAll('[id$="agent-token-budget"]')).map(el => el.id);
      const degradeIds = Array.from(document.querySelectorAll('[id*="agent-degrade"]')).map(el => el.id);
      const labelFor = (() => { const l = document.querySelector('#ai-panel label[for$="agent-token-budget"]'); return l ? l.getAttribute('for') : ''; })();
      return { duplicates: scopedIds.filter((id, i) => scopedIds.indexOf(id) !== i), budgetInputs, degradeIds, labelFor };
    })()`);
    assert.deepEqual(ids.duplicates, [], '页面内 agent-security / 预算 / 降级阈值相关元素 ID 不应重复');
    assert.deepEqual(ids.budgetInputs.slice().sort(), ['ai-agent-token-budget', 'settings-ai-agent-token-budget'], '两处预算输入框应使用各自前缀的 ID');
    assert.deepEqual(ids.degradeIds.slice().sort(), ['ai-agent-degrade-delay', 'ai-agent-degrade-samples', 'settings-ai-agent-degrade-delay', 'settings-ai-agent-degrade-samples'], '两处降级阈值输入框应使用各自前缀的 ID');
    assert.equal(ids.labelFor, 'ai-agent-token-budget', 'petrel://ai 预算输入框的 label 应指向带前缀的 ID');
  });

  await test('设置页：右上角「恢复默认」图标按钮位于关闭按钮左侧，按当前分类恢复默认（外观恢复跟随系统/首页书签栏），无默认项页面与审计页签禁用', async () => {
    pushBrowserState({ panel: 'settings' });
    await waitFor('设置面板可见', async () => (await pageEval(`(() => { const panel = document.querySelector('#settings-panel'); return Boolean(panel) && !panel.hidden; })()`)) === true, 10000);

    // 按钮位于关闭按钮左侧，且同一行右对齐。
    const heading = await pageEval(`(() => {
      const reset = document.querySelector('#settings-reset');
      const close = document.querySelector('#dismiss-settings');
      if (!reset || !close) return null;
      const resetRect = reset.getBoundingClientRect();
      const closeRect = close.getBoundingClientRect();
      return {
        nextIsClose: reset.nextElementSibling === close,
        leftOfClose: resetRect.right <= closeRect.left + 1 && Math.abs(resetRect.top - closeRect.top) <= 2,
        visible: resetRect.width > 0 && resetRect.height > 0,
        label: reset.getAttribute('aria-label'),
      };
    })()`);
    assert.ok(heading, '应找到恢复默认按钮与关闭按钮');
    assert.equal(heading.visible, true, '恢复默认按钮应可见');
    assert.equal(heading.nextIsClose, true, '恢复默认按钮应紧邻关闭按钮左侧');
    assert.equal(heading.leftOfClose, true, '恢复默认按钮应与关闭按钮同一行且位于其左侧');
    assert.equal(heading.label, '恢复默认');

    // 每个分类页面都有同一个右上角恢复默认按钮；默认浏览器页无默认项、禁用。
    const categories = await pageEval(`Array.from(document.querySelectorAll('.settings-nav-item')).map(el => el.getAttribute('data-category'))`);
    assert.deepEqual(categories, ['appearance', 'font', 'security', 'performance', 'ai', 'translation', 'engines', 'adblock', 'downloads', 'defaultBrowser', 'about']);
    for (const category of categories) {
      await pageEval(`document.querySelector('.settings-nav-item[data-category=' + ${JSON.stringify(JSON.stringify(category))} + ']').click()`);
      await waitFor('切换到设置分类：' + category, async () => (await pageEval(`(() => {
        const section = document.querySelector('#settings-section-' + ${JSON.stringify(category)});
        return Boolean(section) && getComputedStyle(section).display !== 'none';
      })()`)) === true, 4000);
      const state = await pageEval(`(() => {
        const reset = document.querySelector('#settings-reset');
        const close = document.querySelector('#dismiss-settings');
        if (!reset || !close) return null;
        const resetRect = reset.getBoundingClientRect();
        const closeRect = close.getBoundingClientRect();
        return {
          disabled: reset.disabled,
          visible: resetRect.width > 0 && resetRect.height > 0,
          leftOfClose: resetRect.right <= closeRect.left + 1 && Math.abs(resetRect.top - closeRect.top) <= 2,
        };
      })()`);
      assert.ok(state, category + '：应保留恢复默认按钮');
      assert.equal(state.visible, true, category + '：恢复默认按钮应可见');
      assert.equal(state.leftOfClose, true, category + '：恢复默认按钮应位于关闭按钮左侧同一行');
      assert.equal(state.disabled, category === 'defaultBrowser', category + '：恢复默认按钮启用状态不符');
    }

    // 「外观」点击恢复默认：主题跟随系统、语言跟随系统、书签栏仅首页显示。
    await pageEval(`document.querySelector('.settings-nav-item[data-category="appearance"]').click()`);
    await waitFor('回到外观分类', async () => (await pageEval(`getComputedStyle(document.querySelector('#settings-section-appearance')).display !== 'none'`)) === true, 3000);
    const before = actionLog.length;
    await clickResetButton();
    await waitFor('外观恢复默认动作已发出', () => {
      const actions = actionLog.slice(before).map(item => item.action);
      return actions.includes('theme-set') && actions.includes('language-set') && actions.includes('bookmark-bar-mode');
    }, 3000);
    const resetActions = actionLog.slice(before);
    assert.equal(resetActions.find(item => item.action === 'theme-set').value, 'system', '主题应恢复跟随系统');
    assert.equal(resetActions.find(item => item.action === 'language-set').value, 'system', '语言应恢复跟随系统');
    assert.equal(resetActions.find(item => item.action === 'bookmark-bar-mode').value, 'home', '书签栏应恢复仅首页显示');

    // AI 分类：模型 / 智能体 / 隐私与权限页签按钮可用；审计日志页签无默认项、禁用。
    await openAiCategory();
    await clickAiTab('agent');
    await waitFor('智能体页签恢复默认按钮可用', async () => (await pageEval(`(() => { const btn = document.querySelector('#settings-reset'); return Boolean(btn) && !btn.disabled; })()`)) === true, 4000);
    await clickAiTab('audit');
    await waitFor('审计日志页签恢复默认按钮禁用', async () => (await pageEval(`(() => { const btn = document.querySelector('#settings-reset'); return Boolean(btn) && btn.disabled; })()`)) === true, 4000);
    await clickAiTab('security');
    await waitSecurityReady();
  });
}

// ---------------------------------------------------------------------------
// 启动与收尾
// ---------------------------------------------------------------------------

async function setup() {
  policyFile = path.join(userDataDir, 'agent-policy.json');
  auditFile = path.join(userDataDir, 'agent-audit.json');
  // 预置标准模式（与默认一致；R2 确认显示会话/站点授权按钮；严格模式的确认差异由第三个用例覆盖）。
  fs.writeFileSync(policyFile, JSON.stringify({ mode: 'standard' }), 'utf8');

  const fake = createFakeBrowser();
  fakeBrowser = fake.browser;
  fakeBrowser.log = fake.log;
  service = createFakeService();

  registerIpc();
  agent = createAgent({
    getAI: () => service,
    browser: fakeBrowser,
    selectionFile: path.join(userDataDir, 'agent-model.json'),
    settingsFile: path.join(userDataDir, 'agent-settings.json'),
    policyFile,
    runtimeMode: 'standard',
    dataDir: path.join(userDataDir, 'agent'),
    auditFile,
    onChange: state => pushAgentState(state),
    onDelta: delta => {
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('agent:delta', delta);
    },
  });
  await agent.whenReady();

  win = new BrowserWindow({
    width: 1280,
    height: 820,
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload', 'shell.js'),
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  await win.loadFile(RENDERER_INDEX);

  // 初始 browser:state 中 agent.open=true → 侧栏挂载（与真实应用打开侧栏后的状态一致）。
  await waitFor('侧栏挂载', async () => (await pageEval("Boolean(document.querySelector('#agent-sidebar'))")) === true, 10000);
  await sleep(120);
}

async function flushPending() {
  try {
    if (agent) agent.cancel();
  } catch { /* 收尾忽略 */ }
}

app.whenReady().then(async () => {
  let exitCode = 1;
  try {
    console.log('[e2e] 渲染层：' + RENDERER_INDEX);
    console.log('[e2e] 临时 userData：' + userDataDir);
    await setup();
    await runTests();
    const failed = results.filter(item => !item.ok).length;
    const passed = results.length - failed;
    console.log('');
    console.log(passed + '/' + results.length + ' 项测试通过，总耗时 ' + ((Date.now() - startedAt) / 1000).toFixed(1) + 's');
    exitCode = failed === 0 && results.length > 0 ? 0 : 1;
  } catch (err) {
    console.error('[e2e] 运行失败：');
    console.error(err && err.stack ? err.stack : err);
    exitCode = 1;
  } finally {
    await sleep(20); // 给 stdout 一点时间刷新，避免 app.exit 截断汇总输出
    await flushPending();
    try { if (win && !win.isDestroyed()) win.destroy(); } catch { /* 忽略 */ }
    // 尽力清理临时目录：经 `node tests/e2e/run-e2e.cjs` 启动时由父进程在 Electron 完全退出后兜底彻底删除；
    // 直接以 electron 启动时若缓存文件仍被 Chromium 子进程占用，会在系统临时目录留下 petrel-e2e-* 目录（体积极小）。
    await cleanupTemp();
    app.exit(exitCode);
  }
}).catch(err => {
  console.error(err && err.stack ? err.stack : err);
  app.exit(1);
});
