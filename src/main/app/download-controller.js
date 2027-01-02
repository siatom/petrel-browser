'use strict';

const path = require('node:path');
const {
  defaultDownloadSettings, normalizeDownloadSettings, loadDownloadSettings, saveDownloadSettings, isDirectory,
} = require('../download-settings');

function createDownloadController(deps) {
  const { app, dialog, t, isTrustedShell, getWindow } = deps;
  let downloadSettings = defaultDownloadSettings();
  let downloadSettingsMessage = '';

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
    const saved = loadDownloadSettings(path.join(app.getPath('userData'), 'download-settings.json'));
    downloadSettings = saved.settings;
    downloadSettingsMessage = saved.message;
  }

  return {
    manageDownloadSettings,
    load,
    get settings() {
      return downloadSettings;
    },
  };
}

module.exports = { createDownloadController };
