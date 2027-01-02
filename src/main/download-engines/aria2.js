'use strict';

// aria2c 引擎适配器：从 downloads.js 整体迁出（transfer / checkAria2 / buildAria2Args / extractProgress），
// 仅把「校验 + 落地」交给 finalize.js，行为与迁移前保持一致。
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { t } = require('../i18n');
const { finalizeStaged } = require('./finalize');

const ENGINE = 'aria2c';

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

function checkAria2(command, { timeoutMs = 5000 } = {}) {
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
      finish({ available: false, version: '', error: t('downloadEngines.check.failed', { engine: ENGINE }) });
      return;
    }
    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      finish({ available: false, version: '', error: t('downloadEngines.check.timeout', { engine: ENGINE }) });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.resume();
    child.stdout.on('data', chunk => { output += chunk; });
    child.once('error', error => {
      clearTimeout(timer);
      finish({
        available: false,
        version: '',
        error: error.code === 'ENOENT'
          ? t('downloadEngines.check.notFound', { engine: ENGINE })
          : t('downloadEngines.check.failed', { engine: ENGINE }),
      });
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        finish({ available: false, version: '', error: t('downloadEngines.check.broken', { engine: ENGINE }) });
        return;
      }
      const match = output.match(/aria2\s+version\s+([^\s]+)/i);
      if (!match) {
        finish({ available: false, version: '', error: t('downloadEngines.check.notRecognized', { engine: ENGINE }) });
        return;
      }
      finish({ available: true, version: match[1], error: '' });
    });
  });
}

function buildAria2Args({ directory, cookieFile, userAgent, proxy = '', platform = process.platform }) {
  const args = [
    '--no-conf', '--no-netrc', '--follow-torrent=false', '--follow-metalink=false',
    '--split=8', '--max-connection-per-server=8', '--min-split-size=1M',
    '--file-allocation=none', '--auto-file-renaming=false', '--allow-overwrite=true',
    '--continue=true', '--auto-save-interval=1', '--content-disposition-default-utf8=true',
    // 失败尽快回退到下一个引擎：单次尝试 + 较短超时，避免用户长时间等待后再重下。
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

async function transfer({ url, destination, expectedSize, mimeType, cookies, userAgent, command, proxy = '', control, progress, platform = process.platform }) {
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
    const args = buildAria2Args({ directory, cookieFile, userAgent, proxy, platform });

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
      // 暂停可能发生在 spawn 之前的 await 窗口里（onPause 不会补发）：此时立即补杀，避免白跑。
      if (control.paused) {
        interrupted = true;
        child.kill();
      }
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

    return await finalizeStaged({ staging, destination, expectedSize, mimeType, control, strict: false });
  } finally {
    await Promise.all([
      fs.rm(directory, { recursive: true, force: true }),
      privateDirectory && fs.rm(privateDirectory, { recursive: true, force: true }),
    ]);
  }
}

// aria2c 适配器工厂：platform 可注入以便单测/跨平台行为一致。
function createAria2Adapter({ platform = process.platform } = {}) {
  return {
    id: ENGINE,
    label: 'aria2c',
    envVar: 'PETREL_ARIA2C',
    defaultCommand: 'aria2c',
    supportsCredentials: true,
    // 上游已保证 ^https?:// 且 GET；aria2c 能带 Cookie/UA/代理，没有额外过滤条件。
    supports: () => true,
    check: command => checkAria2(command),
    transfer: context => transfer({
      url: context.url,
      destination: context.destination,
      expectedSize: context.expectedSize,
      mimeType: context.mimeType,
      cookies: context.cookies || [],
      userAgent: context.userAgent,
      command: context.command,
      proxy: context.proxy || '',
      control: context.control,
      progress: context.progress,
      platform,
    }),
  };
}

const aria2Adapter = createAria2Adapter();

module.exports = {
  aria2Adapter,
  createAria2Adapter,
  transfer,
  checkAria2,
  buildAria2Args,
  extractProgress,
  parseProxyRule,
};
