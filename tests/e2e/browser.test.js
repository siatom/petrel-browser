const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, webContents } = require('electron');
const { transfer } = require('../../src/main/downloads');

const data = randomBytes(9 * 1024 * 1024);
const ranges = new Set();
let rangeRequests = 0;
let peakRanges = 0;
let nativeRequests = 0;
let pageIcon = '';
const server = http.createServer(async (request, response) => {
  if (request.url === '/login' || request.url === '/signed-in') {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(request.url === '/login' ? `<title>Petrel Login</title>
      <form method="post" action="/signed-in"><input name="user" autocomplete="username">
      <input name="password" type="password" autocomplete="current-password"><button>登录</button></form>`
      : '<title>Petrel Signed In</title>');
    return;
  }
  if (request.url === '/context') {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><style>body{margin:0}.target{display:block;width:180px;height:40px}</style>
      <a class="target" href="/next"><img width="40" height="40" src="/pixel.svg"></a>
      <video class="target" muted></video><audio class="target" controls src="/tone.wav"></audio>
      <input class="target" value="文本"><span id="selection" class="target">可搜索文本</span>
      <canvas width="32" height="32" hidden></canvas>`);
    return;
  }
  if (request.url === '/tone.wav') {
    const header = Buffer.from('52494646641f000057415645666d74201000000001000100401f0000401f00000100080064617461401f0000', 'hex');
    response.setHeader('content-type', 'audio/wav');
    response.end(Buffer.concat([header, Buffer.alloc(8000, 128)]));
    return;
  }
  if (request.url === '/pixel.svg') {
    response.setHeader('content-type', 'image/svg+xml');
    response.end('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="green"/></svg>');
    return;
  }
  if (request.url === '/redirect') {
    response.writeHead(302, { Location: '/articles?view=list#recent' });
    response.end();
    return;
  }
  if (request.url === '/articles?view=list') {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<title>Articles</title><link rel="icon" href="/pixel.svg">');
    return;
  }
  if (request.url === '/' || request.url === '/next') {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(request.url === '/' ? pageIcon + '<title>Petrel E2E</title><a href="/next">下一页</a>' : '<title>下一页</title>');
    return;
  }
  const nativeOnly = request.url === '/native';
  const split = request.url !== '/single' && !nativeOnly;
  if (!request.headers.cookie?.includes('logged_in=yes')) {
    response.writeHead(401);
    response.end();
    return;
  }
  const range = split && /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Number(range[2]) : data.length - 1;
  if (split) response.setHeader('accept-ranges', 'bytes');
  if (nativeOnly && ++nativeRequests > 1) {
    response.writeHead(403);
    response.end();
    return;
  }
  if (request.url === '/browser' || nativeOnly) {
    response.setHeader('content-type', 'application/octet-stream');
    response.setHeader('content-disposition', 'attachment; filename="' + (nativeOnly ? 'native' : 'browser') + '.bin"');
  }
  if (range) {
    ranges.add(start);
    rangeRequests++;
    peakRanges = Math.max(peakRanges, rangeRequests);
    response.on('close', () => rangeRequests--);
    response.setHeader('content-range', 'bytes ' + start + '-' + end + '/' + data.length);
  }
  response.writeHead(range ? 206 : 200, { 'content-length': end - start + 1 });
  for (let offset = start; offset <= end && !response.destroyed; offset += 64 * 1024) {
    response.write(data.subarray(offset, Math.min(end + 1, offset + 64 * 1024)));
    await delay(request.url === '/slow' || request.url === '/split' ? 125 : split ? 90 : 5);
  }
  response.end();
});

async function until(read) {
  for (let index = 0; index < 300; index++) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  throw new Error('等待浏览器状态超时');
}

function confirmWindowsFileDialog() {
  const command = `
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $scope = [Windows.Automation.TreeScope]
    $element = [Windows.Automation.AutomationElement]
    Add-Type -Namespace Petrel -Name Native -MemberDefinition '
      [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    '
    $button = [Windows.Automation.AndCondition]::new(
      [Windows.Automation.PropertyCondition]::new($element::ProcessIdProperty, ${process.pid}),
      [Windows.Automation.PropertyCondition]::new($element::AutomationIdProperty, '1'),
      [Windows.Automation.PropertyCondition]::new($element::ClassNameProperty, 'Button')
    )
    for ($i = 0; $i -lt 100; $i++) {
      $save = $element::RootElement.FindFirst($scope::Descendants, $button)
      if ($save -and [Petrel.Native]::PostMessage($save.Current.NativeWindowHandle, 0xF5, 0, 0)) {
        exit 0
      }
      Start-Sleep -Milliseconds 100
    }
    exit 1
  `;
  return promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, timeout: 15000 });
}

async function checkContextMenus(origin, buildPageMenu) {
  const window = new BrowserWindow({ width: 440, height: 340, alwaysOnTop: true });
  const page = window.webContents;
  async function itemsAt(y) {
    let params;
    const capture = (_event, target) => { params = target; };
    page.on('context-menu', capture);
    try {
      for (let attempt = 0; attempt < 8 && !params; attempt++) {
        window.focus();
        page.focus();
        page.sendInputEvent({ type: 'mouseMove', x: 15, y });
        await delay(50);
        page.sendInputEvent({ type: 'mouseDown', button: 'right', x: 15, y, clickCount: 1 });
        await delay(50);
        page.sendInputEvent({ type: 'mouseUp', button: 'right', x: 15, y, clickCount: 1 });
        await delay(200);
      }
      assert.ok(params, '网页未在 y=' + y + ' 处触发右键菜单');
      return buildPageMenu(page, params).items;
    } finally {
      page.off('context-menu', capture);
    }
  }
  try {
    await page.loadURL(origin + '/context');
    await page.executeJavaScript(`{
      const canvas = document.querySelector('canvas');
      canvas.getContext('2d').fillRect(0, 0, 32, 32);
      document.querySelector('video').srcObject = canvas.captureStream();
    }`);
    await until(() => page.executeJavaScript('document.querySelector("video").readyState >= 2'));
    window.focus();
    page.focus();
    await delay(250);
    const image = await itemsAt(15);
    assert.ok(image.some(item => item.label === '复制图片地址'));
    assert.ok(image.some(item => item.label === '复制链接地址'));
    assert.ok(!image.some(item => item.label === '重新加载'));

    const video = await itemsAt(55);
    assert.ok(video.some(item => item.label === '播放视频' || item.label === '暂停视频'));
    const loop = video.find(item => item.label === '循环播放');
    assert.equal(loop.checked, false);
    loop.click({}, window, page);
    await until(() => page.executeJavaScript('document.querySelector("video").loop'));

    const audio = await itemsAt(95);
    assert.ok(audio.some(item => item.label === '复制音频地址'));
    assert.ok(audio.some(item => item.label === '播放音频'));

    const input = await itemsAt(135);
    assert.ok(input.some(item => item.label === '粘贴'));
    assert.ok(!input.some(item => item.label === '循环播放'));
    await page.executeJavaScript(`{
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('#selection'));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }`);
    const selection = await itemsAt(174);
    assert.ok(selection.some(item => item.label === '在新标签页中搜索选中文字'));
    await page.executeJavaScript('getSelection().removeAllRanges()');
    const blank = await itemsAt(250);
    assert.ok(blank.some(item => item.label === '重新加载'));
  } finally {
    window.destroy();
  }
}

async function run(directory) {
  app.setPath('userData', directory);
  app.setPath('sessionData', directory);
  app.setPath('downloads', directory);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const favicon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await fs.writeFile(path.join(directory, 'bookmarks.json'), JSON.stringify([{ url: origin + '/', title: '已保存', favicon }]));
  const { buildPageMenu, buildToolsMenu, buildTabMenu, buildBookmarkMenu } = require('../../src/main');
  await app.whenReady();
  const window = await until(() => BrowserWindow.getAllWindows()[0]);
  const ui = window.webContents;
  const evaluate = script => ui.executeJavaScript(script);
  const tools = buildToolsMenu();
  const chooseTool = id => tools.getMenuItemById(id).click({}, window, ui);
  await until(() => evaluate('Boolean(window.browser && document.querySelector(".tab.active"))'));
  assert.deepEqual(tools.items.slice(0, 4).map(item => item.label), ['密码', '书签', '下载', '历史记录']);
  assert.ok(tools.items.filter(item => item.type !== 'separator').every(item => !item.icon.isEmpty()));
  assert.ok(tools.getMenuItemById('passwords').accelerator.includes('Shift+P'));
  assert.equal(tools.getMenuItemById('translation').label, '翻译');
  assert.equal(tools.getMenuItemById('ai').label, 'AI');
  assert.equal(tools.getMenuItemById('ai').accelerator, 'CommandOrControl+Shift+A');
  assert.equal(tools.getMenuItemById('translation').accelerator, 'CommandOrControl+Shift+Y');
  assert.equal(await evaluate('document.querySelector("#bookmark-bar").hidden'), false);
  await evaluate('window.browser.act("navigate", ' + JSON.stringify(origin) + ')');
  const page = await until(() => webContents.getAllWebContents().find(contents => contents.getTitle() === 'Petrel E2E'));
  await until(() => evaluate('document.querySelector("#bookmark-bar").hidden'));
  chooseTool('bookmark-bar-always');
  await until(() => evaluate('!document.querySelector("#bookmark-bar").hidden'));
  assert.equal(await fs.readFile(path.join(directory, 'bookmark-bar-mode'), 'utf8'), 'always');
  assert.equal(await page.executeJavaScript('typeof require'), 'undefined');
  assert.equal(await page.executeJavaScript('typeof window.browser'), 'undefined');
  if (process.argv.includes('--translation-only')) {
    await require('./translation.test').checkTranslation({ directory, ui, chooseTool, until, origin });
    return;
  }
  if (process.argv.includes('--browser-actions-only')) {
    await require('./browser-actions.test').checkBrowserActions({ ui, window, until, origin, buildTabMenu, buildBookmarkMenu });
    return;
  }
  if (process.argv.includes('--internal-pages-only')) {
    await require('./internal-pages.test').checkInternalPages({ ui, window, until, origin, chooseTool, buildTabMenu });
    return;
  }
  await page.executeJavaScript('document.querySelector("a").click()', true);
  await until(() => page.getTitle() === '下一页');
  await until(() => evaluate('!document.querySelector("#back").disabled'));
  await evaluate('document.querySelector("#back").click()');
  await until(() => page.getTitle() === 'Petrel E2E');
  chooseTool('history');
  await until(() => evaluate('document.querySelectorAll(".history-row").length === 2'));
  const { openHistory } = require('../../src/main/history');
  const savedHistory = openHistory(path.join(directory, 'history.sqlite'));
  try {
    assert.deepEqual(savedHistory.list('下一页', 0).rows.map(row => row.url), [origin + '/next']);
  } finally {
    savedHistory.close();
  }
  await evaluate(`{
    const input = document.querySelector('#history-search');
    input.value = '下一页';
    input.dispatchEvent(new Event('input'));
  }`);
  await until(() => evaluate('document.querySelectorAll(".history-row").length === 1'));
  await evaluate('document.querySelector(".history-row .bookmark-title").click()');
  await until(() => page.getTitle() === '下一页');
  chooseTool('history');
  await until(() => evaluate('document.querySelector(".history-row .bookmark-title")?.textContent === "下一页"'));
  await evaluate('document.querySelector(".history-row button:last-child").click()');
  await until(() => evaluate('document.querySelector("#history-empty").textContent === "没有匹配的历史记录" && !document.querySelector("#history-empty").hidden'));
  await evaluate(`{
    const input = document.querySelector('#history-search');
    input.value = '';
    input.dispatchEvent(new Event('input'));
  }`);
  await until(() => evaluate('document.querySelector(".history-row .bookmark-title")?.textContent === "Petrel E2E"'));
  await evaluate('document.querySelector(".history-row .bookmark-title").click()');
  await until(() => page.getTitle() === 'Petrel E2E');
  await until(() => evaluate('!document.querySelector("#bookmark-toggle").disabled'));
  assert.equal(await evaluate('document.querySelector(".bookmark-favicon").src'), favicon);
  await evaluate('document.querySelector("#bookmark-toggle").click()');
  await until(() => evaluate('document.querySelector("#bookmark-toggle").getAttribute("aria-pressed") === "false"'));
  await evaluate('document.querySelector("#bookmark-toggle").click()');
  await until(() => evaluate('document.querySelector("#bookmark-toggle").getAttribute("aria-pressed") === "true"'));
  chooseTool('bookmarks');
  await until(() => evaluate('document.querySelector(".bookmark-title")?.textContent === "Petrel E2E"'));
  await evaluate(`Array.from(document.querySelectorAll('.bookmark-row button')).find(button => button.textContent === '编辑').click();
    document.querySelector('.bookmark-editor input').value = '本地测试页';
    document.querySelector('.bookmark-row form').requestSubmit()`);
  await until(() => evaluate('document.querySelector(".bookmark-title")?.textContent === "本地测试页"'));
  assert.equal(await evaluate('document.querySelector(".bookmark-shortcut").textContent'), '本地测试页');
  const savedBookmarks = JSON.parse(await fs.readFile(path.join(directory, 'bookmarks.json'), 'utf8'));
  const exportedPage = { url: origin + '/', title: '本地测试页' };
  assert.deepEqual(savedBookmarks, [{ ...exportedPage, favicon }]);
  const { importBookmarks, exportBookmarks } = require('../../src/main/bookmark-html');
  const normalize = value => /^https?:/.test(value) ? new URL(value).href : null;
  assert.deepEqual(await importBookmarks(`<A HREF="${origin}" ICON="${favicon}">图标</A>
    <A HREF="${origin}/next" ICON="http://[">链接</A>`, normalize), [
    { url: origin + '/', title: '图标', favicon }, { url: origin + '/next', title: '链接' },
  ]);
  const toolbar = await importBookmarks(`
    <DL><p><DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
      <DL><p><DT><A HREF="${origin}/toolbar">工具</A>
      <DT><H3>资料</H3><DL><p><DT><A HREF="${origin}/nested">文件</A></DL></DL>
    <DT><H3>书签栏</H3><DL><p><DT><A HREF="${origin}/ordinary">普通文件夹</A></DL>
    </DL>`, normalize);
  assert.equal(toolbar.filter(item => item.title === '书签栏').length, 1);
  assert.equal(toolbar.find(item => item.url === origin + '/toolbar').parentId, undefined);
  assert.equal(toolbar.find(item => item.title === '资料').parentId, undefined);
  assert.equal(toolbar.find(item => item.url === origin + '/nested').parentId, toolbar.find(item => item.title === '资料').id);
  const html = exportBookmarks([...savedBookmarks, { url: origin + '/next?a=1&b=2', title: '<文本> & "链接"' }]);
  assert.deepEqual(await importBookmarks(html, normalize), [
    exportedPage, { url: origin + '/next?a=1&b=2', title: '<文本> & "链接"' },
  ]);
  if (process.platform === 'win32') {
    const confirmation = confirmWindowsFileDialog();
    await evaluate('document.querySelector("#bookmark-export").click()');
    await confirmation;
    await until(() => evaluate('document.querySelector("#bookmark-message").textContent === "书签已导出。"'));
    const exported = await fs.readFile(path.join(directory, 'petrel-bookmarks.html'), 'utf8');
    assert.deepEqual(await importBookmarks(exported, normalize), [exportedPage]);
  }
  pageIcon = '<link rel="icon" href="/pixel.svg">';
  await evaluate('document.querySelector(".bookmark-title").click()');
  await until(() => evaluate('document.querySelector("#bookmark-panel").hidden'));
  page.reload();
  await until(() => evaluate('document.querySelector(".bookmark-favicon").src.startsWith("data:image/svg+xml;base64,")'));
  await page.executeJavaScript(`document.querySelector('link[rel=icon]').href = ${JSON.stringify(favicon)}`);
  await until(async () => await evaluate('document.querySelector(".bookmark-favicon").src') === favicon);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, 'bookmarks.json'), 'utf8')), savedBookmarks);
  chooseTool('bookmark-bar-home');
  await until(() => evaluate('document.querySelector("#bookmark-bar").hidden'));
  await evaluate('document.querySelector("#new").click()');
  await until(() => evaluate('document.querySelectorAll(".tab").length === 2'));
  assert.equal(await evaluate('document.querySelector("#home").hidden'), false);
  await until(() => evaluate('!document.querySelector("#bookmark-bar").hidden'));
  chooseTool('downloads');
  await until(() => evaluate('!document.querySelector("#download-panel").hidden'));

  if (process.platform === 'win32') {
    await page.session.cookies.set({ url: origin, name: 'logged_in', value: 'yes' });
    for (const [name, engine] of [['browser', 'aria2c'], ['native', 'Chromium']]) {
      const confirmation = confirmWindowsFileDialog();
      const click = page.executeJavaScript(`{
        const link = document.createElement('a');
        link.href = '/${name}';
        document.body.append(link);
        link.click();
      }`, true);
      await Promise.all([confirmation, click]);
      await until(() => evaluate(`
        Array.from(document.querySelectorAll('.download-row')).some(row => {
          const progress = row.querySelector('progress');
          return row.querySelector('strong').textContent === '${name}.bin' &&
            row.textContent.includes('${engine}') && progress?.value > 0 &&
            /^[1-9]\\d*(?:\\.\\d+)? (?:[KMG]i)?B\\/s$/.test(row.querySelector('.download-speed')?.textContent) &&
            row.querySelector('.download-metrics').textContent.includes(progress.value + '%');
        })
      `));
      await until(() => evaluate(`
        Array.from(document.querySelectorAll('.download-row')).some(row =>
          row.querySelector('strong').textContent === '${name}.bin' &&
          row.textContent.includes('已完成') && row.textContent.includes('${engine}'))
      `));
      assert.deepEqual(await fs.readFile(path.join(directory, name + '.bin')), data);
    }
    assert.ok(nativeRequests > 1);
  }

  const options = {
    expectedSize: data.length, mimeType: 'application/octet-stream',
    cookies: [{ domain: '127.0.0.1', hostOnly: true, path: '/', name: 'logged_in', value: 'yes' }],
    userAgent: 'Petrel E2E', progress: () => {},
  };
  const splitFile = path.join(directory, 'split.bin');
  const progress = [];
  await transfer({ ...options, url: origin + '/split', destination: splitFile, signal: new AbortController().signal,
    progress: sample => progress.push(sample) });
  assert.deepEqual(await fs.readFile(splitFile), data);
  assert.ok(ranges.size > 1 && peakRanges > 1, '服务器须同时收到多个不同的 Range 请求');
  assert.ok(progress.some(({ received, total, connections, speed }) =>
    received > 0 && received < total && connections > 1 && speed > 0), '须报告多连接下载进度和速度');

  const singleFile = path.join(directory, 'single.bin');
  await transfer({ ...options, url: origin + '/single', destination: singleFile, signal: new AbortController().signal });
  assert.deepEqual(await fs.readFile(singleFile), data);

  const controller = new AbortController();
  const cancelledFile = path.join(directory, 'cancelled.bin');
  const cancelled = transfer({ ...options, url: origin + '/slow', destination: cancelledFile, signal: controller.signal,
    progress: () => controller.abort() });
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.ok(!(await fs.readdir(directory)).some(name => name === 'cancelled.bin' || name.startsWith('.petrel-')));
  await until(() => rangeRequests === 0);
  if (process.platform === 'win32') {
    const { openPasswords } = require('../../src/main/passwords');
    const file = path.join(directory, 'passwords.bin');
    await evaluate('window.browser.act("navigate", ' + JSON.stringify(origin + '/login') + ')');
    const login = await until(() => webContents.getAllWebContents().find(contents => contents.getTitle() === 'Petrel Login'));
    await login.executeJavaScript(`
      document.querySelector('[name=user]').value = 'demo-user';
      document.querySelector('[name=password]').value = 'fixture-password';
      document.querySelector('form button').click();
    `, true);
    await until(() => evaluate('!document.querySelector("#password-offer").hidden'));
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
    await evaluate('document.querySelector("#password-accept").click()');
    ui.focus();
    ui.sendInputEvent({ type: 'keyDown', keyCode: 'P', modifiers: ['control', 'shift'] });
    ui.sendInputEvent({ type: 'keyUp', keyCode: 'P', modifiers: ['control', 'shift'] });
    await until(() => evaluate('document.querySelector(".password-row")?.textContent.includes("demo-user")'));
    await evaluate(`const search = document.querySelector('#password-search');
      search.value = 'missing-user';
      search.dispatchEvent(new Event('input'))`);
    await until(() => evaluate('document.querySelector("#password-empty").textContent === "没有匹配的密码"'));
    await evaluate(`document.querySelector('#password-search').value = '';
      document.querySelector('#password-search').dispatchEvent(new Event('input'))`);
    const vault = await openPasswords(file);
    const [credential] = vault.list();
    assert.equal(vault.read(credential.id), 'fixture-password');
    assert.ok(!(await fs.readFile(file)).includes(Buffer.from('fixture-password')));
    await evaluate(`Array.from(document.querySelectorAll('.password-row button')).find(button => button.textContent === '查看').click()`);
    await until(() => evaluate('document.querySelector(".password-row input")?.value === "fixture-password"'));
    await evaluate(`Array.from(document.querySelectorAll('.password-row button')).find(button => button.textContent === '编辑').click()`);
    await until(() => evaluate('!document.querySelector("#password-form").hidden'));
    await evaluate(`document.querySelector('#password-value').value = 'updated-fixture';
      document.querySelector('#password-form').requestSubmit()`);
    await until(() => evaluate('document.querySelector("#password-form").hidden'));
    assert.equal((await openPasswords(file)).read(credential.id), 'updated-fixture');
    await evaluate(`Array.from(document.querySelectorAll('.password-row button')).find(button => button.textContent === '删除').click()`);
    await until(() => evaluate('!document.querySelector("#password-empty").hidden'));
    assert.deepEqual((await openPasswords(file)).list(), []);
  }
  await checkContextMenus(origin, buildPageMenu);
  await evaluate('window.browser.act("navigate", ' + JSON.stringify(origin + '/next') + ')');
  await until(() => evaluate('document.querySelector("#address").value.endsWith("/next")'));
  await evaluate('document.querySelector("#bookmark-toggle").click()');
  await until(() => evaluate('document.querySelectorAll(".bookmark-shortcut").length === 2'));
  await evaluate('window.browser.act("navigate", ' + JSON.stringify(origin + '/redirect') + ')');
  await until(() => evaluate('document.querySelector("#address").value.endsWith("/articles?view=list#recent")'));
  await until(() => evaluate(`document.querySelectorAll('.bookmark-favicon[src^="data:image/svg+xml;base64,"]').length === 2`));
  const updated = JSON.parse(await fs.readFile(path.join(directory, 'bookmarks.json'), 'utf8'));
  assert.deepEqual(updated.map(item => item.url), [origin + '/next', origin + '/']);
  assert.ok(updated.every(item => item.favicon.startsWith('data:image/svg+xml;base64,')));
  chooseTool('bookmarks');
  await until(() => evaluate('document.querySelectorAll("#bookmark-list .bookmark-row").length === 2'));
  async function addFolder(name) {
    await evaluate(`document.querySelector('#bookmark-folder-add').click();
      document.querySelector('#bookmark-folder-name').value = ${JSON.stringify(name)};
      document.querySelector('#bookmark-folder-form').requestSubmit()`);
    await until(() => evaluate(`
      Array.from(document.querySelectorAll('#bookmark-list .bookmark-row .bookmark-folder')).some(item => item.textContent === ${JSON.stringify(name)})
    `));
  }
  await addFolder('工作');
  await evaluate('document.querySelector("#bookmark-list .bookmark-row .bookmark-folder").click()');
  await addFolder('资料');
  await evaluate('document.querySelector("#bookmark-path button").click()');
  await evaluate(`Array.from(document.querySelectorAll('#bookmark-list .bookmark-row')).filter(row => !row.querySelector('.bookmark-folder'))
    .forEach(row => row.querySelector('.bookmark-check').click());
    document.querySelector('#bookmark-bulk-move').click()`);
  assert.equal(await evaluate('document.querySelector("#bookmark-selection-count").textContent'), '已选择 2 项');
  await evaluate(`const destination = document.querySelector('#bookmark-destination');
    destination.value = Array.from(destination.options).find(option => option.textContent === '工作 / 资料').value;
    document.querySelector('#bookmark-move-form').requestSubmit()`);
  await until(() => evaluate('document.querySelectorAll("#bookmark-list .bookmark-row").length === 1'));
  await evaluate('document.querySelector("#bookmark-list .bookmark-row .bookmark-folder").click()');
  await evaluate('document.querySelector("#bookmark-list .bookmark-row .bookmark-folder").click()');
  await until(() => evaluate('document.querySelectorAll("#bookmark-list .bookmark-row").length === 2'));
  await evaluate(`Array.from(document.querySelectorAll('#bookmark-list .bookmark-row button')).find(button => button.textContent === '编辑').click();
    document.querySelector('.bookmark-editor input[type=url]').value = ${JSON.stringify(origin + '/next#edited')};
    document.querySelector('.bookmark-editor').requestSubmit()`);
  await until(() => evaluate('document.querySelector("#bookmark-list").textContent.includes("#edited")'));
  const tree = JSON.parse(await fs.readFile(path.join(directory, 'bookmarks.json'), 'utf8'));
  const folderId = tree.find(item => item.title === '工作').id;
  const popupWindow = () => BrowserWindow.getAllWindows().find(win => !win.isDestroyed() && win.webContents.getURL().endsWith('/bookmark-popup.html'));
  async function openFolderMenu(trigger) {
    const previous = popupWindow();
    if (previous) {
      previous.close();
      await until(() => previous.isDestroyed());
    }
    await evaluate(trigger);
    const popup = await until(() => popupWindow());
    await until(() => popup.webContents.executeJavaScript('Boolean(document.querySelector(".bookmark-menu"))').catch(() => false));
    return popup;
  }
  async function closeFolderMenu(popup) {
    if (popup.isDestroyed()) return;
    popup.close();
    await until(() => popup.isDestroyed());
  }
  async function expandFolder(popup, click) {
    const depth = await popup.webContents.executeJavaScript('document.querySelectorAll(".bookmark-menu").length');
    await popup.webContents.executeJavaScript(click);
    await until(() => popup.webContents.executeJavaScript(`document.querySelectorAll(".bookmark-menu").length === ${depth + 1}`));
    return depth;
  }
  const panelIcons = (popup, panel) => popup.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('.bookmark-menu')[${panel}].querySelectorAll('button img'), image => image.getAttribute('src'))`);
  async function nestedIcons() {
    const popup = await openFolderMenu(`document.querySelector('.bookmark-shortcut[data-key=${JSON.stringify(folderId)}]').click()`);
    try {
      const panel = await expandFolder(popup, `document.querySelectorAll('.bookmark-menu')[0].querySelector('button[aria-haspopup="menu"]').click()`);
      return await panelIcons(popup, panel);
    } finally {
      await closeFolderMenu(popup);
    }
  }
  chooseTool('bookmark-bar-always');
  const before = await nestedIcons();
  assert.equal(before.length, 2);
  const article = webContents.getAllWebContents().find(contents => contents.getTitle() === 'Articles');
  await article.executeJavaScript(`document.querySelector('link[rel=icon]').href = ${JSON.stringify(favicon)}`);
  await until(async () => {
    const icons = await nestedIcons();
    return icons.length === 2 && icons.every((icon, index) => icon !== before[index] && icon.startsWith('data:image/png;base64,'));
  });
  const bounds = window.getBounds();
  await evaluate(`for (let i = 0; i < 6; i++) window.browser.act('bookmark-folder-add', { title: '窗口宽度测试文件夹编号' + i })`);
  await until(() => evaluate('document.querySelectorAll(".bookmark-shortcut").length === 7'));
  window.setSize(700, bounds.height);
  await until(() => evaluate('!document.querySelector("#bookmark-more").hidden'));
  const start = await evaluate('Number(document.querySelector("#bookmark-more").dataset.start)');
  assert.ok(start > 0 && start < 7);
  const overflow = await openFolderMenu('document.querySelector("#bookmark-more").click()');
  let overflowNested;
  try {
    const labels = await overflow.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('.bookmark-menu')[0].querySelectorAll('.menu-label'), label => label.textContent)`);
    assert.deepEqual(labels, await evaluate(`Array.from(document.querySelectorAll('.bookmark-shortcut')).filter(el => !el.checkVisibility({ visibilityProperty: true })).map(el => el.title)`));
    const panel = await expandFolder(overflow, `Array.from(document.querySelectorAll('.bookmark-menu')[0].children).at(-1).click()`);
    const nestedPanel = await expandFolder(overflow, `document.querySelectorAll('.bookmark-menu')[${panel}].querySelector('button[aria-haspopup="menu"]').click()`);
    overflowNested = await panelIcons(overflow, nestedPanel);
  } finally {
    await closeFolderMenu(overflow);
  }
  assert.deepEqual(overflowNested, await nestedIcons());
  window.setBounds(bounds);
  await until(() => evaluate('document.querySelector("#bookmark-more").hidden'));
  await evaluate(`window.browser.act('bookmark-delete-many', { keys: bookmarks.filter(item => item.title.startsWith('窗口宽度测试文件夹编号')).map(item => item.id) })`);
  await until(() => evaluate('document.querySelectorAll(".bookmark-shortcut").length === 1'));
  chooseTool('bookmark-bar-home');
  const parsedTree = await importBookmarks(exportBookmarks(tree), normalize);
  const work = parsedTree.find(item => item.title === '工作');
  const resources = parsedTree.find(item => item.title === '资料');
  assert.equal(resources.parentId, work.id);
  assert.equal(parsedTree.find(item => item.url === origin + '/next#edited').parentId, resources.id);
  await evaluate(`document.querySelector('#bookmark-select-all').click();
    document.querySelector('#bookmark-bulk-delete').click();
    document.querySelector('#bookmark-delete-accept').click()`);
  await until(() => evaluate('!document.querySelector("#bookmark-empty").hidden'));
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, 'bookmarks.json'), 'utf8')).length, 2);
  chooseTool('history');
  await until(() => evaluate('Boolean(document.querySelector(".history-row"))'));
  await evaluate('document.querySelector("#history-clear").click()');
  assert.equal(await evaluate('document.querySelector("#history-confirm").hidden'), false);
  await evaluate('document.querySelector("#history-confirm-clear").click()');
  await until(() => evaluate('!document.querySelector("#history-empty").hidden && !document.querySelector(".history-row")'));
  await require('./browser-actions.test').checkBrowserActions({ ui, window, until, origin, buildTabMenu, buildBookmarkMenu });
  await evaluate('document.querySelector("#tools").click()');
  await until(() => evaluate('document.querySelector("#tools").getAttribute("aria-expanded") === "true"'));
  console.log('通过浏览器菜单、历史记录、书签、密码、右键菜单及下载验证');
}

const directory = fs.mkdtemp(path.join(os.tmpdir(), 'petrel-test-'));
directory.then(run).then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});


