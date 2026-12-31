const fs = require('node:fs');
const { t } = require('./i18n');

const TAB_SLEEP_MINUTES = [5, 15, 30, 60];

function defaultPerformanceSettings() {
  return {
    hardwareAcceleration: true,
    backgroundThrottling: true,
    tabSleep: true,
    tabSleepMinutes: 15,
  };
}

function normalizePerformanceSettings(value) {
  const base = defaultPerformanceSettings();
  const source = value && typeof value === 'object' ? value : {};
  return {
    hardwareAcceleration: typeof source.hardwareAcceleration === 'boolean' ? source.hardwareAcceleration : base.hardwareAcceleration,
    backgroundThrottling: typeof source.backgroundThrottling === 'boolean' ? source.backgroundThrottling : base.backgroundThrottling,
    tabSleep: typeof source.tabSleep === 'boolean' ? source.tabSleep : base.tabSleep,
    tabSleepMinutes: TAB_SLEEP_MINUTES.includes(source.tabSleepMinutes) ? source.tabSleepMinutes : base.tabSleepMinutes,
  };
}

function loadPerformanceSettings(file) {
  try {
    return { settings: normalizePerformanceSettings(JSON.parse(fs.readFileSync(file, 'utf8'))), message: '' };
  } catch (error) {
    return {
      settings: defaultPerformanceSettings(),
      message: error.code === 'ENOENT' ? '' : t('performance.error.readSettings'),
    };
  }
}

function savePerformanceSettings(file, settings) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(settings, null, 2), 'utf8');
  fs.renameSync(file + '.tmp', file);
}

module.exports = { TAB_SLEEP_MINUTES, defaultPerformanceSettings, normalizePerformanceSettings, loadPerformanceSettings, savePerformanceSettings };
