const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, session, nativeTheme } = require('electron');
const { openHistory } = require('../../src/main/history');
const { createIconLoader, trackIconRedirects } = require('../../src/main/page-icons');
const { syncBookmarkIcons, updateBookmarks, bookmarkIconOrigins, associateBookmarkIcons } = require('../../src/main/bookmarks');
const { bookmarkItems } = require('../../src/main/bookmark-popup');

const directory = fs.mkdtempSync(path.join(app.getPath('temp'), 'petrel-icons-'));
app.setPath('userData', directory);
const slow = Promise.withResolvers();
let hits = 0;
const server = createServer((req, res) => {
  if (req.url.startsWith('/legacy?')) {
    res.writeHead(301, { Location: 'http://localhost:' + server.address().port + '/redirect-middle' });
    return res.end();
  }
  if (req.url === '/redirect-middle') {
    res.writeHead(302, { Location: '/webpc/' });
    return res.end();
  }
  if (req.url === '/webpc/' || req.url === '/independent') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<title>图标跳转验证</title>');
  }
  if (req.url === '/slow') {
    slow.resolve(res);
    return;
  }
  if (req.url === '/') {
    res.setHeader('Content-Type', 'text/html');
    return res.end('<link rel="icon" href="/icon"><img src="/slow">');
  }
  if (req.url === '/missing') return res.writeHead(404).end();
  hits++;
  res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=600' });
  res.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle r="8" fill="' + (req.url === '/dark' ? 'white' : 'black') + '"/></svg>');
});

async function run() {
  await app.whenReady();
  nativeTheme.themeSource = 'light';
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const profile = session.fromPartition('icons-test');
  profile.registerPreloadScript({ type: 'frame', filePath: path.resolve(__dirname, '../../src/preload/icon.js'), matches: ['http://*/*', 'https://*/*'] });
  const win = new BrowserWindow({ show: false, webPreferences: { session: profile } });
  const page = win.webContents;
  const { loadIcons: load, loadAlternate } = createIconLoader(profile, value => value.startsWith(origin + '/') ? value : null);
  const ready = once(page.ipc, 'page:icons');
  const finished = page.loadURL(origin);
  const [event, sources] = await ready;
  assert.equal(event.senderFrame, page.mainFrame);
  assert.deepEqual(sources, [origin + '/icon']);
  const start = Date.now();
  const tab = {};
  const stale = load(tab, origin, sources);
  tab.iconRequest = undefined;
  const [first, second] = await Promise.all([load(tab, origin, sources), load({}, origin, sources)]);
  assert.equal(await stale, undefined);
  assert.match(first, /^data:image\/svg\+xml;base64,/);
  assert.equal(first, second);
  assert.equal(hits, 1);
  assert.ok(page.isLoading());
  console.log('图标获取耗时', Date.now() - start, 'ms，页面仍在加载');
  (await slow.promise).end();
  await finished;
  assert.equal(await load({}, origin, sources), first);
  assert.equal(hits, 1);
  assert.equal(await load({}, origin, [origin + '/missing']), first);
  assert.equal(hits, 2);
  const themed = once(page.ipc, 'page:icons');
  await page.executeJavaScript(`document.head.insertAdjacentHTML('beforeend',
    '<link rel="icon" media="(prefers-color-scheme: light)" href="/icon"><link rel="icon" media="(prefers-color-scheme: dark)" href="/dark">')`);
  const [, lightSources, dark, alternate] = await themed;
  assert.equal(dark, false);
  assert.deepEqual(lightSources, [origin + '/icon']);
  assert.deepEqual(alternate, [origin + '/dark']);
  const darkIcon = await loadAlternate(alternate);
  assert.ok(darkIcon && darkIcon !== first);
  const switched = once(page.ipc, 'page:icons');
  nativeTheme.themeSource = 'dark';
  const [, darkSources, isDark] = await switched;
  assert.equal(isDark, true);
  assert.deepEqual(darkSources, alternate);
  assert.equal(await load(tab, origin, darkSources), darkIcon);
  const updated = once(page.ipc, 'page:icons');
  await page.executeJavaScript(`document.querySelector('link[href="/dark"]').href = '/updated'`);
  assert.deepEqual((await updated)[1], [origin + '/updated']);
  const file = path.join(directory, 'history.sqlite');
  let history = openHistory(file);
  history.saveIcon(origin, first, history.visit(origin + '/a', Date.now()), false);
  history.saveIcon(origin, darkIcon, history.visit(origin + '/a', Date.now()), true);
  history.close();
  history = openHistory(file);
  history.visit(origin + '/b', Date.now());
  assert.equal(history.icon(origin, false), first);
  const items = [
    { title: '首页', url: origin + '/', favicon: 'data:image/png;base64,AAAA' },
    { title: '目录', id: 'folder' },
    { title: '文章', url: origin + '/article', parentId: 'folder' },
    { title: '其他', url: 'https://example.org/' },
  ];
  const synced = syncBookmarkIcons(items, history, false);
  assert.equal(synced[0].favicon, first);
  assert.equal(bookmarkItems(synced, 'folder', 0)[0].favicon, first);
  assert.equal(synced[3].favicon, undefined);
  assert.equal(syncBookmarkIcons(synced, history, false), synced);
  const night = syncBookmarkIcons(synced, history, true);
  assert.equal(night[0].favicon, darkIcon);
  assert.equal(bookmarkItems(night, 'folder', 0)[0].favicon, darkIcon);
  assert.deepEqual(syncBookmarkIcons(night, history, false), synced);
  const edited = updateBookmarks(synced, 'bookmark-edit', {
    key: origin + '/', title: '新网站', url: 'https://example.com/',
  }, url => new URL(url).href);
  assert.equal(edited[0].favicon, undefined);
  const secureOrigin = 'https://www.jd.com';
  const insecureOrigin = 'http://www.jd.com';
  const oldIcon = 'data:image/png;base64,AAAA';
  history.saveIcon(insecureOrigin, oldIcon, history.visit(insecureOrigin + '/', Date.now()), false);
  history.saveIcon(secureOrigin, first, history.visit(secureOrigin + '/', Date.now()), false);
  history.saveIcon(secureOrigin, darkIcon, history.visit(secureOrigin + '/', Date.now()), true);
  history.close();
  history = openHistory(file);
  const redirected = [
    { title: '京东', url: insecureOrigin + '/', favicon: oldIcon },
    { title: '目录', id: 'redirect-folder' },
    { title: '文件夹内书签', url: insecureOrigin + '/product', parentId: 'redirect-folder' },
    { title: 'HTTPS 书签', url: secureOrigin + '/search' },
    { title: '其他主机', url: 'https://jd.com/' },
    { title: '独立端口', url: 'http://www.jd.com:8080/' },
  ];
  assert.deepEqual(bookmarkIconOrigins('http://www.jd.com:80/product?q=1#detail'), [secureOrigin, insecureOrigin]);
  assert.deepEqual(bookmarkIconOrigins(secureOrigin + '/product'), [secureOrigin]);
  assert.deepEqual(bookmarkIconOrigins('http://www.jd.com:8080/'), ['http://www.jd.com:8080']);
  assert.deepEqual(bookmarkIconOrigins('invalid'), []);
  const upgraded = syncBookmarkIcons(redirected, history, false);
  assert.equal(upgraded[0].favicon, first);
  assert.equal(bookmarkItems(upgraded, 'redirect-folder', 0)[0].favicon, first);
  assert.equal(upgraded[3].favicon, first);
  assert.equal(upgraded[4].favicon, undefined);
  assert.equal(upgraded[5].favicon, undefined);
  assert.deepEqual(upgraded.map(item => item.url), redirected.map(item => item.url));
  const upgradedDark = syncBookmarkIcons(upgraded, history, true);
  assert.equal(upgradedDark[0].favicon, darkIcon);
  assert.equal(bookmarkItems(upgradedDark, 'redirect-folder', 0)[0].favicon, darkIcon);
  assert.deepEqual(syncBookmarkIcons(upgradedDark, history, false), upgraded);
  assert.equal(syncBookmarkIcons(upgraded, history, false), upgraded);
  const legacy = origin + '/legacy?acl=member&method=member';
  const finalUrl = 'http://localhost:' + server.address().port + '/webpc/';
  const finalOrigin = new URL(finalUrl).origin;
  let migrated = [
    { title: '跨域书签', url: legacy, favicon: first },
    { title: '目录', id: 'migration-folder' },
    { title: '目录内书签', url: origin + '/legacy?nested=1', parentId: 'migration-folder' },
    { title: '其他页面', url: origin + '/independent' },
  ];
  trackIconRedirects(page, (sources, target) => { migrated = associateBookmarkIcons(migrated, sources, target); });
  await page.loadURL(legacy);
  assert.equal(page.getURL(), finalUrl);
  assert.equal(migrated[0].url, legacy);
  assert.equal(migrated[0].iconUrl, finalUrl);
  assert.equal(migrated[2].iconUrl, undefined);
  assert.equal(migrated[3].iconUrl, undefined);
  await page.loadURL(origin + '/legacy?nested=1');
  assert.equal(migrated[2].iconUrl, finalUrl);
  history.saveIcon(finalOrigin, darkIcon, history.visit(finalUrl, Date.now()), false);
  history.saveIcon(finalOrigin, first, history.visit(finalUrl, Date.now()), true);
  const bookmarkFile = path.join(directory, 'bookmarks.json');
  fs.writeFileSync(bookmarkFile, JSON.stringify(migrated));
  history.close();
  history = openHistory(file);
  migrated = JSON.parse(fs.readFileSync(bookmarkFile, 'utf8'));
  const migratedLight = syncBookmarkIcons(migrated, history, false);
  assert.equal(migratedLight[0].favicon, darkIcon);
  assert.equal(bookmarkItems(migratedLight, 'migration-folder', 0)[0].favicon, darkIcon);
  const migratedDark = syncBookmarkIcons(migratedLight, history, true);
  assert.equal(migratedDark[0].favicon, first);
  assert.equal(bookmarkItems(migratedDark, 'migration-folder', 0)[0].favicon, first);
  assert.deepEqual(syncBookmarkIcons(migratedDark, history, false), migratedLight);
  assert.deepEqual(bookmarkIconOrigins(migrated[0].url, migrated[0].iconUrl), [finalOrigin]);
  await page.loadURL(origin + '/independent');
  assert.equal(migrated[0].iconUrl, finalUrl);
  assert.equal(migrated[2].iconUrl, finalUrl);
  const changedUrl = updateBookmarks(migratedLight, 'bookmark-edit', {
    key: legacy, title: '更新地址', url: origin + '/independent?changed=1',
  }, url => new URL(url).href);
  assert.equal(changedUrl[0].iconUrl, undefined);
  assert.equal(changedUrl[0].favicon, undefined);
  const direct = associateBookmarkIcons(migrated, [legacy], legacy);
  assert.equal(direct[0].iconUrl, undefined);
  assert.equal(direct[2].iconUrl, finalUrl);
  const casjob = 'https://www.casjob.com/index.php?acl=member&method=member';
  const casjobTarget = 'https://www.casjob.cn/webpc/';
  const associated = associateBookmarkIcons([{ title: '人才中心', url: casjob }], [casjob, 'https://www.casjob.cn/', casjobTarget], casjobTarget);
  assert.equal(associated[0].iconUrl, casjobTarget);
  assert.deepEqual(bookmarkIconOrigins(casjob, associated[0].iconUrl), ['https://www.casjob.cn']);
  history.clear();
  assert.equal(history.icon(origin, false), undefined);
  assert.equal(history.icon(origin, true), undefined);
  history.close();
  win.destroy();
}

const timer = setTimeout(() => { console.error('测试超时'); app.exit(1); }, 12000);
run().then(() => {
  clearTimeout(timer);
  server.close();
  console.log('网站图标集成测试通过');
  app.exit(0);
}, error => { console.error(error); app.exit(1); });
