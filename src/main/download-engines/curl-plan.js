'use strict';

// curl 引擎的纯逻辑：分片规划、续传区间、-K 配置生成、write-out 解析、响应头解析、退出码分类。
// 硬约束：本文件不得 require node:fs / child_process（保证纯函数可单测）。

const CURL_LIMITS = {
  connections: 4,            // 并发分片数（aria2 为 8；curl 默认取 4）
  minPartSize: 1024 * 1024,  // 1 MiB：小于 2 MiB 不切片
  pollInterval: 250,         // 进度轮询间隔（ms）
  connectTimeout: 5,         // --connect-timeout 5（对齐 aria2）
  speedLimit: 1024,          // --speed-limit 1024
  speedTime: 20,             // --speed-time 20（<1KB/s 持续 20s → exit 28）
  maxRedirs: 5,
  checkTimeoutMs: 5000,
  writeChunkSize: 0,         // 占位，流式 append 用默认 highWaterMark
};

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(number)));
}

// curl 配置文件的值必须加双引号并转义：配置按行解析，注入换行等价于注入任意 curl 选项。
function quote(value) {
  return '"' + String(value).replace(/[\r\n]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

// 分片规划：未知总长或被禁（connections=1）时返回 null 表示走单流；分片区间连续且无缝覆盖 [0, total-1]。
function planRanges(total, { connections = CURL_LIMITS.connections, minPartSize = CURL_LIMITS.minPartSize } = {}) {
  if (!Number.isFinite(total) || total <= 0) return null;
  const desired = clampInteger(connections, 1, 16, CURL_LIMITS.connections);
  const minimum = clampInteger(minPartSize, 1, Number.MAX_SAFE_INTEGER, CURL_LIMITS.minPartSize);
  const count = Math.max(1, Math.min(desired, Math.floor(total / minimum) || 1));
  if (count <= 1) return null;
  const size = Math.ceil(total / count);
  const parts = [];
  for (let start = 0, index = 0; start < total; start += size, index++) {
    const end = Math.min(total - 1, start + size - 1);
    parts.push({ index, start, end, length: end - start + 1 });
  }
  return { total, parts };
}

// 续传区间：have = 该片已落盘字节（0..part.length）；已完整返回 null。
function remainingRange(part, have) {
  const clamped = Math.max(0, Math.min(Number(have) || 0, part.length));
  if (clamped >= part.length) return null;
  return { from: part.start + clamped, to: part.end, expected: part.length - clamped };
}

// 生成 -K 配置文件文本。range 与 continue-at 互斥（实测同时出现 curl exit 2），由调用方保证只传其一。
function buildCurlConfig({
  url, output, range = '', cookieFile = '', userAgent = '', proxy = '',
  writeOut = '', continueAt = '', headerFile = '', limits = CURL_LIMITS,
} = {}) {
  const merged = { ...CURL_LIMITS, ...(limits || {}) };
  const lines = [
    'url = ' + quote(url),
    'output = ' + quote(output),
    range ? 'range = ' + quote(range) : null,
    continueAt ? 'continue-at = ' + quote(continueAt) : null,   // 仅单流续传用 '-'，绝不与 range 同用
    cookieFile ? 'cookie = ' + quote(cookieFile) : null,        // Netscape 文件，0600
    userAgent ? 'user-agent = ' + quote(userAgent) : null,
    proxy ? 'proxy = ' + quote(proxy) : null,
    headerFile ? 'dump-header = ' + quote(headerFile) : null,
    'proto = "=http,https"',
    'proto-redir = "=http,https"',
    'globoff',
    'location',
    'max-redirs = ' + merged.maxRedirs,
    'connect-timeout = ' + merged.connectTimeout,
    'speed-limit = ' + merged.speedLimit,
    'speed-time = ' + merged.speedTime,
    'silent', 'show-error', 'fail', 'no-progress-meter',
    writeOut ? 'write-out = ' + quote(writeOut) : null,
  ].filter(Boolean);
  return lines.join('\n') + '\n';
}

// 解析 write-out（"%{http_code} %{size_download} [%{content_type}]"，可被噪声包围）。
function parseWriteOut(text) {
  const lines = String(text ?? '').split(/[\r\n]+/).map(line => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index--) {
    const match = lines[index].match(/^(\d{3})\s+(\d+)(?:\s+(.+))?$/);
    if (match) {
      return { http: Number(match[1]), size: Number(match[2]), contentType: (match[3] || '').trim() };
    }
  }
  return { http: 0, size: 0, contentType: '' };
}

// 从 curl 的 -D 响应头文件里取总长度：可能有多个响应块（302 后再 206），取最后一个 content-range。
function parseTotalFromHeaders(text) {
  const raw = String(text ?? '');
  let total = 0;
  const pattern = /^content-range:\s*bytes\s+\d+-\d+\/(\d+)\s*$/gim;
  for (const match of raw.matchAll(pattern)) total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

// 探测结果 = write-out 的 http/size/content-type + 响应头里的总长度。
function parseProbe({ stdout = '', headers = '' } = {}) {
  return { ...parseWriteOut(stdout), total: parseTotalFromHeaders(headers) };
}

function exitError(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra && typeof extra === 'object') Object.assign(error, extra);
  return error;
}

// 退出码分类（curl 退出码表实测见架构规格 §5.9）。返回带 code 的 Error 供适配器 throw。
function classifyCurlExit(result, sample = {}) {
  const code = typeof result?.code === 'number' ? result.code : -1;
  const http = Number(sample?.http) || 0;
  const suffix = ' (curl exit ' + code + ')';
  if (code === 22) return exitError('httpStatus', 'HTTP ' + http + suffix, { status: http });
  if (code === 28) return exitError('timeout', 'curl timed out' + suffix);
  if (code === 18) return exitError('network', 'curl transfer interrupted' + suffix);
  if (code === 33 || code === 36) return exitError('rangeError', 'curl range error' + suffix);
  if ([6, 7, 52, 55, 56, 35, 60, 51, 54].includes(code)) return exitError('network', 'curl network error' + suffix);
  if (code === 47) return exitError('fatal', 'curl too many redirects' + suffix);
  if (code === 1 || code === 2 || code === 3) return exitError('fatal', 'curl rejected the request' + suffix);
  if (code === 23) return exitError('fatal', 'curl write error' + suffix);
  return exitError('failed', 'curl exited with code ' + code);
}

module.exports = {
  CURL_LIMITS,
  clampInteger,
  quote,
  planRanges,
  remainingRange,
  partRemaining: remainingRange,
  buildCurlConfig,
  parseWriteOut,
  parseProbe,
  parseTotalFromHeaders,
  parseProbeHeaders: parseTotalFromHeaders,
  classifyCurlExit,
};
