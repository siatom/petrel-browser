const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  TAB_SLEEP_MINUTES,
  defaultPerformanceSettings,
  normalizePerformanceSettings,
  loadPerformanceSettings,
  savePerformanceSettings,
} = require('../src/main/performance-settings');

function main() {
  // 默认开启硬件加速、后台节流与标签页休眠，默认休眠等待 15 分钟。
  assert.deepStrictEqual(defaultPerformanceSettings(), {
    hardwareAcceleration: true,
    backgroundThrottling: true,
    tabSleep: true,
    tabSleepMinutes: 15,
  });
  assert.deepStrictEqual(TAB_SLEEP_MINUTES, [5, 15, 30, 60]);

  // 非法或缺失字段回退默认值，合法字段保留；非对象输入整体回退默认值。
  assert.deepStrictEqual(normalizePerformanceSettings(null), defaultPerformanceSettings());
  assert.deepStrictEqual(normalizePerformanceSettings({ tabSleepMinutes: 7, tabSleep: 'no', hardwareAcceleration: 0 }), defaultPerformanceSettings());
  assert.deepStrictEqual(normalizePerformanceSettings({ hardwareAcceleration: false, backgroundThrottling: false, tabSleep: false, tabSleepMinutes: 60 }), {
    hardwareAcceleration: false,
    backgroundThrottling: false,
    tabSleep: false,
    tabSleepMinutes: 60,
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-performance-'));
  try {
    const file = path.join(dir, 'performance-settings.json');

    // 文件不存在时返回默认值且不产生错误提示。
    assert.deepStrictEqual(loadPerformanceSettings(file), { settings: defaultPerformanceSettings(), message: '' });

    // 保存后再读取应保持一致的归一化结果。
    const saved = { hardwareAcceleration: false, backgroundThrottling: true, tabSleep: false, tabSleepMinutes: 30 };
    savePerformanceSettings(file, saved);
    assert.deepStrictEqual(loadPerformanceSettings(file), { settings: saved, message: '' });

    // 文件内容损坏时回退默认值并给出读取失败提示。
    fs.writeFileSync(file, '{ broken', 'utf8');
    const corrupted = loadPerformanceSettings(file);
    assert.deepStrictEqual(corrupted.settings, defaultPerformanceSettings());
    assert.ok(corrupted.message.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('performance-settings tests passed');
}

main();
