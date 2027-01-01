const fs = require('node:fs');
const { t } = require('./i18n');

// 快捷键目录：default 为各平台默认主按键，aliases 仅在保持默认时生效，用于兼容传统备用按键。
const ACTIONS = [
  { id: 'new-tab', group: 'tabs', default: 'CommandOrControl+T' },
  { id: 'new-private-tab', group: 'tabs', default: 'CommandOrControl+Shift+N' },
  { id: 'restore-tab', group: 'tabs', default: 'CommandOrControl+Shift+T' },
  { id: 'close-tab', group: 'tabs', default: 'CommandOrControl+W', aliases: ['F4'] },
  { id: 'reload', group: 'tabs', default: 'CommandOrControl+R', aliases: ['F5'] },
  { id: 'reload-hard', group: 'tabs', default: 'CommandOrControl+Shift+R', aliases: ['CommandOrControl+F5'] },
  { id: 'focus-address', group: 'navigation', default: 'CommandOrControl+L', aliases: ['Alt+D', 'F6'], macAliases: [] },
  { id: 'back', group: 'navigation', default: 'Alt+Left', macDefault: 'Command+[' },
  { id: 'forward', group: 'navigation', default: 'Alt+Right', macDefault: 'Command+]' },
  { id: 'find', group: 'navigation', default: 'CommandOrControl+F' },
  { id: 'find-next', group: 'navigation', default: 'F3', aliases: ['CommandOrControl+G'] },
  { id: 'print', group: 'navigation', default: 'CommandOrControl+P' },
  { id: 'zoom-in', group: 'navigation', default: 'CommandOrControl+Plus' },
  { id: 'zoom-out', group: 'navigation', default: 'CommandOrControl+-' },
  { id: 'zoom-reset', group: 'navigation', default: 'CommandOrControl+0' },
  { id: 'fullscreen', group: 'navigation', default: 'F11', macDefault: 'Command+Control+F' },
  { id: 'devtools', group: 'navigation', default: 'F12', aliases: ['CommandOrControl+Shift+I'], macAliases: ['Command+Alt+I'] },
  { id: 'settings', group: 'panels', default: 'CommandOrControl+,' },
  { id: 'agent', group: 'panels', default: 'F8' },
  { id: 'reader', group: 'panels', default: 'F9' },
  { id: 'downloads', group: 'panels', default: 'CommandOrControl+J' },
  { id: 'history', group: 'panels', default: 'CommandOrControl+H', macDefault: 'Command+Y', macAliases: [] },
  { id: 'bookmarks', group: 'panels', default: 'CommandOrControl+Shift+O' },
  { id: 'bookmark-current', group: 'panels', default: 'CommandOrControl+D' },
  { id: 'passwords', group: 'panels', default: 'CommandOrControl+Shift+P' },
  { id: 'ai', group: 'panels', default: 'CommandOrControl+Shift+A' },
  { id: 'translation', group: 'panels', default: 'CommandOrControl+Shift+Y' },
  { id: 'engines', group: 'panels', default: 'CommandOrControl+Shift+E' },
  { id: 'bookmark-bar', group: 'panels', default: 'CommandOrControl+Shift+B' },
  { id: 'theme', group: 'panels', default: 'CommandOrControl+Shift+L' },
  { id: 'tools-menu', group: 'panels', default: 'Alt+F', macDefault: 'F10' },
  { id: 'delete-data', group: 'data', default: 'CommandOrControl+Shift+Delete', macAliases: ['CommandOrControl+Shift+Backspace'] },
];

const GROUPS = ['tabs', 'navigation', 'panels', 'data'];
const MODIFIER_ORDER = ['CommandOrControl', 'Command', 'Control', 'Alt', 'Shift', 'Meta'];
const MODIFIER_TOKENS = new Set([
  'CommandOrControl', 'Command', 'Control', 'Alt', 'Option', 'Shift', 'Meta', 'Super', 'Cmd', 'Ctrl',
]);
const MODIFIER_ALIASES = {
  Option: 'Alt', Super: 'Meta', Cmd: 'Command', Ctrl: 'Control',
};
const KEY_NAMES = {
  tab: 'Tab', delete: 'Delete', del: 'Delete', backspace: 'Backspace', enter: 'Enter', return: 'Enter',
  space: 'Space', spacebar: 'Space', escape: 'Escape', esc: 'Escape',
  left: 'Left', arrowleft: 'Left', right: 'Right', arrowright: 'Right',
  up: 'Up', arrowup: 'Up', down: 'Down', arrowdown: 'Down',
  pageup: 'PageUp', pagedown: 'PageDown', home: 'Home', end: 'End', insert: 'Insert', ins: 'Insert',
  plus: 'Plus', add: 'Plus',
};
const PUNCTUATION_KEYS = new Set(['`', '-', '[', ']', '\\', ';', "'", ',', '.', '/']);

function platformIsMac(platform) {
  return platform === 'darwin';
}

function normalizeModifier(token) {
  const raw = String(token || '').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  for (const name of MODIFIER_TOKENS) {
    if (name.toLowerCase() === lower) return MODIFIER_ALIASES[name] || name;
  }
  return '';
}

function normalizeKeyToken(token) {
  if (token === undefined || token === null) return '';
  const raw = String(token).trim();
  if (!raw) return '';
  if (raw === '+' || raw === '=') return 'Plus';
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(raw)) return raw.toUpperCase();
  const named = KEY_NAMES[raw.toLowerCase()];
  if (named) return named;
  if (/^[a-z]$/i.test(raw)) return raw.toUpperCase();
  if (/^[0-9]$/.test(raw)) return raw;
  if (PUNCTUATION_KEYS.has(raw)) return raw;
  return '';
}

function parseAccelerator(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return null;
  const tokens = trimmed.split('+');
  if (tokens.some(token => !token.trim())) return null;
  const key = normalizeKeyToken(tokens.pop());
  if (!key) return null;
  const modifiers = new Set();
  for (const token of tokens) {
    const modifier = normalizeModifier(token);
    if (!modifier) return null;
    modifiers.add(modifier);
  }
  return { modifiers, key };
}

function canonicalFromParsed(parsed) {
  const modifiers = [...MODIFIER_ORDER].filter(name => parsed.modifiers.has(name));
  return [...modifiers, parsed.key].join('+');
}

function hasStrongModifier(modifiers) {
  return ['CommandOrControl', 'Command', 'Control', 'Alt', 'Meta'].some(name => modifiers.has(name));
}

function isBindable(parsed) {
  if (!parsed) return false;
  if (parsed.key === 'Escape') return false;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(parsed.key)) return true;
  return hasStrongModifier(parsed.modifiers);
}

function normalizeAccelerator(value) {
  const parsed = parseAccelerator(value);
  if (!parsed || !isBindable(parsed)) return '';
  return canonicalFromParsed(parsed);
}

function actionDefaultAccelerator(action, platform) {
  return normalizeAccelerator(platformIsMac(platform) ? action.macDefault || action.default : action.default);
}

function actionAliases(action, platform) {
  const mac = platformIsMac(platform);
  const list = mac ? action.macAliases || [] : action.aliases || [];
  return list.map(normalizeAccelerator).filter(Boolean);
}

function shortcutDefinitions(platform = process.platform) {
  return ACTIONS.map(action => ({
    id: action.id,
    group: action.group,
    defaultAccelerator: actionDefaultAccelerator(action, platform),
    aliases: actionAliases(action, platform),
  }));
}

function defaultShortcutSettings(platform = process.platform) {
  const result = {};
  for (const action of shortcutDefinitions(platform)) result[action.id] = action.defaultAccelerator;
  return result;
}

function effectiveAccelerators(definitions, settings, actionId) {
  const definition = definitions.find(item => item.id === actionId);
  if (!definition) return [];
  const configured = typeof settings?.[actionId] === 'string' ? normalizeAccelerator(settings[actionId]) : '';
  if (configured && configured !== definition.defaultAccelerator) return [configured];
  return [definition.defaultAccelerator, ...definition.aliases];
}

function findConflict(definitions, settings, actionId, accelerator) {
  for (const definition of definitions) {
    if (definition.id === actionId) continue;
    if (effectiveAccelerators(definitions, settings, definition.id).includes(accelerator)) return definition.id;
  }
  return '';
}

// 保留给浏览器基础操作与标签切换的固定按键，不允许分配为可配置快捷键。
function isReservedAccelerator(accelerator, platform = process.platform) {
  const parsed = parseAccelerator(accelerator);
  if (!parsed) return false;
  const { modifiers, key } = parsed;
  if (key === 'Escape' || key === 'Tab') return true;
  const mac = platformIsMac(platform);
  const commandLike = modifiers.has('CommandOrControl') || modifiers.has('Command')
    || (mac ? modifiers.has('Meta') : modifiers.has('Control'));
  const noExtra = !modifiers.has('Alt') && !modifiers.has('Shift');
  if (commandLike && noExtra && /^[1-9]$/.test(key)) return true;
  if (commandLike && noExtra && ['C', 'V', 'X', 'A', 'Z'].includes(key)) return true;
  if (commandLike && modifiers.has('Shift') && !modifiers.has('Alt') && key === 'Z') return true;
  if (commandLike && !modifiers.has('Shift') && !modifiers.has('Alt') && ['PageUp', 'PageDown'].includes(key)) return true;
  return false;
}

function normalizeShortcutSettings(value, platform = process.platform) {
  const definitions = shortcutDefinitions(platform);
  const defaults = {};
  for (const definition of definitions) defaults[definition.id] = definition.defaultAccelerator;
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const result = { ...defaults };
  for (const definition of definitions) {
    const raw = source[definition.id];
    if (typeof raw !== 'string') continue;
    const candidate = normalizeAccelerator(raw);
    if (!candidate || candidate === definition.defaultAccelerator) continue;
    if (isReservedAccelerator(candidate, platform)) continue;
    if (findConflict(definitions, result, definition.id, candidate)) continue;
    result[definition.id] = candidate;
  }
  return result;
}

function loadShortcutSettings(file, platform = process.platform) {
  try {
    return {
      settings: normalizeShortcutSettings(JSON.parse(fs.readFileSync(file, 'utf8')), platform),
      message: '',
    };
  } catch (error) {
    return {
      settings: defaultShortcutSettings(platform),
      message: error.code === 'ENOENT' ? '' : t('shortcut.error.readSettings'),
    };
  }
}

function saveShortcutSettings(file, settings) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(settings, null, 2), 'utf8');
  fs.renameSync(file + '.tmp', file);
}

function setShortcutSetting(settings, id, accelerator, platform = process.platform) {
  const definitions = shortcutDefinitions(platform);
  const definition = definitions.find(item => item.id === id);
  if (!definition) return { ok: false, error: 'unknown' };
  const normalized = normalizeAccelerator(accelerator);
  if (!normalized) return { ok: false, error: 'invalid' };
  if (isReservedAccelerator(normalized, platform)) return { ok: false, error: 'reserved' };
  const current = normalizeShortcutSettings(settings, platform);
  const conflictId = findConflict(definitions, current, id, normalized);
  if (conflictId) return { ok: false, error: 'conflict', conflictId };
  return {
    ok: true,
    accelerator: normalized,
    settings: { ...current, [id]: normalized },
  };
}

function resetShortcutSetting(settings, id, platform = process.platform) {
  const definitions = shortcutDefinitions(platform);
  const definition = definitions.find(item => item.id === id);
  if (!definition) return normalizeShortcutSettings(settings, platform);
  const current = normalizeShortcutSettings(settings, platform);
  return { ...current, [id]: definition.defaultAccelerator };
}

function shortcutActionList(settings, platform = process.platform) {
  const definitions = shortcutDefinitions(platform);
  const current = normalizeShortcutSettings(settings, platform);
  return definitions.map(definition => ({
    id: definition.id,
    group: definition.group,
    accelerator: current[definition.id],
    defaultAccelerator: definition.defaultAccelerator,
    customized: current[definition.id] !== definition.defaultAccelerator,
  }));
}

function keyMatches(expected, inputKey) {
  const raw = String(inputKey || '').toLowerCase();
  if (!raw) return false;
  if (expected === 'Plus') return raw === '+' || raw === '=' || raw === 'add';
  if (expected === '-') return raw === '-' || raw === 'subtract';
  const map = {
    left: 'Left', arrowleft: 'Left', right: 'Right', arrowright: 'Right',
    up: 'Up', arrowup: 'Up', down: 'Down', arrowdown: 'Down',
    pageup: 'PageUp', pagedown: 'PageDown', home: 'Home', end: 'End',
    insert: 'Insert', delete: 'Delete', backspace: 'Backspace', tab: 'Tab',
    enter: 'Enter', space: 'Space', spacebar: 'Space', escape: 'Escape', esc: 'Escape',
  };
  const mapped = map[raw] || raw.toUpperCase();
  return mapped === expected;
}

function matchesAccelerator(accelerator, input, platform = process.platform) {
  const parsed = parseAccelerator(accelerator);
  if (!parsed) return false;
  const mac = platformIsMac(platform);
  const { modifiers, key } = parsed;
  const expected = {
    control: modifiers.has('Control'),
    meta: modifiers.has('Meta'),
    alt: modifiers.has('Alt'),
    shift: modifiers.has('Shift'),
  };
  if (modifiers.has('CommandOrControl')) {
    if (mac) expected.meta = true;
    else expected.control = true;
  }
  if (modifiers.has('Command')) {
    if (mac) expected.meta = true;
    else expected.control = true;
  }
  if (Boolean(input.control) !== expected.control) return false;
  if (Boolean(input.meta) !== expected.meta) return false;
  if (Boolean(input.alt) !== expected.alt) return false;
  // Plus 在多数键盘布局上需要 Shift 才能输入，不作为额外修饰键严格比较。
  if (key !== 'Plus' && Boolean(input.shift) !== expected.shift) return false;
  return keyMatches(key, input.key);
}

function shortcutActionForInput(settings, input, platform = process.platform) {
  const definitions = shortcutDefinitions(platform);
  const current = normalizeShortcutSettings(settings, platform);
  for (const definition of definitions) {
    for (const accelerator of effectiveAccelerators(definitions, current, definition.id)) {
      const parsed = parseAccelerator(accelerator);
      if (parsed && matchesAccelerator(accelerator, input, platform)) {
        return { id: definition.id, accelerator, shift: parsed.modifiers.has('Shift') };
      }
    }
  }
  return null;
}

module.exports = {
  ACTIONS,
  GROUPS,
  MODIFIER_ORDER,
  parseAccelerator,
  normalizeAccelerator,
  isReservedAccelerator,
  defaultShortcutSettings,
  normalizeShortcutSettings,
  loadShortcutSettings,
  saveShortcutSettings,
  setShortcutSetting,
  resetShortcutSetting,
  shortcutDefinitions,
  shortcutActionList,
  shortcutActionForInput,
  matchesAccelerator,
};
