const fs = require('node:fs');
const path = require('node:path');

function defaultDownloadSettings() {
  return { directory: '', ask: true };
}

function cleanDirectory(value) {
  return typeof value === 'string' ? value.trim().slice(0, 1024) : '';
}

function normalizeDownloadSettings(value) {
  const base = defaultDownloadSettings();
  const source = value && typeof value === 'object' ? value : {};
  return {
    directory: cleanDirectory(source.directory),
    ask: typeof source.ask === 'boolean' ? source.ask : base.ask,
  };
}

function loadDownloadSettings(file) {
  try {
    return { settings: normalizeDownloadSettings(JSON.parse(fs.readFileSync(file, 'utf8'))), message: '' };
  } catch (error) {
    return {
      settings: defaultDownloadSettings(),
      message: error.code === 'ENOENT' ? '' : '无法读取下载设置，已使用默认值。',
    };
  }
}

function saveDownloadSettings(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(settings, null, 2), 'utf8');
  fs.renameSync(file + '.tmp', file);
}

function isDirectory(directory) {
  try {
    return fs.statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

module.exports = { defaultDownloadSettings, normalizeDownloadSettings, loadDownloadSettings, saveDownloadSettings, isDirectory };
