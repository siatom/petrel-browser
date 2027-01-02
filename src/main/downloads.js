'use strict';

const fs = require('node:fs/promises');
const { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { t } = require('./i18n');

// 已完成/已取消/中断记录的保留条数（活跃与暂停的下载不参与淘汰）。
const MAX_HISTORY_ROWS = 500;
const METHOD_CACHE_LIMIT = 256;
const METHOD_CACHE_TTL = 60_000;
const PROGRESS_INTERVAL = 250;
const NATIVE_TICK = 500;
const PERSIST_DELAY = 300;
const FALLBACK_TIMEOUT = 15_000;

function createControl() {
  let paused = false;
  let wake;
  const pauseHandlers = new Set();
  const controller = new AbortController();
  return {
    signal: controller.signal,
    get paused() { return paused; },
    pause() {
      if (paused) return;
      paused = true;
      for (const handler of pauseHandlers) handler();
    },
    resume() {
      if (!paused) return;
      paused = false;
      const resolve = wake;
      wake = null;
      resolve?.();
    },
    cancel() {
      controller.abort();
      const resolve = wake;
      wake = null;
      resolve?.();
    },
    waitIfPaused() {
      if (!paused || controller.signal.aborted) return Promise.resolve();
      return new Promise(resolve => { wake = resolve; });
    },
    onPause(handler) {
      pauseHandlers.add(handler);
      return () => pauseHandlers.delete(handler);
    },
  };
}

function normalizeAria2Command(value) {
  return typeof value === 'string' ? value.trim().replace(/^"(.*)"$/, '$1') : '';
}

function resolveAria2Command(command) {
  if (!command) return '';
  if (command.includes('/') || command.includes('\\')) {
    const resolved = path.resolve(command);
    try {
      return statSync(resolved).isFile() ? resolved : '';
    } catch {
      return '';
    }
  }
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).map(item => item.toLowerCase())
    : [''];
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, command + extension);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return '';
}

function checkAria2(command) {
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, ['--version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      finish({ available: false, version: '', error: t('aria2.check.failed') });
      return;
    }
    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      finish({ available: false, version: '', error: t('aria2.check.timeout') });
    }, 5000);
    child.stdout.setEncoding('utf8');
    child.stderr.resume();
    child.stdout.on('data', chunk => { output += chunk; });
    child.once('error', error => {
      clearTimeout(timer);
      finish({ available: false, version: '', error: error.code === 'ENOENT' ? t('aria2.check.notFound') : t('aria2.check.failed') });
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        finish({ available: false, version: '', error: t('aria2.check.broken') });
        return;
      }
      const match = output.match(/aria2\s+version\s+([^\s]+)/i);
      if (!match) {
        finish({ available: false, version: '', error: t('aria2.check.notAria2') });
        return;
      }
      finish({ available: true, version: match[1], error: '' });
    });
  });
}

// 把 Chromium 的代理规则（如 "PROXY 127.0.0.1:7890; DIRECT"）转换为 aria2 的 --all-proxy 值。
function parseProxyRule(text) {
  if (typeof text !== 'string') return '';
  const rules = text.split(';').map(part => part.trim()).filter(Boolean);
  if (!rules.length || /^DIRECT$/i.test(rules[0])) return '';
  const match = rules[0].match(/^(PROXY|HTTPS|SOCKS5?|SOCKS4)\s+(\S+)$/i);
  if (!match) return '';
  const kind = match[1].toUpperCase();
  const server = match[2];
  return (kind.startsWith('SOCKS') ? 'socks5://' : 'http://') + server;
}

function buildAria2Args({ directory, cookieFile, userAgent, proxy = '', platform = process.platform }) {
  const args = [
    '--no-conf', '--no-netrc', '--follow-torrent=false', '--follow-metalink=false',
    '--split=8', '--max-connection-per-server=8', '--min-split-size=1M',
    '--file-allocation=none', '--auto-file-renaming=false', '--allow-overwrite=true',
    '--continue=true', '--auto-save-interval=1', '--content-disposition-default-utf8=true',
    // 失败尽快回退到内置引擎：单次尝试 + 较短超时，避免用户长时间等待后再重下。
    '--max-tries=1', '--connect-timeout=5', '--timeout=10',
    '--summary-interval=0', '--download-result=hide', '--console-log-level=warn',
    '--enable-color=false', '--show-console-readout=true', '--human-readable=false',
    '--dir=' + directory, '--load-cookies=' + cookieFile,
    '--user-agent=' + userAgent, '--input-file=-',
  ];
  // --stop-with-process 在 Windows 版 aria2 不可用，传入会导致进程直接报错退出。
  if (platform !== 'win32') args.push('--stop-with-process=' + process.pid);
  if (proxy) args.push('--all-proxy=' + proxy);
  return args;
}

const PROGRESS_PATTERN = /\[#\w+\s+(\d+)B?\/(\d+)B?(?:\(\d+%\))?\s+CN:(\d+)\s+DL:(\d+)B?(?=[\s\]])/g;

function extractProgress(buffer) {
  const samples = [...String(buffer || '').matchAll(PROGRESS_PATTERN)];
  const sample = samples.at(-1);
  if (!sample) return null;
  return {
    received: Number(sample[1]),
    total: Number(sample[2]),
    connections: Number(sample[3]),
    speed: Number(sample[4]),
    tail: sample.index + sample[0].length,
  };
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function transfer({ url, destination, expectedSize, mimeType, cookies, userAgent, command, proxy = '', control, progress }) {
  const directory = await fs.mkdtemp(path.join(path.dirname(destination), '.petrel-'));
  const staging = path.join(directory, 'download');
  let privateDirectory;
  try {
    privateDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'petrel-cookies-'));
    const cookieFile = path.join(privateDirectory, 'cookies.txt');
    const lines = cookies.map(cookie => [
      cookie.domain, cookie.hostOnly ? 'FALSE' : 'TRUE', cookie.path, cookie.secure ? 'TRUE' : 'FALSE',
      Math.floor(cookie.expirationDate ?? 0), cookie.name, cookie.value,
    ].join('\t'));
    await fs.writeFile(cookieFile, ['# Netscape HTTP Cookie File', ...lines, ''].join('\n'), { mode: 0o600 });
    const args = buildAria2Args({ directory, cookieFile, userAgent, proxy });

    while (true) {
      control.signal.throwIfAborted();
      await control.waitIfPaused();
      control.signal.throwIfAborted();
      const child = spawn(command || 'aria2c', args, { windowsHide: true, signal: control.signal, stdio: ['pipe', 'pipe', 'pipe'] });
      let interrupted = false;
      const detachPause = control.onPause(() => {
        interrupted = true;
        child.kill();
      });
      child.stdin.on('error', () => {});
      child.stdin.end(url + '\n  out=download\n');
      child.stderr.resume();
      child.stdout.setEncoding('utf8');
      let buffer = '';
      child.stdout.on('data', chunk => {
        buffer = (buffer + chunk).slice(-4096);
        const sample = extractProgress(buffer);
        if (!sample) return;
        buffer = buffer.slice(sample.tail);
        progress({ received: sample.received, total: sample.total, connections: sample.connections, speed: sample.speed });
      });
      let processError;
      const code = await new Promise(resolve => {
        child.once('error', error => { processError = error; });
        child.once('close', resolve);
      });
      detachPause();
      if (processError) throw processError;
      control.signal.throwIfAborted();
      if (interrupted) continue;
      if (control.paused && code !== 0) continue;
      if (code !== 0) throw new Error('aria2c exited with code ' + code);
      break;
    }

    const size = (await fs.stat(staging)).size;
    // 完整性与大小校验不完全依赖 expectedSize：Chromium 的 getTotalBytes() 可能是解码后长度（gzip 等），
    // 与 aria2 实际落盘字节数口径不同。aria2 退出码 0 已代表传输完成，这里只在明显异常（0 字节）时报错。
    if (expectedSize > 0 && size === 0) throw codedError('sizeMismatch', t('download.error.sizeMismatch'));
    if (!expectedSize && mimeType !== 'text/html') {
      const file = await fs.open(staging, 'r');
      try {
        const prefix = Buffer.alloc(512);
        const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
        if (/^\s*<(?:!doctype\s+html|html\b)/i.test(prefix.toString('utf8', 0, bytesRead))) {
          throw codedError('htmlResponse', t('download.error.htmlResponse'));
        }
      } finally {
        await file.close();
      }
    }
    control.signal.throwIfAborted();
    await fs.rename(staging, destination);
    return size;
  } finally {
    await Promise.all([
      fs.rm(directory, { recursive: true, force: true }),
      privateDirectory && fs.rm(privateDirectory, { recursive: true, force: true }),
    ]);
  }
}

function isTerminalState(state) {
  return state !== 'active' && state !== 'paused';
}

// 保留所有活跃/暂停记录，终态历史只保留最近 limit 条（按 startedAt 淘汰最旧）。
function trimHistoryRows(rows, limit = MAX_HISTORY_ROWS) {
  if (!Array.isArray(rows) || rows.length <= limit) return rows;
  const terminal = rows.filter(row => isTerminalState(row.state));
  const overflow = terminal.length - limit;
  if (overflow <= 0) return rows;
  const dropped = new Set(terminal.slice().sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)).slice(0, overflow));
  return rows.filter(row => !dropped.has(row));
}

function loadRows(file) {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(saved)) return [];
    const rows = saved.filter(row => row && typeof row.id === 'string' && typeof row.name === 'string' &&
      typeof row.startedAt === 'number' && ['active', 'paused', 'completed', 'cancelled', 'interrupted'].includes(row.state));
    return trimHistoryRows(rows);
  } catch {
    return [];
  }
}

// 自动命名时清理 Windows 非法字符、保留设备名与结尾点/空格，避免保存失败。
function safeFileName(value) {
  let name = String(value || '').split(/[\\/]/).pop().replace(/\0/g, '');
  name = name.replace(/[<>:"|?*\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/g, '');
  if (!name || name === '.' || name === '..') return 'download';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) name = '_' + name;
  if (name.length > 180) {
    const extension = path.extname(name);
    const keepExtension = extension.length > 30 ? '' : extension;
    name = name.slice(0, 180 - keepExtension.length) + keepExtension;
  }
  return name || 'download';
}

// 落盘前脱敏 URL 中常见的凭据类查询参数（内存中仍保留完整地址供复制链接使用）。
function redactDownloadUrl(raw) {
  if (typeof raw !== 'string' || !raw) return raw;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return raw;
    let changed = false;
    for (const key of [...parsed.searchParams.keys()]) {
      if (/(token|key|secret|sign|auth|pass|credential|session)/i.test(key)) {
        parsed.searchParams.set(key, '***');
        changed = true;
      }
    }
    return changed ? parsed.toString() : raw;
  } catch {
    return raw;
  }
}

function pathKey(target) {
  const normalized = path.resolve(target);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function uniqueDestination(directory, name, reserved) {
  try {
    mkdirSync(directory, { recursive: true });
  } catch {
    return '';
  }
  const extension = path.extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  for (let index = 0; index < 1000; index++) {
    const candidate = path.join(directory, index === 0 ? name : stem + ' (' + index + ')' + extension);
    if (existsSync(candidate)) continue;
    if (reserved && reserved.has(pathKey(candidate))) continue;
    if (reserved) reserved.add(pathKey(candidate));
    return candidate;
  }
  return '';
}

function createDownloads(options) {
  const {
    dialog, window, session, downloadsPath, file, aria2Command, downloadOptions, publish,
    publishProgress, shouldPublish, observeResponse, onStart, onDone,
  } = options;
  const transferFile = typeof options.transfer === 'function' ? options.transfer : transfer;
  const downloads = new Map();
  const reservedPaths = new Set();
  const recentMethods = new Map();
  const pendingFallbacks = new Map();
  const aria2Resolved = new Map();
  const nativeTickers = new Map();
  let nativeInterval = null;
  let progressTimer = null;
  const pendingProgress = new Map();
  let persistTimer = null;
  let writeChain = Promise.resolve();
  let writeSeq = 0;
  let syncedSeq = 0;
  let lastPersistErrorAt = 0;

  for (const row of loadRows(file)) {
    downloads.set(row.id, {
      row: {
        id: row.id,
        name: row.name,
        url: typeof row.url === 'string' ? row.url : undefined,
        startedAt: row.startedAt,
        total: Number.isFinite(row.total) ? row.total : 0,
        path: typeof row.path === 'string' ? row.path : undefined,
        received: Number.isFinite(row.received) ? row.received : 0,
        connections: 0,
        speed: 0,
        state: row.state === 'active' || row.state === 'paused' ? 'interrupted' : row.state,
        engine: typeof row.engine === 'string' ? row.engine : 'Chromium',
        missing: false,
        ...(typeof row.error === 'string' ? { error: row.error } : {}),
      },
      mode: 'native',
      item: null,
      control: null,
      settled: true,
      reservedPath: '',
      fallbackKey: '',
      cancel: null,
      pause: null,
      resume: null,
    });
  }

  function canPublish() {
    if (typeof shouldPublish !== 'function') return true;
    try {
      return !!shouldPublish();
    } catch {
      return true;
    }
  }

  function clearPendingProgress() {
    pendingProgress.clear();
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
  }

  function update() {
    clearPendingProgress();
    publish([...downloads.values()].map(({ row }) => row));
  }

  function scheduleProgress(row) {
    if (!canPublish()) return;
    pendingProgress.set(row.id, {
      id: row.id,
      received: row.received,
      total: row.total,
      speed: row.speed,
      connections: row.connections,
    });
    if (progressTimer) return;
    progressTimer = setTimeout(() => {
      progressTimer = null;
      if (!pendingProgress.size) return;
      const patches = [...pendingProgress.values()];
      pendingProgress.clear();
      if (!canPublish()) return;
      if (typeof publishProgress === 'function') publishProgress(patches);
      else publish([...downloads.values()].map(({ row: current }) => current));
    }, PROGRESS_INTERVAL);
    progressTimer.unref?.();
  }

  function serializableRows() {
    const rows = [...downloads.values()].map(({ row }) => ({
      id: row.id,
      name: row.name,
      url: row.url ? redactDownloadUrl(row.url) : undefined,
      startedAt: row.startedAt,
      total: row.total,
      path: row.path,
      received: row.received,
      state: row.state,
      engine: row.engine,
      ...(row.error ? { error: row.error } : {}),
    }));
    return trimHistoryRows(rows);
  }

  function reportPersistError(error) {
    const now = Date.now();
    if (now - lastPersistErrorAt < 5000) return;
    lastPersistErrorAt = now;
    try {
      options.onPersistError?.(error);
    } catch {}
    try {
      console.warn('[downloads] persist failed:', error?.message || error);
    } catch {}
  }

  function writeSyncNow() {
    if (!file) return;
    const rows = serializableRows();
    const mySeq = ++writeSeq;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file + '.tmp', JSON.stringify(rows, null, 2), 'utf8');
      renameSync(file + '.tmp', file);
      syncedSeq = mySeq;
    } catch (error) {
      reportPersistError(error);
    }
  }

  // 防抖异步落盘；进度更新不触发写盘，仅状态变化（开始/暂停/继续/结束）调用。
  function persist() {
    if (!file) return;
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      const rows = serializableRows();
      const mySeq = ++writeSeq;
      const tmp = file + '.tmp.' + mySeq;
      writeChain = writeChain.then(async () => {
        if (mySeq < syncedSeq) return;
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(tmp, JSON.stringify(rows, null, 2), 'utf8');
        await fs.rename(tmp, file);
      }).catch(reportPersistError);
    }, PERSIST_DELAY);
    persistTimer.unref?.();
  }

  function flush() {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    writeSyncNow();
  }
  Object.defineProperty(downloads, 'save', { value: flush });

  function stopNativeTickerIfIdle() {
    if (nativeTickers.size || !nativeInterval) return;
    clearInterval(nativeInterval);
    nativeInterval = null;
  }

  function tickNative() {
    const now = performance.now();
    for (const sample of nativeTickers.values()) {
      const entry = sample.entry;
      if (entry.settled || !entry.item) continue;
      let received = 0;
      let total = 0;
      try {
        received = entry.item.getReceivedBytes();
        total = entry.item.getTotalBytes();
      } catch {
        continue;
      }
      const elapsed = Math.max(1, now - sample.time);
      entry.row.received = received;
      entry.row.total = total;
      entry.row.speed = Math.max(0, (received - sample.bytes) * 1000 / elapsed);
      sample.bytes = received;
      sample.time = now;
      scheduleProgress(entry.row);
    }
  }

  function ensureNativeTicker() {
    if (nativeInterval || !nativeTickers.size) return;
    nativeInterval = setInterval(tickNative, NATIVE_TICK);
    nativeInterval.unref?.();
  }

  function cancelPendingFallback(entry) {
    if (!entry.fallbackKey) return;
    const pending = pendingFallbacks.get(entry.fallbackKey);
    if (pending) {
      clearTimeout(pending.timer);
      pendingFallbacks.delete(entry.fallbackKey);
    }
    entry.fallbackKey = '';
  }

  function finish(entry, state, errorMessage) {
    if (entry.settled) return;
    entry.settled = true;
    nativeTickers.delete(entry.row.id);
    stopNativeTickerIfIdle();
    if (entry.fallbackKey) cancelPendingFallback(entry);
    if (entry.reservedPath) {
      reservedPaths.delete(pathKey(entry.reservedPath));
      entry.reservedPath = '';
    }
    entry.row.state = state;
    entry.row.speed = 0;
    if (errorMessage) entry.row.error = errorMessage;
    else if (state === 'completed') delete entry.row.error;
    entry.cancel = entry.pause = entry.resume = null;
    pendingProgress.delete(entry.row.id);
    persist();
    update();
    if (typeof onDone === 'function') {
      try { onDone(entry.row); } catch {}
    }
  }

  function createEntry(row, reservedPath) {
    const entry = {
      row,
      mode: 'native',
      item: null,
      control: null,
      settled: false,
      reservedPath: reservedPath || '',
      fallbackKey: '',
      cancel: null,
      pause: null,
      resume: null,
    };
    entry.pause = () => {
      if (entry.settled || entry.row.state !== 'active') return;
      entry.row.state = 'paused';
      entry.row.speed = 0;
      if (entry.mode === 'native') {
        if (entry.item) {
          const sample = nativeTickers.get(entry.row.id);
          if (sample) {
            sample.bytes = entry.row.received;
            sample.time = performance.now();
          }
          try { entry.item.pause(); } catch {}
        }
      } else if (entry.control) {
        entry.control.pause();
      }
      persist();
      update();
    };
    entry.resume = () => {
      if (entry.settled || entry.row.state !== 'paused') return;
      entry.row.state = 'active';
      if (entry.mode === 'native') {
        if (entry.item) {
          const sample = nativeTickers.get(entry.row.id);
          if (sample) {
            sample.bytes = entry.row.received;
            sample.time = performance.now();
          }
          try { entry.item.resume(); } catch {}
        }
      } else if (entry.control) {
        entry.control.resume();
      }
      persist();
      update();
    };
    entry.cancel = () => {
      if (entry.settled) return;
      if (entry.mode === 'aria' && entry.control) {
        entry.control.cancel();
        return;
      }
      if (entry.item) {
        try {
          entry.item.cancel();
        } catch {
          finish(entry, 'cancelled');
        }
        return;
      }
      if (entry.fallbackKey) cancelPendingFallback(entry);
      finish(entry, 'cancelled');
    };
    return entry;
  }

  function attachNative(entry, item) {
    entry.mode = 'native';
    entry.item = item;
    entry.row.engine = 'Chromium';
    entry.row.connections = 1;
    entry.row.missing = false;
    let bytes = 0;
    let total = 0;
    try {
      bytes = item.getReceivedBytes();
      total = item.getTotalBytes();
    } catch {}
    entry.row.received = bytes;
    if (total > 0) entry.row.total = total;
    nativeTickers.set(entry.row.id, { entry, bytes, time: performance.now() });
    ensureNativeTicker();
    if (entry.row.state === 'paused') {
      try { item.pause(); } catch {}
    }
    item.once('done', (_, state) => {
      nativeTickers.delete(entry.row.id);
      stopNativeTickerIfIdle();
      if (entry.settled) return;
      let received = entry.row.received;
      try { received = item.getReceivedBytes(); } catch {}
      entry.row.received = received;
      if (state === 'completed') {
        entry.row.total = received;
        finish(entry, 'completed');
      } else if (state === 'cancelled') {
        finish(entry, 'cancelled');
      } else {
        finish(entry, 'interrupted');
      }
    });
  }

  function fallbackKeyFor(contents, url) {
    const id = contents && typeof contents.id === 'number' ? contents.id : 0;
    return id + ' ' + url;
  }

  function takeFallback(contents, url) {
    const key = fallbackKeyFor(contents, url);
    let pending = pendingFallbacks.get(key);
    if (pending) pendingFallbacks.delete(key);
    if (!pending) {
      const now = Date.now();
      for (const [candidate, item] of pendingFallbacks) {
        if (item.url === url && now - item.at < FALLBACK_TIMEOUT) {
          pending = item;
          pendingFallbacks.delete(candidate);
          break;
        }
      }
    }
    if (!pending) return null;
    clearTimeout(pending.timer);
    pending.entry.fallbackKey = '';
    return pending;
  }

  function requestNativeFallback(entry, contents, url, destination) {
    const key = fallbackKeyFor(contents, url);
    const timer = setTimeout(() => {
      if (entry.settled || entry.fallbackKey !== key) return;
      cancelPendingFallback(entry);
      finish(entry, 'interrupted', t('download.error.fallbackFailed'));
    }, FALLBACK_TIMEOUT);
    timer.unref?.();
    entry.fallbackKey = key;
    pendingFallbacks.set(key, { entry, destination, timer, url, at: Date.now() });
    entry.mode = 'native';
    entry.control = null;
    Object.assign(entry.row, { engine: 'Chromium', connections: 1, speed: 0 });
    persist();
    update();
    try {
      if (contents && !(typeof contents.isDestroyed === 'function' && contents.isDestroyed()) && typeof contents.downloadURL === 'function') {
        contents.downloadURL(url);
      } else if (typeof session.downloadURL === 'function') {
        session.downloadURL(url);
      } else {
        throw new Error('downloadURL unavailable');
      }
    } catch {
      cancelPendingFallback(entry);
      finish(entry, 'interrupted', t('download.error.fallbackFailed'));
    }
  }

  function canUseAriaCommand(command) {
    if (!command) return false;
    if (!aria2Resolved.has(command)) aria2Resolved.set(command, resolveAria2Command(command));
    return !!aria2Resolved.get(command);
  }

  function takeNonGetMethod(contents, url) {
    const now = Date.now();
    const key = (contents && typeof contents.id === 'number' ? contents.id : '') + ' ' + url;
    const direct = recentMethods.get(key);
    if (direct) {
      recentMethods.delete(key);
      if (now - direct.at < METHOD_CACHE_TTL) return direct.method;
    }
    for (const [candidate, value] of recentMethods) {
      if (now - value.at >= METHOD_CACHE_TTL) {
        recentMethods.delete(candidate);
        continue;
      }
      if (candidate.endsWith(' ' + url)) {
        recentMethods.delete(candidate);
        return value.method;
      }
    }
    return '';
  }

  // 借助 security.js 的单一响应监听追踪非 GET 下载候选（默认按 GET 处理，不再自行注册 webRequest 监听）。
  if (typeof observeResponse === 'function') {
    observeResponse(details => {
      if (!details || !details.webContentsId) return;
      const method = typeof details.method === 'string' ? details.method.toUpperCase() : '';
      if (!method || method === 'GET') return;
      const type = details.resourceType;
      if (type && type !== 'mainFrame' && type !== 'object') return;
      recentMethods.set(details.webContentsId + ' ' + details.url, { method, at: Date.now() });
      if (recentMethods.size > METHOD_CACHE_LIMIT) recentMethods.delete(recentMethods.keys().next().value);
    });
  }

  window.on('closed', () => {
    for (const entry of downloads.values()) entry.cancel?.();
    flush();
  });

  session.on('will-download', (event, item, contents) => {
    const url = item.getURL();
    const fallback = takeFallback(contents, url);
    if (fallback) {
      if (fallback.entry.settled) {
        event.preventDefault();
        return;
      }
      try { item.setSavePath(fallback.destination); } catch {}
      attachNative(fallback.entry, item);
      persist();
      return;
    }

    const name = safeFileName(item.getFilename());
    const { directory = '', ask = true } = downloadOptions?.() || {};
    const baseDirectory = directory || downloadsPath;
    let destination = '';
    if (!ask) destination = uniqueDestination(baseDirectory, name, reservedPaths);
    if (!destination) {
      destination = dialog.showSaveDialogSync(window, {
        title: t('download.dialog.saveTitle'),
        defaultPath: path.join(ask ? baseDirectory : downloadsPath, name),
      }) || '';
      if (destination) reservedPaths.add(pathKey(destination));
    }
    if (!destination) {
      event.preventDefault();
      return;
    }

    const id = randomUUID();
    const command = aria2Command?.() || process.env.PETREL_ARIA2C || 'aria2c';
    const useAria = /^https?:\/\//i.test(url) && !takeNonGetMethod(contents, url) && canUseAriaCommand(command);
    const declaredTotal = Number(item.getTotalBytes());
    const row = {
      id,
      startedAt: Date.now(),
      name: path.basename(destination),
      url,
      total: Number.isFinite(declaredTotal) ? Math.max(0, declaredTotal) : 0,
      path: destination,
      received: 0,
      connections: 1,
      speed: 0,
      state: 'active',
      engine: useAria ? 'aria2c' : 'Chromium',
      missing: false,
    };
    const entry = createEntry(row, destination);
    downloads.set(id, entry);
    persist();
    // A4 事件上游：可选回调（index.js 注入，用于发布 download:start / download:done 摘要事件）；异常不影响下载流程。
    if (typeof onStart === 'function') {
      try { onStart(row); } catch {}
    }

    if (!useAria) {
      item.setSavePath(destination);
      attachNative(entry, item);
      update();
      return;
    }

    const expectedSize = row.total;
    const mimeType = item.getMimeType();
    // 用 aria2 时直接取消原生下载：避免 Chromium 先落盘首包/占位文件，失败时再走回退重新发起原生下载。
    event.preventDefault();
    entry.mode = 'aria';
    entry.control = createControl();
    const control = entry.control;
    update();

    void (async () => {
      try {
        const [cookies, proxyRule] = await Promise.all([
          session.cookies.get({ url }),
          typeof session.resolveProxy === 'function' ? session.resolveProxy(url).catch(() => '') : Promise.resolve(''),
        ]);
        const size = await transferFile({
          url,
          destination,
          expectedSize,
          mimeType,
          cookies,
          userAgent: session.getUserAgent(),
          command,
          proxy: parseProxyRule(proxyRule),
          control,
          progress: sample => {
            if (entry.settled || entry.mode !== 'aria') return;
            Object.assign(entry.row, {
              received: sample.received,
              total: sample.total || entry.row.total,
              connections: sample.connections,
              speed: sample.speed,
            });
            scheduleProgress(entry.row);
          },
        });
        if (entry.settled) return;
        Object.assign(entry.row, { received: size, total: size, speed: 0 });
        finish(entry, 'completed');
      } catch (error) {
        if (entry.settled) return;
        if (control.signal.aborted) {
          finish(entry, 'cancelled');
          return;
        }
        if (error?.code === 'htmlResponse') {
          finish(entry, 'interrupted', error.message || t('download.error.htmlResponse'));
          return;
        }
        requestNativeFallback(entry, contents, url, destination);
      }
    })();
  });
  return downloads;
}

module.exports = {
  createDownloads,
  transfer,
  checkAria2,
  normalizeAria2Command,
  resolveAria2Command,
  parseProxyRule,
  buildAria2Args,
  extractProgress,
  safeFileName,
  redactDownloadUrl,
  uniqueDestination,
  trimHistoryRows,
};
