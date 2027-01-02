'use strict';

// curl 纯函数单测：分片规划 / 续传区间 / 配置生成 / write-out 与响应头解析 / 退出码分类。
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  CURL_LIMITS, planRanges, remainingRange, buildCurlConfig, classifyCurlExit,
  parseWriteOut, parseProbe, parseTotalFromHeaders,
} = require('../src/main/download-engines/curl-plan');
const { classifyEngineError } = require('../src/main/download-engines/chain');

test('planRanges：小于 2 MiB 或总长未知走单流，恰好 4 MiB 切 4 片', () => {
  assert.equal(CURL_LIMITS.connections, 4);
  assert.equal(CURL_LIMITS.minPartSize, 1024 * 1024);
  assert.equal(planRanges(1048576, { connections: 4, minPartSize: 1048576 }), null);
  assert.equal(planRanges(1024, CURL_LIMITS), null);
  assert.equal(planRanges(0, CURL_LIMITS), null);
  assert.equal(planRanges(Number.NaN, CURL_LIMITS), null);
  assert.equal(planRanges(-5, CURL_LIMITS), null);

  const plan = planRanges(4 * 1048576, { connections: 4, minPartSize: 1048576 });
  assert.equal(plan.total, 4 * 1048576);
  assert.equal(plan.parts.length, 4);
  assert.deepEqual(plan.parts[0], { index: 0, start: 0, end: 1048575, length: 1048576 });
  assert.deepEqual(plan.parts[3], { index: 3, start: 3145728, end: 4194303, length: 1048576 });
});

test('planRanges：非整除时末片更短，区间连续无缝且长度之和等于总长', () => {
  const total = 5000000;
  const plan = planRanges(total, { connections: 4, minPartSize: 1048576 });
  assert.equal(plan.parts.length, 4);
  let covered = 0;
  for (const [index, part] of plan.parts.entries()) {
    assert.equal(part.index, index);
    assert.equal(part.start, covered);
    assert.equal(part.length, part.end - part.start + 1);
    covered = part.end + 1;
  }
  assert.equal(covered, total);
  assert.equal(plan.parts.reduce((sum, part) => sum + part.length, 0), total);
  assert.ok(plan.parts.at(-1).length <= plan.parts[0].length);
});

test('planRanges：connections 上限生效，小分片阈值下发更多分片', () => {
  const plan = planRanges(8 * 1048576, { connections: 8, minPartSize: 1048576 });
  assert.equal(plan.parts.length, 8);
  const capped = planRanges(10 * 1048576, { connections: 3, minPartSize: 1048576 });
  assert.equal(capped.parts.length, 3);
  // 注入更小的 minPartSize 后，256 KiB 文件也能切成 4 片
  const small = planRanges(256 * 1024, { connections: 4, minPartSize: 64 * 1024 });
  assert.equal(small.parts.length, 4);
  assert.equal(small.parts.reduce((sum, part) => sum + part.length, 0), 256 * 1024);
});

test('remainingRange：0 / 部分 / 越界 / 已完整', () => {
  const part = { index: 1, start: 1000, end: 1999, length: 1000 };
  assert.deepEqual(remainingRange(part, 0), { from: 1000, to: 1999, expected: 1000 });
  assert.deepEqual(remainingRange(part, 999), { from: 1999, to: 1999, expected: 1 });
  assert.equal(remainingRange(part, 1000), null);
  assert.equal(remainingRange(part, 5000), null);
  assert.deepEqual(remainingRange(part, -10), { from: 1000, to: 1999, expected: 1000 });
});

test('buildCurlConfig：安全项齐全，range 与 continue-at 不同时出现', () => {
  const text = buildCurlConfig({
    url: 'https://example.com/a b.bin',
    output: 'C:\\tmp\\part-0.seg',
    range: '0-1023',
    cookieFile: 'C:\\tmp\\cookies.txt',
    userAgent: 'PetrelTest/1.0',
    proxy: 'http://127.0.0.1:7890',
    writeOut: '%{http_code} %{size_download}',
    limits: CURL_LIMITS,
  });
  const lines = text.trimEnd().split('\n');
  assert.ok(lines.includes('url = "https://example.com/a b.bin"'));
  assert.ok(lines.includes('proto = "=http,https"'));
  assert.ok(lines.includes('proto-redir = "=http,https"'));
  assert.ok(lines.includes('globoff'));
  assert.ok(lines.includes('location'));
  assert.ok(lines.includes('fail'));
  assert.ok(lines.includes('silent'));
  assert.ok(lines.includes('show-error'));
  assert.ok(lines.includes('no-progress-meter'));
  assert.ok(lines.includes('max-redirs = ' + CURL_LIMITS.maxRedirs));
  assert.ok(lines.includes('connect-timeout = ' + CURL_LIMITS.connectTimeout));
  assert.ok(lines.includes('speed-limit = ' + CURL_LIMITS.speedLimit));
  assert.ok(lines.includes('speed-time = ' + CURL_LIMITS.speedTime));
  assert.ok(lines.includes('cookie = "C:\\\\tmp\\\\cookies.txt"'));
  assert.ok(lines.includes('user-agent = "PetrelTest/1.0"'));
  assert.ok(lines.includes('proxy = "http://127.0.0.1:7890"'));
  assert.ok(lines.includes('write-out = "%{http_code} %{size_download}"'));
  assert.ok(lines.includes('range = "0-1023"'));
  assert.equal(lines.some(line => line.startsWith('continue-at')), false);
  // 不能出现会破坏「原样落盘」或降低安全性的开关
  for (const forbidden of ['insecure', 'location-trusted', 'compressed', 'retry']) {
    assert.equal(text.includes(forbidden), false, '不应出现 ' + forbidden);
  }

  const resumed = buildCurlConfig({ url: 'https://example.com/f', output: 'out', continueAt: '-', range: '' });
  assert.ok(resumed.includes('continue-at = "-"'));
  assert.equal(resumed.includes('\nrange'), false);
  assert.equal(resumed.includes('cookie'), false);
  assert.equal(resumed.includes('proxy'), false);
  assert.equal(resumed.includes('user-agent'), false);
});

test('quote 剥离换行并转义引号与反斜杠，防止 -K 配置注入', () => {
  const text = buildCurlConfig({
    url: 'https://example.com/f\noutput = "C:\\evil"\r\ninsecure',
    output: 'C:\\tmp\\a\\"b',
  });
  const lines = text.trimEnd().split('\n');
  assert.equal(lines.filter(line => line.startsWith('output = ')).length, 1);
  assert.equal(lines.filter(line => line.startsWith('url = ')).length, 1);
  assert.ok(lines.includes('url = "https://example.com/foutput = \\"C:\\\\evil\\"insecure"'));
  // 注入的换行被剥离：既没有多出 output 行，也没有独立成行的 insecure 选项
  assert.equal(lines.some(line => /^insecure/.test(line)), false);
  assert.equal(lines.filter(line => line.startsWith('output = ')).length, 1);
  // 生成文本每行都是 key = value 结构（可被逐行解析），行数等于固定项数量
  for (const line of lines) assert.match(line, /^[a-z-]+(?: = .+)?$/);
});

test('parseWriteOut 解析两字段/三字段 write-out 并容忍噪声', () => {
  assert.deepEqual(parseWriteOut('206 262144'), { http: 206, size: 262144, contentType: '' });
  assert.deepEqual(parseWriteOut('200 1048576 application/octet-stream\n'), {
    http: 200, size: 1048576, contentType: 'application/octet-stream',
  });
  assert.deepEqual(parseWriteOut('warning: noise\n206 1 text/html; charset=utf-8'), {
    http: 206, size: 1, contentType: 'text/html; charset=utf-8',
  });
  assert.deepEqual(parseWriteOut(''), { http: 0, size: 0, contentType: '' });
  assert.deepEqual(parseWriteOut('totally unrelated'), { http: 0, size: 0, contentType: '' });
  assert.deepEqual(parseWriteOut(undefined), { http: 0, size: 0, contentType: '' });
  assert.deepEqual(parseWriteOut('206 262144'), parseWriteOut('206 262144\n'));
});

test('parseTotalFromHeaders 取最后一个 content-range，parseProbe 组合 write-out 与响应头', () => {
  assert.equal(parseTotalFromHeaders('content-range: bytes 0-0/1048576\r\n'), 1048576);
  const multi = [
    'HTTP/1.1 302 Found', 'location: /next', '',
    'HTTP/1.1 206 Partial Content', 'Content-Range: bytes 0-0/5000000', '',
  ].join('\r\n');
  assert.equal(parseTotalFromHeaders(multi), 5000000);
  assert.equal(parseTotalFromHeaders('HTTP/1.1 200 OK\r\ncontent-length: 10\r\n'), 0);
  assert.equal(parseTotalFromHeaders(''), 0);
  assert.equal(parseTotalFromHeaders(undefined), 0);

  const probe = parseProbe({ stdout: '206 1 application/octet-stream', headers: 'content-range: bytes 0-0/4096' });
  assert.deepEqual(probe, { http: 206, size: 1, contentType: 'application/octet-stream', total: 4096 });
});

test('classifyCurlExit 逐条映射退出码', () => {
  const cases = [
    [28, 'timeout'],
    [18, 'network'],
    [33, 'rangeError'],
    [36, 'rangeError'],
    [6, 'network'],
    [7, 'network'],
    [52, 'network'],
    [55, 'network'],
    [56, 'network'],
    [35, 'network'],
    [60, 'network'],
    [51, 'network'],
    [54, 'network'],
    [47, 'fatal'],
    [1, 'fatal'],
    [2, 'fatal'],
    [3, 'fatal'],
    [23, 'fatal'],
    [999, 'failed'],
    [-1, 'failed'],
  ];
  for (const [code, expected] of cases) {
    const error = classifyCurlExit({ code }, {});
    assert.equal(error.code, expected, 'exit ' + code);
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes(String(code)) || expected === 'network');
  }
  const httpError = classifyCurlExit({ code: 22 }, { http: 404, size: 0 });
  assert.equal(httpError.code, 'httpStatus');
  assert.equal(httpError.status, 404);
});

test('httpStatus 的 stopChain 判定与 classifyEngineError 配合', () => {
  const notFound = classifyEngineError(classifyCurlExit({ code: 22 }, { http: 404 }));
  assert.equal(notFound.code, 'httpStatus');
  assert.equal(notFound.stopChain, true);
  for (const status of [408, 416, 429]) {
    const retryable = classifyEngineError(classifyCurlExit({ code: 22 }, { http: status }));
    assert.equal(retryable.code, 'httpStatus');
    assert.equal(retryable.stopChain, false, 'HTTP ' + status + ' 不应停止链');
  }
  // 403 也是终态 4xx；5xx 属于可换引擎重试
  assert.equal(classifyEngineError(classifyCurlExit({ code: 22 }, { http: 403 })).stopChain, true);
  assert.equal(classifyEngineError(classifyCurlExit({ code: 22 }, { http: 503 })).stopChain, false);
  assert.equal(classifyEngineError(classifyCurlExit({ code: 28 }, {})).stopChain, false);
});
