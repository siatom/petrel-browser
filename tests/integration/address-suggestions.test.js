const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron');
const { openHistory } = require('../../src/main/history');
const { createAddressSuggestions, matchAddressSuggestions } = require('../../src/main/address-suggestions');

async function until(read) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = await read();
    if (result) return result;
    await delay(20);
  }
  assert.fail('等待地址建议更新超时');
}

async function run() {
  const directory = fs.mkdtempSync(path.join(app.getPath('temp'), 'petrel-address-suggestions-'));
  app.setPath('userData', directory);
  await app.whenReady();
  const history = openHistory(path.join(directory, 'history.sqlite'));
  const first = history.visit('https://example.com/docs', 1000);
  history.title(first, '开发文档 <script>');
  const second = history.visit('https://recent.example.org/', 2000);
  history.title(second, '最近访问');
  const bookmarks = [{ title: '收藏文档', url: 'https://example.com/docs' }, { title: '工作目录', id: 'work' }];
  const internalPages = new Map([['settings', '设置'], ['history', '历史记录']]);
  const resolveAddress = query => /^https?:\/\//.test(query) ? query : 'https://www.google.com/search?q=' + encodeURIComponent(query);
  const match = query => matchAddressSuggestions({ query, history, bookmarks, internalPages, resolveAddress });
  assert.equal(match('')[0].url, 'https://recent.example.org/');
  assert.equal(match('EXAMPLE.COM')[1].type, 'bookmark');
  assert.equal(match('EXAMPLE.COM').filter(row => row.url === 'https://example.com/docs').length, 1);
  assert.equal(match('收藏文档')[1].url, 'https://example.com/docs');
  assert.equal(match('设置')[1].url, 'petrel://settings');
  assert.equal(match('petrel://his')[1].url, 'petrel://history');
  assert.equal(match('https://example.com/docs').filter(row => row.url === 'https://example.com/docs').length, 1);
  assert.ok(match("%' OR 1=1 --").every(row => row.type === 'input'));
  const listeners = ipcMain.listenerCount('address:command');
  const themeListeners = nativeTheme.listenerCount('updated');
  const owner = new BrowserWindow({ width: 800, height: 600, show: false, webPreferences: { sandbox: true, preload: path.resolve(__dirname, '../../src/preload/shell.js') } });
  const other = new BrowserWindow({ show: false, webPreferences: { sandbox: true, preload: path.resolve(__dirname, '../../src/preload/shell.js') } });
  const opened = [];
  const submitted = [];
  const onAction = (event, action, value) => {
    if (event.sender === owner.webContents && action === 'navigate') submitted.push(value);
  };
  ipcMain.on('browser:action', onAction);
  const controls = createAddressSuggestions({
    owner, getHistory: () => history, getBookmarks: () => bookmarks, internalPages, resolveAddress,
    navigate: url => opened.push(url),
    rendererUrl: pathToFileURL(path.resolve(__dirname, '../../dist/renderer/address-suggestions.html')).href,
  });
  owner.webContents.on('before-input-event', controls.handleEscape);
  const request = query => owner.webContents.executeJavaScript(`window.browser.suggestAddress(${JSON.stringify({ query, bounds: { x: 110, y: 88, width: 560 } })})`);
  try {
    await owner.loadFile(path.resolve(__dirname, '../../dist/renderer/index.html'));
    await other.loadURL('about:blank');
    owner.show();
    owner.focus();
    owner.webContents.focus();
    await until(() => owner.isFocused());
    await until(() => owner.webContents.executeJavaScript('Boolean(document.querySelector("#address"))'));
    owner.webContents.send('browser:state', {
      active: 1, panel: null,
      tabs: [{ id: 1, title: '新标签页', url: 'about:blank', home: true, muted: false, loading: false, error: '', back: false, forward: false }],
    });
    await until(() => owner.webContents.executeJavaScript('Boolean(document.querySelector(".tab.active"))'));
    for (const visible of [true, false]) {
      owner.webContents.send('browser:state', { bookmarkBarVisible: visible, bookmarks: visible ? bookmarks : [] });
      await until(() => owner.webContents.executeJavaScript(`document.querySelector('#bookmark-bar').hidden === ${!visible}`));
      const layout = await owner.webContents.executeJavaScript(`(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const address = rect('#address-form');
        const below = ${visible} ? rect('.bookmark-shortcut').top : rect('.toolbar').bottom - 1;
        return [address.top - rect('.top').bottom, below - address.bottom, rect('main').top];
      })()`);
      assert.deepEqual(layout, [8, 8, visible ? 115 : 86]);
    }
    await until(() => owner.webContents.executeJavaScript('document.activeElement.id === "query"'));
    await owner.webContents.executeJavaScript('document.querySelector("#address").focus()');
    owner.webContents.send('browser:focus');
    await until(() => owner.webContents.executeJavaScript('document.activeElement.id === "address"'));
    owner.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
    owner.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
    await owner.webContents.executeJavaScript(`{
      const input = document.querySelector('#address');
      input.value = '   ';
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data: ' ' }));
    }`);
    await delay(80);
    assert.equal(await owner.webContents.executeJavaScript('document.querySelector("#address").getAttribute("aria-expanded")'), 'false');
    assert.equal(BrowserWindow.getAllWindows().some(win => win.getParentWindow() === owner), false);
    owner.webContents.send('browser:state', {
      active: 2, panel: null,
      tabs: [
        { id: 1, title: '新标签页', url: 'about:blank', home: true, muted: false, loading: false, error: '', back: false, forward: false },
        { id: 2, title: '新标签页', url: 'about:blank', home: true, muted: false, loading: false, error: '', back: false, forward: false },
      ],
    });
    await until(() => owner.webContents.executeJavaScript('document.activeElement.id === "query"'));
    assert.equal(BrowserWindow.getAllWindows().some(win => win.getParentWindow() === owner), false);
    await owner.webContents.insertText('g');
    await until(() => owner.webContents.executeJavaScript('document.activeElement.id === "address" && document.querySelector("#address").value === "g"'));
    assert.deepEqual(await owner.webContents.executeJavaScript('[document.querySelector("#query").value, document.querySelector("#address").selectionStart, document.querySelector("#address").selectionEnd]'), ['', 1, 1]);
    await until(() => owner.webContents.executeJavaScript('document.querySelector("#address").getAttribute("aria-expanded") === "true"'));
    await owner.webContents.executeJavaScript('document.querySelector("#address").blur(); document.querySelector("#query").focus()');
    await owner.webContents.insertText('https://example.com/pasted');
    await until(() => owner.webContents.executeJavaScript('document.activeElement.id === "address" && document.querySelector("#address").value === "https://example.com/pasted"'));
    await owner.webContents.executeJavaScript(`{
      document.querySelector('#address').blur();
      const input = document.querySelector('#query');
      input.focus();
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.value = '中文';
      input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    }`);
    assert.equal(await owner.webContents.executeJavaScript('document.activeElement.id'), 'query');
    assert.equal(await owner.webContents.executeJavaScript('document.querySelector("#address").value'), '');
    await owner.webContents.executeJavaScript('document.querySelector("#query").dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))');
    await until(() => owner.webContents.executeJavaScript('document.activeElement.id === "address" && document.querySelector("#address").value === "中文"'));
    assert.equal(await owner.webContents.executeJavaScript('document.querySelector("#query").value'), '');
    await owner.webContents.executeJavaScript('document.querySelector("#address").blur()');
    await until(() => BrowserWindow.getAllWindows().filter(win => win.getParentWindow() === owner).every(win => !win.isVisible()));
    await owner.webContents.executeJavaScript('document.querySelector("#address").focus()');
    await owner.webContents.executeJavaScript('document.querySelector("#address").value = ""');
    const result = await request('文档');
    assert.ok(result.rows.some(row => row.type === 'bookmark'));
    const popup = await until(() => BrowserWindow.getAllWindows().find(win => win.getParentWindow() === owner));
    await until(() => popup.isVisible());
    await until(() => popup.webContents.executeJavaScript('document.querySelectorAll(".suggestion").length === 2'));
    assert.equal(popup.isFocusable(), false);
    assert.equal(owner.isFocused(), true);
    assert.equal(await owner.webContents.executeJavaScript('document.activeElement.tagName'), 'INPUT');
    assert.equal(await popup.webContents.executeJavaScript('typeof require'), 'undefined');
    assert.equal(await popup.webContents.executeJavaScript('typeof window.browser'), 'undefined');
    const parentBounds = owner.getContentBounds();
    const popupBounds = popup.getBounds();
    assert.equal(popupBounds.x, parentBounds.x + 110);
    assert.equal(popupBounds.y, parentBounds.y + 88);
    assert.ok(popupBounds.y + popupBounds.height <= parentBounds.y + parentBounds.height);
    await owner.webContents.executeJavaScript('window.browser.addressCommand("select", 1)');
    await until(() => popup.webContents.executeJavaScript('document.querySelectorAll(".suggestion")[1].getAttribute("aria-selected") === "true"'));
    assert.equal(await popup.webContents.executeJavaScript('document.querySelector(".suggestion").getBoundingClientRect().height'), 54);
    assert.equal(await popup.webContents.executeJavaScript('document.querySelector(".suggestions-list").scrollHeight > document.querySelector(".suggestions-list").clientHeight'), false);
    const previousTheme = nativeTheme.themeSource;
    try {
      nativeTheme.themeSource = 'dark';
      await until(() => popup.webContents.executeJavaScript('document.documentElement.dataset.theme === "dark"'));
      fs.writeFileSync(path.join(directory, 'address-suggestions.png'), (await popup.webContents.capturePage()).toPNG());
    } finally {
      nativeTheme.themeSource = previousTheme;
    }
    const rejected = await other.webContents.executeJavaScript('window.browser.suggestAddress({query:"设置",bounds:{x:0,y:0,width:500}})');
    assert.deepEqual(rejected, { rows: [] });
    await other.webContents.executeJavaScript('window.browser.addressCommand("select", 0)');
    assert.equal(await popup.webContents.executeJavaScript('document.querySelectorAll(".suggestion")[1].getAttribute("aria-selected")'), 'true');
    assert.deepEqual(await owner.webContents.executeJavaScript('window.browser.suggestAddress({query:"设置",bounds:{x:0,y:0,width:"invalid"}})'), { rows: [] });
    await popup.webContents.executeJavaScript('document.querySelectorAll(".suggestion")[1].click()');
    await until(() => opened.length === 1);
    assert.deepEqual(opened, ['https://example.com/docs']);
    assert.equal(popup.isVisible(), false);
    await request('<script>');
    await until(() => popup.webContents.executeJavaScript('document.body.textContent.includes("开发文档 <script>")'));
    assert.equal(await popup.webContents.executeJavaScript('document.querySelectorAll(".suggestion script").length'), 0);
    await request('设置');
    await until(() => popup.isVisible());
    owner.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    owner.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await until(() => !popup.isVisible());
    await request('');
    await until(() => popup.isVisible());
    owner.setSize(700, 500);
    await until(() => !popup.isVisible());
    history.clear();
    const cleared = await request('最近访问');
    assert.ok(cleared.rows.every(row => row.type !== 'history'));
    await owner.webContents.executeJavaScript('window.browser.addressCommand("close")');
    await until(() => !popup.isVisible());
    await owner.webContents.executeJavaScript(`{
      const input = document.querySelector('#address');
      input.focus();
      input.value = '收藏';
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '收藏' }));
    }`);
    await until(() => owner.webContents.executeJavaScript('document.querySelector("#address").getAttribute("aria-activedescendant") === "address-option-0"'));
    owner.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
    owner.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
    await until(() => owner.webContents.executeJavaScript('document.querySelector("#address").getAttribute("aria-activedescendant") === "address-option-1"'));
    owner.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    owner.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    await until(() => submitted.length === 1);
    assert.deepEqual(submitted, ['https://example.com/docs']);
    assert.equal(await owner.webContents.executeJavaScript('document.querySelector("#address").value'), 'https://example.com/docs');
    assert.equal(await owner.webContents.executeJavaScript('document.activeElement.id === "address"'), false);
    await until(() => !popup.isVisible());
    await owner.webContents.executeJavaScript(`{
      const input = document.querySelector('#address');
      input.focus();
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.value = '中文输入';
      input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    }`);
    owner.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    owner.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    await delay(80);
    assert.equal(submitted.length, 1);
    assert.equal(popup.isVisible(), false);
    await owner.webContents.executeJavaScript('document.querySelector("#address").dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))');
    await until(() => popup.isVisible());
    owner.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    owner.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await until(() => owner.webContents.executeJavaScript('document.querySelector("#address").value === "https://example.com/docs" && document.querySelector("#address").getAttribute("aria-expanded") === "false"'));
    assert.equal(await owner.webContents.executeJavaScript(`{
      const input = document.querySelector('#address');
      input.value = 'https://example.net/slow';
      input.form.requestSubmit();
      input.value;
    }`), 'https://example.net/slow');
    await until(() => submitted.length === 2);
    assert.deepEqual(await owner.webContents.executeJavaScript(`
      Array.from(document.querySelectorAll('#engine optgroup'), group => group.label)
    `), ['搜索引擎', 'AI 引擎']);
    assert.equal(await owner.webContents.executeJavaScript(`(async () => {
      const options = [...document.querySelectorAll('#engine option')];
      const urls = options.map(option => getComputedStyle(option, '::before').backgroundImage);
      await Promise.all(urls.map(url => {
        const icon = new Image();
        icon.src = url.slice(5, -2);
        return icon.decode();
      }));
      return new Set(urls).size;
    })()`), 5);
    assert.equal(submitted[1], 'https://example.net/slow');
    await owner.webContents.executeJavaScript(`{
      const input = document.querySelector('#address');
      const engine = document.querySelector('#engine');
      input.focus();
      input.value = '中文问题 & 1';
      engine.focus();
      engine.value = 'DeepSeek';
      engine.dispatchEvent(new Event('change'));
      input.form.requestSubmit();
    }`);
    await until(() => submitted.length === 3);
    assert.equal(await owner.webContents.executeJavaScript(`
      getComputedStyle(document.querySelector('#engine option:checked'), '::before').backgroundImage
        === 'url("' + document.querySelector('.engine-picker > img').src + '")'
    `), true);
    assert.deepEqual(submitted[2], {
      engine: {
        id: 'deepseek', name: 'DeepSeek', kind: 'ai',
        template: 'https://chat.deepseek.com/?autosend=1&q={query}',
      },
      input: '中文问题 & 1',
    });
    assert.equal(popup.isVisible(), false);
    const evaluate = script => owner.webContents.executeJavaScript(script);
    owner.webContents.send('browser:state', { panel: 'engines' });
    await until(() => evaluate('document.querySelector("#engine-settings").getClientRects().length > 0'));
    await evaluate(`{
      const source = document.querySelector('[aria-label="拖动排序 Bing"]');
      const target = source.closest('.engine-row').previousElementSibling;
      const data = new DataTransfer();
      const fire = (type, extra = {}) => target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data, ...extra }));
      source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: data }));
      const rect = target.getBoundingClientRect();
      fire('dragover', { clientY: rect.top });
      fire('drop', { clientY: rect.top });
      source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: data }));
      document.querySelector('[aria-label="默认引擎 Bing"]').click();
      document.querySelector('[aria-label="隐藏DeepSeek"]').click();
    }`);
    assert.equal(await evaluate(`document.querySelector('[aria-label="隐藏Bing"]').disabled`), true);
    await owner.loadFile(path.resolve(__dirname, '../../dist/renderer/index.html'));
    owner.webContents.send('browser:state', { active: 3, panel: null, tabs: [{ id: 3, url: 'about:blank', home: true }] });
    await until(() => evaluate('document.querySelector("#engine")?.value === "Bing"'));
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#engine option"), item => item.value)'),
      ['Bing', 'Google', 'ChatGPT', '豆包']);
    await evaluate('document.querySelector("#engine-reset").click()');
    await until(() => evaluate('document.querySelector("#engine").value === "Google" && document.querySelector("#engine").length === 5'));
    await evaluate('document.querySelector("#engine-add").click()');
    await until(() => evaluate('Boolean(document.querySelector("#engine-form"))'));
    await evaluate(`{
      const form = document.querySelector('#engine-form');
      const [name, template] = form.querySelectorAll('input');
      name.value = 'Example';
      name.dispatchEvent(new Event('input', { bubbles: true }));
      template.value = 'https://example.com/search?q={query}';
      template.dispatchEvent(new Event('input', { bubbles: true }));
      form.requestSubmit();
    }`);
    await until(() => evaluate('Boolean(document.querySelector(\'[aria-label="编辑 Example"]\'))'));
    await evaluate('document.querySelector(\'[aria-label="编辑 Example"]\').click()');
    await until(() => evaluate('Boolean(document.querySelector("#engine-form"))'));
    await evaluate(`{
      const form = document.querySelector('#engine-form');
      const [, template] = form.querySelectorAll('input');
      template.value = 'https://example.com/find?term={query}';
      template.dispatchEvent(new Event('input', { bubbles: true }));
      form.requestSubmit();
    }`);
    await until(() => evaluate('!document.querySelector("#engine-form")'));
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#engine option"), item => item.value)'),
      ['Google', 'Bing', 'Example', 'ChatGPT', 'DeepSeek', '豆包']);
    await evaluate(`{
      const select = document.querySelector('#engine');
      select.value = 'Example';
      select.dispatchEvent(new Event('change'));
      const input = document.querySelector('#address');
      input.focus();
      input.value = 'weather';
      input.form.requestSubmit();
    }`);
    await until(() => submitted.length === 4);
    assert.deepEqual(submitted[3], {
      engine: {
        id: (await evaluate('JSON.parse(localStorage.getItem("petrel.enginePreferences")).engines.find(item => item.name === "Example").id')),
        name: 'Example', kind: 'search',
        template: 'https://example.com/find?term={query}',
      },
      input: 'weather',
    });
    const measureTabs = async count => {
      const tabs = Array.from({ length: count }, (_, i) => ({ id: i + 1, title: '标签页 ' + (i + 1), url: 'about:blank', home: true }));
      owner.webContents.send('browser:state', { active: count, tabs });
      await until(() => evaluate(`document.querySelectorAll('#tabs .tab').length === ${count}`));
      return evaluate(`{
        const tab = document.querySelector('.tab.active');
        const icon = tab.querySelector('.tab-favicon').getBoundingClientRect();
        const rect = tab.getBoundingClientRect();
        const strip = document.querySelector('#tabs').getBoundingClientRect();
        ({
          width: rect.width,
          title: tab.querySelector('.tab-title span').offsetWidth > 0,
          close: tab.querySelector('.tab-close').offsetWidth > 0,
          centered: Math.abs(icon.left + icon.width / 2 - rect.left - rect.width / 2) < 1,
          visible: icon.width === 16 && icon.left >= strip.left && icon.right <= strip.right,
        });
      }`);
    };
    assert.equal((await measureTabs(1)).width, 240);
    const medium = await measureTabs(4);
    assert.ok(medium.width < 240 && medium.title && medium.close);
    assert.deepEqual(await measureTabs(40), { width: 32, title: false, close: false, centered: true, visible: true });
    assert.equal((await measureTabs(1)).close, true);
  } finally {
    controls.close('dismiss');
    ipcMain.off('browser:action', onAction);
    other.destroy();
    owner.destroy();
    history.close();
  }
  assert.equal(ipcMain.listenerCount('address:command'), listeners);
  assert.equal(nativeTheme.listenerCount('updated'), themeListeners);
  console.log('地址建议截图：' + path.join(directory, 'address-suggestions.png'));
  console.log('地址建议的 SQLite 匹配、中文标题、去重、菜单入口、键盘选择、Enter、Esc、中文输入法、焦点、窗口边界、IPC 来源校验及清理集成测试通过');
}

const timer = setTimeout(() => { console.error('地址建议集成测试超时'); app.exit(1); }, 20000);
run().then(() => { clearTimeout(timer); app.exit(0); }, error => { console.error(error); app.exit(1); });
