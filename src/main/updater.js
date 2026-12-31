const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, net, shell } = require('electron');
const { checkAria2, transfer } = require('./downloads');
const { t } = require('./i18n');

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
            ? t('updater.status.newVersion', { version: latest })
            : t('updater.status.newVersionNoAsset', { version: latest }),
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
    const asset = pendingAsset;
    const directory = path.join(app.getPath('temp'), 'petrel-update');
    const target = path.join(directory, path.basename(asset.name));
    const temporary = target + '.download';
    const userAgent = 'Petrel/' + state.version;
    state = { ...state, status: 'downloading', progress: 0, message: t('updater.status.downloading', { version: state.latestVersion }) };
    emit();
    try {
      fs.mkdirSync(directory, { recursive: true });
      let received = 0;
      let reported = 0;
      const existing = fs.statSync(target, { throwIfNoEntry: false });
      if (existing && asset.size && existing.size === asset.size) {
        received = existing.size;
      } else {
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
          fs.rmSync(target, { force: true });
          fs.renameSync(temporary, target);
        }
      }
      installPath = target;
      state = { ...state, status: 'ready', progress: 100, canInstall: true, assetName: asset.name, message: t('updater.status.ready') };
    } catch {
      fs.rmSync(temporary, { force: true });
      state = { ...state, status: 'error', progress: 0, message: t('updater.error.downloadFailed') };
    }
    emit();
  }

  function install() {
    if (state.status !== 'ready' || !installPath || !fs.existsSync(installPath)) {
      state = { ...state, status: 'error', message: t('updater.error.installerMissing') };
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
      else if (action === 'install') install();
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
