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
  assert.deepStrictEqual(defaultUiSettings(), { font: '', size: 'standard', tabBarPosition: 'top', tabBarWidth: 224 });
  assert.deepStrictEqual(normalizeUiSettings(null), defaultUiSettings());
  assert.deepStrictEqual(normalizeUiSettings({ tabBarPosition: 'left' }), {
    font: '', size: 'standard', tabBarPosition: 'left', tabBarWidth: 224,
  });
  assert.deepStrictEqual(normalizeUiSettings({ tabBarPosition: 'right' }), defaultUiSettings());
  assert.equal(normalizeUiSettings({ tabBarWidth: 100 }).tabBarWidth, 160);
  assert.equal(normalizeUiSettings({ tabBarWidth: 999 }).tabBarWidth, 360);
  assert.equal(normalizeUiSettings({ tabBarWidth: 256.6 }).tabBarWidth, 257);
  assert.equal(normalizeUiSettings({ tabBarWidth: 'bad' }).tabBarWidth, 224);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-ui-settings-'));
  try {
    const file = path.join(dir, 'ui-settings.json');
    assert.deepStrictEqual(loadUiSettings(file), { settings: defaultUiSettings(), message: '' });
    const saved = { font: 'Inter', size: 'large', tabBarPosition: 'left', tabBarWidth: 280 };
    saveUiSettings(file, saved);
    assert.deepStrictEqual(loadUiSettings(file), { settings: saved, message: '' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('ui-settings tests passed');
}

main();
