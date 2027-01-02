'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDownloads } = require('../src/main/downloads');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-chain-test-'));
}

function makeItem({ url = 'https://example.com/file.bin', filename = 'file.bin', total = 100, mime = 'application/octet-stream' } = {}) {
  const item = new EventEmitter();
  item.savedPath = '';
  item.bytes = 0;
  item.getURL = () => url;
  item.getFilename = () => filename;
  item.getTotalBytes = () => total;
  item.getMimeType = () => mime;
  item.setSavePath = target => { item.savedPath = target; };
  item.getReceivedBytes = () => item.bytes;
  item.pause = () => {};
  item.resume = () => {};
  item.cancel = () => { item.emit('done', {}, 'cancelled'); };
  return item;
}

function fakeEngine(id, options = {}) {
  const calls = { transfer: 0, supports: [] };
  const engine = {
    id,
    label: id,
    enabled: options.enabled !== false,
    command: options.command || id,
    hasCommand: options.hasCommand !== false,
    calls,
    adapter: {
      id,
      label: id,
      envVar: 'PETREL_' + id.toUpperCase(),
      defaultCommand: id,
      supportsCredentials: options.supportsCredentials !== false,
      supports: context => {
        calls.supports.push(context);
        return options.supports ? options.supports(context) : true;
      },
      check: async () => ({ available: true, version: '1.0.0', error: '' }),
      transfer: async context => {
        calls.transfer++;
        return options.transfer ? options.transfer(context) : 100;
      },
    },
  };
  return engine;
}

function errorWith(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

function makeHarness(options = {}) {
  const directory = options.directory || makeTempDir();
  const session = new EventEmitter();
  session.cookies = {
    get: options.cookiesGet || (async () => options.cookies || []),
  };
  session.getUserAgent = () => 'PetrelTest/1.0';
  session.downloadURL = url => { session.downloadedUrls.push(url); };
  session.downloadedUrls = [];
  session.resolveProxy = options.resolveProxy || (async () => options.proxyRule || 'DIRECT');
  const window = new EventEmitter();
  const published = [];
  const progressPatches = [];
  const doneRows = [];
  const startRows = [];
  const downloads = createDownloads({
    dialog: { showSaveDialogSync: () => '' },
    window,
    session,
    downloadsPath: directory,
    // legacy 路径故意指向不存在的命令：本文件所有用例都通过注入的假引擎走链
    aria2Command: () => 'petrel-missing-aria2c',
    engines: { list: () => options.candidates || [] },
    downloadOptions: () => ({ directory, ask: false }),
    publish: rows => published.push(rows),
    publishProgress: patches => progressPatches.push(...patches),
    onStart: row => startRows.push({ ...row }),
    onDone: row => doneRows.push({ ...row }),
  });
  return { directory, session, window, downloads, published, progressPatches, startRows, doneRows };
}

function emitDownload(session, item, contents = { id: 1 }) {
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  session.emit('will-download', event, item, contents);
  return event;
}

function flushTicks(times = 8) {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i++) chain = chain.then(() => new Promise(resolve => setImmediate(resolve)));
  return chain;
}

test('静态过滤跳过未启用与命令不可用的引擎，动态过滤剔除不适用（带 cookie）的引擎', async () => {
  const disabled = fakeEngine('aria2c', { enabled: false });
  const missing = fakeEngine('curl', { hasCommand: false });
  const filtered = fakeEngine('custom', { supports: context => !(context.cookies && context.cookies.length) });
  const h = makeHarness({ candidates: [disabled, missing, filtered], cookies: [{ name: 'sid', value: 'x' }] });
  const contents = { id: 5, downloadURL: url => { contents.downloaded = url; } };
  const event = emitDownload(h.session, makeItem(), contents);
  // filtered 在「cookies 尚未取到」时通过静态过滤 → 走链（preventDefault）
  assert.equal(event.prevented, true);
  await flushTicks();
  assert.equal(disabled.calls.transfer, 0);
  assert.equal(missing.calls.transfer, 0);
  // cookies 到位后被 filtered 自己拒绝 → 动态空链 → 原生回退
  assert.equal(filtered.calls.supports[0].cookies, null);
  assert.equal(filtered.calls.supports.at(-1).cookies.length, 1);
  assert.equal(filtered.calls.transfer, 0);
  assert.equal(contents.downloaded, 'https://example.com/file.bin');

  const dynamicOnly = fakeEngine('aria2c', { supports: context => !(context.cookies && context.cookies.length) });
  const h2 = makeHarness({ candidates: [dynamicOnly], cookies: [] });
  const event2 = emitDownload(h2.session, makeItem(), { id: 6, downloadURL: () => {} });
  assert.equal(event2.prevented, true);
  await flushTicks();
  assert.equal(dynamicOnly.calls.transfer, 1);
  assert.equal(h2.doneRows.length, 1);
  assert.equal(h2.doneRows[0].state, 'completed');
});

test('aria2c 失败后自动切到 curl 完成：同一条记录、engine 依次变化、received 重置', async () => {
  const first = fakeEngine('aria2c', {
    transfer: async context => {
      context.progress({ received: 80, total: 100, connections: 8, speed: 10 });
      throw errorWith('network', 'aria2c broke');
    },
  });
  const second = fakeEngine('curl', { transfer: async () => 100 });
  const h = makeHarness({ candidates: [first, second] });
  const contents = { id: 7, downloadURL: () => { contents.called = true; } };
  emitDownload(h.session, makeItem(), contents);
  await flushTicks();
  const row = h.downloads.get(h.startRows[0].id).row;
  assert.equal(h.startRows.length, 1);
  assert.equal(h.startRows[0].engine, 'aria2c');
  assert.equal(row.engine, 'curl');
  assert.equal(row.state, 'completed');
  assert.equal(row.received, 100);
  assert.equal(row.total, 100);
  assert.equal(first.calls.transfer, 1);
  assert.equal(second.calls.transfer, 1);
  assert.equal(contents.called, undefined);
  assert.equal(h.doneRows.length, 1);
});

test('全部引擎都失败时回退原生下载，复用同一行并清空 received/error', async () => {
  const engines = ['aria2c', 'curl'].map(id => fakeEngine(id, {
    transfer: async context => {
      context.progress({ received: 50, total: 100, connections: 4, speed: 5 });
      throw errorWith('fatal', id + ' failed');
    },
  }));
  const h = makeHarness({ candidates: engines });
  const contents = { id: 8, downloadURL: url => { contents.downloaded = url; contents.calls = (contents.calls || 0) + 1; } };
  const item = makeItem({ filename: 'big.iso' });
  emitDownload(h.session, item, contents);
  await flushTicks();
  assert.equal(contents.downloaded, 'https://example.com/file.bin');
  assert.equal(contents.calls, 1);
  const entry = h.downloads.get(h.startRows[0].id);
  assert.equal(entry.row.engine, 'Chromium');
  assert.equal(entry.row.received, 0);
  assert.equal(entry.row.error, undefined);
  // 回退触发的第二次 will-download 复用同一行
  const fallbackItem = makeItem({ filename: 'big.iso' });
  const fallbackEvent = emitDownload(h.session, fallbackItem, contents);
  assert.equal(fallbackEvent.prevented, false);
  assert.equal(path.basename(fallbackItem.savedPath), 'big.iso');
  assert.equal(h.startRows.length, 1);
  fallbackItem.bytes = 100;
  fallbackItem.emit('done', {}, 'completed');
  assert.equal(entry.row.state, 'completed');
  assert.equal(h.doneRows.length, 1);
});

test('htmlResponse 直接判 interrupted，不换引擎也不发起原生回退', async () => {
  const first = fakeEngine('aria2c', { transfer: async () => { throw errorWith('htmlResponse', '下载返回了 HTML 页面'); } });
  const second = fakeEngine('curl');
  const h = makeHarness({ candidates: [first, second] });
  const contents = { id: 9, downloadURL: () => { contents.called = true; } };
  emitDownload(h.session, makeItem(), contents);
  await flushTicks();
  const row = h.downloads.get(h.startRows[0].id).row;
  assert.equal(row.state, 'interrupted');
  assert.equal(row.error, '下载返回了 HTML 页面');
  assert.equal(row.engine, 'aria2c');
  assert.equal(second.calls.transfer, 0);
  assert.equal(contents.called, undefined);
  assert.equal(h.doneRows.length, 1);
});

test('httpStatus 404 直接停止链：跳过剩余引擎交原生兜底', async () => {
  const first = fakeEngine('aria2c', { transfer: async () => { throw errorWith('httpStatus', 'HTTP 404', { status: 404 }); } });
  const second = fakeEngine('curl');
  const h = makeHarness({ candidates: [first, second] });
  const contents = { id: 10, downloadURL: () => { contents.called = true; } };
  emitDownload(h.session, makeItem(), contents);
  await flushTicks();
  assert.equal(first.calls.transfer, 1);
  assert.equal(second.calls.transfer, 0);
  assert.equal(contents.called, true);
  const entry = h.downloads.get(h.startRows[0].id);
  assert.equal(entry.row.engine, 'Chromium');
});

test('httpStatus 408 / 429 不算终态：继续尝试下一个引擎', async () => {
  for (const status of [408, 416, 429]) {
    const first = fakeEngine('aria2c', { transfer: async () => { throw errorWith('httpStatus', 'HTTP ' + status, { status }); } });
    const second = fakeEngine('curl', { transfer: async () => 42 });
    const h = makeHarness({ candidates: [first, second] });
    const contents = { id: 11, downloadURL: () => { contents.called = true; } };
    emitDownload(h.session, makeItem(), contents);
    await flushTicks();
    assert.equal(second.calls.transfer, 1, 'HTTP ' + status + ' 应继续下一个引擎');
    assert.equal(contents.called, undefined);
    assert.equal(h.doneRows.length, 1);
    assert.equal(h.doneRows[0].state, 'completed');
    assert.equal(h.doneRows[0].engine, 'curl');
  }
});

test('取消：第一个引擎进行中 cancel 后落到 cancelled，第二个引擎从未被调用', async () => {
  const first = fakeEngine('aria2c', {
    transfer: context => new Promise((_, reject) => {
      context.control.signal.addEventListener('abort', () => reject(errorWith('network', 'aborted')));
    }),
  });
  const second = fakeEngine('curl');
  const h = makeHarness({ candidates: [first, second] });
  emitDownload(h.session, makeItem(), { id: 12, downloadURL: () => {} });
  await flushTicks();
  const entry = h.downloads.get(h.startRows[0].id);
  entry.cancel();
  await flushTicks();
  assert.equal(entry.row.state, 'cancelled');
  assert.equal(second.calls.transfer, 0);
  assert.equal(h.doneRows.length, 1);
  assert.equal(h.doneRows[0].state, 'cancelled');
});

test('暂停不切引擎：恢复后仍由同一引擎继续完成', async () => {
  let attempts = 0;
  const first = fakeEngine('aria2c', {
    transfer: context => {
      attempts++;
      // 模拟「适配器在暂停时被打断并 reject」，链必须原地重试同一引擎
      if (attempts === 1) {
        return new Promise((_, reject) => {
          context.control.onPause(() => reject(errorWith('network', 'killed by pause')));
        });
      }
      return Promise.resolve(77);
    },
  });
  const second = fakeEngine('curl');
  const h = makeHarness({ candidates: [first, second] });
  emitDownload(h.session, makeItem(), { id: 13, downloadURL: () => {} });
  await flushTicks();
  const entry = h.downloads.get(h.startRows[0].id);
  entry.pause();
  await flushTicks();
  assert.equal(entry.row.state, 'paused');
  assert.equal(entry.engineId, 'aria2c');
  assert.equal(second.calls.transfer, 0);
  entry.resume();
  await flushTicks();
  assert.equal(first.calls.transfer, 2);
  assert.equal(second.calls.transfer, 0);
  assert.equal(entry.row.state, 'completed');
  assert.equal(entry.row.engine, 'aria2c');
  assert.equal(entry.row.received, 77);
  assert.equal(h.doneRows.length, 1);
});

test('每个引擎一次下载内最多尝试一次', async () => {
  const first = fakeEngine('aria2c', { transfer: async () => { throw errorWith('rangeError', 'bad range'); } });
  const second = fakeEngine('curl', { transfer: async () => { throw errorWith('timeout', 'slow'); } });
  const h = makeHarness({ candidates: [first, second] });
  const contents = { id: 14, downloadURL: () => {} };
  emitDownload(h.session, makeItem(), contents);
  await flushTicks();
  assert.equal(first.calls.transfer, 1);
  assert.equal(second.calls.transfer, 1);
  assert.equal(contents.downloadURL instanceof Function, true);
});

test('迟到的进度样本被引擎门控丢弃，不污染新引擎的数据', async () => {
  let staleProgress = null;
  let releaseSecond = null;
  const first = fakeEngine('aria2c', {
    transfer: async context => {
      staleProgress = context.progress;
      throw errorWith('network', 'boom');
    },
  });
  const second = fakeEngine('curl', {
    transfer: context => new Promise(resolve => {
      context.progress({ received: 10, total: 100, connections: 4, speed: 2 });
      releaseSecond = () => resolve(100);
    }),
  });
  const h = makeHarness({ candidates: [first, second] });
  emitDownload(h.session, makeItem(), { id: 15, downloadURL: () => {} });
  await flushTicks();
  const row = h.downloads.get(h.startRows[0].id).row;
  assert.equal(row.engine, 'curl');
  const before = { received: row.received, total: row.total, connections: row.connections, speed: row.speed };
  // 第一个引擎失败后仍然调用 progress：必须被丢弃
  staleProgress({ received: 999, total: 999, connections: 1, speed: 999 });
  assert.deepEqual(
    { received: row.received, total: row.total, connections: row.connections, speed: row.speed },
    before,
  );
  releaseSecond();
  await flushTicks();
  assert.equal(row.state, 'completed');
  assert.equal(row.received, 100);
});

test('cookies.get 期间取消直接 cancelled，不触发原生回退', async () => {
  let releaseCookies = null;
  const first = fakeEngine('aria2c');
  const h = makeHarness({
    candidates: [first],
    cookiesGet: () => new Promise(resolve => { releaseCookies = () => resolve([]); }),
  });
  const contents = { id: 16, downloadURL: () => { contents.called = true; } };
  emitDownload(h.session, makeItem(), contents);
  const entry = h.downloads.get(h.startRows[0].id);
  entry.cancel();
  releaseCookies();
  await flushTicks();
  assert.equal(entry.row.state, 'cancelled');
  assert.equal(contents.called, undefined);
  assert.equal(first.calls.transfer, 0);
  assert.equal(h.doneRows.length, 1);
});

test('engines.list() 返回空数组时直接走原生下载', () => {
  const h = makeHarness({ candidates: [] });
  const item = makeItem({ filename: 'plain.txt' });
  const event = emitDownload(h.session, item);
  assert.equal(event.prevented, false);
  assert.ok(item.savedPath.endsWith('plain.txt'));
  assert.equal(h.startRows[0].engine, 'Chromium');
});

test('只启用带 cookie 过滤的引擎且目标带 cookie：静态通过走链，动态空链后再发原生回退', async () => {
  const filtered = fakeEngine('aria2c', { supports: context => !(context.cookies && context.cookies.length) });
  const h = makeHarness({ candidates: [filtered], cookies: [{ name: 'sessionid', value: 'abc' }] });
  const contents = { id: 17, downloadURL: url => { contents.downloaded = url; contents.calls = (contents.calls || 0) + 1; } };
  const event = emitDownload(h.session, makeItem(), contents);
  assert.equal(event.prevented, true);
  await flushTicks();
  assert.equal(filtered.calls.transfer, 0);
  assert.equal(contents.calls, 1);
  assert.equal(contents.downloaded, 'https://example.com/file.bin');
});

test('代理规则传给适配器：适配器可按 proxy 动态过滤', async () => {
  const filtered = fakeEngine('curl', { supports: context => !context.proxy });
  const h = makeHarness({
    candidates: [filtered],
    proxyRule: 'PROXY 127.0.0.1:7890; DIRECT',
    cookies: [],
  });
  const contents = { id: 18, downloadURL: () => { contents.called = true; } };
  emitDownload(h.session, makeItem(), contents);
  await flushTicks();
  assert.equal(filtered.calls.supports.at(-1).proxy, 'http://127.0.0.1:7890');
  assert.equal(filtered.calls.transfer, 0);
  assert.equal(contents.called, true);
});

test('大于 2 GiB 的进度样本不被 32 位截断：row 与 browser:download-progress 推送保留原值', async () => {
  let release = null;
  const engine = fakeEngine('aria2c', {
    transfer: context => new Promise(resolve => {
      context.progress({ received: 3_000_000_000, total: 4_000_000_000, connections: 4, speed: 0 });
      release = () => resolve(4_000_000_000);
    }),
  });
  const h = makeHarness({ candidates: [engine] });
  emitDownload(h.session, makeItem({ total: 4_000_000_000 }), { id: 19, downloadURL: () => {} });
  await flushTicks();
  const row = h.downloads.get(h.startRows[0].id).row;
  assert.equal(row.received, 3_000_000_000);
  assert.equal(row.total, 4_000_000_000);
  // 等一次进度节流（PROGRESS_INTERVAL = 250ms）后的推送
  for (let i = 0; i < 80 && !h.progressPatches.some(patch => patch.received === 3_000_000_000); i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const patch = h.progressPatches.find(item => item.received === 3_000_000_000);
  assert.ok(patch, '进度推送里应保留 3000000000：' + JSON.stringify(h.progressPatches));
  assert.equal(patch.total, 4_000_000_000);
  release();
  await flushTicks();
  assert.equal(row.state, 'completed');
  assert.equal(row.received, 4_000_000_000);
});
