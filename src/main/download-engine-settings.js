'use strict';

// 下载引擎设置持久化（userData/download-engines.json）。只处理 order / enabled / paths，
// 不掺入下载目录与 ask（那是 download-settings.js 的职责）。
const fs = require('node:fs');
const path = require('node:path');
const { t } = require('./i18n');
const { normalizeCommand } = require('./download-engines/commands');

const ENGINE_IDS = ['aria2c', 'curl', 'gopeed'];
const DEFAULT_ORDER = ['aria2c', 'curl', 'gopeed'];

function defaultEngineSettings() {
  return {
    version: 1,
    order: DEFAULT_ORDER.slice(),
    enabled: { aria2c: true, curl: true, gopeed: true },
    paths: { aria2c: '', curl: '', gopeed: '' },
  };
}

// 路径清洗：normalizeCommand + 拒绝换行/超长（避免配置注入与异常大字符串）。
function cleanPath(value) {
  if (typeof value !== 'string') return '';
  if (value.length > 4096 || /[\r\n]/.test(value)) return '';
  return normalizeCommand(value);
}

// 归一化：order 恒为长度 3 的排列（未知 id 丢弃、重复去重、缺失补齐），enabled/paths 只含已知 id。
// 'native' 不参与持久化（内置 Chromium 固定末位且不可禁用）。
function normalizeEngineSettings(value) {
  const source = value && typeof value === 'object' ? value : {};
  const order = [];
  for (const id of Array.isArray(source.order) ? source.order : []) {
    if (ENGINE_IDS.includes(id) && !order.includes(id)) order.push(id);
  }
  for (const id of DEFAULT_ORDER) if (!order.includes(id)) order.push(id);
  const enabled = {};
  const paths = {};
  for (const id of ENGINE_IDS) {
    enabled[id] = source.enabled && typeof source.enabled[id] === 'boolean' ? source.enabled[id] : true;
    paths[id] = cleanPath(source.paths && source.paths[id]);
  }
  return { version: 1, order, enabled, paths };
}

// 读取：文件不存在时从旧 userData/aria2c-path 迁移 aria2c 自定义路径（只读旧文件，由调用方决定何时删除）。
function loadEngineSettings(file, { legacyFile } = {}) {
  try {
    return { settings: normalizeEngineSettings(JSON.parse(fs.readFileSync(file, 'utf8'))), message: '', migrated: false };
  } catch (error) {
    if (error.code !== 'ENOENT') {
      return { settings: defaultEngineSettings(), message: t('downloadEngines.error.readSettings'), migrated: false };
    }
  }
  let legacy = '';
  let legacyExists = false;
  if (legacyFile) {
    try {
      legacy = normalizeCommand(fs.readFileSync(legacyFile, 'utf8'));
      legacyExists = true;
    } catch {
      legacy = '';
    }
  }
  const settings = defaultEngineSettings();
  if (legacy) settings.paths.aria2c = legacy;
  // 旧文件只要可读就回传（内容为空也要交给调用方删除），否则空文件会永久残留在 userData 里。
  return { settings, message: '', migrated: true, legacyFile: legacyExists ? legacyFile : '' };
}

// 原子写：先写同目录 tmp 再 renameSync 覆盖。写失败直接抛出，由控制器转成 saveFailed 文案。
function saveEngineSettings(file, settings) {
  const normalized = normalizeEngineSettings(settings);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(normalized, null, 2), 'utf8');
  fs.renameSync(file + '.tmp', file);
  return normalized;
}

module.exports = {
  ENGINE_IDS,
  DEFAULT_ORDER,
  defaultEngineSettings,
  normalizeEngineSettings,
  loadEngineSettings,
  saveEngineSettings,
};
