const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, session } = require('electron');
const { checkBookmarkLinks, invalidBookmarkKeys } = require('../../src/main/bookmark-links');
const { updateBookmarks } = require('../../src/main/bookmarks');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-bookmark-links-'));
app.setPath('userData', directory);
let active = 0;
let maximum = 0;
const requests = [];
const server = createServer((req, res) => {
  requests.push([req.method, req.url]);
  if (req.url === '/redirect') return res.writeHead(302, { Location: '/valid' }).end();
  if (req.url === '/redirect-missing') return res.writeHead(301, { Location: '/404' }).end();
  if (req.url === '/loop') return res.writeHead(302, { Location: '/loop' }).end();
  if (req.url === '/timeout') return;
  if (req.url === '/stream') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.write(Buffer.alloc(1024));
    return;
  }
  active++;
  maximum = Math.max(maximum, active);
  setTimeout(() => {
    active--;
    res.writeHead(/^\/\d+$/.test(req.url) ? Number(req.url.slice(1)) : 200).end();
  }, 20);
});

async function run() {
  await app.whenReady();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const httpUrl = value => {
    const url = URL.parse(value);
    return url?.origin === origin ? url.href : null;
  };
  const bookmarks = [
    { id: 'folder', title: '文件夹' },
    ...['valid', '404', '410', '401', '403', '429', '500', 'redirect', 'redirect-missing', 'loop', 'timeout', 'stream']
      .map(route => ({ title: route, url: origin + '/' + route, parentId: 'folder' })),
    { title: '无效地址', url: 'file:///invalid' },
  ];
  const progress = [];
  const results = await checkBookmarkLinks({
    items: [...bookmarks, bookmarks[1]], profile: session.fromPartition('bookmark-links-test'), httpUrl,
    timeoutMs: 300, concurrency: 4,
    onProgress: (items, total) => progress.push([items.length, total]),
  });
  const byUrl = new Map(results.map(result => [result.url, result]));
  for (const route of ['valid', 'redirect', 'stream']) assert.equal(byUrl.get(origin + '/' + route).status, 'valid');
  for (const route of ['404', '410', 'redirect-missing']) assert.equal(byUrl.get(origin + '/' + route).status, 'invalid');
  for (const route of ['401', '403', '429', '500', 'loop', 'timeout']) assert.equal(byUrl.get(origin + '/' + route).status, 'unknown');
  assert.equal(byUrl.get('file:///invalid').status, 'unknown');
  assert.equal(byUrl.get(origin + '/timeout').reason, '连接超时');
  assert.equal(byUrl.get(origin + '/loop').reason, '重定向异常');
  assert.deepEqual(progress[0], [0, 13]);
  assert.deepEqual(progress.at(-1), [13, 13]);
  assert.ok(maximum > 1 && maximum <= 4);
  assert.ok(requests.every(([method]) => method === 'GET'));
  assert.equal(requests.filter(([, url]) => url === '/valid').length, 2);
  const keys = invalidBookmarkKeys(bookmarks, results);
  assert.deepEqual(keys, ['404', '410', 'redirect-missing'].map(route => origin + '/' + route));
  const edited = bookmarks.filter(item => item.url !== origin + '/410').map(item =>
    item.url === origin + '/404' ? { ...item, url: origin + '/edited' } : item);
  const currentKeys = invalidBookmarkKeys(edited, results);
  assert.deepEqual(currentKeys, [origin + '/redirect-missing']);
  const remaining = updateBookmarks(edited, 'bookmark-delete-many', { keys: currentKeys }, httpUrl);
  const file = path.join(directory, 'bookmarks.json');
  fs.writeFileSync(file, JSON.stringify(remaining));
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.length, edited.length - 1);
  assert.ok(saved.some(item => item.id === 'folder'));
  assert.ok(saved.some(item => item.url === origin + '/edited'));
  assert.ok(saved.some(item => item.url === origin + '/timeout'));
  assert.equal(invalidBookmarkKeys(saved, results).length, 0);
  const emptyProgress = [];
  assert.deepEqual(await checkBookmarkLinks({
    items: [], profile: session.defaultSession, httpUrl, timeoutMs: 300, concurrency: 4,
    onProgress: (items, total) => emptyProgress.push([items.length, total]),
  }), []);
  assert.deepEqual(emptyProgress, [[0, 0]]);
}

const timer = setTimeout(() => { console.error('书签链接检查测试超时'); app.exit(1); }, 10000);
run().then(() => {
  clearTimeout(timer);
  server.closeAllConnections();
  server.close();
  console.log('书签链接状态、重定向、超时、并发限制、失效筛选及清除持久化集成测试通过');
  app.exit(0);
}, error => { console.error(error); app.exit(1); });
