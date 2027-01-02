'use strict';

// curl 适配器集成测试：本机真实 curl + 进程内本地 HTTP 服务。
// 注意：测试里绝不能用 spawnSync（会阻塞事件循环导致同进程 HTTP 服务无法响应），一律走适配器的异步 spawn。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCurlAdapter } = require('../src/main/download-engines/curl');
const { CURL_LIMITS } = require('../src/main/download-engines/curl-plan');
const { resolveCommand } = require('../src/main/download-engines/commands');
const { createControl } = require('../src/main/downloads');

const curlCommand = resolveCommand('curl');
const skipCurl = curlCommand ? false : '本机缺少 curl，跳过集成测试';

const PAYLOAD = (() => {
  const buffer = Buffer.alloc(256 * 1024);
  for (let index = 0; index < buffer.length; index++) buffer[index] = (index * 31 + 7) & 0xff;
  return buffer;
})();
const PAYLOAD_SHA = crypto.createHash('sha256').update(PAYLOAD).digest('hex');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 本地测试服务器：mode = 'range' | 'norange' | 'range-probe-only'
// slow=true 时对「非探测请求」分块慢速发送，用于暂停/取消用例。
async function startServer(options = {}) {
  const state = { mode: options.mode || 'range', slow: !!options.slow, requests: [], ranges: [] };
  const server = http.createServer((req, res) => {
    state.requests.push(req.url);
    const range = req.headers.range || '';
    state.ranges.push(range);
    const sendSlow = state.slow && range !== 'bytes=0-0';

    // 统一出口：无法慢速时直接 end，需要慢速时按 8 KiB / 25ms 分块写，便于测试中途暂停或取消。
    const respond = (status, headers, body) => {
      res.writeHead(status, headers);
      if (!sendSlow || body.length <= 8 * 1024) { res.end(body); return; }
      let offset = 0;
      const timer = setInterval(() => {
        if (res.destroyed || offset >= body.length) {
          clearInterval(timer);
          if (!res.destroyed) res.end();
          return;
        }
        res.write(body.subarray(offset, offset + 8 * 1024));
        offset += 8 * 1024;
      }, 25);
      res.on('close', () => clearInterval(timer));
    };
    const sendFull = () => respond(200, { 'content-length': PAYLOAD.length, 'content-type': 'application/octet-stream' }, PAYLOAD);

    if (req.url.startsWith('/missing')) {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<html><body>not found</body></html>');
      return;
    }
    if (req.url.startsWith('/html')) {
      const body = Buffer.from('<!doctype html><html><body>please sign in</body></html>', 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.length });
      res.end(body);
      return;
    }
    if (state.mode === 'norange' || (state.mode === 'range-probe-only' && range !== 'bytes=0-0')) {
      // norange：始终 200；range-probe-only：对 -C - 的续传请求回 200（curl 以 exit 33 拒绝续传）
      sendFull();
      return;
    }
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    // 无 Range 头（单流首请求）回 200 完整正文；有 Range 回 206 摘要区间
    const start = match ? Number(match[1]) : 0;
    const end = match ? (match[2] ? Math.min(Number(match[2]), PAYLOAD.length - 1) : PAYLOAD.length - 1) : PAYLOAD.length - 1;
    const slice = PAYLOAD.subarray(start, end + 1);
    const headers = { 'content-length': slice.length, 'content-type': 'application/octet-stream' };
    if (match) headers['content-range'] = `bytes ${start}-${end}/${PAYLOAD.length}`;
    if (options.failStart !== undefined && match && start === options.failStart) {
      // 指定分片立即 503：用于验证「一个分片失败，其余在途 curl 被联动中止」
      res.writeHead(503, { 'content-type': 'text/plain', 'content-length': 11 });
      res.end('unavailable');
      return;
    }
    if (options.hangOthers && match && start !== 0) {
      // 只回响应头不回正文：curl 会挂到低速超时（20s），用来证明失败时兄弟分片被立刻 kill
      res.writeHead(206, headers);
      res.flushHeaders();
      return;
    }
    respond(match ? 206 : 200, headers, slice);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    state,
    url: route => `http://127.0.0.1:${port}${route || '/file'}`,
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-curl-it-'));
}

function leftoverStaging(directory) {
  return fs.readdirSync(directory).filter(name => name.startsWith('.petrel-'));
}

function makeAdapter(limits) {
  return createCurlAdapter({ limits: { ...CURL_LIMITS, pollInterval: 40, ...(limits || {}) } });
}

function contextFor({ url, destination, adapter, control, progress, expectedSize = PAYLOAD.length, mimeType = 'application/octet-stream', connections }) {
  const command = adapter.resolve ? adapter.resolve('curl') : curlCommand;
  return {
    url, destination, expectedSize, mimeType, cookies: [], userAgent: 'PetrelTest/1.0', proxy: '',
    command: command || curlCommand, control,
    progress: progress || (() => {}),
    ...(connections ? { connections } : {}),
  };
}

test('多连接分片下载：sha256 一致，进度单调且终值等于总长，connections 出现 > 1', { skip: skipCurl }, async () => {
  const server = await startServer();
  const directory = makeTempDir();
  const destination = path.join(directory, 'payload.bin');
  const adapter = makeAdapter({ connections: 4, minPartSize: 64 * 1024 });
  const control = createControl();
  const samples = [];
  try {
    const size = await adapter.transfer(contextFor({
      url: server.url(), destination, adapter, control, progress: sample => samples.push(sample),
    }));
    assert.equal(size, PAYLOAD.length);
    assert.equal(sha256(destination), PAYLOAD_SHA);
    assert.ok(samples.length > 0, '应至少收到一次进度样本');
    for (let index = 1; index < samples.length; index++) {
      assert.ok(samples[index].received >= samples[index - 1].received, 'received 不应回退');
    }
    assert.equal(samples.at(-1).received, PAYLOAD.length);
    assert.equal(samples.at(-1).total, PAYLOAD.length);
    assert.ok(samples.some(sample => sample.connections === 4), '分片阶段应上报 4 个连接');
    // 4 片 + 探测请求
    assert.ok(server.state.requests.length >= 5);
    assert.deepEqual(leftoverStaging(directory), []);
  } finally {
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('分片中途暂停后恢复：续传区间从已落盘字节继续，最终 sha256 一致', { skip: skipCurl }, async () => {
  const server = await startServer({ slow: true });
  const directory = makeTempDir();
  const destination = path.join(directory, 'resume.bin');
  const adapter = makeAdapter({ connections: 4, minPartSize: 64 * 1024 });
  const control = createControl();
  const samples = [];
  try {
    const running = adapter.transfer(contextFor({
      url: server.url(), destination, adapter, control, progress: sample => samples.push(sample),
    }));
    // 等到确实有字节落盘后暂停
    for (let i = 0; i < 200 && !samples.some(sample => sample.received > 0); i++) await wait(10);
    await wait(60);
    control.pause();
    await wait(200);
    const pausedAt = server.state.ranges.length;
    const partialProgress = samples.at(-1).received;
    assert.ok(partialProgress > 0 && partialProgress < PAYLOAD.length, '暂停时应处于下载中');
    control.resume();
    const size = await running;
    assert.equal(size, PAYLOAD.length);
    assert.equal(sha256(destination), PAYLOAD_SHA);
    // 恢复后确实发起了新的区间请求（不是从头重来）
    assert.ok(server.state.ranges.length > pausedAt, '恢复后应继续请求剩余区间');
    const resumedStarts = server.state.ranges
      .filter(range => /^bytes=(\d+)-/.test(range))
      .map(range => Number(/^bytes=(\d+)-/.exec(range)[1]))
      .filter(start => start !== 0 && start % (64 * 1024) !== 0);
    assert.ok(resumedStarts.length > 0, '应出现从分片中间位置继续的区间请求');
    assert.deepEqual(leftoverStaging(directory), []);
  } finally {
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('服务器忽略 Range：探测降级为完整文件，不再发起后续请求', { skip: skipCurl }, async () => {
  const server = await startServer({ mode: 'norange' });
  const directory = makeTempDir();
  const destination = path.join(directory, 'complete.bin');
  const adapter = makeAdapter();
  const control = createControl();
  try {
    const size = await adapter.transfer(contextFor({ url: server.url(), destination, adapter, control }));
    assert.equal(size, PAYLOAD.length);
    assert.equal(sha256(destination), PAYLOAD_SHA);
    assert.equal(server.state.requests.length, 1, '忽略 Range 时只应有探测这一次请求');
    assert.deepEqual(leftoverStaging(directory), []);
  } finally {
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('服务器返回 404：抛 httpStatus(404) 且不留暂存目录', { skip: skipCurl }, async () => {
  const server = await startServer();
  const directory = makeTempDir();
  const destination = path.join(directory, 'missing.bin');
  const adapter = makeAdapter();
  const control = createControl();
  try {
    await assert.rejects(
      adapter.transfer(contextFor({ url: server.url('/missing'), destination, adapter, control })),
      error => {
        assert.equal(error.code, 'httpStatus');
        assert.equal(error.status, 404);
        return true;
      },
    );
    assert.equal(fs.existsSync(destination), false);
    assert.deepEqual(leftoverStaging(directory), []);
  } finally {
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('服务器返回 HTML 且总长未知：判 htmlResponse，不落盘', { skip: skipCurl }, async () => {
  const server = await startServer({ mode: 'norange' });
  const directory = makeTempDir();
  const destination = path.join(directory, 'login.html.bin');
  const adapter = makeAdapter();
  const control = createControl();
  try {
    await assert.rejects(
      adapter.transfer(contextFor({
        url: server.url('/html'), destination, adapter, control, expectedSize: 0, mimeType: 'application/octet-stream',
      })),
      error => {
        assert.equal(error.code, 'htmlResponse');
        return true;
      },
    );
    assert.equal(fs.existsSync(destination), false);
    assert.deepEqual(leftoverStaging(directory), []);
  } finally {
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('下载中取消：抛 cancelled，暂存目录与子进程都清理干净', { skip: skipCurl }, async () => {
  const server = await startServer({ slow: true });
  const directory = makeTempDir();
  const destination = path.join(directory, 'cancelled.bin');
  const adapter = makeAdapter();
  const control = createControl();
  const samples = [];
  try {
    const running = adapter.transfer(contextFor({
      url: server.url(), destination, adapter, control, progress: sample => samples.push(sample),
    }));
    for (let i = 0; i < 200 && !samples.some(sample => sample.received > 0); i++) await wait(10);
    control.cancel();
    await assert.rejects(running, error => {
      assert.equal(error.code, 'cancelled');
      return true;
    });
    assert.equal(fs.existsSync(destination), false);
    assert.deepEqual(leftoverStaging(directory), []);
    // 子进程被 kill 后服务器端连接应尽快关闭
    await wait(150);
  } finally {
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('单流下载中暂停再恢复：暂存文件保留并续传到完整文件', { skip: skipCurl }, async () => {
  const server = await startServer({ slow: true });
  const directory = makeTempDir();
  const destination = path.join(directory, 'single.bin');
  const adapter = makeAdapter();
  const control = createControl();
  const samples = [];
  try {
    const running = adapter.transfer(contextFor({
      url: server.url(), destination, adapter, control, progress: sample => samples.push(sample),
    }));
    for (let i = 0; i < 200 && !samples.some(sample => sample.received > 0); i++) await wait(10);
    await wait(60);
    control.pause();
    await wait(200);
    // 暂停期间：暂存文件仍保留（供恢复时 -C - 续传）
    const staging = leftoverStaging(directory);
    assert.equal(staging.length, 1);
    const staged = path.join(directory, staging[0], 'curl', 'download');
    assert.ok(fs.existsSync(staged), '暂停后应保留已落盘字节');
    const partialSize = fs.statSync(staged).size;
    assert.ok(partialSize > 0 && partialSize < PAYLOAD.length);
    control.resume();
    const size = await running;
    assert.equal(size, PAYLOAD.length);
    assert.equal(sha256(destination), PAYLOAD_SHA);
    assert.ok(server.state.ranges.some(range => /^bytes=\d+-$/.test(range)), '应有带 Range 的续传请求');
    assert.deepEqual(leftoverStaging(directory), []);
  } finally {
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('续传被服务器拒绝（exit 33）：自动删掉半成品从头重下一次成功', { skip: skipCurl }, async () => {
  const server = await startServer({ mode: 'range-probe-only', slow: true });
  const directory = makeTempDir();
  const destination = path.join(directory, 'retry.bin');
  const adapter = makeAdapter();
  const control = createControl();
  const samples = [];
  try {
    const running = adapter.transfer(contextFor({
      url: server.url(), destination, adapter, control, progress: sample => samples.push(sample),
    }));
    for (let i = 0; i < 200 && !samples.some(sample => sample.received > 0); i++) await wait(10);
    await wait(60);
    control.pause();
    await wait(200);
    control.resume();
    const size = await running;
    assert.equal(size, PAYLOAD.length);
    assert.equal(sha256(destination), PAYLOAD_SHA);
    // 探测 + 第一次单流 + 被拒的续传 + 重下的完整请求
    assert.ok(server.state.requests.length >= 4, '应至少发生 4 次请求：' + JSON.stringify(server.state.ranges));
    assert.deepEqual(leftoverStaging(directory), []);
  } finally {
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('proto 限制：file:// 目标被 curl 拒绝（fatal），不读取本地文件', { skip: skipCurl }, async () => {
  const directory = makeTempDir();
  const destination = path.join(directory, 'hosts.out');
  const adapter = makeAdapter();
  const control = createControl();
  try {
    const localFile = path.join(directory, 'secret.txt');
    fs.writeFileSync(localFile, 'top-secret', 'utf8');
    await assert.rejects(
      adapter.transfer(contextFor({
        url: 'file:///' + localFile.replace(/\\/g, '/'), destination, adapter, control, expectedSize: 0,
      })),
      error => {
        assert.equal(error.code, 'fatal');
        return true;
      },
    );
    assert.equal(fs.existsSync(destination), false);
    assert.deepEqual(leftoverStaging(directory), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('curl check 能识别本机 curl 版本', { skip: skipCurl }, async () => {
  const adapter = makeAdapter();
  const result = await adapter.check(curlCommand);
  assert.equal(result.available, true);
  assert.match(result.version, /^\d+\.\d+/);
  assert.equal(result.error, '');
  const missing = await adapter.check('petrel-missing-curl-binary');
  assert.equal(missing.available, false);
  assert.ok(missing.error.length > 0);
});

test('多片下载中某一片立即失败：其余在途 curl 被联动中止，错误码保留原始 httpStatus', { skip: skipCurl }, async () => {
  // 4 片（每片 64 KiB）：part-1（起始 65536）立即 503，其余分片只回响应头不回正文。
  // 没有联动中止时，其余分片会把 curl 的低速超时（20s）拖满 transfer 才结束。
  const server = await startServer({ failStart: 64 * 1024, hangOthers: true });
  const directory = makeTempDir();
  const destination = path.join(directory, 'abort.bin');
  const adapter = makeAdapter({ connections: 4, minPartSize: 64 * 1024 });
  const control = createControl();
  try {
    const startedAt = Date.now();
    await assert.rejects(
      adapter.transfer(contextFor({ url: server.url(), destination, adapter, control })),
      error => {
        assert.equal(error.code, 'httpStatus');
        assert.equal(error.status, 503);
        return true;
      },
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 3000, '失败已知后应尽快 reject（实际 ' + elapsed + 'ms）');
    assert.equal(fs.existsSync(destination), false);
    assert.deepEqual(leftoverStaging(directory), []);
  } finally {
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
