const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, session } = require('electron');
const { createIconLoader } = require('../../src/main/page-icons');
const { syncMissingBookmarkIcons } = require('../../src/main/bookmark-icon-sync');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-bookmark-sync-'));
app.setPath('userData', directory);
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle r="8" fill="green"/></svg>';
const requests = [];
let active = 0;
let maximum = 0;
const server = createServer((req, res) => {
  requests.push(req.url);
  if (req.url === '/redirect') return res.writeHead(302, { Location: '/site/page' }).end();
  if (req.url === '/site/icon.svg' || req.url === '/site/dark.svg') {
    return res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(image + (req.url.includes('dark') ? '\n' : ''));
  }
  if (req.url === '/missing' || req.url === '/favicon.ico') return res.writeHead(404).end();
  if (req.url === '/oversize') {
    return res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': 3 * 1024 * 1024 }).end();
  }
  active++;
  maximum = Math.max(maximum, active);
  setTimeout(() => {
    active--;
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(
      '<base href="/site/"><link rel="shortcut ICON" href="icon.svg">' +
      '<link rel="icon" media="(prefers-color-scheme: dark)" href="dark.svg">');
  }, 30);
});

async function run() {
  await app.whenReady();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const profile = session.fromPartition('bookmark-icon-sync-test');
  const loader = createIconLoader(profile, value => {
    const url = URL.parse(value);
    return url?.origin === origin ? url.href : null;
  });
  const light = await loader.loadPageIcon(origin + '/redirect', false);
  assert.equal(light.iconUrl, origin + '/site/page');
  assert.equal(light.favicon, 'data:image/svg+xml;base64,' + Buffer.from(image).toString('base64'));
  const dark = await loader.loadPageIcon(origin + '/redirect', true);
  assert.notEqual(dark.favicon, light.favicon);
  assert.equal(await loader.loadPageIcon(origin + '/oversize', false), undefined);
  assert.equal(await loader.loadPageIcon('file:///invalid', false), undefined);

  const file = path.join(directory, 'bookmarks.json');
  let bookmarks = [
    { id: 'folder', title: '文件夹' },
    { title: '已有图标', url: origin + '/existing', favicon: light.favicon },
    { title: '重定向', url: origin + '/redirect', parentId: 'folder' },
    { title: '读取失败', url: origin + '/missing' },
    { title: '同步时删除', url: origin + '/delete' },
    { title: '同步时编辑', url: origin + '/edit' },
    { title: '同步时更新图标', url: origin + '/updated' },
    ...Array.from({ length: 6 }, (_, index) => ({ title: '书签' + index, url: origin + '/page' + index })),
  ];
  fs.writeFileSync(file, JSON.stringify(bookmarks));
  let edited = false;
  const progress = [];
  const summary = await syncMissingBookmarkIcons({
    getBookmarks: () => bookmarks,
    saveBookmarks: items => { bookmarks = items; fs.writeFileSync(file, JSON.stringify(items)); },
    loadIcon: url => loader.loadPageIcon(url, false),
    onProgress: (completed, total) => {
      progress.push([completed, total]);
      if (!completed || edited) return;
      edited = true;
      bookmarks = bookmarks.filter(item => item.url !== origin + '/delete').map(item => {
        if (item.url === origin + '/edit') return { ...item, url: origin + '/changed' };
        if (item.url === origin + '/updated') return { ...item, favicon: dark.favicon };
        return item;
      });
    },
    concurrency: 4,
  });
  assert.deepEqual(summary, { total: 11, updated: 7, failed: 1 });
  assert.deepEqual(progress[0], [0, 11]);
  assert.deepEqual(progress.at(-1), [11, 11]);
  assert.ok(maximum > 1 && maximum <= 4);
  assert.ok(!requests.includes('/existing'));
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.find(item => item.url === origin + '/redirect').iconUrl, origin + '/site/page');
  assert.equal(saved.find(item => item.url === origin + '/redirect').favicon, light.favicon);
  assert.equal(saved.find(item => item.url === origin + '/missing').favicon, undefined);
  assert.equal(saved.find(item => item.url === origin + '/changed').favicon, undefined);
  assert.equal(saved.find(item => item.url === origin + '/updated').favicon, dark.favicon);
  assert.ok(!saved.some(item => item.url === origin + '/delete'));
  const beforeRetry = requests.length;
  await syncMissingBookmarkIcons({
    getBookmarks: () => bookmarks,
    saveBookmarks: items => { bookmarks = items; fs.writeFileSync(file, JSON.stringify(items)); },
    loadIcon: url => loader.loadPageIcon(url, false),
    onProgress: () => {},
    concurrency: 4,
  });
  assert.ok(requests.slice(beforeRetry).every(url => ['/missing', '/changed', '/site/icon.svg', '/favicon.ico'].includes(url)));
  assert.equal(bookmarks.find(item => item.url === origin + '/changed').favicon, light.favicon);
}

const timer = setTimeout(() => { console.error('书签图标同步测试超时'); app.exit(1); }, 15000);
run().then(() => {
  clearTimeout(timer);
  server.close();
  console.log('书签缺失图标获取、重定向、并发限制、持久化及并行编辑集成测试通过');
  app.exit(0);
}, error => { console.error(error); app.exit(1); });
