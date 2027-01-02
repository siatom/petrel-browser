const fs = require('node:fs');
const { t } = require('./i18n');

const UI_FONT_SIZES = ['small', 'standard', 'large'];
const TAB_BAR_POSITIONS = ['top', 'left'];
const TAB_BAR_WIDTH_MIN = 160;
const TAB_BAR_WIDTH_MAX = 360;
const TAB_BAR_WIDTH_DEFAULT = 224;
const MAX_FONT_NAME = 120;

function defaultUiSettings() {
  return { font: '', size: 'standard', tabBarPosition: 'top', tabBarWidth: TAB_BAR_WIDTH_DEFAULT };
}

function cleanTabBarWidth(value, fallback) {
  const width = Number(value);
  if (!Number.isFinite(width)) return fallback;
  return Math.min(Math.max(Math.round(width), TAB_BAR_WIDTH_MIN), TAB_BAR_WIDTH_MAX);
}

// 字体名会写入 CSS 自定义属性并加引号使用，清理控制字符并限制长度，避免异常样式注入。
function cleanFontFamily(value) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_FONT_NAME)
    : '';
}

function normalizeUiSettings(value) {
  const base = defaultUiSettings();
  const source = value && typeof value === 'object' ? value : {};
  return {
    font: cleanFontFamily(source.font),
    size: UI_FONT_SIZES.includes(source.size) ? source.size : base.size,
    tabBarPosition: TAB_BAR_POSITIONS.includes(source.tabBarPosition) ? source.tabBarPosition : base.tabBarPosition,
    tabBarWidth: cleanTabBarWidth(source.tabBarWidth, base.tabBarWidth),
  };
}

function loadUiSettings(file) {
  try {
    return { settings: normalizeUiSettings(JSON.parse(fs.readFileSync(file, 'utf8'))), message: '' };
  } catch (error) {
    return {
      settings: defaultUiSettings(),
      message: error.code === 'ENOENT' ? '' : t('uiFont.error.readSettings'),
    };
  }
}

function saveUiSettings(file, settings) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(settings, null, 2), 'utf8');
  fs.renameSync(file + '.tmp', file);
}

module.exports = {
  UI_FONT_SIZES, TAB_BAR_POSITIONS, TAB_BAR_WIDTH_MIN, TAB_BAR_WIDTH_MAX, TAB_BAR_WIDTH_DEFAULT,
  defaultUiSettings, normalizeUiSettings, loadUiSettings, saveUiSettings,
};
