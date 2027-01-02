'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDownloads } = require('../src/main/downloads');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-dl-retry-'));
}

function makeItem({ url = 'https://example.com/file.bin', filename = 'file.bin', total = 100 } = {}) {
  const item = new EventEmitter();
  item.savedPath = '';
  item.bytes = 0;
  item.getURL = () => url;
  item.getFilename = () => filename;
  item.getTotalBytes = () => total;
  item.getMimeType = () => 'application/octet-stream';
  item.setSavePath = target => { item.savedPath = target; };
  item.getReceivedBytes = () => item.bytes;
  item.pause = () => {};
  item.resume = () => {};
  item.cancel = () => { item.emit('done', {}, 'cancelled'); };
  return item;
}

function makeHarness({ engines, file, sessionDownloadURL } = {}) {
  const directory = makeTempDir();
  const session = new EventEmitter();
  session.cookies = { get: async () => [] };
  session.getUserAgent = () => 'PetrelTest/1.0';
  session.downloadedUrls = [];
  session.downloadURL = sessionDownloadURL || (url => { session.downloadedUrls.push(url); });
  const window = new EventEmitter();
  const downloads = createDownloads({
    dialog: { showSaveDialogSync: () => '' },
    window,
    session,
    downloadsPath: directory,
    file,
    aria2Command: () => 'petrel-missing-aria2c',
    downloadOptions: () => ({ directory, ask: false }),
    publish: () => {},
    publishProgress: () => {},
    observeResponse: () => () => {},
    onPersistError: () => {},
    engines,
  });
  return { directory, session, window, downloads };
}

function emitDownload(session, item, contents) {
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  session.emit('will-download', event, item, contents);
  return event;
}

function flushTicks(times = 10) {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i++) chain = chain.then(() => new Promise(resolve => setImmediate(resolve)));
  return chain;
}

function engineCandidate(adapter, id = 'aria2c') {
  return { id, label: id, enabled: true, command: 'fake-' + id, hasCommand: true, adapter };
}

test('中断记录可重新下载并复用原记录，成功后状态恢复为 completed', async () => {
  let calls = 0;
  const adapter = {
    supports: () => true,
    transfer: async () => {
      calls++;
      if (calls === 1) {
        const error = new Error('下载返回了 HTML 页面');
        error.code = 'htmlResponse';
        throw error;
      }
      return 100;
    },
  };
  const h = makeHarness({ engines: { list: () => [engineCandidate(adapter)] } });
  const contents = { id: 1, downloadURL: () => {} };
  const event = emitDownload(h.session, makeItem({ filename: 'x.bin' }), contents);
  assert.equal(event.prevented, true);
  await flushTicks();
  const [entry] = h.downloads.values();
  assert.equal(entry.row.state, 'interrupted');
  assert.equal(entry.row.error, '下载返回了 HTML 页面');
  assert.equal(calls, 1);

  entry.retry();
  assert.equal(entry.row.state, 'active');
  assert.equal(entry.row.received, 0);
  assert.equal(entry.row.error, undefined);
  await flushTicks();
  assert.equal(calls, 2);
  assert.equal(entry.row.state, 'completed');
  assert.equal(entry.row.received, 100);
  assert.equal(entry.row.total, 100);
  assert.equal(h.downloads.size, 1);
  // 已完成的记录不可再次重下
  entry.retry();
  assert.equal(entry.row.state, 'completed');
  assert.equal(calls, 2);
});

test('重启后从磁盘加载的中断记录同样支持重新下载', async () => {
  const directory = makeTempDir();
  const destination = path.join(directory, 'saved.bin');
  const file = path.join(directory, 'downloads.json');
  fs.writeFileSync(file, JSON.stringify([{
    id: 'hist-1', name: 'saved.bin', url: 'https://example.com/saved.bin',
    startedAt: 1700000000000, total: 100, path: destination, received: 10,
    state: 'interrupted', engine: 'curl',
  }]), 'utf8');
  const adapter = { supports: () => true, transfer: async () => 100 };
  const h = makeHarness({ engines: { list: () => [engineCandidate(adapter, 'curl')] }, file });
  const entry = h.downloads.get('hist-1');
  assert.equal(entry.row.state, 'interrupted');
  entry.retry();
  assert.equal(entry.row.state, 'active');
  assert.equal(entry.row.engine, 'curl');
  await flushTicks();
  assert.equal(entry.row.state, 'completed');
  assert.equal(entry.row.received, 100);
});

test('无外部引擎时中断记录重新下载回退到原生并复用原目标路径', async () => {
  const directory = makeTempDir();
  const destination = path.join(directory, 'native.bin');
  const file = path.join(directory, 'downloads.json');
  fs.writeFileSync(file, JSON.stringify([{
    id: 'hist-native', name: 'native.bin', url: 'https://example.com/native.bin',
    startedAt: 1700000000000, total: 0, path: destination, received: 0,
    state: 'interrupted', engine: 'Chromium',
  }]), 'utf8');
  let fallbackItem = null;
  const h = makeHarness({
    file,
    sessionDownloadURL: url => {
      h.session.downloadedUrls.push(url);
      fallbackItem = makeItem({ url, filename: 'native.bin', total: 0 });
      emitDownload(h.session, fallbackItem, null);
    },
  });
  const entry = h.downloads.get('hist-native');
  entry.retry();
  assert.deepEqual(h.session.downloadedUrls, ['https://example.com/native.bin']);
  assert.equal(entry.row.state, 'active');
  assert.equal(fallbackItem.savedPath, destination);
  fallbackItem.bytes = 100;
  fallbackItem.emit('done', {}, 'completed');
  assert.equal(entry.row.state, 'completed');
  assert.equal(entry.row.engine, 'Chromium');
});
