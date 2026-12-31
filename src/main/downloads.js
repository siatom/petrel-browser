const fs = require('node:fs/promises');
const { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { t } = require('./i18n');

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
  if (command.includes('/') || command.includes('\\')) return path.resolve(command);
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

async function transfer({ url, destination, expectedSize, mimeType, cookies, userAgent, command, control, progress }) {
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

    while (true) {
      control.signal.throwIfAborted();
      await control.waitIfPaused();
      control.signal.throwIfAborted();
      const child = spawn(command || 'aria2c', [
        '--no-conf', '--no-netrc', '--follow-torrent=false', '--follow-metalink=false',
        '--split=8', '--max-connection-per-server=8', '--min-split-size=1M',
        '--file-allocation=none', '--auto-file-renaming=false', '--allow-overwrite=true',
        '--continue=true', '--auto-save-interval=1', '--content-disposition-default-utf8=true',
        '--max-tries=2', '--connect-timeout=8', '--timeout=15', '--stop-with-process=' + process.pid,
        '--summary-interval=0', '--download-result=hide', '--console-log-level=warn',
        '--enable-color=false', '--show-console-readout=true', '--human-readable=false',
        '--dir=' + directory, '--load-cookies=' + cookieFile,
        '--user-agent=' + userAgent, '--input-file=-',
      ], { windowsHide: true, signal: control.signal, stdio: ['pipe', 'pipe', 'pipe'] });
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
        const samples = [...buffer.matchAll(/\[#\w+\s+(\d+)B?\/(\d+)B?(?:\(\d+%\))?\s+CN:(\d+)\s+DL:(\d+)B?(?=[\s\]])/g)];
        const sample = samples.at(-1);
        if (!sample) return;
        buffer = buffer.slice(sample.index + sample[0].length);
        const [, received, total, connections, speed] = sample.map(Number);
        progress({ received, total, connections, speed });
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
    if (expectedSize > 0 && size !== expectedSize) throw new Error(t('download.error.sizeMismatch'));
    if (!expectedSize && mimeType !== 'text/html') {
      const file = await fs.open(staging, 'r');
      try {
        const prefix = Buffer.alloc(512);
        const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
        if (/^\s*<(?:!doctype\s+html|html\b)/i.test(prefix.toString('utf8', 0, bytesRead))) {
          throw new Error(t('download.error.htmlResponse'));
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

function loadRows(file) {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(saved)) return [];
    return saved.filter(row => row && typeof row.id === 'string' && typeof row.name === 'string' &&
      typeof row.startedAt === 'number' && ['active', 'paused', 'completed', 'cancelled', 'interrupted'].includes(row.state));
  } catch {
    return [];
  }
}

function safeFileName(value) {
  const name = String(value || '').split(/[\\/]/).pop().replace(/\0/g, '').trim();
  return name && name !== '.' && name !== '..' ? name : 'download';
}

function uniqueDestination(directory, name) {
  try {
    mkdirSync(directory, { recursive: true });
  } catch {
    return '';
  }
  const extension = path.extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  let candidate = path.join(directory, name);
  for (let index = 1; existsSync(candidate) && index < 1000; index++) {
    candidate = path.join(directory, stem + ' (' + index + ')' + extension);
  }
  return existsSync(candidate) ? '' : candidate;
}

function createDownloads({ dialog, window, session, downloadsPath, file, aria2Command, downloadOptions, publish, onStart, onDone }) {
  const downloads = new Map();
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
      },
      cancel: null,
      pause: null,
      resume: null,
    });
  }

  function persist() {
    if (!file) return;
    const rows = [...downloads.values()].map(({ row }) => ({
      id: row.id,
      name: row.name,
      url: row.url,
      startedAt: row.startedAt,
      total: row.total,
      path: row.path,
      received: row.received,
      state: row.state,
      engine: row.engine,
    }));
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file + '.tmp', JSON.stringify(rows, null, 2), 'utf8');
      renameSync(file + '.tmp', file);
    } catch {}
  }
  Object.defineProperty(downloads, 'save', { value: persist });
  const recentMethods = new Map();
  session.webRequest.onHeadersReceived((details, callback) => {
    if (details.webContentsId) {
      const key = details.webContentsId + ' ' + details.url;
      recentMethods.delete(key);
      recentMethods.set(key, details.method);
      if (recentMethods.size > 256) recentMethods.delete(recentMethods.keys().next().value);
    }
    callback({});
  });

  function update() {
    publish([...downloads.values()].map(({ row }) => row));
  }

  window.on('closed', () => {
    for (const entry of downloads.values()) entry.cancel?.();
  });

  session.on('will-download', (event, item, contents) => {
    const name = safeFileName(item.getFilename());
    const { directory = '', ask = true } = downloadOptions?.() || {};
    const baseDirectory = directory || downloadsPath;
    let destination = '';
    if (!ask) destination = uniqueDestination(baseDirectory, name);
    if (!destination) {
      destination = dialog.showSaveDialogSync(window, {
        title: t('download.dialog.saveTitle'),
        defaultPath: path.join(ask ? baseDirectory : downloadsPath, name),
      }) || '';
    }
    if (!destination) {
      event.preventDefault();
      return;
    }

    const id = randomUUID();
    const url = item.getURL();
    const key = contents?.id + ' ' + url;
    const method = recentMethods.get(key);
    recentMethods.delete(key);
    const useAria = /^https?:\/\//i.test(url) && method === 'GET';
    const nativePath = useAria ? path.join(path.dirname(destination), '.petrel-native-' + id) : destination;
    item.setSavePath(nativePath);
    const row = {
      id, startedAt: Date.now(), name: path.basename(destination), url, total: item.getTotalBytes(), path: destination,
      received: 0, connections: 1, speed: 0, state: 'active', engine: 'Chromium', missing: false,
    };
    const control = createControl();
    const entry = {
      row,
      cancel: () => {
        control.cancel();
        if (nativeState === 'progressing') item.cancel();
      },
      pause: () => {
        if (row.state !== 'active') return;
        row.state = 'paused';
        row.speed = 0;
        if (usingNative) {
          if (nativeState === 'progressing') item.pause();
          clearInterval(timer);
        } else {
          control.pause();
        }
        persist();
        update();
      },
      resume: () => {
        if (row.state !== 'paused') return;
        row.state = 'active';
        if (usingNative) {
          if (nativeState === 'progressing') {
            item.resume();
            trackNative();
          }
        } else {
          control.resume();
        }
        persist();
        update();
      },
    };
    downloads.set(id, entry);
    persist();
    // A4 事件上游：可选回调（index.js 注入，用于发布 download:start / download:done 摘要事件）；异常不影响下载流程。
    if (typeof onStart === 'function') {
      try { onStart(row); } catch {}
    }
    let usingNative = true;
    let nativeState = 'progressing';
    let nativeBytes = 0;
    let ariaCompleted = false;
    let timer;

    function finish(state) {
      row.state = state;
      clearInterval(timer);
      entry.cancel = entry.pause = entry.resume = null;
      persist();
      update();
      if (typeof onDone === 'function') {
        try { onDone(row); } catch {}
      }
    }

    async function finishNative(state) {
      if (useAria && state === 'completed') {
        try {
          await fs.rename(nativePath, destination);
        } catch {
          await fs.rm(nativePath, { force: true }).catch(() => {});
          finish('interrupted');
          return;
        }
      }
      row.received = nativeBytes;
      if (state === 'completed') row.total = nativeBytes;
      finish(state);
    }

    function trackNative() {
      let bytes = item.getReceivedBytes();
      let time = performance.now();
      Object.assign(row, { received: bytes, total: item.getTotalBytes(), speed: 0 });
      timer = setInterval(() => {
        const received = item.getReceivedBytes();
        const now = performance.now();
        Object.assign(row, { received, total: item.getTotalBytes(), speed: Math.max(0, (received - bytes) * 1000 / (now - time)) });
        bytes = received;
        time = now;
        update();
      }, 500);
      update();
    }

    item.once('done', (_, state) => {
      clearInterval(timer);
      nativeState = state;
      nativeBytes = item.getReceivedBytes();
      if (ariaCompleted) void fs.rm(nativePath, { force: true }).catch(() => {});
      if (!usingNative) return;
      void finishNative(state);
    });

    if (!useAria) {
      trackNative();
      return;
    }

    // Keep the original request paused until aria2c has committed the file.
    usingNative = false;
    item.pause();
    row.engine = 'aria2c';
    update();
    const mimeType = item.getMimeType();
    session.cookies.get({ url }).then(cookies => transfer({
      url, destination, expectedSize: row.total, mimeType, cookies,
      userAgent: session.getUserAgent(), command: aria2Command?.() || process.env.PETREL_ARIA2C || 'aria2c',
      control,
      progress: ({ received, total, connections, speed }) => {
        Object.assign(row, { received, total: total || row.total, connections, speed });
        update();
      },
    })).then(size => {
      ariaCompleted = true;
      if (nativeState === 'progressing') item.cancel();
      else void fs.rm(nativePath, { force: true }).catch(() => {});
      Object.assign(row, { received: size, total: size, speed: 0 });
      finish('completed');
    }).catch(() => {
      if (control.signal.aborted) {
        if (nativeState === 'completed') void fs.rm(nativePath, { force: true }).catch(() => {});
        finish('cancelled');
      } else if (nativeState !== 'progressing') {
        Object.assign(row, { engine: 'Chromium', connections: 1, speed: 0 });
        void finishNative(nativeState);
      } else {
        usingNative = true;
        Object.assign(row, { engine: 'Chromium', connections: 1 });
        if (row.state !== 'paused') {
          trackNative();
          item.resume();
        }
      }
    });
  });
  return downloads;
}

module.exports = { createDownloads, transfer, checkAria2, normalizeAria2Command, resolveAria2Command };
