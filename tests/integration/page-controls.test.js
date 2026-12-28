const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, WebContentsView } = require('electron');
const { createPageControls } = require('../../src/main/page-controls');

async function waitFor(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await delay(30);
  }
  assert.fail('等待 Electron 状态更新超时');
}

async function run() {
  await app.whenReady();
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end('<title>页面控制集成测试</title><h1>Petrel</h1>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const window = new BrowserWindow({ width: 800, height: 600, show: false });
  const first = new WebContentsView({ webPreferences: { partition: 'page-controls-test' } });
  const second = new WebContentsView({ webPreferences: { partition: 'page-controls-test' } });
  window.contentView.addChildView(first);
  window.contentView.addChildView(second);
  first.setBounds({ x: 0, y: 0, width: 800, height: 600 });
  second.setBounds({ x: 0, y: 0, width: 800, height: 600 });
  let current = first.webContents;
  let updates = 0;
  const controls = createPageControls({ window, getPage: () => current, publish: () => { updates++; } });
  for (const page of [window.webContents, first.webContents, second.webContents]) {
    if (page !== window.webContents) controls.observe(page);
    page.on('before-input-event', controls.shortcut);
  }
  async function key(page, keyCode, modifiers) {
    window.show();
    page.focus();
    page.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    page.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await delay(60);
  }
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    await window.loadURL('about:blank');
    await first.webContents.loadURL(origin + '/first');
    await second.webContents.loadURL(origin.replace('127.0.0.1', 'localhost') + '/second');
    second.setVisible(false);
    assert.equal(controls.state().zoomFactor, 1);
    await key(first.webContents, '=', ['control']);
    assert.ok(Math.abs(controls.state().zoomFactor - 1.1) < 0.001);
    assert.equal(window.webContents.getZoomFactor(), 1);
    await key(window.webContents, '+', ['control', 'shift']);
    assert.ok(Math.abs(controls.state().zoomFactor - 1.25) < 0.001);
    await key(first.webContents, '-', ['control']);
    assert.ok(Math.abs(controls.state().zoomFactor - 1.1) < 0.001);
    await key(first.webContents, '0', ['control']);
    assert.equal(controls.state().canResetZoom, false);
    assert.equal(controls.state().zoomFactor, 1);
    for (let index = 0; index < 25; index++) controls.act('zoom-in');
    assert.ok(Math.abs(controls.state().zoomFactor - 5) < 0.001);
    assert.equal(controls.state().canZoomIn, false);
    for (let index = 0; index < 25; index++) controls.act('zoom-out');
    assert.ok(Math.abs(controls.state().zoomFactor - 0.25) < 0.001);
    assert.equal(controls.state().canZoomOut, false);
    controls.act('zoom-reset');
    const reloaded = once(first.webContents, 'did-finish-load');
    controls.act('zoom-in');
    first.webContents.reload();
    await reloaded;
    assert.ok(Math.abs(controls.state().zoomFactor - 1.1) < 0.001);
    current = second.webContents;
    assert.equal(controls.state().zoomFactor, 1);
    controls.act('zoom-in');
    current = first.webContents;
    assert.ok(Math.abs(controls.state().zoomFactor - 1.1) < 0.001);
    current = null;
    controls.act('zoom-in');
    assert.equal(controls.state().canZoomIn, false);
    assert.equal(controls.state().canZoomOut, false);
    assert.equal(controls.state().zoomFactor, 1);
    assert.equal(window.webContents.getZoomFactor(), 1);
    current = first.webContents;
    await key(first.webContents, 'F11', []);
    await waitFor(() => controls.state().fullScreen);
    await key(window.webContents, 'Escape', []);
    await waitFor(() => !controls.state().fullScreen);
    await key(first.webContents, 'F12', []);
    await waitFor(() => controls.state().devToolsOpen);
    assert.equal(window.webContents.isDevToolsOpened(), false);
    controls.act('devtools');
    await waitFor(() => !controls.state().devToolsOpen);
    await key(window.webContents, 'I', ['control', 'shift']);
    await waitFor(() => controls.state().devToolsOpen);
    first.webContents.closeDevTools();
    await waitFor(() => !controls.state().devToolsOpen);
    current = null;
    controls.act('devtools');
    await waitFor(() => window.webContents.isDevToolsOpened());
    controls.act('devtools');
    await waitFor(() => !window.webContents.isDevToolsOpened());
    assert.ok(updates > 50);
    assert.equal(controls.act('unknown'), false);
    console.log('页面缩放、边界、恢复、导航、标签切换、快捷键、全屏及 Chromium DevTools 集成测试通过');
  } finally {
    first.webContents.close();
    second.webContents.close();
    window.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}

const timer = setTimeout(() => { console.error('页面控制集成测试超时'); app.exit(1); }, 25000);
run().then(() => {
  clearTimeout(timer);
  app.exit(0);
}, error => { console.error(error); app.exit(1); });
