const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  TAB_BAR_POSITIONS,
  defaultUiSettings,
  normalizeUiSettings,
  loadUiSettings,
  saveUiSettings,
} = require('../src/main/ui-settings');

function main() {
  assert.deepStrictEqual(TAB_BAR_POSITIONS, ['top', 'left']);
  assert.deepStrictEqual(defaultUiSettings(), { font: '', size: 'standard', tabBarPosition: 'top' });
  assert.deepStrictEqual(normalizeUiSettings(null), defaultUiSettings());
  assert.deepStrictEqual(normalizeUiSettings({ tabBarPosition: 'left' }), {
    font: '', size: 'standard', tabBarPosition: 'left',
  });
  assert.deepStrictEqual(normalizeUiSettings({ tabBarPosition: 'right' }), defaultUiSettings());

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-ui-settings-'));
  try {
    const file = path.join(dir, 'ui-settings.json');
    assert.deepStrictEqual(loadUiSettings(file), { settings: defaultUiSettings(), message: '' });
    const saved = { font: 'Inter', size: 'large', tabBarPosition: 'left' };
    saveUiSettings(file, saved);
    assert.deepStrictEqual(loadUiSettings(file), { settings: saved, message: '' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('ui-settings tests passed');
}

main();
