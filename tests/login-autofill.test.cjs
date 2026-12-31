// 海燕 Agent 登录自动填充集成测试。
// 运行：pnpm test:login-autofill（或 npx electron tests/login-autofill.test.cjs）
// 覆盖：从浏览器密码库选择当前网站凭据、自动填充并提交、多账号候选、无密码站点、分步登录、
// 改密表单拒绝、跨站凭据隔离、密码不明文进入模型请求，以及预加载候选面板不打扰 Agent 填充。

const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { openPasswords } = require(path.join(ROOT, 'src/main/passwords.js'));
const { createAgent } = require(path.join(ROOT, 'src/main/agent.js'));

const ALICE_PASSWORD = 'Alice-Passw0rd!';
const BOB_PASSWORD = 'Bob-Super-S3cret';
const OTHER_PASSWORD = 'Other-Site-Only-9';
const PASSWORDS = [ALICE_PASSWORD, BOB_PASSWORD, OTHER_PASSWORD];

const pages = {
  '/login': `<!doctype html><html><body>
    <form id="login" onsubmit="event.preventDefault(); window.__state = { username: this.elements.username.value, password: this.elements.password.value, submitted: true };">
      <input name="username" autocomplete="username" placeholder="用户名或邮箱">
      <input name="password" type="password" autocomplete="current-password" placeholder="密码">
      <button type="submit">登录</button>
    </form>
    <script>
      window.__inputEvents = [];
      document.querySelectorAll('input').forEach(input => {
        input.addEventListener('input', event => window.__inputEvents.push(event.target.name));
      });
    </script>
  </body></html>`,
  '/step1': `<!doctype html><html><body>
    <div class="step">
      <input name="account" type="email" autocomplete="username" placeholder="邮箱">
      <button type="button" id="next">下一步</button>
    </div>
    <script>
      document.getElementById('next').addEventListener('click', () => {
        window.__nextClicked = true;
        window.__state = { username: document.querySelector('input').value };
      });
    </script>
  </body></html>`,
  '/change-password': `<!doctype html><html><body>
    <form onsubmit="event.preventDefault(); window.__state = { submitted: true };">
      <input autocomplete="username">
      <input type="password" autocomplete="new-password">
      <button type="submit">更新密码</button>
    </form>
  </body></html>`,
  '/signup': `<!doctype html><html><body>
    <form onsubmit="event.preventDefault(); window.__state = { submitted: true };">
      <input autocomplete="username">
      <input type="password" autocomplete="current-password">
      <button type="submit">Create account</button>
    </form>
  </body></html>`,
};

const stateCode = `({
  state: window.__state ?? null,
  inputEvents: window.__inputEvents ?? [],
  nextClicked: Boolean(window.__nextClicked),
  panel: Boolean(document.getElementById('petrel-password-autofill')),
})`;

function readState(win) {
  return win.webContents.executeJavaScript(stateCode);
}

async function main() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const html = pages[pathname];
    if (!html) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const loginUrl = `${origin}/login`;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-login-autofill-'));
  const store = await openPasswords(path.join(tempDir, 'passwords.bin'));
  await store.save({ origin, username: 'alice@example.com', password: ALICE_PASSWORD });
  await store.save({ origin, username: 'bob@example.com', password: BOB_PASSWORD });
  await store.save({ origin: 'https://other.example', username: 'other@example.com', password: OTHER_PASSWORD });

  let win;
  let fillRequests = 0;
  // 与主进程 index.js 的 password:autofill-* 行为一致：按当前页面地址返回候选和凭据。
  ipcMain.handle('password:autofill-list', () => store.autofillCandidates(win.webContents.getURL()));
  ipcMain.handle('password:autofill-fill', (_event, id) =>
    typeof id === 'string' ? store.autofillCredential(id, win.webContents.getURL()) : null);
  ipcMain.on('i18n:sync', event => { event.returnValue = {}; });
  ipcMain.on('password:offer', () => {});

  win = new BrowserWindow({
    show: false,
    width: 900,
    height: 700,
    webPreferences: {
      preload: path.join(ROOT, 'src/preload/password.js'),
      sandbox: true,
    },
  });
  await win.loadURL(loginUrl);

  const browser = {
    page: () => win.webContents,
    pageInfo: () => ({ url: win.webContents.getURL(), title: win.webContents.getTitle(), loading: win.webContents.isLoading() }),
    snapshot: () => ({}),
    savedLogins() {
      return { candidates: store.autofillCandidates(win.webContents.getURL()) };
    },
    savedLoginCredential(id) {
      return typeof id === 'string' ? store.autofillCredential(id, win.webContents.getURL()) : null;
    },
  };

  // 模拟模型：每次提问先返回一次 fill_saved_login 工具调用，收到工具结果后返回最终文本。
  const allRequests = [];
  let runRequests = [];
  let scriptQueue = [];
  const service = {
    read: () => ({
      providers: [{ id: 'mock', name: 'Mock Provider', enabled: true, models: ['mock-model'] }],
    }),
    async chat(_model, request) {
      const snapshot = JSON.parse(JSON.stringify(request));
      allRequests.push(snapshot);
      runRequests.push(snapshot);
      const next = scriptQueue.shift();
      if (!next) throw new Error('unexpected model call');
      return next;
    },
  };

  // 敏感工具默认需要用户确认；测试中注入 onConfirm 模拟用户点击“允许/拒绝”。
  let confirmResult = true;
  const confirmRequests = [];
  const agent = createAgent({
    getAI: () => service,
    browser,
    onChange: () => {},
    onConfirm: payload => {
      confirmRequests.push(payload);
      return confirmResult;
    },
  });
  await agent.whenReady();

  async function ask(toolArgs) {
    const before = agent.snapshot().messages.length;
    scriptQueue = [
      { content: '', toolCalls: [{ id: 'call-' + (++fillRequests), name: 'fill_saved_login', arguments: toolArgs }] },
      { content: '已完成' },
    ];
    runRequests = [];
    const sent = agent.send('请登录当前网站');
    assert.deepEqual(sent, {}, 'agent.send 应成功受理请求');
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const state = agent.snapshot();
      const list = state.messages;
      const last = list[list.length - 1];
      if (!state.running && list.length > before && last?.role === 'assistant' && last.content === '已完成' && !last.toolCalls?.length) {
        return state;
      }
      if (state.error) throw new Error('Agent 运行出错：' + state.error);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Agent 运行超时');
  }

  function toolOutput() {
    const request = runRequests[runRequests.length - 1];
    const message = [...(request?.messages ?? [])].reverse().find(item => item.role === 'tool' && item.name === 'fill_saved_login');
    assert.ok(message, '模型请求中应包含 fill_saved_login 的工具结果');
    return JSON.parse(message.content);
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

  await test('工具声明与系统提示包含登录填充能力', async () => {
    await win.loadURL(loginUrl);
    await ask({ username: 'alice@example.com' });
    const request = runRequests[0];
    const tool = request.tools.find(item => item.name === 'fill_saved_login');
    assert.ok(tool, '应声明 fill_saved_login 工具');
    assert.ok(tool.description.includes('已保存的密码'));
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['submit', 'username']);
    assert.ok(request.system.includes('fill_saved_login'), '系统提示应引导登录时调用 fill_saved_login');
  });

  await test('当前网站有多个保存账号：不指定用户名时返回候选列表且不填充', async () => {
    await win.loadURL(`${origin}/login`);
    await ask({});
    const output = toolOutput();
    assert.equal(output.ok, false);
    assert.equal(output.reason, 'multiple_credentials');
    assert.deepEqual(output.candidates.map(item => item.username).sort(), ['alice@example.com', 'bob@example.com']);
    assert.ok(output.candidates.every(item => item.origin === origin && !('password' in item)));
    const state = await readState(win);
    assert.equal(state.state, null, '未选择账号前不应提交表单');
    assert.ok(state.inputEvents.length === 0, '未选择账号前不应写入任何输入框');
  });

  await test('选择对应账号：自动填充用户名和密码并提交登录', async () => {
    await win.loadURL(`${origin}/login`);
    await ask({ username: 'bob@example.com', submit: true });
    const output = toolOutput();
    assert.equal(output.ok, true);
    assert.equal(output.mode, 'password');
    assert.equal(output.username, 'bob@example.com');
    assert.equal(output.origin, origin);
    assert.deepEqual(output.filled.sort(), ['password', 'username']);
    assert.equal(output.submitted, true);
    assert.equal(output.passwordFieldFound, true);
    assert.equal(output.usernameFieldFound, true);
    await new Promise(resolve => setTimeout(resolve, 80));
    const state = await readState(win);
    assert.deepEqual(state.state, { username: 'bob@example.com', password: BOB_PASSWORD, submitted: true });
    assert.ok(state.inputEvents.includes('username') && state.inputEvents.includes('password'), '应触发 input 事件兼容框架表单');
    assert.equal(state.panel, false, 'Agent 填充聚焦时不应弹出保存密码候选面板');
  });

  await test('默认只填充不自动提交（需用户确认）', async () => {
    await win.loadURL(`${origin}/login`);
    const before = confirmRequests.length;
    await ask({ username: 'bob@example.com' });
    const output = toolOutput();
    assert.equal(output.ok, true);
    assert.equal(output.submitted, false);
    assert.deepEqual(output.filled.sort(), ['password', 'username']);
    assert.equal(confirmRequests.length, before + 1, '填充已保存密码前应请求用户确认');
    assert.equal(confirmRequests[confirmRequests.length - 1].name, 'fill_saved_login');
    assert.ok(!JSON.stringify(confirmRequests[confirmRequests.length - 1]).includes(BOB_PASSWORD), '确认提示不应包含密码明文');
    await new Promise(resolve => setTimeout(resolve, 80));
    const state = await readState(win);
    assert.equal(state.state, null, '未传 submit:true 时不应提交表单');
  });

  await test('用户拒绝确认时不执行敏感工具', async () => {
    await win.loadURL(`${origin}/login`);
    confirmResult = false;
    try {
      await ask({ username: 'bob@example.com', submit: true });
    } finally {
      confirmResult = true;
    }
    const output = toolOutput();
    assert.ok(typeof output.error === 'string' && output.error.length > 0, '拒绝后应返回错误结果');
    const state = await readState(win);
    assert.equal(state.state, null, '拒绝后不应提交表单');
    assert.ok(state.inputEvents.length === 0, '拒绝后不应写入任何输入框');
  });

  await test('按用户名精确匹配另一账号的密码', async () => {
    await win.loadURL(`${origin}/login`);
    await ask({ username: 'alice@example.com', submit: true });
    const output = toolOutput();
    assert.equal(output.ok, true);
    assert.equal(output.username, 'alice@example.com');
    await new Promise(resolve => setTimeout(resolve, 80));
    const state = await readState(win);
    assert.deepEqual(state.state, { username: 'alice@example.com', password: ALICE_PASSWORD, submitted: true });
  });

  await test('用户名不匹配时返回候选列表且不填充', async () => {
    await win.loadURL(`${origin}/login`);
    await ask({ username: 'carol@example.com' });
    const output = toolOutput();
    assert.equal(output.ok, false);
    assert.equal(output.reason, 'username_not_found');
    assert.deepEqual(output.candidates.map(item => item.username).sort(), ['alice@example.com', 'bob@example.com']);
    const state = await readState(win);
    assert.equal(state.state, null);
    assert.ok(state.inputEvents.length === 0);
  });

  await test('当前网站没有保存密码时返回错误且不填充', async () => {
    await win.loadURL(`http://localhost:${port}/login`);
    await ask({});
    const output = toolOutput();
    assert.ok(typeof output.error === 'string' && output.error.length > 0, '应返回错误信息');
    assert.equal(output.ok, undefined);
    const state = await readState(win);
    assert.equal(state.state, null);
    assert.ok(state.inputEvents.length === 0);
  });

  await test('跨站凭据隔离：其他站点凭据不能用于当前页面', async () => {
    const other = store.list().find(item => item.username === 'other@example.com');
    assert.ok(other, '应存在其他站点凭据');
    assert.equal(store.autofillCredential(other.id, loginUrl), null, '密码库层应按页面来源拒绝跨站凭据');
    assert.equal(browser.savedLoginCredential(other.id), null, '浏览器代理层应按页面来源拒绝跨站凭据');
  });

  await test('分步登录：仅存在用户名框时填充账号并点击下一步', async () => {
    await win.loadURL(`${origin}/step1`);
    await ask({ username: 'alice@example.com', submit: true });
    const output = toolOutput();
    assert.equal(output.ok, true);
    assert.equal(output.mode, 'username-only');
    assert.deepEqual(output.filled, ['username']);
    assert.equal(output.passwordFieldFound, false);
    assert.equal(output.submitted, true);
    const state = await readState(win);
    assert.equal(state.state.username, 'alice@example.com');
    assert.equal(state.nextClicked, true);
  });

  await test('改密表单（new-password）不使用已保存密码填充', async () => {
    await win.loadURL(`${origin}/change-password`);
    await ask({ username: 'alice@example.com' });
    const output = toolOutput();
    assert.ok(typeof output.error === 'string' && output.error.length > 0);
    const state = await readState(win);
    assert.equal(state.state, null);
    assert.ok(state.inputEvents.length === 0);
  });

  await test('注册表单（Create account）不使用已保存密码填充', async () => {
    await win.loadURL(`${origin}/signup`);
    await ask({ username: 'alice@example.com' });
    const output = toolOutput();
    assert.ok(typeof output.error === 'string' && output.error.length > 0);
    const state = await readState(win);
    assert.equal(state.state, null);
    assert.ok(state.inputEvents.length === 0);
  });

  await test('任何模型请求与工具结果都不包含密码明文', async () => {
    assert.ok(allRequests.length >= 2, '应捕获至少两次模型请求');
    const serialized = JSON.stringify(allRequests);
    for (const password of PASSWORDS) {
      assert.equal(serialized.includes(password), false, '模型请求不应包含密码明文：' + password);
    }
    const snapshot = agent.snapshot();
    const serializedState = JSON.stringify(snapshot);
    for (const password of PASSWORDS) {
      assert.equal(serializedState.includes(password), false, 'Agent 状态快照不应包含密码明文：' + password);
    }
    assert.ok(serialized.includes('fill_saved_login'));
  });

  // 清理并输出结果。
  agent.cancel();
  if (!win.isDestroyed()) win.destroy();
  await new Promise(resolve => server.close(resolve));
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  const failed = results.filter(item => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项测试通过`);
  return failed.length ? 1 : 0;
}

app.whenReady().then(async () => {
  let code = 1;
  try {
    code = await main();
  } catch (error) {
    console.error('测试初始化失败', error?.stack || error);
    code = 1;
  }
  app.exit(code);
});
