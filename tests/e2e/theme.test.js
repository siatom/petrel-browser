const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, nativeTheme, ipcMain } = require('electron');

app.disableHardwareAcceleration();

async function until(read) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await read()) return;
    await delay(30);
  }
  throw new Error('等待主题更新超时');
}

async function checkTheme(directory, expected, target) {
  app.setPath('userData', directory);
  app.setPath('sessionData', directory);
  const { buildThemeMenu, buildToolsMenu } = require('../../src/main');
  await app.whenReady();
  let window;
  await until(() => { window = BrowserWindow.getAllWindows()[0]; return window; });
  const ui = window.webContents;
  window.show();
  window.focus();
  ui.setBackgroundThrottling(false);
  const evaluate = script => ui.executeJavaScript(script);
  await until(() => evaluate('Boolean(window.browser && document.querySelector(".tab.active"))'));
  assert.equal(nativeTheme.themeSource, expected);
  await until(() => evaluate(`document.querySelector('#theme').dataset.mode === ${JSON.stringify(expected)}`));
  assert.equal(await evaluate('Boolean(document.querySelector(".top .brand"))'), false);
  assert.equal(buildThemeMenu().getMenuItemById('theme-' + expected).checked, true);
  const bounds = await evaluate(`(() => {
    const button = document.querySelector('#theme').getBoundingClientRect();
    const add = document.querySelector('#new').getBoundingClientRect();
    return {left: button.left, right: button.right, top: button.top, bottom: button.bottom, addRight: add.right, width: innerWidth};
  })()`);
  assert.ok(bounds.left >= bounds.addRight && bounds.left > bounds.width / 2);
  assert.ok(bounds.top >= 0 && bounds.bottom <= 44 && bounds.right <= bounds.width - 140);
  let menuRequested = false;
  const observe = (_event, action) => { if (action === 'theme-menu') menuRequested = true; };
  ipcMain.on('browser:action', observe);
  try {
    await evaluate('document.querySelector("#theme").click()');
    await until(() => menuRequested);
    buildThemeMenu().closePopup(window);
    ui.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    ui.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  } finally {
    ipcMain.off('browser:action', observe);
  }
  const readColors = () => evaluate(`({
    background: getComputedStyle(document.documentElement).backgroundColor,
    foreground: getComputedStyle(document.documentElement).color,
    dark: matchMedia('(prefers-color-scheme: dark)').matches,
    mode: document.querySelector('#theme').dataset.mode,
    theme: document.documentElement.dataset.theme,
    visibleIcons: Array.from(document.querySelectorAll('#theme svg')).filter(icon => getComputedStyle(icon).display !== 'none').length
  })`);
  for (const mode of ['dark', 'light', 'system']) {
    const menu = buildThemeMenu();
    menu.getMenuItemById('theme-' + mode).click({}, window, ui);
    await until(() => evaluate(`document.querySelector('#theme').dataset.mode === ${JSON.stringify(mode)}`));
    assert.equal(nativeTheme.themeSource, mode);
    assert.equal(await fs.readFile(path.join(directory, 'theme-mode'), 'utf8'), mode);
    const dark = nativeTheme.shouldUseDarkColors;
    await until(() => evaluate(`document.documentElement.dataset.theme === '${dark ? 'dark' : 'light'}'`));
    const colors = await readColors();
    assert.equal(colors.background, dark ? 'rgb(29, 35, 32)' : 'rgb(245, 244, 238)');
    assert.equal(colors.foreground, dark ? 'rgb(228, 235, 228)' : 'rgb(37, 46, 37)');
    assert.equal(colors.dark, dark);
    assert.equal(colors.visibleIcons, 1);
    if (mode !== 'system') {
      await delay(100);
      await fs.writeFile(path.join(directory, 'theme-' + mode + '.png'), (await ui.capturePage()).toPNG());
    }
  }
  nativeTheme.themeSource = 'dark';
  await until(() => evaluate('document.documentElement.dataset.theme === "dark"'));
  nativeTheme.themeSource = 'system';
  await until(async () => (await readColors()).dark === nativeTheme.shouldUseDarkColors);
  buildThemeMenu().getMenuItemById('theme-dark').click({}, window, ui);
  await until(() => evaluate('document.documentElement.dataset.theme === "dark"'));
  const tools = buildToolsMenu();
  for (const [name, selector] of [['translation', '.translation-card'], ['passwords', '#password-form'], ['bookmarks', '#bookmark-panel'], ['downloads', '#download-panel'], ['history', '#history-panel']]) {
    tools.getMenuItemById(name).click({}, window, ui);
    await until(() => evaluate(`!document.querySelector('#${name === 'downloads' ? 'download' : name === 'passwords' ? 'password' : name === 'bookmarks' ? 'bookmark' : name}-panel').hidden`));
    assert.equal(await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).color`), 'rgb(228, 235, 228)');
  }
  await evaluate('window.browser.act("theme-set", "invalid")');
  await delay(50);
  assert.equal(nativeTheme.themeSource, 'dark');
  buildThemeMenu().getMenuItemById('theme-' + target).click({}, window, ui);
  await until(() => evaluate(`document.querySelector('#theme').dataset.mode === ${JSON.stringify(target)}`));
  assert.equal(await fs.readFile(path.join(directory, 'theme-mode'), 'utf8'), target);
}

async function run() {
  if (process.argv[2] === '--case') {
    await checkTheme(process.argv[3], process.argv[4], process.argv[5]);
    return;
  }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'petrel-theme-'));
  await app.whenReady();
  for (const [expected, target] of [['system', 'dark'], ['dark', 'light'], ['light', 'system']]) {
    await promisify(execFile)(process.execPath, [__filename, '--case', directory, expected, target], { windowsHide: true, timeout: 30000 });
  }
  await fs.writeFile(path.join(directory, 'theme-mode'), 'invalid');
  await promisify(execFile)(process.execPath, [__filename, '--case', directory, 'system', 'system'], { windowsHide: true, timeout: 30000 });
  console.log('通过主题切换、系统主题响应、内部页面配色、设置保存及重启恢复验证');
  console.log('主题截图：' + directory);
}

run().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
