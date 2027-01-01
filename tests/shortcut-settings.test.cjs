const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  GROUPS,
  parseAccelerator,
  normalizeAccelerator,
  defaultShortcutSettings,
  normalizeShortcutSettings,
  loadShortcutSettings,
  saveShortcutSettings,
  setShortcutSetting,
  resetShortcutSetting,
  shortcutActionList,
  shortcutActionForInput,
} = require('../src/main/shortcut-settings');

function main() {
  assert.deepStrictEqual(GROUPS, ['tabs', 'navigation', 'panels', 'data']);
  assert.equal(normalizeAccelerator('ctrl+shift+l'), 'Control+Shift+L');
  assert.equal(normalizeAccelerator('Ctrl+=+'), '');
  assert.equal(normalizeAccelerator('CommandOrControl+Plus'), 'CommandOrControl+Plus');
  assert.equal(normalizeAccelerator('CommandOrControl+='), 'CommandOrControl+Plus');
  assert.equal(normalizeAccelerator('A'), '');
  assert.equal(normalizeAccelerator('Escape'), '');
  assert.equal(parseAccelerator('CommandOrControl+Shift+L').key, 'L');
  assert.equal(parseAccelerator('not-a-key'), null);

  const winDefaults = defaultShortcutSettings('win32');
  assert.equal(winDefaults['new-tab'], 'CommandOrControl+T');
  assert.equal(winDefaults.theme, 'CommandOrControl+Shift+L');
  assert.equal(winDefaults.back, 'Alt+Left');
  assert.equal(winDefaults.fullscreen, 'F11');
  const macDefaults = defaultShortcutSettings('darwin');
  assert.equal(macDefaults.back, 'Command+[');
  assert.equal(macDefaults.history, 'Command+Y');
  assert.equal(macDefaults.fullscreen, 'Command+Control+F');

  assert.deepStrictEqual(normalizeShortcutSettings({ theme: 'bogus' }, 'win32'), winDefaults);
  assert.strictEqual(normalizeShortcutSettings({ theme: 'CommandOrControl+C' }, 'win32').theme, winDefaults.theme);
  assert.strictEqual(normalizeShortcutSettings({ theme: 'CommandOrControl+Alt+K' }, 'win32').theme, 'CommandOrControl+Alt+K');

  const conflict = setShortcutSetting(winDefaults, 'theme', 'CommandOrControl+F', 'win32');
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, 'conflict');
  assert.equal(conflict.conflictId, 'find');
  assert.equal(setShortcutSetting(winDefaults, 'theme', 'CommandOrControl+C', 'win32').error, 'reserved');
  assert.equal(setShortcutSetting(winDefaults, 'theme', 'A', 'win32').error, 'invalid');

  const changed = setShortcutSetting(winDefaults, 'theme', 'CommandOrControl+Alt+K', 'win32');
  assert.equal(changed.ok, true);
  assert.equal(changed.accelerator, 'CommandOrControl+Alt+K');
  const item = shortcutActionList(changed.settings, 'win32').find(entry => entry.id === 'theme');
  assert.equal(item.customized, true);
  assert.equal(shortcutActionForInput(changed.settings, { control: true, meta: false, alt: true, shift: false, key: 'k' }, 'win32').id, 'theme');
  // 自定义后旧按键与默认备用按键失效。
  assert.equal(shortcutActionForInput(changed.settings, { control: true, meta: false, alt: false, shift: true, key: 'l' }, 'win32'), null);
  const reset = resetShortcutSetting(changed.settings, 'theme', 'win32');
  assert.equal(reset.theme, winDefaults.theme);

  // 默认状态下保留兼容的备用按键，例如 F5 刷新、Ctrl+G 查找下一个。
  assert.equal(shortcutActionForInput(winDefaults, { control: false, meta: false, alt: false, shift: false, key: 'F5' }, 'win32').id, 'reload');
  assert.equal(shortcutActionForInput(winDefaults, { control: true, meta: false, alt: false, shift: false, key: 'g' }, 'win32').id, 'find-next');
  // Plus 兼容 Ctrl+= 与 Ctrl+Shift+=。
  assert.equal(shortcutActionForInput(winDefaults, { control: true, meta: false, alt: false, shift: false, key: '=' }, 'win32').id, 'zoom-in');
  assert.equal(shortcutActionForInput(winDefaults, { control: true, meta: false, alt: false, shift: true, key: '+' }, 'win32').id, 'zoom-in');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-shortcut-settings-'));
  try {
    const file = path.join(dir, 'shortcut-settings.json');
    assert.deepStrictEqual(loadShortcutSettings(file, 'win32'), { settings: winDefaults, message: '' });
    saveShortcutSettings(file, changed.settings);
    assert.deepStrictEqual(loadShortcutSettings(file, 'win32'), { settings: changed.settings, message: '' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('shortcut-settings tests passed');
}

main();
