const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { app, BrowserWindow, WebContentsView, protocol, session } = require('electron');
const { registerInternalProtocol, loadInternalPage, updateTabLocation } = require('../../src/main/internal-navigation');

protocol.registerSchemesAsPrivileged([{ scheme: 'petrel', privileges: { standard: true, secure: true } }]);

const names = new Set(['bookmarks', 'history', 'settings', 'downloads', 'passwords', 'ai', 'translation']);
function resolvePage(value) {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'petrel:' || !names.has(url.hostname) || url.username || url.password ||
      url.port || !['', '/'].includes(url.pathname) || url.search || url.hash) return null;
  return url.hostname;
}

async function travel(page, direction) {
  const ready = once(page, 'did-finish-load');
  page.navigationHistory[direction]();
  await ready;
}

async function run() {
  await app.whenReady();
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>网页</title><a href="petrel://settings">设置</a>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const profile = session.fromPartition('internal-navigation-test');
  registerInternalProtocol(profile, resolvePage);
  const owner = new BrowserWindow({ show: false });
  const views = [new WebContentsView({ webPreferences: { session: profile } }), new WebContentsView({ webPreferences: { session: profile } })];
  const tabs = views.map(view => ({ view, panel: null, home: true, error: '' }));
  for (const tab of tabs) {
    owner.contentView.addChildView(tab.view);
    const page = tab.view.webContents;
    page.on('did-start-navigation', (_event, target, sameDocument, mainFrame) => {
      if (mainFrame && !sameDocument) updateTabLocation(tab, target, resolvePage);
    });
    page.on('did-navigate', (_event, target) => updateTabLocation(tab, target, resolvePage));
  }
  const [tab, other] = tabs;
  const page = tab.view.webContents;
  try {
    await page.loadURL(origin + '/first');
    assert.equal(tab.panel, null);
    await loadInternalPage(page, 'petrel://bookmarks');
    assert.equal(tab.panel, 'bookmarks');
    assert.equal(page.navigationHistory.canGoBack(), true);
    await travel(page, 'goBack');
    assert.equal(page.getURL(), origin + '/first');
    assert.equal(tab.panel, null);
    assert.equal(page.navigationHistory.canGoForward(), true);
    await travel(page, 'goForward');
    assert.equal(tab.panel, 'bookmarks');
    await loadInternalPage(page, 'petrel://history');
    assert.equal(tab.panel, 'history');
    await travel(page, 'goBack');
    assert.equal(tab.panel, 'bookmarks');
    await travel(page, 'goForward');
    assert.equal(tab.panel, 'history');
    await page.loadURL(origin + '/second');
    assert.equal(tab.panel, null);
    await travel(page, 'goBack');
    assert.equal(tab.panel, 'history');
    await travel(page, 'goBack');
    assert.equal(tab.panel, 'bookmarks');
    await loadInternalPage(page, 'petrel://downloads');
    assert.equal(tab.panel, 'downloads');
    assert.equal(page.navigationHistory.canGoForward(), false);
    assert.ok(!page.navigationHistory.getAllEntries().some(entry => entry.url === origin + '/second'));

    const second = other.view.webContents;
    await loadInternalPage(second, 'petrel://settings');
    assert.equal(other.panel, 'settings');
    assert.equal(tab.panel, 'downloads');
    assert.equal(second.navigationHistory.canGoBack(), true);
    await travel(second, 'goBack');
    assert.equal(other.panel, null);
    assert.equal(other.home, true);
    assert.equal(second.getURL(), 'about:blank');
    await travel(second, 'goForward');
    assert.equal(other.panel, 'settings');
    for (const name of names) {
      await loadInternalPage(second, 'petrel://' + name);
      assert.equal(other.panel, name);
    }
    await page.loadURL(origin + '/link');
    const clicked = once(page, 'did-finish-load');
    await page.executeJavaScript('document.querySelector("a").click()', true);
    await clicked;
    assert.equal(tab.panel, 'settings');
    await travel(page, 'goBack');
    assert.equal(page.getURL(), origin + '/link');
    assert.equal(tab.panel, null);
  } finally {
    for (const view of views) view.webContents.close();
    owner.destroy();
    server.close();
  }
}

const timer = setTimeout(() => { console.error('内置页面导航测试超时'); app.exit(1); }, 15000);
run().then(() => {
  clearTimeout(timer);
  console.log('内置页面与网页跳转、前进后退、首页恢复、历史分支及标签页隔离集成测试通过');
  app.exit(0);
}, error => { console.error(error); app.exit(1); });
