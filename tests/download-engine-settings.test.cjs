'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ENGINE_IDS, DEFAULT_ORDER, defaultEngineSettings, normalizeEngineSettings, loadEngineSettings, saveEngineSettings,
} = require('../src/main/download-engine-settings');
const { createEngineRegistry } = require('../src/main/download-engines');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-engine-settings-'));
}

test('默认引擎为 aria2c → curl，且不再包含已移除的 gopeed', () => {
  assert.deepEqual(ENGINE_IDS, ['aria2c', 'curl']);
  assert.deepEqual(DEFAULT_ORDER, ['aria2c', 'curl']);
  assert.deepEqual(defaultEngineSettings(), {
    version: 1,
    order: ['aria2c', 'curl'],
    enabled: { aria2c: true, curl: true },
    paths: { aria2c: '', curl: '' },
  });
});

test('normalizeEngineSettings 丢弃未知 id、去重、补齐缺失并恒为长度 2 的排列', () => {
  const normalized = normalizeEngineSettings({
    version: 9,
    order: ['curl', 'curl', 'unknown', 'aria2c'],
    enabled: { curl: false, unknown: true, aria2c: 'yes' },
    paths: { curl: '  "D:\\tools\\curl.exe"  ', gopeed: 'x\ny', aria2c: 'a'.repeat(5000) },
  });
  assert.deepEqual(normalized.order, ['curl', 'aria2c']);
  assert.equal(normalized.version, 1);
  // 非 boolean 的 enabled 回落到默认 true
  assert.deepEqual(normalized.enabled, { aria2c: true, curl: false });
  // 引号被剥离；含换行 / 超长的路径被丢弃为 ''（拒绝注入与异常大字符串）
  assert.equal(normalized.paths.curl, 'D:\\tools\\curl.exe');
  assert.equal(normalized.paths.aria2c, '');
  // 已移除的 gopeed 不进入持久化结构
  assert.equal('gopeed' in normalized.enabled, false);
  assert.equal('gopeed' in normalized.paths, false);
});

test('normalizeEngineSettings 容忍非对象输入与非法 order', () => {
  assert.deepEqual(normalizeEngineSettings(null).order, DEFAULT_ORDER);
  assert.deepEqual(normalizeEngineSettings('x').order, DEFAULT_ORDER);
  assert.deepEqual(normalizeEngineSettings({ order: 'curl' }).order, DEFAULT_ORDER);
  assert.deepEqual(normalizeEngineSettings({ order: [1, null] }).order, DEFAULT_ORDER);
  assert.deepEqual(defaultEngineSettings(), normalizeEngineSettings(undefined));
  assert.deepEqual(Object.keys(normalizeEngineSettings({}).enabled), ENGINE_IDS);
});

test('native 不进入 order / enabled / paths（内置 Chromium 固定末位且不可禁用）', () => {
  const normalized = normalizeEngineSettings({
    order: ['native', 'curl', 'native'],
    enabled: { native: false, curl: false },
    paths: { native: '/usr/bin/chromium' },
  });
  assert.deepEqual(normalized.order, ['curl', 'aria2c']);
  assert.equal('native' in normalized.enabled, false);
  assert.equal('native' in normalized.paths, false);
  assert.equal(normalized.enabled.curl, false);
});

test('loadEngineSettings：旧配置中的 gopeed 被丢弃，保留 aria2c 与 curl 的相对顺序', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'download-engines.json');
  const legacyDefault = { version: 1, order: ['aria2c', 'curl', 'gopeed'], enabled: { aria2c: true, curl: true, gopeed: true }, paths: {} };
  fs.writeFileSync(file, JSON.stringify(legacyDefault), 'utf8');
  const loaded = loadEngineSettings(file, {});
  assert.deepEqual(loaded.settings.order, ['aria2c', 'curl']);
  assert.deepEqual(loaded.settings.enabled, { aria2c: true, curl: true });
  assert.deepEqual(loaded.settings.paths, { aria2c: '', curl: '' });

  fs.writeFileSync(file, JSON.stringify({ order: ['curl', 'gopeed', 'aria2c'], enabled: { gopeed: false } }), 'utf8');
  const reordered = loadEngineSettings(file, {});
  assert.deepEqual(reordered.settings.order, ['curl', 'aria2c']);
  assert.equal(reordered.settings.enabled.curl, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('loadEngineSettings：文件缺失 + 有 legacy 时迁移 aria2c 路径', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'download-engines.json');
  const legacyFile = path.join(dir, 'aria2c-path');
  fs.writeFileSync(legacyFile, '  "C:\\tools\\aria2c.exe"\n', 'utf8');
  const loaded = loadEngineSettings(file, { legacyFile });
  assert.equal(loaded.migrated, true);
  assert.equal(loaded.message, '');
  assert.equal(loaded.settings.paths.aria2c, 'C:\\tools\\aria2c.exe');
  assert.equal(loaded.legacyFile, legacyFile);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('loadEngineSettings：legacy 为空文件时仍回传 legacyFile 以便迁移后删除（不带走空路径）', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'download-engines.json');
  const legacyFile = path.join(dir, 'aria2c-path');
  fs.writeFileSync(legacyFile, '   \n', 'utf8');
  const loaded = loadEngineSettings(file, { legacyFile });
  assert.equal(loaded.migrated, true);
  // 只要旧文件可读就交给调用方删除，否则空文件会永久残留在 userData 里
  assert.equal(loaded.legacyFile, legacyFile);
  assert.equal(loaded.settings.paths.aria2c, '');
  // 旧文件不存在时不回传
  const gone = loadEngineSettings(file, { legacyFile: path.join(dir, 'missing-legacy') });
  assert.equal(gone.migrated, true);
  assert.equal(gone.legacyFile, '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('loadEngineSettings：文件存在时忽略 legacy；JSON 损坏时回落默认值并给出文案', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'download-engines.json');
  const legacyFile = path.join(dir, 'aria2c-path');
  fs.writeFileSync(legacyFile, 'C:\\legacy\\aria2c.exe', 'utf8');
  saveEngineSettings(file, { order: ['curl', 'aria2c'], enabled: { curl: false }, paths: { curl: '/opt/curl' } });
  const loaded = loadEngineSettings(file, { legacyFile });
  assert.equal(loaded.migrated, false);
  assert.equal(loaded.settings.paths.aria2c, '');
  assert.equal(loaded.settings.paths.curl, '/opt/curl');
  assert.deepEqual(loaded.settings.order, ['curl', 'aria2c']);
  assert.equal(loaded.settings.enabled.curl, false);

  fs.writeFileSync(file, '{ not json', 'utf8');
  const broken = loadEngineSettings(file, { legacyFile });
  assert.equal(broken.migrated, false);
  assert.deepEqual(broken.settings, defaultEngineSettings());
  assert.ok(broken.message.length > 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('saveEngineSettings 原子写覆盖已有文件，写失败抛错', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'download-engines.json');
  saveEngineSettings(file, { order: ['curl'], paths: { curl: '/usr/bin/curl' } });
  const first = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(first.order, ['curl', 'aria2c']);
  assert.equal(first.paths.curl, '/usr/bin/curl');
  saveEngineSettings(file, { order: ['aria2c'], enabled: { aria2c: false } });
  const second = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(second.order, ['aria2c', 'curl']);
  assert.equal(second.enabled.aria2c, false);
  // 不残留临时文件
  assert.deepEqual(fs.readdirSync(dir), ['download-engines.json']);

  // 目标路径被同名目录占住 → rename 失败 → 抛错（控制器据此给出 saveFailed）
  const blocked = path.join(dir, 'blocked');
  fs.mkdirSync(blocked);
  assert.throws(() => saveEngineSettings(blocked, defaultEngineSettings()));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('registry.commandFor 遵循 自定义路径 > 环境变量 > 默认命令名', () => {
  const registry = createEngineRegistry({
    platform: 'win32',
    env: { PETREL_CURL: '  "D:\\tools\\curl.exe" ' },
    resolve: () => '',
  });
  const withAll = { order: DEFAULT_ORDER, enabled: {}, paths: { aria2c: 'C:\\custom\\aria2c.exe', curl: '' } };
  assert.equal(registry.commandFor('aria2c', withAll), 'C:\\custom\\aria2c.exe');
  // paths 为空 → 用 PETREL_CURL（环境变量值同样做归一化，去引号/空白）
  assert.equal(registry.commandFor('curl', withAll), 'D:\\tools\\curl.exe');
  // 已移除的引擎不再解析命令
  assert.equal(registry.commandFor('gopeed', withAll), '');
  assert.equal(registry.commandFor('nope', withAll), '');
});

test('registry.candidates 按 order 排序并标注 enabled / hasCommand', () => {
  const registry = createEngineRegistry({
    platform: 'linux',
    env: {},
    resolve: command => (command === 'curl' ? '/usr/bin/curl' : ''),
  });
  const settings = normalizeEngineSettings({ order: ['curl', 'aria2c'], enabled: { curl: false } });
  const list = registry.candidates(settings);
  assert.deepEqual(list.map(item => item.id), ['curl', 'aria2c']);
  assert.deepEqual(list.map(item => item.enabled), [false, true]);
  assert.deepEqual(list.map(item => item.hasCommand), [true, false]);
  assert.equal(list[0].adapter.id, 'curl');
  assert.equal(list[0].command, 'curl');
});
