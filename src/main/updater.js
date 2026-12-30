const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, net, shell } = require('electron');

const githubUrl = 'https://github.com/siatom/petrel-browser';
const releasesApi = 'https://api.github.com/repos/siatom/petrel-browser/releases/latest';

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

function createUpdater({ onChange }) {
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
  let installPath = '';
  let autoTimer;
  let autoInitialTimer;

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
      state = { ...state, message: '无法保存自动检查更新设置。' };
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
    state = { ...state, status: 'checking', message: silent ? state.message : '正在检查更新…', progress: 0 };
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
        installPath = '';
        state = {
          ...state,
          status: 'available',
          latestVersion,
          releaseUrl,
          assetName: pendingAsset?.name ?? '',
          canInstall: Boolean(pendingAsset),
          progress: 0,
          message: pendingAsset
            ? `发现新版本 v${latest}，可下载并安装。`
            : `发现新版本 v${latest}，当前平台没有可用的安装包，请前往发布页下载。`,
        };
      } else {
        pendingAsset = null;
        installPath = '';
        state = {
          ...state,
          status: 'up-to-date',
          latestVersion: '',
          releaseUrl,
          assetName: '',
          canInstall: false,
          progress: 0,
          message: silent ? state.message : '当前已是最新版本。',
        };
      }
    } catch {
      if (silent) {
        state = { ...state, status: 'idle', message: '' };
      } else {
        state = { ...state, status: 'error', message: '检查更新失败，请检查网络连接后重试。', progress: 0 };
      }
    }
    emit();
  }

  async function download() {
    if (state.status === 'downloading') return;
    if (state.status === 'ready' && installPath) return;
    if (!pendingAsset) {
      state = { ...state, status: 'error', message: '没有可下载的更新安装包。' };
      emit();
      return;
    }
    const asset = pendingAsset;
    const directory = path.join(app.getPath('temp'), 'petrel-update');
    const target = path.join(directory, path.basename(asset.name));
    const temporary = target + '.download';
    state = { ...state, status: 'downloading', progress: 0, message: `正在下载 v${state.latestVersion}…` };
    emit();
    try {
      fs.mkdirSync(directory, { recursive: true });
      let received = 0;
      let reported = 0;
      const existing = fs.statSync(target, { throwIfNoEntry: false });
      if (existing && asset.size && existing.size === asset.size) {
        received = existing.size;
      } else {
        const response = await net.fetch(asset.browser_download_url, {
          headers: { 'User-Agent': 'Petrel/' + state.version },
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
        fs.rmSync(target, { force: true });
        fs.renameSync(temporary, target);
      }
      installPath = target;
      state = { ...state, status: 'ready', progress: 100, canInstall: true, assetName: asset.name, message: '更新安装包已下载，点击“安装更新”完成升级。' };
    } catch {
      fs.rmSync(temporary, { force: true });
      state = { ...state, status: 'error', progress: 0, message: '下载更新失败，请检查网络连接后重试。' };
    }
    emit();
  }

  function install() {
    if (state.status !== 'ready' || !installPath || !fs.existsSync(installPath)) {
      state = { ...state, status: 'error', message: '更新安装包不存在，请重新检查更新。' };
      emit();
      return;
    }
    if (process.platform === 'win32') {
      state = { ...state, status: 'installing', message: '正在启动安装程序，请按提示完成安装…' };
      emit();
      try {
        const child = spawn(installPath, [], { detached: true, stdio: 'ignore' });
        child.unref();
      } catch {
        state = { ...state, status: 'error', message: '无法启动安装程序。' };
        emit();
        return;
      }
      setTimeout(() => app.quit(), 400);
      return;
    }
    const target = installPath;
    void shell.openPath(target).then(error => {
      state = error
        ? { ...state, status: 'error', message: '无法打开安装包：' + error }
        : {
            ...state,
            message: process.platform === 'darwin'
              ? '已打开磁盘映像，请将 Petrel 拖入“应用程序”完成更新。'
              : '已打开安装包，请按提示完成更新。',
          };
      emit();
    }).catch(() => {
      state = { ...state, status: 'error', message: '无法打开安装包。' };
      emit();
    });
  }

  async function handle(action, value) {
    try {
      if (action === 'check') await check(false);
      else if (action === 'download') await download();
      else if (action === 'install') install();
      else if (action === 'auto-check') setAutoCheck(value === true);
      else if (action === 'open-github') await shell.openExternal(githubUrl);
      else if (action === 'open-release') await shell.openExternal(safeReleaseUrl());
      else return { state: { ...state }, error: '不支持的操作。' };
      return { state: { ...state } };
    } catch {
      return { state: { ...state }, error: '操作失败，请重试。' };
    }
  }

  function start() {
    if (autoInitialTimer || autoTimer) return;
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
