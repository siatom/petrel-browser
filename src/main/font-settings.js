const fs = require('node:fs');
const { t } = require('./i18n');

const FONT_SIZES = [9, 12, 16, 20, 24];
const DEFAULT_CDP_FAMILIES = {
  standard: 'Times New Roman', serif: 'Times New Roman', sansSerif: 'Arial', fixed: 'Courier New', math: 'Latin Modern Math',
};

function defaultFontSettings() {
  return { size: 16, standard: '', serif: '', sansSerif: '', monospace: '', math: '' };
}

function isDefaultFontSettings(settings) {
  const base = defaultFontSettings();
  const source = settings && typeof settings === 'object' ? settings : {};
  return source.size === base.size && !source.standard && !source.serif && !source.sansSerif &&
    !source.monospace && !source.math;
}

function cleanFamily(value) {
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim().slice(0, 120) : '';
}

function normalizeFontSettings(value) {
  const base = defaultFontSettings();
  const source = value && typeof value === 'object' ? value : {};
  return {
    size: FONT_SIZES.includes(source.size) ? source.size : base.size,
    standard: cleanFamily(source.standard),
    serif: cleanFamily(source.serif),
    sansSerif: cleanFamily(source.sansSerif),
    monospace: cleanFamily(source.monospace),
    math: cleanFamily(source.math),
  };
}

function loadFontSettings(file) {
  try {
    return { settings: normalizeFontSettings(JSON.parse(fs.readFileSync(file, 'utf8'))), message: '' };
  } catch (error) {
    return {
      settings: defaultFontSettings(),
      message: error.code === 'ENOENT' ? '' : t('font.error.readSettings'),
    };
  }
}

function saveFontSettings(file, settings) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(settings, null, 2), 'utf8');
  fs.renameSync(file + '.tmp', file);
}

function fontWebPreferences(settings) {
  const preferences = { defaultFontSize: settings.size };
  const defaultFontFamily = {};
  if (settings.standard) defaultFontFamily.standard = settings.standard;
  if (settings.serif) defaultFontFamily.serif = settings.serif;
  if (settings.sansSerif) defaultFontFamily.sansSerif = settings.sansSerif;
  if (settings.monospace) defaultFontFamily.monospace = settings.monospace;
  if (settings.math) defaultFontFamily.math = settings.math;
  if (Object.keys(defaultFontFamily).length) preferences.defaultFontFamily = defaultFontFamily;
  return preferences;
}

function cdpFontSizes(settings) {
  return { standard: settings.size, fixed: 13 };
}

function cdpFontFamilies(settings) {
  return {
    standard: settings.standard || DEFAULT_CDP_FAMILIES.standard,
    serif: settings.serif || DEFAULT_CDP_FAMILIES.serif,
    sansSerif: settings.sansSerif || DEFAULT_CDP_FAMILIES.sansSerif,
    fixed: settings.monospace || DEFAULT_CDP_FAMILIES.fixed,
    math: settings.math || DEFAULT_CDP_FAMILIES.math,
  };
}

module.exports = {
  defaultFontSettings, isDefaultFontSettings, normalizeFontSettings, loadFontSettings, saveFontSettings,
  fontWebPreferences, cdpFontSizes, cdpFontFamilies,
};
