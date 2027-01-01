const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { app, net, shell } = require('electron');
const { checkAria2, transfer } = require('./downloads');
const { t } = require('./i18n');

const githubUrl = 'https://github.com/siatom/petrel-browser';
const releasesApi = 'https://api.github.com/repos/siatom/petrel-browser/releases/latest';
const CHECKSUM_LIST = /^(?:sha256sums?\.txt|checksums?\.txt|sha256sums)$/i;
const DIGEST_VALUE = /^sha256:([0-9a-f]{64})$/i;
const UPDATE_DIR_PREFIX = 'petrel-update-';

// 只允许从本仓库的 GitHub Release 及其下载跳转域名获取安装包。
function isAllowedDownloadUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  if (url.hostname === 'github.com') return url.pathname.startsWith('/siatom/petrel-browser/releases/download/');
  return url.hostname === 'release-assets.githubusercontent.com' || url.hostname === 'objects.githubusercontent.com';
}

// 解析校验文件：支持 "hash  filename"、"hash *filename"、"SHA256 (filename) = hash" 以及单行 hash。
function digestFromChecksums(text, assetName) {
  let bare = '';
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^(?:SHA256\s*\((.+)\)\s*=\s*)?([0-9a-f]{64})(?:\s+\*?(.+))?$/i);
    if (!match) continue;
    const hash = match[2].toLowerCase();
    const name = (match[1] || match[3] || '').trim();
    if (!name) {
      if (!bare) bare = hash;
      continue;
    }
    if (name === assetName || path.basename(name) === assetName) return hash;
  }
  return bare;
}

async function resolveDigest(asset, assets, userAgent) {
  const direct = typeof asset.digest === 'string' ? asset.digest.trim().match(DIGEST_VALUE) : null;
  if (direct) return direct[1].toLowerCase();
  const candidates = (Array.isArray(assets) ? assets : []).filter(item =>
    item && typeof item.name === 'string' && typeof item.browser_download_url === 'string' &&
    isAllowedDownloadUrl(item.browser_download_url) &&
    (item.name === asset.name + '.sha256' || CHECKSUM_LIST.test(item.name)));
  for (const item of candidates) {
    try {
      const response = await net.fetch(item.browser_download_url, {
        headers: { 'User-Agent': userAgent },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) continue;
      const digest = digestFromChecksums((await response.text()).slice(0, 20000), asset.name);
      if (digest) return digest;
    } catch {
      // 尝试下一个校验文件。
    }
  }
  return '';
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function normalizeVersion(value) {
  return String(value ?? '').trim().replace(/^v/i, '');
}

function compareVersions(left, right) {
  const parts = value => normalizeVersion(value).split(/[.+-]/).map(part => parseInt(part, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length, 3); index++) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function pickAsset(assets) {
  const list = Array.isArray(assets)
    ? assets.filter(asset => asset && typeof asset.name === 'string' && typeof asset.browser_download_url === 'string')
    : [];
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'win32') {
    return list.find(asset => /\.exe$/i.test(asset.name) && asset.name.includes(`win-${arch}`))
      ?? list.find(asset => /setup/i.test(asset.name) && /\.exe$/i.test(asset.name))
      ?? null;
  }
  if (process.platform === 'darwin') {
    return list.find(asset => asset.name.includes(`mac-${arch}`) && /\.dmg$/i.test(asset.name))
      ?? list.find(asset => /\.dmg$/i.test(asset.name))
      ?? null;
  }
  const debArch = arch === 'arm64' ? 'arm64' : 'amd64';
  return list.find(asset => /\.AppImage$/i.test(asset.name) && asset.name.includes(arch))
    ?? list.find(asset => /\.deb$/i.test(asset.name) && (asset.name.includes(debArch) || asset.name.includes(arch)))
    ?? list.find(asset => /\.AppImage$/i.test(asset.name))
    ?? list.find(asset => /\.deb$/i.test(asset.name))
    ?? null;
}

function createUpdater({ onChange, aria2Command }) {
  const settingsFile = path.join(app.getPath('userData'), 'auto-check-updates');
  let state = {
    version: app.getVersion(),
    githubUrl,
    autoCheck: loadAutoCheck(),
    status: 'idle',
    latestVersion: '',
    releaseUrl: '',
    assetName: '',
    canInstall: false,
    progress: 0,
    message: '',
  };
  let pendingAsset = null;
  let pendingDigest = '';
  let installPath = '';
  let autoTimer;
  let autoInitialTimer;

  // 清理上次残留的更新临时目录（只处理超过 24 小时的目录，避免误删正在使用的文件）。
  function cleanupStaleDirs() {
    const temp = app.getPath('temp');
    let entries = [];
    try {
      entries = fs.readdirSync(temp, { withFileTypes: true });
    } catch {
      return;
    }
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name !== 'petrel-update' && !entry.name.startsWith(UPDATE_DIR_PREFIX)) continue;
      const full = path.join(temp, entry.name);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
      } catch {
        // 清理失败不影响启动。
      }
    }
  }

  function loadAutoCheck() {
    try {
      return fs.readFileSync(settingsFile, 'utf8').trim() !== '0';
    } catch {
      return true;
    }
  }

  function emit() {
    onChange?.(state);
  }

  function safeReleaseUrl() {
    if (typeof state.releaseUrl === 'string' && state.releaseUrl.startsWith(githubUrl + '/')) return state.releaseUrl;
    return githubUrl + '/releases';
  }

  function setAutoCheck(enabled) {
    const value = Boolean(enabled);
    if (state.autoCheck === value) return;
    try {
      fs.writeFileSync(settingsFile + '.tmp', value ? '1' : '0', 'utf8');
      fs.renameSync(settingsFile + '.tmp', settingsFile);
    } catch {
      state = { ...state, message: t('updater.error.saveAutoCheck') };
      emit();
      return;
    }
    state = { ...state, autoCheck: value };
    emit();
    if (value && ['idle', 'up-to-date', 'error'].includes(state.status)) void check(true);
  }

  async function check(silent = false) {
    if (['checking', 'downloading', 'installing'].includes(state.status)) return;
    if (state.status === 'ready' && installPath) return;
    state = { ...state, status: 'checking', message: silent ? state.message : t('updater.status.checking'), progress: 0 };
    emit();
    try {
      const response = await net.fetch(releasesApi, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Petrel/' + state.version },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error('update request failed: ' + response.status);
      const release = await response.json();
      const latest = normalizeVersion(release?.tag_name || release?.name);
      if (!latest) throw new Error('invalid release');
      const releaseUrl = typeof release.html_url === 'string' ? release.html_url : '';
      const latestVersion = latest;
      if (compareVersions(latest, state.version) > 0) {
        pendingAsset = pickAsset(release.assets);
        if (pendingAsset && !isAllowedDownloadUrl(pendingAsset.browser_download_url)) pendingAsset = null;
        pendingDigest = pendingAsset
          ? await resolveDigest(pendingAsset, release.assets, 'Petrel/' + state.version)
          : '';
        installPath = '';
        // 没有可验证的 SHA-256 时不提供应用内下载安装，只引导到发布页手动下载。
        const installable = Boolean(pendingAsset && pendingDigest);
        const missingDigest = Boolean(pendingAsset && !pendingDigest);
        if (!installable) pendingAsset = null;
        state = {
          ...state,
          status: 'available',
          latestVersion,
          releaseUrl,
          assetName: installable ? pendingAsset.name : '',
          canInstall: installable,
          progress: 0,
          message: installable
            ? t('updater.status.newVersion', { version: latest })
            : t(missingDigest ? 'updater.status.newVersionNoDigest' : 'updater.status.newVersionNoAsset', { version: latest }),
        };
      } else {
        pendingAsset = null;
        pendingDigest = '';
        installPath = '';
        state = {
          ...state,
          status: 'up-to-date',
          latestVersion: '',
          releaseUrl,
          assetName: '',
          canInstall: false,
          progress: 0,
          message: silent ? state.message : t('updater.status.latest'),
        };
      }
    } catch {
      if (silent) {
        state = { ...state, status: 'idle', message: '' };
      } else {
        state = { ...state, status: 'error', message: t('updater.status.checkFailed'), progress: 0 };
      }
    }
    emit();
  }

  async function downloadViaAria2(asset, target, userAgent) {
    const command = aria2Command?.() || process.env.PETREL_ARIA2C || 'aria2c';
    const availability = await checkAria2(command);
    if (!availability.available) return false;
    fs.rmSync(target, { force: true });
    state = { ...state, message: t('updater.status.downloadingAria2', { version: state.latestVersion }) };
    emit();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10 * 60 * 1000);
    const control = {
      signal: controller.signal,
      paused: false,
      waitIfPaused: async () => {},
      onPause: () => () => {},
    };
    let reported = 0;
    try {
      await transfer({
        url: asset.browser_download_url,
        destination: target,
        expectedSize: asset.size || 0,
        mimeType: 'application/octet-stream',
        cookies: [],
        userAgent,
        command,
        control,
        progress: ({ received, total }) => {
          const now = Date.now();
          if (now - reported < 200) return;
          reported = now;
          const size = asset.size || total || 0;
          const progress = size ? Math.min(99, Math.round(received / size * 100)) : 0;
          state = { ...state, progress };
          emit();
        },
      });
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function download() {
    if (state.status === 'downloading') return;
    if (state.status === 'ready' && installPath) return;
    if (!pendingAsset) {
      state = { ...state, status: 'error', message: t('updater.error.noAsset') };
      emit();
      return;
    }
    if (!pendingDigest) {
      state = { ...state, status: 'error', message: t('updater.error.digestMissing') };
      emit();
      return;
    }
    const asset = pendingAsset;
    const digest = pendingDigest;
    const userAgent = 'Petrel/' + state.version;
    let directory = '';
    let failureMessage = t('updater.error.downloadFailed');
    state = { ...state, status: 'downloading', progress: 0, message: t('updater.status.downloading', { version: state.latestVersion }) };
    emit();
    try {
      // 每次下载都使用全新的私有临时目录，绝不复用磁盘上已有的同名文件。
      directory = fs.mkdtempSync(path.join(app.getPath('temp'), UPDATE_DIR_PREFIX));
      const fileName = path.basename(asset.name).replace(/[^\w.+-]/g, '_') || 'petrel-update';
      const target = path.join(directory, fileName);
      const temporary = target + '.download';
      let received = 0;
      let reported = 0;
      const downloaded = await downloadViaAria2(asset, target, userAgent);
      if (!downloaded) {
        state = { ...state, message: t('updater.status.downloading', { version: state.latestVersion }) };
        emit();
        const response = await net.fetch(asset.browser_download_url, {
          headers: { 'User-Agent': userAgent },
          signal: AbortSignal.timeout(10 * 60 * 1000),
        });
        if (!response.ok || !response.body) throw new Error('download failed: ' + response.status);
        const reader = response.body.getReader();
        const stream = fs.createWriteStream(temporary);
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value.byteLength;
            if (!stream.write(Buffer.from(value))) await new Promise(resolve => stream.once('drain', resolve));
            if (Date.now() - reported > 200) {
              reported = Date.now();
              const total = asset.size || Number(response.headers.get('content-length')) || 0;
              const progress = total ? Math.min(99, Math.round(received / total * 100)) : 0;
              state = { ...state, progress };
              emit();
            }
          }
          await new Promise((resolve, reject) => stream.end(error => (error ? reject(error) : resolve())));
        } catch (error) {
          stream.destroy();
          throw error;
        }
        fs.renameSync(temporary, target);
      }
      const stat = fs.statSync(target);
      if (!stat.size || (asset.size && stat.size !== asset.size)) {
        failureMessage = t('updater.error.verifyFailed');
        throw new Error('update size mismatch');
      }
      const actual = await sha256File(target);
      if (actual !== digest) {
        failureMessage = t('updater.error.verifyFailed');
        throw new Error('update digest mismatch');
      }
      installPath = target;
      state = { ...state, status: 'ready', progress: 100, canInstall: true, assetName: asset.name, message: t('updater.status.ready') };
    } catch {
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
      installPath = '';
      state = { ...state, status: 'error', progress: 0, canInstall: false, message: failureMessage };
    }
    emit();
  }

  async function install() {
    if (state.status !== 'ready' || !installPath || !fs.existsSync(installPath)) {
      state = { ...state, status: 'error', message: t('updater.error.installerMissing') };
      emit();
      return;
    }
    if (!pendingDigest) {
      state = { ...state, status: 'error', message: t('updater.error.digestMissing') };
      emit();
      return;
    }
    // 安装前重新校验哈希，防止下载完成到点击安装之间文件被替换。
    let actual = '';
    try {
      actual = await sha256File(installPath);
    } catch {
      actual = '';
    }
    if (actual !== pendingDigest) {
      const directory = path.dirname(installPath);
      if (path.basename(directory).startsWith(UPDATE_DIR_PREFIX)) fs.rmSync(directory, { recursive: true, force: true });
      installPath = '';
      state = { ...state, status: 'error', canInstall: false, progress: 0, message: t('updater.error.verifyFailed') };
      emit();
      return;
    }
    if (process.platform === 'win32') {
      state = { ...state, status: 'installing', message: t('updater.status.installing') };
      emit();
      try {
        const child = spawn(installPath, ['--updated', '/S', '--force-run'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.once('error', () => {
          state = { ...state, status: 'error', message: t('updater.error.launchFailed') };
          emit();
        });
        child.once('spawn', () => {
          setTimeout(() => app.quit(), 400);
        });
        child.unref();
      } catch {
        state = { ...state, status: 'error', message: t('updater.error.launchFailed') };
        emit();
        return;
      }
      return;
    }
    const target = installPath;
    void shell.openPath(target).then(error => {
      state = error
        ? { ...state, status: 'error', message: t('updater.error.openFailed', { message: error }) }
        : {
            ...state,
            message: process.platform === 'darwin'
              ? t('updater.status.dmgOpened')
              : t('updater.status.pkgOpened'),
          };
      emit();
    }).catch(() => {
      state = { ...state, status: 'error', message: t('updater.error.openInstallerFailed') };
      emit();
    });
  }

  async function handle(action, value) {
    try {
      if (action === 'check') await check(false);
      else if (action === 'download') await download();
      else if (action === 'install') await install();
      else if (action === 'auto-check') setAutoCheck(value === true);
      else if (action === 'open-github') await shell.openExternal(githubUrl);
      else if (action === 'open-release') await shell.openExternal(safeReleaseUrl());
      else return { state: { ...state }, error: t('updater.error.unsupportedAction') };
      return { state: { ...state } };
    } catch {
      return { state: { ...state }, error: t('updater.error.actionFailed') };
    }
  }

  function start() {
    // 开发态运行源码，不做后台更新检查，避免启动时向 GitHub 发起请求。
    if (!app.isPackaged) return;
    if (autoInitialTimer || autoTimer) return;
    cleanupStaleDirs();
    autoInitialTimer = setTimeout(() => {
      autoInitialTimer = undefined;
      if (state.autoCheck && ['idle', 'up-to-date', 'error'].includes(state.status)) void check(true);
    }, 4000);
    autoInitialTimer.unref?.();
    autoTimer = setInterval(() => {
      if (state.autoCheck && ['idle', 'up-to-date', 'error'].includes(state.status)) void check(true);
    }, 6 * 60 * 60 * 1000);
    autoTimer.unref?.();
  }

  function stop() {
    clearTimeout(autoInitialTimer);
    clearInterval(autoTimer);
    autoInitialTimer = undefined;
    autoTimer = undefined;
  }

  return {
    state: () => ({ ...state }),
    start,
    stop,
    handle,
  };
}

module.exports = { createUpdater, githubUrl };
