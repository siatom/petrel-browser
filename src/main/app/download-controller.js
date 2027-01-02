'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { checkAria2, normalizeAria2Command, resolveAria2Command } = require('../downloads');
const {
  defaultDownloadSettings, normalizeDownloadSettings, loadDownloadSettings, saveDownloadSettings, isDirectory,
} = require('../download-settings');

function createDownloadController(deps) {
  const { app, dialog, t, isTrustedShell, getPanel, getWindow } = deps;
  let aria2Path = '';
  let aria2PathFile = '';
  let downloadSettings = defaultDownloadSettings();
  let downloadSettingsMessage = '';
  // aria2 探测结果缓存：面板打开/设置读取直接命中，只有手动检查或保存新路径时才重新 spawn aria2c。
  const aria2States = new Map();

  function aria2Command() {
    return aria2Path || process.env.PETREL_ARIA2C || 'aria2c';
  }

  function loadAria2Path() {
    aria2PathFile = path.join(app.getPath('userData'), 'aria2c-path');
    try {
      aria2Path = normalizeAria2Command(fs.readFileSync(aria2PathFile, 'utf8'));
    } catch {
      aria2Path = '';
    }
  }

  function saveAria2Path(value) {
    if (!aria2PathFile) return;
    if (value) {
      fs.mkdirSync(path.dirname(aria2PathFile), { recursive: true });
      fs.writeFileSync(aria2PathFile + '.tmp', value, 'utf8');
      fs.renameSync(aria2PathFile + '.tmp', aria2PathFile);
    } else {
      fs.rmSync(aria2PathFile, { force: true });
    }
    aria2Path = value;
  }

  function buildAria2State(command, result) {
    return {
      command,
      resolved: result.available ? resolveAria2Command(command) : '',
      custom: aria2Path,
      fromEnv: !aria2Path && !!process.env.PETREL_ARIA2C,
      ...result,
    };
  }

  async function probeAria2State(command = aria2Command()) {
    const result = await checkAria2(command);
    const state = buildAria2State(command, result);
    aria2States.set(command, state);
    return state;
  }

  async function aria2State(command = aria2Command(), { force = false } = {}) {
    if (!force && aria2States.has(command)) {
      const cached = aria2States.get(command);
      return { ...cached, custom: aria2Path, fromEnv: !aria2Path && !!process.env.PETREL_ARIA2C };
    }
    return probeAria2State(command);
  }

  async function aria2Settings(event, action, value) {
    if (!isTrustedShell(event) || (getPanel() !== 'downloads' && getPanel() !== 'settings')) return { error: t('aria2.error.panelClosed') };
    try {
      if (action === 'read') return { state: await aria2State() };
      if (action === 'check') {
        const command = normalizeAria2Command(value) || aria2Command();
        return { state: await aria2State(command, { force: true }) };
      }
      if (action === 'save') {
        if (typeof value === 'string' && (value.length > 4096 || /[\r\n]/.test(value))) {
          return { error: t('aria2.error.invalidPath'), state: await aria2State() };
        }
        const next = normalizeAria2Command(value);
        if (next) {
          const check = await checkAria2(next);
          if (!check.available) return { error: check.error, state: await aria2State() };
          saveAria2Path(next);
          aria2States.clear();
          const state = buildAria2State(next, check);
          aria2States.set(next, state);
          return { state };
        }
        saveAria2Path('');
        aria2States.clear();
        return { state: await probeAria2State() };
      }
      return { error: t('aria2.error.invalidAction') };
    } catch {
      return { error: t('aria2.error.saveFailed') };
    }
  }

  function downloadSettingsPayload(extra = {}) {
    const systemDirectory = app.getPath('downloads');
    return {
      settings: {
        ...downloadSettings,
        systemDirectory,
        effectiveDirectory: downloadSettings.directory || systemDirectory,
        message: downloadSettingsMessage,
      },
      ...extra,
    };
  }

  function persistDownloadSettings(next) {
    const normalized = normalizeDownloadSettings(next);
    try {
      saveDownloadSettings(path.join(app.getPath('userData'), 'download-settings.json'), normalized);
      downloadSettings = normalized;
      downloadSettingsMessage = '';
      return true;
    } catch {
      downloadSettingsMessage = t('download.error.saveFailed');
      return false;
    }
  }

  async function manageDownloadSettings(event, action, value) {
    if (!isTrustedShell(event)) return { error: t('common.error.notAllowed') };
    if (action === 'read') return downloadSettingsPayload();
    if (action === 'save') {
      const source = value && typeof value === 'object' ? value : {};
      const next = { ...downloadSettings };
      if ('ask' in source) next.ask = typeof source.ask === 'boolean' ? source.ask : downloadSettings.ask;
      if ('directory' in source) {
        const directory = normalizeDownloadSettings({ directory: source.directory }).directory;
        if (directory && !isDirectory(directory)) return { error: t('download.error.directoryUnavailable'), ...downloadSettingsPayload() };
        next.directory = directory;
      }
      if (!persistDownloadSettings(next)) return { error: downloadSettingsMessage, ...downloadSettingsPayload() };
      return downloadSettingsPayload();
    }
    if (action === 'choose-directory') {
      let selected = '';
      try {
        const result = await dialog.showOpenDialog(getWindow(), {
          title: t('download.dialog.chooseDirectory'),
          defaultPath: downloadSettings.directory || app.getPath('downloads'),
          properties: ['openDirectory', 'createDirectory'],
        });
        if (result.canceled || !result.filePaths?.length) return { canceled: true, ...downloadSettingsPayload() };
        selected = result.filePaths[0];
      } catch {
        return { error: t('download.error.openDialogFailed'), ...downloadSettingsPayload() };
      }
      if (!isDirectory(selected)) return { error: t('download.error.directoryUnavailable'), ...downloadSettingsPayload() };
      if (!persistDownloadSettings({ ...downloadSettings, directory: selected })) {
        return { error: downloadSettingsMessage, ...downloadSettingsPayload() };
      }
      return downloadSettingsPayload();
    }
    return { error: t('download.error.invalidAction') };
  }

  function load() {
    loadAria2Path();
    const saved = loadDownloadSettings(path.join(app.getPath('userData'), 'download-settings.json'));
    downloadSettings = saved.settings;
    downloadSettingsMessage = saved.message;
  }

  return {
    aria2Command,
    aria2Settings,
    manageDownloadSettings,
    load,
    get settings() {
      return downloadSettings;
    },
  };
}

module.exports = { createDownloadController };
