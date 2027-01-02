'use strict';

const fs = require('node:fs/promises');
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { t } = require('./i18n');
const { runEngineChain } = require('./download-engines/chain');
const { transfer, checkAria2, parseProxyRule, buildAria2Args, extractProgress } = require('./download-engines/aria2');
const { normalizeCommand, resolveCommand } = require('./download-engines/commands');

// 已完成/已取消/中断记录的保留条数（活跃与暂停的下载不参与淘汰）。
const MAX_HISTORY_ROWS = 500;
const METHOD_CACHE_LIMIT = 256;
const METHOD_CACHE_TTL = 60_000;
const PROGRESS_INTERVAL = 250;
const NATIVE_TICK = 500;
const PERSIST_DELAY = 300;
const FALLBACK_TIMEOUT = 15_000;

// 历史导出名保留：旧调用方（download-controller 之外的脚本/测试）仍按 aria2 命名引用。
const normalizeAria2Command = normalizeCommand;
const resolveAria2Command = resolveCommand;

function createControl() {
  let paused = false;
  // 多分片引擎会有多个 waitIfPaused 等待者（curl 每个 worker 一个），必须全部唤醒。
  const waiters = new Set();
  const pauseHandlers = new Set();
  const controller = new AbortController();
  const wakeAll = () => {
    const pending = [...waiters];
    waiters.clear();
    for (const resolve of pending) resolve();
  };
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
      wakeAll();
    },
    cancel() { controller.abort(); wakeAll(); },
    waitIfPaused() {
      if (!paused || controller.signal.aborted) return Promise.resolve();
      return new Promise(resolve => { waiters.add(resolve); });
    },
    onPause(handler) {
      pauseHandlers.add(handler);
      return () => pauseHandlers.delete(handler);
    },
  };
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
    publishProgress, shouldPublish, observeResponse, onStart, onDone, engines,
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

  // legacy 单引擎适配器：未注入 engines 时等价于旧版「只用 aria2c」（含 options.transfer 覆盖），行为不变。
  const legacyAriaAdapter = {
    id: 'aria2c', label: 'aria2c', envVar: 'PETREL_ARIA2C', defaultCommand: 'aria2c', supportsCredentials: true,
    supports: () => true,
    check: command => checkAria2(command),
    transfer: ({ url, destination, expectedSize, mimeType, cookies, userAgent, command, proxy, control, progress }) =>
      transferFile({ url, destination, expectedSize, mimeType, cookies, userAgent, command, proxy, control, progress }),
  };

  for (const row of loadRows(file)) {
    downloads.set(row.id, bindEntryActions({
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
      mode: 'native', item: null, control: null, engineId: '', settled: true,
      reservedPath: '', fallbackKey: '', cancel: null, pause: null, resume: null, retry: null,
    }));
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
    pendingProgress.delete(entry.row.id);
    persist(); update();
    try { if (typeof onDone === 'function') onDone(entry.row); } catch {}
  }

  // 原生下载暂停/恢复前后同步 ticker 基准，避免速度出现瞬时尖峰。
  function syncNativeTicker(entry) {
    const sample = nativeTickers.get(entry.row.id);
    if (!sample) return;
    sample.bytes = entry.row.received;
    sample.time = performance.now();
  }

  function createEntry(row, reservedPath) {
    return bindEntryActions({
      row, mode: 'native', item: null, control: null, engineId: '', settled: false,
      reservedPath: reservedPath || '', fallbackKey: '', cancel: null, pause: null, resume: null, retry: null,
    });
  }

  // 绑定暂停/继续/取消/重新下载动作：新建条目与从磁盘加载的历史条目共用（历史中断记录也能重下）。
  function bindEntryActions(entry) {
    entry.pause = () => {
      if (entry.settled || entry.row.state !== 'active') return;
      entry.row.state = 'paused';
      entry.row.speed = 0;
      if (entry.mode === 'native') {
        syncNativeTicker(entry);
        try { entry.item?.pause(); } catch {}
      } else entry.control?.pause();
      persist(); update();
    };
    entry.resume = () => {
      if (entry.settled || entry.row.state !== 'paused') return;
      entry.row.state = 'active';
      if (entry.mode === 'native') {
        syncNativeTicker(entry);
        try { entry.item?.resume(); } catch {}
      } else entry.control?.resume();
      persist(); update();
    };
    entry.cancel = () => {
      if (entry.settled) return;
      if (entry.mode !== 'native' && entry.control) { entry.control.cancel(); return; }
      if (entry.item) {
        try { entry.item.cancel(); } catch { finish(entry, 'cancelled'); }
        return;
      }
      if (entry.fallbackKey) cancelPendingFallback(entry);
      finish(entry, 'cancelled');
    };
    // 仅中断记录可重新下载：复用原记录与目标路径，按当前引擎顺序重新走一遍引擎链。
    entry.retry = () => {
      if (!entry.settled || entry.row.state !== 'interrupted') return;
      const url = entry.row.url;
      const destination = entry.row.path;
      if (!url || !destination) return;
      const total = entry.row.total || 0;
      cancelPendingFallback(entry);
      if (entry.reservedPath) reservedPaths.delete(pathKey(entry.reservedPath));
      entry.settled = false;
      entry.engineFailures = 0;
      entry.mode = 'native';
      entry.item = null;
      entry.control = null;
      entry.engineId = '';
      entry.reservedPath = destination;
      reservedPaths.add(pathKey(destination));
      const usable = /^https?:\/\//i.test(url) ? staticCandidates(url, total, '') : [];
      Object.assign(entry.row, {
        state: 'active', received: 0, connections: 1, speed: 0, missing: false,
        engine: usable.length ? usable[0].id : 'Chromium',
      });
      delete entry.row.error;
      persist();
      if (!usable.length) {
        requestNativeFallback(entry, null, url, destination);
        return;
      }
      entry.engineId = usable[0].id;
      update();
      launchEngines(entry, { contents: null, url, destination, total, mimeType: '', usable });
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
    if (entry.row.state === 'paused') { try { item.pause(); } catch {} }
    item.once('done', (_, state) => {
      nativeTickers.delete(entry.row.id);
      stopNativeTickerIfIdle();
      if (entry.settled) return;
      let received = entry.row.received;
      try { received = item.getReceivedBytes(); } catch {}
      entry.row.received = received;
      if (state === 'completed') { entry.row.total = received; finish(entry, 'completed'); } else if (state === 'cancelled') {
        finish(entry, 'cancelled');
      } else {
        // 只有链上跑过外部引擎且全失败时才给「引擎均失败」的文案，旧路径行为不变。
        finish(entry, 'interrupted', entry.engineFailures ? t('download.error.engineChainFailed') : undefined);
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
    delete entry.row.error;
    entry.row.received = 0;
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

  // 未注入 engines 时的兼容路径：与旧版「只用 aria2c，命令行取 aria2Command() / PETREL_ARIA2C」等价。
  function legacyCandidates() {
    const command = aria2Command?.() || process.env.PETREL_ARIA2C || 'aria2c';
    if (!canUseAriaCommand(command)) return [];
    return [{ id: 'aria2c', label: 'aria2c', enabled: true, command, hasCommand: true, adapter: legacyAriaAdapter }];
  }

  // 静态候选（同步，决定是否 preventDefault）：启用 + 命令可解析 + supports(cookies 尚未取到)。
  function staticCandidates(url, expectedSize, mimeType) {
    const list = typeof engines?.list === 'function' ? engines.list() : legacyCandidates();
    if (!Array.isArray(list)) return [];
    return list.filter(candidate => candidate?.adapter && candidate.enabled && candidate.hasCommand &&
      candidate.adapter.supports({ url, cookies: null, proxy: '', expectedSize, mimeType }));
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

  // 启动外部引擎链：首次下载（will-download）与中断重下共用；失败按既有策略回退原生下载。
  function launchEngines(entry, { contents, url, destination, total, mimeType, usable }) {
    entry.mode = 'engine';
    entry.control = createControl();
    const control = entry.control;
    update();
    void (async () => {
      try {
        const [cookies, proxyRule] = await Promise.all([
          session.cookies.get({ url }),
          typeof session.resolveProxy === 'function' ? session.resolveProxy(url).catch(() => '') : Promise.resolve(''),
        ]);
        if (entry.settled) return;
        if (control.signal.aborted) { finish(entry, 'cancelled'); return; }
        const proxy = parseProxyRule(proxyRule);
        const userAgent = session.getUserAgent();
        // 逐次过滤：cookies/proxy 到位后再问适配器是否适用（适配器可按自身能力拒绝）。
        const chain = usable.filter(candidate => candidate.adapter.supports({ url, cookies, proxy, expectedSize: total, mimeType }));
        if (!chain.length) { requestNativeFallback(entry, contents, url, destination); return; }
        const outcome = await runEngineChain({
          chain, control,
          createContext: candidate => ({
            url, destination, expectedSize: total, mimeType, cookies, userAgent, proxy,
            command: candidate.command, control,
            progress: sample => {
              // 只接受「当前尝试」的进度：按 candidate 闭包门控，避免上一引擎的迟到样本污染新引擎。
              if (entry.settled || entry.mode !== 'engine' || entry.engineId !== candidate.id) return;
              Object.assign(entry.row, {
                received: Math.max(0, Math.trunc(Number(sample.received) || 0)),
                total: sample.total > 0 ? sample.total : entry.row.total,
                connections: Number.isFinite(sample.connections) ? sample.connections : entry.row.connections,
                speed: Math.max(0, sample.speed || 0),
              });
              scheduleProgress(entry.row);
            },
          }),
          onAttemptStart: candidate => {
            if (entry.settled) return;
            entry.engineId = candidate.id;
            Object.assign(entry.row, { engine: candidate.id, received: 0, connections: 1, speed: 0, total });
            delete entry.row.error;
            persist(); update();
          },
        });
        if (entry.settled) return;
        if (outcome.status === 'completed') {
          Object.assign(entry.row, { received: outcome.size, total: outcome.size, speed: 0 });
          finish(entry, 'completed');
        } else if (outcome.status === 'cancelled') {
          finish(entry, 'cancelled');
        } else if (outcome.error?.code === 'htmlResponse') {
          finish(entry, 'interrupted', outcome.error.message || t('download.error.htmlResponse'));
        } else {
          entry.engineFailures = outcome.attempts.length;
          requestNativeFallback(entry, contents, url, destination);
        }
      } catch (error) {
        if (entry.settled) return;
        if (control.signal.aborted) { finish(entry, 'cancelled'); return; }
        entry.engineFailures = (entry.engineFailures || 0) + 1;
        requestNativeFallback(entry, contents, url, destination);
      }
    })();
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
    const declaredTotal = Number(item.getTotalBytes());
    const total = Number.isFinite(declaredTotal) ? Math.max(0, declaredTotal) : 0;
    const mimeType = item.getMimeType();
    // 只接管 http(s) GET：非 GET（由 security.js 记录）与非常规协议一律留给原生下载。
    const usable = /^https?:\/\//i.test(url) && !takeNonGetMethod(contents, url)
      ? staticCandidates(url, total, mimeType)
      : [];
    const row = {
      id,
      startedAt: Date.now(),
      name: path.basename(destination),
      url,
      total,
      path: destination,
      received: 0,
      connections: 1,
      speed: 0,
      state: 'active',
      engine: usable.length ? usable[0].id : 'Chromium',
      missing: false,
    };
    const entry = createEntry(row, destination);
    entry.engineId = usable.length ? usable[0].id : '';
    downloads.set(id, entry);
    persist();
    // A4 事件上游：可选回调（index.js 注入，用于发布 download:start / download:done 摘要事件）；异常不影响下载流程。
    if (typeof onStart === 'function') {
      try { onStart(row); } catch {}
    }

    if (!usable.length) {
      item.setSavePath(destination);
      attachNative(entry, item);
      update();
      return;
    }

    // 用外部引擎时直接取消原生下载：避免 Chromium 先落盘首包/占位文件，失败时再走回退重新发起原生下载。
    event.preventDefault();
    launchEngines(entry, { contents, url, destination, total, mimeType, usable });
  });
  return downloads;
}

module.exports = {
  createDownloads,
  createControl,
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
