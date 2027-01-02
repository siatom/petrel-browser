'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createDownloads,
  safeFileName,
  redactDownloadUrl,
  parseProxyRule,
  buildAria2Args,
  extractProgress,
  uniqueDestination,
  trimHistoryRows,
} = require('../src/main/downloads');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-dl-test-'));
}

function makeItem({ url = 'https://example.com/file.bin', filename = 'file.bin', total = 100, mime = 'application/octet-stream' } = {}) {
  const item = new EventEmitter();
  item.savedPath = '';
  item.paused = 0;
  item.resumed = 0;
  item.cancelled = 0;
  item.bytes = 0;
  item.getURL = () => url;
  item.getFilename = () => filename;
  item.getTotalBytes = () => total;
  item.getMimeType = () => mime;
  item.setSavePath = target => { item.savedPath = target; };
  item.getReceivedBytes = () => item.bytes;
  item.pause = () => { item.paused++; };
  item.resume = () => { item.resumed++; };
  item.cancel = () => { item.cancelled++; item.emit('done', {}, 'cancelled'); };
  return item;
}

function makeHarness(options = {}) {
  const directory = options.directory || makeTempDir();
  const session = new EventEmitter();
  session.cookies = { get: async () => options.cookies || [] };
  session.getUserAgent = () => 'PetrelTest/1.0';
  session.downloadURL = url => { session.downloadedUrls.push(url); };
  session.downloadedUrls = [];
  const window = new EventEmitter();
  const published = [];
  const progressPatches = [];
  const doneRows = [];
  const startRows = [];
  const downloads = createDownloads({
    dialog: { showSaveDialogSync: () => options.dialogPath || '' },
    window,
    session,
    downloadsPath: directory,
    file: options.file,
    aria2Command: () => options.aria2Command || 'petrel-missing-aria2c',
    downloadOptions: () => ({ directory, ask: true, ...(options.downloadOptions || {}) }),
    publish: rows => published.push(rows),
    publishProgress: options.publishProgress === null ? undefined : rows => progressPatches.push(rows),
    shouldPublish: options.shouldPublish,
    observeResponse: options.observeResponse,
    transfer: options.transfer,
    onStart: row => startRows.push({ ...row }),
    onDone: row => doneRows.push({ ...row }),
    onPersistError: options.onPersistError,
  });
  return { directory, session, window, downloads, published, progressPatches, startRows, doneRows };
}

function emitDownload(session, item, contents = { id: 1 }) {
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  session.emit('will-download', event, item, contents);
  return event;
}

function flushTicks(times = 6) {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i++) chain = chain.then(() => new Promise(resolve => setImmediate(resolve)));
  return chain;
}

test('safeFileName 清理路径分隔符、Windows 非法字符与保留设备名', () => {
  assert.equal(safeFileName('dir/sub/evil?.txt'), 'evil_.txt');
  assert.equal(safeFileName('a<b>c:d|e*f.txt'), 'a_b_c_d_e_f.txt');
  assert.equal(safeFileName('CON'), '_CON');
  assert.equal(safeFileName('aux.txt'), '_aux.txt');
  assert.equal(safeFileName('name. '), 'name');
  assert.equal(safeFileName('..'), 'download');
  assert.equal(safeFileName(''), 'download');
  const long = safeFileName('a'.repeat(300) + '.tar.gz');
  assert.ok(long.length <= 180);
  assert.ok(long.endsWith('.gz'));
});

test('redactDownloadUrl 脱敏凭据类查询参数且不影响普通参数', () => {
  const redacted = redactDownloadUrl('https://example.com/f?token=secret123&id=42&api_key=abc');
  assert.equal(redacted.includes('secret123'), false);
  assert.equal(redacted.includes('abc'), false);
  assert.ok(redacted.includes('id=42'));
  assert.ok(redacted.includes('token='));
  const clean = 'https://example.com/f?id=42';
  assert.equal(redactDownloadUrl(clean), clean);
  assert.equal(redactDownloadUrl('blob:https://example.com/id?token=1'), 'blob:https://example.com/id?token=1');
});

test('parseProxyRule 解析 Chromium 代理规则', () => {
  assert.equal(parseProxyRule('PROXY 127.0.0.1:7890; DIRECT'), 'http://127.0.0.1:7890');
  assert.equal(parseProxyRule('SOCKS5 127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(parseProxyRule('DIRECT'), '');
  assert.equal(parseProxyRule(''), '');
});

test('buildAria2Args 按平台裁剪参数并支持代理', () => {
  const win = buildAria2Args({ directory: 'C:\\tmp', cookieFile: 'c.txt', userAgent: 'UA', platform: 'win32' });
  assert.equal(win.some(arg => arg.startsWith('--stop-with-process=')), false);
  assert.ok(win.includes('--max-tries=1'));
  const linux = buildAria2Args({ directory: '/tmp', cookieFile: 'c.txt', userAgent: 'UA', platform: 'linux', proxy: 'http://127.0.0.1:7890' });
  assert.ok(linux.some(arg => arg.startsWith('--stop-with-process=')));
  assert.ok(linux.includes('--all-proxy=http://127.0.0.1:7890'));
});

test('extractProgress 解析 aria2 控制台进度行', () => {
  const sample = extractProgress('noise [#0a1b 1500B/10000B(15%) CN:8 DL:2300B] tail');
  assert.ok(sample);
  assert.equal(sample.received, 1500);
  assert.equal(sample.total, 10000);
  assert.equal(sample.connections, 8);
  assert.equal(sample.speed, 2300);
  assert.equal(extractProgress('nothing here'), null);
});

test('uniqueDestination 通过预留集合避免并发同名覆盖', () => {
  const directory = makeTempDir();
  const reserved = new Set();
  const first = uniqueDestination(directory, 'a.txt', reserved);
  const second = uniqueDestination(directory, 'a.txt', reserved);
  assert.equal(path.basename(first), 'a.txt');
  assert.equal(path.basename(second), 'a (1).txt');
  fs.writeFileSync(path.join(directory, 'b.txt'), 'x');
  const third = uniqueDestination(directory, 'b.txt', new Set());
  assert.equal(path.basename(third), 'b (1).txt');
  fs.rmSync(directory, { recursive: true, force: true });
});

test('trimHistoryRows 保留活跃记录并淘汰最旧终态记录', () => {
  const rows = [
    { id: 'a', state: 'active', startedAt: 100 },
    { id: 'b', state: 'completed', startedAt: 10 },
    { id: 'c', state: 'completed', startedAt: 20 },
    { id: 'd', state: 'completed', startedAt: 30 },
  ];
  const kept = trimHistoryRows(rows, 2).map(row => row.id);
  assert.deepEqual(kept, ['a', 'c', 'd']);
});

test('无 aria2 时直接走原生下载，并支持暂停/继续/完成', async () => {
  const h = makeHarness({ downloadOptions: { ask: false } });
  const item = makeItem({ filename: 'report.pdf' });
  const event = emitDownload(h.session, item);
  assert.equal(event.prevented, false);
  assert.ok(item.savedPath.endsWith('report.pdf'));
  assert.equal(h.startRows.length, 1);
  assert.equal(h.startRows[0].engine, 'Chromium');
  const [entryRow] = h.startRows;
  h.downloads.get(entryRow.id).pause();
  assert.equal(item.paused, 1);
  assert.equal(h.downloads.get(entryRow.id).row.state, 'paused');
  h.downloads.get(entryRow.id).resume();
  assert.equal(item.resumed, 1);
  item.bytes = 100;
  item.emit('done', {}, 'completed');
  assert.equal(h.downloads.get(entryRow.id).row.state, 'completed');
  assert.equal(h.doneRows.length, 1);
});

test('并发同名自动下载得到不同目标路径', () => {
  const h = makeHarness({ downloadOptions: { ask: false } });
  const first = makeItem({ filename: 'same.txt' });
  const second = makeItem({ filename: 'same.txt' });
  emitDownload(h.session, first);
  emitDownload(h.session, second);
  assert.notEqual(first.savedPath, second.savedPath);
  assert.equal(path.basename(first.savedPath), 'same.txt');
  assert.equal(path.basename(second.savedPath), 'same (1).txt');
});

test('非 GET 方法记录后不使用 aria2', async () => {
  let observer;
  const h = makeHarness({
    aria2Command: process.execPath,
    observeResponse: handler => { observer = handler; return () => {}; },
    downloadOptions: { ask: false },
  });
  observer({ webContentsId: 1, url: 'https://example.com/upload', method: 'POST', resourceType: 'mainFrame' });
  const item = makeItem({ url: 'https://example.com/upload' });
  const event = emitDownload(h.session, item, { id: 1 });
  assert.equal(event.prevented, false);
  assert.equal(h.startRows[0].engine, 'Chromium');
});

test('aria2 失败时回退原生下载并复用同一记录与目标路径', async () => {
  const base = makeTempDir();
  const h = makeHarness({
    directory: base,
    aria2Command: process.execPath,
    downloadOptions: { ask: false },
    transfer: async () => { throw new Error('aria2 failed'); },
  });
  const contents = { id: 9, downloadURL: url => { contents.downloaded = url; } };
  const item = makeItem({ filename: 'big.iso' });
  const event = emitDownload(h.session, item, contents);
  assert.equal(event.prevented, true);
  await flushTicks();
  assert.equal(contents.downloaded, 'https://example.com/file.bin');
  assert.equal(h.startRows[0].engine, 'aria2c');
  assert.equal(h.downloads.get(h.startRows[0].id).row.engine, 'Chromium');
  // 回退触发的第二次 will-download 复用原记录，不新增行
  const fallbackItem = makeItem({ filename: 'big.iso' });
  const fallbackEvent = emitDownload(h.session, fallbackItem, contents);
  assert.equal(fallbackEvent.prevented, false);
  assert.equal(path.basename(fallbackItem.savedPath), 'big.iso');
  assert.equal(h.startRows.length, 1);
  assert.equal(h.doneRows.length, 0);
  fallbackItem.bytes = 100;
  fallbackItem.emit('done', {}, 'completed');
  assert.equal(h.downloads.get(h.startRows[0].id).row.state, 'completed');
  assert.equal(h.doneRows.length, 1);
});

test('aria2 返回 HTML 页面时直接失败并记录错误，不回退', async () => {
  const h = makeHarness({
    aria2Command: process.execPath,
    downloadOptions: { ask: false },
    transfer: async () => {
      const error = new Error('下载返回了 HTML 页面');
      error.code = 'htmlResponse';
      throw error;
    },
  });
  const contents = { id: 3, downloadURL: () => { contents.called = true; } };
  const item = makeItem({ filename: 'x.bin' });
  emitDownload(h.session, item, contents);
  await flushTicks();
  const row = h.downloads.get(h.startRows[0].id).row;
  assert.equal(row.state, 'interrupted');
  assert.equal(row.error, '下载返回了 HTML 页面');
  assert.equal(contents.called, undefined);
  assert.equal(h.doneRows.length, 1);
});

test('aria2 成功完成后迟到的失败/完成回调不会重复收尾', async () => {
  let resolveTransfer;
  const h = makeHarness({
    aria2Command: process.execPath,
    downloadOptions: { ask: false },
    transfer: () => new Promise(resolve => { resolveTransfer = resolve; }),
  });
  const contents = { id: 4, downloadURL: () => { contents.called = true; } };
  emitDownload(h.session, makeItem({ filename: 'ok.bin' }), contents);
  await flushTicks();
  resolveTransfer(100);
  await flushTicks();
  const row = h.downloads.get(h.startRows[0].id).row;
  assert.equal(row.state, 'completed');
  assert.equal(h.doneRows.length, 1);
  assert.equal(contents.called, undefined);
});

test('aria2 进行中取消会落到 cancelled', async () => {
  const h = makeHarness({
    aria2Command: process.execPath,
    downloadOptions: { ask: false },
    transfer: ({ control }) => new Promise((_, reject) => {
      control.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });
  emitDownload(h.session, makeItem({ filename: 'cancel.bin' }));
  await flushTicks();
  const row = h.startRows[0];
  h.downloads.get(row.id).cancel();
  await flushTicks();
  assert.equal(h.downloads.get(row.id).row.state, 'cancelled');
  assert.equal(h.doneRows.length, 1);
});

test('进度增量合批推送，面板关闭时不推送', async () => {
  let progress;
  let open = true;
  const h = makeHarness({
    aria2Command: process.execPath,
    downloadOptions: { ask: false },
    shouldPublish: () => open,
    transfer: options => {
      progress = options.progress;
      return new Promise(() => {});
    },
  });
  emitDownload(h.session, makeItem({ filename: 'p.bin' }));
  await flushTicks();
  assert.equal(typeof progress, 'function');
  progress({ received: 10, total: 100, connections: 4, speed: 50 });
  progress({ received: 40, total: 100, connections: 4, speed: 80 });
  assert.equal(h.progressPatches.length, 0);
  await new Promise(resolve => setTimeout(resolve, 320));
  assert.equal(h.progressPatches.length, 1);
  assert.equal(h.progressPatches[0].length, 1);
  assert.equal(h.progressPatches[0][0].received, 40);
  assert.equal(h.progressPatches[0][0].speed, 80);
  // 面板关闭后进度不再推送
  open = false;
  progress({ received: 60, total: 100, connections: 4, speed: 90 });
  await new Promise(resolve => setTimeout(resolve, 320));
  assert.equal(h.progressPatches.length, 1);
});

test('持久化防抖写入且 URL 落盘脱敏', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'downloads.json');
  const h = makeHarness({
    directory: dir,
    file,
    downloadOptions: { ask: false },
  });
  const item = makeItem({ url: 'https://example.com/get?token=secret&id=2', filename: 'a.txt' });
  emitDownload(h.session, item);
  await new Promise(resolve => setTimeout(resolve, 450));
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].url.includes('secret'), false);
  assert.ok(saved[0].url.includes('id=2'));
  assert.equal(h.downloads.get(h.startRows[0].id).row.url.includes('secret'), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('持久化失败会通过 onPersistError 上报', () => {
  const dir = makeTempDir();
  const errors = [];
  const h = makeHarness({ directory: dir, file: dir, onPersistError: error => errors.push(error) });
  // file 指向已存在的目录，rename 写回会失败
  h.downloads.save();
  assert.ok(errors.length >= 1);
  try { fs.rmSync(dir + '.tmp', { force: true }); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
});
