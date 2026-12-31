const fs = require('node:fs');
const path = require('node:path');
const zhCN = require('../shared/i18n/zh-CN.json');
const enUS = require('../shared/i18n/en-US.json');

const CATALOGS = { 'zh-CN': zhCN, 'en-US': enUS };
const LANGUAGES = ['zh-CN', 'en-US'];
const SYSTEM = 'system';
let current = 'zh-CN';
let systemDefault = 'zh-CN';
let preference = SYSTEM;
let preferenceFile = '';

function normalizeLanguage(value) {
  return LANGUAGES.includes(value) ? value : '';
}

function normalizePreference(value) {
  return value === SYSTEM || LANGUAGES.includes(value) ? value : '';
}

function defaultLanguage(systemLocale) {
  return /^zh\b/i.test(String(systemLocale || '')) ? 'zh-CN' : 'en-US';
}

function initLanguage(userDataDirectory, systemLocale) {
  preferenceFile = path.join(userDataDirectory, 'language');
  systemDefault = defaultLanguage(systemLocale);
  let saved = '';
  try {
    saved = normalizePreference(fs.readFileSync(preferenceFile, 'utf8').trim());
  } catch {
    saved = '';
  }
  preference = saved || SYSTEM;
  current = preference === SYSTEM ? systemDefault : preference;
  return current;
}

function getLanguage() {
  return current;
}

function getPreference() {
  return preference;
}

function getSystemDefault() {
  return systemDefault;
}

function setLanguage(value) {
  const next = normalizePreference(value);
  if (!next) return false;
  if (preferenceFile) {
    try {
      fs.mkdirSync(path.dirname(preferenceFile), { recursive: true });
      fs.writeFileSync(preferenceFile + '.tmp', next, 'utf8');
      fs.renameSync(preferenceFile + '.tmp', preferenceFile);
    } catch {
      return false;
    }
  }
  preference = next;
  current = next === SYSTEM ? systemDefault : next;
  return true;
}

function format(template, vars) {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) => (
    vars[name] === undefined || vars[name] === null ? match : String(vars[name])
  ));
}

function translate(language, key, vars) {
  const catalog = CATALOGS[language] ?? zhCN;
  const template = catalog[key] ?? zhCN[key] ?? key;
  return format(template, vars);
}

function t(key, vars) {
  return translate(current, key, vars);
}

function catalog() {
  return CATALOGS[current] ?? zhCN;
}

module.exports = { initLanguage, getLanguage, getPreference, getSystemDefault, setLanguage, normalizeLanguage, normalizePreference, translate, t, catalog, SYSTEM, LANGUAGES, CATALOGS };
